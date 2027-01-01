import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type FoundryCard, type FoundryRun, type FoundryTicketDetail } from '../api.ts';
import { TicketActions, agentName, type Act } from './FoundryControls.tsx';
import { MergePanel, StepIn } from './FoundryMerge.tsx';
import { IdeaPlan, IdeaQuestions } from './FoundryIdea.tsx';
import { Icon } from './Icon.tsx';
import { EVENTS, STAGE_NAME, duration, eventText, isProblem, stateText, when } from './foundryText.ts';
import { usePolled } from './usePolled.ts';

type Select = (id: number) => void;
const TicketLink = ({ id, onSelect }: { readonly id: number; readonly onSelect: Select }) => <button className="foundry-link" onClick={() => onSelect(id)}>#{id}</button>;

function Facts({ card, detail, running, onSelect }: { readonly card: FoundryCard; readonly detail: FoundryTicketDetail; readonly running: boolean; readonly onSelect: Select }) {
  const { where } = detail;
  const idea = card.kind === 'idea';
  return <dl className="foundry-facts">
    <dt>Status</dt><dd>{stateText(card, running)}</dd>
    <dt>Added</dt><dd>{when(card.createdAt)}</dd>
    <dt>Queued</dt><dd>{when(card.queuedAt)}</dd>
    <dt>First started</dt><dd>{when(card.startedAt)}</dd>
    <dt>Finished</dt><dd>{when(card.finishedAt)}{card.finishedAt && card.startedAt ? ` (${duration(card.finishedAt - card.startedAt)} after it started)` : ''}</dd>
    <dt>Agents used</dt><dd>{card.vendors.map(agentName).join(', ') || 'None yet'}</dd>
    {card.difficulty && <><dt>Difficulty</dt><dd>{card.difficulty[0]!.toUpperCase() + card.difficulty.slice(1)}</dd></>}
    {!idea && <><dt>Repairs</dt><dd>{card.repairs}</dd></>}
    {card.parent !== null && <><dt>From idea</dt><dd><TicketLink id={card.parent} onSelect={onSelect} /></dd></>}
    {detail.after !== null && <><dt>Builds on</dt><dd><TicketLink id={detail.after} onSelect={onSelect} />. Merge that one first.</dd></>}
    {detail.children.length > 0 && <><dt>Tickets</dt><dd>{detail.children.map((id) => <span key={id}><TicketLink id={id} onSelect={onSelect} /> </span>)}</dd></>}
    <dt>Repo</dt><dd><code>{where.place}</code></dd>
    {!idea && <><dt>Branch</dt><dd><code>{where.branch}</code>{where.pushed ? '' : where.commit ? ' (not pushed yet)' : ' (nothing yet)'}</dd></>}
    {where.commit && <><dt>Commit</dt><dd><code>{where.commit.slice(0, 10)}</code></dd></>}
    {card.result && /^https:\/\//.test(card.result) && <><dt>Pull request</dt><dd><a href={card.result} target="_blank" rel="noreferrer">{card.result}</a></dd></>}
  </dl>;
}

const lineTone = (line: string): string | undefined => (/^\+(?!\+\+ )/.test(line) ? 'is-added' : /^-(?!-- )/.test(line) ? 'is-removed' : undefined);

function Changes({ id }: { readonly id: number }) {
  const load = useCallback(async () => (await api.foundryChanges(id)).changes, [id]);
  const { data, error } = usePolled(load, null);
  if (error) return <p role="alert">Couldn’t load the changes. {error}</p>;
  if (!data) return <p>Loading…</p>;
  if (!data.files.length) return <p>No files changed.</p>;
  return <>
    <ul>{data.files.map((file) => <li key={file.path}><code>{file.path}</code> +{file.added} −{file.removed}</li>)}</ul>
    <details><summary>Show the diff</summary><pre className="foundry-diff">{data.diff.split('\n').map((line, index) => <span key={index} className={lineTone(line)}>{line}</span>)}</pre></details>
  </>;
}

function ReviewResult({ review }: { readonly review: NonNullable<FoundryTicketDetail['review']> }) {
  return <>
    <h3>{review.by ? `Review by ${agentName(review.by)}` : 'Not reviewed by a second agent'}</h3>
    {!review.current && <p>This was about an earlier attempt.</p>}
    <p className="foundry-body">{review.summary}</p>
    {review.findings.length > 0 && <ul className="foundry-findings">{review.findings.map((finding, index) => <li key={index}>
      <strong className={finding.severity === 'blocking' ? 'foundry-bad' : undefined}>{finding.severity === 'blocking' ? 'Must fix' : 'Note'}</strong>{finding.file && <> <code>{finding.file}</code></>}
      <p>{finding.problem}</p>{finding.suggestion && <p>Suggestion: {finding.suggestion}</p>}
    </li>)}</ul>}
    {review.risk && <p>The reviewer says you should look before merging: {review.risk}</p>}
  </>;
}

function Activity({ run, everyMs }: { readonly run: FoundryRun; readonly everyMs: number }) {
  const load = useCallback(async () => (await api.foundryActivity(run.id)).activity, [run.id]);
  const { data, error } = usePolled(load, run.status === 'running' ? everyMs : null);
  if (error) return <p role="alert">Couldn’t load the activity. {error}</p>;
  if (!data?.length) return <p>{data ? 'Nothing recorded.' : 'Loading…'}</p>;
  return <ol className="foundry-activity">{data.map((entry, index) => <li key={index} data-kind={entry.kind}>{entry.text}</li>)}</ol>;
}

function Runs({ runs, everyMs }: { readonly runs: readonly FoundryRun[]; readonly everyMs: number }) {
  const latest = runs.findLast((run) => run.hasLog)?.id;
  const [picked, setPicked] = useState<number>();
  const shown = runs.find((run) => run.id === (picked ?? latest));
  if (!runs.length) return <p>No runs yet.</p>;
  return <>
    <ul className="foundry-runs">{runs.map((run) => <li key={run.id}>
      <span>{STAGE_NAME[run.stage] ?? run.stage}{run.vendor ? ` by ${agentName(run.vendor)}${run.model ? ` (${run.model})` : ''}` : ''} · {when(run.startedAt)}{run.endedAt ? ` · ${duration(run.endedAt - run.startedAt)}` : ''}</span>
      <span className={isProblem(run.status) ? 'foundry-bad' : undefined}>{run.status === 'running' ? 'Running' : EVENTS[run.status] ?? run.status}
        {run.hasLog && <> · <button className="foundry-link" aria-pressed={shown?.id === run.id} onClick={() => setPicked(run.id)}>Show activity</button></>}</span>
      {run.detail && <small>{EVENTS[run.detail] ?? run.detail}</small>}
    </li>)}</ul>
    {shown?.hasLog && <><h3>What {shown.vendor ? agentName(shown.vendor) : 'Foundry'} did in run {shown.id} ({STAGE_NAME[shown.stage] ?? shown.stage})</h3><Activity key={shown.id} run={shown} everyMs={everyMs} /></>}
  </>;
}

function Timeline({ history }: { readonly history: FoundryTicketDetail['history'] }) {
  return <ol className="foundry-timeline">{history.map((entry, index) => <li key={index}>
    <time dateTime={new Date(entry.at).toISOString()}>{when(entry.at)}</time>
    <div><span className={isProblem(entry.kind) ? 'foundry-bad' : undefined}>{eventText(entry)}</span>
      {entry.kind !== 'started' && entry.detail && <pre>{entry.detail}</pre>}</div>
  </li>)}</ol>;
}

export function TicketDetail({ card, everyMs, running, act, onSelect, onClose }: {
  readonly card: FoundryCard; readonly everyMs: number; readonly running: boolean; readonly act: Act; readonly onSelect: Select; readonly onClose: () => void;
}) {
  // A change on the board reloads the detail too, so the two never disagree for long.
  const load = useCallback(async () => (await api.foundryTicket(card.id)).ticket, [card.id, card.status, card.epoch]);
  const { data, error } = usePolled(load, everyMs);
  const top = useRef<HTMLElement>(null);
  useEffect(() => { top.current?.scrollIntoView({ block: 'nearest' }); }, []);
  const idea = card.kind === 'idea';
  return <section ref={top} className="workspace-panel foundry-detail" aria-labelledby="foundry-ticket">
    <div className="section-heading">
      <div><h2 id="foundry-ticket">#{card.id} {card.title}</h2><p>{idea ? 'Idea' : 'Ticket'} · {card.repo}</p></div>
      <button className="icon-btn" onClick={onClose} aria-label="Close ticket"><Icon name="close" size={16} /></button>
    </div>
    {card.reason && <pre className="foundry-reason">{card.reason}</pre>}
    {card.question && <div className="foundry-callout"><strong>{card.question.text}</strong><p>The agent recommends: {card.question.recommendation}</p></div>}
    {card.status === 'needs_answer' && card.questions.length > 0 && <IdeaQuestions key={card.epoch} card={card} act={act} />}
    <MergePanel card={card} act={act} />
    <TicketActions card={card} hash={data?.hash} act={act} />
    <StepIn card={card} branch={data?.where.branch} act={act} />
    {error && <p role="alert">Couldn’t refresh this ticket. {error}</p>}
    {data && <>
      {idea && <IdeaPlan key={card.epoch} card={card} detail={data} act={act} />}
      <h3>Progress</h3>
      <Facts card={card} detail={data} running={running} onSelect={onSelect} />
      {data.summary && <><h3>What was done</h3><p className="foundry-body">{data.summary}</p></>}
      {data.review && <ReviewResult review={data.review} />}
      {!idea && data.where.commit && <><h3>Files changed</h3><Changes key={data.where.commit} id={card.id} /></>}
      <h3>{idea ? 'The idea' : 'What was asked for'}</h3>
      <p className="foundry-body">{data.body}</p>
      <ul>{data.acceptance.map((item) => <li key={item}>{item}</li>)}</ul>
      {data.decisions.length > 0 && <><h3>Your answers</h3><ul>{data.decisions.map((entry, index) => <li key={index}>{entry.question} <strong>{entry.answer}</strong></li>)}</ul></>}
      <h3>Runs</h3><Runs runs={data.runs} everyMs={everyMs} />
      <h3>Timeline</h3><Timeline history={data.history} />
    </>}
  </section>;
}
