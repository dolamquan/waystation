import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { VaultRecord, VaultsView } from '../../../../shared/vaults.ts';
import type { Agent } from '../../api.ts';
import { Icon } from '../Icon.tsx';
import { Modal } from '../Modal.tsx';
import { ProjectFolderInput } from '../ProjectFolderInput.tsx';
import { VaultCard } from './VaultCard.tsx';
import type { Run } from './VaultUsers.tsx';
import { messageOf, vaultsApi } from './vaultsApi.ts';
import './vaults.css';

/** While papers are being read for the first time, their count goes up. */
const READING_POLL_MS = 2500;

type Notify = (text: string, kind?: 'ok' | 'error') => void;

function AddVault({ view, onAdded, onClose }: { readonly view: VaultsView; readonly onAdded: (vault: VaultRecord) => void; readonly onClose: () => void }) {
  const [mode, setMode] = useState<'create' | 'connect'>('create');
  const [name, setName] = useState('');
  const [parent, setParent] = useState(view.suggestedParent);
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const add = async (work: () => Promise<VaultRecord>) => {
    setIsBusy(true); setError('');
    try { onAdded(await work()); onClose(); } catch (cause) { setError(messageOf(cause)); setIsBusy(false); }
  };
  const submit = (event: FormEvent) => { event.preventDefault(); void add(() => (mode === 'create' ? vaultsApi.create(parent.trim(), name.trim()) : vaultsApi.connect(path.trim()))); };
  const isReady = mode === 'create' ? !!name.trim() && !!parent.trim() : !!path.trim();
  return <Modal title="Add a vault" onClose={onClose}><form onSubmit={submit}>
    <div className="modal-body vault-form">
      <div className="vault-sections" role="group" aria-label="How to add it"><button type="button" aria-pressed={mode === 'create'} onClick={() => setMode('create')}>New vault</button><button type="button" aria-pressed={mode === 'connect'} onClick={() => setMode('connect')}>One I already have</button></div>
      {mode === 'create' ? <>
        <label>Name<input className="text-input" data-autofocus value={name} maxLength={80} placeholder="Research" onChange={(event) => setName(event.target.value)} /></label>
        <ProjectFolderInput label="Make it in this folder" value={parent} onChange={setParent} />
      </> : <>
        {view.found.length > 0 && <div className="vault-found"><span>Found in Obsidian</span>{view.found.map((item) => <button key={item.path} type="button" disabled={isBusy} onClick={() => void add(() => vaultsApi.connect(item.path))}><strong>{item.name}</strong><small>{item.path}</small></button>)}</div>}
        <ProjectFolderInput label="Vault folder" value={path} onChange={setPath} />
      </>}
      <p className="vault-hint">Agents may search and read a vault you add. You can change that under Permissions.</p>
      {error && <p className="vault-error" role="alert">{error}</p>}
    </div>
    <footer className="modal-foot"><button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-go" disabled={isBusy || !isReady}>{mode === 'create' ? 'Create vault' : 'Connect vault'}</button></footer>
  </form></Modal>;
}

/** Every Obsidian vault Waystation knows: make, connect, fill, assign and move them. */
export function VaultManager({ agents, notify, onChanged }: { readonly agents: readonly Agent[]; readonly notify: Notify; readonly onChanged?: () => void }) {
  const [view, setView] = useState<VaultsView>();
  const [error, setError] = useState('');
  const [isAdding, setIsAdding] = useState(false);
  const [openId, setOpenId] = useState<string>();
  const refresh = useCallback(async () => {
    try { setView(await vaultsApi.view()); setError(''); } catch (cause) { setError(messageOf(cause)); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  const isReading = !!view?.vaults.some((vault) => vault.pending > 0);
  useEffect(() => {
    if (!isReading) return undefined;
    const timer = setInterval(() => void refresh(), READING_POLL_MS);
    return () => clearInterval(timer);
  }, [isReading, refresh]);
  const changed = useCallback(() => { void refresh(); onChanged?.(); }, [refresh, onChanged]);
  const run: Run = useCallback(async (work, done) => {
    try { await work(); if (done) notify(done); return true; } catch (cause) { notify(messageOf(cause), 'error'); return false; } finally { changed(); }
  }, [notify, changed]);

  return <section className="vaults" aria-label="Obsidian vaults">
    <header><div><h2>Obsidian vaults</h2><p>Keep notes and papers in ordinary folders that Obsidian, Waystation and your agents all read. Obsidian does not have to be running.</p></div>
      <button className="btn btn-go" disabled={!view} onClick={() => setIsAdding(true)}><Icon name="plus" size={15} />Add a vault</button></header>
    {error && <p className="vault-error" role="alert">{error} <button className="btn btn-small" onClick={() => void refresh()}>Try again</button></p>}
    {!view && !error && <p role="status">Loading vaults…</p>}
    {view?.vaults.length === 0 && <div className="vault-empty"><p>No vault yet. Start a new one, or connect one you already use in Obsidian.</p></div>}
    <ul className="vault-list">{view?.vaults.map((vault) => <VaultCard key={vault.id} vault={vault} view={view} agents={agents} isOpen={openId === vault.id} onToggle={() => setOpenId(openId === vault.id ? undefined : vault.id)} run={run} notify={notify} onChanged={changed} />)}</ul>
    {isAdding && view && <AddVault view={view} onClose={() => setIsAdding(false)} onAdded={(vault) => { notify(`${vault.name} is ready`); setOpenId(vault.id); changed(); }} />}
  </section>;
}
