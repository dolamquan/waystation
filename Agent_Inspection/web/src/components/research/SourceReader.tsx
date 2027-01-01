import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { isScanned, isWebPage, splitPages, type ResearchSource } from '../../../../shared/research.ts';
import { EditableName } from '../consoles/EditableName.tsx';
import { Icon } from '../Icon.tsx';
import { Confirm } from '../Modal.tsx';
import { PaneMenu } from './PaneMenu.tsx';
import { messageOf, researchApi } from './researchApi.ts';

const PdfView = lazy(() => import('../consoles/PdfView.tsx').then((module) => ({ default: module.PdfView })));
const MAX_QUOTE_CHARS = 2000;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 1.2;
/** Room the selection buttons need: half their width, and their height with a gap. */
const POPUP = { half: 132, height: 46 } as const;
const MODE_KEY = 'waystation-research-reader';

type Props = {
  readonly projectId: string;
  readonly source: ResearchSource;
  readonly page?: number;
  /** Changes on every citation click, so clicking the same one again scrolls back. */
  readonly jump: number;
  readonly onQuote: (quote: string, citation: string) => void;
  /** Puts the passage in the message box. */
  readonly onAsk: (quote: string, citation: string) => void;
  /** A vault is connected, so the source can be kept there. */
  readonly canSaveToVault: boolean;
  readonly onTakeNotes: () => void;
  readonly onChanged: () => void;
  readonly onRemoved: () => void;
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
};

type Selected = { readonly text: string; readonly page?: number; readonly left: number; readonly top: number };

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value));

/** The text selected inside `root`, the page it starts on, and where its buttons go: above it, inside the visible part. */
function selectionIn(root: HTMLElement | null): Selected | undefined {
  const selection = window.getSelection();
  const text = selection?.toString().replace(/\s+/g, ' ').trim();
  if (!text || !selection?.anchorNode || !selection.focusNode || !root?.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return undefined;
  const range = selection.getRangeAt(0);
  const start = range.startContainer;
  const page = (start instanceof Element ? start : start.parentElement)?.closest<HTMLElement>('[data-page]')?.dataset.page;
  const at = range.getBoundingClientRect();
  const view = root.getBoundingClientRect();
  if (at.bottom < view.top || at.top > view.bottom) return undefined;
  return {
    text: text.slice(0, MAX_QUOTE_CHARS), ...(page ? { page: Number(page) } : {}),
    left: clamp(at.left + at.width / 2 - view.left, POPUP.half, Math.max(POPUP.half, view.width - POPUP.half)),
    top: root.offsetTop + clamp(at.top - view.top - POPUP.height, 6, view.height - POPUP.height),
  };
}

/** A source as the original PDF or as its text. Either can be selected, to quote it or ask about it. */
export function SourceReader({ projectId, source, page, jump, onQuote, onAsk, canSaveToVault, onTakeNotes, onChanged, onRemoved, notify }: Props) {
  const [text, setText] = useState<string>();
  const [pdf, setPdf] = useState<string>();
  const [mode, setMode] = useState<'text' | 'pdf'>(() => (source.kind === 'pdf' && localStorage.getItem(MODE_KEY) !== 'text' ? 'pdf' : 'text'));
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(1);
  const [selected, setSelected] = useState<Selected>();
  const [isRemoving, setIsRemoving] = useState(false);
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    researchApi.source(projectId, source.id).then((result) => { if (active) setText(result.text); }, (cause: unknown) => { if (active) setError(messageOf(cause)); });
    return () => { active = false; };
  }, [projectId, source.id]);
  useEffect(() => {
    if (mode !== 'pdf' || pdf) return undefined;
    let active = true;
    researchApi.pdf(projectId, source.id).then((data) => { if (active) setPdf(data); }, (cause: unknown) => { if (active) setError(messageOf(cause)); });
    return () => { active = false; };
  }, [mode, pdf, projectId, source.id]);
  useEffect(() => {
    if (text !== undefined && mode === 'text' && page) body.current?.querySelector(`[data-page="${page}"]`)?.scrollIntoView({ block: 'start' });
  }, [text, mode, page, jump]);
  useEffect(() => {
    const element = body.current;
    let isDragging = false;
    const update = () => setSelected(isDragging ? undefined : selectionIn(element));
    const press = () => { isDragging = true; };
    // The browser settles the selection after the button is released.
    const release = () => { isDragging = false; setTimeout(update); };
    document.addEventListener('selectionchange', update);
    element?.addEventListener('pointerdown', press);
    element?.addEventListener('scroll', update, { passive: true });
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      document.removeEventListener('selectionchange', update);
      element?.removeEventListener('pointerdown', press);
      element?.removeEventListener('scroll', update);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
    };
  }, []);
  useEffect(() => { setSelected(selectionIn(body.current)); }, [zoom, mode]);
  useEffect(() => {
    const element = body.current;
    if (!element || mode !== 'pdf') return undefined;
    // Ctrl + wheel, which is also what pinching a trackpad sends. Not passive: the browser would zoom the whole app.
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      setZoom((current) => clamp(current * Math.exp(-clamp(event.deltaY, -50, 50) / 250), MIN_ZOOM, MAX_ZOOM));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [mode]);

  const switchMode = () => { const next = mode === 'pdf' ? 'text' : 'pdf'; localStorage.setItem(MODE_KEY, next); setMode(next); };
  const rename = async (title: string) => {
    try { await researchApi.renameSource(projectId, source.id, title); onChanged(); } catch (cause) { notify(messageOf(cause), 'error'); }
  };
  const saveToVault = async () => {
    try { notify(`Saved to the vault: ${(await researchApi.sourceToVault(projectId, source.id)).vaultPath}`); onChanged(); } catch (cause) { notify(messageOf(cause), 'error'); }
  };
  const updateText = async () => {
    try { await researchApi.refreshSource(projectId, source.id); setText((await researchApi.source(projectId, source.id)).text); notify('Updated from Google.'); onChanged(); } catch (cause) { notify(messageOf(cause), 'error'); }
  };
  const addAsSource = async () => {
    try { const added = await researchApi.addSource(projectId, { webPage: source.id }); notify(`Added as ${added.id}`); onChanged(); } catch (cause) { notify(messageOf(cause), 'error'); }
  };
  const remove = async () => {
    try { await researchApi.removeSource(projectId, source.id); onRemoved(); } catch (cause) { notify(messageOf(cause), 'error'); }
  };
  const use = (send: Props['onQuote']) => {
    if (!selected) return;
    send(selected.text, `[${source.id}${selected.page ? ` p.${selected.page}` : ''}]`);
    window.getSelection()?.removeAllRanges();
  };

  return <article className="research-doc" aria-label={source.title}>
    <header className="research-doc-head">
      <code data-web={isWebPage(source) || undefined}>{source.id}</code>
      <EditableName value={source.title} label="source" className="research-doc-title" onRename={rename} />
      <div className="research-doc-tools">
        {mode === 'pdf' && <div className="research-zoom" role="group" aria-label="Zoom">
          <button className="icon-btn" aria-label="Zoom out" title="Zoom out (Ctrl + wheel)" disabled={zoom <= MIN_ZOOM} onClick={() => setZoom(clamp(zoom / ZOOM_STEP, MIN_ZOOM, MAX_ZOOM))}>−</button>
          <button className="btn btn-small" aria-label={`Zoom ${Math.round(zoom * 100)}%. Fit to width`} title="Fit to width" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
          <button className="icon-btn" aria-label="Zoom in" title="Zoom in (Ctrl + wheel)" disabled={zoom >= MAX_ZOOM} onClick={() => setZoom(clamp(zoom * ZOOM_STEP, MIN_ZOOM, MAX_ZOOM))}><Icon name="plus" size={15} /></button>
        </div>}
        {source.kind === 'pdf' && <button className="btn btn-small" onClick={switchMode} title={mode === 'pdf' ? 'Show only the text' : 'Show the original PDF'}>{mode === 'pdf' ? 'Show text' : 'Show PDF'}</button>}
        {isWebPage(source) && <button className="btn btn-small" onClick={() => void addAsSource()} title="Keep this page with your own sources">Add as source</button>}
        <button className="btn btn-small" onClick={onTakeNotes} title="Start a note about this source">Take notes</button>
        <PaneMenu label="More for this source">
          {source.url && <a href={source.url} target="_blank" rel="noopener noreferrer"><Icon name="external" size={14} />Open original page</a>}
          {source.googleDoc && !isWebPage(source) && <button type="button" onClick={() => void updateText()}><Icon name="refresh" size={14} />Update from Google</button>}
          {canSaveToVault && !isWebPage(source) && !source.vaultPath && <button type="button" onClick={() => void saveToVault()}><Icon name="book" size={14} />Save to vault</button>}
          {source.vaultPath && <span>In a vault: {source.vaultPath}</span>}
          <button type="button" onClick={() => setIsRemoving(true)}><Icon name="trash" size={14} />Remove source</button>
        </PaneMenu>
      </div>
    </header>
    {error && <p className="research-error" role="alert">{error}</p>}
    {mode === 'pdf' && isScanned(source) && <p className="research-hint">This PDF looks scanned, so its text cannot be selected.</p>}
    {isWebPage(source) && <p className="research-hint">The text as the agent read it on {new Date(source.addedAt).toLocaleDateString()}. The page may have changed since.</p>}
    <div className="research-doc-body" ref={body}>
      {mode === 'pdf' && !pdf && !error && <p>Opening the PDF…</p>}
      {mode === 'pdf' && pdf && <Suspense fallback={<p>Opening the PDF…</p>}><PdfView base64={pdf} page={page} jump={jump} zoom={zoom} selectable /></Suspense>}
      {mode === 'text' && isScanned(source) && <p className="research-hint">This PDF looks scanned, so there is little text to select. The agent opens the PDF itself instead.</p>}
      {mode === 'text' && text === undefined && !error && <p>Opening…</p>}
      {mode === 'text' && text !== undefined && splitPages(text).map((part, index) => <section key={part.page ?? `part-${index}`} data-page={part.page}
        className={part.page && part.page === page ? 'research-page research-page-cited' : 'research-page'}>
        {part.page && <span className="research-page-mark">Page {part.page}</span>}
        <p>{part.text}</p>
      </section>)}
    </div>
    {/* Pressing a button must not clear the selection it is about. */}
    {selected && <div className="research-selection" role="toolbar" aria-label="Selected text" style={{ left: selected.left, top: selected.top }} onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()}>
      <button className="btn btn-small btn-go" onClick={() => use(onQuote)}>Quote in note</button>
      <button className="btn btn-small" onClick={() => use(onAsk)}>Ask about this</button>
    </div>}
    {isRemoving && <Confirm title="Remove this source?" body={`"${source.title}" and its file are deleted from this project. Notes keep their text, but citations to ${source.id} stop working.`}
      confirmLabel="Remove" danger onConfirm={() => void remove()} onClose={() => setIsRemoving(false)} />}
  </article>;
}
