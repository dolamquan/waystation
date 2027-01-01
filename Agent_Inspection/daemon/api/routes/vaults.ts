import type { IncomingMessage } from 'node:http';
import type { Vaults } from '../../knowledge/vaults.ts';
import { LibraryInputError } from '../../library/types.ts';
import type { Tower } from '../../tower.ts';
import { bodyOf, r, type Route } from './route.ts';

const param = (req: IncomingMessage, name: string): string | null => new URL(req.url ?? '/', 'http://localhost').searchParams.get(name);
const pageOf = (req: IncomingMessage): number | undefined => {
  const page = Number(param(req, 'page'));
  return Number.isInteger(page) && page > 0 ? page : undefined;
};

/** Obsidian vaults: making, connecting, assigning, filling and moving them. Operator only; agents use the MCP tools. */
export function vaultRoutes(tower: Tower): Route[] {
  const vaults = (): Vaults => tower.vaults;
  return [
    r('GET', '/api/vaults', () => vaults().view()),
    // Fixed names come before `:id`.
    r('POST', '/api/vaults/create', ({ body }) => ({ vault: vaults().create(bodyOf(body)) })),
    r('POST', '/api/vaults/connect', ({ body }) => ({ vault: vaults().connect(bodyOf(body)) })),
    r('POST', '/api/vaults/assign', ({ body }) => { vaults().assign(bodyOf(body)); return { ok: true }; }),
    r('POST', '/api/vaults/:id', ({ params, body }) => ({ vault: vaults().update(params[0], bodyOf(body)) })),
    r('POST', '/api/vaults/:id/locate', async ({ params, body }) => ({ vault: await vaults().locate(params[0], bodyOf(body)) })),
    r('POST', '/api/vaults/:id/move', ({ params, body }) => vaults().move(params[0], bodyOf(body))),
    r('POST', '/api/vaults/:id/open', ({ params, body }) => vaults().openInObsidian(params[0], bodyOf(body))),
    r('POST', '/api/vaults/:id/remove', ({ params, body }) => {
      if (bodyOf(body).confirm !== true) throw new LibraryInputError('Disconnecting requires confirm: true.');
      vaults().remove(params[0]);
      return { ok: true };
    }),
    r('GET', '/api/vaults/:id/files', async ({ params }) => ({ files: await vaults().files(params[0]) })),
    r('POST', '/api/vaults/:id/files', ({ params, body }) => vaults().add(params[0], bodyOf(body))),
    r('POST', '/api/vaults/:id/files/move', ({ params, body }) => vaults().moveFile(params[0], bodyOf(body))),
    r('GET', '/api/vaults/:id/file', ({ params, req }) => vaults().read(params[0], param(req, 'path'), pageOf(req))),
    r('GET', '/api/vaults/:id/search', async ({ params, req }) => ({ hits: await vaults().search(params[0], param(req, 'q'), 20) })),
  ];
}
