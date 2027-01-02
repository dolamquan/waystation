import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { GoogleDocResult, GoogleState, ResearchSource } from '../../../../shared/research.ts';
import { messageOf, researchApi, type NewSourceInput } from './researchApi.ts';

const POLL_MS = 2500;
const SEARCH_DELAY_MS = 350;

type Props = {
  readonly sources: readonly ResearchSource[];
  readonly busy?: string;
  readonly onAdd: (input: NewSourceInput, key: string) => void;
};

/** Signs in with the operator's own Google client: Waystation has no account at Google of its own. */
function GoogleConnect({ redirectUri, onRefresh }: { readonly redirectUri: string; readonly onRefresh: () => void }) {
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [signIn, setSignIn] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (!signIn) return undefined;
    const timer = setInterval(onRefresh, POLL_MS);
    return () => clearInterval(timer);
  }, [signIn, onRefresh]);
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setError('');
    try { setSignIn((await researchApi.googleConnect(clientId.trim(), clientSecret.trim())).authorizationUrl); setClientSecret(''); }
    catch (cause) { setError(messageOf(cause)); }
  };
  if (signIn) {
    return <div className="research-google"><p>Sign in with Google in a new tab, then come back here. The link works for ten minutes.</p>
      <div><a className="btn btn-go" href={signIn} target="_blank" rel="noopener noreferrer">Continue to Google</a> <button type="button" className="btn" onClick={() => setSignIn('')}>Back</button></div></div>;
  }
  return <form className="research-google" onSubmit={(event) => void submit(event)}>
    <p>A document shared with "Anyone with the link" needs no sign-in: paste its link above. To use private documents, edit documents from the chat and save notes as Google Docs, connect your account once.</p>
    <details><summary>How to get a client ID and secret (about 5 minutes)</summary><ol>
      <li>In the <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener noreferrer">Google Cloud console</a>, create a project. Turn on the <a href="https://console.cloud.google.com/apis/library/drive.googleapis.com" target="_blank" rel="noopener noreferrer">Google Drive API</a> and the <a href="https://console.cloud.google.com/apis/library/docs.googleapis.com" target="_blank" rel="noopener noreferrer">Google Docs API</a>.</li>
      <li>Set up the <a href="https://console.cloud.google.com/auth/overview" target="_blank" rel="noopener noreferrer">consent screen</a> as External, and add your own address as a test user.</li>
      <li>Under Clients, create an OAuth client of the type "Desktop app". Copy its ID and secret here.</li>
      <li>If you choose "Web application" instead, register this redirect address: <code>{redirectUri}</code></li>
    </ol><p>While Google lists your app as "Testing", it ends the sign-in after 7 days, and you connect again.</p></details>
    <label>Client ID<input className="text-input" value={clientId} onChange={(event) => setClientId(event.target.value)} autoComplete="off" spellCheck={false} required /></label>
    <label>Client secret<input className="text-input" type="password" value={clientSecret} onChange={(event) => setClientSecret(event.target.value)} autoComplete="off" required /></label>
    <p className="research-hint">Google will ask you to allow reading your Drive files, creating new ones, and editing your Google Docs. The research agent can read a document once you add it. It can only suggest changes: nothing is written until you click Apply.</p>
    {error && <p className="research-error" role="alert">{error}</p>}
    <button className="btn btn-go" disabled={!clientId.trim() || !clientSecret.trim()}>Prepare sign-in</button>
  </form>;
}

/** The operator's Google Docs, each one click away from being a source. */
export function GoogleSource({ sources, busy, onAdd }: Props) {
  const [state, setState] = useState<GoogleState>();
  const [docs, setDocs] = useState<readonly GoogleDocResult[]>();
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const refresh = useCallback(() => { researchApi.google().then(setState, (cause: unknown) => setError(messageOf(cause))); }, []);
  useEffect(refresh, [refresh]);
  const accountId = state?.account?.id;
  useEffect(() => {
    if (!accountId) return undefined;
    let active = true;
    const timer = setTimeout(() => {
      researchApi.googleSearch(query).then((found) => { if (active) { setDocs(found); setError(''); } }, (cause: unknown) => { if (active) setError(messageOf(cause)); });
    }, query ? SEARCH_DELAY_MS : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [accountId, query]);
  const disconnect = () => { researchApi.googleDisconnect().then(() => { setDocs(undefined); setError(''); refresh(); }, (cause: unknown) => setError(messageOf(cause))); };

  if (!state) return error ? <p className="research-error" role="alert">{error}</p> : <p role="status">Checking the Google sign-in…</p>;
  if (!state.account) return <GoogleConnect redirectUri={state.redirectUri} onRefresh={refresh} />;
  return <div className="research-add-vault">
    <div className="research-add-search">
      <input className="text-input" value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search Google Docs" placeholder="Search your Google Docs" />
      <button type="button" className="btn btn-small" onClick={disconnect}>Disconnect</button>
    </div>
    {!state.canEdit && <p className="research-hint">This sign-in cannot edit documents from the chat. Disconnect and connect again to allow it.</p>}
    {error && <p className="research-error" role="alert">{error} If the sign-in is old, disconnect and connect again.</p>}
    {!docs && !error && <p role="status">Reading your documents…</p>}
    <ul className="research-papers" aria-label="Google Docs">
      {docs?.length === 0 && <li>No document matches.</li>}
      {docs?.map((doc) => {
        const isAdded = sources.some((source) => source.url === doc.url);
        return <li key={doc.url}><div><strong>{doc.title}</strong>{doc.modifiedAt > 0 && <small>Changed {new Date(doc.modifiedAt).toLocaleDateString()}</small>}</div>
          <button type="button" className="btn btn-small" disabled={isAdded || !!busy} onClick={() => onAdd({ url: doc.url }, doc.url)}>{isAdded ? 'Added' : busy === doc.url ? 'Adding…' : 'Add'}</button></li>;
      })}
    </ul>
  </div>;
}
