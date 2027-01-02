import { useContext, useState } from 'react';
import { smallestChange, type DocChange, type DocEdit } from '../../../../shared/googleDoc.ts';
import { Icon } from '../Icon.tsx';
import { DocContext } from './docContext.ts';
import { messageOf, researchApi } from './researchApi.ts';

const AROUND = 90;
const STATUS: Readonly<Record<DocEdit['status'], string>> = { pending: 'Not applied yet', applied: 'Saved in Google Docs', discarded: 'Discarded', failed: 'Not saved' };

/** The words before and after, with only what differs marked. */
function Change({ change: { find, replace, before: ahead = '', after: behind = '' } }: { readonly change: DocChange }) {
  const { from, removed, added } = smallestChange(find, replace);
  const before = ahead + find.slice(0, from);
  const after = find.slice(from + removed.length) + behind;
  return <p>{!find && <small>At the end of the document</small>}
    {before.length > AROUND ? `…${before.slice(-AROUND)}` : before}
    {removed && <del>{removed}</del>}{added && <ins>{added}</ins>}
    {after.length > AROUND ? `${after.slice(0, AROUND)}…` : after}</p>;
}

/** How much there is to look at, so that nothing further down is missed. */
function sizeOf(changes: readonly DocChange[]): string {
  const parts = changes.map(({ find, replace }) => smallestChange(find, replace));
  const count = (key: 'added' | 'removed') => parts.reduce((sum, part) => sum + part[key].length, 0).toLocaleString();
  return `${changes.length} change${changes.length === 1 ? '' : 's'}: ${count('added')} characters added, ${count('removed')} removed`;
}

/** A change the agent suggests to a Google document. Only a click here writes it. */
export function DocEditCard({ projectId, id, title }: { readonly projectId: string; readonly id: string; readonly title: (sourceId: string) => string | undefined }) {
  const { edits, onChanged } = useContext(DocContext);
  const [saving, setSaving] = useState<'apply' | 'discard'>();
  const [error, setError] = useState('');
  const edit = edits.find((item) => item.id === id);
  if (!edit) return <p className="research-hint">This suggested change is no longer kept.</p>;
  const decide = async (apply: boolean) => {
    setSaving(apply ? 'apply' : 'discard'); setError('');
    try { await researchApi.decideDocEdit(projectId, id, apply); } catch (cause) { setError(messageOf(cause)); }
    finally { setSaving(undefined); onChanged(); }
  };
  const isOpen = edit.status === 'pending' || saving;
  return <section className="research-visual research-docedit" aria-label={`Suggested change: ${edit.summary}`}>
    <header><Icon name="edit" size={14} /><div><strong>{edit.summary}</strong><small>{title(edit.sourceId) ?? `${edit.sourceId}, which was removed`} · {sizeOf(edit.changes)}</small></div></header>
    <div className="research-docedit-changes">{edit.changes.map((change, index) => <Change key={index} change={change} />)}</div>
    {(error || (!isOpen && edit.problem)) && <p className="research-error" role="alert">{error || edit.problem}</p>}
    <footer>{isOpen ? <><button type="button" className="btn btn-small btn-go" disabled={!!saving} onClick={() => void decide(true)}>{saving === 'apply' ? 'Saving…' : 'Apply to Google Doc'}</button>
      <button type="button" className="btn btn-small" disabled={!!saving} onClick={() => void decide(false)}>Discard</button></>
      : <span data-status={edit.status} role="status">{STATUS[edit.status]}</span>}</footer>
  </section>;
}
