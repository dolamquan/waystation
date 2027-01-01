import { useEffect, useState } from 'react';
import type { VaultStatus } from '../../../../shared/vaults.ts';
import { messageOf, vaultsApi } from '../vaults/vaultsApi.ts';

/** The vaults to choose from, or why they could not be read. */
export function useVaults(): { readonly vaults: readonly VaultStatus[]; readonly error: string; readonly isLoading: boolean } {
  const [state, setState] = useState<{ vaults: readonly VaultStatus[]; error: string; isLoading: boolean }>({ vaults: [], error: '', isLoading: true });
  useEffect(() => {
    let active = true;
    vaultsApi.view().then(({ vaults }) => { if (active) setState({ vaults, error: '', isLoading: false }); }, (cause: unknown) => { if (active) setState({ vaults: [], error: messageOf(cause), isLoading: false }); });
    return () => { active = false; };
  }, []);
  return state;
}

/** Where a project keeps its notes. */
export function ProjectVault({ value, hasNotes, onChange }: { readonly value: string; readonly hasNotes: boolean; readonly onChange: (vaultId: string) => void }) {
  const { vaults, error, isLoading } = useVaults();
  return <label>Obsidian vault
    <select className="text-input" value={value} disabled={isLoading} onChange={(event) => onChange(event.target.value)}>
      <option value="">None: keep notes in Waystation</option>
      {vaults.map((vault) => <option key={vault.id} value={vault.id} disabled={vault.missing}>{vault.name}{vault.missing ? ' (folder not found)' : ''}</option>)}
      {value && !isLoading && !vaults.some((vault) => vault.id === value) && <option value={value}>A vault that is no longer connected</option>}
    </select>
    <small className="research-hint">{error || (value
      ? `Notes are kept in the vault, under Research.${hasNotes ? ' Notes you already have move with this choice.' : ''} The project's agent can search the whole vault, if the vault allows it, and it can also search the web.`
      : vaults.length || isLoading ? 'With a vault, the notes appear in Obsidian and the agent can search your other notes and papers.' : 'To use one, close this and open Vaults on the Research page.')}</small>
  </label>;
}
