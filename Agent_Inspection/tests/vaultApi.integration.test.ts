import { existsSync, mkdirSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VaultsView } from '../shared/vaults.ts';
import { tempDir } from './helpers.ts';

const PORT = 47_391;
const TOKEN = 'vaults-token-0123456789';
const home = tempDir('vault-api-');
process.env.AGENT_TOWER_HOME = join(home, 'agent-tower');
process.env.CLAUDE_HOME = join(home, 'claude');
// Keeps the test away from the vault list of an Obsidian installed on this computer.
process.env.APPDATA = join(home, 'appdata');
process.env.XDG_CONFIG_HOME = join(home, 'appdata');

let tower: import('../daemon/tower.ts').Tower;
let server: Server;

async function call(path: string, body?: unknown, token = TOKEN): Promise<{ status: number; data: any }> {
  const response = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-tower-token': token }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

beforeAll(async () => {
  for (const folder of ['agent-tower', 'claude', 'appdata', 'vaults', 'elsewhere']) mkdirSync(join(home, folder), { recursive: true });
  const { Tower } = await import('../daemon/tower.ts');
  const { startServer } = await import('../daemon/api/server.ts');
  tower = new Tower(':memory:', { researchRoot: join(home, 'research') });
  server = await startServer({ tower, port: PORT, host: '127.0.0.1', token: TOKEN });
}, 60_000);

afterAll(async () => { server?.close(); await tower?.shutdown(); });

describe('vaults over HTTP', () => {
  it('makes a vault, fills, searches, assigns, moves and disconnects it', async () => {
    const { data: { vault } } = await call('/api/vaults/create', { parent: join(home, 'vaults'), name: 'Papers' });
    const text = Buffer.from('# Dense\n\nThe zebra index stores vectors.').toString('base64');
    const { data: { path } } = await call(`/api/vaults/${vault.id}/files`, { name: 'Dense.md', data: text });
    expect((await call(`/api/vaults/${vault.id}/search?q=zebra`)).data.hits[0]).toMatchObject({ path });
    expect((await call(`/api/vaults/${vault.id}/files/move`, { path, folder: 'Ideas' })).data.path).toBe('Ideas/Dense.md');
    expect((await call(`/api/vaults/${vault.id}/file?path=Dense`)).data.text).toContain('zebra');

    await call('/api/vaults/assign', { agentId: 'a1', vaultId: null, label: 'Agent' });
    const view = (await call('/api/vaults')).data as VaultsView;
    expect(view.assignments).toEqual([{ id: 'agent:a1', vaultId: null, label: 'Agent' }]);
    expect(view.vaults[0]).toMatchObject({ isDefault: true, missing: false });
    await call('/api/vaults/assign', { agentId: 'a1' });
    expect(((await call('/api/vaults')).data as VaultsView).assignments).toEqual([]);

    expect((await call(`/api/vaults/${vault.id}/move`, { parent: join(home, 'elsewhere') })).status).toBe(200);
    const moved = join(home, 'elsewhere', 'Papers', 'Ideas', 'Dense.md');
    expect(existsSync(moved)).toBe(true);
    expect((await call(`/api/vaults/${vault.id}/remove`, {})).status).toBe(400);
    expect((await call(`/api/vaults/${vault.id}/remove`, { confirm: true })).status).toBe(200);
    expect(existsSync(moved)).toBe(true);
  }, 30_000);

  it('refuses paths outside the vault, and callers without the token', async () => {
    const { data: { vault } } = await call('/api/vaults/create', { parent: join(home, 'vaults'), name: 'Closed' });
    expect((await call(`/api/vaults/${vault.id}/file?path=${encodeURIComponent('../../agent-tower/x.md')}`)).status).toBe(400);
    expect((await call('/api/vaults', undefined, 'wrong')).status).toBe(401);
  }, 30_000);
});
