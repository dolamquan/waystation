import { useCallback, useEffect, useState } from 'react';
import type { HoldDecision, ReviewRequirementMode, ReviewWorkspace } from '../../../../shared/review.ts';
import { reviewApi } from '../../reviewApi.ts';
import { Icon } from '../Icon.tsx';

type Notify = (text: string, kind?: 'ok' | 'error') => void;

/** The station-wide "Require my review" switch, persisted by the daemon. */
export function RequireReviewSwitch({ notify, onChanged }: { readonly notify: Notify; readonly onChanged: () => void }) {
  const [on, setOn] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setOn((await reviewApi.settings()).settings.requireReview); }
    catch { setOn(undefined); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const toggle = async (next: boolean) => {
    setBusy(true);
    try {
      setOn((await reviewApi.setRequireReview(next)).settings.requireReview);
      notify(next ? 'Agents Waystation runs now wait for your review after a turn that changes files.' : 'Review is no longer required: waiting agents carry on.');
      onChanged();
    } catch (cause) { notify((cause as Error).message, 'error'); }
    finally { setBusy(false); }
  };
  return (
    <div className="review-require" role="group" aria-label="Require my review">
      <label className="review-check">
        <input type="checkbox" checked={on === true} disabled={busy || on === undefined} onChange={(event) => void toggle(event.target.checked)} />
        <strong>Require my review</strong>
      </label>
      <span className="muted">When on, agents Waystation runs stop after a turn that changed files and wait for you to approve, request changes or reject. When off, they finish on their own and the review is kept in history.</span>
    </div>
  );
}

const MODE_LABEL: Readonly<Record<ReviewRequirementMode, string>> = { default: 'Station default', on: 'Always wait for me', off: 'Never wait' };

/** Per-agent override of the switch, shown in the review header for agents Waystation runs. */
export function AgentRequirementSelect({ workspace, notify, onChanged }: { readonly workspace: ReviewWorkspace; readonly notify: Notify; readonly onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  if (!workspace.requirement.managed) return null;
  const change = async (mode: ReviewRequirementMode) => {
    setBusy(true);
    try { await reviewApi.setRequirement(workspace.agentId, mode); onChanged(); }
    catch (cause) { notify((cause as Error).message, 'error'); }
    finally { setBusy(false); }
  };
  return (
    <label className="review-scope" title={workspace.requirement.effective ? 'This agent waits for your review after each turn that changes files.' : 'This agent finishes its turns without waiting.'}>
      Wait for my review
      <select className="text-input" value={workspace.requirement.mode} disabled={busy} onChange={(event) => void change(event.target.value as ReviewRequirementMode)}>
        {(Object.keys(MODE_LABEL) as ReviewRequirementMode[]).map((mode) => <option key={mode} value={mode}>{MODE_LABEL[mode]}</option>)}
      </select>
    </label>
  );
}

interface HoldBannerProps {
  readonly workspace: ReviewWorkspace;
  readonly notify: Notify;
  /** The decision was made: the review leaves the active view. */
  readonly onDecided: () => void;
}

const DONE_MESSAGE: Readonly<Record<HoldDecision, string>> = {
  approve: 'Approved: the agent carries on. The review is in your history.',
  changes: 'Changes requested: the agent is working on them.',
  reject: 'Rejected: the agent was stopped.',
};

/** Shown while the agent is held at the end of its turn: the three answers it is waiting for. */
export function HoldBanner({ workspace, notify, onDecided }: HoldBannerProps) {
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const hold = workspace.hold;
  if (!hold) return null;
  const pending = workspace.comments.filter((comment) => comment.state === 'pending' && (comment.source === 'operator' || comment.decision === 'accepted')).length;
  const decide = async (decision: HoldDecision) => {
    setBusy(true);
    try {
      const result = await reviewApi.decide(workspace.agentId, decision, feedback.trim() || undefined);
      notify([DONE_MESSAGE[decision], result.delivery].filter(Boolean).join(' '));
      onDecided();
    } catch (cause) { notify((cause as Error).message, 'error'); }
    finally { setBusy(false); }
  };
  const canRequest = feedback.trim().length > 0 || pending > 0;
  return (
    <div className="review-hold" role="region" aria-label="Agent waiting for your review">
      <p><Icon name="alert" size={15} /> <strong>{workspace.agentName} is waiting for your review.</strong> It changed {hold.filesChanged} file(s) this turn and will not continue until you decide.</p>
      <label>What should change? (sent as its next instruction{pending > 0 ? `; leave empty to send your ${pending} pending comment(s)` : ''})
        <textarea className="text-input" rows={2} value={feedback} maxLength={7800} onChange={(event) => setFeedback(event.target.value)} disabled={busy} />
      </label>
      <div className="review-row">
        <button className="btn btn-go" disabled={busy} onClick={() => void decide('approve')}>Approve and continue</button>
        <button className="btn" disabled={busy || !canRequest} title={canRequest ? undefined : 'Write what should change, or add comments on the diff.'} onClick={() => void decide('changes')}>Request changes</button>
        <button className="btn btn-danger" disabled={busy} onClick={() => void decide('reject')}>Reject and stop</button>
      </div>
    </div>
  );
}
