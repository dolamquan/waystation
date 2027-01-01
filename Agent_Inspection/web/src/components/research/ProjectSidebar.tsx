import { useEffect, useState } from 'react';
import { siteOf, type ResearchNoteSummary, type ResearchSource } from '../../../../shared/research.ts';
import type { LibraryHit } from '../../../../shared/vaults.ts';
import { Icon } from '../Icon.tsx';
import { LibrarySearch } from './LibrarySearch.tsx';

type Props = {
  readonly projectId: string;
  readonly hasVault: boolean;
  readonly onOpenHit: (hit: LibraryHit) => void;
  readonly sources: readonly ResearchSource[];
  /** Pages the agent opened on the web. */
  readonly webPages?: readonly ResearchSource[];
  readonly notes: readonly ResearchNoteSummary[];
  readonly openSource?: string;
  readonly openNote?: string;
  readonly selected: ReadonlySet<string>;
  readonly onToggle: (sourceId: string) => void;
  readonly onOpenSource: (id: string) => void;
  readonly onOpenNote: (id: string) => void;
  readonly onAddSource: () => void;
  readonly onNewNote: () => void;
};

const detailsOf = (source: ResearchSource): string =>
  [source.authors, source.year, source.pages ? `${source.pages} pages` : source.googleDoc ? 'Google document' : source.kind === 'web' ? 'Web page' : 'Text'].filter(Boolean).join(' · ');

/** The project's shelf. Ticked sources are what the next question or task is about. */
export function ProjectSidebar({ projectId, hasVault, onOpenHit, sources, webPages = [], notes, openSource, openNote, selected, onToggle, onOpenSource, onOpenNote, onAddSource, onNewNote }: Props) {
  const isPageOpen = webPages.some((page) => page.id === openSource);
  const [showsPages, setShowsPages] = useState(isPageOpen);
  useEffect(() => { if (isPageOpen) setShowsPages(true); }, [isPageOpen]);
  return <div className="research-shelf"><LibrarySearch projectId={projectId} hasVault={hasVault} onOpen={onOpenHit}>
    <section aria-label="Sources">
      <header><h2>Sources <span>{sources.length}</span></h2><button className="icon-btn" onClick={onAddSource} aria-label="Add a source" title="Add a source"><Icon name="plus" size={15} /></button></header>
      {sources.length === 0 && <button className="research-shelf-empty" onClick={onAddSource}>Add a paper, page or file</button>}
      <ul>
        {sources.map((source) => <li key={source.id} className={openSource === source.id ? 'research-item research-item-on' : 'research-item'}>
          <input type="checkbox" checked={selected.has(source.id)} onChange={() => onToggle(source.id)} aria-label={`Ask about ${source.title}`} title="Ask about this source" />
          <button onClick={() => onOpenSource(source.id)}>
            <strong><code>{source.id}</code> {source.title}</strong><small>{detailsOf(source)}</small>
          </button>
        </li>)}
      </ul>
    </section>
    <section aria-label="Notes">
      <header><h2>Notes <span>{notes.length}</span></h2><button className="icon-btn" onClick={onNewNote} aria-label="New note" title="New note"><Icon name="plus" size={15} /></button></header>
      {notes.length === 0 && <button className="research-shelf-empty" onClick={onNewNote}>Write the first note</button>}
      <ul>
        {notes.map((note) => <li key={note.id} className={openNote === note.id ? 'research-item research-item-on' : 'research-item'}>
          <button onClick={() => onOpenNote(note.id)}><strong>{note.title}</strong><small>{note.excerpt || 'Empty note'}</small></button>
        </li>)}
      </ul>
    </section>
    {webPages.length > 0 && <details className="research-web-pages" open={showsPages} onToggle={(event) => setShowsPages(event.currentTarget.open)}>
      <summary><h2>Web pages <span>{webPages.length}</span></h2></summary>
      <ul>
        {webPages.toReversed().map((page) => <li key={page.id} className={openSource === page.id ? 'research-item research-item-on' : 'research-item'}>
          <button onClick={() => onOpenSource(page.id)}><strong><code>{page.id}</code> {page.title}</strong><small>{siteOf(page.url)}</small></button>
        </li>)}
      </ul>
    </details>}
  </LibrarySearch></div>;
}
