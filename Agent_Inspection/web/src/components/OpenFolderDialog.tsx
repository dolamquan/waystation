import { useState } from 'react';
import { openProjectFolder, type ProjectFolder } from '../projectFolders.ts';
import { Modal } from './Modal.tsx';
import { ProjectFolderInput } from './ProjectFolderInput.tsx';

export type OpenFolderMode = 'existing' | 'new';

interface OpenFolderDialogProps {
  readonly initialMode?: OpenFolderMode;
  /** Prefills the folder (or, for a new folder, its parent). */
  readonly defaultPath?: string;
  readonly onClose: () => void;
  readonly onOpened: (folder: ProjectFolder) => void;
  readonly notify?: (text: string, kind?: 'ok' | 'error') => void;
}

/** Opens a folder as a workspace, or makes a new empty one, so agents can be launched there straight away. */
export function OpenFolderDialog({ initialMode = 'existing', defaultPath = '', onClose, onOpened, notify }: OpenFolderDialogProps) {
  const [mode, setMode] = useState<OpenFolderMode>(initialMode);
  const [path, setPath] = useState(defaultPath);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const folder = await openProjectFolder(mode === 'new' ? { parent: path.trim(), name: name.trim() } : { path: path.trim() });
      notify?.(folder.created ? `Created and opened ${folder.path}` : `Opened ${folder.path}`);
      onOpened(folder);
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal title={mode === 'new' ? 'Create a new project folder' : 'Open a project folder'} onClose={onClose}>
      <form className="form" onSubmit={(event) => void submit(event)}>
        <div className="segmented" role="radiogroup" aria-label="Folder">
          <button type="button" role="radio" aria-checked={mode === 'existing'} className={mode === 'existing' ? 'seg-on' : ''} onClick={() => setMode('existing')}>Open existing folder</button>
          <button type="button" role="radio" aria-checked={mode === 'new'} className={mode === 'new' ? 'seg-on' : ''} onClick={() => setMode('new')}>Create new folder</button>
        </div>
        <ProjectFolderInput value={path} onChange={setPath} label={mode === 'new' ? 'Create it inside (absolute path)' : 'Project folder (absolute path)'} />
        {mode === 'new' && (
          <label>New folder name
            <input className="text-input" value={name} onChange={(event) => setName(event.target.value)} maxLength={120} required placeholder="e.g. my-new-app" />
          </label>
        )}
        <p className="muted">The folder gets its own workspace tab. Launch agents or teams there without opening another editor.</p>
        {error && <p className="error-text" role="alert">{error}</p>}
        <footer className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-go" disabled={busy || !path.trim() || (mode === 'new' && !name.trim())}>
            {busy ? 'Opening…' : mode === 'new' ? 'Create and open' : 'Open folder'}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

/** The folder a new project most likely belongs next to: the parent of the current workspace. */
export function parentFolder(path: string | undefined): string {
  const parts = path?.split('/') ?? [];
  if (parts.length < 2) return '';
  const parent = parts.slice(0, -1).join('\\');
  return /^[a-z]:$/i.test(parent) ? `${parent}\\` : parent;
}
