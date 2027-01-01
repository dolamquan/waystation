import { useState } from 'react';
import { api, type PendingInterception } from '../../api.ts';
import { Icon } from '../Icon.tsx';
import { editPreview, HeldEditDiff } from '../review/HeldEditDiff.tsx';
import './reviewPanel.css';

type Notify = (text: string, kind?: 'ok' | 'error') => void;

const DEFAULT_REJECTION = 'The operator declined this change in review. Do not retry it as is; ask what they want instead.';
/** Room for a long instruction, under the daemon's own limit on a deny message. */
const MAX_NOTE = 4000;

/** What the held tool call would do, in the most readable form: a diff, a command, or the raw input. */
function HeldChange({ item }: { readonly item: PendingInterception }) {
  const preview = editPreview(item.toolName, item.input);
  if (preview) return <HeldEditDiff preview={preview} />;
  const command = typeof item.input.command === 'string' ? item.input.command : undefined;
  if (command) return <pre className="review-tile-command"><span aria-hidden="true">$ </span>{command}</pre>;
  return <pre className="code-view review-tile-json">{JSON.stringify(item.input, null, 2)}</pre>;
}

const describe = (item: PendingInterception): string => {
  const preview = editPreview(item.toolName, item.input);
  if (preview) return `${preview.kind === 'write' ? 'Write' : 'Edit'} ${preview.path.split(/[\\/]/).pop() ?? preview.path}`;
  if (typeof item.input.command === 'string') return `Run a ${item.toolName} command`;
  return `Use ${item.toolName}`;
};

/**
 * The side panel's Waiting view: what the agent wants to change next, held until the operator approves it or tells
 * the agent what to do instead (the note reaches the agent as the reason the change was declined). Approving lets
 * only that one change through; the agent's next change waits here again until review mode is switched off.
 */
export function ReviewWaiting({ held, reviewOn, notify, onReviewMode }: {
  /** This agent's held tool calls, oldest first. */
  readonly held: readonly PendingInterception[];
  /** Review mode: the agent's changes wait here for approval. */
  readonly reviewOn: boolean;
  readonly notify: Notify;
  readonly onReviewMode: (on: boolean) => void;
}) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const current = held[0];

  const decide = async (work: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await work();
      setNote('');
      notify(done);
    } catch (error) {
      notify((error as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const approve = (item: PendingInterception) => void decide(() => api.decide(item.id, { behavior: 'allow' }), 'Approved: the agent carries on.');
  const approveAll = () => void decide(async () => { for (const item of held) await api.decide(item.id, { behavior: 'allow' }); }, `Approved ${held.length} changes.`);
  const reject = (item: PendingInterception) => void decide(
    () => api.decide(item.id, { behavior: 'deny', message: note.trim() || DEFAULT_REJECTION }),
    note.trim() ? 'Sent: the agent will follow your note instead.' : 'Rejected: the change was not made.',
  );

  if (!current && !reviewOn) {
    return <div className="review-tile review-tile-idle">
      <p className="review-tile-state"><Icon name="info" size={16} /> The agent makes changes without waiting.</p>
      <p className="review-tile-hint">Turn on review mode to approve each edit, file write and command before it happens. Reading and searching are never held. Everything it already changed is under Changes.</p>
      <button type="button" className="btn btn-go" onClick={() => onReviewMode(true)}>Hold each change for my approval</button>
    </div>;
  }
  if (!current) {
    return <div className="review-tile review-tile-idle">
      <p className="review-tile-state"><Icon name="check" size={16} /> Nothing waiting for you.</p>
      <p className="review-tile-hint">The agent can read and search freely. Its next edit, file write or command will appear here and wait for your approval.</p>
    </div>;
  }

  return <div className="review-tile" role="region" aria-label="Change waiting for your approval">
    <p className="review-tile-state review-tile-waiting">
      <Icon name="alert" size={16} /> <strong>{describe(current)}</strong>
      {held.length > 1 && <span className="review-tile-count">+{held.length - 1} more waiting</span>}
    </p>
    <div className="review-tile-change"><HeldChange item={current} /></div>
    <label className="review-tile-note">Or tell the agent what to do instead
      <textarea className="text-input" rows={2} value={note} maxLength={MAX_NOTE} disabled={busy}
        placeholder="e.g. Keep the old API and add a wrapper instead"
        onChange={(event) => setNote(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); reject(current); } }} />
    </label>
    <div className="review-tile-actions">
      <button type="button" className="btn btn-go" disabled={busy} onClick={() => approve(current)}>Approve</button>
      <button type="button" className="btn btn-danger" disabled={busy} onClick={() => reject(current)}
        title="The change is not made; your note (if any) reaches the agent as the reason.">{note.trim() ? 'Send instead' : 'Reject'}</button>
      {held.length > 1 && <button type="button" className="btn" disabled={busy} onClick={approveAll}>Approve all {held.length}</button>}
    </div>
  </div>;
}
