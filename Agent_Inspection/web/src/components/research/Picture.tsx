import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { siteOf } from '../../../../shared/research.ts';
import { Icon } from '../Icon.tsx';
import { Modal } from '../Modal.tsx';
import { messageOf, researchApi, type StoredPicture } from './researchApi.ts';

const PdfView = lazy(() => import('../consoles/PdfView.tsx').then((module) => ({ default: module.PdfView })));

/** Loads something once, and again when `load` changes. */
function useLoaded<T>(load: () => Promise<T>, key: string): { readonly value?: T; readonly error: string } {
  const [state, setState] = useState<{ readonly key: string; readonly value?: T; readonly error: string }>({ key, error: '' });
  useEffect(() => {
    let active = true;
    load().then((value) => { if (active) setState({ key, value, error: '' }); }, (cause: unknown) => { if (active) setState({ key, error: messageOf(cause) }); });
    return () => { active = false; };
    // The key says what is loaded; the function is a new one on every render.
  }, [key]);
  return state.key === key ? state : { error: '' };
}

const plain = (caption: string): string => caption.replace(/\s*\[[SW]\d+[^\]]*\]/g, '').trim();
const addressOf = ({ type, data }: StoredPicture): string => `data:${type};base64,${data}`;

type FrameProps = { readonly title: string; readonly error: string; readonly isReady: boolean; readonly large: ReactNode; readonly picture: ReactNode; readonly from?: ReactNode; readonly children?: ReactNode };

/** A picture with its caption, its origin and a larger view. */
function PictureFrame({ title, error, isReady, large, picture, from, children }: FrameProps) {
  const [isLarge, setIsLarge] = useState(false);
  return <figure className="research-visual research-picture">
    {error ? <p className="research-hint" role="alert">{error}</p> : isReady ? picture : <p className="research-hint">Opening the picture…</p>}
    <figcaption><div>{children}{from}</div>
      {isReady && <button type="button" className="icon-btn" onClick={() => setIsLarge(true)} aria-label={`Enlarge ${title}`} title="Enlarge"><Icon name="expand" size={14} /></button>}</figcaption>
    {isLarge && <Modal title={title} className="research-visual-large" onClose={() => setIsLarge(false)}><div className="research-picture-large">{large}</div></Modal>}
  </figure>;
}

type PictureProps = { readonly projectId: string; readonly id: string; readonly caption: string; /** The caption with its citations. */ readonly children?: ReactNode };

/** A picture kept in the project. It is never loaded from the web by the browser. */
export function Picture({ projectId, id, caption, children }: PictureProps) {
  const { value, error } = useLoaded(() => researchApi.image(projectId, id), `${projectId}/${id}`);
  const title = plain(caption) || 'Picture';
  const image = value && <img src={addressOf(value)} alt={title} />;
  return <PictureFrame title={title} error={error} isReady={!!value} picture={image} large={image}
    from={value?.pageUrl && <a href={value.pageUrl} target="_blank" rel="noopener noreferrer">{siteOf(value.pageUrl)}</a>}>{children}</PictureFrame>;
}

/** A small picture without a caption, as sent with a question. */
export function SentPicture({ projectId, id }: { readonly projectId: string; readonly id: string }) {
  const { value, error } = useLoaded(() => researchApi.image(projectId, id), `${projectId}/${id}`);
  return error ? <span className="research-hint">{error}</span> : value ? <img src={addressOf(value)} alt="Picture you sent" /> : null;
}

/** One page of a PDF source, as it looks. */
export function PaperPage({ projectId, source, page, caption, children }: Omit<PictureProps, 'id'> & { readonly source: string; readonly page: number }) {
  const { value, error } = useLoaded(() => researchApi.pdf(projectId, source), `${projectId}/${source}`);
  const drawn = value && <Suspense fallback={<p className="research-hint">Opening the page…</p>}><PdfView base64={value} only={page} /></Suspense>;
  return <PictureFrame title={plain(caption) || `${source}, page ${page}`} error={error} isReady={!!value} picture={drawn} large={drawn}
    from={<span>{source}, page {page}</span>}>{children}</PictureFrame>;
}
