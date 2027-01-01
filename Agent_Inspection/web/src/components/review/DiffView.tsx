import { Fragment, useState } from 'react';
import type { DiffHunk, DiffLine, ReviewCommentView, ReviewFile } from '../../../../shared/review.ts';
import { CommentBox, CommentCard, type CommentActions } from './CommentCard.tsx';

export type DiffLayout = 'unified' | 'split';

/** A run of selected lines on one side of the diff. */
export interface LineSelection {
  readonly side: 'new' | 'old';
  readonly start: number;
  readonly end: number;
}

interface DiffViewProps {
  readonly file: ReviewFile;
  readonly comments: readonly ReviewCommentView[];
  readonly layout: DiffLayout;
  readonly selection?: LineSelection;
  readonly onSelect: (selection: LineSelection | undefined) => void;
  /** The comment box is open under the selection. */
  readonly composing: boolean;
  readonly onCancelCompose: () => void;
  readonly onSubmitComment: (body: string, suggestion: string | undefined) => Promise<void>;
  readonly actions: CommentActions;
}

const lineNo = (line: DiffLine, side: 'new' | 'old'): number | undefined => (side === 'new' ? line.newNo : line.oldNo);

function inSelection(selection: LineSelection | undefined, side: 'new' | 'old', no: number | undefined): boolean {
  return !!selection && no !== undefined && selection.side === side && no >= selection.start && no <= selection.end;
}

/** Text of the selected lines, for the comment's excerpt and the suggestion's starting point. */
export function selectedText(file: ReviewFile, selection: LineSelection): string {
  return file.hunks.flatMap((hunk) => hunk.lines)
    .filter((line) => (selection.side === 'new' ? line.kind !== 'del' : line.kind !== 'add') && inSelection(selection, selection.side, lineNo(line, selection.side)))
    .map((line) => line.text).join('\n');
}

/** Where a comment is shown: under its (possibly moved) last line on its side. */
const anchorLine = (comment: ReviewCommentView): number => (comment.movedTo ?? comment.startLine) + (comment.endLine - comment.startLine);

interface Row { readonly left?: DiffLine; readonly right?: DiffLine; readonly note?: DiffLine }

/** Pairs removed and added runs side by side; context lines appear on both sides. */
function splitRows(hunk: DiffHunk): Row[] {
  const rows: Row[] = [];
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) rows.push({ left: dels[i], right: adds[i] });
    dels = [];
    adds = [];
  };
  for (const line of hunk.lines) {
    if (line.kind === 'del') { if (adds.length) flush(); dels = [...dels, line]; continue; }
    if (line.kind === 'add') { adds = [...adds, line]; continue; }
    flush();
    rows.push(line.kind === 'note' ? { note: line } : { left: line, right: line });
  }
  flush();
  return rows;
}

const MARK: Record<DiffLine['kind'], string> = { add: '+', del: '−', ctx: ' ', note: '' };

export function DiffView({ file, comments, layout, selection, onSelect, composing, onCancelCompose, onSubmitComment, actions }: DiffViewProps) {
  const [anchor, setAnchor] = useState<{ side: 'new' | 'old'; no: number }>();
  const anchored = comments.filter((comment) => comment.anchor !== 'stale');
  const stale = comments.filter((comment) => comment.anchor === 'stale');

  const pick = (side: 'new' | 'old', no: number | undefined, extend: boolean) => {
    if (no === undefined) return;
    if (extend && anchor && anchor.side === side) {
      onSelect({ side, start: Math.min(anchor.no, no), end: Math.max(anchor.no, no) });
      return;
    }
    setAnchor({ side, no });
    onSelect({ side, start: no, end: no });
  };

  const extras = (side: 'new' | 'old', no: number | undefined, span: number) => {
    if (no === undefined) return null;
    const here = anchored.filter((comment) => comment.side === side && anchorLine(comment) === no);
    const box = composing && !!selection && selection.side === side && selection.end === no;
    if (!here.length && !box) return null;
    return (
      <tr className="diff-extras"><td colSpan={span}>
        {here.map((comment) => <CommentCard key={comment.id} comment={comment} actions={actions} />)}
        {box && selection && <CommentBox selection={selection} initialCode={selectedText(file, selection)} onCancel={onCancelCompose} onSubmit={onSubmitComment} />}
      </td></tr>
    );
  };

  const numberCell = (line: DiffLine | undefined, side: 'new' | 'old') => {
    const no = line ? lineNo(line, side) : undefined;
    const selectable = !!line && line.kind !== 'note' && no !== undefined;
    return (
      <td className={`diff-no ${inSelection(selection, side, no) ? 'diff-selected' : ''}`}>
        {selectable && <button type="button" title="Click to select, Shift+click to extend" aria-label={`Select ${side === 'old' ? 'removed ' : ''}line ${no}`} onClick={(event) => pick(side, no, event.shiftKey)}>{no}</button>}
      </td>
    );
  };

  const unifiedRows = (hunk: DiffHunk) => hunk.lines.map((line, index) => {
    const side: 'new' | 'old' = line.kind === 'del' ? 'old' : 'new';
    const no = lineNo(line, side);
    return (
      <Fragment key={index}>
        <tr className={`diff-row diff-${line.kind} ${inSelection(selection, side, no) ? 'diff-row-selected' : ''}`}>
          {numberCell(line.kind === 'add' ? undefined : line, 'old')}
          {numberCell(line.kind === 'del' ? undefined : line, 'new')}
          <td className="diff-mark" aria-hidden="true">{MARK[line.kind]}</td>
          <td className="diff-code"><code>{line.text || ' '}</code></td>
        </tr>
        {extras(side, no, 4)}
      </Fragment>
    );
  });

  const halfClass = (line: DiffLine | undefined, side: 'new' | 'old'): string => {
    if (!line) return 'diff-empty';
    if (line.kind === 'ctx') return 'diff-ctx';
    return side === 'old' ? 'diff-del' : 'diff-add';
  };

  const sideCells = (line: DiffLine | undefined, side: 'new' | 'old') => (
    <>
      {numberCell(line, side)}
      <td className={`diff-code diff-half ${halfClass(line, side)}`}><code>{line?.text || ' '}</code></td>
    </>
  );

  const splitRowsOf = (hunk: DiffHunk) => splitRows(hunk).map((row, index) => (
    <Fragment key={index}>
      {row.note
        ? <tr className="diff-row diff-note"><td colSpan={4}><code>{row.note.text}</code></td></tr>
        : <tr className="diff-row">{sideCells(row.left, 'old')}{sideCells(row.right, 'new')}</tr>}
      {row.left?.kind === 'del' ? extras('old', row.left.oldNo, 4) : null}
      {row.right ? extras('new', row.right.newNo, 4) : null}
    </Fragment>
  ));

  if (file.binary) return <p className="review-note">Binary file: not shown.</p>;
  if (file.hunks.length === 0) {
    const why = file.truncated ? 'This diff is too large to show here. Open the file in your editor.'
      : file.status === 'renamed' ? 'Renamed without content changes.' : 'No line changes (mode or whitespace only).';
    return <p className="review-note">{why}</p>;
  }
  return (
    <div className="diff-view">
      {stale.length > 0 && <div className="diff-stale">
        <p>Outdated: the code under these comments changed since you wrote them.</p>
        {stale.map((comment) => <CommentCard key={comment.id} comment={comment} actions={actions} />)}
      </div>}
      {file.hunks.map((hunk, index) => (
        <table className={`diff-table diff-${layout}`} key={index}>
          <caption className="diff-hunk">{hunk.header}</caption>
          <tbody>{layout === 'split' ? splitRowsOf(hunk) : unifiedRows(hunk)}</tbody>
        </table>
      ))}
      {file.truncated && <p className="review-note">Cut short: the rest of this file’s diff is too large to show.</p>}
    </div>
  );
}
