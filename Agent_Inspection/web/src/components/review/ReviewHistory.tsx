import { useCallback, useEffect, useState } from 'react';
import {
  DECISION_LABEL,
  type DiffFile, type ReviewDecision, type ReviewFile, type ReviewHistoryDiff, type ReviewHistoryEntry, type ReviewHistorySummary,
} from '../../../../shared/review.ts';
import { reviewApi } from '../../reviewApi.ts';
import { DiffView } from './DiffView.tsx';
import type { CommentActions } from './CommentCard.tsx';
import { Icon } from '../Icon.tsx';

type Notify = (text: string, kind?: 'ok' | 'error') => void;

const NO_ACTIONS: CommentActions = { onDelete: () => undefined, onEdit: () => undefined, onDecide: () => undefined, onSaveRule: () => undefined };

const decisionClass = (decision: ReviewDecision): string => (decision === 'approved' ? 'review-ok' : decision === 'finished' || decision === 'released' ? 'muted' : 'review-warn');

const when = (ts: number): string => new Date(ts).toLocaleString();

/** Past diffs are read-only: shown through the same diff view with no selection or comments. */
const asReviewFile = (file: DiffFile): ReviewFile => ({ ...file, risk: [], riskScore: 0, readingRank: 0, viewed: false, byAgent: true, touches: [] });

/** Finished reviews, newest first; polled with the inbox so a decision shows up here once it leaves the active list. */
export function useReviewHistory(enabled: boolean, refreshKey: number) {
  const [entries, setEntries] = useState<readonly ReviewHistorySummary[]>([]);
  const [error, setError] = useState<string>();
  const refresh = useCallback(async () => {
    try { setEntries((await reviewApi.history()).entries); setError(undefined); }
    catch (cause) { setError((cause as Error).message); }
  }, []);
  useEffect(() => { if (enabled) void refresh(); }, [enabled, refresh, refreshKey]);
  return { entries, error, refresh };
}

interface HistoryListProps {
  readonly entries: readonly ReviewHistorySummary[];
  readonly error?: string;
  readonly onOpen: (id: string) => void;
  readonly onRemove: (id: string) => void;
}

/** The history list under the inbox: each finished review can be reopened or removed. */
export function ReviewHistoryList({ entries, error, onOpen, onRemove }: HistoryListProps) {
  return (
    <section className="review-history" aria-labelledby="review-history-title">
      <h3 id="review-history-title">Review history <span className="muted">({entries.length})</span></h3>
      {error && <p className="outputs-error" role="alert">Couldn’t load review history. {error}</p>}
      {entries.length === 0 ? <p className="review-note">Finished reviews move here once you approve, request changes or reject them.</p> : (
        <ul className="review-inbox review-history-list">
          {entries.map((entry) => (
            <li key={entry.id} className="review-history-item">
              <button onClick={() => onOpen(entry.id)} aria-label={`Open review of ${entry.agentName} from ${when(entry.decidedAt)}`}>
                <span className="review-inbox-name"><strong>{entry.agentName}</strong><span className="muted"> · {entry.vendor} · {entry.project}</span></span>
                <span className="review-inbox-meta">
                  <span className={decisionClass(entry.decision)}>{DECISION_LABEL[entry.decision]}</span>
                  <span>{entry.fileCount} file(s) <span className="add">+{entry.additions}</span> <span className="del">−{entry.deletions}</span></span>
                  {entry.commentCount > 0 && <span className="review-badge">{entry.commentCount} comment(s)</span>}
                  <span className="muted">{when(entry.decidedAt)}</span>
                </span>
              </button>
              <button className="btn btn-small" onClick={() => onRemove(entry.id)} aria-label={`Remove review of ${entry.agentName} from history`}>Remove</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function useHistoryEntry(id: string) {
  const [entry, setEntry] = useState<ReviewHistoryEntry>();
  const [diff, setDiff] = useState<ReviewHistoryDiff>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let ignore = false;
    reviewApi.historyEntry(id).then(({ entry: next }) => { if (!ignore) setEntry(next); }, (cause: Error) => { if (!ignore) setError(cause.message); });
    // The diff is rebuilt from git and loads after the summary, so the summary shows at once.
    reviewApi.historyDiff(id).then(({ diff: next }) => { if (!ignore) setDiff(next); },
      (cause: Error) => { if (!ignore) setDiff({ files: [], truncated: false, unavailable: cause.message }); });
    return () => { ignore = true; };
  }, [id]);
  return { entry, diff, error };
}

interface HistoryDetailProps {
  readonly id: string;
  readonly onBack: () => void;
  readonly onRemoved: () => void;
  readonly notify: Notify;
}

/** One past review, read-only: what was decided, the files, checks and comments, and the diff while git keeps it. */
export function ReviewHistoryDetail({ id, onBack, onRemoved, notify }: HistoryDetailProps) {
  const { entry, diff, error } = useHistoryEntry(id);
  const [selected, setSelected] = useState<string>();
  const remove = async () => {
    try { await reviewApi.removeHistory(id); notify('Removed from review history.'); onRemoved(); }
    catch (cause) { notify((cause as Error).message, 'error'); }
  };
  const back = <button className="btn btn-small review-back" onClick={onBack}><Icon name="back" size={14} />Back to reviews</button>;
  if (error) return <div className="review-page">{back}<p className="outputs-error" role="alert">{error}</p></div>;
  if (!entry) return <div className="review-page">{back}<p className="review-note" role="status">Loading the review…</p></div>;
  const shown = diff?.files.find((file) => file.path === selected) ?? diff?.files[0];
  return (
    <div className="review-page">
      {back}
      <section className="review-workspace" aria-label={`Past review of ${entry.agentName}`}>
        <header className="review-head">
          <div>
            <h2>{entry.agentName} <span className="muted">· {entry.vendor} · {entry.project}</span></h2>
            <p><span className={decisionClass(entry.decision)}>{DECISION_LABEL[entry.decision]}</span> <span className="muted">· {when(entry.decidedAt)} · {entry.scopeLabel}</span></p>
          </div>
          <button className="btn btn-small" onClick={() => void remove()}>Remove from history</button>
        </header>
        {entry.note && <div className="review-banner review-banner-info" role="note">{entry.note}</div>}
        {entry.prompt && <p className="review-note"><strong>Request:</strong> {entry.prompt}</p>}
        {entry.summary && <p className="review-note"><strong>Agent summary:</strong> {entry.summary}</p>}
        {entry.evidence.map((warning) => <div key={warning} className="review-banner" role="note">{warning}</div>)}
        {entry.comments.length > 0 && <ul className="review-history-comments">{entry.comments.map((comment, index) => <li key={index}><code>{comment.path}:{comment.line}</code> {comment.body}</li>)}</ul>}
        {entry.checks.length > 0 && <ul className="review-history-comments">{entry.checks.map((check, index) => <li key={index}><code>{check.command}</code> · {check.outcome}</li>)}</ul>}
        <div className="review-columns review-history-columns">
          <ul className="review-files review-history-files" aria-label="Files in this review">
            {entry.files.map((file) => (
              <li key={file.path} className={`review-file ${shown?.path === file.path ? 'review-file-active' : ''}`}>
                <button onClick={() => setSelected(file.path)}>
                  <span className="review-status">{file.status[0].toUpperCase()}</span>
                  <span className="review-file-name">{file.path}</span>
                  <span className="review-file-meta review-stat"><span className="add">+{file.additions}</span><span className="del">−{file.deletions}</span>{file.flags.map((flag) => <span key={flag} className="review-flag">{flag}</span>)}</span>
                </button>
              </li>
            ))}
            {entry.files.length === 0 && <li className="review-note">No file details were recorded.</li>}
          </ul>
          <div className="review-diff">
            {!diff ? <p className="review-note" role="status">Loading the diff…</p>
              : diff.unavailable ? <p className="review-note">{diff.unavailable}</p>
                : shown ? <DiffView file={asReviewFile(shown)} comments={[]} layout="unified" onSelect={() => undefined} composing={false}
                  onCancelCompose={() => undefined} onSubmitComment={async () => undefined} actions={NO_ACTIONS} />
                  : <p className="review-note">No changes.</p>}
            {diff?.truncated && <p className="review-note">Some files are too large to show in full.</p>}
          </div>
        </div>
      </section>
    </div>
  );
}
