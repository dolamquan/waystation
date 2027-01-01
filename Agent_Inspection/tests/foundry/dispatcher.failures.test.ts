import { describe, expect, test } from 'vitest';
import { UNTIL_ENABLED } from '../../daemon/foundry/dispatcher.ts';
import type { Publisher } from '../../daemon/foundry/publisher.ts';
import { FakeSandbox, FakeVendor, addFile, done, git } from './helpers.ts';
import { NOTHING, world, type WorldOptions } from './world.ts';

describe.concurrent('failures', () => {
  test.each<[string, () => WorldOptions]>([
    ['an agent error', () => ({ codex: new FakeVendor('codex', [{ kind: 'error', message: 'crashed' }]) })],
    ['a timeout', () => ({ sandbox: Object.assign(new FakeSandbox(), { timedOut: true }) })],
    ['a patch that does not apply', () => ({ sandbox: new FakeSandbox([Buffer.from('not a patch'), Buffer.from('x'), Buffer.from('x')]) })],
    ['work that changes nothing', () => ({ sandbox: new FakeSandbox([]) })],
    ['a container problem', () => ({ sandbox: Object.assign(new FakeSandbox(), { failWith: new Error('docker broke') }) })],
  ])('%s retries later, then blocks', async (_label, options) => {
    const w = world(options());
    const { id } = w.add();
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'build', failures: 1 });
    for (let attempt = 0; attempt < 2; attempt += 1) { w.clock.now += 3_600_000; await w.settle(); }
    expect(w.store.ticket(id)).toMatchObject({ status: 'blocked', failures: 3 });
  });

  test('blocks instead of overwriting a branch someone else changed', async () => {
    const w = world();
    const { id } = w.add();
    git(w.remote, 'branch', `foundry/ticket-${id}`, 'main');
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'blocked', reason: expect.stringContaining('did not make') });
  });

  test('a failed announcement retries without losing track of the push', async () => {
    let calls = 0;
    const publisher: Publisher = {
      gitAuth: async () => ({}),
      ci: async () => ({ state: 'none' as const, detail: '' }), isMerged: async () => false, announce: async () => { calls += 1; if (calls === 1) throw new Error('GitHub is down'); return 'https://pr/1'; },
    };
    const w = world({ publisher });
    const { id } = w.add();
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'publish', failures: 1, pushedSha: w.store.ticket(id).candidate });
    w.clock.now += 3_600_000;
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'done', prUrl: 'https://pr/1' });
    expect(w.sandbox.agentJobs).toHaveLength(1);
  });

  test('with Docker down, tickets wait without using up failures', async () => {
    const w = world({ sandbox: Object.assign(new FakeSandbox(), { isReady: false }) });
    const { id } = w.add();
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'build', failures: 0 });
    w.sandbox.isReady = true;
    w.clock.now += 60_000;
    await w.settle();
    expect(w.store.ticket(id).status).toBe('done');
  });
});

describe.concurrent('subscriptions', () => {
  test('a usage limit moves the ticket to the other vendor and is not a failure', async () => {
    const until = 90_000_000;
    const w = world({ codex: new FakeVendor('codex', [{ kind: 'limit', until, message: 'limit' }]), sandbox: new FakeSandbox([NOTHING, addFile('b.txt', 'two')]) });
    const { id } = w.add();
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'done', failures: 0 });
    expect(w.store.runs(id).map(run => run.vendor)).toEqual(['codex', 'claude', null, null]);
    // The only other agent is out for hours, so nobody could review it.
    expect(w.store.ticket(id).review).toMatchObject({ by: null, summary: expect.stringContaining('out for hours') });
    expect(w.store.vendorBlocks(w.clock.now)[0]).toMatchObject({ vendor: 'codex', until });
  });

  test('an absurd reset time cannot switch a vendor off for good', async () => {
    const w = world({ codex: new FakeVendor('codex', [{ kind: 'limit', until: 9e15, message: 'limit' }]), sandbox: new FakeSandbox([NOTHING, addFile('b.txt', 'two')]) });
    w.add();
    await w.settle();
    expect(w.store.vendorBlocks(w.clock.now)[0]!.until).toBeLessThan(w.clock.now + 9 * 86_400_000);
  });

  test('with every vendor limited, the ticket waits for the reset', async () => {
    const limit = { kind: 'limit', until: null, message: 'limit' } as const;
    const w = world({ codex: new FakeVendor('codex', [limit, done()]), claude: new FakeVendor('claude', [limit]), sandbox: new FakeSandbox([NOTHING, NOTHING, addFile('b.txt', 'two')]) });
    const { id } = w.add();
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'build', failures: 0 });
    expect(w.sandbox.agentJobs).toHaveLength(2);
    w.clock.now += 31 * 60_000;
    await w.settle();
    expect(w.store.ticket(id).status).toBe('done');
  });

  test('a login problem switches the vendor off until someone fixes it', async () => {
    const w = world({ codex: new FakeVendor('codex', [{ kind: 'auth', message: 'sign in' }]), claude: Object.assign(new FakeVendor('claude'), { signedIn: false }) });
    const { id } = w.add();
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'build', failures: 0 });
    expect(w.store.vendorBlocks(w.clock.now)[0]!.until).toBe(UNTIL_ENABLED);
  });

  test('each vendor runs one build at a time', async () => {
    const w = world({ sandbox: Object.assign(new FakeSandbox(), { hang: true }) });
    [1, 2, 3].forEach(() => w.add());
    await w.dispatcher.tick();
    await w.dispatcher.tick();
    expect(w.store.unfinishedRuns().map(run => run.vendor)).toEqual(['codex', 'claude']);
    await w.dispatcher.stop();
  });
});
