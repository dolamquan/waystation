import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../Icon.tsx';
import { Modal } from '../Modal.tsx';
import { messageOf, researchApi } from './researchApi.ts';

const FRAME_URL = '/research-visual';
const MIN_HEIGHT = 80;
const MAX_HEIGHT = 900;
const START_HEIGHT = 240;

/** The names a visual uses for colours, and where Waystation's theme keeps them. */
const COLOURS = { bg: '--panel', panel: '--panel-2', text: '--text', muted: '--muted', line: '--line-strong' } as const;
const SERIES = { dark: ['#5cc98b', '#6ea8fe', '#f0b35a', '#c792ea', '#f2777a'], light: ['#15803d', '#1d5fc4', '#a85b00', '#7c3aad', '#c02b35'] } as const;

/** Page defaults, so a visual matches the theme without knowing it. */
function preludeOf(): string {
  const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  const style = getComputedStyle(document.querySelector('.tower') ?? document.documentElement);
  const named = Object.entries(COLOURS).map(([name, token]) => `--${name}:${style.getPropertyValue(token).trim()}`);
  const series = SERIES[theme].map((colour, index) => `--c${index + 1}:${colour}`);
  return `<meta charset="utf-8"><style>:root{color-scheme:${theme};${[...named, ...series].join(';')}}
*{box-sizing:border-box}body{margin:0;padding:12px;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,sans-serif}svg,canvas{max-width:100%}</style>`;
}

/** The agent's page in a frame that has no network, storage or access to Waystation. */
function VisualFrame({ html, title, fill }: { readonly html: string; readonly title: string; readonly fill?: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(START_HEIGHT);
  const [scriptError, setScriptError] = useState('');
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const target = frame.current?.contentWindow;
      if (!target || event.source !== target) return;
      const data = event.data as { visual?: unknown; height?: unknown; message?: unknown } | null;
      // The sandbox gives the frame no origin to name, so '*' is the only address; only its own page is in there.
      if (data?.visual === 'ready') target.postMessage({ html: preludeOf() + html }, '*');
      if (data?.visual === 'error') setScriptError(String(data.message).slice(0, 300));
      if (data?.visual === 'height' && typeof data.height === 'number' && Number.isFinite(data.height)) setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, data.height)));
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [html]);
  return <>{scriptError && <p className="research-visual-error" role="alert">Part of this visual failed. Ask the agent to fix it: {scriptError}</p>}
    <iframe ref={frame} src={FRAME_URL} sandbox="allow-scripts" referrerPolicy="no-referrer" title={title} style={fill ? undefined : { height }} /></>;
}

type Props = { readonly projectId: string; readonly id: string; readonly caption: string; /** The caption with its citations. */ readonly children?: ReactNode };

/** A chart, diagram or interactive model the agent made, with a larger view. */
export function Visual({ projectId, id, caption, children }: Props) {
  const [html, setHtml] = useState<string>();
  const [error, setError] = useState('');
  const [isLarge, setIsLarge] = useState(false);
  const title = caption || id;
  useEffect(() => {
    let active = true;
    researchApi.visual(projectId, id).then((next) => { if (active) { setHtml(next); setError(''); } }, (cause: unknown) => { if (active) setError(messageOf(cause)); });
    return () => { active = false; };
  }, [projectId, id]);
  return <figure className="research-visual">
    {error ? <p className="research-hint" role="alert">{error}</p> : html === undefined ? <p className="research-hint">Opening the visual…</p> : <VisualFrame key={html} html={html} title={title} />}
    <figcaption><div>{children}</div>
      {html !== undefined && <button className="icon-btn" onClick={() => setIsLarge(true)} aria-label={`Enlarge ${title}`} title="Enlarge"><Icon name="expand" size={14} /></button>}</figcaption>
    {isLarge && html !== undefined && <Modal title={title.replace(/\s*\[[SW]\d+[^\]]*\]/g, '')} className="research-visual-large" onClose={() => setIsLarge(false)}><VisualFrame html={html} title={title} fill /></Modal>}
  </figure>;
}
