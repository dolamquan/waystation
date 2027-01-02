import { Extension, mergeAttributes, Node, type Editor, type Extensions, type JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { useState } from 'react';
import { EMBED, INLINE_MATH, linkParts } from '../../../../shared/researchNote.ts';
import { writeTable, type ResearchSegment } from '../../../../shared/researchText.ts';
import { Icon } from '../Icon.tsx';
import { Equation } from './Equation.tsx';
import { useNoteLinks } from './noteContext.ts';
import { ResearchText } from './ResearchText.tsx';
import { TableGrid } from './TableGrid.tsx';

/** What a note in the Research tab can hold beyond ordinary formatted text (see shared/researchNote.ts). */

type Kind = Exclude<ResearchSegment['kind'], 'text' | 'code'>;
const NAMES: Readonly<Record<Kind, string>> = { table: 'Table', math: 'Equation', visual: 'Visual', image: 'Picture', document: 'Google Doc' };
const texIn = (source: string): string => source.trim().replace(/^(\$\$|\\\[|\\\(|\$)/, '').replace(/(\$\$|\\\]|\\\)|\$)$/, '').trim();

function EmbedView({ node, updateAttributes, deleteNode, selected }: NodeViewProps) {
  const links = useNoteLinks();
  const kind = node.attrs.kind as Kind;
  const source = String(node.attrs.source);
  const [isOpen, setIsOpen] = useState(node.attrs.isNew === true);
  return <NodeViewWrapper className="research-embed" data-selected={selected || undefined} data-kind={kind}>
    <div className="research-embed-bar" contentEditable={false}><span data-drag-handle>{NAMES[kind]}</span>
      {(kind === 'table' || kind === 'math') && <button type="button" className="btn btn-small" aria-expanded={isOpen} onClick={() => setIsOpen((open) => !open)}>{isOpen ? 'Close' : 'Edit'} {NAMES[kind].toLowerCase()}</button>}
      <button type="button" className="icon-btn" aria-label={`Remove ${NAMES[kind].toLowerCase()}`} title="Remove" onClick={() => deleteNode()}><Icon name="trash" size={13} /></button>
    </div>
    {isOpen && kind === 'table' ? <TableGrid source={source} onChange={(next) => updateAttributes({ source: next })} />
      : <ResearchText text={source} {...links} />}
    {isOpen && kind === 'math' && <textarea className="text-input" aria-label="LaTeX" rows={3} autoFocus defaultValue={texIn(source)}
      onChange={(event) => updateAttributes({ source: `$$\n${event.target.value.replace(/\n\s*\n/g, '\n').trim() || '\\;'}\n$$` })} />}
  </NodeViewWrapper>;
}

const Embed = Node.create({
  name: EMBED, group: 'block', atom: true, selectable: true, draggable: true,
  addAttributes() { return { source: { default: '' }, kind: { default: 'table' }, isNew: { default: false } }; },
  parseHTML() { return [{ tag: 'div[data-research-embed]', getAttrs: (element) => ({ source: element.getAttribute('data-research-embed'), kind: element.getAttribute('data-kind') }) }]; },
  renderHTML({ node }) { return ['div', { 'data-research-embed': node.attrs.source, 'data-kind': node.attrs.kind }]; },
  addNodeView() { return ReactNodeViewRenderer(EmbedView); },
});

const MathView = ({ node, selected }: NodeViewProps) => <NodeViewWrapper as="span" className="research-inline-math" data-selected={selected || undefined} title={String(node.attrs.source)}><Equation tex={texIn(String(node.attrs.source))} /></NodeViewWrapper>;

const InlineMath = Node.create({
  name: INLINE_MATH, group: 'inline', inline: true, atom: true, selectable: true,
  addAttributes() { return { source: { default: '' } }; },
  parseHTML() { return [{ tag: 'span[data-research-math]', getAttrs: (element) => ({ source: element.getAttribute('data-research-math') }) }]; },
  renderHTML({ node, HTMLAttributes }) { return ['span', mergeAttributes(HTMLAttributes, { 'data-research-math': node.attrs.source }), String(node.attrs.source)]; },
  renderText({ node }) { return String(node.attrs.source); },
  addNodeView() { return ReactNodeViewRenderer(MathView, { as: 'span' }); },
});

function chipsIn(doc: ProseMirrorNode): DecorationSet {
  const found: Decoration[] = [];
  doc.descendants((node, at) => {
    if (node.type.name === 'codeBlock') return false;
    const callout = node.type.name === 'blockquote' && /^\[!([a-z]{2,20})\]/i.exec(node.textContent)?.[1];
    if (callout) found.push(Decoration.node(at, at + node.nodeSize, { class: 'rich-callout', 'data-callout': callout.toLowerCase() }));
    if (node.isText && !node.marks.some((mark) => mark.type.name === 'code')) {
      for (const part of linkParts(node.text ?? '')) found.push(Decoration.inline(at + part.from, at + part.from + part.text.length, { class: part.kind === 'cite' ? 'research-cite' : 'research-wiki' }));
    }
    return true;
  });
  return DecorationSet.create(doc, found);
}

/** Citations, links and callouts look the same as while reading, but stay ordinary text to edit. */
const Chips = Extension.create({
  name: 'researchChips',
  addProseMirrorPlugins() {
    const key = new PluginKey<DecorationSet>('researchChips');
    return [new Plugin({
      key,
      state: { init: (_, { doc }) => chipsIn(doc), apply: (tr, current) => (tr.docChanged ? chipsIn(tr.doc) : current) },
      props: { decorations(state) { return key.getState(state); } },
    })];
  },
});

export const NOTE_EXTENSIONS: Extensions = [Embed, InlineMath, Chips];

/** Puts a block below the one the caret is in (or in place of an empty line), never into the middle of a sentence. */
function insertBelow(editor: Editor, block: JSONContent, select?: { readonly from: number; readonly to: number }): void {
  const { $from } = editor.state.selection;
  const isEmptyLine = $from.depth === 1 && $from.parent.type.name === 'paragraph' && !$from.parent.content.size;
  const at = $from.depth ? { from: isEmptyLine ? $from.before(1) : $from.after(1), to: $from.after(1) } : { from: $from.pos, to: $from.pos };
  const isLast = at.to >= editor.state.doc.content.size;
  const chain = editor.chain().insertContentAt(at, isLast ? [block, { type: 'paragraph' }] : [block]);
  if (select) chain.setTextSelection({ from: at.from + select.from, to: at.from + select.to }).focus();
  chain.run();
}
const insert = (editor: Editor, kind: Kind, source: string): void => insertBelow(editor, { type: EMBED, attrs: { kind, source, isNew: true } });
const CALLOUT_MARK = '[!note] ', CALLOUT_TITLE = 'Title';
/** With the title selected, ready to be typed over: inside the quote (1) and its first line (1), after the mark. */
const insertCallout = (editor: Editor): void => insertBelow(editor, { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: CALLOUT_MARK + CALLOUT_TITLE }] }] },
  { from: 2 + CALLOUT_MARK.length, to: 2 + CALLOUT_MARK.length + CALLOUT_TITLE.length });

/** The extra buttons of a note's toolbar. */
export function InsertTools({ editor }: { readonly editor: Editor }) {
  const hold = (event: { preventDefault: () => void }) => event.preventDefault();
  return <div className="research-insert" role="group" aria-label="Insert">
    <button type="button" onMouseDown={hold} onClick={() => insert(editor, 'table', writeTable([['Column 1', 'Column 2'], ['', ''], ['', '']]))}>Table</button>
    <button type="button" onMouseDown={hold} onClick={() => insert(editor, 'math', '$$\nE = mc^2\n$$')}>Equation</button>
    <button type="button" onMouseDown={hold} onClick={() => insertCallout(editor)}>Callout</button>
  </div>;
}
