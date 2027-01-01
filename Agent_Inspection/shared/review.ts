/** Code review: shared by the daemon's review service and the Review workspace UI. */

export type ReviewScope = 'since-review' | 'turn' | 'session' | 'uncommitted' | 'branch';

export const REVIEW_SCOPES: readonly ReviewScope[] = ['since-review', 'turn', 'session', 'uncommitted', 'branch'];

export const SCOPE_LABEL: Readonly<Record<ReviewScope, string>> = {
  'since-review': 'Since last review',
  turn: 'Last turn',
  session: 'Whole session',
  uncommitted: 'Uncommitted',
  branch: 'Branch',
};

export type DiffLineKind = 'add' | 'del' | 'ctx' | 'note';

export interface DiffLine {
  readonly kind: DiffLineKind;
  readonly text: string;
  /** Line number in the old version (del and ctx lines). */
  readonly oldNo?: number;
  /** Line number in the new version (add and ctx lines). */
  readonly newNo?: number;
}

export interface DiffHunk {
  readonly header: string;
  readonly oldStart: number;
  readonly newStart: number;
  readonly lines: readonly DiffLine[];
}

export type DiffFileStatus = 'added' | 'deleted' | 'modified' | 'renamed';

export interface DiffFile {
  /** Relative to the agent's folder, forward slashes. */
  readonly path: string;
  readonly oldPath?: string;
  readonly status: DiffFileStatus;
  readonly binary: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly hunks: readonly DiffHunk[];
  /** The hunks were cut short because the file's diff is too large. */
  readonly truncated?: boolean;
}

export type RiskSeverity = 'high' | 'medium' | 'low';

export type RiskKind =
  | 'tests-weakened' | 'test-deleted' | 'skip-added' | 'dependency' | 'lockfile' | 'ci-config' | 'env-file'
  | 'auth' | 'migration' | 'large-deletion' | 'file-deleted' | 'secret' | 'unread-edit' | 'not-by-agent';

export interface RiskFlag {
  readonly kind: RiskKind;
  readonly severity: RiskSeverity;
  readonly message: string;
}

/** One tool call that wrote this file, with what the agent was told and said just before it. */
export interface FileTouch {
  readonly ts: number;
  readonly tool: string;
  readonly summary: string;
  readonly prompt?: string;
  readonly reasoning?: string;
}

export interface ReviewFile extends DiffFile {
  readonly risk: readonly RiskFlag[];
  readonly riskScore: number;
  /** Position in the suggested reading order (types → core → API → UI → config → tests → docs). */
  readonly readingRank: number;
  readonly viewed: boolean;
  /** This agent's recorded tool calls wrote the file; false means someone else (or an untracked tool) changed it. */
  readonly byAgent: boolean;
  readonly touches: readonly FileTouch[];
}

export interface EvidenceWarning {
  readonly kind: 'tests-claimed' | 'tests-pass-claimed' | 'docs-claimed' | 'changes-claimed' | 'checks-before-edit' | 'check-failing';
  readonly message: string;
}

export interface ReviewCheck {
  readonly command: string;
  readonly ts: number;
  readonly outcome: 'passed' | 'failed' | 'unknown';
}

export type CommentState = 'pending' | 'sent' | 'archived';
export type FindingDecision = 'proposed' | 'accepted' | 'rejected';

export interface ReviewComment {
  readonly id: string;
  readonly agentId: string;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  /** "new": lines of the current file; "old": removed lines of the base version. */
  readonly side: 'new' | 'old';
  readonly body: string;
  /** Replacement code the reviewer suggests for the selected lines. */
  readonly suggestion?: string;
  /** The selected lines as they were when the comment was written. */
  readonly excerpt: string;
  readonly state: CommentState;
  readonly source: 'operator' | 'reviewer';
  /** Second-opinion findings only: whether the operator accepted it into the review. */
  readonly decision?: FindingDecision;
  readonly reviewerName?: string;
  readonly severity?: RiskSeverity;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly sentAt?: number;
}

export interface ReviewCommentView extends ReviewComment {
  /** The commented lines changed since; `movedTo` gives the new place when the excerpt was found elsewhere. */
  readonly anchor: 'current' | 'moved' | 'stale';
  readonly movedTo?: number;
}

export interface ScopeOption {
  readonly id: ReviewScope;
  readonly label: string;
  readonly available: boolean;
  readonly description: string;
}

export interface ReviewerView {
  readonly agentId: string;
  readonly name: string;
  readonly status: string;
  readonly findings: number;
}

export interface RuleSuggestion {
  readonly text: string;
  readonly count: number;
  readonly commentId: string;
}

export interface ReviewWorkspace {
  readonly agentId: string;
  readonly agentName: string;
  readonly vendor: string;
  readonly cwd?: string;
  readonly agentStatus: string;
  /** Messages can be delivered to this agent (managed, hooked or terminal-bridged). */
  readonly canMessage: boolean;
  /** The agent is held at a tool approval, so feedback is refused until that is decided. */
  readonly heldAtApproval: boolean;
  readonly scope: ReviewScope;
  readonly scopes: readonly ScopeOption[];
  readonly base: { readonly label: string; readonly ts?: number; readonly note?: string };
  readonly files: readonly ReviewFile[];
  readonly truncated: boolean;
  /** The working tree this review shows. Approve sends it back, so only what was on screen can be approved. */
  readonly tree?: string;
  /** Why there is no diff (no folder, not a git repository, git missing). */
  readonly unavailable?: string;
  readonly prompt?: string;
  readonly summary?: string;
  readonly checks: readonly ReviewCheck[];
  readonly evidence: readonly EvidenceWarning[];
  readonly comments: readonly ReviewCommentView[];
  readonly approval?: { readonly approvedAt: number; readonly current: boolean };
  readonly gate: boolean;
  /** Comment text the operator keeps repeating across reviews: candidates for a standing rule. */
  readonly ruleSuggestions: readonly RuleSuggestion[];
  readonly reviewers: readonly ReviewerView[];
  /** Snapshot taken before the most recent revert, so it can be undone. */
  readonly undoSnapshotId?: string;
  readonly generatedAt: number;
  /** Set while the agent is held at the end of its turn waiting for this review. */
  readonly hold?: ReviewHold;
  readonly requirement: { readonly mode: ReviewRequirementMode; readonly effective: boolean; readonly managed: boolean };
}

export interface ReviewInboxItem {
  readonly agentId: string;
  readonly name: string;
  readonly vendor: string;
  readonly project: string;
  readonly status: string;
  readonly filesTouched: number;
  readonly lastTouchedAt?: number;
  readonly approvedAt?: number;
  readonly pendingComments: number;
  readonly proposedFindings: number;
  /** Path-based risk flags (cheap to compute without a diff). */
  readonly risky: number;
  readonly gate: boolean;
  /** The agent is stopped at the end of its turn until you decide. */
  readonly awaitingReview?: boolean;
}

export interface RevertResult {
  readonly restored: readonly string[];
  readonly deleted: readonly string[];
  /** Snapshot taken just before the revert: pass it to undo. */
  readonly undoSnapshotId: string;
}

/** Second-opinion finding, as a reviewer agent submits it through the submit_review_findings MCP tool. */
export interface SubmittedFinding {
  readonly path: string;
  readonly line: number;
  readonly endLine?: number;
  readonly severity?: RiskSeverity;
  readonly title: string;
  readonly body?: string;
  readonly suggestion?: string;
}

/** How a review left the active list: approved in the workspace or at a turn hold, sent back, stopped, or released without a decision. */
export type ReviewDecision = 'approved' | 'changes-requested' | 'rejected' | 'finished' | 'released';

export const DECISION_LABEL: Readonly<Record<ReviewDecision, string>> = {
  approved: 'Approved',
  'changes-requested': 'Changes requested',
  rejected: 'Rejected and stopped',
  finished: 'Finished without review',
  released: 'Released without a decision',
};

export interface ReviewHistoryFile {
  readonly path: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly flags: readonly string[];
}

/** A finished review, kept so it can be read again after it leaves the active list. */
export interface ReviewHistoryEntry {
  readonly id: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly vendor: string;
  readonly project: string;
  readonly cwd?: string;
  readonly decision: ReviewDecision;
  readonly decidedAt: number;
  readonly scope: ReviewScope;
  readonly scopeLabel: string;
  /** What the diff was compared with, and the tree that was reviewed: together they reproduce the diff while git keeps both. */
  readonly baseRef?: string;
  readonly tree?: string;
  readonly prompt?: string;
  readonly summary?: string;
  readonly note?: string;
  readonly files: readonly ReviewHistoryFile[];
  readonly checks: readonly { readonly command: string; readonly outcome: string }[];
  readonly comments: readonly { readonly path: string; readonly line: number; readonly body: string }[];
  readonly evidence: readonly string[];
}

/** The history list: entries without their file, check and comment detail. */
export interface ReviewHistorySummary {
  readonly id: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly vendor: string;
  readonly project: string;
  readonly decision: ReviewDecision;
  readonly decidedAt: number;
  readonly scopeLabel: string;
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly commentCount: number;
  readonly note?: string;
}

/** The diff of a past review, rebuilt from its recorded trees. */
export interface ReviewHistoryDiff {
  readonly files: readonly DiffFile[];
  readonly truncated: boolean;
  /** Why the diff cannot be shown (git pruned the snapshot, the folder is gone). */
  readonly unavailable?: string;
}

/** Per-agent override of the "Require my review" switch. */
export type ReviewRequirementMode = 'default' | 'on' | 'off';

export interface ReviewRequirementSettings {
  /** Agents Waystation runs stop after a turn that changed files and wait for your decision. */
  readonly requireReview: boolean;
  readonly agents: Readonly<Record<string, 'on' | 'off'>>;
}

/** An agent held at the end of its turn until the operator decides. */
export interface ReviewHold {
  readonly id: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly heldAt: number;
  /** Start of the held turn: the review covers changes since then. */
  readonly turnStartedAt: number;
  readonly filesChanged: number;
}

export type HoldDecision = 'approve' | 'changes' | 'reject';
