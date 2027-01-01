import { InvalidTransition } from './pipeline.ts';

/** What happens to finished work. Rules only: `merger.ts` does the work. */

/** How often in a row the owner must agree with "I would merge this" before Foundry may merge by itself. */
export const AGREEMENTS_NEEDED = 10;

export type MergeStatus = 'waiting' | 'declined' | 'queued' | 'merged' | 'failed' | 'broken' | 'reverting' | 'reverted';

export interface MergeRecord {
  readonly ticketId: number;
  readonly repo: string;
  /** The commit all of this is about. */
  readonly sha: string;
  readonly status: MergeStatus;
  /** Why the owner has to look. Empty means Foundry would merge it. */
  readonly reasons: readonly string[];
  /** Who decided to merge it. Null while undecided, or when it was merged outside Foundry. */
  readonly by: 'you' | 'foundry' | null;
  readonly note: string | null;
  /** The commit Foundry put on the main branch. */
  readonly mergeSha: string | null;
  /** Main's own checks are still being watched. */
  readonly watching: boolean;
  readonly failures: number;
  readonly notBefore: number;
  /** When it got its present status. */
  readonly since: number;
}

export interface RepoState {
  readonly repo: string;
  readonly streak: number;
  /** The owner let Foundry merge low-risk work by itself. */
  readonly auto: boolean;
  /** Main broke after a merge, so nothing in this repo moves until the owner acts. */
  readonly hold: { readonly ticketId: number; readonly reason: string } | null;
}

export type MergeEvent =
  | { readonly kind: 'merge'; readonly sha: string }
  | { readonly kind: 'decline'; readonly sha: string }
  | { readonly kind: 'revert'; readonly sha: string }
  /** Something to wait for, such as the repo's own checks. Only while nothing has been pushed. */
  | { readonly kind: 'merge_wait'; readonly note: string; readonly until: number }
  | { readonly kind: 'merge_error'; readonly note: string }
  | { readonly kind: 'merge_failed'; readonly note: string }
  /** Saved before the push, so a crash right after it is understood. */
  | { readonly kind: 'merge_ready'; readonly mergeSha: string }
  | { readonly kind: 'merged'; readonly watch: boolean }
  | { readonly kind: 'merged_elsewhere' }
  | { readonly kind: 'main_ok'; readonly note: string | null }
  | { readonly kind: 'main_broken'; readonly note: string }
  | { readonly kind: 'reverted' }
  | { readonly kind: 'revert_failed'; readonly note: string };

export interface Merging { readonly record: MergeRecord; readonly repo: RepoState }

const MAX_FAILURES = 5;
const RETRY_MS = 60_000;
/** Once one of these is reached, the work can no longer be changed or taken over. */
export const LOCKED: readonly MergeStatus[] = ['queued', 'merged', 'broken', 'reverting'];

const ALLOWED: Readonly<Record<MergeEvent['kind'], readonly MergeStatus[]>> = {
  merge: ['waiting', 'declined', 'failed'], decline: ['waiting', 'failed', 'queued'], revert: ['merged', 'broken'],
  merge_wait: ['queued'], merge_error: ['queued', 'reverting'], merge_failed: ['queued'], merge_ready: ['queued'], merged: ['queued'],
  merged_elsewhere: ['waiting', 'declined', 'failed', 'queued'], main_ok: ['merged'], main_broken: ['merged'], reverted: ['reverting'], revert_failed: ['reverting'],
};

export const newRepoState = (repo: string): RepoState => ({ repo, streak: 0, auto: false, hold: null });

export function assessed(input: { ticketId: number; repo: string; sha: string; reasons: readonly string[] }, state: RepoState, now: number): MergeRecord {
  const byItself = state.auto && !input.reasons.length;
  return { ...input, status: byItself ? 'queued' : 'waiting', by: byItself ? 'foundry' : null, note: null, mergeSha: null, watching: false, failures: 0, notBefore: 0, since: now };
}

function apply({ record, repo }: Merging, event: MergeEvent, now: number): { readonly record?: Partial<MergeRecord>; readonly repo?: Partial<RepoState> } {
  const low = !record.reasons.length;
  const enter = (status: MergeStatus, more: Partial<MergeRecord> = {}): Partial<MergeRecord> => ({ status, since: now, failures: 0, notBefore: 0, note: null, ...more });
  // Agreeing only counts the first time, and only with a verdict of low risk.
  const agreed = low && record.status === 'waiting' ? { streak: repo.streak + 1 } : {};
  switch (event.kind) {
    case 'merge': return { record: enter('queued', { by: 'you' }), repo: agreed };
    case 'decline': {
      if (record.mergeSha) throw new InvalidTransition(`#${record.ticketId} is being merged right now. You can undo it afterwards.`);
      if (!low || record.status === 'failed') return { record: enter('declined') };
      // Taking back your own approval only takes back what it counted for.
      const withdrawn = record.status === 'queued' && record.by === 'you';
      return { record: enter('declined', { by: null }), repo: withdrawn ? { streak: Math.max(0, repo.streak - 1) } : { streak: 0, auto: false } };
    }
    case 'revert':
      if (!record.mergeSha) throw new InvalidTransition('Foundry did not merge this, so it cannot undo it.');
      return { record: enter('reverting', { watching: false }) };
    case 'merge_wait': return { record: { note: event.note, notBefore: event.until, failures: 0, mergeSha: null } };
    case 'merge_error': {
      const failures = record.failures + 1;
      if (failures < MAX_FAILURES) return { record: { failures, note: event.note, notBefore: now + RETRY_MS * failures } };
      return { record: enter(record.status === 'reverting' ? 'broken' : 'failed', { note: event.note }) };
    }
    case 'merge_failed': return { record: enter('failed', { note: event.note }) };
    case 'merge_ready': return { record: { mergeSha: event.mergeSha } };
    case 'merged': return { record: enter('merged', { watching: event.watch }) };
    case 'merged_elsewhere': return { record: enter('merged', { by: null, mergeSha: null }), repo: agreed };
    case 'main_ok': return { record: { watching: false, note: event.note } };
    case 'main_broken': return {
      record: enter('broken', { note: event.note, watching: false }),
      repo: { streak: 0, auto: false, hold: repo.hold ?? { ticketId: record.ticketId, reason: event.note } },
    };
    case 'reverted': return { record: enter('reverted'), repo: repo.hold?.ticketId === record.ticketId ? { hold: null } : {} };
    case 'revert_failed': return { record: enter(repo.hold?.ticketId === record.ticketId ? 'broken' : 'merged', { note: event.note }) };
  }
}

export function advanceMerge(current: Merging, event: MergeEvent, now: number): Merging {
  const { record } = current;
  if (!ALLOWED[event.kind].includes(record.status)) throw new InvalidTransition(`#${record.ticketId} has moved on. Look at it again.`);
  if ('sha' in event && event.sha !== record.sha) throw new InvalidTransition(`#${record.ticketId} changed since you looked. Look at it again.`);
  const next = apply(current, event, now);
  return { record: { ...record, ...next.record }, repo: { ...current.repo, ...next.repo } };
}

export type RepoAction = 'carry_on' | 'auto_on' | 'auto_off';

export function changeRepo(state: RepoState, action: RepoAction, ticketId?: number): RepoState {
  // An old button must not wave through a later problem.
  if (action === 'carry_on' && state.hold?.ticketId !== ticketId) throw new InvalidTransition(`${state.repo} is not on hold for that any more. Look at it again.`);
  if (action === 'carry_on') return { ...state, hold: null };
  if (action === 'auto_off') return { ...state, auto: false };
  if (state.streak < AGREEMENTS_NEEDED) throw new InvalidTransition(`You need to agree ${AGREEMENTS_NEEDED} times in a row first. So far: ${state.streak}.`);
  return { ...state, auto: true };
}
