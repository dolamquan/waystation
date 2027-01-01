import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import type { ResearchNote } from '../../../../shared/research.ts';
import { noteParts, wordCount } from '../../../../shared/researchNote.ts';
import { EditableName } from '../consoles/EditableName.tsx';

const HEADINGS = '.research-note-text :is(h1, h2, h3)';
const MINUTE_MS = 60_000;
const WORDS_PER_MINUTE = 220;

function editedWhen(at: number): string {
  const minutes = Math.round((Date.now() - at) / MINUTE_MS);
  if (minutes < 1) return 'Edited just now';
  if (minutes < 60) return `Edited ${minutes} min ago`;
  const day = new Date(at);
  return day.toDateString() === new Date().toDateString() ? `Edited today at ${day.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : `Edited ${day.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}`;
}

type PageProps = {
  readonly note: ResearchNote;
  readonly content: string;
  /** Where the file is, when it is in a vault. */
  readonly folder?: string;
  readonly onRename: (title: string) => void;
  readonly children: ReactNode;
};

/** The top of a note, laid out like a document: its title, a line of details and its properties. The text comes below. */
export function NotePage({ note, content, folder, onRename, children }: PageProps) {
  const { properties, body } = noteParts(content);
  const words = wordCount(body);
  return <div className="research-page-sheet">
    <EditableName value={note.title} label="note" className="research-note-title" onRename={onRename} />
    <p className="research-note-meta"><span>{editedWhen(note.updatedAt)}</span><span>{words} {words === 1 ? 'word' : 'words'}{words > WORDS_PER_MINUTE ? `, ${Math.round(words / WORDS_PER_MINUTE)} min read` : ''}</span>{folder && <span title={`${folder}/${note.id}.md`}>In vault: {folder}</span>}</p>
    {properties.length > 0 && <dl className="research-properties">{properties.map((item) => <div key={item.name}><dt>{item.name}</dt><dd>{item.value}</dd></div>)}</dl>}
    <div className="research-note-text">{children}</div>
  </div>;
}

/** The headings of the note on screen. Choosing one scrolls to it. */
export function NoteContents({ body }: { readonly body: RefObject<HTMLElement | null> }) {
  const [headings, setHeadings] = useState<readonly { readonly text: string; readonly level: number; readonly element: Element }[]>([]);
  useEffect(() => { setHeadings([...body.current?.querySelectorAll(HEADINGS) ?? []].map((element) => ({ text: element.textContent ?? '', level: Number(element.tagName[1]), element })).filter((heading) => heading.text.trim())); }, [body]);
  return <>{headings.map((heading, index) => <button key={index} type="button" data-level={heading.level} onClick={() => heading.element.scrollIntoView({ block: 'start' })}>{heading.text}</button>)}</>;
}
