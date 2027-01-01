import { useState } from 'react';
import type { ReviewCommentView } from '../../../../shared/review.ts';
import type { LineSelection } from './DiffView.tsx';

export interface CommentActions {
  readonly onDelete: (comment: ReviewCommentView) => void;
  readonly onEdit: (comment: ReviewCommentView, body: string) => void;
  readonly onDecide: (comment: ReviewCommentView, decision: 'accepted' | 'rejected') => void;
  readonly onSaveRule: (comment: ReviewCommentView) => void;
}

const range = (comment: ReviewCommentView): string => (comment.startLine === comment.endLine ? `line ${comment.startLine}` : `lines ${comment.startLine}–${comment.endLine}`);

function badge(comment: ReviewCommentView): string | undefined {
  if (comment.state === 'sent') return 'Sent';
  if (comment.decision === 'proposed') return 'Proposed';
  if (comment.decision === 'accepted') return 'Accepted';
  if (comment.decision === 'rejected') return 'Rejected';
  if (comment.anchor === 'moved') return `Moved to line ${comment.movedTo}`;
  return undefined;
}

/** One review comment or second-opinion finding, shown inline under the lines it is about. */
export function CommentCard({ comment, actions }: { readonly comment: ReviewCommentView; readonly actions: CommentActions }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment.body);
  const pending = comment.state === 'pending';
  const finding = comment.source === 'reviewer';
  const label = badge(comment);
  const author = finding ? comment.reviewerName ?? 'Reviewer' : 'You';
  return (
    <article className={`review-comment ${finding ? 'review-finding' : ''} ${comment.decision === 'rejected' ? 'review-rejected' : ''}`} aria-label={`Comment by ${author} on ${range(comment)}`}>
      <header>
        <strong>{author}</strong>
        <span className="muted"> · {range(comment)}{comment.side === 'old' ? ' (removed)' : ''}</span>
        {comment.severity && <span className={`review-severity review-severity-${comment.severity}`}>{comment.severity}</span>}
        {label && <span className="review-badge">{label}</span>}
      </header>
      {editing ? (
        <div className="review-comment-edit">
          <textarea className="text-input" rows={3} value={draft} onChange={(event) => setDraft(event.target.value)} aria-label="Edit comment" autoFocus />
          <div className="review-row">
            <button className="btn btn-small btn-go" disabled={!draft.trim()} onClick={() => { actions.onEdit(comment, draft); setEditing(false); }}>Save</button>
            <button className="btn btn-small" onClick={() => { setDraft(comment.body); setEditing(false); }}>Cancel</button>
          </div>
        </div>
      ) : <p className="review-comment-body">{comment.body}</p>}
      {comment.suggestion && <pre className="review-suggestion" aria-label="Suggested change"><code>{comment.suggestion}</code></pre>}
      {pending && !editing && (
        <div className="review-row">
          {finding && comment.decision !== 'accepted' && <button className="btn btn-small btn-go" onClick={() => actions.onDecide(comment, 'accepted')}>Accept into review</button>}
          {finding && comment.decision !== 'rejected' && <button className="btn btn-small" onClick={() => actions.onDecide(comment, 'rejected')}>Reject</button>}
          {!finding && <button className="btn btn-small" onClick={() => setEditing(true)}>Edit</button>}
          <button className="btn btn-small" onClick={() => actions.onDelete(comment)}>Delete</button>
          {!finding && <button className="btn btn-small" title="Add this to the Review rules context doc so future agents follow it" onClick={() => actions.onSaveRule(comment)}>Save as rule</button>}
        </div>
      )}
    </article>
  );
}

interface CommentBoxProps {
  readonly selection: LineSelection;
  readonly initialCode: string;
  readonly onCancel: () => void;
  readonly onSubmit: (body: string, suggestion: string | undefined) => Promise<void>;
}

/** The box that opens under the selected lines: a comment, optionally with replacement code. */
export function CommentBox({ selection, initialCode, onCancel, onSubmit }: CommentBoxProps) {
  const [body, setBody] = useState('');
  const [suggesting, setSuggesting] = useState(false);
  const [code, setCode] = useState(initialCode);
  const [busy, setBusy] = useState(false);
  const lines = selection.start === selection.end ? `line ${selection.start}` : `lines ${selection.start}–${selection.end}`;
  const submit = async () => {
    if (!body.trim() || busy) return;
    setBusy(true);
    try { await onSubmit(body.trim(), suggesting ? code : undefined); } finally { setBusy(false); }
  };
  return (
    <div className="review-comment-box">
      <label>Comment on {lines}{selection.side === 'old' ? ' (removed)' : ''}
        <textarea className="text-input" rows={3} value={body} autoFocus placeholder="What should change, and why?"
          onChange={(event) => setBody(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void submit(); }
            if (event.key === 'Escape') { event.preventDefault(); onCancel(); }
          }} />
      </label>
      {suggesting && <label>Suggested code<textarea className="text-input review-code-input" rows={Math.min(12, code.split('\n').length + 1)} value={code} spellCheck={false} onChange={(event) => setCode(event.target.value)} /></label>}
      <div className="review-row">
        <button className="btn btn-small btn-go" disabled={!body.trim() || busy} onClick={() => void submit()}>{busy ? 'Saving…' : 'Add comment'}<kbd>Ctrl Enter</kbd></button>
        {selection.side === 'new' && <button className="btn btn-small" onClick={() => setSuggesting((on) => !on)}>{suggesting ? 'Remove suggestion' : 'Suggest code'}</button>}
        <button className="btn btn-small" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
