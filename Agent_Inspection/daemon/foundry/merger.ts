import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { ConfigError, type RepoConfig } from './config.ts';
import { BranchMoved, MainMoved, PushRefused, type Mirror } from './git.ts';
import type { MergeEvent, MergeRecord } from './merge.ts';
import type { Ticket } from './pipeline.ts';
import { branchFor, type Publisher } from './publisher.ts';
import { riskReasons } from './risk.ts';
import { logPath, mirrorFor, rulesAt, type StageContext } from './stages.ts';
import type { Store } from './store.ts';

/** Judges finished work, merges what may be merged, and watches the main branch afterwards. One thing at a time. */

const MINUTE = 60_000;
const POLL_MS = MINUTE;
/** The repo's own checks may take a moment to show up after a push. */
const CI_GRACE_MS = 3 * MINUTE;
const CI_LIMIT_MS = 2 * 60 * MINUTE;
const WATCH_GRACE_MS = 10 * MINUTE;
const SWEEP_MS = 5 * MINUTE;
const ASSESS_ATTEMPTS = 3;

type Job = (signal: AbortSignal) => Promise<void>;
type Log = (message: string, fields?: Record<string, unknown>) => void;
interface Place { readonly repo: RepoConfig; readonly publisher: Publisher; readonly mirror: Mirror; readonly auth: NodeJS.ProcessEnv; readonly head: string }

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class Merger {
  private readonly store: Store;
  private readonly ctx: StageContext;
  private readonly log: Log;
  private readonly attempts = new Map<string, { readonly count: number; readonly after: number }>();
  private readonly swept = new Map<string, number>();
  private readonly checked = new Map<number, number>();

  constructor(store: Store, ctx: StageContext, log: Log) { this.store = store; this.ctx = ctx; this.log = log; }

  private get now(): number { return this.ctx.now(); }

  private repoOf(name: string): RepoConfig | undefined { return this.ctx.config.repos.find(repo => repo.name === name); }

  /** What to do now, if anything. While paused, only undoing and watching go on. */
  next(paused: boolean): { readonly job: Job; readonly needsSandbox: boolean } | null {
    const records = this.store.merges().filter(record => this.repoOf(record.repo));
    const due = records.filter(record => record.notBefore <= this.now);
    const reverting = due.find(record => record.status === 'reverting');
    if (reverting) return this.guarded(reverting, signal => this.revert(reverting, signal));
    const watched = due.find(record => record.watching && (this.checked.get(record.ticketId) ?? 0) <= this.now);
    if (watched) return { needsSandbox: false, job: signal => this.watch(watched, signal) };
    if (paused) return null;
    const queued = due.find(record => record.status === 'queued' && this.repoOf(record.repo)?.merge && !this.store.repoState(record.repo).hold);
    if (queued) return this.guarded(queued, signal => this.merge(queued, signal), true);
    const fresh = this.unassessed();
    if (fresh) return { needsSandbox: false, job: signal => this.assess(fresh, signal) };
    const open = records.find(record => ['waiting', 'declined', 'failed'].includes(record.status) && (this.swept.get(record.repo) ?? 0) <= this.now);
    return open ? { needsSandbox: false, job: signal => this.sweep(open.repo, signal) } : null;
  }

  private guarded(record: MergeRecord, work: Job, needsSandbox = false): { readonly job: Job; readonly needsSandbox: boolean } {
    return {
      needsSandbox,
      job: async signal => {
        try {
          await work(signal);
        } catch (error) {
          if (signal.aborted) return;
          // Setup that is missing, or a push the repo will never take, does not get better by trying again.
          const final = error instanceof ConfigError || error instanceof PushRefused || error instanceof BranchMoved;
          this.log('merge trouble', { ticket: record.ticketId, error: messageOf(error) });
          const note = 'The main branch just changed. Trying again.';
          if (error instanceof MainMoved) this.say(record, record.status === 'queued' ? { kind: 'merge_wait', note, until: this.now + POLL_MS } : { kind: 'merge_error', note });
          else if (final) this.say(record, { kind: record.status === 'reverting' ? 'revert_failed' : 'merge_failed', note: messageOf(error) });
          else this.say(record, { kind: 'merge_error', note: messageOf(error) });
        }
      },
    };
  }

  /** False if the owner changed something in the meantime. */
  private say(record: MergeRecord, event: MergeEvent): boolean { return this.store.applyMerge(record, event, this.now); }

  private async place(name: string, signal: AbortSignal): Promise<Place> {
    const repo = this.repoOf(name);
    if (!repo) throw new ConfigError(`${name} is no longer listed in config.yml.`);
    const publisher = this.ctx.publisherFor(repo);
    const mirror = mirrorFor(this.ctx.config, repo, signal);
    const auth = await publisher.gitAuth(repo);
    return { repo, publisher, mirror, auth, head: await mirror.fetch(repo.base, auth) };
  }

  // Judging

  private unassessed(): Ticket | undefined {
    return this.store.tickets(['done']).find(ticket => ticket.kind === 'ticket' && ticket.candidate && ticket.base && this.repoOf(ticket.repo)?.merge
      && this.store.merge(ticket.id)?.sha !== ticket.candidate && (this.attempts.get(`${ticket.id}:${ticket.candidate}`)?.after ?? 0) <= this.now);
  }

  private async assess(ticket: Ticket, signal: AbortSignal): Promise<void> {
    const key = `${ticket.id}:${ticket.candidate}`;
    let reasons: readonly string[];
    try {
      reasons = await this.reasonsFor(ticket, signal);
    } catch (error) {
      if (signal.aborted) return;
      const count = (this.attempts.get(key)?.count ?? 0) + 1;
      this.attempts.set(key, { count, after: this.now + POLL_MS });
      this.log('could not judge finished work', { ticket: ticket.id, error: messageOf(error) });
      if (count < ASSESS_ATTEMPTS) return;
      reasons = [`Foundry could not judge it: ${messageOf(error).slice(0, 300)}`];
    }
    this.attempts.delete(key);
    if (this.store.saveAssessment(ticket, reasons, this.now)) this.log('judged finished work', { ticket: ticket.id, lowRisk: !reasons.length });
  }

  private async reasonsFor(ticket: Ticket, signal: AbortSignal): Promise<string[]> {
    const repo = this.repoOf(ticket.repo)!;
    const { files, diff, truncated } = await mirrorFor(this.ctx.config, repo, signal).changes(ticket.base!, ticket.candidate!);
    return riskReasons({ files, diff, truncated, candidate: ticket.candidate!, review: ticket.review, risky: repo.risky });
  }

  /** Notices work the owner merged without Foundry. */
  private async sweep(name: string, signal: AbortSignal): Promise<void> {
    this.swept.set(name, this.now + SWEEP_MS);
    try {
      const { repo, publisher, mirror, head } = await this.place(name, signal);
      for (const record of this.store.merges().filter(entry => entry.repo === name && ['waiting', 'declined', 'failed'].includes(entry.status))) {
        // One record that cannot be looked up, say after restoring a backup, must not hide the others.
        const merged = await mirror.isAncestor(record.sha, head).catch(() => false) || await publisher.isMerged(repo, branchFor({ id: record.ticketId }), record.sha);
        if (merged) this.say(record, { kind: 'merged_elsewhere' });
      }
    } catch (error) {
      if (!signal.aborted) this.log('could not look at the main branch', { repo: name, error: messageOf(error) });
    }
  }

  // Merging

  private wait(record: MergeRecord, note: string): void { this.say(record, { kind: 'merge_wait', note, until: this.now + POLL_MS }); }

  private async merge(record: MergeRecord, signal: AbortSignal): Promise<void> {
    const ticket = this.store.ticket(record.ticketId);
    const fail = (note: string): void => { this.say(record, { kind: 'merge_failed', note }); };
    if (ticket.candidate !== record.sha || !ticket.base) return fail('The work changed after it was judged.');
    const place = await this.place(record.repo, signal);
    const { mirror, head, repo, auth } = place;
    // Also true after a crash between the push and writing it down.
    if (await mirror.isAncestor(record.sha, head)) {
      if (!record.mergeSha || !await mirror.isAncestor(record.mergeSha, head)) { this.say(record, { kind: 'merged_elsewhere' }); return; }
      return this.finish(record, repo);
    }
    // Its own work alone would go in, without what it builds on.
    const earlier = ticket.after === null ? null : this.store.merge(ticket.after);
    if (earlier?.status === 'reverting' || earlier?.status === 'reverted') return fail(`It builds on #${ticket.after}, whose merge was undone. Start it over from ${repo.base}.`);
    // Otherwise this would bring another ticket's unmerged work along.
    if (!await mirror.isAncestor(ticket.base, head)) return this.waitForEarlier(record, ticket);
    const tip = await mirror.remoteTip(branchFor(ticket), auth);
    if (tip && tip !== record.sha) return fail(`${branchFor(ticket)} has commits Foundry has not seen. Merge it yourself, or take the ticket over and hand it back.`);
    if (!await this.ownChecksPassed(record, ticket, place)) return;
    const merged = await mirror.mergeCommit({ head, sha: record.sha, message: `Merge ticket ${ticket.id}: ${ticket.title}\n\nFoundry-Ticket: ${ticket.id}` });
    if (!merged) return fail(`It conflicts with the newest ${repo.base}. Take the ticket over to sort that out, or start it over from ${repo.base}.`);
    const problem = await this.checkMerged(ticket, merged, place, signal);
    if (problem) return fail(`Together with the newest ${repo.base}, its checks fail.\n${problem}`);
    signal.throwIfAborted();
    // Last look: the owner may have switched automatic merging off, or put the repo on hold.
    if (!this.store.mayStillMerge(record)) return;
    if (!this.say(record, { kind: 'merge_ready', mergeSha: merged })) return;
    await mirror.pushMain({ sha: merged, base: repo.base, head, auth });
    this.finish(record, repo);
  }

  private finish(record: MergeRecord, repo: RepoConfig): void {
    if (this.say(record, { kind: 'merged', watch: repo.publish === 'github' })) this.log('merged', { ticket: record.ticketId, by: record.by });
  }

  private waitForEarlier(record: MergeRecord, ticket: Ticket): void {
    const earlier = ticket.after === null ? null : this.store.merge(ticket.after);
    if (earlier && ['waiting', 'declined', 'queued', 'failed'].includes(earlier.status)) { this.wait(record, `Waiting for #${ticket.after} to be merged first.`); return; }
    this.say(record, { kind: 'merge_failed', note: 'It builds on work that is not on the main branch in that form. Start it over from main.' });
  }

  /** The checks the repo runs by itself on the pushed branch. */
  private async ownChecksPassed(record: MergeRecord, ticket: Ticket, { publisher, repo }: Place): Promise<boolean> {
    const { state, detail } = await publisher.ci(repo, record.sha);
    // Also after a pass: one quick check can finish before the others have even been listed.
    const settled = this.now - ticket.updatedAt >= (repo.publish === 'github' ? CI_GRACE_MS : 0);
    if (settled && (state === 'passed' || state === 'none')) return true;
    if (state === 'failed') this.say(record, { kind: 'merge_failed', note: `The repo's own checks failed: ${detail}` });
    else if (this.now - record.since > CI_LIMIT_MS) this.say(record, { kind: 'merge_failed', note: 'The repo’s own checks did not finish within 2 hours.' });
    else this.wait(record, 'Waiting for the repo’s own checks.');
    return false;
  }

  /** Checks the work together with the newest main, before anyone else gets it. */
  private async checkMerged(ticket: Ticket, sha: string, { mirror, repo, head }: Place, signal: AbortSignal): Promise<string | null> {
    const { store, ctx } = this;
    const runId = store.startRun(ticket.id, 'merge', null, this.now);
    try {
      const results = await ctx.sandbox.runChecks({
        runId: `run${runId}`, bundle: await mirror.bundle(sha), rules: await rulesAt(mirror, repo, head), timeoutMs: ctx.config.limits.checkMinutes * MINUTE, signal,
      });
      const path = logPath(ctx.config, runId);
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, results.map(entry => `=== ${entry.name}: ${entry.ok ? 'passed' : 'failed'}\n${entry.output}\n`).join('\n'));
      const failures = results.filter(entry => !entry.ok);
      store.endRun(runId, failures.length ? 'failed' : 'ok', failures.length ? 'checks_failed' : 'checks_passed', this.now);
      return failures.length ? failures.map(entry => `${entry.name} failed:\n${entry.output}`).join('\n\n') : null;
    } catch (error) {
      store.endRun(runId, signal.aborted ? 'cancelled' : 'failed', messageOf(error), this.now);
      throw error;
    }
  }

  // Afterwards

  /** Main breaking after a merge stops the repo. No checks at all counts as fine: the merged work was checked before the push. */
  private async watch(record: MergeRecord, signal: AbortSignal): Promise<void> {
    this.checked.set(record.ticketId, this.now + POLL_MS);
    const waited = this.now - record.since;
    try {
      const repo = this.repoOf(record.repo)!;
      const { state, detail } = record.mergeSha ? await this.ctx.publisherFor(repo).ci(repo, record.mergeSha) : { state: 'none' as const, detail: '' };
      if (state === 'failed') {
        this.say(record, { kind: 'main_broken', note: `The checks on ${repo.base} fail since #${record.ticketId} was merged: ${detail}` });
        this.log('main is broken', { ticket: record.ticketId, repo: record.repo });
      } else if ((state === 'passed' && waited >= CI_GRACE_MS) || (state === 'none' && waited > WATCH_GRACE_MS)) this.say(record, { kind: 'main_ok', note: null });
      else if (waited > CI_LIMIT_MS) this.say(record, { kind: 'main_ok', note: 'The repo’s own checks on main did not finish within 2 hours, so Foundry stopped watching.' });
    } catch (error) {
      if (signal.aborted) return;
      this.log('could not read the checks on main', { ticket: record.ticketId, error: messageOf(error) });
      if (waited > CI_LIMIT_MS) this.say(record, { kind: 'main_ok', note: `Foundry could not read the checks on main: ${messageOf(error).slice(0, 300)}` });
    }
  }

  /** Undoes the merge with a new commit. Not checked first, because main is usually broken at this point. */
  private async revert(record: MergeRecord, signal: AbortSignal): Promise<void> {
    const { mirror, head, repo, auth } = await this.place(record.repo, signal);
    const fail = (note: string): void => { this.say(record, { kind: 'revert_failed', note }); };
    if (!record.mergeSha || !await mirror.isAncestor(record.mergeSha, head)) return fail(`That merge is not on ${repo.base} any more.`);
    const message = `Revert ticket ${record.ticketId}\n\nThis reverts merge ${record.mergeSha}.\nFoundry-Reverts: ${record.mergeSha}`;
    // After a crash between the push and writing it down, undoing it again would bring the work back.
    if (!await mirror.hasRevert(record.mergeSha, head)) {
      const undone = await mirror.revertCommit({ head, merge: record.mergeSha, message });
      if (!undone) return fail('Later work changed the same lines, so it cannot be undone automatically.');
      await mirror.pushMain({ sha: undone, base: repo.base, head, auth });
    }
    if (this.say(record, { kind: 'reverted' })) this.log('reverted', { ticket: record.ticketId });
  }
}
