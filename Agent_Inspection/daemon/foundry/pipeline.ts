import { createHash } from 'node:crypto';

/** Ticket lifecycle rules. No I/O: callers gather facts, and `transition` decides what they mean. */

/** Work states name the stage that is due, so a restart needs no special recovery state. */
/** An idea is refined into a plan; approving the plan creates its tickets. Both share one queue and one numbering. */
export type TicketKind = 'ticket' | 'idea';
export type WorkStatus = 'refine' | 'build' | 'check' | 'review' | 'publish' | 'handover' | 'collect';
export type TicketStatus = 'draft' | WorkStatus | 'needs_answer' | 'proposed' | 'yours' | 'blocked' | 'stopped' | 'done';

export const WORK_STATUSES: readonly WorkStatus[] = ['refine', 'build', 'check', 'review', 'publish', 'handover', 'collect'];
/** Stages that need a coding agent. */
export const AGENT_STAGES: readonly TicketStatus[] = ['refine', 'build', 'review'];
export const MAX_REPAIRS = 2;
export const MAX_FAILURES = 3;
const RETRY_DELAY_MS = 60_000;
const MAX_REASON = 4_000;

export interface Question { readonly text: string; readonly options: readonly string[]; readonly recommendation: string }
export interface Decision { readonly question: string; readonly answer: string }

export interface Finding { readonly severity: 'blocking' | 'minor'; readonly file: string; readonly problem: string; readonly suggestion: string }
export interface Review {
  /** The agent that reviewed it, or null if none could; `summary` then says why. */
  readonly by: string | null;
  /** The commit this is about. */
  readonly sha: string;
  readonly summary: string;
  readonly findings: readonly Finding[];
  /** Why the owner should look at this before it is merged, or empty. An agent can ask for that, but never argue against it. */
  readonly risk?: string;
}

export interface TicketInput {
  readonly repo: string;
  readonly title: string;
  readonly body: string;
  readonly acceptance: readonly string[];
}

/** How strong a model the work needs. Null when nobody said. */
export type Difficulty = 'simple' | 'normal' | 'hard' | null;

export interface PlannedTicket {
  readonly title: string;
  readonly body: string;
  readonly acceptance: readonly string[];
  /** 1-based position of the earlier ticket in the plan whose work this one builds on. */
  readonly after: number | null;
  /** Missing in plans from before this was asked. */
  readonly difficulty?: Difficulty;
}
export interface Plan { readonly spec: string; readonly outOfScope: readonly string[]; readonly tickets: readonly PlannedTicket[] }

export interface Ticket extends TicketInput {
  readonly id: number;
  readonly kind: TicketKind;
  /** For ideas: what the refiner still needs to know, and its latest plan. */
  readonly questions: readonly Question[];
  readonly plan: Plan | null;
  /** The idea a ticket came from, and the ticket whose finished work it starts from. */
  readonly parent: number | null;
  readonly after: number | null;
  readonly difficulty: Difficulty;
  /** What an agent learned from being corrected. Remembered once the owner accepted the work: the plan is approved, or the work is merged. */
  readonly lesson: string | null;
  readonly status: TicketStatus;
  /** Goes up whenever the owner redirects the ticket, so results from an older run can be told apart. */
  readonly epoch: number;
  readonly approvedHash: string | null;
  /** Commit in the local mirror that holds the work so far. */
  readonly candidate: string | null;
  /** Commit on the main branch the work started from. */
  readonly base: string | null;
  /** Main-branch commit the checks are read from. Differs from `base` when the work builds on another ticket. */
  readonly main: string | null;
  readonly summary: string;
  /** The agents whose work is in `candidate`, newest last. */
  readonly authors: readonly string[];
  /** The latest review. It can be about an earlier attempt: compare `sha` with `candidate`. */
  readonly review: Review | null;
  readonly feedback: string | null;
  readonly question: Question | null;
  readonly decisions: readonly Decision[];
  readonly repairs: number;
  readonly failures: number;
  readonly notBefore: number;
  readonly reason: string | null;
  /** Last commit Foundry pushed; anything else on the branch is someone's edit. */
  readonly pushedSha: string | null;
  readonly prUrl: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type TicketEvent =
  | { readonly kind: 'approve'; readonly hash: string }
  | { readonly kind: 'built'; readonly sha: string; readonly base: string; readonly main?: string; readonly summary: string; readonly by?: string; readonly lesson?: string }
  | { readonly kind: 'needs_decision'; readonly question: Question; readonly sha: string | null; readonly base: string; readonly main?: string; readonly by?: string }
  | { readonly kind: 'asked'; readonly questions: readonly Question[] }
  | { readonly kind: 'answers'; readonly texts: readonly string[] }
  | { readonly kind: 'proposed'; readonly plan: Plan; readonly lesson?: string }
  | { readonly kind: 'revise'; readonly text: string }
  | { readonly kind: 'accept'; readonly hash: string }
  | { readonly kind: 'checks_passed' }
  | { readonly kind: 'checks_failed'; readonly output: string }
  | { readonly kind: 'reviewed'; readonly review: Review }
  | { readonly kind: 'review_skipped'; readonly why: string }
  /** The owner publishes work the reviewer objects to. `sha` is the commit they looked at. */
  | { readonly kind: 'overrule'; readonly sha: string }
  | { readonly kind: 'published'; readonly url: string }
  /** The owner corrects the work, also while an agent is at it or after it finished. */
  | { readonly kind: 'steer'; readonly text: string }
  /** The owner carries on by hand, on the ticket's branch, and gives it back when done. */
  | { readonly kind: 'take_over' }
  | { readonly kind: 'handed_over'; readonly base: string; readonly main: string; readonly note?: string }
  | { readonly kind: 'hand_back' }
  | { readonly kind: 'collected'; readonly sha: string; readonly base: string }
  | { readonly kind: 'nothing_new'; readonly message: string }
  | { readonly kind: 'stage_failed'; readonly message: string }
  | { readonly kind: 'block'; readonly message: string }
  | { readonly kind: 'answer'; readonly text: string }
  /** `fresh` drops earlier work and starts again from the newest main branch. */
  | { readonly kind: 'retry'; readonly fresh?: boolean }
  | { readonly kind: 'stop' };

export class InvalidTransition extends Error {}

const ALLOWED: Readonly<Record<TicketEvent['kind'], readonly TicketStatus[]>> = {
  approve: ['draft'],
  built: ['build'],
  needs_decision: ['build'],
  asked: ['refine'],
  answers: ['needs_answer'],
  proposed: ['refine'],
  revise: ['proposed'],
  accept: ['proposed'],
  checks_passed: ['check'],
  checks_failed: ['check'],
  reviewed: ['review'],
  review_skipped: ['review'],
  overrule: ['blocked'],
  published: ['publish'],
  steer: ['build', 'check', 'review', 'publish', 'blocked', 'stopped', 'done'],
  take_over: ['build', 'check', 'review', 'publish', 'needs_answer', 'blocked', 'stopped', 'done'],
  handed_over: ['handover'],
  hand_back: ['yours'],
  collected: ['collect'],
  nothing_new: ['collect'],
  stage_failed: WORK_STATUSES,
  block: WORK_STATUSES,
  answer: ['needs_answer'],
  retry: ['blocked', 'stopped'],
  stop: ['draft', ...WORK_STATUSES, 'needs_answer', 'proposed', 'yours', 'blocked'],
};

const NEW = {
  kind: 'ticket', questions: [], plan: null, parent: null, after: null, difficulty: null, lesson: null, epoch: 0, approvedHash: null, candidate: null, base: null, main: null,
  summary: '', authors: [], review: null, feedback: null, question: null, decisions: [], repairs: 0, failures: 0, notBefore: 0, reason: null, pushedSha: null, prUrl: null,
} as const;

/** Fills in fields that did not exist yet when a ticket was saved. */
export const upgrade = (doc: Partial<Ticket>): Ticket => ({ ...NEW, ...doc }) as Ticket;


export function newTicket(input: TicketInput & { readonly difficulty?: Difficulty }, now: number): Omit<Ticket, 'id'> {
  return {
    ...NEW, ...input, status: 'draft', createdAt: now, updatedAt: now,
  };
}

const MAX_TITLE = 100;

export function newIdea({ repo, text }: { readonly repo: string; readonly text: string }, now: number): Omit<Ticket, 'id'> {
  const line = text.trim().split('\n')[0]!.trim();
  const title = line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE).trimEnd()}…` : line;
  return { ...NEW, repo, title, body: text.trim(), acceptance: [], kind: 'idea', status: 'refine', createdAt: now, updatedAt: now };
}

/** Identifies the exact plan a person approved. */
export const planHash = (idea: Ticket): string => createHash('sha256').update(JSON.stringify([idea.repo, idea.plan])).digest('hex');

/** Identifies the exact text a person approved. */
export function approvalHash({ repo, title, body, acceptance }: TicketInput): string {
  return createHash('sha256').update(JSON.stringify([repo, title, body, acceptance])).digest('hex');
}

/** The name the owner's own work goes by. */
export const OWNER = 'you';

export const isApproved = (ticket: Ticket): boolean => ticket.approvedHash === approvalHash(ticket);

export const blockingFindings = (review: Review | null): readonly Finding[] => review?.findings.filter(finding => finding.severity === 'blocking') ?? [];

/** The commit the owner may publish despite its reviewer. Its checks passed, or it would not have been reviewed. */
export const overrulable = ({ status, review, candidate }: Ticket): string | null =>
  (status === 'blocked' && candidate !== null && review?.sha === candidate && blockingFindings(review).length ? candidate : null);

const findingText = ({ file, problem, suggestion }: Finding): string => `- ${file ? `${file}: ` : ''}${problem}${suggestion ? `\n  Suggestion: ${suggestion}` : ''}`;

/** Sends work back to its builder, unless its repairs are used up. */
function repair(ticket: Ticket, feedback: string, giveUp: string): Partial<Ticket> {
  return ticket.repairs >= MAX_REPAIRS
    ? { status: 'blocked', reason: `${giveUp}\n${clip(feedback)}`, feedback }
    : { status: 'build', repairs: ticket.repairs + 1, feedback, failures: 0, reason: null };
}

const authorsAfter = ({ candidate, authors }: Ticket, by: string | undefined): readonly string[] => {
  const earlier = candidate === null ? [] : authors;
  return by === undefined ? earlier : [...earlier.filter(name => name !== by), by];
};

/** Nobody can review this. Work with nothing against it goes on; work a reviewer sent back waits for the owner. */
function unreviewed(ticket: Ticket, why: string): Partial<Ticket> {
  const { review, candidate } = ticket;
  const open = blockingFindings(review);
  if (review && candidate && open.length) {
    const reason = `The reviewer asked for changes, and nobody could check that they were made. ${why}\n${clip(open.map(findingText).join('\n'))}`;
    return { status: 'blocked', failures: 0, reason, review: { ...review, sha: candidate } };
  }
  return { status: 'publish', failures: 0, notBefore: 0, reason: null, review: { by: null, sha: ticket.candidate ?? '', summary: why, findings: [] } };
}

const clip = (text: string): string => (text.length > MAX_REASON ? `…${text.slice(-MAX_REASON)}` : text);

/** The owner stepping in: earlier failures no longer count. */
function redirect(ticket: Ticket, status: TicketStatus): Partial<Ticket> {
  if (ticket.kind === 'idea' || !isApproved(ticket)) throw new InvalidTransition(`#${ticket.id} is not approved work, so there is nothing to change yet.`);
  return { status, epoch: ticket.epoch + 1, repairs: 0, failures: 0, notBefore: 0, reason: null, question: null };
}

function apply(ticket: Ticket, event: TicketEvent, now: number): Partial<Ticket> {
  switch (event.kind) {
    case 'approve': {
      if (event.hash !== approvalHash(ticket)) throw new InvalidTransition(`Ticket ${ticket.id} changed since you read it. Review it again.`);
      return { status: 'build', approvedHash: event.hash };
    }
    case 'built':
      return { status: 'check', candidate: event.sha, base: event.base, main: event.main ?? event.base, summary: event.summary, authors: authorsAfter(ticket, event.by), lesson: event.lesson ?? ticket.lesson, feedback: null, failures: 0, reason: null };
    case 'needs_decision':
      return { status: 'needs_answer', question: event.question, candidate: event.sha, authors: authorsAfter(ticket, event.by), base: event.base, main: event.main ?? event.base, failures: 0, reason: null };
    case 'asked':
      return { status: 'needs_answer', questions: event.questions, failures: 0, reason: null };
    case 'answers': {
      if (!ticket.questions.length || event.texts.length !== ticket.questions.length) throw new InvalidTransition('Answer every question first.');
      const answered = ticket.questions.map((question, index) => ({ question: question.text, answer: event.texts[index]! }));
      return { status: 'refine', epoch: ticket.epoch + 1, questions: [], decisions: [...ticket.decisions, ...answered] };
    }
    case 'proposed':
      return { status: 'proposed', plan: event.plan, lesson: event.lesson ?? ticket.lesson, failures: 0, reason: null };
    case 'revise':
      return { status: 'refine', epoch: ticket.epoch + 1, decisions: [...ticket.decisions, { question: 'What should change in the plan?', answer: event.text }] };
    case 'accept':
      if (event.hash !== planHash(ticket)) throw new InvalidTransition('The plan changed since you read it. Review it again.');
      return { status: 'done', approvedHash: event.hash };
    case 'checks_passed':
      return { status: 'review', failures: 0, reason: null };
    case 'checks_failed':
      return repair(ticket, event.output, `Checks still fail after ${MAX_REPAIRS} repairs.`);
    case 'reviewed': {
      const { review } = event;
      const blocking = blockingFindings(review);
      if (!blocking.length) return { status: 'publish', review, failures: 0, reason: null };
      return { ...repair(ticket, `The reviewer found:\n${blocking.map(findingText).join('\n')}`, `The reviewer still objects after ${MAX_REPAIRS} repairs.`), review };
    }
    case 'review_skipped':
      return unreviewed(ticket, event.why);
    case 'overrule':
      if (event.sha !== overrulable(ticket)) throw new InvalidTransition('That is not something you can publish as it is. Look at the ticket again.');
      return { status: 'publish', epoch: ticket.epoch + 1, failures: 0, notBefore: 0, reason: null };
    case 'published':
      return { status: 'done', prUrl: event.url, failures: 0, reason: null };
    case 'steer':
      return { ...redirect(ticket, 'build'), decisions: [...ticket.decisions, { question: 'What the owner wants changed in the work so far', answer: event.text }] };
    case 'take_over':
      return redirect(ticket, 'handover');
    case 'handed_over':
      return { status: 'yours', base: event.base, main: event.main, failures: 0, reason: event.note ?? null };
    case 'hand_back':
      return { status: 'collect', epoch: ticket.epoch + 1, reason: null };
    case 'collected':
      return { status: 'check', candidate: event.sha, base: event.base, authors: authorsAfter(ticket, OWNER), summary: ticket.summary || 'You did this one yourself.', feedback: null, failures: 0, reason: null };
    case 'nothing_new':
      return { status: 'yours', failures: 0, reason: event.message };
    case 'stage_failed': {
      const failures = ticket.failures + 1;
      const reason = clip(event.message);
      // The work passed its checks, so a reviewer that keeps failing must not hold it up.
      if (ticket.status === 'review' && failures >= MAX_FAILURES) return unreviewed(ticket, `The review failed ${failures} times. ${reason}`);
      return failures >= MAX_FAILURES
        ? { status: 'blocked', failures, reason }
        : { failures, reason, notBefore: now + RETRY_DELAY_MS * 2 ** (failures - 1) };
    }
    case 'block':
      return { status: 'blocked', reason: clip(event.message) };
    case 'answer':
      if (!ticket.question) throw new InvalidTransition('Answer every question first.');
      return { status: 'build', epoch: ticket.epoch + 1, question: null, decisions: [...ticket.decisions, { question: ticket.question.text, answer: event.text }] };
    case 'retry':
      if (ticket.kind === 'idea') return { status: 'refine', epoch: ticket.epoch + 1, failures: 0, notBefore: 0, reason: null, questions: [] };
      // A rejected draft goes back to being a draft: it still needs approval.
      if (ticket.approvedHash === null) return { status: 'draft', epoch: ticket.epoch + 1 };
      if (!isApproved(ticket)) throw new InvalidTransition(`Ticket ${ticket.id} needs approval before it can run.`);
      return {
        status: 'build', epoch: ticket.epoch + 1, repairs: 0, failures: 0, notBefore: 0, reason: null, question: null,
        ...(event.fresh ? { after: null, base: null, main: null, candidate: null, feedback: null, lesson: null, review: null, authors: [] } : {}),
      };
    case 'stop':
      return { status: 'stopped', epoch: ticket.epoch + 1 };
  }
}

export function transition(ticket: Ticket, event: TicketEvent, now: number): Ticket {
  if (!ALLOWED[event.kind].includes(ticket.status)) {
    throw new InvalidTransition(`Ticket ${ticket.id} is ${ticket.status}; "${event.kind}" does not apply.`);
  }
  return { ...ticket, ...apply(ticket, event, now), updatedAt: now };
}
