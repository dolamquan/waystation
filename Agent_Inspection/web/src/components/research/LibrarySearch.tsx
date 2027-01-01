import { useEffect, useState, type ReactNode } from 'react';
import type { LibraryHit } from '../../../../shared/vaults.ts';
import { Icon } from '../Icon.tsx';
import { messageOf, researchApi } from './researchApi.ts';

const DELAY_MS = 180;
const GROUPS: readonly { readonly in: LibraryHit['in']; readonly label: string }[] = [{ in: 'source', label: 'In sources' }, { in: 'note', label: 'In notes' }, { in: 'vault', label: 'In the vault' }];

type Props = { readonly projectId: string; readonly hasVault: boolean; readonly onOpen: (hit: LibraryHit) => void; /** Shown while nothing is searched. */ readonly children: ReactNode };

/** Searches the words inside the project's sources and notes, and its vault. */
export function LibrarySearch({ projectId, hasVault, onOpen, children }: Props) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<readonly LibraryHit[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    const typed = query.trim();
    if (!typed) { setHits(undefined); setError(''); return undefined; }
    let active = true;
    const timer = setTimeout(() => {
      researchApi.search(projectId, typed).then((found) => { if (active) { setHits(found); setError(''); } }, (cause: unknown) => { if (active) setError(messageOf(cause)); });
    }, DELAY_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [projectId, query]);
  const isSearching = !!query.trim();
  return <>
    <div className="research-search"><Icon name="search" size={13} />
      <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} aria-label={hasVault ? 'Search sources, notes and the vault' : 'Search sources and notes'} placeholder={hasVault ? 'Search everything' : 'Search sources and notes'} /></div>
    {error && <p className="research-error" role="alert">{error}</p>}
    {isSearching && !error && hits?.length === 0 && <p className="research-hint">Nothing matched. Try fewer or other words.</p>}
    {isSearching ? GROUPS.map((group) => {
      const found = hits?.filter((hit) => hit.in === group.in) ?? [];
      return found.length > 0 && <section key={group.in} aria-label={group.label}><header><h2>{group.label} <span>{found.length}</span></h2></header>
        <ul>{found.map((hit, index) => <li key={`${hit.path}-${index}`} className="research-item research-hit"><button onClick={() => onOpen(hit)}>
          <strong>{hit.in === 'source' && <code>{hit.sourceId}</code>} {hit.title}</strong><small>{hit.page ? `p.${hit.page} · ` : hit.heading ? `${hit.heading} · ` : ''}{hit.text}</small></button></li>)}</ul></section>;
    }) : children}
  </>;
}
