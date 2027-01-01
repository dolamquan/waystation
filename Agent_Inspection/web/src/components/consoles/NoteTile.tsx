import type { Editor } from '@tiptap/react';
import { useRef, useState } from 'react';
import type { LocalTile } from './canvasTiles.ts';
import { canvasApi } from './canvasApi.ts';
import { RichTextEditor } from '../richText/RichTextEditor.tsx';
import { RichTextView } from '../richText/RichTextView.tsx';
import { RichToolbar } from '../richText/RichToolbar.tsx';
import './noteTile.css';

const MAX_NOTE_CHARS = 100_000;

export function NoteTile({ tile }: { readonly tile: LocalTile }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [baseline, setBaseline] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [editor, setEditor] = useState<Editor>();
  const saveButton = useRef<HTMLButtonElement>(null);
  const save = async () => {
    setSaving(true); setError('');
    try {
      await canvasApi.update(tile.id, { content: draft }, baseline); setEditing(false);
    } catch (cause) { setError((cause as Error).message); }
    finally { setSaving(false); }
  };
  return <section className="canvas-note" aria-label="Canvas note">
    <div className="canvas-note-toolbar">
      {editing ? <><button ref={saveButton} className="btn" disabled={saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save note'}</button>
        <button className="btn btn-ghost" disabled={saving} onClick={() => { setError(''); setEditing(false); }}>Cancel</button></>
        : <button className="btn btn-ghost" onClick={() => { setDraft(tile.content ?? ''); setBaseline(tile.content ?? ''); setEditing(true); }}>Edit note</button>}
      {editing && editor && <RichToolbar editor={editor} />}
    </div>
    {error && <p role="alert">{error}</p>}
    {editing ? <div className="canvas-note-editor" onKeyDown={event => {
      event.stopPropagation();
      // Tab indents, so Esc is the keyboard's way out of the text.
      if (event.key === 'Escape') { event.preventDefault(); saveButton.current?.focus(); }
    }}>
      <RichTextEditor value={draft} onChange={setDraft} label="Note text" placeholder="Write something…" maxLength={MAX_NOTE_CHARS}
        onLimit={() => setError('This note is full. Shorten it to add more.')} onEditor={setEditor} />
    </div> : <RichTextView text={tile.content ?? ''} />}
  </section>;
}
