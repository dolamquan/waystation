import { useCallback, useState, type FormEvent } from 'react';
import { api } from '../api.ts';
import { FormButtons, useBusy, type Act, type FormProps } from './FoundryControls.tsx';
import { usePolled } from './usePolled.ts';

/** Quick enough to notice when you come back from GitHub. */
const POLL_MS = 5_000;

function LocalRepo({ act, onClose }: FormProps) {
  const { busy, run } = useBusy(act);
  const [path, setPath] = useState('');
  const [base, setBase] = useState('main');
  const [setup, setSetup] = useState('');
  const [check, setCheck] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => api.addFoundryRepo({ path, base, setup, check }), 'Repo added')) onClose();
  };
  return <form className="foundry-form" onSubmit={(event) => void submit(event)} aria-label="Add a repo on this machine">
    <label>Folder of the git repo<input value={path} onChange={(event) => setPath(event.target.value)} placeholder="C:\\code\\my-project" required autoFocus />
      <small>Your files are never touched. Finished work arrives as branches named foundry/ticket-1, foundry/ticket-2 and so on. Agents only see what is committed.</small></label>
    <label>Main branch<input value={base} onChange={(event) => setBase(event.target.value)} required /></label>
    <label>Install command (optional)<input value={setup} onChange={(event) => setSetup(event.target.value)} placeholder="npm ci" /></label>
    <label>Check command<input value={check} onChange={(event) => setCheck(event.target.value)} placeholder="npm test" />
      <small>It runs on Linux without internet. Leave it empty if the repo has a .foundry.yml.</small></label>
    <FormButtons label="Add repo" disabled={busy} onClose={onClose} />
  </form>;
}

function ExistingApp({ act, onDone }: { readonly act: Act; readonly onDone: () => void }) {
  const { busy, run } = useBusy(act);
  const [appId, setAppId] = useState('');
  const [key, setKey] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => api.connectFoundryGitHub({ appId, key }), 'GitHub connected')) { setKey(''); onDone(); }
  };
  return <details>
    <summary>I already have a GitHub App, or Waystation runs on another machine</summary>
    <form className="foundry-form" onSubmit={(event) => void submit(event)} aria-label="Use an existing GitHub App">
      <label>App ID<input value={appId} onChange={(event) => setAppId(event.target.value)} inputMode="numeric" autoComplete="off" required /></label>
      <label>Private key<textarea value={key} onChange={(event) => setKey(event.target.value)} rows={4} autoComplete="off" spellCheck={false} required />
        <small>The whole .pem file. On GitHub, open the App’s settings and choose Generate a private key. It is saved only on the machine Foundry runs on.</small></label>
      <div className="foundry-actions"><button className="btn" type="submit" disabled={busy || !appId.trim() || !key.trim()}>Connect</button></div>
    </form>
  </details>;
}

function ConnectGitHub({ act, onDone, onClose }: FormProps & { readonly onDone: () => void }) {
  const { busy, run } = useBusy(act);
  const [url, setUrl] = useState('');
  const create = () => void run(async () => setUrl((await api.setUpFoundryGitHub()).url), 'Ready. Continue on GitHub.');
  return <div className="foundry-form">
    <p>Foundry needs its own GitHub App, so it can only reach the repos you choose. You do this once:</p>
    <ol className="foundry-steps">
      <li>Press the button, then <strong>Create GitHub App</strong> on GitHub. The settings are filled in for you.</li>
      <li>Choose <strong>Only select repositories</strong>, pick your repos and install it.</li>
      <li>Come back here and choose a repo from the list.</li>
    </ol>
    <div className="foundry-actions">
      {url ? <a className="btn btn-go" href={url} target="_blank" rel="noopener noreferrer">Continue on GitHub</a>
        : <button className="btn btn-go" type="button" disabled={busy} onClick={create}>Create the GitHub App</button>}
      {url && <button className="btn" type="button" disabled={busy} onClick={create}>Get a new link</button>}
      <button className="btn btn-ghost" type="button" onClick={onClose}>Cancel</button>
    </div>
    {url && <small>This link works once, for 30 minutes, and only in a browser on this machine.</small>}
    <ExistingApp act={act} onDone={onDone} />
  </div>;
}

function GitHubRepo({ act, onClose }: FormProps) {
  const { busy, run } = useBusy(act);
  const load = useCallback(async () => (await api.foundryGitHub()).github, []);
  const { data, error, refresh } = usePolled(load, POLL_MS);
  const [name, setName] = useState('');
  const [setup, setSetup] = useState('');
  const [check, setCheck] = useState('');
  if (!data) return error ? <p role="alert">Couldn’t load your GitHub repos. {error}</p> : <p role="status">Looking at GitHub…</p>;
  if (!data.connected) return <ConnectGitHub act={act} onDone={refresh} onClose={onClose} />;
  const free = data.repos.filter((repo) => !repo.added);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run(() => api.addFoundryGitHubRepo({ name, setup, check }), 'Repo added')) onClose();
  };
  return <form className="foundry-form" onSubmit={(event) => void submit(event)} aria-label="Add a repo on GitHub">
    {data.problem && <p className="foundry-problem" role="status">{data.problem}</p>}
    <label>Repo<select value={name} onChange={(event) => setName(event.target.value)} required>
      <option value="">{free.length ? 'Choose a repo' : 'No repos to add yet'}</option>
      {free.map((repo) => <option key={repo.name} value={repo.name}>{repo.name}{repo.private ? '' : ' (public)'}</option>)}</select>
      <small>Only repos you gave the GitHub App. {data.installUrl && <a href={data.installUrl} target="_blank" rel="noopener noreferrer">Pick repos on GitHub</a>}</small></label>
    <label>Install command (optional)<input value={setup} onChange={(event) => setSetup(event.target.value)} placeholder="npm ci" /></label>
    <label>Check command<input value={check} onChange={(event) => setCheck(event.target.value)} placeholder="npm test" />
      <small>It runs on Linux without internet. Leave it empty if the repo has a .foundry.yml.</small></label>
    <FormButtons label="Add repo" disabled={busy || !name} onClose={onClose} />
  </form>;
}

const PLACES = [['github', 'On GitHub'], ['local', 'On this machine']] as const;

export function AddRepo({ act, onClose }: FormProps) {
  const [place, setPlace] = useState<(typeof PLACES)[number][0]>('github');
  return <section className="workspace-panel" aria-label="Add repo">
    <div className="foundry-actions" role="group" aria-label="Where the repo is">{PLACES.map(([key, label]) => <button key={key} type="button" className="btn" aria-pressed={place === key} onClick={() => setPlace(key)}>{label}</button>)}</div>
    <p className="foundry-hint foundry-place">{place === 'github' ? 'Finished work arrives as pull requests, and your other machines can reach it.' : 'Finished work arrives as branches in a folder on this machine. Nothing goes online.'}</p>
    {place === 'github' ? <GitHubRepo act={act} onClose={onClose} /> : <LocalRepo act={act} onClose={onClose} />}
  </section>;
}
