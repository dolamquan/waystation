import { memo, useMemo } from 'react';
import { EVIDENCE_MARK, takeQuotes } from '../../../../shared/evidence.ts';
import { researchBlocks, type Cell } from '../../../../shared/researchText.ts';
import { CitedText } from './CitedText.tsx';
import type { NoteLinks } from './noteContext.ts';
import { DocCard } from './DocCard.tsx';
import { Equation } from './Equation.tsx';
import { PaperPage, Picture } from './Picture.tsx';
import { Visual } from './Visual.tsx';

type Props = NoteLinks & { readonly text: string };

/** A reply or a note: formatted text with citations, tables, equations and the agent's visuals. */
export const ResearchText = memo(function ResearchText({ text, projectId, sources, onCite, onLink }: Props) {
  const { blocks, quotes } = useMemo(() => { const taken = takeQuotes(text); return { blocks: researchBlocks(taken.text), quotes: taken.quotes }; }, [text]);
  const cell = (value: Cell) => <CitedText text={value.text} math={value.math} quotes={quotes} sources={sources} onCite={onCite} onLink={onLink} />;
  const caption = (value: string) => value && <CitedText text={value} quotes={quotes} sources={sources} onCite={onCite} onLink={onLink} />;
  return <div className="research-text">{blocks.map((block, index) => {
    switch (block.kind) {
      case 'math': return <Equation key={index} tex={block.tex} display />;
      case 'visual': return <Visual key={`${index}-${block.id}`} projectId={projectId} id={block.id} caption={block.caption.replace(EVIDENCE_MARK, '')}>{caption(block.caption)}</Visual>;
      case 'image': return <Picture key={`${index}-${block.id}`} projectId={projectId} id={block.id} caption={block.caption.replace(EVIDENCE_MARK, '')}>{caption(block.caption)}</Picture>;
      case 'figure': return <PaperPage key={`${index}-${block.source}-${block.page}`} projectId={projectId} source={block.source} page={block.page} caption={block.caption.replace(EVIDENCE_MARK, '')}>{caption(block.caption)}</PaperPage>;
      case 'document': return <DocCard key={`${index}-${block.source}`} projectId={projectId} source={block.source} />;
      case 'table': return <div key={index} className="research-table" role="region" aria-label="Table" tabIndex={0}><table>
        <thead><tr>{block.head.map((value, column) => <th key={column} scope="col">{cell(value)}</th>)}</tr></thead>
        <tbody>{block.rows.map((row, at) => <tr key={at}>{row.map((value, column) => <td key={column}>{cell(value)}</td>)}</tr>)}</tbody>
      </table></div>;
      default: return <CitedText key={index} text={block.text} math={block.math} quotes={quotes} sources={sources} onCite={onCite} onLink={onLink} />;
    }
  })}</div>;
});
