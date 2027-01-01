import type { FoundryBoard } from '../board.ts';
import { AGREEMENTS_NEEDED, type MergeRecord, type RepoState } from '../merge.ts';
import type { Ticket } from '../pipeline.ts';
import { branchFor } from '../publisher.ts';
import { clip, visible } from '../text.ts';
import type { Card } from './cards.ts';
import type { Button } from './telegram.ts';

/** What the bot says about merging, taking over, and the day as a whole. No I/O. */

const MAX_NOTE = 900;
const MAX_REASON = 200;
const MAX_REASONS = 8;
const MAX_TITLE = 60;
const MAX_LISTED = 15;

const nameOf = ({ id, title }: Pick<Ticket, 'id' | 'title'>): string => `#${id} ${title}`;
const text = (...parts: readonly (string | false | null | undefined)[]): string => visible(parts.filter(part => typeof part === 'string').join('\n'));

/** Foundry's verdict, for the message that says a ticket is finished. */
export function verdict(record: MergeRecord): { readonly lines: readonly string[]; readonly buttons: readonly Button[] } {
  const low = !record.reasons.length;
  const more = record.reasons.length - MAX_REASONS;
  const lines = low
    ? ['Low risk: I would merge this.']
    : ['Look at this before it is merged:', ...record.reasons.slice(0, MAX_REASONS).map(reason => `• ${clip(reason, MAX_REASON)}`), ...(more > 0 ? [`and ${more} more`] : [])];
  if (record.status === 'queued') return { lines: [...lines, 'It is going to be merged.'], buttons: [{ label: 'Don’t merge it', data: 'decline' }] };
  if (record.status !== 'waiting') return { lines, buttons: [] };
  return { lines, buttons: [{ label: low ? 'Agreed, merge it' : 'Merge it', data: 'merge' }, { label: low ? 'No, this needed a look' : 'Leave it to me', data: 'decline' }] };
}

const TOLD_STATUSES: readonly MergeRecord['status'][] = ['merged', 'failed', 'broken', 'reverted'];
/** Whether the owner should hear about it. What they merged themselves is no news. */
export const isMergeNews = (record: MergeRecord): boolean => TOLD_STATUSES.includes(record.status) && (record.status !== 'merged' || record.by !== null || record.note !== null);

export function mergeCard(ticket: Ticket, record: MergeRecord): Card {
  const context = { kind: 'merge', id: ticket.id, sha: record.sha, repo: record.repo } as const;
  const note = record.note ? `\n${clip(record.note, MAX_NOTE)}` : null;
  switch (record.status) {
    case 'merged': return {
      text: text(nameOf(ticket), record.by === 'foundry' ? 'Low risk, so I merged it.' : 'Merged.', record.by && 'Its checks passed together with the newest main.', note),
      buttons: record.mergeSha ? [{ label: 'Undo this merge', data: 'revert' }] : [], context,
    };
    case 'failed': return {
      text: text(nameOf(ticket), 'Not merged', note, `\nTo sort it out yourself, send /takeover ${ticket.id}. To have it changed, send /steer ${ticket.id} and what to change.`),
      buttons: [{ label: 'Try to merge again', data: 'merge' }, { label: 'Leave it to me', data: 'decline' }], context,
    };
    case 'broken': return {
      text: text(`${record.repo}: main is broken`, `It broke after ${nameOf(ticket)} was merged.`, note, '\nWork in this repo waits until you decide, and merging by itself is off.'),
      buttons: [{ label: 'Undo the merge', data: 'revert' }, { label: 'It is fine, carry on', data: 'carry_on' }], context,
    };
    default: return { text: text(nameOf(ticket), record.status === 'reverted' ? 'The merge was undone, and work goes on. Its branch is still there.' : `Merge: ${record.status}`, note) };
  }
}

export const offerCard = ({ repo, streak }: RepoState): Card => ({
  text: text(`${repo}: you agreed with me ${streak} times in a row.`, 'I can merge low-risk work by myself from now on. Anything risky still comes to you, and if main breaks I stop.'),
  buttons: [{ label: 'Merge low-risk work yourself', data: 'auto_on' }, { label: 'Keep asking me', data: 'keep' }], context: { kind: 'repo', repo },
});

/** True from the tenth agreement in a row until the owner says yes or disagrees. */
export const offerDue = ({ auto, streak, hold }: RepoState): boolean => !auto && !hold && streak >= AGREEMENTS_NEEDED;

export function yoursCard(ticket: Ticket): Card {
  const branch = branchFor(ticket);
  return {
    text: text(
      nameOf(ticket), 'This one is yours now.', ticket.reason ? `\n${clip(ticket.reason, MAX_NOTE)}` : null,
      `\nThe work so far is on branch ${branch}. In your copy of the repo:`, `git fetch\ngit switch ${branch}`,
      '\nCommit your changes, push them to the same branch, then hand it back. They go through the same checks and review.',
    ),
    buttons: [{ label: 'Hand it back', data: 'hand_back' }, { label: 'Stop this ticket', data: 'stop' }],
    context: { kind: 'yours', id: ticket.id, epoch: ticket.epoch },
  };
}

const DAY_MS = 24 * 60 * 60_000;
const NEEDS: readonly string[] = ['draft', 'needs_answer', 'proposed', 'blocked', 'yours'];
const WORKING: readonly string[] = ['refine', 'build', 'check', 'review', 'publish', 'handover', 'collect'];

function section(title: string, cards: FoundryBoard['tickets']): string[] {
  if (!cards.length) return [];
  const more = cards.length - MAX_LISTED;
  return ['', `${title}:`, ...cards.slice(0, MAX_LISTED).map(card => `• ${nameOf({ id: card.id, title: clip(card.title, MAX_TITLE) })}`), ...(more > 0 ? [`and ${more} more`] : [])];
}

/** The last day in one message, or null if there is nothing to say. */
export function summaryCard({ tickets, merging, unavailable }: FoundryBoard, now: number): Card | null {
  const since = now - DAY_MS;
  const work = tickets.filter(card => card.kind === 'ticket');
  const finished = work.filter(card => (card.finishedAt ?? 0) > since);
  const merged = work.filter(card => card.merge?.status === 'merged' && card.merge.since > since);
  const undecided = work.filter(card => card.merge?.status === 'waiting' || card.merge?.status === 'failed');
  const needs = tickets.filter(card => NEEDS.includes(card.status));
  const going = tickets.filter(card => WORKING.includes(card.status));
  if (![finished, merged, undecided, needs, going].some(cards => cards.length)) return null;
  return {
    text: text(
      'The last 24 hours', ...section('Finished', finished), ...section('Merged', merged), ...section('Needs you', needs), ...section('Finished, and waiting for you to merge', undecided),
      going.length > 0 && `\n${going.length} still in progress or queued.`,
      ...merging.filter(state => state.hold).map(state => `\n${state.repo} is on hold: main is broken.`),
      ...unavailable.filter(block => block.until === null).map(block => `\n${block.vendor} needs a new login.`),
      '\nSend /status for the details.',
    ),
  };
}
