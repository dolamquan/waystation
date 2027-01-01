import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { PlanLimit } from '../usage/windowTypes.ts';
import { isArchived, isSettled } from './archive.ts';
import { MAX_LESSONS, findSame, surplus, tidy, type Lesson } from './lessons.ts';
import { LOCKED, advanceMerge, assessed, changeRepo, newRepoState, type MergeEvent, type MergeRecord, type RepoAction, type RepoState } from './merge.ts';
import { InvalidTransition, approvalHash, newIdea, newTicket, transition, upgrade, type Difficulty, type Ticket, type TicketEvent, type TicketInput, type TicketStatus } from './pipeline.ts';

export interface RunRecord {
  readonly id: number;
  readonly ticketId: number;
  readonly stage: string;
  readonly vendor: string | null;
  /** The model Foundry asked for. Null when the agent chose, or for runs from before this was kept. */
  readonly model: string | null;
  readonly status: 'running' | 'ok' | 'failed' | 'interrupted' | 'cancelled';
  readonly detail: string;
  readonly startedAt: number;
  readonly endedAt: number | null;
}

export interface VendorBlock { readonly vendor: string; readonly until: number; readonly reason: string }

/** One line in a ticket's history. */
export interface HistoryEntry { readonly ticketId: number; readonly at: number; readonly kind: string; readonly detail: string }

export class NotFound extends Error {}
export class AlreadyRunning extends Error {}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL, doc TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS tickets_status ON tickets(status);
  CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ticketId INTEGER NOT NULL REFERENCES tickets(id), stage TEXT NOT NULL, vendor TEXT,
    status TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', startedAt INTEGER NOT NULL, endedAt INTEGER);
  CREATE TABLE IF NOT EXISTS history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ticketId INTEGER NOT NULL REFERENCES tickets(id), at INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS history_ticket ON history(ticketId);
  CREATE TABLE IF NOT EXISTS vendor_blocks (vendor TEXT PRIMARY KEY, until INTEGER NOT NULL, reason TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS vendor_usage (vendor TEXT NOT NULL, window TEXT NOT NULL, doc TEXT NOT NULL, PRIMARY KEY (vendor, window));
  CREATE TABLE IF NOT EXISTS merges (ticketId INTEGER PRIMARY KEY REFERENCES tickets(id), doc TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS repo_state (repo TEXT PRIMARY KEY, doc TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS archived (ticketId INTEGER PRIMARY KEY REFERENCES tickets(id), at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS lessons (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, text TEXT NOT NULL, by TEXT NOT NULL, ticketId INTEGER, at INTEGER NOT NULL);
`;
const BUSY_TIMEOUT_MS = 5_000;
const MAX_DETAIL = 2_000;

/** What an event adds to the history besides its kind. */
function detailOf(event: TicketEvent): string {
  switch (event.kind) {
    case 'built': return event.summary;
    case 'needs_decision': return event.question.text;
    case 'asked': return event.questions.map(question => question.text).join('\n');
    case 'answers': return event.texts.join('\n');
    case 'answer': case 'revise': case 'steer': return event.text;
    case 'proposed': return `${event.plan.tickets.length} tickets`;
    case 'checks_failed': return event.output;
    case 'stage_failed': case 'block': case 'nothing_new': return event.message;
    case 'reviewed': return [event.review.summary, ...event.review.findings.map(({ severity, file, problem }) => `${severity}${file ? `, ${file}` : ''}: ${problem}`)].join('\n');
    case 'review_skipped': return event.why;
    case 'published': return event.url;
    default: return '';
  }
}

/** All durable state. The dispatcher and the command line use it from separate processes. */
export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`);
    this.db.exec(SCHEMA);
    this.addModelColumn();
  }

  /** For data from before runs kept their model. Waystation and Foundry can both get here at once. */
  private addModelColumn(): void {
    const exists = (): boolean => this.db.prepare('PRAGMA table_info(runs)').all().some(column => column.name === 'model');
    if (!exists()) this.atomically(() => { if (!exists()) this.db.exec('ALTER TABLE runs ADD COLUMN model TEXT'); });
  }

  close(): void { this.db.close(); }

  private atomically<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private insert(draft: Omit<Ticket, 'id'>, now: number): Ticket {
    const { lastInsertRowid } = this.db.prepare('INSERT INTO tickets (status, doc) VALUES (?, ?)').run(draft.status, JSON.stringify(draft));
    const id = Number(lastInsertRowid);
    this.record(id, 'added', '', now);
    return { ...draft, id };
  }

  private record(ticketId: number, kind: string, detail: string, now: number): void {
    this.db.prepare('INSERT INTO history (ticketId, at, kind, detail) VALUES (?, ?, ?, ?)').run(ticketId, now, kind, detail.slice(-MAX_DETAIL));
  }

  private advance(ticket: Ticket, event: TicketEvent, now: number): Ticket {
    if ((event.kind === 'steer' || event.kind === 'take_over') && ticket.status === 'done') this.refuseIfMerged(ticket, event.kind);
    const next = this.save(transition(ticket, event, now));
    this.record(ticket.id, event.kind, detailOf(event), now);
    if (event.kind === 'accept') this.learnFrom(next, now);
    return next;
  }

  addTicket(input: TicketInput & { readonly difficulty?: Difficulty }, now: number): Ticket {
    return this.atomically(() => this.insert(newTicket(input, now), now));
  }

  addIdea(input: { readonly repo: string; readonly text: string }, now: number): Ticket {
    return this.atomically(() => this.insert(newIdea(input, now), now));
  }

  /** Approves the plan exactly as it was read, and queues its tickets with it. */
  acceptPlan(id: number, hash: string, now: number): Ticket[] {
    return this.atomically(() => {
      const idea = this.advance(this.ticket(id), { kind: 'accept', hash }, now);
      const created: Ticket[] = [];
      for (const { after, ...text } of idea.plan?.tickets ?? []) {
        const input = { ...text, repo: idea.repo };
        const draft = this.insert({ ...newTicket(input, now), parent: id, after: after === null ? null : created[after - 1]!.id }, now);
        created.push(this.advance(draft, { kind: 'approve', hash: approvalHash(input) }, now));
      }
      return created;
    });
  }

  history(ticketId: number): HistoryEntry[] {
    return this.db.prepare('SELECT ticketId, at, kind, detail FROM history WHERE ticketId = ? ORDER BY id').all(ticketId) as unknown as HistoryEntry[];
  }

  recentHistory(limit: number): HistoryEntry[] {
    return this.db.prepare('SELECT ticketId, at, kind, detail FROM history ORDER BY id DESC LIMIT ?').all(limit) as unknown as HistoryEntry[];
  }

  /** When each ticket was last queued. */
  queuedTimes(): Map<number, number> {
    const rows = this.db.prepare("SELECT ticketId, MAX(at) AS at FROM history WHERE kind IN ('approve', 'retry', 'answer', 'answers', 'revise', 'overrule', 'steer', 'hand_back') GROUP BY ticketId").all();
    return new Map(rows.map(row => [Number(row.ticketId), Number(row.at)]));
  }

  allRuns(): RunRecord[] {
    return this.db.prepare('SELECT * FROM runs ORDER BY id').all() as unknown as RunRecord[];
  }

  ticket(id: number): Ticket {
    const row = this.db.prepare('SELECT id, doc FROM tickets WHERE id = ?').get(id);
    if (!row) throw new NotFound(`There is no ticket ${id}.`);
    return upgrade({ ...JSON.parse(String(row.doc)), id: Number(row.id) });
  }

  tickets(statuses?: readonly TicketStatus[]): Ticket[] {
    const filter = statuses ? `WHERE status IN (${statuses.map(() => '?').join(',')})` : '';
    return this.db.prepare(`SELECT id, doc FROM tickets ${filter} ORDER BY id`).all(...(statuses ?? []))
      .map(row => upgrade({ ...JSON.parse(String(row.doc)), id: Number(row.id) }));
  }

  private save(ticket: Ticket): Ticket {
    const { id, ...doc } = ticket;
    this.db.prepare('UPDATE tickets SET status = ?, doc = ? WHERE id = ?').run(ticket.status, JSON.stringify(doc), id);
    return ticket;
  }

  /** Applies an event to the ticket as it is now, so a stale caller cannot undo someone else's change. */
  applyEvent(id: number, event: TicketEvent, now: number): Ticket {
    return this.atomically(() => this.advance(this.ticket(id), event, now));
  }

  /** Applies the result of a run, unless the ticket was redirected since the run began. */
  applyResult(from: Pick<Ticket, 'id' | 'status' | 'epoch'>, event: TicketEvent, now: number): boolean {
    return this.atomically(() => {
      const current = this.ticket(from.id);
      if (current.status !== from.status || current.epoch !== from.epoch) return false;
      this.advance(current, event, now);
      return true;
    });
  }

  recordPush(id: number, sha: string): void {
    this.atomically(() => this.save({ ...this.ticket(id), pushedSha: sha }));
  }

  /** Saves the work of a build that ended early, unless something else has replaced it since. */
  recordProgress(from: Ticket, { sha, base, main, by }: { readonly sha: string; readonly base: string; readonly main: string; readonly by: string }): void {
    this.atomically(() => {
      const current = this.ticket(from.id);
      if (current.epoch <= from.epoch || current.candidate !== from.candidate || !['build', 'handover'].includes(current.status)) return;
      this.save({ ...current, candidate: sha, base, main, authors: [...current.authors.filter(name => name !== by), by] });
    });
  }

  // Lessons

  lessons(repo?: string): Lesson[] {
    const rows = repo === undefined ? this.db.prepare('SELECT * FROM lessons ORDER BY id').all() : this.db.prepare('SELECT * FROM lessons WHERE repo = ? ORDER BY id').all(repo);
    return rows as unknown as Lesson[];
  }

  private learn(repo: string, raw: string, by: Lesson['by'], ticketId: number | null, now: number): boolean {
    const text = tidy(raw);
    if (!text) return false;
    const before = this.lessons(repo);
    const known = findSame(before, text);
    // The owner's word counts for more: it reaches the reviewer and is never dropped.
    if (known && known.by === 'agent' && by === 'you') this.forget(known.id);
    else if (known) return false;
    if (before.filter(lesson => lesson.by === 'you').length >= MAX_LESSONS) {
      if (by === 'agent') return false;
      throw new InvalidTransition(`This repo already has ${MAX_LESSONS} lessons from you. Forget one first.`);
    }
    this.db.prepare('INSERT INTO lessons (repo, text, by, ticketId, at) VALUES (?, ?, ?, ?, ?)').run(repo, text, by, ticketId, now);
    surplus(this.lessons(repo)).forEach(lesson => this.forget(lesson.id));
    return true;
  }

  /** What an agent learned counts only once the owner accepted its work. Until then it is only the agent's word. */
  private learnFrom(ticket: Ticket, now: number): void {
    const { id, repo, lesson } = ticket;
    if (!lesson) return;
    if (this.learn(repo, lesson, 'agent', id, now)) this.record(id, 'learned', lesson, now);
    // Used up, so a lesson the owner forgets does not come back with the ticket's next change.
    this.save({ ...ticket, lesson: null });
  }

  /** False if it is there already. */
  addLesson(repo: string, text: string, now: number): boolean { return this.atomically(() => this.learn(repo, text, 'you', null, now)); }

  forget(id: number): void { this.db.prepare('DELETE FROM lessons WHERE id = ?').run(id); }

  // Archive

  archivedTimes(): Map<number, number> {
    return new Map(this.db.prepare('SELECT ticketId, at FROM archived').all().map(row => [Number(row.ticketId), Number(row.at)]));
  }

  private putAway(id: number, now: number): void { this.db.prepare('INSERT OR REPLACE INTO archived (ticketId, at) VALUES (?, ?)').run(id, now); }

  archive(id: number, now: number): void {
    this.atomically(() => {
      if (!isSettled(this.ticket(id), this.merge(id))) throw new InvalidTransition(`#${id} is not finished yet, or still needs a decision from you.`);
      this.putAway(id, now);
    });
  }

  /** Archives everything that is finished. Returns how many tickets that moved. */
  archiveFinished(now: number): number {
    return this.atomically(() => {
      const merges = new Map(this.merges().map(record => [record.ticketId, record]));
      const already = this.archivedTimes();
      const finished = this.tickets(['done', 'stopped']).filter(ticket => isSettled(ticket, merges.get(ticket.id)) && !isArchived(ticket, merges.get(ticket.id), already.get(ticket.id)));
      finished.forEach(ticket => this.putAway(ticket.id, now));
      return finished.length;
    });
  }

  unarchive(id: number): void { this.db.prepare('DELETE FROM archived WHERE ticketId = ?').run(this.ticket(id).id); }

  // Merging

  merges(): MergeRecord[] {
    return this.db.prepare('SELECT doc FROM merges ORDER BY ticketId').all().map(row => JSON.parse(String(row.doc)) as MergeRecord);
  }

  merge(ticketId: number): MergeRecord | null {
    const row = this.db.prepare('SELECT doc FROM merges WHERE ticketId = ?').get(ticketId);
    return row ? JSON.parse(String(row.doc)) as MergeRecord : null;
  }

  repoState(repo: string): RepoState {
    const row = this.db.prepare('SELECT doc FROM repo_state WHERE repo = ?').get(repo);
    return row ? JSON.parse(String(row.doc)) as RepoState : newRepoState(repo);
  }

  private saveMerge(record: MergeRecord): void { this.db.prepare('INSERT OR REPLACE INTO merges (ticketId, doc) VALUES (?, ?)').run(record.ticketId, JSON.stringify(record)); }
  private saveRepo(state: RepoState): void {
    this.db.prepare('INSERT OR REPLACE INTO repo_state (repo, doc) VALUES (?, ?)').run(state.repo, JSON.stringify(state));
    // What Foundry was about to merge by itself goes back to being the owner's choice. With a merge commit, the push may be under way.
    if (!state.auto) this.merges().filter(record => record.repo === state.repo && record.status === 'queued' && record.by === 'foundry' && !record.mergeSha).forEach(record => this.saveMerge({ ...record, status: 'waiting', by: null, note: null }));
  }

  /** Also forgets the verdict, so whatever comes back is judged afresh. */
  private refuseIfMerged(ticket: Ticket, kind: 'steer' | 'take_over'): void {
    const record = this.merge(ticket.id);
    // The branch is still part of main's history, so git would take only what comes after the undone work.
    if (record?.status === 'reverted' && kind === 'take_over') throw new InvalidTransition(`The merge of #${ticket.id} was undone, so its branch cannot be merged again. Say what should change instead, or add a new ticket.`);
    if (record && record.sha === ticket.candidate && LOCKED.includes(record.status)) throw new InvalidTransition(`#${ticket.id} has been merged, or is about to be. Add a new ticket for the change.`);
    this.db.prepare('DELETE FROM merges WHERE ticketId = ?').run(ticket.id);
  }

  /** Files the verdict on finished work, unless the ticket changed while it was being judged. */
  saveAssessment({ id, candidate }: Ticket, reasons: readonly string[], now: number): boolean {
    return this.atomically(() => {
      const ticket = this.ticket(id);
      if (ticket.status !== 'done' || !candidate || ticket.candidate !== candidate || this.merge(id)?.sha === candidate) return false;
      this.saveMerge(assessed({ ticketId: id, repo: ticket.repo, sha: candidate, reasons }, this.repoState(ticket.repo), now));
      this.record(id, 'assessed', reasons.length ? reasons.join('\n') : 'Low risk', now);
      return true;
    });
  }

  private advanceMerge(record: MergeRecord, event: MergeEvent, now: number): void {
    const next = advanceMerge({ record, repo: this.repoState(record.repo) }, event, now);
    this.saveMerge(next.record);
    this.saveRepo(next.repo);
    // What was learned from work that had to be undone may be just as wrong.
    if (next.record.status === 'reverted') this.db.prepare("DELETE FROM lessons WHERE ticketId = ? AND by = 'agent'").run(record.ticketId);
    const justMerged = next.record.status === 'merged' && record.status !== 'merged' && record.status !== 'reverting';
    if (next.record.status !== record.status) this.record(record.ticketId, event.kind, 'note' in event ? event.note ?? '' : '', now);
    if (justMerged) this.learnFrom(this.ticket(record.ticketId), now);
  }

  /** Applies what Foundry found out, unless the record moved on since. */
  applyMerge(from: MergeRecord, event: MergeEvent, now: number): boolean {
    return this.atomically(() => {
      const current = this.merge(from.ticketId);
      if (!current || current.sha !== from.sha || current.status !== from.status) return false;
      this.advanceMerge(current, event, now);
      return true;
    });
  }

  /** Applies what the owner decided about finished work. */
  decideMerge(ticketId: number, event: MergeEvent, now: number): void {
    this.atomically(() => {
      const record = this.merge(ticketId);
      const ticket = this.ticket(ticketId);
      if (!record || ticket.status !== 'done' || ticket.candidate !== record.sha) throw new InvalidTransition(`#${ticketId} has no finished work to decide about yet.`);
      this.advanceMerge(record, event, now);
    });
  }

  mayStillMerge(record: MergeRecord): boolean {
    const current = this.merge(record.ticketId);
    const { hold, auto } = this.repoState(record.repo);
    return current?.sha === record.sha && current.status === 'queued' && !hold && (current.by === 'you' || auto);
  }

  changeRepo(repo: string, action: RepoAction, ticketId?: number): void {
    this.atomically(() => {
      this.saveRepo(changeRepo(this.repoState(repo), action, ticketId));
      // The owner looked at it, so it needs nobody any more. It can still be undone.
      if (action === 'carry_on') this.merges().filter(record => record.repo === repo && record.status === 'broken').forEach(record => this.saveMerge({ ...record, status: 'merged' }));
    });
  }

  /** A consistent copy, also while Foundry is working. */
  backUp(path: string): void { this.db.prepare('VACUUM INTO ?').run(path); }

  startRun(ticketId: number, stage: string, vendor: string | null, now: number): number {
    this.record(ticketId, 'started', vendor ? `${stage} ${vendor}` : stage, now);
    return Number(this.db.prepare("INSERT INTO runs (ticketId, stage, vendor, status, startedAt) VALUES (?, ?, ?, 'running', ?)")
      .run(ticketId, stage, vendor, now).lastInsertRowid);
  }

  recordModel(runId: number, model: string | null): void { this.db.prepare('UPDATE runs SET model = ? WHERE id = ?').run(model, runId); }

  endRun(id: number, status: RunRecord['status'], detail: string, now: number): void {
    this.db.prepare('UPDATE runs SET status = ?, detail = ?, endedAt = ? WHERE id = ?').run(status, detail.slice(0, MAX_DETAIL), now, id);
  }

  runs(ticketId: number): RunRecord[] {
    return this.db.prepare('SELECT * FROM runs WHERE ticketId = ? ORDER BY id').all(ticketId) as unknown as RunRecord[];
  }

  unfinishedRuns(): RunRecord[] {
    return this.db.prepare("SELECT * FROM runs WHERE status = 'running' ORDER BY id").all() as unknown as RunRecord[];
  }

  /** A shorter block never replaces a longer one. */
  blockVendor(vendor: string, until: number, reason: string): void {
    this.db.prepare('INSERT INTO vendor_blocks (vendor, until, reason) VALUES (?, ?, ?) ON CONFLICT(vendor) DO UPDATE SET until = excluded.until, reason = excluded.reason WHERE excluded.until >= until').run(vendor, until, reason.slice(0, MAX_DETAIL));
  }

  unblockVendor(vendor: string): void {
    this.db.prepare('UPDATE vendor_blocks SET until = 0 WHERE vendor = ?').run(vendor);
  }

  recordUsage(vendor: string, limits: readonly PlanLimit[]): void {
    const put = this.db.prepare('INSERT OR REPLACE INTO vendor_usage (vendor, window, doc) VALUES (?, ?, ?)');
    limits.forEach(limit => { put.run(vendor, limit.window, JSON.stringify(limit)); });
  }

  /** Readings still worth showing: a window that has reset since says nothing about now. */
  usage(now: number): { readonly vendor: string; readonly limit: PlanLimit }[] {
    return this.db.prepare('SELECT vendor, doc FROM vendor_usage ORDER BY vendor, window').all()
      .map(row => ({ vendor: String(row.vendor), limit: JSON.parse(String(row.doc)) as PlanLimit }))
      .filter(({ limit }) => (limit.resetsAt ?? Infinity) > now);
  }

  vendorBlocks(now: number): VendorBlock[] {
    return this.db.prepare('SELECT * FROM vendor_blocks WHERE until > ?').all(now) as unknown as VendorBlock[];
  }
}

const LOCK_WAIT_MS = 1_000;
const lockPath = (home: string): string => join(home, 'dispatcher.lock');

/** Whether a dispatcher holds the lock. Only looks: it never takes the lock itself. */
export function dispatcherRunning(home: string): boolean {
  if (!existsSync(lockPath(home))) return false;
  const db = new DatabaseSync(lockPath(home), { readOnly: true });
  try {
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    return false;
  } catch {
    return true;
  } finally {
    db.close();
  }
}

/** Held for the life of the dispatcher. The operating system releases it if the process dies. */
export function acquireDispatcherLock(home: string): () => void {
  // The short wait lets a passing `dispatcherRunning` look finish.
  const db = new DatabaseSync(lockPath(home), { timeout: LOCK_WAIT_MS });
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch {
    db.close();
    throw new AlreadyRunning('Foundry is already running with this data folder.');
  }
  return () => db.close();
}
