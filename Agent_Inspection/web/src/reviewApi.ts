import { request } from './api.ts';
import type {
  HoldDecision, ReviewComment, ReviewHistoryDiff, ReviewHistoryEntry, ReviewHistorySummary, ReviewHold, ReviewInboxItem,
  ReviewRequirementMode, ReviewRequirementSettings, ReviewScope, ReviewWorkspace, RevertResult,
} from '../../shared/review.ts';
import type { ConnectorAccount } from '../../shared/connectors.ts';

const enc = encodeURIComponent;
const base = (agentId: string) => `/api/agents/${enc(agentId)}/review`;

export interface NewCommentInput {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly side: 'new' | 'old';
  readonly body: string;
  readonly suggestion?: string;
  readonly excerpt: string;
}

/** Review workspace and inbox (daemon/api/routes/review.ts). */
export const reviewApi = {
  inbox: () => request<{ items: ReviewInboxItem[] }>('GET', '/api/review/inbox'),
  workspace: (agentId: string, scope: ReviewScope, signal?: AbortSignal) =>
    request<{ workspace: ReviewWorkspace }>('GET', `${base(agentId)}/workspace?scope=${enc(scope)}`, undefined, signal),
  addComment: (agentId: string, body: NewCommentInput) => request<{ comment: ReviewComment }>('POST', `${base(agentId)}/comments`, body),
  updateComment: (agentId: string, commentId: string, body: { body?: string; suggestion?: string; decision?: 'accepted' | 'rejected' }) =>
    request<{ comment: ReviewComment }>('POST', `${base(agentId)}/comments/${enc(commentId)}`, body),
  deleteComment: (agentId: string, commentId: string) => request<{ ok: true }>('POST', `${base(agentId)}/comments/${enc(commentId)}/delete`),
  saveRule: (agentId: string, commentId: string) => request<{ rule: { docId: string; title: string } }>('POST', `${base(agentId)}/comments/${enc(commentId)}/rule`),
  send: (agentId: string) => request<{ sent: number; delivery: string }>('POST', `${base(agentId)}/send`),
  feedback: (agentId: string) => request<{ text: string }>('GET', `${base(agentId)}/feedback`),
  setViewed: (agentId: string, path: string, viewed: boolean, scope: ReviewScope, tree?: string) => request<{ ok: true }>('POST', `${base(agentId)}/viewed`, { path, viewed, scope, tree }),
  approve: (agentId: string, body: { note?: string; goAhead: boolean; scope: ReviewScope; expectedTree?: string }) => request<{ delivery?: string; exports: string[] }>('POST', `${base(agentId)}/approve`, body),
  revert: (agentId: string, scope: ReviewScope) => request<{ result: RevertResult }>('POST', `${base(agentId)}/revert`, { scope }),
  undoRevert: (agentId: string, snapshotId: string) => request<{ result: RevertResult }>('POST', `${base(agentId)}/revert/undo`, { snapshotId }),
  setGate: (agentId: string, on: boolean) => request<{ ok: true }>('POST', `${base(agentId)}/gate`, { on }),
  history: () => request<{ entries: ReviewHistorySummary[] }>('GET', '/api/review/history'),
  historyEntry: (id: string) => request<{ entry: ReviewHistoryEntry }>('GET', `/api/review/history/${enc(id)}`),
  historyDiff: (id: string) => request<{ diff: ReviewHistoryDiff }>('GET', `/api/review/history/${enc(id)}/diff`),
  removeHistory: (id: string) => request<{ ok: true }>('POST', `/api/review/history/${enc(id)}/delete`),
  settings: () => request<{ settings: ReviewRequirementSettings; holds: ReviewHold[] }>('GET', '/api/review/settings'),
  setRequireReview: (requireReview: boolean) => request<{ settings: ReviewRequirementSettings }>('POST', '/api/review/settings', { requireReview }),
  setRequirement: (agentId: string, mode: ReviewRequirementMode) => request<{ settings: ReviewRequirementSettings }>('POST', `${base(agentId)}/requirement`, { mode }),
  decide: (agentId: string, decision: HoldDecision, feedback?: string) => request<{ delivery?: string }>('POST', `${base(agentId)}/decision`, { decision, feedback }),
  secondOpinion: (agentId: string, vendor: string, scope: ReviewScope) => request<{ reviewerId: string; name: string }>('POST', `${base(agentId)}/second-opinion`, { vendor, scope }),
  stopReviewer: (agentId: string, reviewerId: string) => request<{ ok: true }>('POST', `${base(agentId)}/reviewers/${enc(reviewerId)}/stop`),
};

export interface ObsidianSettingsView { vaultPath: string; writeFolder: string; agentRead: boolean; agentWrite: boolean; exportReviews: boolean }
export interface NotionSettingsView { accountId: string; exportReviews: boolean; reviewsParentPageId?: string }
export interface KnowledgeView {
  settings: { obsidian?: ObsidianSettingsView; notion?: NotionSettingsView };
  notionAccounts: ConnectorAccount[];
  docLinks: { id: string; source: 'obsidian' | 'notion'; ref: string; refreshedAt: number; error?: string }[];
}

/** Notes & knowledge (Obsidian vault and Notion). `null` disconnects a source. */
export const knowledgeApi = {
  view: () => request<KnowledgeView>('GET', '/api/knowledge'),
  save: (body: { obsidian?: Partial<ObsidianSettingsView> | null; notion?: Partial<NotionSettingsView> | null }) => request<{ settings: KnowledgeView['settings'] }>('POST', '/api/knowledge/settings', body),
  linkDoc: (body: { source: 'obsidian' | 'notion'; ref: string; title?: string }) => request<{ doc: { id: string; title: string } }>('POST', '/api/knowledge/docs', body),
  refreshDoc: (docId: string) => request<{ link: KnowledgeView['docLinks'][number] }>('POST', `/api/knowledge/docs/${enc(docId)}/refresh`),
  importTasks: (body: { teamId: string; source: 'obsidian' | 'notion'; ref: string }) => request<{ imported: number; skipped: number }>('POST', '/api/knowledge/tasks/import', body),
};
