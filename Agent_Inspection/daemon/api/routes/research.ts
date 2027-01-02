import type { IncomingMessage } from 'node:http';
import { LibraryInputError } from '../../library/types.ts';
import type { ResearchService } from '../../research/service.ts';
import type { Tower } from '../../tower.ts';
import { callback } from './connectors.ts';
import { bodyOf, r, type Route } from './route.ts';

const requireConfirm = (body: unknown): void => {
  if (bodyOf(body).confirm !== true) throw new LibraryInputError('Deleting requires confirm: true.');
};

const queryOf = (req: IncomingMessage): string | null => new URL(req.url ?? '/', 'http://localhost').searchParams.get('q');
const vaultIdOf = (raw: unknown): string | null => {
  if (raw === null || typeof raw === 'string') return raw || null;
  throw new LibraryInputError('Choose a vault.');
};

/** Research workspace: projects, sources, notes and the conversation with the project's agent. */
export function researchRoutes(tower: Tower): Route[] {
  const research = (): ResearchService => tower.research;
  return [
    r('GET', '/api/research', () => ({ projects: research().list() })),
    r('POST', '/api/research', ({ body }) => ({ project: research().create(bodyOf(body)) })),
    r('GET', '/api/research/:id', ({ params }) => research().snapshot(params[0])),
    r('POST', '/api/research/:id', ({ params, body }) => ({ project: research().edit(params[0], bodyOf(body)) })),
    r('POST', '/api/research/:id/delete', async ({ params, body }) => { requireConfirm(body); await research().remove(params[0]); return { ok: true }; }),
    r('POST', '/api/research/:id/ask', async ({ params, body }) => { await research().ask(params[0], bodyOf(body)); return { ok: true }; }),
    r('POST', '/api/research/:id/new-chat', async ({ params }) => { await research().newChat(params[0]); return { ok: true }; }),

    r('GET', '/api/research/:id/papers', async ({ req }) => ({ papers: await research().papers(queryOf(req)) })),
    r('GET', '/api/research/:id/search', async ({ params, req }) => ({ hits: await research().searchLibrary(params[0], queryOf(req)) })),
    r('POST', '/api/research/:id/vault', async ({ params, body }) => ({ project: await research().setVault(params[0], vaultIdOf(bodyOf(body).vaultId)) })),
    r('POST', '/api/research/:id/sources/:source/vault', ({ params }) => ({ source: research().saveSourceToVault(params[0], params[1]) })),
    r('POST', '/api/research/:id/sources', async ({ params, body }) => ({ source: await research().addSource(params[0], bodyOf(body)) })),
    r('GET', '/api/research/:id/sources/:source', ({ params }) => research().readSource(params[0], params[1])),
    r('GET', '/api/research/:id/sources/:source/pdf', ({ params }) => research().readPdf(params[0], params[1])),
    r('POST', '/api/research/:id/sources/:source', ({ params, body }) => ({ project: research().renameSource(params[0], params[1], bodyOf(body).title) })),
    r('POST', '/api/research/:id/sources/:source/delete', ({ params, body }) => { requireConfirm(body); return { project: research().removeSource(params[0], params[1]) }; }),

    r('POST', '/api/research/:id/sources/:source/refresh', async ({ params }) => ({ source: await research().refreshSource(params[0], params[1]) })),

    r('GET', '/api/research/:id/sources/:source/google', ({ params }) => research().docs.view(params[0], params[1])),
    r('GET', '/api/research/:id/sources/:source/google/:object', ({ params }) => research().docs.picture(params[0], params[1], params[2])),
    r('POST', '/api/research/:id/sources/:source/google', async ({ params, body }) => { await research().docs.type(params[0], params[1], bodyOf(body)); return { ok: true }; }),
    r('POST', '/api/research/:id/edits/:edit', async ({ params, body }) => ({ edit: await research().docs.decide(params[0], params[1], bodyOf(body).apply) })),

    r('GET', '/api/google-docs', ({ req }) => research().google.state(callback(req))),
    r('GET', '/api/google-docs/search', async ({ req }) => ({ docs: await research().google.search(queryOf(req)) })),
    r('POST', '/api/google-docs/connect', ({ req, body }) => research().google.connect(bodyOf(body).clientId, bodyOf(body).clientSecret, callback(req))),
    r('POST', '/api/google-docs/disconnect', () => { research().google.disconnect(); return { ok: true }; }),

    r('GET', '/api/research/:id/images/:image', ({ params }) => research().image(params[0], params[1])),
    r('GET', '/api/research/:id/visuals/:visual', ({ params }) => ({ html: research().visual(params[0], params[1]) })),

    r('POST', '/api/research/:id/notes', ({ params, body }) => ({ note: research().createNote(params[0], bodyOf(body)) })),
    r('GET', '/api/research/:id/notes/:note', ({ params }) => ({ note: research().note(params[0], params[1]) })),
    r('POST', '/api/research/:id/notes/:note', ({ params, body }) => ({ note: research().saveNote(params[0], params[1], bodyOf(body)) })),
    r('POST', '/api/research/:id/notes/:note/delete', ({ params, body }) => { requireConfirm(body); research().removeNote(params[0], params[1]); return { ok: true }; }),
    r('POST', '/api/research/:id/notes/:note/google', async ({ params }) => research().noteToGoogle(params[0], params[1])),
    r('POST', '/api/research/:id/notes/:note/export', ({ params }) => research().exportNote(params[0], params[1])),
  ];
}
