import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { noFilterConfig, runGit } from '../outputs/git.ts';
import type { TowerStore } from '../store/db.ts';
import type { Agent, AgentEvent } from '../domain/types.ts';

/**
 * Review snapshots: the whole working tree (tracked and untracked, minus ignored files) written as a git tree
 * object, without touching the user's branch, index or stash. A private copy of the index is staged with
 * `git add -A` and turned into a tree with `write-tree`. No ref points at the tree, so `git log --all` never
 * shows it; git's own garbage collection drops it once it is unreachable and older than gc.pruneExpire
 * (two weeks by default). A pruned snapshot is reported as expired.
 */

export type SnapshotKind = 'session' | 'turn' | 'approved' | 'pre-revert';

export interface SnapshotRecord {
  readonly id: string;
  readonly agentId: string;
  readonly cwd: string;
  readonly tree: string;
  readonly ts: number;
  readonly kind: SnapshotKind;
  /** The turn's prompt was recorded this long before the snapshot ran: edits in between count as the previous turn's. */
  readonly lateByMs?: number;
}

const TABLE = 'review_snapshots';
const TREE_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MAX_TURNS_PER_AGENT = 60;
const MAX_OTHER_PER_AGENT = 20;
/** A second snapshot for the same agent within this window is skipped (duplicate prompt events). */
const DEBOUNCE_MS = 3000;
/** A prompt event older than this when it arrives came from a transcript scan, not a live hook. */
const LATE_EVENT_MS = 5000;
const SNAPSHOT_BUFFER = 64 * 1024 * 1024;

export class SnapshotError extends Error {}

export const isTreeId = (value: unknown): value is string => typeof value === 'string' && TREE_ID.test(value);

interface RepoPaths {
  readonly root: string;
  /** The repository's real index, absolute; empty when git could not name it. */
  readonly index: string;
}

/** Repository top and index path per folder: they never change while the folder exists, and each lookup is a git process. */
const repoPaths = new Map<string, Promise<RepoPaths>>();

async function lookupRepo(cwd: string): Promise<RepoPaths> {
  const top = await runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (top.missing) throw new SnapshotError('git is not installed or not on PATH.');
  if (top.code !== 0) throw new SnapshotError('This folder is not a git repository.');
  const root = top.stdout.trim();
  const indexPath = await runGit(root, ['rev-parse', '--git-path', 'index']);
  const realIndex = indexPath.code === 0 ? indexPath.stdout.trim() : '';
  return { root, index: realIndex && (isAbsolute(realIndex) ? realIndex : resolve(root, realIndex)) };
}

/** Cached per folder; a failure is not cached, so `git init` or installing git later is picked up. */
function repoFor(cwd: string): Promise<RepoPaths> {
  const cached = repoPaths.get(cwd);
  if (cached) return cached;
  const lookup = lookupRepo(cwd);
  repoPaths.set(cwd, lookup);
  lookup.catch(() => { if (repoPaths.get(cwd) === lookup) repoPaths.delete(cwd); });
  return lookup;
}

/** Writes the working tree of the repository containing `cwd` as a tree object; returns its id. */
export async function snapshotTree(cwd: string): Promise<string> {
  const { root, index } = await repoFor(cwd);
  if (!existsSync(root)) { repoPaths.delete(cwd); throw new SnapshotError('This folder is not a git repository.'); }
  const dir = await mkdtemp(join(tmpdir(), 'waystation-snap-'));
  const indexFile = join(dir, 'index');
  try {
    // Starting from a copy of the real index keeps git's stat cache, so unchanged files are not re-hashed.
    if (index && existsSync(index)) await copyFile(index, indexFile);
    // Repository-defined clean filters would run as the daemon: every one is disabled for this add.
    // Read on every snapshot (never cached): an agent can add a filter to the config at any time.
    const config = await noFilterConfig(root);
    const added = await runGit(root, ['add', '-A', '--', '.'], true, { indexFile, maxBuffer: SNAPSHOT_BUFFER, config });
    if (added.code !== 0) throw new SnapshotError(`Could not record the working tree: ${added.stderr.trim().split('\n')[0] || 'git add failed'}`);
    const tree = await runGit(root, ['write-tree'], true, { indexFile, config });
    const id = tree.stdout.trim();
    if (tree.code !== 0 || !isTreeId(id)) throw new SnapshotError('Could not record the working tree.');
    return id;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The tree object still exists (it is pruned some time after it becomes unreachable). */
export async function treeExists(cwd: string, tree: string): Promise<boolean> {
  if (!isTreeId(tree)) return false;
  const key = `${cwd}\0${tree}`;
  const seenAt = presentTrees.get(key);
  if (seenAt !== undefined && Date.now() - seenAt < TREE_SEEN_MS) return true;
  const exists = (await runGit(cwd, ['cat-file', '-e', `${tree}^{tree}`], false)).code === 0;
  if (exists) rememberTree(key);
  else presentTrees.delete(key);
  return exists;
}

/**
 * Trees confirmed to exist, and when. git prunes an unreachable tree only after gc.pruneExpire (two weeks by
 * default), so a tree seen in the last hour is still there: the check is a git process per review refresh otherwise.
 */
const presentTrees = new Map<string, number>();
const TREE_SEEN_MS = 60 * 60 * 1000;
const MAX_SEEN_TREES = 500;

function rememberTree(key: string): void {
  presentTrees.delete(key);
  presentTrees.set(key, Date.now());
  if (presentTrees.size > MAX_SEEN_TREES) presentTrees.delete(presentTrees.keys().next().value as string);
}

export interface SnapshotDeps {
  readonly store: TowerStore;
  readonly agent: (agentId: string) => Agent | undefined;
  readonly now?: () => number;
  /** Replaced in tests. */
  readonly snapshot?: (cwd: string) => Promise<string>;
}

/** Takes and remembers snapshots per agent: at the start of its session, of each turn, at approval and before a revert. */
export class ReviewSnapshots {
  private readonly lastTaken = new Map<string, number>();
  private readonly seenAgents = new Set<string>();
  /** One snapshot at a time per folder: `git add` on the same repository must not race. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly pending = new Set<Promise<unknown>>();
  /** A `current()` per folder that is queued but has not started its snapshot yet. */
  private readonly waitingCurrent = new Map<string, Promise<string>>();

  constructor(private readonly deps: SnapshotDeps) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }

  list(agentId: string): SnapshotRecord[] {
    return this.deps.store.loadRecords<SnapshotRecord>(TABLE).filter((record) => record.agentId === agentId).sort((a, b) => a.ts - b.ts);
  }

  get(id: string): SnapshotRecord | undefined {
    return this.deps.store.loadRecord<SnapshotRecord>(TABLE, id);
  }

  latest(agentId: string, kinds: readonly SnapshotKind[]): SnapshotRecord | undefined {
    return this.list(agentId).filter((record) => kinds.includes(record.kind)).at(-1);
  }

  /** Waits for snapshots started by events (tests and orderly shutdown). */
  async settle(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  /** Runs one git operation on a folder after any snapshot already queued there. */
  private queued<T>(cwd: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(cwd) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(work);
    this.queues.set(cwd, run);
    const tracked: Promise<unknown> = run.catch(() => undefined).finally(() => {
      this.pending.delete(tracked);
      if (this.queues.get(cwd) === run) this.queues.delete(cwd);
    });
    this.pending.add(tracked);
    return run;
  }

  /**
   * The current tree, without recording it (review refreshes, the gate). Callers that arrive while a request
   * for the same folder is still queued (not yet started) share it: its snapshot starts after all of them asked,
   * so it is just as fresh, and a burst of refreshes costs one `git add` instead of one each.
   */
  current(cwd: string): Promise<string> {
    const waiting = this.waitingCurrent.get(cwd);
    if (waiting) return waiting;
    const run = this.queued(cwd, () => {
      if (this.waitingCurrent.get(cwd) === run) this.waitingCurrent.delete(cwd);
      return (this.deps.snapshot ?? snapshotTree)(cwd);
    });
    this.waitingCurrent.set(cwd, run);
    run.catch(() => undefined).finally(() => { if (this.waitingCurrent.get(cwd) === run) this.waitingCurrent.delete(cwd); });
    return run;
  }

  /** Records a snapshot now, serialised per folder. */
  take(agentId: string, cwd: string, kind: SnapshotKind, lateByMs?: number): Promise<SnapshotRecord> {
    return this.queued(cwd, async () => {
      const tree = await (this.deps.snapshot ?? snapshotTree)(cwd);
      const ts = this.now();
      const record: SnapshotRecord = { id: `${agentId}|${ts}|${kind}`, agentId, cwd, tree, ts, kind, ...(lateByMs && lateByMs > 0 ? { lateByMs } : {}) };
      this.deps.store.saveRecord(TABLE, record);
      this.prune(agentId);
      return record;
    });
  }

  /** Snapshots exist for this agent (checked once per daemon run, then remembered). */
  private known(agentId: string): boolean {
    if (this.seenAgents.has(agentId)) return true;
    if (this.list(agentId).length === 0) return false;
    this.seenAgents.add(agentId);
    return true;
  }

  /** Called for every recorded event: a new prompt or turn start snapshots the tree before the agent edits it. */
  observe(event: AgentEvent): void {
    const startsTurn = event.kind === 'prompt' || (event.kind === 'status' && event.summary === 'turn started');
    const known = this.known(event.agentId);
    if (known && !startsTurn) return;
    const agent = this.deps.agent(event.agentId);
    // Stopped sessions replayed from transcripts at startup cannot change files: no snapshot for them.
    if (!agent?.cwd || agent.observation || agent.status === 'stopped') return;
    const now = this.now();
    if (now - (this.lastTaken.get(event.agentId) ?? 0) < DEBOUNCE_MS) return;
    this.lastTaken.set(event.agentId, now);
    // Marked only once a snapshot is actually attempted, so an early event without a folder does not skip the session baseline.
    this.seenAgents.add(event.agentId);
    const lateBy = startsTurn && now - event.ts > LATE_EVENT_MS ? now - event.ts : undefined;
    // Not a git repository, or git is missing: the review then compares with the last commit instead.
    this.take(event.agentId, agent.cwd, known ? 'turn' : 'session', lateBy).catch(() => undefined);
  }

  /** Keeps the first session baseline, the latest approvals and reverts (what reviews point at), and recent turns. */
  private prune(agentId: string): void {
    const all = this.list(agentId);
    const keep = new Set([
      ...all.filter((record) => record.kind === 'session').slice(0, 1),
      ...all.filter((record) => record.kind === 'approved').slice(-MAX_OTHER_PER_AGENT),
      ...all.filter((record) => record.kind === 'pre-revert').slice(-MAX_OTHER_PER_AGENT),
      ...all.filter((record) => record.kind === 'turn').slice(-MAX_TURNS_PER_AGENT),
    ].map((record) => record.id));
    for (const record of all) if (!keep.has(record.id)) this.deps.store.deleteRecord(TABLE, record.id);
  }
}
