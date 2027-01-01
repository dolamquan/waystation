/**
 * A held Edit, MultiEdit or Write tool call shown as the change it would make, so approving a tool call reads
 * like reviewing code. Anything else (or an unexpected input shape) falls back to the raw JSON.
 */

export interface EditChange {
  readonly before: string;
  readonly after: string;
}

export interface EditPreview {
  readonly path: string;
  readonly kind: 'edit' | 'write';
  readonly changes: readonly EditChange[];
}

type Row = { readonly kind: 'ctx' | 'del' | 'add'; readonly text: string };

const MAX_PREVIEW_LINES = 400;

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** Reads Claude Code's Edit / MultiEdit / Write inputs. Undefined when the tool or input is something else. */
export function editPreview(toolName: string, input: Record<string, unknown>): EditPreview | undefined {
  const path = text(input.file_path) ?? text(input.path);
  if (!path) return undefined;
  if (toolName === 'Write') {
    const content = text(input.content);
    return content === undefined ? undefined : { path, kind: 'write', changes: [{ before: '', after: content }] };
  }
  if (toolName === 'Edit') {
    const before = text(input.old_string);
    const after = text(input.new_string);
    return before === undefined || after === undefined ? undefined : { path, kind: 'edit', changes: [{ before, after }] };
  }
  if (toolName === 'MultiEdit' && Array.isArray(input.edits)) {
    const changes = input.edits.flatMap((edit) => {
      const item = edit && typeof edit === 'object' ? edit as Record<string, unknown> : {};
      const before = text(item.old_string);
      const after = text(item.new_string);
      return before === undefined || after === undefined ? [] : [{ before, after }];
    });
    return changes.length ? { path, kind: 'edit', changes } : undefined;
  }
  return undefined;
}

const lines = (value: string): string[] => (value === '' ? [] : value.replace(/\r\n/g, '\n').split('\n'));

/** Shared leading and trailing lines become context; the middle is removed and added. */
export function changeRows(change: EditChange): Row[] {
  const before = lines(change.before);
  const after = lines(change.after);
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return [
    ...before.slice(0, head).map((line): Row => ({ kind: 'ctx', text: line })),
    ...before.slice(head, before.length - tail).map((line): Row => ({ kind: 'del', text: line })),
    ...after.slice(head, after.length - tail).map((line): Row => ({ kind: 'add', text: line })),
    ...after.slice(after.length - tail).map((line): Row => ({ kind: 'ctx', text: line })),
  ];
}

/** Rows per change, cut so that all changes together stay within the preview budget. */
function budgeted(changes: readonly EditChange[]): { rows: Row[]; hidden: number }[] {
  const all = changes.map(changeRows);
  const starts = all.map((_, index) => all.slice(0, index).reduce((sum, rows) => sum + rows.length, 0));
  return all.map((rows, index) => {
    const room = Math.max(0, MAX_PREVIEW_LINES - starts[index]);
    return { rows: rows.slice(0, room), hidden: Math.max(0, rows.length - room) };
  });
}

const MARK = { ctx: ' ', del: '−', add: '+' } as const;

export function HeldEditDiff({ preview }: { readonly preview: EditPreview }) {
  const blocks = budgeted(preview.changes);
  const summary = preview.kind === 'write' ? 'writes the whole file' : `${preview.changes.length} replacement${preview.changes.length === 1 ? '' : 's'}`;
  return (
    <div className="held-diff" aria-label={`Proposed change to ${preview.path}`}>
      <p className="held-diff-path"><code>{preview.path}</code> · {summary}</p>
      {blocks.map((block, index) => (
        <pre className="held-diff-block" key={index}>
          {block.rows.map((row, line) => <span key={line} className={`held-diff-${row.kind}`}>{MARK[row.kind]} {row.text}{'\n'}</span>)}
          {block.hidden > 0 && <span className="held-diff-more">… {block.hidden} more lines</span>}
        </pre>
      ))}
    </div>
  );
}
