import { useCallback, useState, type FormEvent } from 'react';
import { api, type Computers, type HelperCard } from '../api.ts';
import { useBusy, type Act } from './FoundryControls.tsx';
import { when } from './foundryText.ts';
import { usePolled } from './usePolled.ts';

const POLL_MS = 5_000;
const CODE_LIFE_MS = 10 * 60_000;

interface PanelProps { readonly act: Act; readonly onSelect: (id: number) => void; readonly onClose: () => void }
interface PartProps { readonly computers: Computers; readonly act: Act; readonly refresh: () => void }

const helperText = (helper: HelperCard): string => {
  if (helper.state === 'free') return 'Free, ready to help';
  if (helper.state === 'resting') return `Not helping now. ${helper.why}`;
  if (helper.state === 'offline') return helper.seenAt ? `Not connected since ${when(helper.seenAt)}` : 'Not connected';
  return 'Working';
};

function Helpers({ computers, act, refresh, onSelect }: PartProps & Pick<PanelProps, 'onSelect'>) {
  const { busy, run } = useBusy(act);
  const [code, setCode] = useState('');
  const [invitedAt, setInvitedAt] = useState(0);
  const added = computers.helpers.some((helper) => helper.addedAt >= invitedAt);
  const invite = () => void run(async () => { const offer = await api.inviteFoundryHelper(); setInvitedAt(offer.expires - CODE_LIFE_MS); setCode(offer.code); }, 'Code ready');
  const remove = async (id: string) => { await run(() => api.removeFoundryHelper(id), 'Computer removed'); refresh(); };
  return <section aria-labelledby="foundry-helpers">
    <h3 id="foundry-helpers">Computers that help {computers.name}</h3>
    {computers.helpers.length ? <ul className="foundry-lessons">{computers.helpers.map((helper) => <li key={helper.id}>
      <span>{helper.name}</span>
      <small>{helperText(helper)}{helper.ticketId !== null && <> on <button className="foundry-link" onClick={() => onSelect(helper.ticketId!)}>#{helper.ticketId}</button></>}</small>
      <button className="btn" disabled={busy} onClick={() => void remove(helper.id)} aria-label={`Remove ${helper.name}`}>Remove</button>
    </li>)}</ul> : <p>None yet. {computers.name} does all the work.</p>}
    {code && !added && <div className="foundry-callout">
      <p>On the other computer, open Waystation’s own Foundry tab, choose <strong>Computers</strong>, and enter this code with the <code>https://</code> address you use to reach {computers.name}. It works once, for 10 minutes.</p>
      <pre>{code}</pre>
    </div>}
    <div className="foundry-actions"><button className="btn" disabled={busy || !computers.running} onClick={invite}>{code && !added ? 'Get a new code' : 'Add a computer'}</button></div>
    {!computers.running && <small>Start Foundry first. The other computer connects to it.</small>}
  </section>;
}

function Join({ computers, act, refresh }: PartProps) {
  const { busy, run } = useBusy(act);
  const [url, setUrl] = useState('');
  const [code, setCode] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => api.joinFoundryCenter({ url, code }), `${computers.name} helps now`)) { setCode(''); refresh(); }
  };
  return <details>
    <summary>Let {computers.name} help another computer instead</summary>
    <form className="foundry-form" onSubmit={(event) => void submit(event)} aria-label="Help another computer">
      <label>Address of the center<input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://waystation-spare.tail1234.ts.net" autoComplete="off" required /></label>
      <label>Code<input value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" spellCheck={false} required />
        <small>On the center: Foundry, Computers, Add a computer. Only join a center you own: it decides what runs here, inside sealed containers.</small></label>
      <div className="foundry-actions"><button className="btn btn-go" type="submit" disabled={busy || !url.trim() || !code.trim()}>Start helping</button></div>
    </form>
  </details>;
}

function Helping({ computers, act, refresh }: PartProps) {
  const { busy, run } = useBusy(act);
  const helping = computers.helping!;
  const { on, mode, state, url } = helping;
  const set = async (next: { readonly on: boolean; readonly mode: 'idle' | 'always' }, done: string) => { await run(() => api.setFoundryHelping(next), done); refresh(); };
  const leave = async () => { await run(api.leaveFoundryCenter, 'No longer helping'); refresh(); };
  const now = !on ? 'Switched off.' : !state ? 'Connecting…' : state.state === 'free' ? 'Free, waiting for work.' : state.state === 'busy' ? state.why : `Not helping now. ${state.why}`;
  return <section aria-labelledby="foundry-helping">
    <h3 id="foundry-helping">{computers.name} helps another computer</h3>
    <p role="status">{now}</p>
    <p><small>Center: {url}. Send ideas there, or from your phone.</small></p>
    <div className="foundry-form"><label>When<select value={mode} disabled={busy} onChange={(event) => void set({ on, mode: event.target.value as typeof mode }, 'Saved')}>
      <option value="idle">When plugged in and unused for 10 minutes</option>
      <option value="always">Always, also while I work</option></select></label></div>
    <div className="foundry-actions">
      <button className="btn" disabled={busy} onClick={() => void set({ on: !on, mode }, on ? 'Stopped. Its work goes to another computer.' : 'Helping again')}>{on ? 'Stop helping now' : 'Start helping'}</button>
      <button className="btn" disabled={busy} onClick={() => void leave()}>Disconnect</button>
    </div>
  </section>;
}

/** Which computers share the work: one center that decides, and others that help it. */
export function ComputersPanel({ act, onSelect, onClose }: PanelProps) {
  const load = useCallback(async () => (await api.foundryComputers()).computers, []);
  const { data, error, refresh } = usePolled(load, POLL_MS);
  return <section className="workspace-panel" aria-labelledby="foundry-computers">
    <h2 id="foundry-computers">Computers</h2>
    <p>One computer is the center: it keeps the tickets and logins. Others can do some of its work while nobody uses them.</p>
    {error && <p role="alert">Couldn’t load the computers. {error}</p>}
    {data && (data.helping ? <Helping computers={data} act={act} refresh={refresh} /> : <>
      <Helpers computers={data} act={act} refresh={refresh} onSelect={onSelect} />
      {!data.running && <Join computers={data} act={act} refresh={refresh} />}
    </>)}
    <div className="foundry-actions"><button className="btn btn-ghost" onClick={onClose}>Close</button></div>
  </section>;
}
