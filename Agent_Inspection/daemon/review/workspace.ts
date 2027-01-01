import { createHash } from 'node:crypto';
import type { Agent, AgentEvent } from '../domain/types.ts';
import { redact } from '../domain/text.ts';
import { recordedChecks } from '../outputs/review.ts';
import {
  REVIEW_SCOPES, SCOPE_LABEL,
  type DiffFile, type ReviewCheck, type RiskFlag, type ReviewComment, type ReviewFile, type ReviewScope, type RuleSuggestion, type ScopeOption,
} from '../../shared/review.ts';
import { pathKey, type Attribution } from './attribution.ts';
import { readingRank, riskFlags, riskScore } from './risk.ts';
import { type ReviewSnapshots, type SnapshotRecord, treeExists } from './snapshots.ts';
import { branchBase, EMPTY_TREE, headCommit } from './treeGit.ts';

export interface ReviewState {
  readonly id: string;
  readonly approvedTree?: string;
  readonly approvedAt?: number;
  readonly approvedSnapshotId?: string;
  /** Per file: digest of the diff when it was marked viewed. A later change un-views it. */
  readonly viewed: Readonly<Record<string, string>>;
  readonly gate: boolean;
  readonly undoSnapshotId?: string;
  /** Files the last revert changed: undo puts back only these. */
  readonly revertedPaths?: readonly string[];
}

export const emptyState = (agentId: string): ReviewState => ({ id: agentId, viewed: {}, gate: false });

/** Total diff lines returned in one workspace; files past it come back without hunks. */
const MAX_TOTAL_LINES = 30_000;

export interface ResolvedBase {
  readonly ref: string;
  readonly label: string;
  readonly ts?: number;
  readonly note?: string;
}

function firstSession(snapshots: ReviewSnapshots, agentId: string): SnapshotRecord | undefined {
  const all = snapshots.list(agentId);
  return all.find((record) => record.kind === 'session') ?? all[0];
}

function snapshotFor(snapshots: ReviewSnapshots, agentId: string, scope: ReviewScope, state: ReviewState): SnapshotRecord | undefined {
  if (scope === 'turn') return snapshots.latest(agentId, ['session', 'turn']);
  if (scope === 'session') return firstSession(snapshots, agentId);
  if (scope === 'since-review') {
    const approved = state.approvedSnapshotId ? snapshots.get(state.approvedSnapshotId) : undefined;
    return approved ?? firstSession(snapshots, agentId);
  }
  return undefined;
}

const lateNote = (record: SnapshotRecord): string | undefined => (record.lateByMs
  ? `The turn start was recorded ${Math.round(record.lateByMs / 1000)}s late (transcript scan), so edits made before then count as the previous turn.`
  : undefined);

function snapshotLabel(scope: ReviewScope, record: SnapshotRecord): string {
  if (scope === 'turn') return 'the start of the last turn';
  if (scope === 'session') return 'the start of the session';
  return record.kind === 'approved' ? 'your last approval' : 'the start of the session (nothing approved yet)';
}

/** Resolves the scope to something `git diff` can compare against; falls back to the last commit with an explanation. */
export async function resolveBase(cwd: string, agentId: string, scope: ReviewScope, snapshots: ReviewSnapshots, state: ReviewState): Promise<ResolvedBase> {
  const head = await headCommit(cwd);
  const lastCommit: ResolvedBase = { ref: head ?? EMPTY_TREE, label: head ? 'the last commit' : 'an empty repository' };
  if (scope === 'uncommitted') return lastCommit;
  if (scope === 'branch') {
    const base = head ? await branchBase(cwd) : undefined;
    return base ? { ref: base.commit, label: `where this branch left ${base.label}` } : { ...lastCommit, note: 'No main, master or origin branch to compare with: showing uncommitted changes.' };
  }
  const record = snapshotFor(snapshots, agentId, scope, state);
  if (!record) return { ...lastCommit, note: 'No snapshot was recorded for this agent yet (it started before review snapshots existed, or its folder is not a git repository): comparing with the last commit.' };
  if (!(await treeExists(cwd, record.tree))) return { ...lastCommit, note: 'That snapshot has expired (git pruned it): comparing with the last commit.' };
  return { ref: record.tree, label: snapshotLabel(scope, record), ts: record.ts, note: scope === 'turn' ? lateNote(record) : undefined };
}

export function scopeOptions(snapshots: ReviewSnapshots, agentId: string, state: ReviewState): ScopeOption[] {
  const hasSnapshots = snapshots.list(agentId).length > 0;
  const describe: Record<ReviewScope, string> = {
    'since-review': state.approvedAt ? 'Everything since you last approved this agent.' : 'Everything since this session started (nothing approved yet).',
    turn: 'Only what changed during the agent’s latest turn.',
    session: 'Everything since Waystation first saw this session.',
    uncommitted: 'All uncommitted changes in the folder, by anyone.',
    branch: 'Everything on this branch since it left main.',
  };
  return REVIEW_SCOPES.map((id) => ({ id, label: SCOPE_LABEL[id], available: hasSnapshots || id === 'uncommitted' || id === 'branch', description: describe[id] }));
}

/**
 * Per-file results memoised on the parsed diff object. Diffs come from a cache keyed by immutable object ids
 * (cachedTreeDiff), so a refresh with no new edits reuses the same objects and skips hashing, redaction and
 * the secret scan: on a 15,000-line diff those cost about half a second per refresh.
 */
const digests = new WeakMap<DiffFile, string>();
const redactions = new WeakMap<DiffFile, DiffFile>();
const risks = new WeakMap<DiffFile, Map<string, RiskFlag[]>>();

export function diffDigest(file: DiffFile): string {
  const known = digests.get(file);
  if (known) return known;
  const digest = computeDigest(file);
  digests.set(file, digest);
  return digest;
}

function computeDigest(file: DiffFile): string {
  const hash = createHash('sha1');
  hash.update(`${file.status}|${file.oldPath ?? ''}|${file.additions}|${file.deletions}`);
  for (const hunk of file.hunks) for (const line of hunk.lines) hash.update(`${line.kind}${line.text}\n`);
  return hash.digest('hex');
}

/** Redacts every line before it leaves the daemon; risk flags were computed on the raw text first. */
function redacted(file: DiffFile): DiffFile {
  const known = redactions.get(file);
  if (known) return known;
  const result = redactLines(file);
  redactions.set(file, result);
  return result;
}

function redactLines(file: DiffFile): DiffFile {
  return { ...file, hunks: file.hunks.map((hunk) => ({ ...hunk, lines: hunk.lines.map((line) => ({ ...line, text: redact(line.text) })) })) };
}

function reviewFile(file: DiffFile, cwd: string, attribution: Attribution, state: ReviewState): ReviewFile {
  const key = pathKey(file.path, cwd);
  const touches = attribution.touches.get(key) ?? (file.oldPath ? attribution.touches.get(pathKey(file.oldPath, cwd)) : undefined) ?? [];
  const byAgent = touches.length > 0;
  const unreadEdit = attribution.usesReadTool && byAgent && file.status === 'modified' && !attribution.readFirst.has(key);
  const risk = cachedRisk(file, byAgent, unreadEdit);
  return {
    ...redacted(file), risk, riskScore: riskScore(risk), readingRank: readingRank(file.path),
    viewed: state.viewed[key] === diffDigest(file), byAgent, touches,
  };
}

function cachedRisk(file: DiffFile, byAgent: boolean, unreadEdit: boolean): RiskFlag[] {
  const key = `${byAgent}|${unreadEdit}`;
  const forFile = risks.get(file) ?? new Map<string, RiskFlag[]>();
  if (!risks.has(file)) risks.set(file, forFile);
  const known = forFile.get(key);
  if (known) return known;
  const flags = riskFlags(file, { byAgent, unreadEdit });
  forFile.set(key, flags);
  return flags;
}

/** Review files sorted by risk, with hunks dropped past the total line budget. */
export function buildFiles(files: readonly DiffFile[], cwd: string, attribution: Attribution, state: ReviewState): { files: ReviewFile[]; truncated: boolean } {
  let budget = MAX_TOTAL_LINES;
  let truncated = false;
  const built = files.map((file) => {
    const lines = file.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0);
    const item = reviewFile(file, cwd, attribution, state);
    if (lines <= budget) { budget -= lines; return item; }
    truncated = true;
    return { ...item, hunks: [], truncated: true };
  });
  return { files: [...built].sort((a, b) => b.riskScore - a.riskScore || a.path.localeCompare(b.path)), truncated };
}

export function checksSince(events: readonly AgentEvent[], since: number | undefined): ReviewCheck[] {
  return recordedChecks(since === undefined ? events : events.filter((event) => event.ts >= since)).map(({ command, ts, outcome }) => ({ command, ts, outcome }));
}

const normalize = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

/** Operator comments whose wording recurs (two or more times across all reviews): candidates for a standing rule. */
export function ruleSuggestions(all: readonly ReviewComment[], agentId: string): RuleSuggestion[] {
  const counts = new Map<string, number>();
  for (const comment of all) {
    if (comment.source !== 'operator') continue;
    const key = normalize(comment.body);
    if (key.length >= 8) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const seen = new Set<string>();
  const suggestions: RuleSuggestion[] = [];
  for (const comment of all) {
    if (comment.agentId !== agentId || comment.source !== 'operator' || comment.state === 'archived') continue;
    const key = normalize(comment.body);
    const count = counts.get(key) ?? 0;
    if (count < 2 || seen.has(key)) continue;
    seen.add(key);
    suggestions.push({ text: comment.body, count, commentId: comment.id });
  }
  return suggestions;
}

export const canMessage = (agent: Agent): boolean => agent.canInstruct && !agent.observation && agent.tier !== 'C';
