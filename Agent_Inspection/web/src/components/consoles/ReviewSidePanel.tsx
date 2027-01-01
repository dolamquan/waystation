import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { PendingInterception } from '../../api.ts';
import { Icon } from '../Icon.tsx';
import { ReviewWorkspace } from '../review/ReviewWorkspace.tsx';
import { ReviewWaiting } from './ReviewWaiting.tsx';
import './reviewPanel.css';

type Notify = (text: string, kind?: 'ok' | 'error') => void;
type Tab = 'waiting' | 'changes';

/** World-space widths: narrow stacks files, diff and context; wide lays them side by side. */
export const REVIEW_PANEL_WIDTH = 560;
export const REVIEW_PANEL_WIDE = 1080;
/** Space between the agent's tile and its panel, in world units. */
export const REVIEW_PANEL_GAP = 12;
/** Shorter agents still get a panel tall enough to read a diff. */
export const REVIEW_PANEL_MIN_HEIGHT = 520;

export interface PanelPlacement {
  readonly left: number;
  readonly top: number;
  readonly height: number;
  readonly zoom: number;
  readonly zIndex: number;
}

/**
 * Review for one agent, docked to the right of its tile and moving with it: the change waiting for approval
 * (review mode) and everything it has changed (the full review workspace: diff, line comments, approve, revert,
 * second opinion, rules, history). The panel is drawn at its world size and scaled with the canvas zoom.
 */
export function ReviewSidePanel({ agentId, name, held, reviewOn, now, notify, placement, wide, onWide, onReviewMode, onClose, onActivate }: {
  readonly agentId: string;
  readonly name: string;
  /** This agent's held tool calls, oldest first. */
  readonly held: readonly PendingInterception[];
  readonly reviewOn: boolean;
  readonly now: number;
  readonly notify: Notify;
  readonly placement: PanelPlacement;
  readonly wide: boolean;
  readonly onWide: (wide: boolean) => void;
  readonly onReviewMode: (on: boolean) => void;
  readonly onClose: () => void;
  /** Brings the agent (and so this panel) to the front. */
  readonly onActivate: () => void;
}) {
  const [tab, setTab] = useState<Tab>(held.length > 0 || reviewOn ? 'waiting' : 'changes');
  /** Remounts the workspace after a decision, so it reloads from the new baseline. */
  const [generation, setGeneration] = useState(0);
  // A newly held change pulls the panel to Waiting: it is what the agent is stopped on.
  const heldBefore = useRef(held.length);
  useEffect(() => {
    if (held.length > heldBefore.current) setTab('waiting');
    heldBefore.current = held.length;
  }, [held.length]);

  const width = wide ? REVIEW_PANEL_WIDE : REVIEW_PANEL_WIDTH;
  const outer: CSSProperties = {
    left: placement.left, top: placement.top, zIndex: placement.zIndex,
    width: width * placement.zoom, height: placement.height * placement.zoom,
  };
  // CSS zoom scales the content and its layout box together, so the panel reads like the tile beside it at any zoom.
  const inner = { zoom: placement.zoom, width, height: placement.height } as CSSProperties;

  return <aside className="review-panel" style={outer} onPointerDownCapture={onActivate} aria-label={`Review of ${name}`}>
    <div className="review-panel-inner" style={inner}>
      <header className="review-panel-head">
        <span className={`console-dot ${held.length ? 'console-dot-needs-you' : 'console-dot-ready'}`} aria-hidden="true" />
        <strong className="review-panel-title">Review · {name}</strong>
        <label className="review-panel-switch" title="While on, every edit, file write and command waits here for your approval. Reading and searching are never held.">
          <input type="checkbox" role="switch" checked={reviewOn} onChange={(event) => onReviewMode(event.target.checked)} />
          Approve each change
        </label>
        <button className="icon-btn" onClick={() => onWide(!wide)} aria-label={wide ? 'Narrow the review panel' : 'Widen the review panel'}
          title={wide ? 'Narrow: stack files, diff and context' : 'Widen: files, diff and context side by side'}>
          <Icon name={wide ? 'collapse' : 'expand'} size={15} />
        </button>
        <button className="icon-btn" onClick={onClose} aria-label={`Close the review of ${name}`}
          title={reviewOn ? 'Close the panel. Review mode stays on: the panel comes back when a change waits for you.' : 'Close the panel'}>
          <Icon name="close" size={15} />
        </button>
      </header>
      <div className="review-panel-tabs" role="tablist" aria-label="Review">
        <button role="tab" aria-selected={tab === 'waiting'} onClick={() => setTab('waiting')}>
          Waiting{held.length > 0 && <span className="review-panel-badge">{held.length}</span>}
        </button>
        <button role="tab" aria-selected={tab === 'changes'} onClick={() => setTab('changes')}>Changes</button>
      </div>
      <div className="review-panel-body" role="tabpanel">
        {tab === 'waiting'
          ? <ReviewWaiting held={held} reviewOn={reviewOn} notify={notify} onReviewMode={onReviewMode} />
          : <ReviewWorkspace key={`${agentId}:${generation}`} agentId={agentId} now={now} notify={notify} embedded
            onDone={() => setGeneration((value) => value + 1)} />}
      </div>
    </div>
  </aside>;
}
