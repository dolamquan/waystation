import { useState, type FormEvent } from 'react';
import type { ResearchProject } from '../../../../shared/research.ts';
import { Modal } from '../Modal.tsx';
import { ProjectVault } from './ProjectVault.tsx';
import { messageOf } from './researchApi.ts';

type Props = {
  readonly project?: ResearchProject;
  readonly hasNotes?: boolean;
  /** `vaultId` is null for no vault. */
  readonly onSubmit: (title: string, question: string, vaultId: string | null) => Promise<void>;
  readonly onClose: () => void;
};

/** Names a new project, or edits an existing one. */
export function ProjectForm({ project, hasNotes = false, onSubmit, onClose }: Props) {
  const [title, setTitle] = useState(project?.title ?? '');
  const [question, setQuestion] = useState(project?.question ?? '');
  const [vaultId, setVaultId] = useState(project?.vaultId ?? '');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setIsSaving(true); setError('');
    try { await onSubmit(title, question, vaultId || null); onClose(); }
    catch (cause) { setError(messageOf(cause)); setIsSaving(false); }
  };
  return <Modal title={project ? 'Edit project' : 'New research project'} onClose={onClose}>
    <form onSubmit={(event) => void submit(event)}>
      <div className="modal-body research-form">
        <label>Name<input className="text-input" data-autofocus value={title} maxLength={120} required onChange={(event) => setTitle(event.target.value)} /></label>
        <label>Research question<textarea className="text-input" rows={3} value={question} maxLength={1000} onChange={(event) => setQuestion(event.target.value)} placeholder="What do you want to find out? The agent sees this with every message." /></label>
        <ProjectVault value={vaultId} hasNotes={hasNotes} onChange={setVaultId} />
        {error && <p className="research-error" role="alert">{error}</p>}
      </div>
      <footer className="modal-foot"><button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-go" disabled={isSaving || !title.trim()}>{project ? 'Save' : 'Create project'}</button></footer>
    </form>
  </Modal>;
}
