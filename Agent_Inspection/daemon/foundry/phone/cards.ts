import type { FoundryBoard, FoundryCard } from '../board.ts';
import { approvalHash, blockingFindings, overrulable, planHash, type Review, type Plan, type Question, type Ticket } from '../pipeline.ts';
import type { MergeRecord } from '../merge.ts';
import { branchFor } from '../publisher.ts';
import { clip, visible } from '../text.ts';
import type { Context } from './memory.ts';
import { verdict } from './mergeCards.ts';
import type { Button, Outgoing } from './telegram.ts';

/** What the bot says. No I/O. */

export interface Card extends Outgoing { readonly context?: Context }

const MAX_LABEL = 60;
const MAX_REASON = 700;
const MAX_LISTED = 15;
const MAX_OPTIONS = 8;
/** Approving covers all the text, so what is too long to read on a phone cannot be approved there. */
const MAX_APPROVABLE = 16_000;
const TOO_LONG = 'This is too long to approve here. Open it in Waystation’s Foundry tab.';

const nameOf = ({ id, title }: Pick<Ticket, 'id' | 'title'>): string => visible(`#${id} ${title}`);
const lines = (...parts: readonly (string | false | null | undefined)[]): string => visible(parts.filter(part => typeof part === 'string').join('\n'));
const bullets = (items: readonly string[]): string[] => items.map(item => `• ${item}`);

export const questionsOf = (ticket: Ticket): readonly Question[] => (ticket.kind === 'idea' ? ticket.questions : ticket.question ? [ticket.question] : []);

/** Questions are asked one at a time; `answers` holds the replies so far. */
export function questionCard(ticket: Ticket, answers: readonly string[] = []): Card {
  const all = questionsOf(ticket);
  const question = all[answers.length]!;
  const { options, recommendation } = question;
  return {
    text: lines(
      nameOf(ticket), all.length > 1 ? `Question ${answers.length + 1} of ${all.length}` : 'An agent has a question', '', question.text,
      options.length > 0 && ['', ...options.map((option, index) => `${index + 1}. ${option}`)].join('\n'),
      recommendation ? `\nRecommended: ${recommendation}` : null,
    ),
    buttons: [...options.slice(0, MAX_OPTIONS).map((option, index): Button => ({ label: clip(visible(`${index + 1}. ${option}`), MAX_LABEL), data: `option:${index}` })), { label: 'Answer in my own words', data: 'own' }],
    context: { kind: 'question', id: ticket.id, epoch: ticket.epoch, answers },
  };
}

function planText({ spec, outOfScope, tickets }: Plan): string {
  return [
    spec, ...(outOfScope.length ? ['', 'Not included:', ...bullets(outOfScope)] : []),
    ...tickets.flatMap(({ title, body, acceptance, after, difficulty }, index) => [
      '', `TICKET ${index + 1} OF ${tickets.length}: ${title}${difficulty ? ` (${difficulty})` : ''}`, ...(after === null ? [] : [`Builds on ticket ${after}`]), body, 'Done when:', ...bullets(acceptance),
    ]),
  ].join('\n');
}

/** Shows the whole plan, because approving covers all of it. */
export function planCard(idea: Ticket): Card {
  const count = idea.plan!.tickets.length;
  const text = lines(nameOf(idea), `The plan is ready for you · ${idea.repo}`, '', planText(idea.plan!));
  const fits = text.length <= MAX_APPROVABLE;
  return {
    text: fits ? text : `${clip(text, MAX_REASON)}\n\n${TOO_LONG}`,
    buttons: [...(!fits ? [] : [{ label: count === 1 ? 'Approve and queue it' : `Approve and queue all ${count}`, data: 'approve' }]), { label: 'Ask for changes', data: 'change' }, { label: 'Drop this idea', data: 'stop' }],
    context: { kind: 'plan', id: idea.id, epoch: idea.epoch, hash: planHash(idea) },
  };
}

export function draftCard(ticket: Ticket): Card {
  const text = lines(nameOf(ticket), `Waiting for your approval · ${ticket.repo}`, '', ticket.body, '', 'Done when:', ...bullets(ticket.acceptance));
  const fits = text.length <= MAX_APPROVABLE;
  return {
    text: fits ? text : `${clip(text, MAX_REASON)}\n\n${TOO_LONG}`,
    buttons: [...(fits ? [{ label: 'Approve and queue it', data: 'approve' }] : []), { label: 'Reject', data: 'stop' }],
    context: { kind: 'draft', id: ticket.id, epoch: ticket.epoch, hash: approvalHash(ticket) },
  };
}

export function stuckCard(ticket: Ticket): Card {
  const idea = ticket.kind === 'idea';
  const stopped = ticket.status === 'stopped';
  // A rejected draft was never approved, so there is nothing to run again.
  const rejected = !idea && ticket.approvedHash === null;
  return {
    text: lines(nameOf(ticket), rejected ? 'Rejected' : stopped ? 'Stopped' : 'Stuck, and needs you', !stopped && ticket.reason ? `\n${clip(ticket.reason, MAX_REASON)}` : null),
    buttons: [
      ...(overrulable(ticket) ? [{ label: 'Publish it anyway', data: 'overrule' }] : []),
      { label: rejected ? 'Back to draft' : idea ? 'Plan it again' : 'Try again', data: 'retry' },
      ...(idea || rejected ? [] : [{ label: 'Start over from main', data: 'fresh' }]),
      ...(stopped ? [] : [{ label: idea ? 'Drop this idea' : 'Stop this ticket', data: 'stop' }]),
    ],
    context: { kind: 'stuck', id: ticket.id, epoch: ticket.epoch, sha: overrulable(ticket) },
  };
}

function reviewLine(review: Review | null): string | null {
  if (!review) return null;
  if (!review.by) return `Not reviewed by a second agent. ${clip(review.summary, MAX_REASON)}`;
  if (blockingFindings(review).length) return `Published although ${agentName(review.by)} objected: ${clip(review.summary, MAX_REASON)}`;
  const notes = review.findings.length;
  return `${agentName(review.by)} reviewed it: ${clip(review.summary, MAX_REASON)}${notes ? ` (${notes} ${notes === 1 ? 'note' : 'notes'}, see Waystation)` : ''}`;
}

export function doneCard(ticket: Ticket, files: readonly { readonly path: string }[] = [], record: MergeRecord | null = null): Card {
  if (ticket.kind === 'idea') return { text: lines(nameOf(ticket), 'Turned into tickets') };
  const url = ticket.prUrl ?? '';
  // A button, so a link an agent wrote cannot pass for it.
  const pullRequest = url.startsWith('https://') && !url.includes('#');
  const where = pullRequest ? 'Its pull request is ready to review and merge.' : `On branch ${branchFor(ticket)}, ready to merge.`;
  const more = files.length - MAX_LISTED;
  const judged = record?.sha === ticket.candidate ? record : null;
  const merge = judged ? verdict(judged) : { lines: [], buttons: [] };
  const buttons: Button[] = [...merge.buttons, ...(pullRequest ? [{ label: 'Open the pull request', url }] : [])];
  return {
    text: lines(
      nameOf(ticket), 'Finished, and its checks passed', '', `The agent says: ${clip(ticket.summary, MAX_REASON)}`, '', ...(ticket.review ? [reviewLine(ticket.review), ''] : []), where,
      files.length > 0 && ['', 'Changed files:', ...bullets(files.slice(0, MAX_LISTED).map(file => file.path)), ...(more > 0 ? [`and ${more} more`] : [])].join('\n'),
      merge.lines.length > 0 && ['', ...merge.lines].join('\n'), judged?.status === 'waiting' && `\nTo change something first, send /steer ${ticket.id} and what to change.`,
    ),
    ...(buttons.length ? { buttons } : {}),
    ...(merge.buttons.length ? { context: { kind: 'done', id: ticket.id, sha: judged!.sha, repo: ticket.repo } as const } : {}),
  };
}

const NEEDS: Partial<Record<Ticket['status'], string>> = { draft: 'needs approval', needs_answer: 'has a question', proposed: 'plan ready', blocked: 'stuck', yours: 'with you' };
const DOING: Partial<Record<Ticket['status'], string>> = { refine: 'planning', build: 'building', check: 'checking', review: 'reviewing', publish: 'publishing', handover: 'getting ready for you', collect: 'taking it back' };
const AGENT: Record<string, string> = { codex: 'Codex', claude: 'Claude' };
export const agentName = (name: string): string => AGENT[name] ?? name;

function doing(card: FoundryCard, now: number): string {
  if (!card.active) return card.waitingFor ? `waits for #${card.waitingFor.id}` : 'queued';
  const minutes = Math.round((now - card.active.startedAt) / 60_000);
  return `${DOING[card.status] ?? 'working'}${card.active.vendor ? ` with ${agentName(card.active.vendor)}` : ''}, ${minutes} min`;
}

export const progressCard = (ticket: Ticket, card: FoundryCard, now: number): Card => ({ text: lines(nameOf(ticket), clip(doing(card, now).replace(/^./, first => first.toUpperCase()), MAX_REASON)) });

const section = (title: string, items: readonly string[]): string[] => (items.length ? ['', `${title}:`, ...items.slice(0, MAX_LISTED), ...(items.length > MAX_LISTED ? [`and ${items.length - MAX_LISTED} more`] : [])] : []);

export function statusCard(board: FoundryBoard, now: number): Card {
  const line = (card: FoundryCard, state: string): string => `${nameOf({ id: card.id, title: clip(card.title, MAX_LABEL) })}: ${state}`;
  const work = board.tickets.filter(card => card.status in DOING);
  const agents = board.agents.map(({ name, signedIn }) => {
    const off = board.unavailable.find(entry => entry.vendor === name);
    const state = !signedIn ? 'not signed in' : !off ? 'ready' : off.until === null ? 'needs a new login' : `resting until ${new Date(off.until).toLocaleString()} (${clip(off.reason, MAX_LABEL * 2)})`;
    return `${agentName(name)} ${state}`;
  });
  const needs = board.tickets.filter(card => card.status in NEEDS);
  const toMerge = board.tickets.filter(card => card.merge?.status === 'waiting' || card.merge?.status === 'failed');
  return {
    text: lines(
      board.paused ? 'Paused. Send /resume to carry on.' : 'Foundry is running.', agents.join(', '), board.problem,
      ...section('Needs you', needs.map(card => line(card, NEEDS[card.status]!))),
      ...section('Working', work.filter(card => card.active).map(card => line(card, doing(card, now)))),
      ...section('Queued', work.filter(card => !card.active).map(card => line(card, doing(card, now)))),
      ...section('Finished, and waiting for you to merge', toMerge.map(card => line(card, card.merge!.status === 'failed' ? 'could not be merged' : card.merge!.reasons.length ? 'take a look first' : 'low risk'))),
      ...board.merging.filter(state => state.hold).map(state => `\n${state.repo} is on hold: main is broken. Send /show ${state.hold!.ticketId}.`),
      !needs.length && !work.length && !toMerge.length && '\nNothing to do. Send me an idea.', needs.length + toMerge.length > 0 && '\nSend /show and a number to open one.',
    ),
  };
}
