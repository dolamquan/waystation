import type { PlanLimit } from '../usage/windowTypes.ts';
import type { VendorName } from './config.ts';
import { clearStaleLocks } from './git.ts';
import { AGENT_STAGES, WORK_STATUSES, isApproved, type Ticket, type TicketEvent, type TicketStatus, type WorkStatus } from './pipeline.ts';
import { HelperLost } from './helpers/wire.ts';
import { Merger } from './merger.ts';
import { planLimitsOnly, restFor } from './quota.ts';
import { refine } from './refine.ts';
import { review } from './review.ts';
import { build, check, collect, handover, mirrorsDir, publish, type StageContext, type StageJob, type VendorProblem } from './stages.ts';
import type { Store } from './store.ts';
import type { Vendor } from './vendors/types.ts';

const TICK_MS = 2_000;
const DEFAULT_LIMIT_WAIT_MS = 30 * 60_000;
const MIN_LIMIT_WAIT_MS = 60_000;
/** Longer than any plan's window. A reset further away than this is not believed. */
const MAX_LIMIT_WAIT_MS = 8 * 24 * 60 * 60_000;
const STARTUP_RETRY_MS = 5_000;
/** A login problem needs a person, so the vendor stays off until `foundry enable`. */
export const UNTIL_ENABLED = Number.MAX_SAFE_INTEGER;
const SANDBOX_RECHECK_MS = 30_000;
/** Work does not wait longer than this for its reviewer to be available again. It is published as not reviewed. */
const MAX_REVIEW_WAIT_MS = 6 * 60 * 60_000;
/** Finishing beats starting, and someone is waiting for a plan. */
const FIRST: readonly TicketStatus[] = ['refine', 'handover', 'collect', 'publish', 'check', 'review', 'build'];
/** What still goes on in a repo whose main branch is broken. */
const DURING_HOLD: readonly TicketStatus[] = ['refine', 'handover', 'collect'];

export type Log = (message: string, fields?: Record<string, unknown>) => void;

export interface DispatcherDeps {
  readonly store: Store;
  readonly stages: Omit<StageContext, 'recordPush' | 'recordUsage' | 'recordProgress' | 'recordModel' | 'lessonsFor'>;
  readonly vendors: ReadonlyMap<VendorName, Vendor>;
  readonly log: Log;
  /** While true, nothing new starts. */
  readonly paused?: () => boolean;
}

interface Active { readonly ticket: Ticket; readonly vendor: Vendor | null; readonly abort: AbortController; readonly wrapUp: AbortController; readonly done: Promise<void>; /** Another computer does it. */ readonly away: boolean }

const FAILED_EVENTS: readonly TicketEvent['kind'][] = ['stage_failed', 'block', 'checks_failed'];
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Moves approved tickets through the pipeline. Holds no state that matters: a restart picks up from the store. */
export class Dispatcher {
  private readonly deps: DispatcherDeps;
  private readonly context: StageContext;
  private readonly active = new Map<number, Active>();
  private readonly merger: Merger;
  private merging: { readonly abort: AbortController; readonly done: Promise<void> } | undefined;
  /** When the loop last came round, so a hang can be noticed. */
  lastTickAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private stopping = false;
  private sandbox = { ok: false, checkedAt: Number.NEGATIVE_INFINITY };

  constructor(deps: DispatcherDeps) {
    this.deps = deps;
    const { stages, store } = deps;
    this.context = {
      // Read each time: the owner can add a repo while Foundry runs.
      get config() { return stages.config; },
      sandbox: stages.sandbox, publisherFor: stages.publisherFor, now: stages.now, recordPush: (id, sha) => store.recordPush(id, sha),
      recordUsage: (vendor, limits) => this.noteUsage(vendor, limits),
      recordProgress: (from, work) => store.recordProgress(from, work),
      recordModel: (runId, model) => store.recordModel(runId, model),
      lessonsFor: repo => store.lessons(repo),
    };
    this.merger = new Merger(store, this.context, deps.log);
  }

  private get now(): number { return this.deps.stages.now(); }

  /** Clears up after a crash. Interrupted work counts as a failure, so a ticket that kills Foundry cannot do it forever. */
  async recover(): Promise<void> {
    const { store, stages, vendors, log } = this.deps;
    // First, so the board does not show dead runs as live while Docker starts.
    for (const run of store.unfinishedRuns()) {
      store.endRun(run.id, 'interrupted', 'Foundry stopped during this run.', this.now);
      const ticket = store.ticket(run.ticketId);
      if (ticket.status === run.stage) store.applyResult(ticket, { kind: 'stage_failed', message: `Foundry stopped during ${run.stage}.` }, this.now);
      log('recovered interrupted run', { ticket: run.ticketId, stage: run.stage });
    }
    // After a reboot, Docker may come up later than Foundry.
    while (!(await stages.sandbox.ready())) {
      log('waiting for Docker and the Foundry images');
      await new Promise(resolve => { setTimeout(resolve, STARTUP_RETRY_MS); });
    }
    clearStaleLocks(mirrorsDir(stages.config));
    const signedIn = [...vendors.values()].filter(vendor => vendor.configured());
    const keep = signedIn.flatMap(vendor => vendor.command(undefined).keep);
    await stages.sandbox.recover(keep, files => signedIn.forEach(vendor => vendor.absorb(files)));
  }

  start(): void {
    const loop = (): void => {
      this.tick().catch((error: unknown) => this.deps.log('tick failed', { error: messageOf(error) }))
        .finally(() => { if (!this.stopping) this.timer = setTimeout(loop, TICK_MS); });
    };
    loop();
  }

  /** Cancels running work without counting it against the tickets. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.timer);
    this.active.forEach(entry => entry.abort.abort());
    this.merging?.abort.abort();
    await this.idle();
  }

  async idle(): Promise<void> {
    await Promise.all([...[...this.active.values()].map(entry => entry.done), this.merging?.done]);
  }

  async tick(): Promise<void> {
    if (this.ticking || this.stopping) return;
    this.ticking = true;
    try {
      this.lastTickAt = this.now;
      this.cancelWithdrawn();
      await this.mergeNext();
      if (this.deps.paused?.()) return;
      if (this.ready().length && (await this.sandboxReady()) && !this.stopping && !this.deps.paused?.()) this.ready().forEach(ticket => this.launch(ticket));
    } finally {
      this.ticking = false;
    }
  }

  /** One check, publish or merge at a time keeps a laptop usable. */
  private get handsFull(): boolean { return this.merging !== undefined || [...this.active.values()].some(entry => !entry.vendor && !entry.away); }

  private async mergeNext(): Promise<void> {
    if (this.handsFull) return;
    const next = this.merger.next(this.deps.paused?.() ?? false);
    if (!next || (next.needsSandbox && !(await this.sandboxReady())) || this.stopping) return;
    const abort = new AbortController();
    const done = next.job(abort.signal)
      .catch((error: unknown) => { if (!abort.signal.aborted) this.deps.log('merging failed', { error: messageOf(error) }); })
      .finally(() => { this.merging = undefined; });
    this.merging = { abort, done };
  }

  private ready(): Ticket[] {
    const held = new Map<string, boolean>();
    const isHeld = (repo: string): boolean => {
      if (!held.has(repo)) held.set(repo, this.deps.store.repoState(repo).hold !== null);
      return held.get(repo)!;
    };
    return this.deps.store.tickets(WORK_STATUSES)
      .filter(ticket => DURING_HOLD.includes(ticket.status) || !isHeld(ticket.repo))
      .filter(ticket => !this.active.has(ticket.id) && ticket.notBefore <= this.now && (ticket.status === 'refine' || isApproved(ticket)))
      .filter(ticket => { const after = this.after(ticket); return !after || after.status === 'done'; })
      .sort((a, b) => FIRST.indexOf(a.status) - FIRST.indexOf(b.status));
  }

  private after(ticket: Ticket): Ticket | null { return ticket.after === null ? null : this.deps.store.ticket(ticket.after); }

  private redirected(started: Ticket): boolean {
    const current = this.deps.store.ticket(started.id);
    return current.status !== started.status || current.epoch !== started.epoch;
  }

  private cancelWithdrawn(): void {
    this.active.forEach(({ ticket, abort, wrapUp }) => {
      if (!this.redirected(ticket)) return;
      const { status, epoch, candidate } = this.deps.store.ticket(ticket.id);
      // Correcting or taking over a running build keeps what its agent did so far.
      const keepsWork = ticket.status === 'build' && (status === 'build' || status === 'handover') && epoch > ticket.epoch && candidate === ticket.candidate;
      (keepsWork ? wrapUp : abort).abort();
    });
  }

  /** With Docker down, tickets wait instead of using up their failures. */
  private async sandboxReady(): Promise<boolean> {
    if (this.now - this.sandbox.checkedAt >= SANDBOX_RECHECK_MS) {
      const ok = await this.deps.stages.sandbox.ready();
      if (!ok) this.deps.log('waiting for Docker and the Foundry images');
      else if (!this.sandbox.ok) this.deps.log('Docker is ready');
      this.sandbox = { ok, checkedAt: this.now };
    }
    return this.sandbox.ok;
  }

  private freeVendor(names: readonly VendorName[]): Vendor | undefined {
    const blocked = new Set(this.deps.store.vendorBlocks(this.now).map(entry => entry.vendor));
    const busy = new Set([...this.active.values()].map(entry => entry.vendor?.name));
    return names.map(name => this.deps.vendors.get(name))
      .find(vendor => vendor && !blocked.has(vendor.name) && !busy.has(vendor.name) && vendor.configured());
  }

  /** Agents that could review this ticket soon, or why there are none. */
  private reviewersFor(ticket: Ticket): readonly VendorName[] | string {
    const { store, stages, vendors } = this.deps;
    const { reviewers } = stages.config;
    if (!reviewers.length) return 'Reviews are switched off.';
    // Tickets built before authors were kept have only their runs.
    const authors = ticket.authors.length ? ticket.authors : [store.runs(ticket.id).findLast(run => run.stage === 'build' && run.status === 'ok')?.vendor];
    const signedIn = reviewers.filter(name => vendors.get(name)?.configured());
    const outsiders = signedIn.filter(name => !authors.includes(name));
    // When every agent had a hand in it, at least not the one that touched it last.
    const others = outsiders.length ? outsiders : signedIn.filter(name => name !== authors.at(-1));
    if (!others.length) return 'No second agent is signed in.';
    // The ticket last changed when it came up for review, so this also ends a wait made of many short ones.
    const patience = Math.max(0, ticket.updatedAt + MAX_REVIEW_WAIT_MS - this.now);
    const away = store.vendorBlocks(this.now).filter(block => block.until > this.now + patience).map(block => block.vendor);
    const soon = others.filter(name => !away.includes(name));
    return soon.length ? soon : 'The other agent is out for hours, because of its login or its usage limit.';
  }

  /** Repairs stay with the agent that did the work, so the other one can still judge it with fresh eyes. */
  private builderFor(ticket: Ticket, builders: readonly VendorName[]): Vendor | undefined {
    const author = ticket.candidate === null ? undefined : builders.find(name => name === ticket.authors.at(-1));
    const available = author && this.deps.vendors.get(author)?.configured() && !this.deps.store.vendorBlocks(this.now).some(block => block.vendor === author);
    return this.freeVendor(available ? [author] : builders);
  }

  /** The agent for this stage. Null when the stage needs none, undefined when it has to wait. */
  private vendorFor(ticket: Ticket): Vendor | null | undefined {
    const { builders, refiners } = this.deps.stages.config;
    if (!AGENT_STAGES.includes(ticket.status)) return null;
    if (ticket.status === 'refine') return this.freeVendor(refiners);
    if (ticket.status === 'build') return this.builderFor(ticket, builders);
    const reviewers = this.reviewersFor(ticket);
    if (typeof reviewers !== 'string') return this.freeVendor(reviewers);
    this.deps.store.applyResult(ticket, { kind: 'review_skipped', why: reviewers }, this.now);
    this.deps.log('review skipped', { ticket: ticket.id, why: reviewers });
    return undefined;
  }

  private noteUsage(vendor: VendorName, limits: readonly PlanLimit[]): void {
    const { store, stages, log } = this.deps;
    store.recordUsage(vendor, planLimitsOnly(limits));
    const rest = restFor(limits, stages.config.limits, this.now);
    if (!rest) return;
    store.blockVendor(vendor, this.sensible(rest.until), rest.reason);
    log('agent rests to keep some of the plan free', { vendor, reason: rest.reason });
  }

  private sensible(until: number): number { return Math.min(Math.max(until, this.now + MIN_LIMIT_WAIT_MS), this.now + MAX_LIMIT_WAIT_MS); }

  private launch(ticket: Ticket): void {
    const { store, log } = this.deps;
    const stage = ticket.status as WorkStatus;
    const vendor = this.vendorFor(ticket);
    if (vendor === undefined) return;
    const away = stage === 'check' && [...this.active.values()].filter(entry => entry.away).length < (this.deps.stages.sandbox.checkRoom?.() ?? 0);
    if (!vendor && !away && this.handsFull) return;

    const runId = store.startRun(ticket.id, stage, vendor?.name ?? null, this.now);
    const abort = new AbortController();
    const wrapUp = new AbortController();
    log('started', { ticket: ticket.id, stage, vendor: vendor?.name, run: runId });
    const checkpoint = (): void => {
      if (this.redirected(ticket)) abort.abort();
      abort.signal.throwIfAborted();
    };
    const done = this.work({ ticket, runId, signal: abort.signal, wrapUp: wrapUp.signal, checkpoint, after: this.after(ticket) }, stage, vendor)
      .catch((error: unknown) => log('run bookkeeping failed', { ticket: ticket.id, error: messageOf(error) }))
      .finally(() => this.active.delete(ticket.id));
    this.active.set(ticket.id, { ticket, vendor, abort, wrapUp, done, away });
  }

  private async work(job: StageJob, stage: WorkStatus, vendor: Vendor | null): Promise<void> {
    const { store, log } = this.deps;
    const ticket = job.ticket.id;
    try {
      const event = await this.perform(job, stage, vendor);
      if (!event) {
        store.endRun(job.runId, 'cancelled', job.wrapUp.aborted ? 'You stepped in. The work so far was kept.' : `${vendor?.name} is unavailable.`, this.now);
        return;
      }
      const applied = store.applyResult(job.ticket, event, this.now);
      const status = FAILED_EVENTS.includes(event.kind) ? 'failed' : 'ok';
      store.endRun(job.runId, applied ? status : 'cancelled', 'message' in event ? event.message : event.kind, this.now);
      log('finished', { ticket, stage, result: event.kind });
    } catch (error) {
      if (job.signal.aborted) {
        store.endRun(job.runId, 'cancelled', 'Stopped.', this.now);
        return;
      }
      const message = messageOf(error);
      if (error instanceof HelperLost) {
        // Not the ticket's fault. It stays where it was, so it starts again at the next look.
        store.endRun(job.runId, 'cancelled', `${message} It starts again.`, this.now);
        log('starting over after losing a helper', { ticket, stage, why: message });
        return;
      }
      store.applyResult(job.ticket, { kind: 'stage_failed', message }, this.now);
      store.endRun(job.runId, 'failed', message, this.now);
      log('failed', { ticket, stage, error: message });
    }
  }

  private async perform(job: StageJob, stage: WorkStatus, vendor: Vendor | null): Promise<TicketEvent | undefined> {
    if (stage === 'check') return check(this.context, job);
    if (stage === 'publish') return publish(this.context, job);
    if (stage === 'handover') return handover(this.context, job);
    if (stage === 'collect') return collect(this.context, job);
    if (!vendor) throw new Error('This stage needs a vendor.');
    const result = await (stage === 'refine' ? refine : stage === 'review' ? review : build)(this.context, job, vendor);
    if (result.kind === 'event') return result.event;
    if (result.kind === 'vendor_unavailable') this.standDown(vendor, result.outcome);
    return undefined;
  }

  /** The vendor is the problem, not the ticket, so the ticket stays queued for another vendor or a later time. */
  private standDown(vendor: Vendor, outcome: VendorProblem): void {
    const until = outcome.kind === 'auth'
      ? UNTIL_ENABLED
      : this.sensible(outcome.until ?? this.now + DEFAULT_LIMIT_WAIT_MS);
    this.deps.store.blockVendor(vendor.name, until, outcome.message);
    this.deps.log('vendor unavailable', { vendor: vendor.name, why: outcome.kind });
  }
}
