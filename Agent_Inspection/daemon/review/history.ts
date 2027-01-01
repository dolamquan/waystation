import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { TowerStore } from '../store/db.ts';
import { redact } from '../domain/text.ts';
import type {
  DiffFile, ReviewHistoryDiff, ReviewHistoryEntry, ReviewHistorySummary,
} from '../../shared/review.ts';
import { treeExists } from './snapshots.ts';
import { cachedTreeDiff } from './treeGit.ts';

const TABLE = 'review_history';
/** Oldest entries beyond this are dropped when a new one is recorded. */
export const MAX_HISTORY = 200;
/** Total diff lines a past review returns; later files come back without hunks. */
const MAX_HISTORY_LINES = 30_000;

export type NewHistoryEntry = Omit<ReviewHistoryEntry, 'id'>;

export class HistoryNotFoundError extends Error {}

function summarize(entry: ReviewHistoryEntry): ReviewHistorySummary {
  return {
    id: entry.id, agentId: entry.agentId, agentName: entry.agentName, vendor: entry.vendor, project: entry.project,
    decision: entry.decision, decidedAt: entry.decidedAt, scopeLabel: entry.scopeLabel, note: entry.note,
    fileCount: entry.files.length,
    additions: entry.files.reduce((sum, file) => sum + file.additions, 0),
    deletions: entry.files.reduce((sum, file) => sum + file.deletions, 0),
    commentCount: entry.comments.length,
  };
}

function withinBudget(files: readonly DiffFile[]): { files: DiffFile[]; truncated: boolean } {
  let budget = MAX_HISTORY_LINES;
  let truncated = false;
  const kept = files.map((file) => {
    const lines = file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
    const shown: DiffFile = { ...file, hunks: file.hunks.map((hunk) => ({ ...hunk, lines: hunk.lines.map((line) => ({ ...line, text: redact(line.text) })) })) };
    if (lines <= budget) { budget -= lines; return shown; }
    truncated = true;
    return { ...shown, hunks: [], truncated: true };
  });
  return { files: kept, truncated };
}

/** Finished reviews, persisted in the store so they leave the active list but can be reopened or removed. */
export class ReviewHistory {
  constructor(private readonly store: TowerStore) {}

  record(entry: NewHistoryEntry): ReviewHistoryEntry {
    const saved: ReviewHistoryEntry = { ...entry, id: randomUUID() };
    this.store.saveRecord(TABLE, saved);
    this.prune();
    return saved;
  }

  /** Newest first. */
  list(): ReviewHistorySummary[] {
    return this.all().map(summarize);
  }

  get(id: string): ReviewHistoryEntry {
    const entry = typeof id === 'string' ? this.store.loadRecord<ReviewHistoryEntry>(TABLE, id) : undefined;
    if (!entry) throw new HistoryNotFoundError('That review is no longer in your history.');
    return entry;
  }

  remove(id: string): void {
    if (!this.store.deleteRecord(TABLE, id)) throw new HistoryNotFoundError('That review is no longer in your history.');
  }

  /** The reviewed diff again, from the recorded base and tree, while git still has both. */
  async diff(id: string): Promise<ReviewHistoryDiff> {
    const entry = this.get(id);
    const empty = { files: [], truncated: false };
    if (!entry.cwd || !entry.baseRef || !entry.tree) return { ...empty, unavailable: 'This review did not record a snapshot, so only its summary is kept.' };
    if (!existsSync(entry.cwd)) return { ...empty, unavailable: 'The project folder no longer exists.' };
    // A commit resolves to its tree, so one check covers both snapshot trees and commits.
    const present = await Promise.all([treeExists(entry.cwd, entry.tree), treeExists(entry.cwd, entry.baseRef)]);
    if (!present.every(Boolean)) return { ...empty, unavailable: 'git has pruned this snapshot, so only the summary is kept.' };
    try {
      const diff = await cachedTreeDiff(entry.cwd, entry.baseRef, entry.tree);
      const shown = withinBudget(diff.files);
      return { files: shown.files, truncated: shown.truncated || diff.truncated };
    } catch (error) {
      return { ...empty, unavailable: `Could not rebuild the diff: ${(error as Error).message}` };
    }
  }

  private all(): ReviewHistoryEntry[] {
    return this.store.loadRecords<ReviewHistoryEntry>(TABLE).sort((a, b) => b.decidedAt - a.decidedAt);
  }

  private prune(): void {
    for (const stale of this.all().slice(MAX_HISTORY)) this.store.deleteRecord(TABLE, stale.id);
  }
}
