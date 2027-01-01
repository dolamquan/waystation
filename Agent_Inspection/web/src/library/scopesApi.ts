import { request } from '../api.ts';
import type { LibraryScope, LibraryScopesView, ScopedKind, ScopedLoadout } from '../../../daemon/library/types.ts';

export type { LibraryScope, LibraryScopesView, ScopedKind, ScopedLoadout };

export const scopesApi = {
  list: () => request<{ scopes: LibraryScopesView }>('GET', '/api/library/scopes'),
  set: (kind: ScopedKind, id: string, scope: LibraryScope) =>
    request<{ ok: true; scope: LibraryScope }>('POST', `/api/library/scopes/${kind}/${encodeURIComponent(id)}`, scope),
  /** The skills and docs an agent started in this folder gets unless the operator changes it. */
  defaults: (cwd: string) => request<{ loadout: ScopedLoadout }>('POST', '/api/library/defaults', { cwd }),
};
