import { Slice } from '@tiptap/pm/model';
import { EditorContent, useEditor, type Editor, type Extensions, type JSONContent } from '@tiptap/react';
import { useEffect, useRef } from 'react';
import { parseRichText, serializeRichText, type RichNode } from '../../../../shared/richText.ts';
import { richTextExtensions } from './extensions.ts';
import './richText.css';

/** How saved text and the editor's document are turned into each other. */
export interface TextFormat {
  readonly parse: (text: string) => RichNode;
  readonly serialize: (doc: RichNode) => string;
  /** What the format adds to the editor. */
  readonly extensions: Extensions;
}
const RICH_TEXT: TextFormat = { parse: parseRichText, serialize: serializeRichText, extensions: [] };

export interface RichTextEditorProps {
  /** Markdown; see shared/richText.ts. */
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly label: string;
  readonly placeholder?: string;
  readonly maxLength: number;
  /** Told when a change is refused because it would go past maxLength. */
  readonly onLimit?: () => void;
  /** Where the person clicked to start editing (viewport pixels); the end of the text otherwise. */
  readonly startAt?: { readonly x: number; readonly y: number };
  /** Hands out the live editor for a toolbar, and undefined when it closes. */
  readonly onEditor?: (editor: Editor | undefined) => void;
  /** For text with rules of its own. Read once, when the editor opens. */
  readonly format?: TextFormat;
}

/** The formatting editor. It starts focused; the text is reported as Markdown on every change. */
export function RichTextEditor({ value, onChange, label, placeholder, maxLength, onLimit, startAt, onEditor, format = RICH_TEXT }: RichTextEditorProps) {
  /** The same document in the editor's own (mutable) type. */
  const contentOf = (text: string): JSONContent => format.parse(text) as JSONContent;
  const callbacks = useRef({ onChange, onLimit, onEditor });
  useEffect(() => { callbacks.current = { onChange, onLimit, onEditor }; });
  /** The text as the editor last knew it, to tell someone else's change from our own coming back. */
  const known = useRef(value);
  const editor = useEditor({
    extensions: [...richTextExtensions(maxLength, () => callbacks.current.onLimit?.(), format.serialize), ...format.extensions],
    content: contentOf(value),
    editorProps: {
      attributes: { role: 'textbox', 'aria-multiline': 'true', 'aria-label': label, class: 'rich-content', spellcheck: 'true' },
      clipboardTextParser: (text, _context, _plain, view) => Slice.maxOpen(view.state.schema.nodeFromJSON(format.parse(text)).content),
      clipboardTextSerializer: (slice) => slice.content.textBetween(0, slice.content.size, '\n', '\n'),
    },
    onUpdate: ({ editor: current }) => {
      known.current = format.serialize(current.getJSON() as RichNode);
      callbacks.current.onChange(known.current);
    },
  });
  useEffect(() => {
    const at = startAt && editor.view.posAtCoords({ left: startAt.x, top: startAt.y });
    editor.commands.focus(at ? at.pos : 'end', { scrollIntoView: false });
    callbacks.current.onEditor?.(editor);
    return () => callbacks.current.onEditor?.(undefined);
    // Only when the editor opens: later clicks move the caret by themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);
  useEffect(() => {
    if (value === known.current) return;
    known.current = value;
    editor.commands.setContent(contentOf(value), { emitUpdate: false });
    // `format` is fixed while the editor is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, value]);
  return <EditorContent editor={editor} className="rich-editor" data-placeholder={value ? undefined : placeholder} />;
}
