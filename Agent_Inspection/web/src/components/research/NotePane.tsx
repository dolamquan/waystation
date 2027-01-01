import type { Editor } from '@tiptap/react';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { retitleNote, type ResearchNote } from '../../../../shared/research.ts';
import { bodyUnder, editableHead, noteFormat, noteParts } from '../../../../shared/researchNote.ts';
import { Icon } from '../Icon.tsx';
import { Confirm } from '../Modal.tsx';
import { RichTextEditor, type TextFormat } from '../richText/RichTextEditor.tsx';
import { FONT_FAMILY } from '../richText/fonts.ts';
import { RichToolbar } from '../richText/RichToolbar.tsx';
import { NoteFontPicker, useNoteFont } from './noteFont.tsx';
import { messageOf, researchApi } from './researchApi.ts';
import { NoteLinksContext, type NoteLinks } from './noteContext.ts';
import { InsertTools, NOTE_EXTENSIONS } from './noteExtensions.tsx';
import { NoteContents, NotePage } from './NotePage.tsx';
import { PaneMenu } from './PaneMenu.tsx';
import { ResearchText } from './ResearchText.tsx';

const AUTOSAVE_MS = 900;
const MAX_NOTE_CHARS = 400_000;
/** Notes this long get a contents list. */
const MIN_HEADINGS = 3;
/** Changes to a closed note that could not be saved must not disappear with the page. */
window.addEventListener('beforeunload', (event) => { if (unsaved.size) event.preventDefault(); });

interface Draft { readonly draft: string; readonly saved: string; readonly revision: string }
/** Drafts whose last save failed when their pane closed. Opening the note again brings them back. */
const unsaved = new Map<string, Draft>();

/** Adds text to the open note, together with anything being typed there. False when it could not be saved. */
export type AppendToNote = (text: string) => Promise<boolean>;

type Props = {
  /** What the note's citations, visuals and links need. Must keep its identity between renders. */
  readonly links: NoteLinks;
  readonly noteId: string;
  /** Just created: opens ready to type. */
  readonly isNew?: boolean;
  /** When the file last changed; the agent may have edited it. */
  readonly updatedAt?: number;
  readonly canExport: boolean;
  /** The vault folder that holds the project's notes. */
  readonly folder?: string;
  /** Where this note puts its `append` while it is open. */
  readonly appendRef: RefObject<AppendToNote | undefined>;
  readonly onChanged: () => void;
  readonly onOpenNote: (id: string) => void;
  readonly onRemoved: () => void;
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
};

/** One note: read with live citations, or edit with autosave. Keyed by note, so each has its own state. */
export function NotePane({ links, noteId, isNew, updatedAt, canExport, folder, appendRef, onChanged, onOpenNote, onRemoved, notify }: Props) {
  const { projectId } = links;
  const [note, setNote] = useState<ResearchNote>();
  const [draft, setDraft] = useState('');
  /** While editing: the title and properties above the text. */
  const [head, setHead] = useState<string>();
  const editing = head !== undefined;
  const [editor, setEditor] = useState<Editor>();
  const [format] = useState((): TextFormat => ({ ...noteFormat(), extensions: NOTE_EXTENSIONS }));
  const [error, setError] = useState('');
  const [googleUrl, setGoogleUrl] = useState('');
  const [removing, setRemoving] = useState(false);
  const [font, setFont] = useNoteFont();
  /** What saving works from; refs, because a save can finish after more typing or after the pane closed. */
  const latest = useRef<Draft>({ draft: '', saved: '', revision: '' });
  const saving = useRef<Promise<boolean>>(undefined);

  const body = useRef<HTMLDivElement>(null);
  const startEditing = useCallback(() => setHead(editableHead(latest.current.draft)), []);
  const stopEditing = () => setHead(undefined);

  const draftKey = `${projectId}/${noteId}`;
  const openInEditor = useRef(isNew);

  const accept = useCallback((next: ResearchNote) => {
    const kept = unsaved.get(draftKey);
    if (kept) {
      unsaved.delete(draftKey);
      latest.current = kept;
      setNote(next); setDraft(kept.draft); startEditing();
      return;
    }
    latest.current = { draft: next.content, saved: next.content, revision: next.revision };
    setNote(next); setDraft(next.content); setError('');
    if (openInEditor.current) { openInEditor.current = false; startEditing(); }
  }, [draftKey, startEditing]);

  const save = useCallback((): Promise<boolean> => {
    const run = async (): Promise<boolean> => {
      while (latest.current.draft !== latest.current.saved) {
        const content = latest.current.draft;
        try {
          const next = await researchApi.saveNote(projectId, noteId, content, latest.current.revision);
          latest.current = { ...latest.current, saved: content, revision: next.revision };
          setNote(next); setError('');
        } catch (cause) { setError(messageOf(cause)); return false; }
      }
      return true;
    };
    saving.current ??= run().finally(() => { saving.current = undefined; });
    return saving.current;
  }, [projectId, noteId]);

  useEffect(() => {
    // An open draft is never replaced; a clash shows up when it is saved.
    if (editing || latest.current.draft !== latest.current.saved) return undefined;
    let active = true;
    researchApi.note(projectId, noteId).then((next) => {
      // A quote can arrive while this was loading; the older text must not replace it.
      if (active && !saving.current && latest.current.draft === latest.current.saved) accept(next);
    }, (cause: unknown) => { if (active) setError(messageOf(cause)); });
    return () => { active = false; };
  }, [projectId, noteId, updatedAt, editing, accept]);
  useEffect(() => {
    if (draft === latest.current.saved) return undefined;
    const timer = setTimeout(() => void save(), AUTOSAVE_MS);
    return () => clearTimeout(timer);
  }, [draft, save]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (latest.current.draft !== latest.current.saved) { void save(); event.preventDefault(); } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [save]);
  const notifyLatest = useRef(notify);
  useEffect(() => { notifyLatest.current = notify; }, [notify]);
  useEffect(() => () => {
    void save().then((isSaved) => {
      if (isSaved) return;
      unsaved.set(draftKey, latest.current);
      notifyLatest.current(`Your changes to "${noteId}" are not saved. Open the note again to finish.`, 'error');
    });
  }, [save, draftKey, noteId]);

  const change = (value: string) => { latest.current = { ...latest.current, draft: value }; setDraft(value); };
  useEffect(() => {
    if (!note) return undefined;
    const append: AppendToNote = async (text) => {
      change(`${latest.current.draft.trimEnd()}\n\n${text}`);
      const isSaved = await save();
      // The choices for a clash with the agent's version are in the editor.
      if (!isSaved) startEditing();
      return isSaved;
    };
    appendRef.current = append;
    return () => { if (appendRef.current === append) appendRef.current = undefined; };
  }, [note, save, appendRef, startEditing]);
  const done = async () => { if (await save()) { stopEditing(); onChanged(); } };
  const rename = async (title: string) => {
    change(retitleNote(latest.current.draft, title));
    // The title is above the text being edited, so an open editor has to follow it.
    if (editing) startEditing();
    if (await save()) onChanged(); else startEditing();
  };
  const discard = async () => {
    try { accept(await researchApi.note(projectId, noteId)); stopEditing(); } catch (cause) { setError(messageOf(cause)); }
  };
  const keepCopy = async () => {
    try {
      const mine = latest.current.draft;
      const copy = await researchApi.createNote(projectId, `${note?.title ?? noteId} (my copy)`, mine);
      // Typed while the copy was being made.
      if (latest.current.draft !== mine) await researchApi.saveNote(projectId, copy.id, latest.current.draft, copy.revision);
      latest.current = { ...latest.current, draft: latest.current.saved };
      onChanged(); onOpenNote(copy.id);
    } catch (cause) { setError(messageOf(cause)); }
  };
  const remove = async () => {
    // A save on its way would find the note gone and keep its text as unsaved.
    await saving.current;
    const { draft: typed } = latest.current;
    latest.current = { ...latest.current, draft: latest.current.saved };
    try { await researchApi.removeNote(projectId, noteId); onRemoved(); }
    catch (cause) { change(typed); notify(messageOf(cause), 'error'); }
  };
  const exportNote = async () => {
    try { notify(`Copied to Obsidian: ${(await researchApi.exportNote(projectId, noteId)).path}`); } catch (cause) { notify(messageOf(cause), 'error'); }
  };
  const saveToGoogle = async () => {
    if (!await save()) return;
    notify('Making the Google Doc…');
    try { setGoogleUrl((await researchApi.noteToGoogle(projectId, noteId)).url); } catch (cause) { notify(messageOf(cause), 'error'); }
  };
  const isDirty = draft !== note?.content;

  const headings = draft.match(/^#{1,3}\s+\S/gm)?.length ?? 0;

  return <article className="research-doc" aria-label={note?.title ?? noteId}>
    <header className="research-doc-head">
      <span className="research-saved" role="status">{editing ? error ? 'Not saved' : isDirty ? 'Saving…' : 'Saved' : 'Note'}</span>
      <div className="research-doc-tools">
        {headings > MIN_HEADINGS && <PaneMenu label="Contents" icon="bullets"><NoteContents body={body} /></PaneMenu>}
        <PaneMenu label="More for this note">
          <label>Font<NoteFontPicker value={font} onChange={setFont} /></label>
          {canExport && !folder && <button type="button" onClick={() => void exportNote()}><Icon name="book" size={14} />Copy to Obsidian</button>}
          <button type="button" onClick={() => void saveToGoogle()}><Icon name="external" size={14} />Save as Google Doc</button>
          <button type="button" onClick={() => setRemoving(true)}><Icon name="trash" size={14} />Delete note</button>
        </PaneMenu>
        {editing ? <button className="btn btn-small btn-go" onClick={() => void done()}>Done</button>
          : <button className="btn btn-small" aria-label="Edit note" disabled={!note} onClick={startEditing}><Icon name="edit" size={13} />Edit</button>}
      </div>
    </header>
    {editing && editor && <RichToolbar editor={editor} fonts className="research-toolbar"><InsertTools editor={editor} /></RichToolbar>}
    {error && <div className="research-error" role="alert">{error}
      {editing && <><button className="btn btn-small" onClick={() => void discard()}>Load the new version</button><button className="btn btn-small" onClick={() => void keepCopy()}>Keep mine as a copy</button></>}
    </div>}
    {googleUrl && <p className="research-hint" role="status">Saved as a new Google Doc. <a href={googleUrl} target="_blank" rel="noopener noreferrer">Open it</a></p>}
    <div ref={body} className="research-doc-body research-note" style={{ fontFamily: FONT_FAMILY[font] }}
      onDoubleClick={(event) => { if (!editing && note && (event.target as Element).closest('.research-note-text')) startEditing(); }}
      onKeyDown={(event) => {
        if (!editing) return;
        event.stopPropagation();
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void save(); }
      }}>
      {note && <NotePage note={note} content={draft} folder={folder} onRename={(title) => void rename(title)}>
        {head !== undefined
          ? <NoteLinksContext value={links}><RichTextEditor value={bodyUnder(draft, head)} onChange={(text) => change(head + text)} label="Note text" placeholder="Start writing. Type [[ ]] to link a note, or [S1 p.2] to cite a source." maxLength={MAX_NOTE_CHARS} format={format}
            onLimit={() => notify('This note is full. Shorten it to add more.', 'error')} onEditor={setEditor} /></NoteLinksContext>
          : noteParts(draft).body.trim() ? <ResearchText text={noteParts(draft).body} {...links} />
            : <button type="button" className="research-note-blank" onClick={startEditing}>Empty note. Click to write.</button>}
      </NotePage>}
    </div>
    {removing && <Confirm title="Delete this note?" body={`"${note?.title ?? noteId}" is deleted for good.`} confirmLabel="Delete" danger onConfirm={() => void remove()} onClose={() => setRemoving(false)} />}
  </article>;
}
