import { useCallback, useEffect, useState } from 'react';
import type { VaultsView } from '../../../../shared/vaults.ts';
import type { Agent } from '../../api.ts';
import { researchApi } from '../research/researchApi.ts';
import { messageOf, vaultsApi } from './vaultsApi.ts';

const NONE = 'none';

/** Which Obsidian vault one agent uses. Shown only when a vault is connected. */
export function AgentVault({ agent, notify }: { readonly agent: Agent; readonly notify: (text: string, kind?: 'ok' | 'error') => void }) {
  const [view, setView] = useState<VaultsView>();
  /** A research agent uses the vault of its project, which is chosen there. */
  const [isResearch, setIsResearch] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const [next, projects] = await Promise.all([vaultsApi.view(), researchApi.list()]);
      setIsResearch(projects.some((project) => project.agentId === agent.id)); setView(next);
    } catch (cause) { notify(messageOf(cause), 'error'); }
  }, [agent.id, notify]);
  useEffect(() => { void refresh(); }, [refresh]);
  if (!view?.vaults.length || isResearch) return null;
  const own = view.assignments.find((item) => item.id === `agent:${agent.id}`);
  const choose = async (value: string) => {
    try { await vaultsApi.assign({ agentId: agent.id }, value === NONE ? null : value || undefined, agent.name); notify('Vault saved'); }
    catch (cause) { notify(messageOf(cause), 'error'); }
    await refresh();
  };
  return <label className="detail-vault">Obsidian vault
    <select className="text-input" value={own ? own.vaultId ?? NONE : ''} onChange={(event) => void choose(event.target.value)}>
      <option value="">Same as its folder, or the default</option>
      {view.vaults.map((vault) => <option key={vault.id} value={vault.id}>{vault.name}</option>)}
      <option value={NONE}>No vault</option>
    </select></label>;
}
