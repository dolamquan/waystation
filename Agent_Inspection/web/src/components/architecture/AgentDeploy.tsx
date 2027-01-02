import { useEffect, useState } from 'react';
import type { ArchitectureNode } from '../../../../shared/architecture.ts';
import type { AgentDeployment, AgentPlatformState } from '../../../../shared/agentPlatform.ts';
import type { ToolManifestEntry } from '../../../../shared/agentRuns.ts';
import { request } from '../../api.ts';
import { Icon } from '../Icon.tsx';
import { capName } from './AgentPlatform.tsx';
import { ToolsTheModelSees } from './AgentTools.tsx';
import { StageBadge, stageOf } from './AgentReleases.tsx';
import { deployBlockedReason, deployStatus, isChatOnlyRefusal } from './deployInsights.ts';

const enc = encodeURIComponent;
interface Preview { key: string; tools?: ToolManifestEntry[]; error?: string }

interface DeployTarget { node: ArchitectureNode; documentId: string; revision: number; project: string; dirty: boolean }

/** One preview and deploy state for the inspector: the deploy bar and the capability list both read it. */
export function useAgentDeployment({ node, documentId, revision, project, dirty }: DeployTarget) {
  const [state, setState] = useState<AgentPlatformState>(); const [environmentId, setEnvironmentId] = useState(''); const [error, setError] = useState(''); const [isDeploying, setIsDeploying] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  useEffect(() => { let active = true; void request<AgentPlatformState>('GET', `/api/agent-platform?project=${enc(project)}`).then(next => { if (active) { setState(next); setEnvironmentId(next.environments[0]?.id ?? ''); } }, e => { if (active) setError((e as Error).message); }); return () => { active = false; }; }, [project]);
  const hasRuntime = !!node.runtime;
  const previewKey = `${documentId}:${node.id}:${revision}:${environmentId}`;
  // Preview the saved draft whenever it or the environment changes: the same checks and tool list a deploy would use.
  useEffect(() => {
    if (!environmentId || !hasRuntime || dirty) return;
    let active = true;
    void request<{ tools: ToolManifestEntry[] }>('POST', `/api/architectures/${enc(documentId)}/nodes/${enc(node.id)}/deployment-preview`, { environmentId })
      .then(result => { if (active) setPreview({ key: previewKey, tools: result.tools }); }, e => { if (active) setPreview({ key: previewKey, error: (e as Error).message }); });
    return () => { active = false; };
  }, [previewKey, environmentId, hasRuntime, dirty, documentId, node.id]);
  const currentPreview = preview?.key === previewKey ? preview : undefined;
  const latest = state?.deployments.filter(d => d.architectureId === documentId && d.nodeId === node.id).sort((a, b) => b.version - a.version)[0];
  const deploy = async (): Promise<string | undefined> => {
    setIsDeploying(true); setError('');
    try { return (await request<{ deployment: AgentDeployment }>('POST', `/api/architectures/${enc(documentId)}/nodes/${enc(node.id)}/deploy`, { expectedRevision: revision, environmentId })).deployment.id; }
    catch (e) { setError((e as Error).message); return undefined; } finally { setIsDeploying(false); }
  };
  return { state, environmentId, setEnvironmentId, error, isDeploying, hasRuntime, latest, deploy, preview: currentPreview, previewError: currentPreview?.error ?? '' };
}
type AgentDeploymentState = ReturnType<typeof useAgentDeployment>;

/** Deploy status and the deploy button, first thing in the agent inspector. */
export function AgentDeployBar({ deployment, revision, dirty, onDeployment }: { deployment: AgentDeploymentState; revision: number; dirty: boolean; onDeployment: (id: string) => void }) {
  const { state, latest, environmentId, setEnvironmentId, isDeploying, error, deploy } = deployment;
  const blocked = deployBlockedReason({ ...deployment, dirty }); const { title, detail } = deployStatus(latest, revision, state ? 'ready' : error ? 'failed' : 'loading');
  const isCurrent = latest?.revision === revision; const environments = state?.environments ?? [];
  return <section className="agent-deploy-bar" aria-label="Deploy this agent">
    <div className="agent-deploy-status"><strong>{title}</strong>{latest && <StageBadge stage={stageOf(latest)} />}<p>{detail}</p></div>
    {environments.length > 1 && <label>Deployment environment<select aria-label="Deployment environment" className="text-input" value={environmentId} onChange={e => setEnvironmentId(e.target.value)}>{environments.map(env => <option key={env.id} value={env.id}>{env.name}{env.sandbox ? ' · code execution' : ''}</option>)}</select></label>}
    <div className="arch-actions">
      <button type="button" className={`btn btn-small ${isCurrent ? '' : 'btn-go'}`} disabled={isDeploying || !environmentId || !!blocked} aria-describedby={blocked ? 'agent-deploy-blocked' : undefined} onClick={() => { void deploy().then(id => { if (id) onDeployment(id); }); }}><Icon name="play" size={14} />{isDeploying ? 'Deploying…' : latest ? 'Deploy new version' : 'Deploy'}</button>
      {latest && <button type="button" className="btn btn-small" onClick={() => onDeployment(latest.id)}>Open deployment</button>}
    </div>
    {blocked && <p id="agent-deploy-blocked" className="agent-deploy-blocked" role="status">{blocked}</p>}{error && <p className="arch-error" role="alert">{error}</p>}
  </section>;
}

/** Draft bindings refer to immutable published versions, never latest implicitly. */
export function AgentCapabilityBindings({ node, deployment, dirty, save, onLibrary }: { node: ArchitectureNode; deployment: AgentDeploymentState; dirty: boolean; save: (node: ArchitectureNode) => Promise<boolean>; onLibrary: () => void }) {
  const { state, environmentId, hasRuntime, preview, previewError } = deployment;
  const [capabilityId, setCapabilityId] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const attach = async () => { const capability = state?.capabilities.find(c => c.id === capabilityId); if (!capability) return; setBusy(true); setError(''); try { await save({ ...node, capabilities: [...(node.capabilities ?? []).filter(c => c.id !== capability.id), { id: capability.id, version: capability.version }] }); setCapabilityId(''); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  const showPreview = hasRuntime && !dirty && !!environmentId;
  return <section className="platform-draft-deployment" aria-label="Agent capabilities"><p>Attach a saved version of a skill, tool or memory. Deploy again to use changes made here.</p>
    <ul className="platform-bindings">{node.capabilities?.map(ref => { const cap = state?.capabilities.find(c => c.id === ref.id); return <li key={ref.id}><span>{cap?.name ?? ref.id} · v{ref.version}{cap && cap.version > ref.version ? ` · v${cap.version} available` : ''}</span><button className="btn btn-small" disabled={busy || dirty} onClick={() => { void save({ ...node, capabilities: node.capabilities!.filter(c => c.id !== ref.id) }); }}>Detach</button></li>; })}</ul>
    <div className="platform-binding-actions"><label>Published capability<select aria-label="Published capability" className="text-input" value={capabilityId} onChange={e => setCapabilityId(e.target.value)}><option value="">Choose a capability</option>{state?.capabilities.map(c => <option key={c.id} value={c.id}>{c.name} · v{c.version} · {capName(c)}</option>)}</select></label><button className="btn btn-small" disabled={!capabilityId || dirty || busy} onClick={() => { void attach(); }}>Attach version</button><button className="btn btn-small" onClick={onLibrary}>Manage capabilities</button></div>
    {showPreview && <ToolsTheModelSees tools={preview?.tools} loading={!preview} error={isChatOnlyRefusal(previewError) ? 'Attached tools are hidden from the model because tool access is “Conversation only”. Change Tool access above, or detach the tools.' : previewError} />}
    {!hasRuntime && <p className="platform-help">Save the agent with a brain to preview its tools.</p>}
    {dirty && <p className="platform-help">Save agent changes before attaching capabilities or previewing tools.</p>}{error && <p className="arch-error" role="alert">{error}</p>}</section>;
}
