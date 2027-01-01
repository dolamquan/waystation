import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { approvalHash } from '../../daemon/foundry/pipeline.ts';
import { AlreadyRunning, NotFound, Store, acquireDispatcherLock } from '../../daemon/foundry/store.ts';
import { tempDir } from './helpers.ts';

const input = { repo: 'me/pilot', title: 'Greet', body: 'Say hi', acceptance: ['hi'] };

describe('store', () => {
  test('keeps tickets across restarts', () => {
    const path = join(tempDir(), 'f.db');
    const first = new Store(path);
    const { id } = first.addTicket(input, 1);
    first.applyEvent(id, { kind: 'approve', hash: approvalHash(input) }, 2);
    first.close();
    expect(new Store(path).ticket(id)).toMatchObject({ id, status: 'build', title: 'Greet', updatedAt: 2 });
  });

  test('sees changes made through another connection', () => {
    const path = join(tempDir(), 'f.db');
    const [daemon, cli] = [new Store(path), new Store(path)];
    const { id } = daemon.addTicket(input, 1);
    cli.applyEvent(id, { kind: 'stop' }, 2);
    expect(daemon.ticket(id).status).toBe('stopped');
    expect(() => daemon.applyEvent(id, { kind: 'checks_passed' }, 3)).toThrow();
    expect(daemon.ticket(id).status).toBe('stopped');
  });

  test('drops the result of a run from before the ticket was stopped and retried', () => {
    const store = new Store(':memory:');
    const { id } = store.addTicket(input, 1);
    const started = store.applyEvent(id, { kind: 'approve', hash: approvalHash(input) }, 1);
    store.applyEvent(id, { kind: 'stop' }, 2);
    const retried = store.applyEvent(id, { kind: 'retry' }, 3);
    const result = { kind: 'built', sha: 'a', base: 'b', summary: '' } as const;
    expect(store.applyResult(started, result, 4)).toBe(false);
    expect(store.ticket(id)).toEqual(retried);
    expect(store.applyResult(retried, result, 5)).toBe(true);
  });

  test('filters by status and reports missing tickets', () => {
    const store = new Store(':memory:');
    store.addTicket(input, 1);
    expect(store.tickets(['draft'])).toHaveLength(1);
    expect(store.tickets(['build'])).toHaveLength(0);
    expect(() => store.ticket(99)).toThrow(NotFound);
  });

  test('vendor blocks expire and can be lifted', () => {
    const store = new Store(':memory:');
    store.blockVendor('codex', 100, 'limit');
    expect(store.vendorBlocks(50)).toEqual([{ vendor: 'codex', until: 100, reason: 'limit' }]);
    expect(store.vendorBlocks(100)).toEqual([]);
    store.blockVendor('codex', 500, 'login');
    store.unblockVendor('codex');
    expect(store.vendorBlocks(50)).toEqual([]);
  });

  test('allows one dispatcher per data folder', () => {
    const home = tempDir();
    const release = acquireDispatcherLock(home);
    expect(() => acquireDispatcherLock(home)).toThrow(AlreadyRunning);
    release();
    acquireDispatcherLock(home)();
  });
});
