import { useCallback, useState, type FormEvent, type ReactNode } from 'react';
import { api, isRemote, type Computers, type FoundryBoard, type HelperCard } from '../api.ts';
import { useBusy, type Act } from './FoundryControls.tsx';
import { Icon } from './Icon.tsx';
import { when } from './foundryText.ts';
import { ownAddress } from './ownAddress.ts';
import { usePolled } from './usePolled.ts';

const POLL_MS = 5_000;
const COPIED_MS = 2_000;

type Role = 'center' | 'helper';
type Tone = 'on' | 'rest' | 'off';
interface PanelProps { readonly board: FoundryBoard; readonly act: Act; readonly onSelect: (id: number) => void; readonly onClose?: () => void }
interface PartProps extends Pick<PanelProps, 'board' | 'act'> { readonly computers: Computers; readonly refresh: () => void }

const ROLES: readonly { readonly role: Role; readonly title: string; readonly text: string }[] = [
  { role: 'center', title: 'Center', text: 'Runs Foundry and keeps the tickets and logins. Best on a computer that stays on.' },
  { role: 'helper', title: 'Helper', text: 'Does some of the center’s work while you are not using it. Needs Docker, but no logins.' },
];

/** Also while it starts, or is about to come back after a crash. */
const foundryOn = (board: FoundryBoard, { running }: Computers): boolean => running || board.running || board.starting || board.wanted;
const currentRole = (board: FoundryBoard, computers: Computers): Role | undefined => (computers.helping ? 'helper' : foundryOn(board, computers) || computers.helpers.length ? 'center' : undefined);

const loadAddress = async (): Promise<string | null> => (isRemote() ? location.origin : ownAddress((await api.remoteStatus()).remote) ?? null);

function Status({ tone, children }: { readonly tone: Tone; readonly children: ReactNode }) {
  return <span className="computer-status" data-tone={tone}>{children}</span>;
}

function Copyable({ label, value }: { readonly label: string; readonly value: string }) {
  const [note, setNote] = useState('');
  const copy = () => {
    const done = (text: string) => { setNote(text); window.setTimeout(() => setNote(''), COPIED_MS); };
    if (!navigator.clipboard) { done('Select it to copy'); return; }
    void navigator.clipboard.writeText(value).then(() => done('Copied'), () => done('Select it to copy'));
  };
  return <div className="computer-copy"><dt>{label}</dt><dd><code>{value}</code>
    <button className="btn btn-small" onClick={copy} aria-label={`Copy ${label.toLowerCase()}`}><Icon name="copy" size={14} /><span aria-live="polite">{note || 'Copy'}</span></button></dd></div>;
}

function RolePicker({ name, current, picked, onPick }: { readonly name: string; readonly current: Role | undefined; readonly picked: Role | undefined; readonly onPick: (role: Role) => void }) {
  return <fieldset className="computer-roles">
    <legend>What should {name} do?</legend>
    {ROLES.map(({ role, title, text }) => <label key={role}>
      <input type="radio" name="computer-role" value={role} checked={picked === role} onChange={() => onPick(role)} aria-labelledby={`computer-title-${role}`} aria-describedby={`computer-role-${role}`} />
      <strong><span id={`computer-title-${role}`}>{title}</span>{current === role && <em>Current</em>}</strong>
      <span id={`computer-role-${role}`}>{text}</span>
    </label>)}
  </fieldset>;
}

function helperStatus(helper: HelperCard): { readonly tone: Tone; readonly text: string } {
  if (helper.state === 'free') return { tone: 'on', text: 'Free, ready to help' };
  if (helper.state === 'busy') return { tone: 'on', text: 'Working' };
  if (helper.state === 'resting') return { tone: 'rest', text: `Not helping now. ${helper.why}` };
  return { tone: 'off', text: helper.seenAt ? `Not connected since ${when(helper.seenAt)}` : 'Not connected' };
}

function HelperList({ computers, act, refresh, onSelect }: PartProps & Pick<PanelProps, 'onSelect'>) {
  const { busy, run } = useBusy(act);
  const remove = async (id: string) => { await run(() => api.removeFoundryHelper(id), 'Computer removed'); refresh(); };
  if (!computers.helpers.length) return <p>No helpers yet. {computers.name} does all the work itself, which is fine too.</p>;
  return <ul className="computer-list">{computers.helpers.map((helper) => {
    const { tone, text } = helperStatus(helper);
    return <li key={helper.id}>
      <strong>{helper.name}</strong>
      <Status tone={tone}>{text}{helper.ticketId !== null && <> on <button className="foundry-link" onClick={() => onSelect(helper.ticketId!)}>#{helper.ticketId}</button></>}</Status>
      <button className="btn btn-small" disabled={busy} onClick={() => void remove(helper.id)} aria-label={`Remove ${helper.name}`}>Remove</button>
    </li>;
  })}</ul>;
}

/** Everything the other computer asks for, in one place. */
function Invitation({ code, expires }: { readonly code: string; readonly expires: number }) {
  const { data: address, error } = usePolled(loadAddress, POLL_MS);
  // The panel refreshes every few seconds, so this is noticed soon after.
  if (Date.now() > expires) return <p role="status">The code ran out before it was used. Get a new one.</p>;
  return <div className="computer-invite" role="group" aria-label="Connect the other computer">
    <p>On the other computer, open <strong>Foundry → Computers</strong>, choose <strong>Helper</strong>, and enter:</p>
    <dl>
      {address && <Copyable label="Address" value={address} />}
      <Copyable label="Code" value={code} />
    </dl>
    {address === null && <p className="foundry-problem">Other computers can’t reach this one yet. Turn on Remote access under <strong>Usage &amp; schedules → Setup checks</strong>, or finish its sign-in there. The address then appears here.</p>}
    {error && address === undefined && <p className="foundry-problem">Couldn’t look up this computer’s address. {error}</p>}
    <small>The code works once, until {new Date(expires).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. Only add computers you own.</small>
  </div>;
}

function CenterOff({ board, computers, act, refresh }: PartProps) {
  const { busy, run } = useBusy(act);
  if (!board.configured) return <p>Foundry isn’t set up on {computers.name} yet. Run <code>npm run foundry -- init</code> in the Waystation folder, then follow <code>docs/foundry.md</code>.</p>;
  const ready = board.agents.some((agent) => agent.signedIn);
  const start = async () => { await run(api.startFoundry, 'Foundry is starting'); refresh(); };
  return <>
    <p>{ready ? 'Start Foundry here, then add the computers that should help.' : 'Sign in an agent first. The steps are above.'}</p>
    <div className="foundry-actions"><button className="btn btn-go" disabled={busy || board.starting || !ready} onClick={() => void start()}><Icon name="play" size={15} />{board.starting ? 'Starting…' : `Start Foundry on ${computers.name}`}</button></div>
  </>;
}

function Center(props: PartProps & Pick<PanelProps, 'onSelect'>) {
  const { computers, act } = props;
  const { busy, run } = useBusy(act);
  const [offer, setOffer] = useState<{ readonly code: string; readonly expires: number; readonly known: readonly string[] }>();
  const open = offer && computers.helpers.every((helper) => offer.known.includes(helper.id)) ? offer : undefined;
  const invite = () => void run(async () => { const { code, expires } = await api.inviteFoundryHelper(); setOffer({ code, expires, known: computers.helpers.map((helper) => helper.id) }); }, 'Code ready');
  if (!computers.running && !computers.helpers.length) return <section className="computer-pane" aria-labelledby="foundry-center">
    <h3 id="foundry-center">Make {computers.name} the center</h3>
    <CenterOff {...props} />
  </section>;
  return <section className="computer-pane" aria-labelledby="foundry-helpers">
    <div className="foundry-heading"><h3 id="foundry-helpers">Computers that help {computers.name}</h3>
      {computers.running && <button className={open ? 'btn' : 'btn btn-go'} disabled={busy} onClick={invite}>{open ? 'Get a new code' : <><Icon name="plus" size={15} />Add a computer</>}</button>}</div>
    <HelperList {...props} />
    {computers.running ? open && <Invitation code={open.code} expires={open.expires} /> : <CenterOff {...props} />}
  </section>;
}

function Join({ computers, act, refresh }: PartProps) {
  const { busy, run } = useBusy(act);
  const [url, setUrl] = useState('');
  const [code, setCode] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => api.joinFoundryCenter({ url, code }), `${computers.name} helps now`)) refresh();
  };
  return <section className="computer-pane" aria-labelledby="foundry-join">
    <h3 id="foundry-join">Connect to your center</h3>
    <p>On the center, open <strong>Foundry → Computers</strong> and choose <strong>Add a computer</strong>. It shows an address and a code.</p>
    <form className="foundry-form computer-join" onSubmit={(event) => void submit(event)} aria-label="Help another computer">
      <label>Address<input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://my-computer.example.ts.net" autoComplete="off" spellCheck={false} required /></label>
      <label>Code<input className="computer-code" value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" spellCheck={false} required /></label>
      <button className="btn btn-go" type="submit" disabled={busy || !url.trim() || !code.trim()}>{busy ? 'Connecting…' : 'Start helping'}</button>
    </form>
    <small>Only join a center you own. It decides what runs here, always inside sealed containers.</small>
  </section>;
}

function helpingStatus({ on, state }: NonNullable<Computers['helping']>): { readonly tone: Tone; readonly text: string } {
  if (!on) return { tone: 'off', text: 'Switched off.' };
  if (!state) return { tone: 'rest', text: 'Connecting…' };
  if (state.state === 'free') return { tone: 'on', text: 'Free, waiting for work.' };
  if (state.state === 'busy') return { tone: 'on', text: state.why };
  return { tone: state.state === 'offline' ? 'off' : 'rest', text: `Not helping now. ${state.why}` };
}

function Helping({ computers, act, refresh }: PartProps) {
  const { busy, run } = useBusy(act);
  const helping = computers.helping!;
  const { on, mode, url } = helping;
  const { tone, text } = helpingStatus(helping);
  const set = async (next: { readonly on: boolean; readonly mode: 'idle' | 'always' }, done: string) => { await run(() => api.setFoundryHelping(next), done); refresh(); };
  const leave = async () => { await run(api.leaveFoundryCenter, 'No longer helping'); refresh(); };
  const fixed = busy || isRemote();
  return <section className="computer-pane" aria-labelledby="foundry-helping">
    <h3 id="foundry-helping">{computers.name} helps {new URL(url).hostname}</h3>
    <p role="status"><Status tone={tone}>{text}</Status></p>
    <div className="foundry-form computer-when"><label>When to help<select value={mode} disabled={fixed} onChange={(event) => void set({ on, mode: event.target.value as typeof mode }, 'Saved')}>
      <option value="idle">When plugged in and unused for 10 minutes</option>
      <option value="always">Always, also while I work</option></select></label></div>
    {isRemote() ? <OnlyThere name={computers.name} /> : <div className="foundry-actions">
      <button className={on ? 'btn' : 'btn btn-go'} disabled={busy} onClick={() => void set({ on: !on, mode }, on ? 'Stopped. Its work goes to another computer.' : 'Helping again')}>{on ? 'Stop helping now' : 'Start helping'}</button>
      <button className="btn btn-ghost" disabled={busy} onClick={() => void leave()}>Disconnect</button>
    </div>}
    <small>Send ideas on the center, or from your phone.</small>
  </section>;
}

const OnlyThere = ({ name }: { readonly name: string }) => <p>You can only change this on {name} itself, not from another device.</p>;

/** A computer has one role at a time, so the old one ends first. Tickets never move between computers. */
function Switch({ to, board, computers, act, refresh }: PartProps & { readonly to: Role }) {
  const { busy, run } = useBusy(act);
  const { name, helping } = computers;
  const leave = async () => { await run(api.leaveFoundryCenter, 'No longer helping'); refresh(); };
  const stop = async () => { await run(api.stopFoundry, 'Foundry is stopping'); refresh(); };
  return <section className="computer-pane" aria-labelledby="foundry-switch">
    <h3 id="foundry-switch">Make {name} {to === 'center' ? 'the center' : 'a helper'}</h3>
    {to === 'center'
      ? <p>{name} helps {new URL(helping!.url).hostname} now. Disconnect first. Tickets there stay there; {name} keeps its own.</p>
      : <p>Foundry is switched on here. Stop it first. Its tickets stay here and wait, and its helpers get no more work.</p>}
    {to === 'center' && isRemote() ? <OnlyThere name={name} /> : <div className="foundry-actions">
      {to === 'center'
        ? <button className="btn" disabled={busy} onClick={() => void leave()}>Disconnect</button>
        : <button className="btn" disabled={busy || board.stopping || board.starting} onClick={() => void stop()}>{board.stopping ? 'Stopping…' : board.starting ? 'Foundry is still starting…' : `Stop Foundry on ${name}`}</button>}
    </div>}
  </section>;
}

function RolePane({ role, onSelect, ...part }: PartProps & Pick<PanelProps, 'onSelect'> & { readonly role: Role }) {
  const { computers } = part;
  if (role === 'center') return computers.helping ? <Switch to="center" {...part} /> : <Center {...part} onSelect={onSelect} />;
  if (computers.helping) return <Helping {...part} />;
  if (foundryOn(part.board, computers)) return <Switch to="helper" {...part} />;
  return isRemote() ? <section className="computer-pane"><OnlyThere name={computers.name} /></section> : <Join {...part} />;
}

/** Any computer can be the center that decides, or a helper of another one. The owner picks, on each computer. */
export function ComputersPanel({ board, act, onSelect, onClose }: PanelProps) {
  const load = useCallback(async () => (await api.foundryComputers()).computers, []);
  const { data, error, refresh } = usePolled(load, POLL_MS);
  const [picked, setPicked] = useState<Role>();
  const current = data && currentRole(board, data);
  const role = picked ?? current;
  return <section className="workspace-panel computers" aria-labelledby="foundry-computers">
    <div className="foundry-heading"><h2 id="foundry-computers">Computers</h2>{onClose && <button className="btn btn-ghost" onClick={onClose}>Close</button>}</div>
    <p>Share the work between your computers. Any of them can be the center, and the others help it.</p>
    {error && <p role="alert">Couldn’t load the computers. {error}</p>}
    {!data && !error && <p role="status">Loading computers…</p>}
    {data && <>
      <RolePicker name={data.name} current={current} picked={role} onPick={setPicked} />
      {role && <RolePane role={role} board={board} computers={data} act={act} refresh={refresh} onSelect={onSelect} />}
    </>}
  </section>;
}
