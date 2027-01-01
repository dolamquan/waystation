import { useCallback, useEffect, useRef, useState } from 'react';
import { RichTextEditor, type RichTextEditorProps } from './RichTextEditor.tsx';
import { RichTextView } from './RichTextView.tsx';

interface Editing {
  readonly startAt?: { readonly x: number; readonly y: number };
}

/**
 * Formatted text that becomes an editor when clicked (or on Enter), so a board with hundreds of notes runs one editor
 * at a time. Esc, or a press anywhere outside the text and its toolbar, finishes editing.
 */
export function RichTextField(props: Omit<RichTextEditorProps, 'startAt'>) {
  const root = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<Editing>();
  const returnFocus = useRef(false);
  const finish = useCallback(() => setEditing(undefined), []);
  useEffect(() => {
    if (!editing) {
      if (returnFocus.current) root.current?.querySelector<HTMLElement>('[role="textbox"]')?.focus({ preventScroll: true });
      returnFocus.current = false;
      return undefined;
    }
    const outside = (event: Event) => {
      const target = event.target instanceof Element ? event.target : undefined;
      // Moving or resizing the object being written in keeps its editor open.
      const own = root.current?.closest('article') ?? root.current;
      if (target && !own?.contains(target) && !target.closest('.rich-toolbar')) finish();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [editing, finish]);

  if (editing) {
    // Keys typed here are text: none of them may reach the canvas's or the app's shortcuts.
    return <div ref={root} className="rich-text" onKeyDown={(event) => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); returnFocus.current = true; finish(); }
    }}><RichTextEditor {...props} startAt={editing.startAt} /></div>;
  }
  return <div ref={root} className="rich-text"
    onClick={(event) => {
      if (event.shiftKey || (event.target as Element).closest('a')) return;
      setEditing({ startAt: { x: event.clientX, y: event.clientY } });
    }}>
    <div className="rich-editor" role="textbox" aria-multiline="true" aria-readonly="true" aria-label={props.label} title="Click to edit" tabIndex={0}
      data-placeholder={props.value ? undefined : props.placeholder}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.target !== event.currentTarget) return;
        event.preventDefault(); event.stopPropagation();
        setEditing({});
      }}>
      <RichTextView text={props.value} />
    </div>
  </div>;
}
