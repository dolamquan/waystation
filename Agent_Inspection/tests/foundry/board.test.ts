import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import { foundryRoutes } from '../../daemon/api/routes/foundry.ts';
import { readActivity } from '../../daemon/foundry/activity.ts';
import { foundryActivity, foundryBoard, foundryTicket } from '../../daemon/foundry/board.ts';
import { UNTIL_ENABLED } from '../../daemon/foundry/dispatcher.ts';
import { approvalHash } from '../../daemon/foundry/pipeline.ts';
import { Store, acquireDispatcherLock, dispatcherRunning } from '../../daemon/foundry/store.ts';
import { requiredRole } from '../../daemon/remote/access.ts';
import { tempDir } from './helpers.ts';

const input = { repo: 'me/pilot', title: 'Add b', body: 'Add b.txt', acceptance: ['b.txt exists'] };

function setUp(): { home: string; store: Store; id: number } {
  const home = tempDir();
  writeFileSync(join(home, 'config.yml'), 'repos:\n  - { name: me/pilot, remote: /code/pilot.git, publish: branch }\n');
  const store = new Store(join(home, 'foundry.db'));
  const { id } = store.addTicket(input, 1);
  store.applyEvent(id, { kind: 'approve', hash: approvalHash(input) }, 1);
  return { home, store, id };
}

function log(home: string, runId: number, lines: readonly unknown[]): string {
  mkdirSync(join(home, 'logs'), { recursive: true });
  const path = join(home, 'logs', `run-${runId}.log`);
  writeFileSync(path, lines.map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n'));
  return path;
}

describe('the board', () => {
  test('says when Foundry has not been set up, and creates nothing', () => {
    const home = join(tempDir(), 'missing');
    expect(foundryBoard(home, 1)).toMatchObject({ configured: false, home, running: false, tickets: [], unavailable: [], repos: [] });
    expect(() => foundryTicket(home, 1)).toThrow('There is no ticket 1.');
  });

  test('counts as set up right after init, before any ticket', () => {
    const home = tempDir();
    writeFileSync(join(home, 'config.yml'), 'repos: []');
    expect(foundryBoard(home, 1)).toMatchObject({ configured: true, tickets: [] });
  });

  test('shows a run as active only while the dispatcher is running', () => {
    const { home, store, id } = setUp();
    store.startRun(id, 'build', 'codex', 5);
    expect(foundryBoard(home, 10)).toMatchObject({ running: false, tickets: [{ id, status: 'build', active: null }] });
    const release = acquireDispatcherLock(home);
    expect(foundryBoard(home, 10)).toMatchObject({ running: true, tickets: [{ active: { vendor: 'codex', startedAt: 5 } }] });
    release();
    expect(dispatcherRunning(home)).toBe(false);
  });

  test('looking for a dispatcher never stops one from starting', async () => {
    const home = tempDir();
    expect(dispatcherRunning(home)).toBe(false);
    acquireDispatcherLock(home)();
    // Another process caught in the middle of the same look.
    const look = `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1], { readOnly: true });
      db.exec('BEGIN'); db.prepare('SELECT count(*) FROM sqlite_master').get(); console.log('looking'); setTimeout(() => db.close(), 400);`;
    const other = spawn(process.execPath, ['-e', look, join(home, 'dispatcher.lock')], { stdio: ['ignore', 'pipe', 'ignore'] });
    await once(other.stdout, 'data');
    expect(dispatcherRunning(home)).toBe(false);
    acquireDispatcherLock(home)();
  });

  test('lists agents that are off, and why', () => {
    const { home, store } = setUp();
    store.blockVendor('codex', UNTIL_ENABLED, 'login expired');
    store.blockVendor('claude', 500, 'limit');
    expect(foundryBoard(home, 10).unavailable).toEqual(expect.arrayContaining([
      { vendor: 'codex', until: null, reason: 'login expired' }, { vendor: 'claude', until: 500, reason: 'limit' }]));
  });
});

describe('a ticket', () => {
  test('says where its work is, when things happened, and what each run did', () => {
    const { home, store, id } = setUp();
    const run = store.startRun(id, 'build', 'codex', 5);
    store.endRun(run, 'failed', 'network', 6);
    log(home, run, [{ type: 'item.completed', item: { type: 'agent_message', text: '{"status":"done","summary":"Added b","question":null}' } }]);
    expect(foundryBoard(home, 10).tickets[0]).toMatchObject({ createdAt: 1, queuedAt: 1, startedAt: 5, finishedAt: null, problems: 1, vendors: ['codex'] });
    const detail = foundryTicket(home, id);
    expect(detail.where).toEqual({ place: '/code/pilot.git', branch: 'foundry/ticket-1', commit: null, base: null, pushed: false });
    expect(detail.history.map(entry => [entry.kind, entry.detail])).toEqual([['added', ''], ['approve', ''], ['started', 'build codex']]);
    expect(detail.runs).toMatchObject([{ status: 'failed', detail: 'network', hasLog: true }]);
    expect(foundryActivity(home, run)).toEqual([{ kind: 'says', text: 'Added b' }]);
  });

  test('from before history was kept still opens, with a timeline made from its runs', () => {
    const { home, store, id } = setUp();
    store.endRun(store.startRun(id, 'build', 'codex', 5), 'ok', 'built', 6);
    store.close();
    const db = new DatabaseSync(join(home, 'foundry.db'));
    const doc = JSON.parse(String(db.prepare('SELECT doc FROM tickets').get()!.doc));
    ['kind', 'questions', 'plan', 'parent', 'after', 'main'].forEach(key => { delete doc[key]; });
    db.prepare('UPDATE tickets SET doc = ?').run(JSON.stringify(doc));
    db.exec('DROP TABLE history');
    db.close();
    expect(foundryBoard(home, 10).tickets[0]).toMatchObject({ kind: 'ticket', waitingFor: null, queuedAt: 1 });
    expect(foundryTicket(home, id).history.map(entry => entry.kind)).toEqual(['added', 'started', 'built']);
    const later = new Store(join(home, 'foundry.db'));
    later.startRun(id, 'check', null, 20);
    expect(foundryTicket(home, id).history.map(entry => entry.kind)).toEqual(['added', 'started', 'built', 'started']);
  });

  test('the routes reject bad ids, and remote devices need full access', async () => {
    const { home, id } = setUp();
    const get = async (path: string): Promise<unknown> => {
      const route = foundryRoutes(() => undefined, home).find(entry => entry.method === 'GET' && entry.pattern.test(path))!;
      return route.handler({ params: route.pattern.exec(path)!.slice(1), body: undefined, req: undefined as never, res: undefined as never });
    };
    expect(await get('/api/foundry')).toMatchObject({ foundry: { configured: true } });
    expect(await get(`/api/foundry/tickets/${id}`)).toMatchObject({ ticket: { id } });
    expect(await get(`/api/foundry/tickets/${id}/changes`)).toEqual({ changes: { files: [], diff: '' } });
    expect(await get('/api/foundry/runs/9/activity')).toEqual({ activity: [] });
    await expect(get('/api/foundry/tickets/x')).rejects.toThrow('Give a ticket or run number.');
    await expect(get('/api/foundry/tickets/99')).rejects.toThrow('There is no ticket 99.');
    expect([requiredRole('GET', '/api/foundry'), requiredRole('GET', '/api/foundry/tickets/1')]).toEqual(['full', 'full']);
  });
});

describe('activity', () => {
  test('reads both agents\' logs and plain check output', () => {
    const path = log(tempDir(), 1, [
      { type: 'item.completed', item: { type: 'command_execution', command: 'npm test' } },
      { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'a.js', kind: 'add' }] } },
      { type: 'item.completed', item: { type: 'reasoning', text: 'hidden' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Done' }, { type: 'tool_use', name: 'Edit', input: { file_path: 'b.js' } }, { type: 'tool_use', name: 'Odd' }] } },
      { type: 'error', message: 'retrying' }, { type: 'turn.failed', error: { message: 'gave up' } }, { type: 'turn.started' }, '1 test passed', '']);
    expect(readActivity(path)).toEqual([
      { kind: 'does', text: 'Ran npm test' }, { kind: 'does', text: 'Changed a.js' }, { kind: 'says', text: 'Done' }, { kind: 'does', text: 'Edit b.js' },
      { kind: 'does', text: 'Odd' }, { kind: 'problem', text: 'retrying' }, { kind: 'problem', text: 'gave up' }, { kind: 'output', text: '1 test passed' }]);
  });

  test('never shows a half-written or oversized entry raw', () => {
    const half = '{"type":"item.completed","item":{"type":"reasoning","text":"secret';
    expect(readActivity(log(tempDir(), 1, ['ok', half]))).toEqual([{ kind: 'output', text: 'ok' }]);
    const huge = half + 'x'.repeat(300 * 1024);
    const tooLong = [{ kind: 'output', text: 'The latest entry is too long to show.' }];
    expect(readActivity(log(tempDir(), 1, ['ok', huge]))).toEqual(tooLong);
    expect(readActivity(log(tempDir(), 1, ['ok', huge, '']))).toEqual(tooLong);
  });

  test('reads only the end of a long log, and nothing from a missing one', () => {
    const path = log(tempDir(), 1, Array.from({ length: 40_000 }, (_, index) => `line ${index}`));
    const entries = readActivity(path);
    expect(entries).toHaveLength(60);
    expect(entries.at(-1)!.text).toBe('line 39999');
    expect(readActivity(join(tempDir(), 'none.log'))).toEqual([]);
  });
});
