import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { PassageHit, VaultFile, VaultStatus } from '../../../../shared/vaults.ts';
import { readBase64 } from '../../readBase64.ts';
import { Icon } from '../Icon.tsx';
import { Modal } from '../Modal.tsx';
import { VaultPreview } from './VaultPreview.tsx';
import { messageOf, vaultsApi } from './vaultsApi.ts';

const MAX_FILE_BYTES = 40 * 1024 * 1024;
const MAX_SHOWN = 200;
const SEARCH_DELAY_MS = 200;
const folderOf = (path: string): string => path.split('/').slice(0, -1).join('/');

type Notify = (text: string, kind?: 'ok' | 'error') => void;

function MoveFile({ file, vault, vaults, folders, onDone, onClose }: {
  readonly file: VaultFile; readonly vault: VaultStatus; readonly vaults: readonly VaultStatus[]; readonly folders: readonly string[];
  readonly onDone: (message: string) => void; readonly onClose: () => void;
}) {
  const [target, setTarget] = useState(vault.id);
  const [folder, setFolder] = useState(folderOf(file.path));
  const [error, setError] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    try {
      const moved = await vaultsApi.moveFile(vault.id, file.path, target, folder.trim());
      onDone(`Moved to ${vaults.find((item) => item.id === moved.vaultId)?.name ?? 'the vault'}: ${moved.path}`);
    } catch (cause) { setError(messageOf(cause)); }
  };
  return <Modal title={`Move "${file.title}"`} onClose={onClose}>
    <form onSubmit={(event) => void submit(event)}>
      <div className="modal-body vault-form">
        <label>Vault<select className="text-input" value={target} onChange={(event) => setTarget(event.target.value)}>{vaults.filter((item) => !item.missing).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label>Folder<input className="text-input" list="vault-folders" value={folder} placeholder="Top of the vault" onChange={(event) => setFolder(event.target.value)} /></label>
        <datalist id="vault-folders">{target === vault.id && folders.map((item) => <option key={item} value={item} />)}</datalist>
        <p className="vault-hint">A folder that does not exist yet is made. Links to this file by its name keep working inside the same vault.</p>
        {error && <p className="vault-error" role="alert">{error}</p>}
      </div>
      <footer className="modal-foot"><button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-go">Move</button></footer>
    </form>
  </Modal>;
}

/** What is in a vault: search it, add notes and papers, move them. */
export function VaultFiles({ vault, vaults, notify, onChanged }: { readonly vault: VaultStatus; readonly vaults: readonly VaultStatus[]; readonly notify: Notify; readonly onChanged: () => void }) {
  const [files, setFiles] = useState<readonly VaultFile[]>();
  const [hits, setHits] = useState<readonly PassageHit[]>();
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [isAdding, setIsAdding] = useState(false);
  const [moving, setMoving] = useState<VaultFile>();
  const [preview, setPreview] = useState<{ readonly file: string; readonly page?: number }>();
  const input = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try { setFiles(await vaultsApi.files(vault.id)); setError(''); } catch (cause) { setError(messageOf(cause)); }
  }, [vault.id]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const typed = query.trim();
    if (!typed) { setHits(undefined); return undefined; }
    let active = true;
    const timer = setTimeout(() => {
      vaultsApi.search(vault.id, typed).then((found) => { if (active) { setHits(found); setError(''); } }, (cause: unknown) => { if (active) setError(messageOf(cause)); });
    }, SEARCH_DELAY_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [query, vault.id]);
  const folders = useMemo(() => [...new Set((files ?? []).map((file) => folderOf(file.path)).filter(Boolean))].sort(), [files]);

  const add = async (chosen: readonly File[]) => {
    if (!chosen.length) return;
    setIsAdding(true); setError('');
    const failed: string[] = [];
    for (const file of chosen) {
      try {
        if (file.size > MAX_FILE_BYTES) throw new Error('it is larger than 40 MB.');
        await vaultsApi.addFile(vault.id, { name: file.name, data: await readBase64(file) });
      } catch (cause) { failed.push(`${file.name}: ${messageOf(cause)}`); }
    }
    setIsAdding(false);
    const added = chosen.length - failed.length;
    if (added) notify(`Added ${added} ${added === 1 ? 'file' : 'files'} to ${vault.name}`);
    await refresh(); onChanged();
    if (failed.length) setError(`Not added. ${failed.join(' ')}`);
  };

  return <div className="vault-files" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); void add([...event.dataTransfer.files]); }}>
    <div className="vault-files-tools">
      <div className="vault-search"><Icon name="search" size={14} /><input type="search" className="text-input" value={query} onChange={(event) => setQuery(event.target.value)} aria-label={`Search ${vault.name}`} placeholder="Search inside notes and papers" /></div>
      <button className="btn" disabled={isAdding} onClick={() => input.current?.click()}><Icon name="upload" size={14} />{isAdding ? 'Adding…' : 'Add files'}</button>
      <input ref={input} type="file" hidden multiple accept=".pdf,.md,.txt" onChange={(event) => { void add([...event.target.files ?? []]); event.target.value = ''; }} />
    </div>
    {error && <p className="vault-error" role="alert">{error}</p>}
    {hits ? <ul className="vault-hits" aria-label="Search results">
      {hits.length === 0 && <li className="vault-hint">Nothing matched.</li>}
      {hits.map((hit, index) => <li key={`${hit.path}-${index}`}><button onClick={() => setPreview({ file: hit.path, page: hit.page })}><strong>{hit.title}{hit.page ? ` · p.${hit.page}` : hit.heading ? ` · ${hit.heading}` : ''}</strong><span>{hit.text}</span></button></li>)}
    </ul> : <ul className="vault-file-list" aria-label="Files">
      {files?.length === 0 && <li className="vault-hint">Empty so far. Drop PDFs, Markdown or text files here.</li>}
      {files?.slice(0, MAX_SHOWN).map((file) => <li key={file.path}>
        <button className="vault-file" onClick={() => setPreview({ file: file.path })}><Icon name={file.kind === 'pdf' ? 'book' : 'file'} size={14} /><strong>{file.title}</strong><span>{folderOf(file.path)}</span></button>
        <button className="btn btn-small" aria-label={`Move ${file.title}`} onClick={() => setMoving(file)}>Move</button>
      </li>)}
      {files && files.length > MAX_SHOWN && <li className="vault-hint">Showing {MAX_SHOWN} of {files.length}. Search to find the rest.</li>}
    </ul>}
    {moving && <MoveFile file={moving} vault={vault} vaults={vaults} folders={folders} onClose={() => setMoving(undefined)} onDone={(message) => { setMoving(undefined); notify(message); void refresh(); onChanged(); }} />}
    {preview && <VaultPreview vaultId={vault.id} file={preview.file} page={preview.page} notify={notify} onClose={() => setPreview(undefined)} />}
  </div>;
}
