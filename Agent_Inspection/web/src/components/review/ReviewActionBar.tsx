import { useState } from 'react';
import type { ReviewWorkspace } from '../../../../shared/review.ts';
import { SCOPE_LABEL } from '../../../../shared/review.ts';
import { reviewApi } from '../../reviewApi.ts';

type Panel = 'approve' | 'revert' | 'second' | undefined;

interface ReviewActionBarProps {
  readonly workspace: ReviewWorkspace;
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
  readonly onChanged: () => void;
  /** Approval finished the review: it moves to history. */
  readonly onApproved?: () => void;
}

const REVIEWER_VENDORS = [
  { id: 'codex', label: 'Codex' },
  { id: 'claude', label: 'Claude' },
  { id: 'copilot', label: 'Copilot' },
];

function sendBlocker(workspace: ReviewWorkspace, sendable: number): string | undefined {
  if (!workspace.canMessage) return 'Waystation cannot message this agent: copy the review instead.';
  if (workspace.heldAtApproval) return 'The agent is waiting at a tool approval. Decide that first.';
  if (sendable === 0) return 'Add comments (or accept findings) to send.';
  return undefined;
}

/** Bottom bar: send the review, approve, revert, the commit gate and second opinions. */
export function ReviewActionBar({ workspace, notify, onChanged, onApproved }: ReviewActionBarProps) {
  const [panel, setPanel] = useState<Panel>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [goAhead, setGoAhead] = useState(workspace.canMessage);
  const [vendor, setVendor] = useState(workspace.vendor === 'codex' ? 'claude' : 'codex');
  const pending = workspace.comments.filter((comment) => comment.state === 'pending');
  const sendable = pending.filter((comment) => comment.source === 'operator' || comment.decision === 'accepted').length;
  const proposed = pending.filter((comment) => comment.decision === 'proposed').length;
  const blocker = sendBlocker(workspace, sendable);
  const toggle = (next: Panel) => setPanel((current) => (current === next ? undefined : next));

  const run = async (work: () => Promise<string | undefined>) => {
    setBusy(true);
    try {
      const message = await work();
      if (message) notify(message);
      setPanel(undefined);
      onChanged();
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const send = () => run(async () => { const result = await reviewApi.send(workspace.agentId); return `${result.sent} comment(s) sent. ${result.delivery}`; });
  const copy = () => run(async () => { const { text } = await reviewApi.feedback(workspace.agentId); await navigator.clipboard.writeText(text); return 'Review copied. Paste it where the agent runs.'; });
  const approve = async () => {
    let approved = false;
    await run(async () => {
      const result = await reviewApi.approve(workspace.agentId, { note: note.trim() || undefined, goAhead, scope: workspace.scope, expectedTree: workspace.tree });
      setNote('');
      approved = true;
      return ['Approved. The review moved to your history.', result.delivery, ...result.exports].filter(Boolean).join(' ');
    });
    if (approved) onApproved?.();
  };
  const revert = () => run(async () => {
    const { result } = await reviewApi.revert(workspace.agentId, workspace.scope);
    return `Reverted: ${result.restored.length} restored, ${result.deleted.length} removed. You can undo this.`;
  });
  const undo = (snapshotId: string) => run(async () => { await reviewApi.undoRevert(workspace.agentId, snapshotId); return 'Revert undone.'; });
  const gate = (on: boolean) => run(async () => { await reviewApi.setGate(workspace.agentId, on); return on ? 'Commits and pushes now wait for your approval.' : 'Review gate off.'; });
  const second = () => run(async () => { const result = await reviewApi.secondOpinion(workspace.agentId, vendor, workspace.scope); return `${result.name} started. Its findings appear here as proposals.`; });

  const approval = workspace.approval;
  const undoId = workspace.undoSnapshotId;
  return (
    <footer className="review-actions">
      {panel === 'approve' && <div className="review-panel" role="dialog" aria-label="Approve changes">
        <p>Approving records the files on screen as reviewed (if the agent changed anything since this review loaded, you will be asked to refresh first): “Since last review” starts again from here{workspace.gate ? ', and the commit gate opens for exactly these files' : ''}. Sent comments are archived; unsent ones stay.</p>
        <label>Note (optional, exported with the review)<textarea className="text-input" rows={2} value={note} onChange={(event) => setNote(event.target.value)} /></label>
        <label className="review-check"><input type="checkbox" checked={goAhead} disabled={!workspace.canMessage} onChange={(event) => setGoAhead(event.target.checked)} />Tell the agent it is approved</label>
        <div className="review-row"><button className="btn btn-go" disabled={busy} onClick={() => void approve()}>Approve</button><button className="btn" onClick={() => setPanel(undefined)}>Cancel</button></div>
      </div>}
      {panel === 'revert' && <div className="review-panel review-panel-danger" role="dialog" aria-label="Revert changes">
        <p>Put the {workspace.files.length} changed file(s) in <strong>{SCOPE_LABEL[workspace.scope]}</strong> back to how they were at {workspace.base.label}? New files are deleted. A snapshot is taken first, so you can undo this.</p>
        {workspace.scope === 'uncommitted' && <p><strong>This scope includes changes made by anyone, not only this agent.</strong></p>}
        <div className="review-row"><button className="btn btn-danger" disabled={busy} onClick={() => void revert()}>Revert {workspace.files.length} file(s)</button><button className="btn" onClick={() => setPanel(undefined)}>Cancel</button></div>
      </div>}
      {panel === 'second' && <div className="review-panel" role="dialog" aria-label="Second opinion">
        <p>Start a reviewer agent on this diff. It reports findings back here as proposals; nothing reaches {workspace.agentName} unless you accept it. Claude reviewers cannot write files; Codex and Copilot are told not to.</p>
        <label>Reviewer<select className="text-input" value={vendor} onChange={(event) => setVendor(event.target.value)}>{REVIEWER_VENDORS.map((item) => <option key={item.id} value={item.id}>{item.label}{item.id === workspace.vendor ? ' (same provider)' : ''}</option>)}</select></label>
        <div className="review-row"><button className="btn btn-go" disabled={busy || workspace.files.length === 0} onClick={() => void second()}>Start reviewer</button><button className="btn" onClick={() => setPanel(undefined)}>Cancel</button></div>
      </div>}
      <div className="review-actions-bar">
        <span className="review-actions-status">
          {pending.length} pending{proposed > 0 ? ` · ${proposed} proposed finding(s)` : ''}
          {approval && <span className={approval.current ? 'review-ok' : 'review-warn'}> · {approval.current ? 'Approved, unchanged since' : 'Changed since your approval'}</span>}
        </span>
        <div className="review-row">
          {workspace.canMessage
            ? <button className="btn btn-go" disabled={busy || !!blocker} title={blocker} onClick={() => void send()}>Send {sendable || ''} to agent</button>
            : <button className="btn" disabled={busy || sendable === 0} onClick={() => void copy()}>Copy review</button>}
          <button className="btn" disabled={busy || !!workspace.unavailable} onClick={() => toggle('approve')}>Approve…</button>
          <button className="btn" disabled={busy || workspace.files.length === 0} onClick={() => toggle('second')}>Second opinion…</button>
          <button className="btn" disabled={busy || workspace.files.length === 0} onClick={() => toggle('revert')}>Revert…</button>
          {undoId && <button className="btn" disabled={busy} onClick={() => void undo(undoId)}>Undo revert</button>}
          <label className="review-check" title="git commit, git push and gh pr create/merge are blocked until you approve exactly the current files">
            <input type="checkbox" checked={workspace.gate} disabled={busy} onChange={(event) => void gate(event.target.checked)} />Require review before commit
          </label>
        </div>
      </div>
    </footer>
  );
}
