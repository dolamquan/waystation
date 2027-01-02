import type { DocEdit, GoogleDocView } from '../../../../shared/googleDoc.ts';
import type { GoogleDocResult, GoogleState, PaperResult, ResearchScope, ResearchNote, ResearchProject, ResearchSnapshot, ResearchSource } from '../../../../shared/research.ts';
import type { LibraryHit } from '../../../../shared/vaults.ts';
import { request } from '../../api.ts';

export { messageOf } from '../vaults/vaultsApi.ts';

const at = (id: string, ...rest: string[]): string => ['/api/research', id, ...rest].map((part, i) => (i ? encodeURIComponent(part) : part)).join('/');

export interface NewSourceInput {
  readonly url?: string;
  readonly title?: string;
  readonly text?: string;
  readonly file?: { readonly name: string; readonly data: string };
  /** A page the agent opened, by its id (`W2`). */
  readonly webPage?: string;
  readonly vaultFile?: { readonly vaultId: string; readonly path: string };
}

export interface AskInput {
  readonly text?: string;
  readonly task?: string;
  readonly sourceIds: readonly string[];
  readonly noteId?: string;
  readonly scope?: ResearchScope;
  readonly images?: readonly { readonly data: string }[];
  readonly vendor?: string;
  readonly model?: string;
}

export interface StoredPicture { readonly type: string; readonly data: string; /** The web page it is from. */ readonly pageUrl?: string }

export const researchApi = {
  list: async () => (await request<{ projects: ResearchProject[] }>('GET', '/api/research')).projects,
  create: async (title: string, question: string) => (await request<{ project: ResearchProject }>('POST', '/api/research', { title, question })).project,
  snapshot: (id: string) => request<ResearchSnapshot>('GET', at(id)),
  edit: (id: string, change: { title: string; question: string }) => request('POST', at(id), change),
  remove: (id: string) => request('POST', at(id, 'delete'), { confirm: true }),
  ask: (id: string, input: AskInput) => request('POST', at(id, 'ask'), input),
  newChat: (id: string) => request('POST', at(id, 'new-chat'), {}),
  papers: async (id: string, query: string) => (await request<{ papers: PaperResult[] }>('GET', `${at(id, 'papers')}?q=${encodeURIComponent(query)}`)).papers,
  addSource: async (id: string, input: NewSourceInput) => (await request<{ source: ResearchSource }>('POST', at(id, 'sources'), input)).source,
  search: async (id: string, query: string) => (await request<{ hits: LibraryHit[] }>('GET', `${at(id, 'search')}?q=${encodeURIComponent(query)}`)).hits,
  setVault: (id: string, vaultId: string | null) => request('POST', at(id, 'vault'), { vaultId }),
  sourceToVault: async (id: string, source: string) => (await request<{ source: ResearchSource }>('POST', at(id, 'sources', source, 'vault'), {})).source,
  source: (id: string, source: string) => request<{ source: ResearchSource; text: string }>('GET', at(id, 'sources', source)),
  pdf: async (id: string, source: string) => (await request<{ data: string }>('GET', at(id, 'sources', source, 'pdf'))).data,
  renameSource: (id: string, source: string, title: string) => request('POST', at(id, 'sources', source), { title }),
  removeSource: (id: string, source: string) => request('POST', at(id, 'sources', source, 'delete'), { confirm: true }),
  refreshSource: async (id: string, source: string) => (await request<{ source: ResearchSource }>('POST', at(id, 'sources', source, 'refresh'), {})).source,
  google: () => request<GoogleState>('GET', '/api/google-docs'),
  googleSearch: async (query: string) => (await request<{ docs: GoogleDocResult[] }>('GET', `/api/google-docs/search?q=${encodeURIComponent(query)}`)).docs,
  googleConnect: (clientId: string, clientSecret: string) => request<{ authorizationUrl: string }>('POST', '/api/google-docs/connect', { clientId, clientSecret }),
  googleDisconnect: () => request('POST', '/api/google-docs/disconnect', {}),
  googleDoc: (id: string, source: string) => request<GoogleDocView>('GET', at(id, 'sources', source, 'google')),
  docPicture: (id: string, source: string, picture: string) => request<StoredPicture>('GET', at(id, 'sources', source, 'google', picture)),
  typeInDoc: (id: string, source: string, change: { start: number; before: string; after: string }) => request('POST', at(id, 'sources', source, 'google'), change),
  decideDocEdit: async (id: string, edit: string, apply: boolean) => (await request<{ edit: DocEdit }>('POST', at(id, 'edits', edit), { apply })).edit,
  noteToGoogle: (id: string, note: string) => request<{ url: string }>('POST', at(id, 'notes', note, 'google'), {}),
  image: (id: string, image: string) => request<StoredPicture>('GET', at(id, 'images', image)),
  visual: async (id: string, visual: string) => (await request<{ html: string }>('GET', at(id, 'visuals', visual))).html,
  note: async (id: string, note: string) => (await request<{ note: ResearchNote }>('GET', at(id, 'notes', note))).note,
  createNote: async (id: string, title: string, content?: string) => (await request<{ note: ResearchNote }>('POST', at(id, 'notes'), { title, content })).note,
  saveNote: async (id: string, note: string, content: string, revision: string) => (await request<{ note: ResearchNote }>('POST', at(id, 'notes', note), { content, revision })).note,
  removeNote: (id: string, note: string) => request('POST', at(id, 'notes', note, 'delete'), { confirm: true }),
  exportNote: (id: string, note: string) => request<{ path: string }>('POST', at(id, 'notes', note, 'export'), {}),
};
