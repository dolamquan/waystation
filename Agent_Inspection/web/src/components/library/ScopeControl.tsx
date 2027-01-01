import { useCallback, useEffect, useState } from 'react';
import { scopesApi, type LibraryScope, type LibraryScopesView, type ScopedKind } from '../../library/scopesApi.ts';
import '../../library/scopes.css';
import { Icon } from '../Icon.tsx';
import { ProjectFolderInput } from '../ProjectFolderInput.tsx';
import type { LibraryPanelProps } from './LibraryView.tsx';

type ScopesByItem = LibraryScopesView['skills'];

const MANUAL: LibraryScope = { mode: 'manual' };

const HINT: Readonly<Record<LibraryScope['mode'], string>> = {
  manual: 'Nothing happens until you tick it for an agent or send it to one.',
  all: 'Already ticked when you start an agent, team or schedule. You can untick it there.',
  projects: 'Already ticked when you start an agent, team or schedule in one of these folders or below it.',
};

/** The scopes of every skill or doc, for the list and the open item. `undefined` until loaded. */
export function useScopes(kind: ScopedKind, notify: LibraryPanelProps['notify']) {
  const [scopes, setScopes] = useState<ScopesByItem>();

  useEffect(() => {
    let live = true;
    scopesApi.list()
      .then((result) => { if (live) setScopes(kind === 'skill' ? result.scopes.skills : result.scopes.docs); })
      .catch((err: Error) => { if (live) notify(`Couldn’t load which agents get these. ${err.message}`, 'error'); });
    return () => { live = false; };
    // Loaded once per panel; `notify` may be a new function on each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);

  const save = useCallback(async (id: string, scope: LibraryScope) => {
    const saved = (await scopesApi.set(kind, id, scope)).scope;
    setScopes((current) => ({ ...current, [id]: saved }));
  }, [kind]);

  /** Deleted items lose their scope; a new skill of the same name has the same id. */
  const forget = useCallback((id: string) => setScopes((current) => {
    if (!current) return current;
    const { [id]: _gone, ...rest } = current;
    return rest;
  }), []);

  return { scopes, save, forget };
}

/** "All agents" or "2 projects" beside an item's name; nothing for manual ones. */
export function ScopeTag({ scope }: { readonly scope: LibraryScope | undefined }) {
  if (!scope || scope.mode === 'manual') return null;
  const count = scope.mode === 'projects' ? scope.projects.length : 0;
  return <span className="meta-chip scope-tag">{scope.mode === 'all' ? 'All agents' : `${count} ${count === 1 ? 'project' : 'projects'}`}</span>;
}

interface ScopeControlProps {
  readonly id: string;
  readonly scopes: ScopesByItem | undefined;
  readonly onSave: (id: string, scope: LibraryScope) => Promise<void>;
  readonly notify: LibraryPanelProps['notify'];
}

/** Chooses which agents an item is pre-selected for. Saves at once. Mount with `key={id}`. */
export function ScopeControl({ id, scopes, onSave, notify }: ScopeControlProps) {
  /** "Specific projects" was chosen but no folder added yet, so there is nothing to save. */
  const [isChoosing, setIsChoosing] = useState(false);
  const [folder, setFolder] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  if (!scopes) return null;

  const scope = scopes[id] ?? MANUAL;
  const mode = isChoosing ? 'projects' : scope.mode;
  const projects = scope.mode === 'projects' ? scope.projects : [];

  const save = async (next: LibraryScope): Promise<void> => {
    setIsBusy(true);
    try {
      await onSave(id, next);
      setIsChoosing(false);
      setFolder('');
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setIsBusy(false);
    }
  };

  const handleMode = (next: LibraryScope['mode']) => {
    if (next === 'projects') setIsChoosing(true);
    else void save({ mode: next });
  };

  const handleRemove = (project: string) => {
    const left = projects.filter((candidate) => candidate !== project);
    void save(left.length ? { mode: 'projects', projects: left } : MANUAL);
  };

  return (
    <section className="scope-control" aria-label="Which agents get this">
      <label>Which agents get this?
        <select className="text-input" value={mode} disabled={isBusy} onChange={(e) => handleMode(e.target.value as LibraryScope['mode'])}>
          <option value="manual">Only when I pick it</option>
          <option value="all">All agents</option>
          <option value="projects">Agents in specific projects</option>
        </select>
      </label>
      <p>{HINT[mode]}</p>
      {mode === 'projects' && (
        <>
          {projects.length > 0 && (
            <ul className="scope-projects" aria-label="Project folders">
              {projects.map((project) => (
                <li key={project}>
                  <span>{project}</span>
                  <button type="button" className="icon-btn" aria-label={`Remove ${project}`} disabled={isBusy} onClick={() => handleRemove(project)}><Icon name="close" size={13} /></button>
                </li>
              ))}
            </ul>
          )}
          <form className="scope-add" onSubmit={(e) => { e.preventDefault(); void save({ mode: 'projects', projects: [...projects, folder.trim()] }); }}>
            <ProjectFolderInput value={folder} onChange={setFolder} label="Add a project folder (absolute path)" />
            <button type="submit" className="btn btn-small" disabled={isBusy || !folder.trim()}><Icon name="plus" size={14} />Add</button>
          </form>
        </>
      )}
    </section>
  );
}
