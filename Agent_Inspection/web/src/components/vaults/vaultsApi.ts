import type { PassageHit, VaultFile, VaultRecord, VaultsView } from '../../../../shared/vaults.ts';
import { request } from '../../api.ts';

const at = (id: string, rest = ''): string => `/api/vaults/${encodeURIComponent(id)}${rest}`;

export interface VaultDocument { readonly path: string; readonly title: string; readonly kind: 'note' | 'pdf'; readonly text: string }
export type VaultUserKey = { readonly agentId: string } | { readonly folder: string };
type VaultSettings = Partial<Pick<VaultRecord, 'name' | 'writeFolder' | 'agentRead' | 'agentWrite'>> & { readonly isDefault?: true };

export const vaultsApi = {
  view: () => request<VaultsView>('GET', '/api/vaults'),
  create: async (parent: string, name: string) => (await request<{ vault: VaultRecord }>('POST', '/api/vaults/create', { parent, name })).vault,
  connect: async (path: string) => (await request<{ vault: VaultRecord }>('POST', '/api/vaults/connect', { path })).vault,
  update: (id: string, change: VaultSettings) => request('POST', at(id), change),
  locate: (id: string, path: string) => request('POST', at(id, '/locate'), { path }),
  move: (id: string, parent: string) => request<{ record: VaultRecord; isKnownToObsidian: boolean; leftover?: string }>('POST', at(id, '/move'), { parent }),
  open: (id: string, file?: string) => request<{ added: boolean }>('POST', at(id, '/open'), file ? { file } : {}),
  remove: (id: string) => request('POST', at(id, '/remove'), { confirm: true }),
  /** A vault id, null for no vault, undefined to go back to the default one. */
  assign: (user: VaultUserKey, vaultId: string | null | undefined, label: string) => request('POST', '/api/vaults/assign', { ...user, vaultId, label }),
  files: async (id: string) => (await request<{ files: VaultFile[] }>('GET', at(id, '/files'))).files,
  addFile: (id: string, file: { readonly name: string; readonly data: string }) => request<{ path: string }>('POST', at(id, '/files'), file),
  moveFile: (id: string, path: string, vaultId: string, folder: string) => request<{ path: string; vaultId: string }>('POST', at(id, '/files/move'), { path, vaultId, folder }),
  read: (id: string, path: string, page?: number) => request<VaultDocument>('GET', at(id, `/file?path=${encodeURIComponent(path)}${page ? `&page=${page}` : ''}`)),
  search: async (id: string, query: string) => (await request<{ hits: PassageHit[] }>('GET', at(id, `/search?q=${encodeURIComponent(query)}`))).hits,
};

/** What to tell the person after "Open in Obsidian". */
export const openedMessage = (added: boolean, path: string): string | undefined =>
  (added ? undefined : `Obsidian does not know this vault yet. In Obsidian choose "Open folder as vault" and pick ${path}. After that this button opens it.`);

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : 'Something went wrong.');
