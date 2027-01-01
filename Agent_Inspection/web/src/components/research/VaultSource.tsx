import { useEffect, useMemo, useState } from 'react';
import type { ResearchSource } from '../../../../shared/research.ts';
import type { VaultFile } from '../../../../shared/vaults.ts';
import { messageOf, vaultsApi } from '../vaults/vaultsApi.ts';
import { useVaults } from './ProjectVault.tsx';
import type { NewSourceInput } from './researchApi.ts';

const MAX_SHOWN = 40;

type Props = {
  readonly vaultId?: string;
  readonly sources: readonly ResearchSource[];
  readonly busy?: string;
  readonly onAdd: (input: NewSourceInput, key: string) => void;
};

/** Notes and papers in a vault, each one click away from being a source. */
export function VaultSource({ vaultId, sources, busy, onAdd }: Props) {
  const { vaults, error: vaultsError, isLoading } = useVaults();
  const [chosen, setChosen] = useState(vaultId ?? '');
  const [found, setFound] = useState<{ readonly id: string; readonly files: readonly VaultFile[] }>();
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  const ready = vaults.filter((vault) => !vault.missing);
  const id = ready.find((vault) => vault.id === chosen)?.id ?? ready.find((vault) => vault.isDefault)?.id ?? ready[0]?.id;
  useEffect(() => {
    if (!id) return undefined;
    let active = true;
    vaultsApi.files(id).then((files) => { if (active) { setFound({ id, files }); setError(''); } }, (cause: unknown) => { if (active) setError(messageOf(cause)); });
    return () => { active = false; };
  }, [id]);
  const files = found?.id === id ? found?.files : undefined;
  const shown = useMemo(() => {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
    // Papers first: that is what a source usually is.
    return (files ?? []).filter((file) => words.every((word) => file.path.toLowerCase().includes(word))).sort((a, b) => Number(b.kind === 'pdf') - Number(a.kind === 'pdf') || b.modifiedAt - a.modifiedAt);
  }, [files, filter]);
  if (!isLoading && !id) return <p className="research-hint">{vaultsError || 'No vault is connected yet. Add one under Vaults on the Research page.'}</p>;
  return <div className="research-add-vault">
    <div className="research-add-search">
      {ready.length > 1 && <select className="text-input" aria-label="Vault" value={id} onChange={(event) => setChosen(event.target.value)}>{ready.map((vault) => <option key={vault.id} value={vault.id}>{vault.name}</option>)}</select>}
      <input className="text-input" value={filter} onChange={(event) => setFilter(event.target.value)} aria-label="Filter files" placeholder="Filter by name or folder" />
    </div>
    {error && <p className="research-error" role="alert">{error}</p>}
    {!files && !error && <p role="status">Reading the vault…</p>}
    <ul className="research-papers" aria-label="Vault files">
      {files && !shown.length && <li>No file matches.</li>}
      {shown.slice(0, MAX_SHOWN).map((file) => {
        const isAdded = sources.some((source) => source.vaultId === id && source.vaultPath === file.path);
        return <li key={file.path}><div><strong>{file.title}</strong><small>{file.kind === 'pdf' ? 'Paper' : 'Note'} · {file.path}</small></div>
          <button className="btn btn-small" disabled={isAdded || !!busy} onClick={() => onAdd({ vaultFile: { vaultId: id!, path: file.path } }, file.path)}>{isAdded ? 'Added' : busy === file.path ? 'Adding…' : 'Add'}</button></li>;
      })}
      {shown.length > MAX_SHOWN && <li>{shown.length - MAX_SHOWN} more. Type part of a name to find them.</li>}
    </ul>
  </div>;
}
