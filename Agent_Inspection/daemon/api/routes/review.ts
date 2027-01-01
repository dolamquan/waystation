import type { IncomingMessage } from 'node:http';
import { UserError, type Tower } from '../../tower.ts';
import { OutputsPathError } from '../../outputs/pathSafety.ts';
import { ReviewInputError } from '../../review/comments.ts';
import { SnapshotError } from '../../review/snapshots.ts';
import { HistoryNotFoundError } from '../../review/history.ts';
import { parseRequirementMode } from '../../review/holds.ts';
import { KnowledgeError } from '../../knowledge/service.ts';
import { LibraryInputError } from '../../library/types.ts';
import { bodyOf, r, type Route } from './route.ts';

/** Input and lookup problems are the operator's to fix: 400s with their plain message. */
async function asUserErrors<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const expected = error instanceof ReviewInputError || error instanceof OutputsPathError || error instanceof SnapshotError || error instanceof HistoryNotFoundError
      || error instanceof KnowledgeError || error instanceof LibraryInputError;
    if (expected) throw new UserError((error as Error).message);
    throw error;
  }
}

const query = (req: IncomingMessage, name: string): string | null => new URL(req.url ?? '/', 'http://localhost').searchParams.get(name);

/** The Review workspace and inbox. Operator token only; agents never reach these routes. */
export function reviewRoutes(tower: Tower): Route[] {
  const review = tower.review;
  return [
    r('GET', '/api/review/inbox', () => asUserErrors(() => ({ items: review.inbox() }))),
    ...reviewHistoryRoutes(tower),
    r('GET', '/api/agents/:id/review/workspace', ({ params, req }) => asUserErrors(async () => ({ workspace: await review.workspace(params[0], query(req, 'scope')) }))),
    r('POST', '/api/agents/:id/review/comments', ({ params, body }) => asUserErrors(() => ({ comment: review.addComment(params[0], body) }))),
    r('POST', '/api/agents/:id/review/comments/:commentId', ({ params, body }) => asUserErrors(() => ({ comment: review.updateComment(params[0], params[1], body) }))),
    r('POST', '/api/agents/:id/review/comments/:commentId/delete', ({ params }) => asUserErrors(() => { review.deleteComment(params[0], params[1]); return { ok: true }; })),
    r('POST', '/api/agents/:id/review/comments/:commentId/rule', ({ params }) => asUserErrors(() => ({ rule: review.saveRule(params[0], params[1]) }))),
    r('POST', '/api/agents/:id/review/send', ({ params }) => asUserErrors(() => review.send(params[0]))),
    r('GET', '/api/agents/:id/review/feedback', ({ params }) => asUserErrors(() => ({ text: review.feedbackText(params[0]) }))),
    r('POST', '/api/agents/:id/review/viewed', ({ params, body }) => asUserErrors(async () => {
      const raw = bodyOf(body);
      await review.setViewed(params[0], raw.path, raw.viewed !== false, raw.scope, raw.tree);
      return { ok: true };
    })),
    r('POST', '/api/agents/:id/review/approve', ({ params, body }) => asUserErrors(() => review.approve(params[0], body))),
    r('POST', '/api/agents/:id/review/revert', ({ params, body }) => asUserErrors(async () => ({ result: await review.revert(params[0], bodyOf(body).scope) }))),
    r('POST', '/api/agents/:id/review/revert/undo', ({ params, body }) => asUserErrors(async () => ({ result: await review.undoRevert(params[0], bodyOf(body).snapshotId) }))),
    r('POST', '/api/agents/:id/review/gate', ({ params, body }) => asUserErrors(() => { review.setGate(params[0], bodyOf(body).on === true); return { ok: true }; })),
    r('POST', '/api/agents/:id/review/second-opinion', ({ params, body }) => asUserErrors(() => review.secondOpinion(params[0], body))),
    r('POST', '/api/agents/:id/review/reviewers/:reviewerId/stop', ({ params }) => asUserErrors(async () => { await review.stopReviewer(params[0], params[1]); return { ok: true }; })),
  ];
}

/** Review history (finished reviews: list, reopen, remove) and the "Require my review" switch with its decisions. */
function reviewHistoryRoutes(tower: Tower): Route[] {
  const review = tower.review;
  const holds = () => review.holdsService();
  return [
    r('GET', '/api/review/history', () => asUserErrors(() => ({ entries: review.history.list() }))),
    r('GET', '/api/review/history/:id', ({ params }) => asUserErrors(() => ({ entry: review.history.get(params[0]) }))),
    r('GET', '/api/review/history/:id/diff', ({ params }) => asUserErrors(async () => ({ diff: await review.history.diff(params[0]) }))),
    r('POST', '/api/review/history/:id/delete', ({ params }) => asUserErrors(() => { review.history.remove(params[0]); return { ok: true }; })),
    r('GET', '/api/review/settings', () => asUserErrors(() => ({ settings: holds().settings(), holds: holds().list() }))),
    r('POST', '/api/review/settings', ({ body }) => asUserErrors(() => {
      const on = bodyOf(body).requireReview;
      if (typeof on !== 'boolean') throw new ReviewInputError('requireReview must be true or false.');
      return { settings: holds().setRequired(on) };
    })),
    r('POST', '/api/agents/:id/review/requirement', ({ params, body }) => asUserErrors(() => ({ settings: holds().setAgentMode(params[0], parseRequirementMode(bodyOf(body).mode)) }))),
    r('POST', '/api/agents/:id/review/decision', ({ params, body }) => asUserErrors(() => review.decideHold(params[0], body))),
  ];
}

/** Notes & knowledge settings: Obsidian vault and Notion. */
export function knowledgeRoutes(tower: Tower): Route[] {
  const knowledge = tower.knowledge;
  return [
    r('GET', '/api/knowledge', () => asUserErrors(() => knowledge.view())),
    r('POST', '/api/knowledge/settings', ({ body }) => asUserErrors(() => ({ settings: knowledge.saveSettings(body) }))),
    r('POST', '/api/knowledge/docs', ({ body }) => asUserErrors(async () => ({ doc: await knowledge.linkDoc(body) }))),
    r('POST', '/api/knowledge/docs/:id/refresh', ({ params }) => asUserErrors(async () => ({ link: await knowledge.refreshDoc(params[0]) }))),
    r('POST', '/api/knowledge/tasks/import', ({ body }) => asUserErrors(() => knowledge.importTasks(body))),
  ];
}
