import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { DocBlock, DocParagraph, DocRun, GoogleDocView } from '../../../../shared/googleDoc.ts';
import { Icon } from '../Icon.tsx';
import { Modal } from '../Modal.tsx';
import { RichTextView } from '../richText/RichTextView.tsx';
import { DocContext } from './docContext.ts';
import { messageOf, researchApi, type StoredPicture } from './researchApi.ts';

const INDENT_PX = 22;
const TAG = { title: 'h3', subtitle: 'p', h1: 'h3', h2: 'h4', h3: 'h5', h4: 'h6', h5: 'h6', h6: 'h6', normal: 'p' } as const;

/** `draft` is kept here, so that what is typed survives when the paragraph is drawn in another place. */
interface Editing { readonly start: number; readonly before: string; readonly draft: string }
interface Drawing {
  readonly projectId: string;
  readonly source: string;
  readonly canEdit: boolean;
  readonly editing?: Editing;
  readonly onEdit: (editing?: Editing) => void;
  readonly onSave: () => Promise<void>;
}

const paragraphsIn = (blocks: readonly DocBlock[]): readonly DocParagraph[] => blocks.flatMap((block) => (block.kind === 'paragraph' ? [block] : block.rows.flatMap((row) => row.flatMap(paragraphsIn))));
/** The same paragraph after the document changed: where it was, or else the only one with the same words. */
function findAgain(blocks: readonly DocBlock[], { start, before }: Editing): DocParagraph | undefined {
  const editable = paragraphsIn(blocks).filter((block) => block.text !== undefined);
  const same = editable.filter((block) => block.text === before);
  return same.find((block) => block.start === start) ?? (same.length === 1 ? same[0] : editable.find((block) => block.start === start));
}

function DocPicture({ projectId, source, id }: { readonly projectId: string; readonly source: string; readonly id: string }) {
  const [picture, setPicture] = useState<StoredPicture>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    researchApi.docPicture(projectId, source, id).then((value) => { if (active) setPicture(value); }, (cause: unknown) => { if (active) setError(messageOf(cause)); });
    return () => { active = false; };
  }, [projectId, source, id]);
  if (error) return <span className="research-hint">{error}</span>;
  return picture ? <img src={`data:${picture.type};base64,${picture.data}`} alt="Picture in the document" /> : <span className="research-hint">Opening the picture…</span>;
}

function Run({ run, drawing }: { readonly run: DocRun; readonly drawing: Drawing }) {
  if (run.image) return <DocPicture projectId={drawing.projectId} source={drawing.source} id={run.image} />;
  let shown: ReactNode = run.text;
  if (run.bold) shown = <strong>{shown}</strong>;
  if (run.italic) shown = <em>{shown}</em>;
  if (run.underline) shown = <u>{shown}</u>;
  if (run.strike) shown = <s>{shown}</s>;
  return run.link ? <a href={run.link} title={run.link} target="_blank" rel="noopener noreferrer">{shown}</a> : shown;
}

function ParagraphEditor({ editing, onEdit, onSave }: { readonly editing: Editing } & Pick<Drawing, 'onEdit' | 'onSave'>) {
  const { before, draft: text } = editing;
  const onCancel = () => onEdit();
  const [isSaving, setIsSaving] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { box.current?.focus(); }, []);
  useEffect(() => { const area = box.current; if (area) { area.style.height = 'auto'; area.style.height = `${area.scrollHeight + 2}px`; } }, [text]);
  const save = async () => { if (isSaving) return; setIsSaving(true); try { await onSave(); } finally { setIsSaving(false); } };
  return <div className="research-gdoc-edit">
    <textarea ref={box} className="text-input" value={text} disabled={isSaving} aria-label="Edit this paragraph" onChange={(event) => onEdit({ ...editing, draft: event.target.value })}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel(); }
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void save(); }
      }} />
    <div><button type="button" className="btn btn-small btn-go" disabled={isSaving || text === before} onClick={() => void save()}>{isSaving ? 'Saving…' : 'Save to Google Docs'}</button>
      <button type="button" className="btn btn-small" disabled={isSaving} onClick={onCancel}>Cancel</button></div>
  </div>;
}

function Paragraph({ block, drawing }: { readonly block: DocParagraph; readonly drawing: Drawing }) {
  const { editing, canEdit, onEdit, onSave } = drawing;
  const { text, start, style, list } = block;
  if (editing?.start === start) return <ParagraphEditor editing={editing} onEdit={onEdit} onSave={onSave} />;
  const Tag = TAG[style];
  const open = canEdit && text !== undefined ? () => onEdit({ start, before: text, draft: text }) : undefined;
  return <div className="research-gdoc-line" data-style={style} style={list ? { paddingLeft: (list.level + 1) * INDENT_PX } : undefined}>
    {list && <span className="research-gdoc-marker" aria-hidden="true">{list.marker}</span>}
    <Tag onClick={open && ((event) => { if (!(event.target as Element).closest('a') && !getSelection()?.toString()) open(); })} title={open && 'Click to edit'}>
      {block.runs.length ? block.runs.map((run, index) => <Run key={index} run={run} drawing={drawing} />) : <br />}</Tag>
    {open && <button type="button" className="icon-btn" onClick={open} aria-label={`Edit: ${text!.slice(0, 40) || 'empty line'}`} title="Edit"><Icon name="edit" size={12} /></button>}
  </div>;
}

function Blocks({ blocks, drawing }: { readonly blocks: readonly DocBlock[]; readonly drawing: Drawing }) {
  return blocks.map((block) => (block.kind === 'paragraph' ? <Paragraph key={`p${block.start}`} block={block} drawing={drawing} />
    : <div key={`t${block.start}`} className="research-table"><table><tbody>{block.rows.map((row, at) => <tr key={at}>{row.map((cell, column) => <td key={column}><Blocks blocks={cell} drawing={drawing} /></td>)}</tr>)}</tbody></table></div>));
}

/** A Google document as it is now. A click on a paragraph edits it, and saves to Google. */
export function DocCard({ projectId, source }: { readonly projectId: string; readonly source: string }) {
  const { version, onChanged } = useContext(DocContext);
  const [view, setView] = useState<GoogleDocView>();
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isNear, setIsNear] = useState(false);
  const [isLarge, setIsLarge] = useState(false);
  const [editing, setEditing] = useState<Editing>();
  /** Saved here, and not read again yet: clicks would land on the old text. */
  const [isOld, setIsOld] = useState(false);
  const card = useRef<HTMLElement>(null);
  const request = useRef(0);

  const load = useCallback(async () => {
    const mine = ++request.current;
    setIsLoading(true);
    try { const next = await researchApi.googleDoc(projectId, source); if (mine === request.current) { setView(next); setError(''); setIsOld(false); } }
    catch (cause) { if (mine === request.current) setError(messageOf(cause)); }
    finally { if (mine === request.current) setIsLoading(false); }
  }, [projectId, source]);
  // Only read once it is scrolled to: a long conversation can show many.
  useEffect(() => {
    const watcher = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setIsNear(true); }, { rootMargin: '200px' });
    if (card.current) watcher.observe(card.current);
    return () => watcher.disconnect();
  }, []);
  // Not while a paragraph is being typed over: it could move away from under the text.
  const isEditing = !!editing;
  useEffect(() => { if (isNear && !isEditing) void load(); return () => { request.current += 1; }; }, [isNear, isEditing, load, version]);
  // Back from Google Docs: show what was changed there.
  useEffect(() => {
    if (!isNear || isEditing) return undefined;
    const again = () => void load();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [isNear, isEditing, load]);

  const save = async () => {
    if (!editing) return;
    const { start, before, draft } = editing;
    try { await researchApi.typeInDoc(projectId, source, { start, before, after: draft }); setIsOld(true); setEditing(undefined); setError(''); onChanged(); }
    catch (cause) { await recover(editing, messageOf(cause)); }
  };
  /** Keeps what was typed when the document changed underneath, and shows what stands there now. */
  const recover = async (lost: Editing, message: string) => {
    setError(message);
    try {
      const next = await researchApi.googleDoc(projectId, source);
      const now = next.blocks && findAgain(next.blocks, lost);
      if (!now) return;
      setView(next); setEditing({ ...lost, start: now.start, before: now.text! });
      if (now.text !== lost.before) setError(`This paragraph was changed in Google Docs. It now says: "${now.text}". Save again to replace that with your text.`);
      else if (now.start !== lost.start) setError('The document was changed in Google Docs. Your text is still here: save again.');
    } catch { /* The first message already says what went wrong. */ }
  };
  const title = view?.title ?? 'Google Doc';
  const drawing: Drawing = { projectId, source, canEdit: !!view?.canEdit && !isOld, editing, onEdit: (next) => { if (next?.start !== editing?.start) setError(''); setEditing(next); }, onSave: save };
  const body = <div className="research-gdoc-body" data-loading={(!view && !error) || undefined} tabIndex={0} role="region" aria-label={title}>
    {view?.blocks && <Blocks blocks={view.blocks} drawing={drawing} />}
    {view?.markdown !== undefined && <RichTextView text={view.markdown} />}
    {!view && !error && <p className="research-hint" role="status">Opening the document…</p>}
  </div>;
  const problem = error && <p className="research-error" role="alert">{error}</p>;
  return <figure ref={card} className="research-visual research-gdoc">
    <header><Icon name="file" size={14} /><strong title={title}>{title}</strong>
      <button type="button" className="icon-btn" disabled={isLoading || !!editing} onClick={() => void load()} aria-label="Refresh the document" title="Refresh"><Icon name="refresh" size={14} /></button>
      {view && <button type="button" className="icon-btn" onClick={() => setIsLarge(true)} aria-label="Enlarge the document" title="Enlarge"><Icon name="expand" size={14} /></button>}
      {view && <a className="icon-btn" href={view.url} target="_blank" rel="noopener noreferrer" aria-label="Open in Google Docs" title="Open in Google Docs"><Icon name="external" size={14} /></a>}</header>
    {problem}
    {isLarge ? <p className="research-hint">Open in the large view.</p> : body}
    {view && <figcaption><div>{view.canEdit ? 'Click a paragraph to edit it, or ask for a change below.' : view.problem}</div></figcaption>}
    {isLarge && <Modal title={title} className="research-visual-large research-gdoc research-gdoc-large" onClose={() => { if (!editing) setIsLarge(false); }}>{problem}{body}</Modal>}
  </figure>;
}
