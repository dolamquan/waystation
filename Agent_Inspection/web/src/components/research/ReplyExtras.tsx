import { useMemo, useState } from 'react';
import { EVIDENCE_MARK, takeQuotes } from '../../../../shared/evidence.ts';
import { linksIn, siteOf, splitCitations, type ResearchSnapshot, type ResearchSource } from '../../../../shared/research.ts';
import { Icon } from '../Icon.tsx';
import { messageOf, researchApi, type NewSourceInput } from './researchApi.ts';

type Props = {
  readonly text: string;
  readonly snapshot: ResearchSnapshot;
  readonly onOpenSource: (id: string) => void;
  readonly onOpenNote: (id: string) => void;
  readonly onChanged: () => Promise<void>;
  readonly onError: (message: string) => void;
};

const TITLE_CHARS = 80;
const withoutVersion = (url: string): string => url.replace(/arxiv\.org\/pdf\//, 'arxiv.org/abs/').replace(/v\d+$/, '');

/** The web pages a reply cites, in the order it cites them. */
function citedPages(text: string, pages: readonly ResearchSource[]): ResearchSource[] {
  const ids = [...new Set(splitCitations(takeQuotes(text).text).map((part) => part.source))];
  return ids.flatMap((id) => pages.find((page) => page.id === id) ?? []);
}

/** A name for a note made of a reply: its first words. */
function titleOf(text: string): string {
  const line = text.split('\n').filter((part) => !/^\s*!\[.*\]\(.*\)\s*$/.test(part)).map((part) => part.replace(/\[[^\]]*\]|[#*_>`|]/g, '').replace(/\s+([.,;:!?])/g, '$1').trim()).find(Boolean) ?? 'Answer';
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS).replace(/\s\S*$/, '')}…` : line;
}

/** Below a reply: the web pages it rests on, other links in it, and what can be done with it. */
export function ReplyExtras({ text, snapshot, onOpenSource, onOpenNote, onChanged, onError }: Props) {
  const { project } = snapshot;
  const [adding, setAdding] = useState<string>();
  const [isCopied, setIsCopied] = useState(false);
  const pages = useMemo(() => citedPages(text, project.webPages ?? []), [text, project.webPages]);
  const sourceOf = (url: string | undefined) => project.sources.find((source) => source.url && url && withoutVersion(source.url) === withoutVersion(url));
  const links = useMemo(() => linksIn(text), [text]).filter((link) => !sourceOf(link) && !pages.some((page) => page.url && withoutVersion(page.url) === withoutVersion(link)));
  /** Without the words behind each citation: they are for checking, not for reading. */
  const clean = () => takeQuotes(text).text.replace(EVIDENCE_MARK, '');

  const add = async (input: NewSourceInput, key: string) => {
    setAdding(key); onError('');
    try { await researchApi.addSource(project.id, input); await onChanged(); }
    catch (cause) { onError(messageOf(cause)); }
    finally { setAdding(undefined); }
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(clean()); setIsCopied(true); setTimeout(() => setIsCopied(false), 1500); }
    catch { onError('The browser did not allow copying. Select the text and copy it yourself.'); }
  };
  const saveNote = async () => {
    try {
      const title = titleOf(text);
      const note = await researchApi.createNote(project.id, title, `# ${title}\n\n${clean()}\n`);
      await onChanged(); onOpenNote(note.id);
    } catch (cause) { onError(messageOf(cause)); }
  };

  return <div className="research-extras">
    {pages.length > 0 && <ul className="research-pages" aria-label="Web pages this answer cites">
      {pages.map((page) => {
        const source = sourceOf(page.url);
        return <li key={page.id}>
          <button type="button" className="research-page-link" onClick={() => onOpenSource(page.id)} title="Open the text as it was read"><code>{page.id}</code><span><strong>{page.title}</strong><small>{siteOf(page.url)}</small></span></button>
          <a className="icon-btn" href={page.url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${page.title} on the web`} title="Open the web page"><Icon name="external" size={13} /></a>
          {source ? <span className="research-hint">{source.id}</span>
            : <button type="button" className="icon-btn" disabled={!!adding} onClick={() => void add({ webPage: page.id }, page.id)} aria-label={`Add ${page.title} as a source`} title="Add as a source"><Icon name="plus" size={14} /></button>}
        </li>;
      })}
    </ul>}
    {links.length > 0 && <ul className="research-links" aria-label="Links to add as sources">
      {links.map((link) => <li key={link}><button type="button" disabled={!!adding} onClick={() => void add({ url: link }, link)} title={`Add ${link} as a source`}>
        <Icon name="plus" size={12} /><span>{adding === link ? 'Adding…' : link.replace(/^https?:\/\/(www\.)?/, '')}</span></button></li>)}
    </ul>}
    <div className="research-reply-tools">
      <button type="button" onClick={() => void copy()}><Icon name="copy" size={13} />{isCopied ? 'Copied' : 'Copy'}</button>
      <button type="button" onClick={() => void saveNote()}><Icon name="file" size={13} />Save as note</button>
    </div>
  </div>;
}
