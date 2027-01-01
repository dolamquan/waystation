import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import './pdfView.css';

/** Pages rendered past this are skipped (a note says so); a huge PDF should be opened in a PDF reader. */
const MAX_PAGES = 300;
/** Fewest pixels per PDF point: sharp when the tile is zoomed in, without huge canvases. */
const RENDER_SCALE = 2;
/** Most pixels one page is drawn with (64 MB). */
const MAX_PAGE_PIXELS = 16_000_000;
/** Zooming has to pause this long before pages are drawn again. */
const REDRAW_DELAY_MS = 180;
/** How far outside the view pages are drawn ahead. */
const NEAR = '600px';
/** Letter-ish proportions for a page that has not been measured yet. */
const FALLBACK_RATIO = 1.294;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function bytesOf(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** PDF.js and its worker load only when a PDF is opened, so the rest of the app does not carry them. */
async function openPdf(base64: string): Promise<{ doc: PDFDocumentProxy; destroy: () => Promise<void> }> {
  const [pdfjs, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?worker')]);
  // Vite owns the worker bundle and its URL; each document owns and closes its own worker.
  const port = new worker.default();
  // This PDF.js release's generated constructor type infers null, though its documented port accepts Worker.
  const pdfWorker = new pdfjs.PDFWorker({ port } as unknown as ConstructorParameters<typeof pdfjs.PDFWorker>[0]);
  const task = pdfjs.getDocument({ data: bytesOf(base64), worker: pdfWorker, cMapUrl: '/pdf-assets/cmaps/', cMapPacked: true,
    standardFontDataUrl: '/pdf-assets/fonts/', wasmUrl: '/pdf-assets/wasm/' });
  const destroy = async () => { try { await task.destroy(); } finally { pdfWorker.destroy(); port.terminate(); } };
  try { return { doc: await task.promise, destroy }; }
  catch (error) { await destroy(); throw error; }
}

/** The text of a page, invisible and exactly over the drawing, so it can be selected. */
function PdfText({ page }: { readonly page: PDFPageProxy }) {
  const container = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const [selecting, setSelecting] = useState(false);
  useEffect(() => {
    const element = container.current;
    if (!element) return undefined;
    let cancelled = false;
    let layer: { cancel: () => void } | undefined;
    const draw = async () => {
      const { TextLayer } = await import('pdfjs-dist');
      if (cancelled) return;
      const text = new TextLayer({ textContentSource: page.streamTextContent(), container: element, viewport: page.getViewport({ scale: 1 }) });
      layer = text;
      await text.render();
    };
    draw().catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; layer?.cancel(); element.replaceChildren(); };
  }, [page]);
  useEffect(() => {
    if (!selecting) return undefined;
    const stop = () => setSelecting(false);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    return () => { window.removeEventListener('pointerup', stop); window.removeEventListener('pointercancel', stop); };
  }, [selecting]);
  return <>
    {/* While dragging, the filler lies behind the words: without it, crossing a gap selects the rest of the page. */}
    <div className={selecting ? 'pdf-text pdf-text-selecting' : 'pdf-text'} onPointerDown={() => setSelecting(true)}><div ref={container} className="pdf-text-words" /><div className="pdf-text-filler" /></div>
    {failed && <p role="alert" className="tile-error">The text of this page cannot be selected.</p>}
  </>;
}

interface PdfPageProps { readonly doc: PDFDocumentProxy; readonly number: number; readonly ratio: number; readonly selectable: boolean }

/** One page: drawn while it is near the visible part, and as sharply as its size on screen needs. */
function PdfPage({ doc, number, ratio, selectable }: PdfPageProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  const [page, setPage] = useState<PDFPageProxy>();
  const [scale, setScale] = useState(RENDER_SCALE);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const options: IntersectionObserverInit & { scrollMargin: string } = { rootMargin: NEAR, scrollMargin: NEAR };
    const observer = new IntersectionObserver((entries) => setNear(entries.at(-1)!.isIntersecting), options);
    observer.observe(wrap.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!near || page) return undefined;
    let cancelled = false;
    doc.getPage(number).then((next) => { if (!cancelled) setPage(next); }, (failure: unknown) => { if (!cancelled) setError(messageOf(failure)); });
    return () => { cancelled = true; };
  }, [doc, number, near, page]);
  useEffect(() => {
    const element = wrap.current;
    if (!element || !page) return undefined;
    const { width } = page.getViewport({ scale: 1 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      const shown = element.clientWidth / width;
      element.style.setProperty('--total-scale-factor', String(shown));
      clearTimeout(timer);
      timer = setTimeout(() => setScale(Math.max(RENDER_SCALE, Math.ceil(shown * window.devicePixelRatio))), REDRAW_DELAY_MS);
    });
    observer.observe(element);
    return () => { clearTimeout(timer); observer.disconnect(); };
  }, [page]);
  useEffect(() => {
    const element = canvas.current;
    if (!element || !page) return undefined;
    // A page far from view gives its memory back; at high zoom each one is tens of megabytes.
    if (!near) { element.width = 0; element.height = 0; page.cleanup(); return undefined; }
    let cancelled = false;
    const full = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(scale, Math.sqrt(MAX_PAGE_PIXELS / (full.width * full.height))) });
    // Drawn aside and then copied, so the page does not go blank each time it is sharpened.
    const next = document.createElement('canvas');
    next.width = Math.floor(viewport.width);
    next.height = Math.floor(viewport.height);
    const task = page.render({ canvas: next, viewport });
    task.promise.then(() => {
      if (cancelled) return;
      element.width = next.width; element.height = next.height;
      element.getContext('2d')?.drawImage(next, 0, 0);
      setError(undefined);
    }, (failure: unknown) => { if (!cancelled) setError(messageOf(failure)); }).finally(() => { next.width = 0; next.height = 0; });
    return () => { cancelled = true; task.cancel(); };
  }, [page, near, scale]);
  const size = page?.getViewport({ scale: 1 });
  return <div ref={wrap} className="pdf-page-wrap" data-page={number} style={{ aspectRatio: size ? `${size.width} / ${size.height}` : `1 / ${ratio}` }}>
    <canvas ref={canvas} className="pdf-page" aria-label={`Page ${number}`} />
    {selectable && page && <PdfText page={page} />}
    {error && <p role="alert" className="tile-error">Page {number} could not be rendered: {error}</p>}
  </div>;
}

/** Changes the zoom and keeps the spot in the middle of the view where it is. */
function applyZoom(root: HTMLElement, zoom: number): void {
  const scroller = root.parentElement!;
  const view = scroller.getBoundingClientRect();
  const middle = { x: view.left + scroller.clientWidth / 2, y: view.top + scroller.clientHeight / 2 };
  const page = [...root.children].find((child) => child.getBoundingClientRect().bottom >= middle.y);
  const before = page?.getBoundingClientRect();
  root.style.setProperty('--pdf-zoom', String(zoom));
  if (!page || !before) return;
  const after = page.getBoundingClientRect();
  scroller.scrollTop += after.top + after.height * ((middle.y - before.top) / before.height) - middle.y;
  scroller.scrollLeft += after.left + after.width * ((middle.x - before.left) / before.width) - middle.x;
}

interface PdfViewProps {
  readonly base64: string;
  /** 1-based page to scroll to. */
  readonly page?: number;
  /** Changes to scroll to the same page again. */
  readonly jump?: number;
  /** 1 fits the width. */
  readonly zoom?: number;
  /** Lets the text be selected. */
  readonly selectable?: boolean;
  /** Shows only this page. */
  readonly only?: number;
}

/** A PDF drawn page by page with PDF.js (no browser plugin, so it works in the desktop app too). */
export function PdfView({ base64, page, jump, zoom = 1, selectable = false, only }: PdfViewProps) {
  const root = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [ratio, setRatio] = useState(FALLBACK_RATIO);
  const [error, setError] = useState<string>();
  useEffect(() => {
    let cancelled = false;
    let opened: Awaited<ReturnType<typeof openPdf>> | undefined;
    setDoc(undefined);
    setError(undefined);
    openPdf(base64).then(async (resource) => {
      opened = resource;
      if (cancelled) { void resource.destroy().catch(() => {}); return; }
      const first = (await resource.doc.getPage(1)).getViewport({ scale: 1 });
      if (!cancelled) { setRatio(first.height / first.width); setDoc(resource.doc); }
    }).catch((failure: unknown) => { if (!cancelled) setError(`This PDF could not be opened: ${messageOf(failure)}`); });
    return () => { cancelled = true; void opened?.destroy().catch(() => {}); };
  }, [base64]);
  useLayoutEffect(() => { if (doc && root.current) applyZoom(root.current, zoom); }, [doc, zoom]);
  useEffect(() => { if (doc && page) root.current?.children[page - 1]?.scrollIntoView({ block: 'start' }); }, [doc, page, jump]);

  if (error) return <p className="tile-error file-message" role="alert">{error}</p>;
  if (!doc) return <p className="tile-note file-message">Opening the PDF…</p>;
  if (only) return only <= doc.numPages ? <div className="pdf-view" ref={root}><PdfPage key={only} doc={doc} number={only} ratio={ratio} selectable={selectable} /></div> : <p className="tile-error file-message" role="alert">This PDF has no page {only}.</p>;
  const pages = Math.min(doc.numPages, MAX_PAGES);
  return <div className="pdf-view" ref={root}>
    {Array.from({ length: pages }, (_, index) => <PdfPage key={index} doc={doc} number={index + 1} ratio={ratio} selectable={selectable} />)}
    {doc.numPages > MAX_PAGES && <p className="tile-note file-message">Only the first {MAX_PAGES} of {doc.numPages} pages are shown.</p>}
  </div>;
}
