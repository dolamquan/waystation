import { useState } from 'react';
import type { DeploymentDetail, DeploymentSummary } from '../../../../shared/agentPlatform.ts';
import { request } from '../../api.ts';
import { Icon } from '../Icon.tsx';
import { removalEffects } from './deployInsights.ts';

interface RemoveDeploymentProps { detail: DeploymentDetail; others: readonly DeploymentSummary[]; onCancel: () => void; onRemoved: (message: string) => void }

export function RemoveDeployment({ detail, others, onCancel, onRemoved }: RemoveDeploymentProps) {
  const [isRemoving, setIsRemoving] = useState(false); const [error, setError] = useState('');
  const { deployment } = detail; const label = `${deployment.name} v${deployment.version}`;
  const remove = async () => {
    setIsRemoving(true); setError('');
    try { await request('POST', `/api/agent-deployments/${encodeURIComponent(deployment.id)}/remove`, {}); onRemoved(`${label} was removed.`); }
    catch (e) { setError((e as Error).message); setIsRemoving(false); }
  };
  return <div className="deployment-remove" role="alertdialog" aria-label={`Remove ${label}`} aria-describedby="deployment-remove-effects" onKeyDown={e => { if (e.key === 'Escape' && !isRemoving) onCancel(); }}>
    <strong>Remove {label}? This cannot be undone.</strong>
    <ul id="deployment-remove-effects">{removalEffects(detail, others).map(effect => <li key={effect}>{effect}</li>)}</ul>
    {error && <p className="arch-error" role="alert">{error}</p>}
    <div className="arch-actions"><button type="button" className="btn btn-small" disabled={isRemoving} onClick={onCancel} autoFocus>Cancel</button><button type="button" className="btn btn-small btn-danger" disabled={isRemoving} onClick={() => { void remove(); }}><Icon name="trash" size={14} />{isRemoving ? 'Removing…' : 'Remove'}</button></div>
  </div>;
}
