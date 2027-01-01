import { useState, type FormEvent } from 'react';
import type { VaultStatus, VaultsView } from '../../../../shared/vaults.ts';
import type { Agent } from '../../api.ts';
import { EditableName } from '../consoles/EditableName.tsx';
import { Icon } from '../Icon.tsx';
import { Confirm, Modal } from '../Modal.tsx';
import { ProjectFolderInput } from '../ProjectFolderInput.tsx';
import { VaultFiles } from './VaultFiles.tsx';
import { VaultUsers, type Run } from './VaultUsers.tsx';
import { openedMessage, vaultsApi } from './vaultsApi.ts';

type Section = 'files' | 'users' | 'settings';
const SECTIONS: readonly { readonly id: Section; readonly label: string }[] = [{ id: 'files', label: 'Files' }, { id: 'users', label: 'Used by' }, { id: 'settings', label: 'Permissions' }];
const count = (value: number, one: string, many: string): string => `${value} ${value === 1 ? one : many}`;

type Props = {
  readonly vault: VaultStatus;
  readonly view: VaultsView;
  readonly agents: readonly Agent[];
  readonly isOpen: boolean;
  readonly onToggle: () => void;
  readonly run: Run;
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
  readonly onChanged: () => void;
};

function Permissions({ vault, run }: { readonly vault: VaultStatus; readonly run: Run }) {
  const [folder, setFolder] = useState(vault.writeFolder);
  return <div className="vault-form">
    <label className="vault-check"><input type="checkbox" checked={vault.agentRead} onChange={(event) => void run(() => vaultsApi.update(vault.id, { agentRead: event.target.checked }))} />Agents may search and read this vault</label>
    <label className="vault-check"><input type="checkbox" checked={vault.agentWrite} onChange={(event) => void run(() => vaultsApi.update(vault.id, { agentWrite: event.target.checked }))} />Agents may add notes in one folder</label>
    {vault.agentWrite && <form className="vault-give" onSubmit={(event) => { event.preventDefault(); void run(() => vaultsApi.update(vault.id, { writeFolder: folder }), 'Folder saved'); }}>
      <input className="text-input" aria-label="Folder agents may write in" value={folder} onChange={(event) => setFolder(event.target.value)} />
      <button className="btn" disabled={!folder.trim() || folder === vault.writeFolder}>Save folder</button></form>}
    <p className="vault-hint">Agents never change or delete a note that is already there, except a research agent in its own project's notes folder.</p>
    {!vault.isDefault && <div><button className="btn" onClick={() => void run(() => vaultsApi.update(vault.id, { isDefault: true }), `${vault.name} is now the default vault`)}>Make this the default vault</button></div>}
  </div>;
}

function FolderDialog({ title, hint, label, start, action, onSubmit, onClose }: {
  readonly title: string; readonly hint: string; readonly label: string; readonly start: string; readonly action: string;
  readonly onSubmit: (path: string) => Promise<boolean>; readonly onClose: () => void;
}) {
  const [path, setPath] = useState(start);
  const [isBusy, setIsBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setIsBusy(true);
    if (await onSubmit(path.trim())) onClose(); else setIsBusy(false);
  };
  return <Modal title={title} onClose={onClose}><form onSubmit={(event) => void submit(event)}>
    <div className="modal-body vault-form"><p className="vault-hint">{hint}</p><ProjectFolderInput label={label} value={path} onChange={setPath} /></div>
    <footer className="modal-foot"><button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-go" disabled={isBusy || !path.trim()}>{isBusy ? 'Working…' : action}</button></footer>
  </form></Modal>;
}

/** One vault: a line in the list that opens to its files, users and permissions. */
export function VaultCard({ vault, view, agents, isOpen, onToggle, run, notify, onChanged }: Props) {
  const [section, setSection] = useState<Section>('files');
  const [dialog, setDialog] = useState<'move' | 'locate' | 'remove'>();
  const open = () => run(async () => { const message = openedMessage((await vaultsApi.open(vault.id)).added, vault.path); if (message) notify(message); });
  const move = (parent: string) => run(async () => {
    const { record, isKnownToObsidian, leftover } = await vaultsApi.move(vault.id, parent);
    notify(isKnownToObsidian ? `${vault.name} is now at ${record.path}` : `${vault.name} is now at ${record.path}. In Obsidian, use "Open folder as vault" once to find it there.`);
    if (leftover) notify(`Everything was copied, but some of the old folder could not be removed because a program is using it: ${leftover}`, 'error');
  });
  const contents = [count(vault.notes, 'note', 'notes'), count(vault.papers, 'paper', 'papers'), ...(vault.pending ? [`reading ${vault.pending} more`] : [])].join(' · ');
  return <li className="vault-card" data-open={isOpen || undefined}>
    <header>
      <button className="icon-btn vault-toggle" aria-expanded={isOpen} aria-label={`${isOpen ? 'Close' : 'Open'} ${vault.name}`} disabled={vault.missing} onClick={onToggle}><Icon name={isOpen ? 'chevronDown' : 'chevronRight'} size={15} /></button>
      <div className="vault-title">
        <div><EditableName value={vault.name} label="vault" className="vault-name" onRename={async (name) => { await run(() => vaultsApi.update(vault.id, { name })); }} />{vault.isDefault && <span className="vault-badge">Default</span>}</div>
        <small title={vault.path}>{vault.missing ? `Not found at ${vault.path}` : `${contents} · ${vault.path}`}</small>
      </div>
      <div className="vault-actions">
        {vault.missing ? <button className="btn btn-go" onClick={() => setDialog('locate')}>Show where it is</button> : <>
          <button className="btn btn-small" onClick={() => void open()}>Open in Obsidian</button>
          <button className="btn btn-small" onClick={() => setDialog('move')}>Move</button></>}
        <button className="btn btn-small" onClick={() => setDialog('remove')}>Disconnect</button>
      </div>
    </header>
    {isOpen && !vault.missing && <div className="vault-body">
      <div className="vault-sections" role="group" aria-label={`Parts of ${vault.name}`}>{SECTIONS.map((item) => <button key={item.id} aria-pressed={section === item.id} onClick={() => setSection(item.id)}>{item.label}</button>)}</div>
      {section === 'files' && <VaultFiles vault={vault} vaults={view.vaults} notify={notify} onChanged={onChanged} />}
      {section === 'users' && <VaultUsers vault={vault} assignments={view.assignments} agents={agents} run={run} />}
      {section === 'settings' && <Permissions key={vault.writeFolder} vault={vault} run={run} />}
    </div>}
    {dialog === 'move' && <FolderDialog title={`Move ${vault.name}`} label="New parent folder" action="Move vault" start=""
      hint="The whole vault folder moves into the folder you choose. Agents, projects and permissions follow it. Close Obsidian first if this vault is open there." onSubmit={move} onClose={() => setDialog(undefined)} />}
    {dialog === 'locate' && <FolderDialog title={`Where is ${vault.name}?`} label="Vault folder" action="Use this folder" start={vault.path}
      hint="The folder was moved or renamed outside Waystation. Choose where it is now." onSubmit={(path) => run(() => vaultsApi.locate(vault.id, path), `Found ${vault.name}`)} onClose={() => setDialog(undefined)} />}
    {dialog === 'remove' && <Confirm title={`Disconnect ${vault.name}?`} body="Waystation forgets this vault and agents can no longer read it. The folder and everything in it stay where they are." confirmLabel="Disconnect"
      onConfirm={() => void run(() => vaultsApi.remove(vault.id), `${vault.name} is disconnected. Its files were not touched.`)} onClose={() => setDialog(undefined)} />}
  </li>;
}
