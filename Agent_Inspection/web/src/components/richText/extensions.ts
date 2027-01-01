import { Extension, Mark, type Editor, type Extensions } from '@tiptap/core';
import { Code } from '@tiptap/extension-code';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { StarterKit } from '@tiptap/starter-kit';
import { MAX_INDENT, richFont, safeHref, serializeRichText, type RichNode } from '../../../../shared/richText.ts';
import { FONT_FAMILY } from './fonts.ts';

const listItemAt = (editor: Editor): 'listItem' | 'taskItem' | undefined =>
  editor.isActive('taskItem') ? 'taskItem' : editor.isActive('listItem') ? 'listItem' : undefined;

/** Indents (+1) or outdents (-1): list items change level, paragraphs move in or out. Returns whether anything changed. */
export function shiftIndent(editor: Editor, by: 1 | -1): boolean {
  const item = listItemAt(editor);
  if (item) return by > 0 ? editor.commands.sinkListItem(item) : editor.commands.liftListItem(item);
  return editor.commands.command(({ tr, state, dispatch }) => {
    const targets: { readonly pos: number; readonly indent: number }[] = [];
    state.doc.nodesBetween(state.selection.from, state.selection.to, (node, pos) => {
      if (node.type.name !== 'paragraph') return;
      const current = Number(node.attrs.indent) || 0;
      const indent = Math.min(MAX_INDENT, Math.max(0, current + by));
      if (indent !== current) targets.push({ pos, indent });
    });
    if (dispatch) for (const { pos, indent } of targets) tr.setNodeAttribute(pos, 'indent', indent);
    return targets.length > 0;
  });
}

export const clearFormatting = (editor: Editor): boolean =>
  editor.chain().focus(undefined, { scrollIntoView: false }).unsetAllMarks().clearNodes().updateAttributes('paragraph', { indent: 0 }).run();

const Indent = Extension.create({
  name: 'indent',
  // Ahead of the list extensions, whose own Tab handling lets the key leave the editor when nothing can move.
  priority: 1000,
  addGlobalAttributes() {
    return [{ types: ['paragraph'], attributes: { indent: {
      default: 0,
      parseHTML: (element) => Math.min(MAX_INDENT, Math.max(0, Number(element.dataset.indent) || 0)),
      renderHTML: (attributes) => (attributes.indent ? { 'data-indent': attributes.indent } : {}),
    } } }];
  },
  addKeyboardShortcuts() {
    const shift = (by: 1 | -1) => () => {
      if (this.editor.isActive('codeBlock')) return by > 0 ? this.editor.commands.insertContent('\t') : true;
      shiftIndent(this.editor, by);
      return true;
    };
    return {
      Tab: shift(1), 'Shift-Tab': shift(-1), 'Mod-]': shift(1), 'Mod-[': shift(-1),
      Backspace: () => {
        const { empty, $from } = this.editor.state.selection;
        return empty && $from.parentOffset === 0 && $from.parent.attrs.indent > 0 && shiftIndent(this.editor, -1);
      },
      'Mod-\\': () => clearFormatting(this.editor),
    };
  },
});

/** Text in another font than the rest of the note. */
const Font = Mark.create({
  name: 'font',
  addAttributes() { return { face: { default: null, rendered: false } }; },
  parseHTML() {
    const known = (value: string | null) => { const face = richFont(value); return face ? { face } : false; };
    return [{ tag: 'font[face]', getAttrs: (element) => known(element.getAttribute('face')) }, { tag: 'span[data-font]', getAttrs: (element) => known(element.getAttribute('data-font')) }];
  },
  renderHTML({ mark }) {
    const face = richFont(mark.attrs.face);
    return ['span', face ? { 'data-font': face, style: `font-family: ${FONT_FAMILY[face]}` } : {}, 0];
  },
});

type Serialize = (doc: RichNode) => string;

/** Refuses a change that would take the saved text past its limit, as a text box's maxLength does. */
const lengthLimit = (max: number, onLimit: () => void, serialize: Serialize) => Extension.create({
  name: 'lengthLimit',
  addProseMirrorPlugins() {
    const savedLength = (doc: ProseMirrorNode): number => serialize(doc.toJSON() as RichNode).length;
    return [new Plugin({
      key: new PluginKey('lengthLimit'),
      filterTransaction: (tr, state) => {
        // The board's own text (undo, another window) always replaces what is here; see setContent in RichTextEditor.
        if (!tr.docChanged || tr.getMeta('preventUpdate')) return true;
        // Measured as saved: bold or an indent adds characters without making the document itself any longer.
        const length = savedLength(tr.doc);
        if (length <= max || length <= savedLength(state.doc)) return true;
        onLimit();
        return false;
      },
    })];
  },
});

export const richTextExtensions = (max: number, onLimit: () => void, serialize: Serialize = serializeRichText): Extensions => [
  StarterKit.configure({ code: false, trailingNode: false, link: { openOnClick: false, defaultProtocol: 'https', isAllowedUri: (href) => safeHref(href) } }),
  // Code may also be bold or a link, as in Markdown.
  Code.extend({ excludes: '' }),
  Font, TaskList, TaskItem.configure({ nested: true }), Indent, lengthLimit(max, onLimit, serialize),
];
