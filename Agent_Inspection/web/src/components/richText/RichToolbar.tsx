import { useEditorState, type Editor } from '@tiptap/react';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { RICH_FONTS, richFont, safeHref } from '../../../../shared/richText.ts';
import { Icon, type IconName } from '../Icon.tsx';
import { clearFormatting, shiftIndent } from './extensions.ts';
import { FONT_FAMILY } from './fonts.ts';

const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
const keys = (combo: string): string => (isMac ? combo.replace('Ctrl', '⌘').replace('Shift', '⇧') : combo);

interface ToolProps {
  readonly icon: IconName;
  readonly label: string;
  readonly combo?: string;
  readonly on?: boolean;
  readonly disabled?: boolean;
  readonly run: () => void;
}

function Tool({ icon, label, combo, on, disabled, run }: ToolProps) {
  // Pressing a button must not take the selection out of the text, hence no default on mouse down.
  return <button type="button" aria-label={label} aria-pressed={on} title={combo ? `${label} (${keys(combo)})` : label} disabled={disabled}
    onMouseDown={(event) => event.preventDefault()} onClick={run}>
    <Icon name={icon} size={17} />
  </button>;
}

/** Adds https:// (or mailto:) to a bare address; undefined when it is not something safe to open. */
function normaliseHref(typed: string): string | undefined {
  const value = typed.trim();
  if (!value) return undefined;
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[\w.-]+:\d/.test(value);
  const href = hasScheme ? value : /^[^\s@/]+@[^\s@/]+$/.test(value) ? `mailto:${value}` : `https://${value}`;
  return safeHref(href) ? href : undefined;
}

function LinkForm({ editor, current, onDone }: { readonly editor: Editor; readonly current: string; readonly onDone: () => void }) {
  const [address, setAddress] = useState(current);
  const [invalid, setInvalid] = useState(false);
  const close = () => { onDone(); editor.commands.focus(undefined, { scrollIntoView: false }); };
  const apply = () => {
    const href = normaliseHref(address);
    if (!href) { setInvalid(true); return; }
    // With nothing selected, the address itself becomes the text.
    if (editor.state.selection.empty && !current) editor.commands.insertContent({ type: 'text', text: address.trim(), marks: [{ type: 'link', attrs: { href } }] });
    else editor.chain().extendMarkRange('link').setLink({ href }).run();
    close();
  };
  return <form className="rich-link" onSubmit={(event) => { event.preventDefault(); apply(); }}>
    <input autoFocus aria-label="Link address" aria-invalid={invalid} placeholder="Paste or type a link" value={address}
      onChange={(event) => { setAddress(event.target.value); setInvalid(false); }} />
    <button type="submit">Apply</button>
    {current && <button type="button" onClick={() => { editor.chain().extendMarkRange('link').unsetLink().run(); close(); }}>Remove</button>}
    {invalid && <span role="alert">Enter a web or email address.</span>}
  </form>;
}

interface RichToolbarProps {
  /** Offers fonts for the selected text. */
  readonly fonts?: boolean;
  readonly editor: Editor;
  readonly style?: CSSProperties;
  readonly className?: string;
  /** More tools at the end of the bar. */
  readonly children?: ReactNode;
}

/** The formatting bar for the text being edited. */
export function RichToolbar({ editor, style, className = '', fonts = false, children }: RichToolbarProps) {
  const [linking, setLinking] = useState(false);
  const firstTool = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    // Tab indents inside the text, so the keyboard reaches this bar with Alt+F10, as in other editors. Esc goes back.
    const text = editor.view.dom;
    const toToolbar = (event: KeyboardEvent) => {
      if (!event.altKey || event.key !== 'F10') return;
      event.preventDefault(); firstTool.current?.focus();
    };
    text.addEventListener('keydown', toToolbar);
    return () => text.removeEventListener('keydown', toToolbar);
  }, [editor]);
  const state = useEditorState({ editor, selector: ({ editor: e }) => ({
    level: e.isActive('heading') ? Number(e.getAttributes('heading').level) : 0,
    bold: e.isActive('bold'), italic: e.isActive('italic'), underline: e.isActive('underline'), strike: e.isActive('strike'),
    font: richFont(e.getAttributes('font').face) ?? '',
    link: e.isActive('link'), href: String(e.getAttributes('link').href ?? ''),
    bullets: e.isActive('bulletList'), numbers: e.isActive('orderedList'), tasks: e.isActive('taskList'), quote: e.isActive('blockquote'),
    canOutdent: e.isActive('listItem') || e.isActive('taskItem') || Number(e.getAttributes('paragraph').indent) > 0,
  }) });
  const chain = () => editor.chain().focus(undefined, { scrollIntoView: false });
  const setLevel = (level: number) => {
    if (level === 1 || level === 2 || level === 3) chain().setHeading({ level }).run();
    else if (level === 0) chain().setParagraph().run();
  };
  return <div className={`rich-toolbar ${className}`} role="toolbar" aria-label="Text formatting" style={style}
    onPointerDown={(event) => event.stopPropagation()}
    onKeyDown={(event) => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); setLinking(false); editor.view.focus(); }
    }}>
    <div className="rich-tools">
      <select ref={firstTool} aria-label="Text style" title="Text style (Alt+F10 moves here from the text)" value={state.level} onChange={(event) => setLevel(Number(event.target.value))}>
        <option value={0}>Normal text</option><option value={1}>Heading 1</option><option value={2}>Heading 2</option><option value={3}>Heading 3</option>
        {state.level > 3 && <option value={state.level}>Heading {state.level}</option>}
      </select>
      {fonts && <select aria-label="Font" title="Font of the selected text, or of what you type next" value={state.font}
        onChange={(event) => { const face = richFont(event.target.value); if (face) chain().setMark('font', { face }).run(); else chain().unsetMark('font').run(); }}>
        <option value="">Note font</option>
        {RICH_FONTS.map((font) => <option key={font} value={font} style={{ fontFamily: FONT_FAMILY[font] }}>{font}</option>)}
      </select>}
      <Tool icon="bold" label="Bold" combo="Ctrl+B" on={state.bold} run={() => chain().toggleBold().run()} />
      <Tool icon="italic" label="Italic" combo="Ctrl+I" on={state.italic} run={() => chain().toggleItalic().run()} />
      <Tool icon="underline" label="Underline" combo="Ctrl+U" on={state.underline} run={() => chain().toggleUnderline().run()} />
      <Tool icon="strike" label="Strikethrough" combo="Ctrl+Shift+S" on={state.strike} run={() => chain().toggleStrike().run()} />
      <Tool icon="link" label="Link" on={state.link || linking} run={() => setLinking((open) => !open)} />
      <span className="rich-divider" />
      <Tool icon="bullets" label="Bulleted list" combo="Ctrl+Shift+8" on={state.bullets} run={() => chain().toggleBulletList().run()} />
      <Tool icon="numbers" label="Numbered list" combo="Ctrl+Shift+7" on={state.numbers} run={() => chain().toggleOrderedList().run()} />
      <Tool icon="checklist" label="Checklist" combo="Ctrl+Shift+9" on={state.tasks} run={() => chain().toggleTaskList().run()} />
      <Tool icon="outdent" label="Decrease indent" combo="Shift+Tab" disabled={!state.canOutdent} run={() => { shiftIndent(editor, -1); chain().run(); }} />
      <Tool icon="indent" label="Increase indent" combo="Tab" run={() => { shiftIndent(editor, 1); chain().run(); }} />
      <span className="rich-divider" />
      <Tool icon="quote" label="Quote" combo="Ctrl+Shift+B" on={state.quote} run={() => chain().toggleBlockquote().run()} />
      <Tool icon="clear" label="Clear formatting" combo="Ctrl+\" run={() => clearFormatting(editor)} />
      {children}
    </div>
    {linking && <LinkForm editor={editor} current={state.href} onDone={() => setLinking(false)} />}
  </div>;
}
