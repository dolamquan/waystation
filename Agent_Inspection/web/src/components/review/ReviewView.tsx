import { useCallback, useEffect, useState } from 'react';
import type { ReviewInboxItem } from '../../../../shared/review.ts';
import { reviewApi } from '../../reviewApi.ts';
import { ReviewWorkspace } from './ReviewWorkspace.tsx';
import { ReviewHistoryDetail, ReviewHistoryList, useReviewHistory } from './ReviewHistory.tsx';
import { RequireReviewSwitch } from './ReviewHoldPanel.tsx';
import { Icon } from '../Icon.tsx';

const INBOX_REFRESH_MS = 20_000;

/** Agents with changes since their last approval; polled for the sidebar and top-bar badge. */
export function useReviewInbox(enabled: boolean) {
  const [items, setItems] = useState<readonly ReviewInboxItem[]>([]);
  const refresh = useCallback(async () => {
    try { setItems((await reviewApi.inbox()).items); } catch { /* the daemon is offline: keep the last list */ }
  }, []);
  useEffect(() => {
    if (!enabled) return undefined;
    void refresh();
    const timer = setInterval(() => { void refresh(); }, INBOX_REFRESH_MS);
    return () => clearInterval(timer);
  }, [enabled, refresh]);
  return { items, refresh };
}

interface ReviewViewProps {
  readonly items: readonly ReviewInboxItem[];
  readonly agentId?: string;
  readonly onSelectAgent: (agentId: string | undefined) => void;
  readonly onOpenAgent: (agentId: string) => void;
  readonly onRefreshInbox: () => void;
  readonly now: number;
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
}

function ago(ts: number | undefined, now: number): string {
  if (!ts) return '—';
  const minutes = Math.max(0, Math.round((now - ts) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

function ReviewInbox({ items, now, onSelect }: { readonly items: readonly ReviewInboxItem[]; readonly now: number; readonly onSelect: (agentId: string) => void }) {
  if (items.length === 0) return <p className="review-empty">Nothing to review. Agents appear here when they change files after your last approval.</p>;
  return (
    <ul className="review-inbox" aria-label="Agents to review">
      {items.map((item) => (
        <li key={item.agentId}>
          <button onClick={() => onSelect(item.agentId)}>
            <span className="review-inbox-name"><strong>{item.name}</strong><span className="muted"> · {item.vendor} · {item.project}</span></span>
            <span className="review-inbox-meta">
              <span>{item.filesTouched} file(s)</span>
              {item.risky > 0 && <span className="review-flag review-flag-high">{item.risky} risky</span>}
              {item.pendingComments > 0 && <span className="review-count">{item.pendingComments} pending</span>}
              {item.proposedFindings > 0 && <span className="review-badge">{item.proposedFindings} finding(s)</span>}
              {item.awaitingReview && <span className="review-flag review-flag-medium">waiting for your review</span>}
              {item.gate && <span className="review-badge" title="Commits and pushes wait for your approval">gated</span>}
              <span className="muted">{item.status} · changed {ago(item.lastTouchedAt, now)}{item.approvedAt ? ` · approved ${ago(item.approvedAt, now)}` : ''}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * The Review page: the "Require my review" switch, the inbox across every agent, one agent's review workspace,
 * and the history of finished reviews. A decided review closes and moves to history; it can be reopened or removed there.
 */
export function ReviewView({ items, agentId, onSelectAgent, onOpenAgent, onRefreshInbox, now, notify }: ReviewViewProps) {
  const [historyId, setHistoryId] = useState<string>();
  const [historyKey, setHistoryKey] = useState(0);
  const history = useReviewHistory(!agentId && !historyId, historyKey + items.length);
  const backToList = () => { onSelectAgent(undefined); setHistoryId(undefined); onRefreshInbox(); setHistoryKey((key) => key + 1); };
  const remove = async (id: string) => {
    try { await reviewApi.removeHistory(id); notify('Removed from review history.'); await history.refresh(); }
    catch (cause) { notify((cause as Error).message, 'error'); }
  };
  if (historyId) return <ReviewHistoryDetail key={historyId} id={historyId} onBack={backToList} onRemoved={backToList} notify={notify} />;
  if (!agentId) {
    return (
      <div className="review-page">
        <RequireReviewSwitch notify={notify} onChanged={onRefreshInbox} />
        <ReviewInbox items={items} now={now} onSelect={onSelectAgent} />
        <ReviewHistoryList entries={history.entries} error={history.error} onOpen={setHistoryId} onRemove={(id) => void remove(id)} />
      </div>
    );
  }
  return (
    <div className="review-page">
      <button className="btn btn-small review-back" onClick={backToList}><Icon name="back" size={14} />All reviews ({items.length})</button>
      <ReviewWorkspace key={agentId} agentId={agentId} now={now} notify={notify} onOpenAgent={onOpenAgent} onDone={backToList} />
    </div>
  );
}
