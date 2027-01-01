import { useCallback, useEffect, useState } from 'react';
import type { ResearchProject } from '../../../../shared/research.ts';
import { Icon } from '../Icon.tsx';
import { ProjectForm } from './ProjectForm.tsx';
import type { Agent } from '../../api.ts';
import { VaultManager } from '../vaults/VaultManager.tsx';
import { messageOf, researchApi } from './researchApi.ts';
import { ResearchWorkspace } from './ResearchWorkspace.tsx';
import './research.css';
import './notes.css';

const LAST_KEY = 'waystation-research-project';

/** The project open last time; empty when none was, or storage is blocked. */
function savedProject(): string {
  try { return localStorage.getItem(LAST_KEY) ?? ''; } catch { return ''; }
}

type Props = {
  readonly agents: readonly Agent[];
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
  readonly onOpenAgent: (id: string) => void;
};

/** The Research tab: a list of projects, or the one that is open. */
export function ResearchView({ agents, notify, onOpenAgent }: Props) {
  const [projectId, setProjectId] = useState(savedProject);
  const [projects, setProjects] = useState<readonly ResearchProject[]>();
  const [error, setError] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [isVaults, setIsVaults] = useState(false);
  const openProject = useCallback((id: string) => {
    setProjectId(id);
    try { localStorage.setItem(LAST_KEY, id); } catch { /* storage blocked: the list opens next time */ }
  }, []);
  useEffect(() => {
    if (projectId) return undefined;
    let active = true;
    researchApi.list().then((next) => { if (active) { setProjects(next); setError(''); } }, (cause: unknown) => { if (active) setError(messageOf(cause)); });
    return () => { active = false; };
  }, [projectId]);

  if (projectId) return <ResearchWorkspace key={projectId} projectId={projectId} onBack={() => openProject('')} onOpenAgent={onOpenAgent} notify={notify} />;
  return <section className="research-home" aria-label="Research projects">
    <header>
      <div className="vault-sections" role="group" aria-label="Research"><button aria-pressed={!isVaults} onClick={() => setIsVaults(false)}>Projects</button><button aria-pressed={isVaults} onClick={() => setIsVaults(true)}>Vaults</button></div>
      {!isVaults && <button className="btn btn-go" onClick={() => setIsCreating(true)}><Icon name="plus" size={16} />New project</button>}</header>
    {isVaults ? <VaultManager agents={agents} notify={notify} /> : <>
    {error && <p className="research-error" role="alert">{error}</p>}
    {!projects && !error && <p role="status">Loading projects…</p>}
    {projects?.length === 0 && <div className="research-start"><h2>No projects yet</h2><p>A project holds the sources and notes for one question, and a conversation about them.</p></div>}
    <ul>{projects?.map((project) => <li key={project.id}><button onClick={() => openProject(project.id)}>
      <strong>{project.title}</strong><span>{project.question || 'No research question yet'}</span>
      <small>{project.sources.length} {project.sources.length === 1 ? 'source' : 'sources'}{project.vaultId ? ' · in a vault' : ''} · {new Date(project.updatedAt).toLocaleDateString()}</small>
    </button></li>)}</ul></>}
    {isCreating && <ProjectForm onClose={() => setIsCreating(false)} onSubmit={async (title, question, vaultId) => {
      const project = await researchApi.create(title, question);
      // The project exists either way; a vault that cannot be used is reported, and can be chosen again inside.
      if (vaultId) await researchApi.setVault(project.id, vaultId).catch((cause: unknown) => notify(`The project was made without a vault. ${messageOf(cause)}`, 'error'));
      openProject(project.id);
    }} />}
  </section>;
}
