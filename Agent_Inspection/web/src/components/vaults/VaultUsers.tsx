import { useState } from 'react';
import type { VaultAssignment, VaultStatus } from '../../../../shared/vaults.ts';
import type { Agent } from '../../api.ts';
import { useProjectFolders } from '../../projectFolders.ts';
import { Icon } from '../Icon.tsx';
import { vaultsApi, type VaultUserKey } from './vaultsApi.ts';

export type Run = (work: () => Promise<unknown>, done?: string) => Promise<boolean>;

const keyOf = (id: string): VaultUserKey => (id.startsWith('agent:') ? { agentId: id.slice(6) } : { folder: id.slice(7) });

type Props = {
  readonly vault: VaultStatus;
  readonly assignments: readonly VaultAssignment[];
  readonly agents: readonly Agent[];
  readonly run: Run;
};

/** Who uses a vault, and giving it to more agents or whole folders. */
export function VaultUsers({ vault, assignments, agents, run }: Props) {
  const folders = useProjectFolders();
  const [chosen, setChosen] = useState('');
  const own = assignments.filter((item) => item.vaultId === vault.id);
  const has = (id: string) => own.some((item) => item.id === id);
  const paths = [...new Set([...folders.map((folder) => folder.path), ...agents.flatMap((agent) => (agent.cwd ? [agent.cwd] : []))])].sort();
  const agentChoices = agents.filter((agent) => agent.status !== 'stopped' && !has(`agent:${agent.id}`));
  const give = async () => {
    const agent = agents.find((item) => `agent:${item.id}` === chosen);
    const label = agent ? agent.name : chosen.slice(7);
    if (await run(() => vaultsApi.assign(keyOf(chosen), vault.id, label), `${label} now uses ${vault.name}`)) setChosen('');
  };
  return <div className="vault-users">
    <ul>
      {vault.isDefault && <li><Icon name="agent" size={14} /><span>Every agent without a vault of its own</span></li>}
      {vault.projects.map((project) => <li key={project.id}><Icon name="book" size={14} /><span>Research: {project.title}</span></li>)}
      {own.map((item) => <li key={item.id}><Icon name={item.id.startsWith('agent:') ? 'agent' : 'folder'} size={14} /><span>{agents.find((agent) => `agent:${agent.id}` === item.id)?.name ?? item.label}</span>
        <button className="icon-btn" aria-label={`Stop giving this vault to ${item.label}`} title="Remove" onClick={() => void run(() => vaultsApi.assign(keyOf(item.id), undefined, item.label), `${item.label} uses the default vault again`)}><Icon name="close" size={12} /></button></li>)}
      {!vault.isDefault && !vault.projects.length && !own.length && <li className="vault-hint">No one yet.</li>}
    </ul>
    <div className="vault-give">
      <select className="text-input" aria-label="Agent or folder" value={chosen} onChange={(event) => setChosen(event.target.value)}>
        <option value="">Choose an agent or a folder</option>
        {agentChoices.length > 0 && <optgroup label="Agents">{agentChoices.map((agent) => <option key={agent.id} value={`agent:${agent.id}`}>{agent.name} · {agent.project}</option>)}</optgroup>}
        {paths.length > 0 && <optgroup label="Every agent working in">{paths.map((path) => <option key={path} value={`folder:${path}`}>{path}</option>)}</optgroup>}
      </select>
      <button className="btn" disabled={!chosen} onClick={() => void give()}>Give this vault</button>
    </div>
    <p className="vault-hint">An agent's own vault comes first, then its folder's, then the default. A research project's agent uses the vault chosen in that project. Folders count for agents started by Waystation; a session that connects to the Waystation MCP by itself uses the default vault.</p>
  </div>;
}
