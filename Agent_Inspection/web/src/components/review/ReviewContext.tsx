import type { ReviewFile, ReviewWorkspace } from '../../../../shared/review.ts';
import { Icon, type IconName } from '../Icon.tsx';

interface ReviewContextProps {
  readonly workspace: ReviewWorkspace;
  readonly file?: ReviewFile;
  readonly now: number;
  readonly onStopReviewer: (reviewerId: string) => void;
}

function ago(ts: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - ts) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  return `${Math.round(seconds / 3600)}h ago`;
}

const OUTCOME: Record<string, IconName> = { passed: 'check', failed: 'close', unknown: 'help' };

/** Right rail: why the selected file changed, what was asked, what checks ran and what the evidence says. */
export function ReviewContext({ workspace, file, now, onStopReviewer }: ReviewContextProps) {
  return (
    <aside className="review-context" aria-label="Why this changed">
      <section>
        <h3>Why this changed</h3>
        {!file && <p className="muted">Select a file.</p>}
        {file && file.touches.length === 0 && <p className="muted">No recorded tool call from this agent wrote <code>{file.path}</code>. Another agent, a script, a formatter or you may have changed it.</p>}
        {file?.touches.map((touch, index) => (
          <div className="review-touch" key={`${touch.ts}-${index}`}>
            <p className="review-touch-head"><strong>{touch.tool}</strong> <span className="muted">· {ago(touch.ts, now)}</span></p>
            {touch.reasoning && <blockquote title="The agent’s last message before this edit">{touch.reasoning}</blockquote>}
            {touch.prompt && <p className="review-touch-prompt"><span className="muted">During: </span>{touch.prompt}</p>}
          </div>
        ))}
        {file && file.risk.length > 0 && <ul className="review-risks">{file.risk.map((flag) => <li key={flag.kind} className={`review-flag-${flag.severity}`}>{flag.message}</li>)}</ul>}
      </section>
      {workspace.evidence.length > 0 && <section className="review-evidence">
        <h3>Claims vs. evidence</h3>
        <ul>{workspace.evidence.map((warning) => <li key={warning.kind}>{warning.message}</li>)}</ul>
      </section>}
      <section>
        <h3>Checks in this scope</h3>
        {workspace.checks.length === 0 ? <p className="muted">No test, build or lint run was recorded.</p> : (
          <ul className="review-checks">{workspace.checks.map((check, index) => (
            <li key={`${check.ts}-${index}`} className={`review-check-${check.outcome}`}><span role="img" aria-label={check.outcome}><Icon name={OUTCOME[check.outcome] ?? 'help'} size={13} /></span> <code>{check.command}</code> <span className="muted">{ago(check.ts, now)}</span></li>
          ))}</ul>
        )}
      </section>
      {workspace.prompt && <section><h3>Request</h3><p className="review-quote">{workspace.prompt}</p></section>}
      {workspace.summary && <section><h3>Agent’s summary</h3><p className="review-quote">{workspace.summary}</p></section>}
      {workspace.reviewers.length > 0 && <section>
        <h3>Second opinions</h3>
        <ul className="review-reviewers">{workspace.reviewers.map((reviewer) => <li key={reviewer.agentId}>
          {reviewer.name} <span className="muted">· {reviewer.status} · {reviewer.findings} finding(s)</span>
          {reviewer.status !== 'stopped' && <button type="button" className="btn btn-small" title="End this reviewer agent. Its findings stay in the review." onClick={() => onStopReviewer(reviewer.agentId)}>Stop</button>}
        </li>)}</ul>
      </section>}
    </aside>
  );
}
