import { readFileSync } from 'node:fs';
import type { Agent, AgentEvent } from '../domain/types.ts';
import type { TowerStore } from '../store/db.ts';
import { extractChangedFiles } from '../outputs/extract.ts';
import { resolveInsideCwd } from '../outputs/pathSafety.ts';
import {
  REVIEW_SCOPES, SCOPE_LABEL,
  type ReviewDecision, type ReviewInboxItem, type ReviewScope, type ReviewWorkspace, type RevertResult,
} from '../../shared/review.ts';
import { ReviewHistory } from './history.ts';
import { parseHoldDecision, type ReviewHolds } from './holds.ts';
import { attribute, pathKey } from './attribution.ts';
import { anchorComment, formatFeedback, parseNewComment, ReviewComments, ReviewInputError } from './comments.ts';
import { evidenceWarnings } from './evidence.ts';
import { parseFindings, Reviewers, type ReviewerLaunch } from './reviewers.ts';
import { pathFlags } from './risk.ts';
import { isTreeId, ReviewSnapshots, type SnapshotRecord } from './snapshots.ts';
import { cachedTreeDiff, restoreFiles, treeDiff } from './treeGit.ts';
import {
  buildFiles, canMessage, checksSince, diffDigest, emptyState, resolveBase, ruleSuggestions, scopeOptions, type ResolvedBase, type ReviewState,
} from './workspace.ts';

const STATE_TABLE = 'review_state';
const MAX_EVENTS = 3000;
/** tower.instruct refuses longer messages. */
const MAX_FEEDBACK_CHARS = 7800;
/** Commands the review gate holds until the current changes are approved. */
export const GATED_COMMAND = /\bgit(?:\.exe)?\b[\s\S]*?\b(?:commit|push|commit-tree|send-pack)\b|\bgh(?:\.exe)?\s+(?:pr\s+(?:create|merge)|api)\b/i;

/** Everything a finished review exports to Obsidian or Notion. */
export interface ReviewRecord {
  readonly agentName: string;
  readonly vendor: string;
  readonly project: string;
  readonly cwd?: string;
  readonly approvedAt: number;
  readonly scopeLabel: string;
  readonly prompt?: string;
  readonly summary?: string;
  readonly note?: string;
  readonly files: readonly { path: string; status: string; additions: number; deletions: number; flags: readonly string[] }[];
  readonly checks: readonly { command: string; outcome: string }[];
  readonly comments: readonly { path: string; line: number; body: string }[];
  readonly evidence: readonly string[];
}

export interface ReviewHost {
  readonly store: TowerStore;
  agent(agentId: string): Agent | undefined;
  agents(): readonly Agent[];
  events(agentId: string, limit: number): readonly AgentEvent[];
  instruct(agentId: string, text: string): Promise<string>;
  heldAtApproval(agentId: string): boolean;
  launchReviewer?(spec: ReviewerLaunch): Agent;
  /** Ends a reviewer agent once the review it was started for is over. */
  stopAgent?(agentId: string): Promise<void>;
  saveRule?(text: string): { docId: string; title: string };
  exportReview?(record: ReviewRecord): Promise<string[]>;
  /** Hook-connected Claude sessions read the gate from a flag file. */
  setGateFlag?(agent: Agent, on: boolean): void;
  /** Keeps the Outputs tab's completion review in step with an approval. */
  markReviewed?(agentId: string, note: string): Promise<void>;
  audit(action: string, target: string, detail: unknown): void;
  now?(): number;
}

const fail = (message: string): never => { throw new ReviewInputError(message); };

export const parseScope = (raw: unknown): ReviewScope => (REVIEW_SCOPES.includes(raw as ReviewScope) ? raw as ReviewScope : 'since-review');

/**
 * How long a reviewed agent must stay gone (or stopped) before its reviewers are ended. Collectors can briefly
 * drop an agent between scans, and a session handed to the operator's terminal reappears moments later.
 */
export const ORPHANED_REVIEWER_GRACE_MS = 60_000;

const GATE_MESSAGE = 'Waystation review gate: the operator has not approved the current changes, so git commit, git push and gh pr create/merge are blocked. Do not retry or work around this. Stop and tell the operator the work is ready for review in Waystation.';

export class ReviewService {
  readonly snapshots: ReviewSnapshots;
  readonly comments: ReviewComments;
  readonly reviewers: Reviewers;
  readonly history: ReviewHistory;
  /** "Require my review" holds; attached by the tower wiring (tests can run without). */
  private holds?: ReviewHolds;
  /** Agents with a send in progress: a second concurrent send would deliver the same comments twice. */
  private readonly sending = new Set<string>();
  /** When each reviewed agent was first seen gone or stopped, for the orphan sweep's grace period. */
  private targetGoneSince: ReadonlyMap<string, number> = new Map();

  constructor(private readonly host: ReviewHost, snapshot?: (cwd: string) => Promise<string>) {
    const now = () => (host.now ?? Date.now)();
    this.snapshots = new ReviewSnapshots({ store: host.store, agent: (id) => host.agent(id), now, snapshot });
    this.comments = new ReviewComments(host.store, now);
    this.reviewers = new Reviewers(host.store, now);
    this.history = new ReviewHistory(host.store);
  }

  useHolds(holds: ReviewHolds): void {
    this.holds = holds;
  }

  holdsService(): ReviewHolds {
    return this.holds ?? fail('Review holds are not available.');
  }

  observe(event: AgentEvent): void {
    this.snapshots.observe(event);
  }

  state(agentId: string): ReviewState {
    return this.host.store.loadRecord<ReviewState>(STATE_TABLE, agentId) ?? emptyState(agentId);
  }

  private saveState(state: ReviewState): void {
    this.host.store.saveRecord(STATE_TABLE, state);
  }

  private requireAgent(agentId: string): Agent {
    return this.host.agent(agentId) ?? fail('Agent not found (it may have exited).');
  }

  private requireCwd(agent: Agent): string {
    return agent.cwd ?? fail('No project folder was recorded for this session.');
  }

  private common(agent: Agent, scope: ReviewScope, state: ReviewState) {
    const agentId = agent.id;
    const comments = this.comments.list(agentId);
    return {
      agentId, agentName: agent.name, vendor: agent.vendor, cwd: agent.cwd, agentStatus: agent.status,
      canMessage: canMessage(agent), heldAtApproval: this.host.heldAtApproval(agentId), scope,
      scopes: scopeOptions(this.snapshots, agentId, state), gate: state.gate,
      comments: comments.filter((comment) => comment.state !== 'archived').map((comment) => anchorComment(comment, agent.cwd)),
      ruleSuggestions: ruleSuggestions(this.comments.all(), agentId),
      reviewers: this.reviewers.forTarget(agentId).map((record) => ({
        agentId: record.id, name: record.name, status: this.host.agent(record.id)?.status ?? 'stopped',
        findings: comments.filter((comment) => comment.source === 'reviewer' && comment.reviewerName === record.name).length,
      })),
      undoSnapshotId: state.undoSnapshotId,
      generatedAt: (this.host.now ?? Date.now)(),
      hold: this.holds?.get(agentId),
      requirement: {
        mode: this.holds?.modeFor(agentId) ?? 'default',
        effective: this.holds?.requiredFor(agentId) ?? false,
        managed: agent.tier === 'A',
      },
    };
  }

  async workspace(agentId: string, rawScope?: unknown): Promise<ReviewWorkspace> {
    return (await this.build(agentId, rawScope)).workspace;
  }

  /**
   * Builds the review. The snapshot (the slow part: several git processes) and the base lookup run in parallel,
   * and the diff between two object ids comes from a cache, so a refresh with no new edits costs one snapshot.
   * `tree` reuses a snapshot the caller already took (approval) instead of taking another.
   */
  private async build(agentId: string, rawScope?: unknown, tree?: string): Promise<{ workspace: ReviewWorkspace; base?: ResolvedBase }> {
    const agent = this.requireAgent(agentId);
    const scope = parseScope(rawScope);
    const state = this.state(agentId);
    const common = this.common(agent, scope, state);
    const empty = { files: [], truncated: false, checks: [], evidence: [], base: { label: '—' } };
    if (!agent.cwd) return { workspace: { ...common, ...empty, unavailable: 'No project folder was recorded for this session.' } };
    const cwd = agent.cwd;
    const snapshot = tree ? Promise.resolve(tree) : this.snapshots.current(cwd);
    const baseLookup = resolveBase(cwd, agentId, scope, this.snapshots, state);
    let current: string;
    try { current = await snapshot; }
    catch (error) {
      await baseLookup.catch(() => undefined);
      return { workspace: { ...common, ...empty, unavailable: (error as Error).message } };
    }
    const events = this.host.events(agentId, MAX_EVENTS);
    const base = await baseLookup;
    const diff = await cachedTreeDiff(cwd, base.ref, current);
    const attribution = attribute(events, agent.cwd, base.ts);
    const built = buildFiles(diff.files, agent.cwd, attribution, state);
    const checks = checksSince(events, base.ts);
    const workspace: ReviewWorkspace = {
      ...common, tree: current, base: { label: base.label, ts: base.ts, note: base.note }, files: built.files, truncated: built.truncated || diff.truncated,
      prompt: attribution.prompt, summary: attribution.summary, checks,
      evidence: evidenceWarnings({ summary: attribution.summary, files: diff.files, checks, lastEditAt: attribution.lastEditAt }),
      approval: state.approvedTree && state.approvedAt ? { approvedAt: state.approvedAt, current: state.approvedTree === current } : undefined,
    };
    return { workspace, base };
  }

  addComment(agentId: string, raw: unknown) {
    const agent = this.requireAgent(agentId);
    const input = parseNewComment(raw);
    const path = resolveInsideCwd(this.requireCwd(agent), input.path).rel;
    const comment = this.comments.add(agentId, { ...input, path });
    this.host.audit('review_comment', agentId, { path, lines: [input.startLine, input.endLine] });
    return comment;
  }

  updateComment(agentId: string, commentId: string, raw: unknown) {
    return this.comments.update(agentId, commentId, raw);
  }

  deleteComment(agentId: string, commentId: string): void {
    this.comments.remove(agentId, commentId);
  }

  /** All pending comments go to the agent in one message, or none do. One send per agent at a time. */
  async send(agentId: string): Promise<{ sent: number; delivery: string }> {
    const agent = this.requireAgent(agentId);
    if (!canMessage(agent)) fail('Waystation cannot send messages to this agent. Copy the review instead and paste it where the agent runs.');
    if (this.sending.has(agentId)) fail('This review is already being sent.');
    const comments = this.comments.sendable(agentId);
    if (comments.length === 0) fail('There are no pending comments to send. Accept proposed findings first if you want to include them.');
    if (this.host.heldAtApproval(agentId)) fail('The agent is waiting at a tool approval. Decide that first: a review sent now would be read as the answer.');
    const text = formatFeedback(comments);
    if (text.length > MAX_FEEDBACK_CHARS) fail(`The review is ${text.length.toLocaleString('en-US')} characters; messages are limited to ${MAX_FEEDBACK_CHARS.toLocaleString('en-US')}. Delete or shorten some comments and send the rest in a second message.`);
    this.sending.add(agentId);
    try {
      const delivery = await this.host.instruct(agentId, text);
      this.comments.markSent(comments);
      this.host.audit('review_send', agentId, { comments: comments.length });
      return { sent: comments.length, delivery };
    } finally {
      this.sending.delete(agentId);
    }
  }

  /** The feedback text, for agents Waystation cannot message. */
  feedbackText(agentId: string): string {
    const comments = this.comments.sendable(agentId);
    if (comments.length === 0) fail('There are no pending comments.');
    return formatFeedback(comments);
  }

  async setViewed(agentId: string, rawPath: unknown, viewed: boolean, rawScope?: unknown, rawTree?: unknown): Promise<void> {
    const agent = this.requireAgent(agentId);
    const cwd = this.requireCwd(agent);
    const path = resolveInsideCwd(cwd, rawPath).rel;
    const state = this.state(agentId);
    const key = pathKey(path, cwd);
    const rest = Object.fromEntries(Object.entries(state.viewed).filter(([name]) => name !== key));
    if (!viewed) { this.saveState({ ...state, viewed: rest }); return; }
    // The tree on screen, when given: marking a file viewed then needs no new snapshot, and records what was read.
    const [current, base] = await Promise.all([
      isTreeId(rawTree) ? Promise.resolve(rawTree) : this.snapshots.current(cwd),
      resolveBase(cwd, agentId, parseScope(rawScope), this.snapshots, state),
    ]);
    const file = (await cachedTreeDiff(cwd, base.ref, current)).files.find((item) => pathKey(item.path, cwd) === key)
      ?? fail('That file has no changes in this scope.');
    this.saveState({ ...state, viewed: { ...rest, [key]: diffDigest(file) } });
  }

  private recordFor(agent: Agent, workspace: ReviewWorkspace, approvedAt: number, note?: string): ReviewRecord {
    return {
      agentName: agent.name, vendor: agent.vendor, project: agent.project, cwd: agent.cwd, approvedAt,
      scopeLabel: `${SCOPE_LABEL[workspace.scope]} (since ${workspace.base.label})`,
      prompt: workspace.prompt, summary: workspace.summary, note,
      files: workspace.files.map((file) => ({ path: file.path, status: file.status, additions: file.additions, deletions: file.deletions, flags: file.risk.map((flag) => flag.kind) })),
      checks: workspace.checks.map((check) => ({ command: check.command, outcome: check.outcome })),
      comments: workspace.comments.filter((comment) => comment.state === 'sent').map((comment) => ({ path: comment.path, line: comment.startLine, body: comment.body })),
      evidence: workspace.evidence.map((warning) => warning.message),
    };
  }

  private async goAhead(agent: Agent, note: string | undefined): Promise<string> {
    const gate = this.state(agent.id).gate ? ' Committing and pushing is now allowed.' : '';
    const quoted = note ? `\n\nNote from the operator:\n> ${note.replace(/\n/g, '\n> ')}` : '';
    return this.host.instruct(agent.id, `The operator reviewed and approved your changes in Waystation.${gate}${quoted}`)
      .catch((error: Error) => `Approval saved, but the go-ahead was not delivered: ${error.message}`);
  }

  /** Records the current tree as reviewed: the next "since last review" starts here, and the gate opens. */
  async approve(agentId: string, raw: unknown): Promise<{ delivery?: string; exports: string[] }> {
    const agent = this.requireAgent(agentId);
    const cwd = this.requireCwd(agent);
    const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 4000) : undefined;
    if (typeof body.expectedTree !== 'string') fail('Refresh the review, then approve what is on screen.');
    const snapshot = await this.snapshots.take(agentId, cwd, 'approved');
    // Only the files the operator was looking at can be approved: anything written since needs a fresh look.
    if (snapshot.tree !== body.expectedTree) fail('The files changed since you loaded this review. Refresh and check the latest changes before approving.');
    const built = await this.build(agentId, body.scope, snapshot.tree);
    const workspace = built.workspace;
    this.saveState({ ...this.state(agentId), approvedTree: snapshot.tree, approvedAt: snapshot.ts, approvedSnapshotId: snapshot.id, viewed: {} });
    this.comments.archiveResolved(agentId);
    this.host.audit('review_approve', agentId, { files: workspace.files.length, scope: workspace.scope });
    await this.host.markReviewed?.(agentId, note ?? 'Approved in the Review workspace.').catch(() => undefined);
    this.history.record(this.historyEntry(agent, workspace, built.base, 'approved', snapshot.ts, note));
    void this.endReviewers(agentId, 'approved');
    // Lifted before the go-ahead: a held agent would otherwise only queue it.
    this.holds?.approveFromWorkspace(agentId);
    const sendGoAhead = body.goAhead === true && canMessage(agent) && !this.host.heldAtApproval(agentId);
    const delivery = sendGoAhead ? await this.goAhead(agent, note) : undefined;
    const exports = this.host.exportReview
      ? await this.host.exportReview(this.recordFor(agent, workspace, snapshot.ts, note)).catch((error: Error) => [`Export failed: ${error.message}`])
      : [];
    return { delivery, exports };
  }

  private historyEntry(agent: Agent, workspace: ReviewWorkspace, base: ResolvedBase | undefined, decision: ReviewDecision, decidedAt: number, note?: string) {
    const record = this.recordFor(agent, workspace, decidedAt, note);
    return {
      agentId: agent.id, agentName: record.agentName, vendor: record.vendor, project: record.project, cwd: record.cwd,
      decision, decidedAt, scope: workspace.scope, scopeLabel: record.scopeLabel, baseRef: base?.ref, tree: workspace.tree,
      prompt: record.prompt, summary: record.summary, note, files: record.files, checks: record.checks,
      // Comments still pending when changes are requested are part of what was decided.
      comments: decision === 'approved' ? record.comments
        : workspace.comments.filter((comment) => comment.state !== 'archived').map((comment) => ({ path: comment.path, line: comment.startLine, body: comment.body })),
      evidence: record.evidence,
    };
  }

  /**
   * Records a decision on a held (or finished) turn in history, from the review of that turn. Falls back to a
   * summary-only entry when the diff cannot be built (agent gone after a restart, not a git repository).
   */
  async recordHistory(agentId: string, decision: ReviewDecision, details: { note?: string; agentName?: string } = {}): Promise<void> {
    const decidedAt = (this.host.now ?? Date.now)();
    // "finished" is logged automatically at every unheld turn end; only a real decision closes the review.
    if (decision !== 'finished') void this.endReviewers(agentId, decision);
    const agent = this.host.agent(agentId);
    try {
      if (!agent) throw new Error('agent gone');
      const built = await this.build(agentId, 'turn');
      this.history.record(this.historyEntry(agent, built.workspace, built.base, decision, decidedAt, details.note));
    } catch {
      this.history.record({
        agentId, agentName: agent?.name ?? details.agentName ?? agentId, vendor: agent?.vendor ?? 'unknown', project: agent?.project ?? '',
        cwd: agent?.cwd, decision, decidedAt, scope: 'turn', scopeLabel: SCOPE_LABEL.turn, note: details.note,
        files: [], checks: [], comments: [], evidence: [],
      });
    }
  }

  /**
   * The operator's answer to an agent held at the end of its turn. "changes" sends the typed feedback, or the
   * pending review comments when nothing was typed, as the agent's next instruction.
   */
  async decideHold(agentId: string, raw: unknown): Promise<{ delivery?: string }> {
    const holds = this.holdsService();
    const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const decision = parseHoldDecision(body.decision);
    const feedback = typeof body.feedback === 'string' ? body.feedback.trim().slice(0, MAX_FEEDBACK_CHARS) : '';
    if (!holds.isHeld(agentId)) fail('This agent is not waiting for a review.');
    if (decision === 'changes' && !feedback && this.comments.sendable(agentId).length === 0) fail('Write what should change, or add review comments, before requesting changes.');
    await holds.decide(agentId, decision, feedback || undefined);
    if (decision !== 'changes') return {};
    if (!feedback) return { delivery: (await this.send(agentId)).delivery };
    return { delivery: await this.host.instruct(agentId, `The operator reviewed your changes in Waystation and requested changes:\n\n${feedback}`) };
  }

  /** Puts the files changed in this scope back to the scope's starting point. A snapshot taken first makes it undoable. */
  async revert(agentId: string, rawScope: unknown): Promise<RevertResult> {
    const agent = this.requireAgent(agentId);
    const cwd = this.requireCwd(agent);
    if (agent.status === 'busy' || agent.status === 'waiting') fail('The agent is working. Stop it or wait for its turn to end before reverting, or it may overwrite the result.');
    const scope = parseScope(rawScope);
    const base = await resolveBase(cwd, agentId, scope, this.snapshots, this.state(agentId));
    if (base.note && scope !== 'uncommitted') fail(`${base.note} Revert only works from a recorded snapshot; choose the Uncommitted scope to discard all uncommitted changes.`);
    const before = await this.snapshots.take(agentId, cwd, 'pre-revert');
    const files = (await treeDiff(cwd, base.ref, before.tree)).files;
    if (files.length === 0) fail('Nothing to revert in this scope.');
    // Saved first: if restoring fails half-way, the partial revert can still be undone.
    const touched = files.flatMap((file) => (file.oldPath ? [file.path, file.oldPath] : [file.path]));
    this.saveState({ ...this.state(agentId), undoSnapshotId: before.id, revertedPaths: touched });
    const result = await restoreFiles(cwd, base.ref, files);
    this.host.audit('review_revert', agentId, { scope, restored: result.restored.length, deleted: result.deleted.length });
    return { ...result, undoSnapshotId: before.id };
  }

  async undoRevert(agentId: string, snapshotId: unknown): Promise<RevertResult> {
    const agent = this.requireAgent(agentId);
    const cwd = this.requireCwd(agent);
    const found = typeof snapshotId === 'string' ? this.snapshots.get(snapshotId) : undefined;
    const snapshot: SnapshotRecord = found && found.agentId === agentId && found.kind === 'pre-revert' ? found : fail('That revert can no longer be undone.');
    if (agent.status === 'busy' || agent.status === 'waiting') fail('The agent is working. Wait for its turn to end before undoing the revert.');
    // Only the files the revert changed go back: anything edited or created since stays as it is.
    const reverted = new Set(this.state(agentId).revertedPaths ?? []);
    const current = await this.snapshots.current(cwd);
    const files = (await treeDiff(cwd, snapshot.tree, current)).files.filter((file) => reverted.has(file.path) || (!!file.oldPath && reverted.has(file.oldPath)));
    const result = await restoreFiles(cwd, snapshot.tree, files);
    const { undoSnapshotId: _undo, revertedPaths: _paths, ...state } = this.state(agentId);
    this.saveState(state);
    this.host.audit('review_revert_undo', agentId, { restored: result.restored.length });
    return { ...result, undoSnapshotId: snapshot.id };
  }

  setGate(agentId: string, on: boolean): void {
    const agent = this.requireAgent(agentId);
    this.saveState({ ...this.state(agentId), gate: on });
    this.host.setGateFlag?.(agent, on);
    this.host.audit(on ? 'review_gate_on' : 'review_gate_off', agentId, {});
  }

  /** The gate allows commit/push only when the working tree is exactly what the operator last approved. */
  async gateDecision(agentId: string, command: string): Promise<{ allow: true } | { allow: false; message: string }> {
    if (!GATED_COMMAND.test(command)) return { allow: true };
    const state = this.state(agentId);
    if (!state.gate) return { allow: true };
    const agent = this.host.agent(agentId);
    if (!agent?.cwd) return { allow: true };
    const current = await this.snapshots.current(agent.cwd).catch(() => undefined);
    if (current && state.approvedTree === current) return { allow: true };
    this.host.audit('review_gate_block', agentId, { command: command.slice(0, 200) });
    return { allow: false, message: GATE_MESSAGE };
  }

  saveRule(agentId: string, commentId: string): { docId: string; title: string } {
    const comment = this.comments.get(agentId, commentId);
    const save = this.host.saveRule ?? fail('Context documents are not available.');
    const saved = save(comment.body);
    this.host.audit('review_rule_saved', agentId, { docId: saved.docId });
    return saved;
  }

  async secondOpinion(agentId: string, raw: unknown): Promise<{ reviewerId: string; name: string }> {
    const agent = this.requireAgent(agentId);
    const launch = this.host.launchReviewer ?? fail('Reviewer agents are not available.');
    const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const vendor = typeof body.vendor === 'string' && body.vendor ? body.vendor : agent.vendor === 'claude' ? 'codex' : 'claude';
    const workspace = await this.workspace(agentId, body.scope);
    const reviewer = launch(this.reviewers.launchSpec(agent, workspace, vendor));
    this.reviewers.record(reviewer, agentId);
    this.host.audit('review_second_opinion', agentId, { reviewer: reviewer.id, vendor });
    return { reviewerId: reviewer.id, name: reviewer.name };
  }

  /** Stops one second-opinion reviewer of this agent. Its findings stay in the review. */
  async stopReviewer(agentId: string, reviewerAgentId: string): Promise<void> {
    const record = this.reviewers.get(reviewerAgentId);
    if (!record || record.targetAgentId !== agentId) fail('That reviewer does not belong to this review.');
    const stop = this.host.stopAgent ?? fail('Reviewer agents cannot be stopped here.');
    if (!this.isRunning(reviewerAgentId)) return;
    await stop(reviewerAgentId);
    this.host.audit('review_reviewer_stopped', agentId, { reviewer: reviewerAgentId, reason: 'operator' });
  }

  /**
   * Stops every reviewer still running for this agent: called when its review is decided or the agent itself
   * stops, so a second opinion never outlives the review it was started for. Never throws.
   */
  async endReviewers(agentId: string, reason: string): Promise<number> {
    const stop = this.host.stopAgent;
    if (!stop) return 0;
    const running = this.reviewers.forTarget(agentId).filter((record) => this.isRunning(record.id));
    const results = await Promise.allSettled(running.map((record) => stop(record.id)));
    results.forEach((result, index) => {
      if (result.status === 'rejected') console.error(`[review] could not stop reviewer ${running[index].id}:`, result.reason);
    });
    const stopped = results.filter((result) => result.status === 'fulfilled').length;
    if (stopped > 0) this.host.audit('review_reviewer_stopped', agentId, { reviewers: stopped, reason });
    return stopped;
  }

  /**
   * Ends reviewers whose reviewed agent has left the station: closed, exited or stopped without its review being
   * decided. Only a launched agent reports "stopped"; a detected session (a Claude Code or Codex terminal) just
   * disappears, so this periodic sweep is what keeps its reviewers from idling forever. Never throws.
   */
  async endOrphanedReviewers(): Promise<number> {
    const now = (this.host.now ?? Date.now)();
    const targets = new Set(this.reviewers.all().filter((record) => this.isRunning(record.id)).map((record) => record.targetAgentId));
    const gone = [...targets].filter((targetId) => !this.isRunning(targetId));
    this.targetGoneSince = new Map(gone.map((targetId) => [targetId, this.targetGoneSince.get(targetId) ?? now]));
    const expired = gone.filter((targetId) => now - (this.targetGoneSince.get(targetId) ?? now) >= ORPHANED_REVIEWER_GRACE_MS);
    const counts = await Promise.all(expired.map((targetId) => this.endReviewers(targetId, 'reviewed agent closed')));
    return counts.reduce((sum, count) => sum + count, 0);
  }

  private isRunning(agentId: string): boolean {
    const status = this.host.agent(agentId)?.status;
    return status !== undefined && status !== 'stopped';
  }

  /** Called by the submit_review_findings MCP tool with the calling agent's own id. */
  submitFindings(reviewerAgentId: string, raw: unknown): { recorded: number; message: string } {
    const record = this.reviewers.get(reviewerAgentId) ?? fail('Only reviewer agents started from a Waystation review can submit findings.');
    const target = this.requireAgent(record.targetAgentId);
    const cwd = this.requireCwd(target);
    const findings = parseFindings(raw, cwd);
    for (const finding of findings) this.comments.addFinding(target.id, record.name, finding, excerptAt(cwd, finding.path, finding.line, finding.endLine ?? finding.line));
    this.host.audit('review_findings', target.id, { reviewer: reviewerAgentId, findings: findings.length });
    return { recorded: findings.length, message: 'Recorded for the operator to accept or reject. Nothing was sent to the other agent.' };
  }

  private inboxItem(agent: Agent): ReviewInboxItem | undefined {
    const state = this.state(agent.id);
    const since = state.approvedAt ?? 0;
    const events = this.host.events(agent.id, MAX_EVENTS).filter((event) => event.ts > since);
    const touched = extractChangedFiles(events, agent.cwd).filter((file) => file.insideCwd);
    const pending = this.comments.list(agent.id).filter((comment) => comment.state === 'pending');
    const held = this.holds?.isHeld(agent.id) === true;
    if (touched.length === 0 && pending.length === 0 && !held) return undefined;
    return {
      agentId: agent.id, name: agent.name, vendor: agent.vendor, project: agent.project, status: agent.status,
      filesTouched: touched.length, lastTouchedAt: touched[0]?.lastTouchedAt, approvedAt: state.approvedAt,
      pendingComments: pending.filter((comment) => comment.source === 'operator').length,
      proposedFindings: pending.filter((comment) => comment.decision === 'proposed').length,
      risky: touched.filter((file) => pathFlags(file.path).length > 0).length, gate: state.gate,
      ...(held ? { awaitingReview: true } : {}),
    };
  }

  /** Every agent with changes since its last approval, from cheap signals only (no diff). */
  inbox(): ReviewInboxItem[] {
    return this.host.agents()
      .filter((agent) => agent.cwd && !agent.observation && !this.reviewers.isReviewer(agent.id))
      .map((agent) => this.inboxItem(agent))
      .filter((item): item is ReviewInboxItem => item !== undefined)
      .sort((a, b) => Number(b.awaitingReview ?? false) - Number(a.awaitingReview ?? false) || b.risky - a.risky || (b.lastTouchedAt ?? 0) - (a.lastTouchedAt ?? 0));
  }
}

function excerptAt(cwd: string, path: string, start: number, end: number): string {
  try {
    const safe = resolveInsideCwd(cwd, path);
    if (!safe.exists) return '';
    return readFileSync(safe.abs, 'utf8').replace(/\r\n/g, '\n').split('\n').slice(start - 1, end).join('\n');
  } catch {
    return '';
  }
}
