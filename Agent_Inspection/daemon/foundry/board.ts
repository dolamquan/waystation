import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readActivity, type ActivityEntry } from './activity.ts';
import { changedAt, isArchived, isSettled } from './archive.ts';
import { loadConfig, remoteOf } from './config.ts';
import { controlState, type ControlState } from './control.ts';
import { UNTIL_ENABLED } from './dispatcher.ts';
import type { MergeRecord, RepoState } from './merge.ts';
import { approvalHash, overrulable, planHash, type Decision, type Difficulty, type Plan, type Question, type Review, type Ticket, type TicketKind, type TicketStatus } from './pipeline.ts';
import { phoneState, type PhoneState } from './phone/link.ts';
import { branchFor } from './publisher.ts';
import { logPath, mirrorFor } from './stages.ts';
import { NotFound, Store, dispatcherRunning, type HistoryEntry, type RunRecord } from './store.ts';

/** What Waystation shows of Foundry. Read from its data folder, so it works whether or not Foundry is running. */

const RECENT = 40;

export interface FoundryCard {
  readonly id: number;
  readonly kind: TicketKind;
  readonly title: string;
  readonly repo: string;
  readonly status: TicketStatus;
  readonly reason: string | null;
  readonly question: Question | null;
  readonly questions: readonly Question[];
  /** Changes when a ticket is redirected, so an answer can say which question it is for. */
  readonly epoch: number;
  readonly approved: boolean;
  /** The commit that can be published although its reviewer objects. */
  readonly overrule: string | null;
  readonly result: string | null;
  /** What happens to the finished work. Null until it has been judged. */
  readonly merge: Pick<MergeRecord, 'sha' | 'status' | 'reasons' | 'by' | 'note' | 'since' | 'mergeSha'> | null;
  readonly difficulty: Difficulty;
  readonly parent: number | null;
  /** The ticket this one builds on, while that is not finished yet. */
  readonly waitingFor: { readonly id: number; readonly status: TicketStatus } | null;
  readonly createdAt: number;
  readonly queuedAt: number | null;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  /** The next attempt waits until then after a failure. */
  readonly retryAt: number | null;
  readonly repairs: number;
  readonly problems: number;
  readonly vendors: readonly string[];
  readonly active: { readonly vendor: string | null; readonly startedAt: number } | null;
  /** Finished or stopped, with nothing left for anyone to do. Only then can it be archived. */
  readonly settled: boolean;
  readonly archived: boolean;
  readonly changedAt: number;
}

export interface FoundryBoard extends ControlState {
  readonly configured: boolean;
  readonly home: string;
  readonly phone: PhoneState;
  readonly tickets: readonly FoundryCard[];
  readonly merging: readonly RepoState[];
  readonly recent: readonly (HistoryEntry & { readonly title: string })[];
  /** `until` is null when the agent stays off until someone signs it in again. */
  readonly unavailable: readonly { readonly vendor: string; readonly until: number | null; readonly reason: string }[];
  /** The last known use of each agent's plan. */
  readonly usage: readonly { readonly vendor: string; readonly label: string; readonly usedPercent: number; readonly resetsAt: number | null; readonly at: number }[];
}

export interface FoundryRun extends Pick<RunRecord, 'id' | 'stage' | 'vendor' | 'model' | 'status' | 'detail' | 'startedAt' | 'endedAt'> { readonly hasLog: boolean }

export interface FoundryTicketDetail {
  readonly id: number;
  readonly body: string;
  /** Sent back with an approval, so it only covers the text that was shown. */
  readonly hash: string;
  readonly acceptance: readonly string[];
  readonly plan: Plan | null;
  readonly children: readonly number[];
  readonly summary: string;
  /** `current` is false when it was about an earlier attempt. */
  readonly review: (Review & { readonly current: boolean }) | null;
  readonly decisions: readonly Decision[];
  readonly after: number | null;
  readonly where: { readonly place: string; readonly branch: string; readonly commit: string | null; readonly base: string | null; readonly pushed: boolean };
  readonly history: readonly HistoryEntry[];
  readonly runs: readonly FoundryRun[];
}

export interface FoundryChanges { readonly files: readonly { readonly path: string; readonly added: number; readonly removed: number }[]; readonly diff: string }

const databasePath = (home: string): string => join(home, 'foundry.db');

function withStore<T>(home: string, read: (store: Store) => T): T {
  const store = new Store(databasePath(home));
  try {
    return read(store);
  } finally {
    store.close();
  }
}

interface Facts { readonly runs: readonly RunRecord[]; readonly queuedAt: number | undefined; readonly after: Ticket | undefined; readonly merge: MergeRecord | undefined; readonly archivedAt: number | undefined; readonly running: boolean; readonly now: number }

function card(ticket: Ticket, { runs, queuedAt, after, merge, archivedAt, running, now }: Facts): FoundryCard {
  const { id, kind, title, repo, status, reason, question, questions, epoch, difficulty, parent, repairs, createdAt, updatedAt, prUrl, notBefore } = ticket;
  const approved = ticket.approvedHash !== null;
  // Runs left unfinished by a crash are not work in progress.
  const active = running ? runs.find(run => run.status === 'running') : undefined;
  return {
    id, kind, title, repo, status, reason, question, questions, epoch, approved, overrule: overrulable(ticket), difficulty, parent, repairs, createdAt, result: prUrl,
    merge: merge && status === 'done' && merge.sha === ticket.candidate ? merge : null,
    waitingFor: after && after.status !== 'done' ? { id: after.id, status: after.status } : null,
    queuedAt: queuedAt ?? (approved || kind === 'idea' ? createdAt : null),
    startedAt: runs[0]?.startedAt ?? null, finishedAt: status === 'done' ? updatedAt : null, retryAt: notBefore > now ? notBefore : null,
    problems: runs.filter(run => run.status === 'failed' || run.status === 'interrupted').length,
    vendors: [...new Set(runs.flatMap(run => run.vendor ?? []))],
    active: active ? { vendor: active.vendor, startedAt: active.startedAt } : null,
    settled: isSettled(ticket, merge), archived: isArchived(ticket, merge, archivedAt), changedAt: changedAt(ticket, merge),
  };
}

function runsByTicket(all: readonly RunRecord[]): Map<number, RunRecord[]> {
  const groups = new Map<number, RunRecord[]>();
  all.forEach(run => groups.set(run.ticketId, [...(groups.get(run.ticketId) ?? []), run]));
  return groups;
}

export function foundryBoard(home: string, now: number): FoundryBoard {
  const control = { ...controlState(home, dispatcherRunning(home)), phone: phoneState(home, now) };
  if (!existsSync(databasePath(home))) return { configured: existsSync(join(home, 'config.yml')), home, ...control, tickets: [], merging: [], recent: [], unavailable: [], usage: [] };
  return withStore(home, store => {
    const tickets = new Map(store.tickets().map(ticket => [ticket.id, ticket]));
    const runs = runsByTicket(store.allRuns());
    const queued = store.queuedTimes();
    const merges = new Map(store.merges().map(record => [record.ticketId, record]));
    const archived = store.archivedTimes();
    return {
      configured: true, home, ...control,
      tickets: [...tickets.values()].map(ticket => card(ticket, {
        runs: runs.get(ticket.id) ?? [], queuedAt: queued.get(ticket.id), after: tickets.get(ticket.after ?? 0), merge: merges.get(ticket.id), archivedAt: archived.get(ticket.id), running: control.running, now,
      })),
      merging: control.repos.map(repo => store.repoState(repo.name)),
      recent: store.recentHistory(RECENT).map(entry => ({ ...entry, title: tickets.get(entry.ticketId)?.title ?? '' })),
      unavailable: store.vendorBlocks(now).map(block => ({ ...block, until: block.until === UNTIL_ENABLED ? null : block.until })),
      usage: store.usage(now).map(({ vendor, limit }) => ({ vendor, label: limit.label, usedPercent: Math.round(limit.usedPercent ?? 0), resetsAt: limit.resetsAt ?? null, at: limit.observedAt })),
    };
  });
}

/** Tickets from before history was kept still get a timeline, made from their runs. */
function fromRuns(ticket: Ticket, runs: readonly RunRecord[]): HistoryEntry[] {
  const entry = (at: number, kind: string, detail = ''): HistoryEntry => ({ ticketId: ticket.id, at, kind, detail });
  return [
    entry(ticket.createdAt, 'added'),
    ...runs.flatMap(run => [entry(run.startedAt, 'started', [run.stage, run.vendor].filter(Boolean).join(' ')), ...(run.endedAt ? [entry(run.endedAt, run.detail in KNOWN ? run.detail : run.status)] : [])]),
  ];
}
const KNOWN = { built: 1, checks_passed: 1, checks_failed: 1, published: 1 };

export function foundryTicket(home: string, id: number): FoundryTicketDetail {
  if (!existsSync(databasePath(home))) throw new NotFound(`There is no ticket ${id}.`);
  return withStore(home, store => {
    const ticket = store.ticket(id);
    const { body, acceptance, summary, plan, decisions, review, after, candidate, base, pushedSha } = ticket;
    const runs = store.runs(id);
    const history = store.history(id);
    const repo = loadConfig(home).repos.find(entry => entry.name === ticket.repo);
    return {
      id, body, acceptance, summary, plan, decisions, after,
      review: review && { ...review, current: review.sha === candidate },
      hash: ticket.kind === 'idea' ? planHash(ticket) : approvalHash(ticket),
      children: ticket.kind === 'idea' ? store.tickets().filter(entry => entry.parent === id).map(entry => entry.id) : [],
      where: { place: repo ? remoteOf(repo) : ticket.repo, branch: branchFor(ticket), commit: candidate, base, pushed: candidate !== null && candidate === pushedSha },
      history: history.some(entry => entry.kind === 'added') ? history : [...fromRuns(ticket, runs.filter(run => run.startedAt < (history[0]?.at ?? Infinity))), ...history],
      runs: runs.map(run => ({ ...run, hasLog: existsSync(logPath({ home }, run.id)) })),
    };
  });
}

/** What an agent did in one run. */
export function foundryActivity(home: string, runId: number): ActivityEntry[] { return readActivity(logPath({ home }, runId)); }

export async function foundryChanges(home: string, id: number): Promise<FoundryChanges> {
  if (!existsSync(databasePath(home))) throw new NotFound(`There is no ticket ${id}.`);
  const { repo: name, base, candidate } = withStore(home, store => store.ticket(id));
  const config = loadConfig(home);
  const repo = config.repos.find(entry => entry.name === name);
  if (!repo || !base || !candidate) return { files: [], diff: '' };
  return mirrorFor(config, repo).changes(base, candidate);
}
