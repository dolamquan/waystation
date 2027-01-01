import type { Tower } from '../../tower.ts';
import { bodyOf, r, type Route } from './route.ts';

/** Which agents each skill and context doc is pre-selected for. */
export function scopeRoutes(tower: Tower): Route[] {
  const scopes = tower.library.scopes;
  return [
    r('GET', '/api/library/scopes', () => ({ scopes: scopes.list() })),
    r('POST', '/api/library/scopes/skill/:id', ({ params, body }) => ({ ok: true, scope: scopes.set('skill', params[0], body) })),
    r('POST', '/api/library/scopes/doc/:id', ({ params, body }) => ({ ok: true, scope: scopes.set('doc', params[0], body) })),
    // A read, but the folder path travels in the body rather than in a logged URL.
    r('POST', '/api/library/defaults', ({ body }) => {
      const { cwd } = bodyOf(body);
      return { loadout: scopes.defaults(typeof cwd === 'string' ? cwd : '') };
    }),
  ];
}
