import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { findEvidence, type Evidence } from '../../../../shared/evidence.ts';
import { isScanned, isWebPage, siteOf, type ResearchSource } from '../../../../shared/research.ts';
import { Icon } from '../Icon.tsx';
import type { Citation } from './CitedText.tsx';
import { messageOf, researchApi } from './researchApi.ts';

const GAP = 10;
const EDGE = 8;

const isAsCited = (evidence: Evidence, page: number | undefined): boolean => !page || evidence.page === page;

type Place = { readonly left: number; readonly top: number };

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value));

/** Beside the column the citation is in, so the text being checked stays readable; under the citation when there is no room. */
function placeBeside(anchor: HTMLElement, popup: HTMLElement): Place {
  const cite = anchor.getBoundingClientRect();
  const column = (anchor.closest('.research-column') ?? anchor).getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = popup;
  const lowest = Math.max(EDGE, window.innerHeight - height - EDGE);
  const top = clamp(cite.top - GAP, EDGE, lowest);
  if (window.innerWidth - column.right >= width + GAP + EDGE) return { left: column.right + GAP, top };
  if (column.left >= width + GAP + EDGE) return { left: column.left - width - GAP, top };
  const below = cite.bottom + GAP;
  return {
    left: clamp(cite.left, EDGE, Math.max(EDGE, window.innerWidth - width - EDGE)),
    top: below + height + EDGE <= window.innerHeight ? below : clamp(cite.top - GAP - height, EDGE, lowest),
  };
}

/** `page` is the cited page, for sources that have pages. */
function labelOf(evidence: Evidence, quote: string | undefined, page: number | undefined): string {
  if (evidence.kind === 'quote') {
    return isAsCited(evidence, page) ? 'Quoted by the agent' : `Quoted by the agent. Found on page ${evidence.page}, not page ${page}.`;
  }
  const where = page ? 'on this page' : 'in this source';
  if (evidence.kind === 'none') return `${quote ? "The agent's quote is not in this source, and no" : 'No'} passage ${where} clearly matches the claim. Check it yourself.`;
  return quote ? `The agent's quote is not in this source word for word. This is the closest passage ${where}.` : `Closest passage ${where}`;
}

/** The live page, scrolled to the evidence in browsers that can find it. */
function liveAddress(source: ResearchSource, evidence: Evidence | undefined): string | undefined {
  const words = evidence && evidence.kind !== 'none' && source.kind === 'web' ? evidence.match.split(' ').slice(0, 12).join(' ') : '';
  return source.url && words ? `${source.url}#:~:text=${encodeURIComponent(words).replace(/-/g, '%2D')}` : source.url;
}

type Props = {
  readonly projectId: string;
  readonly source: ResearchSource;
  readonly citation: Citation;
  readonly onOpen: (page?: number) => void;
  readonly onClose: () => void;
};

/** The passage behind a clicked citation. */
export function EvidencePopup({ projectId, source, citation, onOpen, onClose }: Props) {
  const popup = useRef<HTMLDivElement>(null);
  const [evidence, setEvidence] = useState<Evidence>();
  const [error, setError] = useState('');
  const [place, setPlace] = useState<Place>();
  const scanned = isScanned(source);
  const citedPage = source.pages ? citation.page : undefined;
  const isPlaced = place !== undefined;

  useEffect(() => {
    setEvidence(undefined); setError('');
    if (scanned) return undefined;
    let active = true;
    researchApi.source(projectId, source.id).then(({ text }) => { if (active) setEvidence(findEvidence(text, citation)); })
      .catch((cause: unknown) => { if (active) setError(messageOf(cause)); });
    return () => { active = false; };
  }, [projectId, source.id, scanned, citation]);
  useLayoutEffect(() => { if (popup.current && citation.anchor.isConnected) setPlace(placeBeside(citation.anchor, popup.current)); }, [citation, evidence, error]);
  // Hidden until it has a place, and what is hidden cannot take focus.
  useEffect(() => { if (isPlaced) popup.current?.focus({ preventScroll: true }); }, [citation, isPlaced]);
  useEffect(() => {
    const press = (event: PointerEvent) => {
      const target = event.target as Element;
      // Another citation moves the popup instead.
      if (!popup.current?.contains(target) && !target.closest?.('.research-cite')) onClose();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); onClose(); citation.anchor.focus({ preventScroll: true });
    };
    // Follows its citation, and closes when that scrolls out of sight or is redrawn.
    const scroll = (event: Event) => {
      if (!popup.current || popup.current.contains(event.target as Node)) return;
      const cite = citation.anchor.getBoundingClientRect();
      const view = (event.target instanceof Element ? event.target : document.documentElement).getBoundingClientRect();
      const isInView = !event.target || !(event.target as Node).contains(citation.anchor) || (cite.bottom > view.top && cite.top < view.bottom);
      if (!citation.anchor.isConnected || !isInView) onClose();
      else setPlace(placeBeside(citation.anchor, popup.current));
    };
    document.addEventListener('scroll', scroll, { capture: true, passive: true });
    document.addEventListener('pointerdown', press);
    document.addEventListener('keydown', key);
    window.addEventListener('resize', onClose);
    return () => { document.removeEventListener('scroll', scroll, { capture: true }); document.removeEventListener('pointerdown', press); document.removeEventListener('keydown', key); window.removeEventListener('resize', onClose); };
  }, [citation, onClose]);

  const page = evidence?.page ?? citedPage;
  return createPortal(<div ref={popup} className="research-evidence workbench-content" role="dialog" aria-label={`Evidence from ${source.title}`} tabIndex={-1} style={place ?? { visibility: 'hidden' }}>
    <header>
      <code data-web={isWebPage(source) || undefined}>{source.id}{page ? ` p.${page}` : ''}</code>
      <strong title={source.title}>{source.title}{isWebPage(source) && <small>{siteOf(source.url)} · read {new Date(source.addedAt).toLocaleDateString()}</small>}</strong>
      <button className="icon-btn" aria-label="Close evidence" title="Close" onClick={() => { onClose(); citation.anchor.focus({ preventScroll: true }); }}><Icon name="close" size={14} /></button>
    </header>
    <div className="research-evidence-body" aria-live="polite">
      {error && <p role="alert">{error}</p>}
      {scanned && <p>This PDF looks scanned, so its text cannot be searched. Open the page to check the claim.</p>}
      {!scanned && !evidence && !error && <p>Finding the passage…</p>}
      {evidence && <p data-kind={evidence.kind === 'quote' && isAsCited(evidence, citedPage) ? 'quote' : undefined}>{labelOf(evidence, citation.quote, citedPage)}</p>}
      {evidence && evidence.kind !== 'none' && <blockquote>{evidence.before}<mark>{evidence.match}</mark>{evidence.after && !/^[\s.,;:)\]]/.test(evidence.after) ? ' ' : ''}{evidence.after}</blockquote>}
    </div>
    <footer><button className="btn btn-small" onClick={() => onOpen(page)}>{page ? `Open page ${page}` : isWebPage(source) ? 'Open saved text' : 'Open source'}</button>
      {isWebPage(source) && <a className="btn btn-small" href={liveAddress(source, evidence)} target="_blank" rel="noopener noreferrer"><Icon name="external" size={13} />Open web page</a>}</footer>
  </div>, document.body);
}
