import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { citable, type ResearchSnapshot, type ResearchSource } from '../../../../shared/research.ts';
import type { LibraryHit } from '../../../../shared/vaults.ts';
import { Icon } from '../Icon.tsx';
import { Confirm } from '../Modal.tsx';
import { AddSource } from './AddSource.tsx';
import type { Citation } from './CitedText.tsx';
import { EvidencePopup } from './EvidencePopup.tsx';
import { NotePane, type AppendToNote } from './NotePane.tsx';
import { ProjectForm } from './ProjectForm.tsx';
import { ProjectSidebar } from './ProjectSidebar.tsx';
import type { Passage } from './ChatComposer.tsx';
import { ResearchChat } from './ResearchChat.tsx';
import { VaultPreview } from '../vaults/VaultPreview.tsx';
import type { NoteLinks } from './noteContext.ts';
import { messageOf, researchApi } from './researchApi.ts';
import { SourceReader } from './SourceReader.tsx';

interface OpenSource { readonly id: string; readonly page?: number; readonly jump: number }
interface OpenNote { readonly id: string; readonly isNew?: boolean }
type Pane = 'shelf' | 'note' | 'source' | 'chat';

const BUSY_POLL_MS = 1500;
const IDLE_POLL_MS = 6000;
const PANES: readonly { readonly id: Pane; readonly label: string }[] = [{ id: 'shelf', label: 'Library' }, { id: 'note', label: 'Notes' }, { id: 'source', label: 'Source' }, { id: 'chat', label: 'Chat' }];
const HIDDEN_KEY = 'waystation-research-hidden';

function savedHidden(): readonly Pane[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? '[]');
    return Array.isArray(saved) ? PANES.map((pane) => pane.id).filter((id) => saved.includes(id)) : [];
  } catch { return []; }
}
/** The library is only a way in: one of the working panes always stays. */
const leavesPane = (hidden: readonly Pane[]): boolean => PANES.some((pane) => pane.id !== 'shelf' && !hidden.includes(pane.id));

const NO_SOURCES: readonly ResearchSource[] = [];
const nameOf = (path: string): string => path.replace(/^.*\//, '').replace(/\.(md|pdf)$/i, '').toLowerCase();

/** A note about a source starts with these parts. */
const sourceNote = (source: ResearchSource): string =>
  `# ${source.title}\n\n> [!info] Source\n> [${source.id}]${[source.authors, source.year].filter(Boolean).map((part) => ` · ${part}`).join('')}\n\n## Summary\n\n## Key findings\n\n## Method and limits\n\n## My questions\n`;


type Props = {
  readonly projectId: string;
  readonly onBack: () => void;
  readonly onOpenAgent: (id: string) => void;
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
};

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Unchanged data keeps its identity, so open text is not drawn again (losing its selection) on every poll. */
function mergeSnapshot(current: ResearchSnapshot | undefined, next: ResearchSnapshot): ResearchSnapshot {
  if (!current) return next;
  if (same(current, next)) return current;
  const keep = <T,>(before: T, after: T): T => (same(before, after) ? before : after);
  return { ...next, project: { ...next.project, sources: keep(current.project.sources, next.project.sources), webPages: keep(current.project.webPages, next.project.webPages), docEdits: keep(current.project.docEdits, next.project.docEdits) } };
}

/** One project: the library, then a note, a source and the agent side by side. Narrow windows show one at a time. */
export function ResearchWorkspace({ projectId, onBack, onOpenAgent, notify }: Props) {
  const [snapshot, setSnapshot] = useState<ResearchSnapshot>();
  const [error, setError] = useState('');
  const [openSource, setOpenSource] = useState<OpenSource>();
  const [openNote, setOpenNote] = useState<OpenNote>();
  const [hidden, setHidden] = useState<readonly Pane[]>(savedHidden);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [pane, setPane] = useState<Pane>('shelf');
  const [dialog, setDialog] = useState<'add' | 'edit' | 'delete'>();
  const [passage, setPassage] = useState<Passage>();
  const appendToNote = useRef<AppendToNote>(undefined);

  const refresh = useCallback(async () => {
    try {
      const next = await researchApi.snapshot(projectId);
      setSnapshot((current) => mergeSnapshot(current, next));
      setError('');
    } catch (cause) { setError(messageOf(cause)); }
  }, [projectId]);
  const isBusy = snapshot?.agent?.status === 'busy' || snapshot?.agent?.status === 'waiting';
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), isBusy ? BUSY_POLL_MS : IDLE_POLL_MS);
    return () => clearInterval(timer);
  }, [refresh, isBusy]);

  useEffect(() => { localStorage.setItem(HIDDEN_KEY, JSON.stringify(hidden)); }, [hidden]);
  const reveal = useCallback((id: Pane) => setHidden((current) => (current.includes(id) ? current.filter((item) => item !== id) : current)), []);
  const togglePane = (id: Pane) => setHidden((current) => {
    const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
    return leavesPane(next) ? next : current;
  });
  const [citation, setCitation] = useState<Citation>();
  const closeEvidence = useCallback(() => setCitation(undefined), []);
  const showSource = useCallback((id: string, page?: number) => { setOpenSource({ id, page, jump: Date.now() }); reveal('source'); setPane('source'); }, [reveal]);
  const showNote = useCallback((note: OpenNote) => { setOpenNote(note); reveal('note'); setPane('note'); }, [reveal]);
  const [preview, setPreview] = useState<{ readonly file: string; readonly page?: number; readonly vaultId: string }>();
  const latest = useRef(snapshot);
  useEffect(() => { latest.current = snapshot; }, [snapshot]);
  /** What a `[[link]]` names: a note here, a source from the vault, or anything else in the vault. */
  const openLink = useCallback((target: string, page?: number) => {
    if (!latest.current) return;
    const { project, notes } = latest.current;
    const note = /\.pdf$/i.test(target) ? undefined : notes.find((item) => item.id.toLowerCase() === nameOf(target) || item.title.toLowerCase() === nameOf(target));
    const source = project.sources.find((item) => item.vaultPath && (item.vaultPath === target || (!target.includes('/') && nameOf(item.vaultPath) === nameOf(target))));
    if (note && (!target.includes('/') || target.startsWith(`${project.vaultFolder}/`))) showNote({ id: note.id });
    else if (source) showSource(source.id, page);
    else if (project.vaultId) setPreview({ file: target, page, vaultId: project.vaultId });
    else notify(`There is no note called "${target}" in this project.`, 'error');
  }, [notify, showNote, showSource]);
  const openHit = (hit: LibraryHit) => {
    if (hit.in === 'source') showSource(hit.sourceId, hit.page);
    else if (hit.in === 'note') showNote({ id: hit.noteId });
    else setPreview({ file: hit.path, page: hit.page, vaultId: hit.vaultId });
  };
  const newNote = async () => {
    try { const note = await researchApi.createNote(projectId, 'Untitled note'); await refresh(); showNote({ id: note.id, isNew: true }); }
    catch (cause) { notify(messageOf(cause), 'error'); }
  };
  const takeNotes = async (about: ResearchSource) => {
    try { const note = await researchApi.createNote(projectId, about.title, sourceNote(about)); await refresh(); showNote({ id: note.id, isNew: true }); }
    catch (cause) { notify(messageOf(cause), 'error'); }
  };
  /** Appends a quote to the open note, or to a "Quotes" note. */
  const quote = async (text: string, citation: string) => {
    const block = `> ${text} ${citation}\n`;
    try {
      const target = snapshot?.notes.find((note) => note.id === (openNote?.id ?? 'Quotes'));
      if (target && appendToNote.current) {
        // Through the open note, so a quote joins what is being typed there instead of clashing with it.
        if (await appendToNote.current(block)) notify(`Added to "${target.title}"`);
        else notify(`The quote is in "${target.title}", but that note is not saved yet.`, 'error');
        await refresh();
        return;
      }
      if (target) {
        const note = await researchApi.note(projectId, target.id);
        await researchApi.saveNote(projectId, note.id, `${note.content.trimEnd()}\n\n${block}`, note.revision);
        setOpenNote({ id: note.id });
      } else setOpenNote({ id: (await researchApi.createNote(projectId, 'Quotes', `# Quotes\n\n${block}`)).id });
      reveal('note');
      notify(`Added to "${target?.title ?? 'Quotes'}"`);
      await refresh();
    } catch (cause) { notify(messageOf(cause), 'error'); }
  };
  const toggle = (id: string) => setSelected((current) => new Set(current.has(id) ? [...current].filter((item) => item !== id) : [...current, id]));
  const removeProject = async () => {
    try { await researchApi.remove(projectId); onBack(); } catch (cause) { notify(messageOf(cause), 'error'); }
  };

  // Its identity changes only with the sources, so an open note is not drawn again on every refresh.
  const added = snapshot?.project.sources ?? NO_SOURCES;
  const webPages = snapshot?.project.webPages;
  const sources = useMemo(() => citable({ sources: added, webPages }), [added, webPages]);
  const links = useMemo<NoteLinks>(() => ({ projectId, sources, onCite: setCitation, onLink: openLink }), [projectId, sources, openLink]);

  if (!snapshot) {
    return <div className="research-loading">{error ? <><p role="alert">{error}</p><button className="btn" onClick={onBack}>All projects</button></> : <p role="status">Opening the project…</p>}</div>;
  }
  const { project, notes, canExport, vaultProblem } = snapshot;
  const source = openSource && sources.find((item) => item.id === openSource.id);
  const citedSource = citation && sources.find((item) => item.id === citation.source);
  const off = (id: Pane) => hidden.includes(id) || undefined;

  return <div className="research-workspace" data-pane={pane}>
    <header className="research-bar">
      <button className="icon-btn" onClick={onBack} aria-label="All research projects" title="All projects"><Icon name="chevronLeft" size={16} /></button>
      <div><h1>{project.title}</h1>{project.question && <p title={project.question}>{project.question}</p>}</div>
      <div className="research-pane-toggles" role="group" aria-label="Show or hide panes">{PANES.map((item) => <button key={item.id} aria-pressed={!hidden.includes(item.id)}
        disabled={!hidden.includes(item.id) && !leavesPane([...hidden, item.id])} title={`${hidden.includes(item.id) ? 'Show' : 'Hide'} ${item.label.toLowerCase()}`} onClick={() => togglePane(item.id)}>{item.label}</button>)}</div>
      <button className="btn btn-small" aria-label="Edit project" onClick={() => setDialog('edit')}>Edit</button>
      <button className="icon-btn" onClick={() => setDialog('delete')} aria-label="Delete project" title="Delete project"><Icon name="trash" size={15} /></button>
    </header>
    <nav className="research-panes" aria-label="Research panes">{PANES.map((item) => <button key={item.id} aria-pressed={pane === item.id} onClick={() => setPane(item.id)}>{item.label}</button>)}</nav>
    {error && <p className="research-error" role="alert">{error}</p>}
    {vaultProblem && <p className="research-error" role="alert">{vaultProblem} <button className="btn btn-small" onClick={() => setDialog('edit')}>Choose a vault</button></p>}
    <div className="research-columns">
      <div className="research-column research-column-shelf" data-off={off('shelf')}>
        <ProjectSidebar projectId={projectId} hasVault={!!project.vaultId} onOpenHit={openHit} sources={project.sources} webPages={webPages} notes={notes} openSource={source?.id} openNote={openNote?.id} selected={selected} onToggle={toggle}
          onOpenSource={showSource} onOpenNote={(id) => showNote({ id })} onAddSource={() => setDialog('add')} onNewNote={() => void newNote()} />
      </div>
      <div className="research-column research-column-note" data-off={off('note')}>
        {openNote ? <NotePane key={openNote.id} links={links} noteId={openNote.id} isNew={openNote.isNew} updatedAt={notes.find((note) => note.id === openNote.id)?.updatedAt} canExport={canExport} folder={project.vaultFolder}
          appendRef={appendToNote} onChanged={() => void refresh()} onOpenNote={(id) => showNote({ id })} onRemoved={() => { setOpenNote(undefined); void refresh(); }} notify={notify} />
          : <div className="research-start"><h2>No note open</h2><p>Open one from the library, or start writing. Quotes from a source land in the open note.</p>
            <button className="btn" onClick={() => void newNote()}><Icon name="plus" size={15} />New note</button></div>}
      </div>
      <div className="research-column research-column-source" data-off={off('source')}>
        {source && openSource ? <SourceReader key={source.id} projectId={projectId} source={source} page={openSource.page} jump={openSource.jump}
          canSaveToVault={canExport} onTakeNotes={() => void takeNotes(source)} onQuote={(text, citation) => void quote(text, citation)} onAsk={(text, citation) => { setPassage({ text: `> ${text}\n${citation}\n\n` }); reveal('chat'); setPane('chat'); }} onChanged={() => void refresh()} onRemoved={() => { setOpenSource(undefined); void refresh(); }} notify={notify} />
          : <div className="research-start"><h2>{project.sources.length ? 'No source open' : 'Start with a source'}</h2>
            <p>{project.sources.length ? 'Open one from the library, or click a citation to see its evidence.' : 'Add papers you already have, or ask the agent to suggest some for your question.'}</p>
            {!project.sources.length && <button className="btn btn-go" onClick={() => setDialog('add')}><Icon name="plus" size={15} />Add a source</button>}</div>}
      </div>
      <div className="research-column research-column-chat" data-off={off('chat')}>
        <ResearchChat snapshot={snapshot} onOpenSource={showSource} onOpenNote={(id) => showNote({ id })} onSourceAdded={(id) => setSelected((current) => new Set([...current, id]))} passage={passage} selected={selected} noteId={openNote?.id} onCite={setCitation} onLink={openLink} onChanged={refresh} onOpenAgent={onOpenAgent} />
      </div>
    </div>
    {citation && citedSource && <EvidencePopup projectId={projectId} source={citedSource} citation={citation} onClose={closeEvidence} onOpen={(page) => { closeEvidence(); showSource(citedSource.id, page); }} />}
    {preview && <VaultPreview vaultId={preview.vaultId} file={preview.file} page={preview.page} notify={notify} onClose={() => setPreview(undefined)}
      onAddSource={async (path) => { const added = await researchApi.addSource(projectId, { vaultFile: { vaultId: preview.vaultId, path } }); notify(`Added ${added.id}: ${added.title}`); await refresh(); }} />}
    {dialog === 'add' && <AddSource projectId={projectId} vaultId={project.vaultId} sources={project.sources} onAdded={(added) => { notify(`Added ${added.id}: ${added.title}`); void refresh(); }} onClose={() => setDialog(undefined)} />}
    {dialog === 'edit' && <ProjectForm project={project} hasNotes={notes.length > 0} onClose={() => setDialog(undefined)} onSubmit={async (title, question, vaultId) => {
      await researchApi.edit(projectId, { title, question });
      if (vaultId !== (project.vaultId ?? null)) await researchApi.setVault(projectId, vaultId);
      await refresh();
    }} />}
    {dialog === 'delete' && <Confirm title="Delete this project?" body={project.vaultFolder ? `"${project.title}" is deleted for good, with its ${project.sources.length} sources and conversation. Its notes stay in the vault, in ${project.vaultFolder}.` : `"${project.title}" is deleted for good, with its ${project.sources.length} sources, ${notes.length} notes and conversation.`} confirmLabel="Delete project" danger
      onConfirm={() => void removeProject()} onClose={() => setDialog(undefined)} />}
  </div>;
}
