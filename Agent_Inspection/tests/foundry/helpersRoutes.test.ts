import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { foundryRoutes } from '../../daemon/api/routes/foundry.ts';
import { claimCode } from '../../daemon/foundry/helpers/registry.ts';
import { computers } from '../../daemon/foundry/helpers/overview.ts';
import { Store, acquireDispatcherLock } from '../../daemon/foundry/store.ts';
import { requiredRole } from '../../daemon/remote/access.ts';
import { UserError } from '../../daemon/userError.ts';
import { tempDir } from './helpers.ts';

function setUp() {
  const home = tempDir();
  const audits: string[] = [];
  const routes = foundryRoutes((kind, subject) => { audits.push(`${kind} ${subject}`); }, home);
  const post = async (path: string, body?: unknown): Promise<unknown> => {
    const route = routes.find(entry => entry.method === 'POST' && entry.pattern.test(path))!;
    return route.handler({ params: route.pattern.exec(path)!.slice(1), body, req: undefined as never, res: undefined as never });
  };
  return { home, audits, post };
}

test('the center invites, shows and removes a computer, without writing its code to the log', async () => {
  const { home, audits, post } = setUp();
  await expect(post('/api/foundry/computers/invite')).rejects.toThrow('Start Foundry first');
  const release = acquireDispatcherLock(home);
  const { code } = await post('/api/foundry/computers/invite') as { code: string };
  expect(claimCode(home, code, 'Main laptop', Date.now())).toBeTruthy();
  const [helper] = computers(home, 1).helpers;
  expect(helper).toMatchObject({ name: 'Main laptop', state: 'offline' });
  const store = new Store(join(home, 'foundry.db'));
  const ticket = store.addTicket({ repo: 'me/pilot', title: 'x', body: 'y', acceptance: ['z'] }, 1);
  const run = store.startRun(ticket.id, 'check', null, 1);
  store.close();
  writeFileSync(join(home, 'helpers-live.json'), JSON.stringify({ port: 1, pid: 1, seats: [{ id: helper!.id, state: 'busy', why: '', seenAt: 1_000, runId: `run${run}` }] }));
  expect(computers(home, 2_000).helpers[0]).toMatchObject({ state: 'busy', ticketId: ticket.id });
  expect(computers(home, 100_000).helpers[0]).toMatchObject({ state: 'offline', ticketId: null });
  release();
  await post(`/api/foundry/computers/${helper!.id}/remove`);
  expect(computers(home, 1).helpers).toEqual([]);
  await expect(post(`/api/foundry/computers/${helper!.id}/remove`)).rejects.toBeInstanceOf(UserError);
  expect(audits.join()).not.toContain(code);
  expect(audits).toHaveLength(2);
});

test('a helper changes when it helps, does not run Foundry itself, and can leave', async () => {
  const { home, post } = setUp();
  await expect(post('/api/foundry/helping/join', { url: 'http://elsewhere.example', code: 'x' })).rejects.toThrow('https://');
  await expect(post('/api/foundry/helping/settings', { on: false, mode: 'idle' })).rejects.toThrow('not helping');
  for (const mark of ['keep-running', 'starting']) {
    writeFileSync(join(home, mark), JSON.stringify({ pid: process.pid, at: Date.now() }));
    await expect(post('/api/foundry/helping/join', { url: 'https://center.example', code: 'x' })).rejects.toThrow('Stop it first');
    rmSync(join(home, mark));
  }
  mkdirSync(join(home, 'secrets'));
  writeFileSync(join(home, 'secrets', 'helping.json'), JSON.stringify({ url: 'https://center', token: 'not-a-real-token', on: true, mode: 'idle' }));
  await post('/api/foundry/helping/settings', { on: false, mode: 'always' });
  expect(computers(home, 1).helping).toEqual({ url: 'https://center', on: false, mode: 'always', state: null });
  await expect(post('/api/foundry/start')).rejects.toThrow('helps another one');
  await post('/api/foundry/helping/leave');
  expect(computers(home, 1).helping).toBeNull();
});

test('a remote device needs full control to add helpers, and can never lend this computer to someone else', () => {
  for (const path of ['computers/invite', 'computers/x/remove']) expect(requiredRole('POST', `/api/foundry/${path}`)).toBe('full');
  for (const path of ['join', 'settings', 'leave']) expect(requiredRole('POST', `/api/foundry/helping/${path}`)).toBe('never');
});
