import { createContext, memo, useContext, useMemo, type ReactNode } from 'react';
import { parseRichText, richFont, runsOf, type RichNode, type RichRun } from '../../../../shared/richText.ts';
import { FONT_FAMILY } from './fonts.ts';
import './richText.css';

const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const;

/** Draws plain text; a page can supply one that turns parts of the text (citations) into controls. */
const TextRenderer = createContext<(text: string) => ReactNode>((text) => text);

function Run({ run }: { readonly run: RichRun }) {
  const { marks } = run;
  const renderText = useContext(TextRenderer);
  let node: ReactNode = marks.code || marks.link ? run.text : renderText(run.text);
  if (marks.code) node = <code>{node}</code>;
  if (marks.underline) node = <u>{node}</u>;
  if (marks.strike) node = <s>{node}</s>;
  if (marks.italic) node = <em>{node}</em>;
  if (marks.bold) node = <strong>{node}</strong>;
  const font = richFont(marks.font);
  if (font) node = <span style={{ fontFamily: FONT_FAMILY[font] }}>{node}</span>;
  return marks.link ? <a href={marks.link} title={marks.link} target="_blank" rel="noopener noreferrer">{node}</a> : <>{node}</>;
}

// Positions are the only identity these have, and the whole view is rebuilt when the text changes.
const inline = (node: RichNode): ReactNode => {
  const runs = runsOf(node);
  return runs.length ? runs.map((run, index) => <Run key={index} run={run} />) : <br />;
};
const blocks = (nodes: readonly RichNode[] = []): ReactNode => nodes.map((node, index) => <Block key={index} node={node} />);

function Block({ node }: { readonly node: RichNode }) {
  switch (node.type) {
    case 'heading': {
      const Tag = HEADINGS[Math.min(6, Math.max(1, Number(node.attrs?.level))) - 1]!;
      return <Tag>{inline(node)}</Tag>;
    }
    case 'bulletList': return <ul>{blocks(node.content)}</ul>;
    case 'orderedList': return <ol start={Number(node.attrs?.start ?? 1)}>{blocks(node.content)}</ol>;
    case 'listItem': return <li>{blocks(node.content)}</li>;
    case 'taskList': return <ul data-type="taskList">{blocks(node.content)}</ul>;
    case 'taskItem': {
      const done = Boolean(node.attrs?.checked);
      return <li data-checked={done}>
        <label><input type="checkbox" checked={done} disabled aria-label={done ? 'Done' : 'Not done'} /></label><div>{blocks(node.content)}</div>
      </li>;
    }
    case 'blockquote': return typeof node.attrs?.callout === 'string'
      ? <aside className="rich-callout" data-callout={node.attrs.callout}><strong className="rich-callout-title">{String(node.attrs.title)}</strong>{blocks(node.content)}</aside>
      : <blockquote>{blocks(node.content)}</blockquote>;
    case 'codeBlock': return <pre><code>{node.content?.[0]?.text}</code></pre>;
    case 'horizontalRule': return <hr />;
    default: return <p data-indent={Number(node.attrs?.indent) || undefined}>{inline(node)}</p>;
  }
}

interface RichTextViewProps {
  readonly text: string;
  readonly renderText?: (text: string) => ReactNode;
  /** How the text is read, when a page has rules of its own. Must keep its identity. */
  readonly parse?: (text: string) => RichNode;
}

/** Formatted text as React elements (never HTML), looking the same as in the editor. */
export const RichTextView = memo(function RichTextView({ text, renderText, parse = parseRichText }: RichTextViewProps) {
  const doc = useMemo(() => parse(text), [text, parse]);
  const content = <div className="rich-content">{blocks(doc.content)}</div>;
  return renderText ? <TextRenderer value={renderText}>{content}</TextRenderer> : content;
});
