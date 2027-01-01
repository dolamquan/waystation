import { useState, type FormEvent, type ReactNode } from 'react';
import { api, type FoundryAction, type FoundryBoard, type FoundryCard } from '../api.ts';
import { Icon } from './Icon.tsx';

/** Runs an action, reports how it went, and refreshes. Resolves to whether it worked. */
export type Act = (work: () => Promise<unknown>, done: string) => Promise<boolean>;

export const agentName = (vendor: string): string => (vendor === 'codex' ? 'Codex' : vendor === 'claude' ? 'Claude' : vendor);

export function useBusy(act: Act): { readonly busy: boolean; readonly run: Act } {
  const [busy, setBusy] = useState(false);
  const run: Act = async (work, done) => {
    setBusy(true);
    try { return await act(work, done); } finally { setBusy(false); }
  };
  return { busy, run };
}

/** Every agent that is not signed in, with the command that fixes it. */
function SignIn({ board }: { readonly board: FoundryBoard }) {
  const missing = board.agents.filter((agent) => !agent.signedIn);
  if (!missing.length) return null;
  const none = missing.length === board.agents.length;
  return <details className="foundry-callout" open={none}>
    <summary>{none ? 'Sign in an agent first' : `${missing.map((agent) => agentName(agent.name)).join(' and ')} isn’t signed in, so it can’t help yet`}</summary>
    <p>Foundry uses its own login, separate from your other sessions. Run this in a terminal. You only need to do it once.</p>
    {missing.map((agent) => <pre key={agent.name}>{`${agent.name === 'claude' ? 'claude setup-token\n' : ''}cd "${board.folder}"\nnpm run foundry -- login ${agent.name}`}</pre>)}
    {missing.some((agent) => agent.name === 'claude') && <p>The first Claude command prints a token. Paste it when the last command asks for it.</p>}
  </details>;
}

type Usage = FoundryBoard['usage'][number];
const usageTitle = (rows: readonly Usage[]): string | undefined => rows.map((row) => `${row.label}: ${row.usedPercent}% used${row.resetsAt ? `, resets ${new Date(row.resetsAt).toLocaleString()}` : ''} (as of ${new Date(row.at).toLocaleString()})`).join('\n') || undefined;

function Agents({ board, act }: { readonly board: FoundryBoard; readonly act: Act }) {
  const { busy, run } = useBusy(act);
  return <ul className="foundry-agents" aria-label="Agents">{board.agents.map((agent) => {
    const off = board.unavailable.find((entry) => entry.vendor === agent.name);
    const card = board.tickets.find((ticket) => ticket.active?.vendor === agent.name);
    const state = !agent.signedIn ? 'not signed in' : off ? (off.until ? `resting until ${new Date(off.until).toLocaleString()}` : 'needs a new login')
      : card ? `working on #${card.id}` : 'ready';
    const usage = board.usage.filter((row) => row.vendor === agent.name);
    return <li key={agent.name} title={usageTitle(usage)} data-state={card ? 'working' : !agent.signedIn || off ? 'off' : 'ready'}><strong>{agentName(agent.name)}</strong> {state}
      {agent.name === 'claude' && agent.signedIn && !off && usage.length === 0 && <span title="Claude only says how much of the plan is used once it is close to a limit."> · use not reported</span>}
      {usage.length > 0 && !off && <> · {usage.map((row) => `${row.label} ${row.usedPercent}%`).join(', ')}</>}
      {off?.until && <> · {off.reason} <button className="foundry-link" disabled={busy} onClick={() => void run(() => api.wakeFoundryAgent(agent.name), `${agentName(agent.name)} can work again. It is checked again after its next run.`)}>Use it now</button></>}</li>;
  })}</ul>;
}

export type Adding = 'idea' | 'ticket' | 'repo' | 'phone';

export function FoundryStatus({ board, act, onAdd }: { readonly board: FoundryBoard; readonly act: Act; readonly onAdd: (what: Adding) => void }) {
  const { busy, run } = useBusy(act);
  const ready = board.agents.some((agent) => agent.signedIn);
  const restarting = board.wanted && !board.running && !board.starting;
  const label = board.stopping ? 'Stopping' : board.starting ? 'Starting' : board.running ? (board.paused ? 'Paused' : 'Running') : restarting ? 'Restarting soon' : 'Not running';
  return <>
    <div className="foundry-status">
      <button className="btn btn-go" disabled={!board.repos.length} onClick={() => onAdd('idea')}><Icon name="plus" size={15} />New idea</button>
      <button className="btn" disabled={!board.repos.length} onClick={() => onAdd('ticket')}>New ticket</button>
      <button className="btn" onClick={() => onAdd('repo')}>Add repo</button>
      <button className="btn" onClick={() => onAdd('phone')}>{board.phone.status === 'linked' ? 'Phone' : 'Connect phone'}</button>
      <span className={`status-pill ${board.running && !board.stopping && !board.paused ? 'status-active' : 'status-warning'}`}>{label}</span>
      {board.running && !board.stopping && (board.paused
        ? <button className="btn btn-go" disabled={busy} onClick={() => void run(api.resumeFoundry, 'Carrying on')}><Icon name="play" size={15} />Resume</button>
        : <button className="btn" disabled={busy} onClick={() => void run(api.pauseFoundry, 'Paused. Work already running finishes its step.')}><Icon name="pause" size={15} />Pause</button>)}
      {board.running || restarting
        ? <button className="btn" disabled={busy || board.stopping} onClick={() => void run(api.stopFoundry, 'Foundry is stopping')}>Stop Foundry</button>
        : <button className="btn" disabled={busy || board.starting || !ready} onClick={() => void run(api.startFoundry, 'Foundry is starting')}><Icon name="play" size={15} />Start Foundry</button>}
      <Agents board={board} act={act} />
    </div>
    <p className="foundry-hint">{board.running && board.paused
      ? 'Paused: nothing new starts until you resume. Your phone still works.'
      : board.wanted
      ? 'Foundry stays on until you stop it. It keeps working when you close Waystation, and comes back after a crash or a restart once Waystation is open.'
      : 'Start Foundry once and it keeps working through the queue until you stop it.'}</p>
    {board.phone.problem && <p className="foundry-problem" role="status">Phone: {board.phone.problem}</p>}
    {board.problem && <p className="foundry-problem" role="status">{board.problem}</p>}
    <SignIn board={board} />
  </>;
}

type Repos = FoundryBoard['repos'];
interface FormProps { readonly act: Act; readonly onClose: () => void }

function RepoPicker({ repos, value, onChange }: { readonly repos: Repos; readonly value: string; readonly onChange: (name: string) => void }) {
  const chosen = repos.find((repo) => repo.name === value);
  return <label>Repo<select value={value} onChange={(event) => onChange(event.target.value)}>{repos.map((repo) => <option key={repo.name}>{repo.name}</option>)}</select>
    {chosen && <small>{chosen.where}. Agents start from the last commit on {chosen.base}.</small>}</label>;
}

function FormButtons({ label, disabled, onClose }: { readonly label: string; readonly disabled: boolean; readonly onClose: () => void }) {
  return <div className="foundry-actions">
    <button className="btn btn-go" type="submit" disabled={disabled}>{label}</button>
    <button className="btn btn-ghost" type="button" onClick={onClose}>Cancel</button>
  </div>;
}

export function NewIdea({ repos, act, onClose }: FormProps & { readonly repos: Repos }) {
  const { busy, run } = useBusy(act);
  const [repo, setRepo] = useState(repos[0]?.name ?? '');
  const [text, setText] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => api.addFoundryIdea({ repo, text }), 'Idea added. An agent will turn it into a plan for you to review.')) onClose();
  };
  return <form className="workspace-panel foundry-form" onSubmit={(event) => void submit(event)} aria-label="New idea">
    <RepoPicker repos={repos} value={repo} onChange={setRepo} />
    <label>What’s the idea?<textarea value={text} onChange={(event) => setText(event.target.value)} rows={5} minLength={10} required autoFocus />
      <small>Rough is fine. An agent reads the repo, asks up to 3 questions at a time, and writes a plan. Nothing is built until you approve it.</small></label>
    <FormButtons label="Refine this idea" disabled={busy} onClose={onClose} />
  </form>;
}

export function NewTicket({ repos, act, onClose }: FormProps & { readonly repos: Repos }) {
  const { busy, run } = useBusy(act);
  const [repo, setRepo] = useState(repos[0]?.name ?? '');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [criteria, setCriteria] = useState('');
  const acceptance = criteria.split('\n').map((line) => line.replace(/^\s*[-*]\s+/, '').trim()).filter(Boolean);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => api.addFoundryTicket({ repo, title, body, acceptance }), 'Ticket added. Approve it to queue it.')) onClose();
  };
  return <form className="workspace-panel foundry-form" onSubmit={(event) => void submit(event)} aria-label="New ticket">
    <RepoPicker repos={repos} value={repo} onChange={setRepo} />
    <label>Title<input value={title} onChange={(event) => setTitle(event.target.value)} minLength={3} maxLength={120} required autoFocus /></label>
    <label>What should change?<textarea value={body} onChange={(event) => setBody(event.target.value)} rows={4} required /></label>
    <label>How will you know it works? One point per line<textarea value={criteria} onChange={(event) => setCriteria(event.target.value)} rows={4} required /></label>
    <FormButtons label="Add ticket" disabled={busy || !acceptance.length} onClose={onClose} />
  </form>;
}

export function AddRepo({ act, onClose }: FormProps) {
  const { busy, run } = useBusy(act);
  const [path, setPath] = useState('');
  const [base, setBase] = useState('main');
  const [setup, setSetup] = useState('');
  const [check, setCheck] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => api.addFoundryRepo({ path, base, setup, check }), 'Repo added')) onClose();
  };
  return <form className="workspace-panel foundry-form" onSubmit={(event) => void submit(event)} aria-label="Add repo">
    <label>Folder of the git repo<input value={path} onChange={(event) => setPath(event.target.value)} placeholder="C:\\code\\my-project" required autoFocus />
      <small>Your files are never touched. Finished work arrives as branches named foundry/ticket-1, foundry/ticket-2 and so on. Agents only see what is committed.</small></label>
    <label>Main branch<input value={base} onChange={(event) => setBase(event.target.value)} required /></label>
    <label>Install command (optional)<input value={setup} onChange={(event) => setSetup(event.target.value)} placeholder="npm ci" /></label>
    <label>Check command<input value={check} onChange={(event) => setCheck(event.target.value)} placeholder="npm test" />
      <small>It runs on Linux without internet. Leave it empty if the repo has a .foundry.yml.</small></label>
    <FormButtons label="Add repo" disabled={busy} onClose={onClose} />
  </form>;
}

function Answer({ card, busy, send }: { readonly card: FoundryCard; readonly busy: boolean; readonly send: (text: string) => void }) {
  const [text, setText] = useState('');
  return <form className="foundry-form" onSubmit={(event) => { event.preventDefault(); send(text); }}>
    <div className="foundry-actions">{card.question?.options.map((option) => <button key={option} type="button" className="btn" disabled={busy} onClick={() => send(option)}>{option}</button>)}</div>
    <label>Or answer in your own words<input value={text} onChange={(event) => setText(event.target.value)} maxLength={4000} /></label>
    <div className="foundry-actions"><button className="btn btn-go" type="submit" disabled={busy || !text.trim()}>Send answer</button></div>
  </form>;
}

/** `hash` identifies the ticket text on screen; it is undefined until that text has loaded. */
export function TicketActions({ card, hash, act }: { readonly card: FoundryCard; readonly hash: string | undefined; readonly act: Act }) {
  const { busy, run } = useBusy(act);
  const send = (action: FoundryAction, done: string) => void run(() => api.foundryAction(card.id, action), done);
  const button = (label: string, action: FoundryAction, done: string, tone = ''): ReactNode =>
    <button className={`btn ${tone}`} disabled={busy} onClick={() => send(action, done)}>{label}</button>;
  const { status } = card;
  const idea = card.kind === 'idea';
  const putAway = card.archived ? button('Take out of the archive', { action: 'unarchive' }, 'Taken out of the archive')
    : card.settled && button('Archive', { action: 'archive' }, 'Archived. Nothing was deleted.');
  if (status === 'done') return putAway ? <div className="foundry-actions">{putAway}</div> : null;
  return <>
    {status === 'needs_answer' && card.question && <Answer key={card.epoch} card={card} busy={busy} send={(text) => send({ action: 'answer', epoch: card.epoch, text }, 'Answer sent')} />}
    <div className="foundry-actions">
      {status === 'draft' && <button className="btn btn-go" disabled={busy || !hash} onClick={() => hash && send({ action: 'approve', hash }, 'Approved and queued')}><Icon name="check" size={15} />Approve</button>}
      {status === 'stopped' && !card.approved && !idea && button('Back to draft', { action: 'retry' }, 'The ticket is a draft again', 'btn-go')}
      {card.overrule && button('Publish it anyway', { action: 'overrule', sha: card.overrule }, 'It will be published as it is')}
      {card.approved && (status === 'blocked' || status === 'stopped') && <>
        {button('Try again', { action: 'retry' }, 'Queued again', 'btn-go')}
        {button('Start over from main', { action: 'retry', fresh: true }, 'Queued to start over')}
      </>}
      {idea && (status === 'blocked' || status === 'stopped') && button('Refine again', { action: 'retry' }, 'Queued again', 'btn-go')}
      {status !== 'stopped' && button(idea ? 'Drop idea' : status === 'draft' ? 'Reject' : 'Stop ticket', { action: 'stop' }, idea ? 'Idea dropped' : 'Ticket stopped')}
      {putAway}
    </div>
  </>;
}
