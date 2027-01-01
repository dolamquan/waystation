import { useCallback, type ReactNode } from 'react';
import { CITATION_SPOT, claimAround } from '../../../../shared/evidence.ts';
import { isWebPage, siteOf, splitCitations, type ResearchSource } from '../../../../shared/research.ts';
import { MATH_MARK, type MathPart } from '../../../../shared/researchText.ts';
import { parseResearchText } from '../../../../shared/researchNote.ts';
import { splitWikilinks } from '../../../../shared/vaults.ts';
import { Icon } from '../Icon.tsx';
import { RichTextView } from '../richText/RichTextView.tsx';
import { Equation } from './Equation.tsx';

/** A clicked citation: where it points, and what it is there to support. */
export interface Citation {
  readonly source: string;
  readonly page?: number;
  /** The words the agent says it relied on. */
  readonly quote?: string;
  readonly claim: string;
  readonly anchor: HTMLElement;
}

/** The text a citation stands in, with every citation in it replaced by a marker. */
function textOf(range: Range): string {
  const copy = range.cloneContents();
  copy.querySelectorAll('.research-cite').forEach((item) => item.replaceWith(CITATION_SPOT));
  return copy.textContent ?? '';
}

function claimOf(anchor: HTMLElement): string {
  const cell = anchor.closest<HTMLTableCellElement>('td, th');
  const row = cell?.closest('tr');
  if (cell && row) {
    // A cell says little by itself: its row and column name what it is about.
    const heading = cell.closest('table')?.tHead?.rows[0]?.cells[cell.cellIndex];
    return [...(heading && heading !== cell ? [heading] : []), ...row.cells].map((item) => { const range = document.createRange(); range.selectNodeContents(item); return textOf(range).replaceAll(CITATION_SPOT, ' '); }).join(' ');
  }
  const block = anchor.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote') ?? anchor.parentElement!;
  const before = document.createRange();
  before.selectNodeContents(block); before.setEndBefore(anchor);
  const after = document.createRange();
  after.selectNodeContents(block); after.setStartAfter(anchor);
  return claimAround(textOf(before), textOf(after));
}

type Props = {
  readonly text: string;
  /** The equations that `MATH_MARK` markers in the text stand for. */
  readonly math?: readonly MathPart[];
  /** The quotes that markers in citations stand for. */
  readonly quotes?: readonly string[];
  readonly sources: readonly ResearchSource[];
  /** Must keep its identity between renders, or every open text is drawn again on each refresh. */
  readonly onCite: (citation: Citation) => void;
  /** Opens what a `[[link]]` names. Its identity matters too. */
  readonly onLink: (target: string, page?: number) => void;
};

/** Formatted text whose `[S1 p.4]` citations show the evidence behind them, and whose `[[links]]` open. */
export function CitedText({ text, math, quotes, sources, onCite, onLink }: Props) {
  const renderText = useCallback((plain: string): ReactNode => {
    // Splitting on the marker's number leaves text at even places and equation numbers at odd ones.
    const withMath = (value: string, key: number): ReactNode => value.split(MATH_MARK).map((part, index) => {
      if (index % 2 === 0) return part;
      const equation = math?.[Number(part)];
      return equation && <Equation key={`${key}-${index}`} tex={equation.tex} display={equation.display} />;
    });
    const withLinks = (value: string, key: number): ReactNode => splitWikilinks(value).map((part, index) => (part.target
      ? <button key={`${key}-w${index}`} type="button" className="research-wiki" title={`Open ${part.target}${part.page ? `, page ${part.page}` : ''}`} onClick={() => onLink(part.target!, part.page)}>
        <Icon name={/\.pdf$/i.test(part.target) ? 'book' : 'file'} size={12} />{part.text}{part.page ? ` p.${part.page}` : ''}</button>
      : withMath(part.text, key * 1000 + index)));
    return splitCitations(plain).map((part, index) => {
      if (!part.source) return withLinks(part.text, index);
      const source = sources.find((item) => item.id === part.source);
      if (!source) return <span key={index} className="research-cite research-cite-missing" title="This source is not in the project">{part.text}</span>;
      return <button key={index} type="button" className="research-cite" data-web={isWebPage(source) || undefined} title={[source.title, isWebPage(source) && siteOf(source.url)].filter(Boolean).join(' · ')} aria-haspopup="dialog" aria-label={`Show evidence from ${source.title}${part.page ? `, page ${part.page}` : ''}`}
        onClick={(event) => onCite({ source: source.id, page: part.page, quote: part.quote === undefined ? undefined : quotes?.[part.quote], claim: claimOf(event.currentTarget), anchor: event.currentTarget })}>{part.text.slice(1, -1)}</button>;
    });
  }, [math, quotes, sources, onCite, onLink]);
  return <RichTextView text={text} renderText={renderText} parse={parseResearchText} />;
}
