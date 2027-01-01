import type { FoundryBoard, FoundryCard } from '../api.ts';
import { agentName } from './FoundryControls.tsx';

/** Plain words for what Foundry records. */

type HistoryEntry = FoundryBoard['recent'][number];

export const STAGE_NAME: Record<string, string> = { refine: 'Plan', build: 'Build', check: 'Checks', review: 'Review', publish: 'Publish', handover: 'Hand over', collect: 'Take back', merge: 'Merge' };
const STAGE: Record<string, string> = { refine: 'planning', build: 'building', check: 'running the checks', review: 'reviewing', publish: 'publishing', handover: 'getting it ready for you', collect: 'taking it back', merge: 'checking it with the newest main' };
export const EVENTS: Record<string, string> = {
  added: 'Added', approve: 'Approved and queued', built: 'Build finished', needs_decision: 'Agent asked a question', asked: 'Agent asked questions',
  answer: 'You answered', answers: 'You answered', proposed: 'Plan ready for review', revise: 'You asked for changes', accept: 'Plan approved',
  reviewed: 'Reviewed', review_skipped: 'Not reviewed', overrule: 'You chose to publish it anyway',
  checks_passed: 'Checks passed', checks_failed: 'Checks failed', published: 'Published', stage_failed: 'Something went wrong', block: 'Blocked',
  steer: 'You asked for a change', take_over: 'You took over', handed_over: 'Ready for you on its branch', hand_back: 'You handed it back', collected: 'Your work was taken in', nothing_new: 'Nothing to take back yet',
  assessed: 'Judged', merge: 'You approved the merge', decline: 'You left the merge to yourself', merged: 'Merged', merged_elsewhere: 'Merged outside Foundry', merge_failed: 'Not merged', merge_error: 'Not merged',
  main_broken: 'Main broke', revert: 'You asked to undo the merge', reverted: 'Merge undone', revert_failed: 'Could not undo the merge',
  learned: 'Learned something for next time', stop: 'Stopped by you', retry: 'Queued again', ok: 'Finished', failed: 'Failed', interrupted: 'Interrupted', cancelled: 'Cancelled',
};
export const isProblem = (kind: string): boolean => ['checks_failed', 'stage_failed', 'block', 'failed', 'interrupted', 'merge_failed', 'merge_error', 'main_broken', 'revert_failed'].includes(kind);

export function eventText({ kind, detail }: Pick<HistoryEntry, 'kind' | 'detail'>): string {
  if (kind !== 'started') return EVENTS[kind] ?? kind;
  const [stage = '', vendor] = detail.split(' ');
  return `${vendor ? agentName(vendor) : 'Foundry'} started ${STAGE[stage] ?? stage}`;
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Leaves the date out for today. */
export function when(at: number | null): string {
  if (at === null) return '—';
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return date.toDateString() === new Date().toDateString() ? time : `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

const NEEDS: Partial<Record<FoundryCard['status'], string>> = { draft: 'Waiting for approval', needs_answer: 'Has a question', proposed: 'Plan ready to review', yours: 'With you', blocked: 'Blocked' };
const MERGE: Record<NonNullable<FoundryCard['merge']>['status'], string> = {
  waiting: 'Finished. Merge it?', declined: 'Finished', queued: 'Waiting to be merged', merged: 'Merged', failed: 'Finished. Could not be merged', broken: 'Merged, and main broke', reverting: 'Undoing the merge', reverted: 'Merge undone',
};
export const needsYou = (card: FoundryCard): boolean => card.status in NEEDS || (card.merge != null && ['waiting', 'failed', 'broken'].includes(card.merge.status));

const STUCK: readonly FoundryCard['status'][] = ['stopped', 'blocked', 'needs_answer', 'draft'];

/** Where a ticket stands, in a few words. */
export function stateText(card: FoundryCard, running: boolean): string {
  const need = NEEDS[card.status];
  if (need) return need;
  if (card.active) return `${card.active.vendor ? agentName(card.active.vendor) : 'Foundry'} is ${STAGE[card.status] ?? 'working'} · ${duration(Date.now() - card.active.startedAt)}`;
  if (card.status === 'done') return card.kind === 'idea' ? 'Turned into tickets' : card.merge ? MERGE[card.merge.status] : 'Finished';
  if (card.status === 'stopped') return 'Stopped';
  if (card.waitingFor) return `Waits for #${card.waitingFor.id}${STUCK.includes(card.waitingFor.status) ? ', which is stuck' : ''}`;
  if (card.retryAt) return `Retries at ${when(card.retryAt)}`;
  return running ? 'Queued' : 'Queued. Foundry is not running';
}
