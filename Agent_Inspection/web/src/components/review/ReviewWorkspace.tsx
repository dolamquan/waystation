import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReviewFile, ReviewScope, ReviewWorkspace as Workspace } from '../../../../shared/review.ts';
import { reviewApi } from '../../reviewApi.ts';
import { Icon } from '../Icon.tsx';
import { DiffView, selectedText, type DiffLayout, type LineSelection } from './DiffView.tsx';
import { orderFiles, ReviewFileList, type FileOrder } from './ReviewFileList.tsx';
import { ReviewContext } from './ReviewContext.tsx';
import { ReviewActionBar } from './ReviewActionBar.tsx';
import type { CommentActions } from './CommentCard.tsx';
import { AgentRequirementSelect, HoldBanner } from './ReviewHoldPanel.tsx';

interface ReviewWorkspaceProps {
  readonly agentId: string;
  readonly now: number;
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
  /** Opens the agent's drawer beside the review (diff on the left, live agent on the right). Omitted: no button. */
  readonly onOpenAgent?: (agentId: string) => void;
  /**
   * Shown inside an agent's side panel on the canvas: the layout follows the panel's width, not the window's, and
   * the keyboard shortcuts act only while focus is inside this review (several panels can be open at once).
   */
  readonly embedded?: boolean;
  /** The review was decided (approved, or a held turn answered): it leaves the active view for history. */
  readonly onDone: () => void;
}

/** While the agent works, the diff refreshes this often (unless you are writing a comment). */
const LIVE_REFRESH_MS = 10_000;
const LAYOUT_KEY = 'waystation-review-layout';

/**
 * The last workspace loaded per agent and scope, for this browser session. Reopening a review shows it at once
 * while the fresh one loads in the background, instead of a blank "Loading" for the length of a git snapshot.
 */
const recentWorkspaces = new Map<string, Workspace>();
const MAX_RECENT = 12;
const recentKey = (agentId: string, scope: ReviewScope): string => `${agentId}|${scope}`;

function remember(key: string, workspace: Workspace): void {
  recentWorkspaces.delete(key);
  recentWorkspaces.set(key, workspace);
  if (recentWorkspaces.size > MAX_RECENT) recentWorkspaces.delete(recentWorkspaces.keys().next().value as string);
}

const isTyping = (target: EventTarget | null): boolean => target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

function useWorkspace(agentId: string, scope: ReviewScope) {
  const [workspace, setWorkspace] = useState<Workspace | undefined>(() => recentWorkspaces.get(recentKey(agentId, scope)));
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const load = useCallback(async (background = false) => {
    // A background refresh never cancels one already running: on a big repository that would starve the view.
    if (background && inFlight.current) return;
    inFlight.current = true;
    const mine = ++generation.current;
    setLoading(true);
    try {
      const { workspace: next } = await reviewApi.workspace(agentId, scope);
      remember(recentKey(agentId, scope), next);
      if (mine === generation.current) { setWorkspace(next); setError(undefined); }
    } catch (cause) {
      if (mine === generation.current) setError((cause as Error).message);
    } finally {
      if (mine === generation.current) { setLoading(false); inFlight.current = false; }
    }
  }, [agentId, scope]);
  useEffect(() => { setWorkspace(recentWorkspaces.get(recentKey(agentId, scope))); void load(); }, [agentId, scope, load]);
  /** Local change shown at once (marking a file viewed) without waiting for a full reload. */
  const patch = useCallback((change: (current: Workspace) => Workspace) => {
    setWorkspace((current) => {
      if (!current) return current;
      const next = change(current);
      remember(recentKey(agentId, scope), next);
      return next;
    });
  }, [agentId, scope]);
  return { workspace, error, loading, refresh: load, patch };
}

export function ReviewWorkspace({ agentId, now, notify, onOpenAgent, onDone, embedded = false }: ReviewWorkspaceProps) {
  const root = useRef<HTMLElement>(null);
  const [scope, setScope] = useState<ReviewScope>('since-review');
  const { workspace, error, loading, refresh, patch } = useWorkspace(agentId, scope);
  const [selectedPath, setSelectedPath] = useState<string>();
  const [order, setOrder] = useState<FileOrder>('risk');
  const [hideViewed, setHideViewed] = useState(false);
  const [layout, setLayout] = useState<DiffLayout>(() => (localStorage.getItem(LAYOUT_KEY) === 'split' ? 'split' : 'unified'));
  const [selection, setSelection] = useState<LineSelection>();
  const [composing, setComposing] = useState(false);

  const files = useMemo(() => (workspace ? orderFiles(workspace.files, order) : []), [workspace, order]);
  const file: ReviewFile | undefined = files.find((item) => item.path === selectedPath) ?? files[0];
  const fileComments = workspace?.comments.filter((comment) => comment.path === file?.path) ?? [];

  useEffect(() => { setSelection(undefined); setComposing(false); }, [file?.path]);
  useEffect(() => { localStorage.setItem(LAYOUT_KEY, layout); }, [layout]);

  const working = workspace?.agentStatus === 'busy';
  useEffect(() => {
    if (!working || composing) return undefined;
    const timer = setInterval(() => { void refresh(true); }, LIVE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [working, composing, refresh]);

  const act = useCallback(async (work: () => Promise<unknown>, done?: string) => {
    try { await work(); if (done) notify(done); await refresh(); }
    catch (cause) { notify((cause as Error).message, 'error'); }
  }, [notify, refresh]);

  const saveRule = (commentId: string) => void act(async () => {
    const { rule } = await reviewApi.saveRule(agentId, commentId);
    notify(`Added to “${rule.title}”. Attach that context doc when launching agents so they follow it.`);
  });

  const actions: CommentActions = {
    onDelete: (comment) => void act(() => reviewApi.deleteComment(agentId, comment.id)),
    onEdit: (comment, body) => void act(() => reviewApi.updateComment(agentId, comment.id, { body })),
    onDecide: (comment, decision) => void act(() => reviewApi.updateComment(agentId, comment.id, { decision })),
    onSaveRule: (comment) => saveRule(comment.id),
  };

  const submitComment = async (body: string, suggestion: string | undefined) => {
    if (!file || !selection) return;
    try {
      await reviewApi.addComment(agentId, { path: file.path, startLine: selection.start, endLine: selection.end, side: selection.side, body, suggestion, excerpt: selectedText(file, selection) });
      setComposing(false);
      setSelection(undefined);
      await refresh();
    } catch (cause) { notify((cause as Error).message, 'error'); }
  };

  // Marked on screen at once; the daemon digests the tree that was on screen, so no reload (and no new snapshot) is needed.
  const setViewed = (target: ReviewFile, viewed: boolean) => {
    const tree = workspace?.tree;
    patch((current) => ({ ...current, files: current.files.map((item) => (item.path === target.path ? { ...item, viewed } : item)) }));
    reviewApi.setViewed(agentId, target.path, viewed, scope, tree).catch((cause: Error) => { notify(cause.message, 'error'); void refresh(); });
  };

  const step = (direction: 1 | -1) => {
    if (!files.length) return;
    const index = Math.max(0, files.findIndex((item) => item.path === file?.path));
    setSelectedPath(files[(index + direction + files.length) % files.length].path);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target) || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (embedded && !(event.target instanceof Node && root.current?.contains(event.target))) return;
      if (event.key === ']') { event.preventDefault(); step(1); }
      else if (event.key === '[') { event.preventDefault(); step(-1); }
      else if (event.key === 'c' && selection) { event.preventDefault(); setComposing(true); }
      else if (event.key === 'v' && file) { event.preventDefault(); setViewed(file, !file.viewed); }
      else if (event.key === 'Escape') { setComposing(false); setSelection(undefined); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  if (!workspace) {
    return error
      ? <div className="detail-load-error" role="alert"><p>Couldn’t load this review. {error}</p><button className="btn" onClick={() => void refresh()}>Try again</button></div>
      : <ReviewSkeleton />;
  }

  const suggestion = workspace.ruleSuggestions[0];
  const selectionLabel = selection && (selection.start === selection.end ? `line ${selection.start}` : `lines ${selection.start}–${selection.end}`);
  return (
    <section ref={root} tabIndex={embedded ? -1 : undefined} className={embedded ? 'review-workspace review-workspace-embedded' : 'review-workspace'} aria-label={`Review of ${workspace.agentName}`}>
      <header className="review-head">
        <div>
          <h2>{workspace.agentName} <span className="muted">· {workspace.vendor} · {workspace.agentStatus}</span></h2>
          <p className="muted">Compared with {workspace.base.label}{workspace.base.note ? `. ${workspace.base.note}` : ''}</p>
        </div>
        <div className="review-row">
          <label className="review-scope">Scope
            <select className="text-input" value={scope} onChange={(event) => setScope(event.target.value as ReviewScope)}>
              {workspace.scopes.map((option) => <option key={option.id} value={option.id} disabled={!option.available} title={option.description}>{option.label}</option>)}
            </select>
          </label>
          <div className="review-segmented" role="group" aria-label="Diff layout">
            <button aria-pressed={layout === 'unified'} onClick={() => setLayout('unified')}>Unified</button>
            <button aria-pressed={layout === 'split'} onClick={() => setLayout('split')}>Split</button>
          </div>
          <AgentRequirementSelect workspace={workspace} notify={notify} onChanged={() => void refresh()} />
          {onOpenAgent && <button className="btn btn-small" onClick={() => onOpenAgent(agentId)} title="Open the agent beside this review">Open agent</button>}
          <button className="icon-btn" aria-label="Refresh review" title="Refresh" disabled={loading} onClick={() => void refresh()}><Icon name="refresh" size={16} /></button>
        </div>
      </header>
      <HoldBanner workspace={workspace} notify={notify} onDecided={onDone} />
      {loading && <p className="review-refreshing muted" role="status">Checking for newer changes…</p>}
      {error && <div className="review-banner" role="alert"><Icon name="alert" size={15} />Couldn’t refresh: {error}</div>}
      {workspace.evidence.length > 0 && <div className="review-banner" role="note"><Icon name="alert" size={15} />{workspace.evidence[0].message}{workspace.evidence.length > 1 ? ` (+${workspace.evidence.length - 1} more in the side panel)` : ''}</div>}
      {suggestion && <div className="review-banner review-banner-info" role="note"><Icon name="info" size={15} />
        You have written “{suggestion.text.slice(0, 80)}” {suggestion.count} times.
        <button className="btn btn-small" onClick={() => saveRule(suggestion.commentId)}>Make it a rule</button>
      </div>}
      {workspace.unavailable ? <p className="review-note">{workspace.unavailable}</p> : (
        <div className="review-columns">
          <ReviewFileList files={workspace.files} comments={workspace.comments} selected={file?.path} order={order} hideViewed={hideViewed}
            onOrder={setOrder} onHideViewed={setHideViewed} onSelect={setSelectedPath} onViewed={setViewed} />
          <div className="review-diff" aria-live="polite">
            {file ? <>
              <div className="review-diff-head">
                <strong>{file.oldPath ? `${file.oldPath} → ` : ''}{file.path}</strong>
                <span className="muted"> · <span className="add">+{file.additions}</span> <span className="del">−{file.deletions}</span></span>
                {selectionLabel && !composing && <button className="btn btn-small btn-go" onClick={() => setComposing(true)}>Comment on {selectionLabel}<kbd>C</kbd></button>}
                <label className="review-check"><input type="checkbox" checked={file.viewed} onChange={(event) => setViewed(file, event.target.checked)} />Viewed<kbd>V</kbd></label>
              </div>
              <DiffView file={file} comments={fileComments} layout={layout} selection={selection} onSelect={(next) => { setSelection(next); setComposing(false); }}
                composing={composing} onCancelCompose={() => setComposing(false)} onSubmitComment={submitComment} actions={actions} />
            </> : <p className="review-note">No changes in this scope. Try another scope, or wait for the agent to edit files.</p>}
            {workspace.truncated && <p className="review-note">Some files are too large to show in full.</p>}
          </div>
          <ReviewContext workspace={workspace} file={file} now={now}
            onStopReviewer={(reviewerId) => void act(() => reviewApi.stopReviewer(agentId, reviewerId), 'Reviewer stopped.')} />
        </div>
      )}
      <ReviewActionBar key={workspace.agentId} workspace={workspace} notify={notify} onChanged={() => void refresh()} onApproved={onDone} />
      <p className="review-hint muted">Click a line number to select it, Shift+click to extend · C comment · V viewed · [ ] previous/next file</p>
    </section>
  );
}

/** Shown while the first snapshot and diff are built: the layout of the review, so the page does not jump when it arrives. */
function ReviewSkeleton() {
  return (
    <section className="review-workspace review-skeleton" aria-busy="true" aria-label="Loading the review">
      <p className="review-note" role="status">Loading the review: recording the working tree and building the diff…</p>
      <div className="review-columns">
        <div className="review-files">{[0, 1, 2, 3, 4].map((row) => <span key={row} className="review-skeleton-line" />)}</div>
        <div className="review-diff">{[0, 1, 2, 3, 4, 5, 6, 7].map((row) => <span key={row} className="review-skeleton-line" />)}</div>
      </div>
    </section>
  );
}
