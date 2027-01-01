import { useState, type FormEvent } from 'react';
import type { FoundryRepoAction } from '../../../daemon/foundry/control.ts';
import { api, type FoundryBoard, type FoundryCard } from '../api.ts';
import { useBusy, type Act } from './FoundryControls.tsx';
import { when } from './foundryText.ts';

/** Matches AGREEMENTS_NEEDED in daemon/foundry/merge.ts. */
const AGREEMENTS_NEEDED = 10;

type Merge = NonNullable<FoundryCard['merge']>;
const HEADINGS: Record<Merge['status'], string> = {
  waiting: 'Ready to merge', declined: 'Left to you to merge', queued: 'Being merged', merged: 'Merged', failed: 'Not merged',
  broken: 'Main broke after this was merged', reverting: 'Undoing the merge', reverted: 'The merge was undone',
};
const MERGED_BY = { foundry: 'Foundry merged it by itself', you: 'You approved it', outside: 'It was merged outside Foundry' } as const;

interface MergePanelProps { readonly card: FoundryCard; readonly act: Act }
export function MergePanel({ card, act }: MergePanelProps) {
  const { busy, run } = useBusy(act);
  const { merge } = card;
  if (!merge) return null;
  const { sha, status, reasons } = merge;
  const low = !reasons.length;
  const firstLook = low && status === 'waiting';
  const send = (action: 'merge' | 'decline' | 'revert', done: string) => void run(() => api.foundryAction(card.id, { action, sha }), done);
  const canMerge = status === 'waiting' || status === 'declined' || status === 'failed';
  return <section className="foundry-callout" aria-label="Merge">
    <strong>{HEADINGS[status]}</strong>
    {canMerge && (low ? <p>Low risk: Foundry would merge this.</p> : <>
      <p>Look at this before it is merged:</p>
      <ul>{reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
    </>)}
    {status === 'merged' && <p>{MERGED_BY[merge.by ?? 'outside']} · {when(merge.since)}</p>}
    {merge.note && <pre className="foundry-reason">{merge.note}</pre>}
    <div className="foundry-actions">
      {canMerge && <button className="btn btn-go" disabled={busy} onClick={() => send('merge', 'It will be merged once its checks pass with the newest main')}>{status === 'failed' ? 'Try to merge again' : firstLook ? 'Agreed, merge it' : 'Merge it'}</button>}
      {(status === 'waiting' || status === 'failed') && <button className="btn" disabled={busy} onClick={() => send('decline', 'Left to you')}>{firstLook ? 'No, this needed a look' : 'Leave it to me'}</button>}
      {status === 'queued' && <button className="btn" disabled={busy} onClick={() => send('decline', 'It will not be merged')}>Don’t merge it</button>}
      {(status === 'merged' || status === 'broken') && merge.mergeSha && <button className="btn" disabled={busy} onClick={() => send('revert', 'The merge will be undone')}>Undo the merge</button>}
    </div>
  </section>;
}

interface RepoStatesProps { readonly board: FoundryBoard; readonly act: Act; readonly onSelect: (id: number) => void }
/** Repos on hold, and whether Foundry may merge by itself. */
export function RepoStates({ board, act, onSelect }: RepoStatesProps) {
  const { busy, run } = useBusy(act);
  const send = (action: FoundryRepoAction, done: string) => void run(() => api.foundryRepoAction(action), done);
  return <>
    {board.merging.map(({ repo, streak, auto, hold }) => <div key={repo}>
      {hold && <div className="foundry-callout" role="alert">
        <strong>{repo} is on hold because its main branch is broken</strong><p>{hold.reason}</p>
        <div className="foundry-actions">
          <button className="btn btn-go" onClick={() => onSelect(hold.ticketId)}>Open #{hold.ticketId} to undo it</button>
          <button className="btn" disabled={busy} onClick={() => send({ repo, action: 'carry_on', ticketId: hold.ticketId }, 'Carrying on')}>It is fine, carry on</button>
        </div>
      </div>}
      {!hold && auto && <p className="foundry-hint">{repo}: Foundry merges low-risk work by itself. <button className="foundry-link" disabled={busy} onClick={() => send({ repo, action: 'auto_off' }, 'Foundry asks you first again')}>Ask me first again</button></p>}
      {!hold && !auto && streak > 0 && <p className="foundry-hint">
        {repo}: you agreed with Foundry {streak} {streak === 1 ? 'time' : 'times'} in a row.{' '}
        {streak < AGREEMENTS_NEEDED
          ? `After ${AGREEMENTS_NEEDED}, you can let it merge low-risk work by itself.`
          : <button className="foundry-link" disabled={busy} onClick={() => send({ repo, action: 'auto_on' }, 'Foundry now merges low-risk work by itself')}>Let Foundry merge low-risk work</button>}
      </p>}
    </div>)}
  </>;
}

const STEERABLE: readonly FoundryCard['status'][] = ['build', 'check', 'review', 'publish', 'blocked', 'stopped', 'done'];
const LOCKED: readonly Merge['status'][] = ['queued', 'merged', 'broken', 'reverting'];

interface StepInProps { readonly card: FoundryCard; readonly branch: string | undefined; readonly act: Act }
/** Correcting the work, or doing it by hand. */
export function StepIn({ card, branch, act }: StepInProps) {
  if (card.kind === 'idea' || !card.approved || (card.merge && LOCKED.includes(card.merge.status))) return null;
  if (card.status === 'yours') return <HandBack card={card} branch={branch} act={act} />;
  const canSteer = STEERABLE.includes(card.status);
  return canSteer || card.status === 'needs_answer' ? <Redirect card={card} canSteer={canSteer} act={act} /> : null;
}

function HandBack({ card, branch, act }: StepInProps) {
  const { busy, run } = useBusy(act);
  return <div className="foundry-callout">
    <strong>This one is yours now</strong>
    <p>The work so far is on its own branch. In your copy of the repo:</p>
    <pre>{`git fetch\ngit switch ${branch ?? `foundry/ticket-${card.id}`}`}</pre>
    <p>Commit your changes, push them to the same branch, then hand it back. They go through the same checks and review.</p>
    <div className="foundry-actions"><button className="btn btn-go" disabled={busy} onClick={() => void run(() => api.foundryAction(card.id, { action: 'hand_back' }), 'Handed back')}>Hand it back</button></div>
  </div>;
}

interface RedirectProps { readonly card: FoundryCard; readonly canSteer: boolean; readonly act: Act }
function Redirect({ card, canSteer, act }: RedirectProps) {
  const { busy, run } = useBusy(act);
  const [text, setText] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => api.foundryAction(card.id, { action: 'steer', text }), 'An agent will carry on with your note')) setText('');
  };
  return <details><summary>Change something or take over</summary>
    {canSteer && <form className="foundry-form" onSubmit={(event) => void submit(event)}>
      <label>What should change?<textarea value={text} onChange={(event) => setText(event.target.value)} rows={3} maxLength={4000} />
        <small>The work so far is kept, and an agent carries on with your note. This also works while an agent is building.</small></label>
      <div className="foundry-actions"><button className="btn btn-go" type="submit" disabled={busy || !text.trim()}>Send to the agent</button></div>
    </form>}
    <p>Or do it by hand: Foundry puts the work so far on a branch and waits for you.</p>
    <div className="foundry-actions"><button className="btn" disabled={busy} onClick={() => void run(() => api.foundryAction(card.id, { action: 'take_over' }), 'Its branch will be ready in a moment')}>Take over</button></div>
  </details>;
}
