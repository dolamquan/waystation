import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { logPath } from '../../daemon/foundry/stages.ts';
import { FakeSandbox, FakeVendor, addFile, done, git } from './helpers.ts';
import { world, type World } from './world.ts';

describe.concurrent('one ticket', () => {
  test('goes from approval to a pushed branch', async () => {
    const w = world();
    const { id } = w.add();
    await w.settle();
    const ticket = w.store.ticket(id);
    expect(ticket).toMatchObject({ status: 'done', summary: 'Did it', prUrl: `${w.remote}#foundry/ticket-${id}` });
    expect(git(w.remote, 'show', `foundry/ticket-${id}:b.txt`)).toBe('two');
    expect(w.store.runs(id).map(run => [run.stage, run.vendor, run.status])).toEqual([['build', 'codex', 'ok'], ['check', null, 'ok'], ['review', 'claude', 'ok'], ['publish', null, 'ok']]);
    expect(existsSync(logPath(w.config, w.store.runs(id)[0]!.id))).toBe(true);
    expect(w.codex.absorbed).toEqual([{ path: 'login', content: 'renewed' }]);
  });

  test('is never started without approval', async () => {
    const w = world();
    w.store.addTicket({ repo: 'me/pilot', title: 'Sneaky', body: 'x', acceptance: ['x'] }, 1);
    await w.settle();
    expect(w.sandbox.agentJobs).toHaveLength(0);
  });

  test('is not started if its text no longer matches what was approved', async () => {
    const w = world();
    const { id } = w.add();
    const original = w.store.tickets.bind(w.store);
    w.store.tickets = statuses => original(statuses).map(ticket => ({ ...ticket, body: 'Something else' }));
    await w.settle();
    expect(w.store.ticket(id).status).toBe('build');
    expect(w.sandbox.agentJobs).toHaveLength(0);
  });

  test('survives an agent that prints an endless line', async () => {
    const sandbox = Object.assign(new FakeSandbox(), { stdout: `first\n${'x'.repeat(9 * 1024 * 1024)}\nlast` });
    const w = world({ sandbox });
    const { id } = w.add();
    await w.settle();
    expect(w.store.ticket(id).status).toBe('done');
    expect(w.codex.lines).toEqual(['first', 'last']);
  });

  test('failed checks go back to the builder, on top of its earlier work', async () => {
    const bad = [{ name: 'test', ok: false, output: '1 failing' }];
    const good = [{ name: 'test', ok: true, output: '' }];
    const w = world({ sandbox: new FakeSandbox([addFile('b.txt', 'two'), addFile('c.txt', 'three')], [bad, good]) });
    const { id } = w.add();
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'done', repairs: 1 });
    expect(w.sandbox.agentJobs[1]!.prompt).toContain('1 failing');
    expect(git(w.remote, 'show', `foundry/ticket-${id}:c.txt`)).toBe('three');
    expect(readFileSync(logPath(w.config, w.store.runs(id)[1]!.id), 'utf8')).toContain('1 failing');
  });

  test('blocks when repairs run out, without pushing', async () => {
    const patches = [addFile('b.txt', '1'), addFile('c.txt', '2'), addFile('d.txt', '3')];
    const w = world({ sandbox: new FakeSandbox(patches, [[{ name: 'test', ok: false, output: 'nope' }]]) });
    const { id } = w.add();
    await w.settle();
    expect(w.store.ticket(id).status).toBe('blocked');
    expect(git(w.remote, 'branch', '--list', 'foundry/*')).toBe('');
  });

  test('uses the checks from main, not from the ticket', async () => {
    const loosened = Buffer.from('diff --git a/.foundry.yml b/.foundry.yml\n--- a/.foundry.yml\n+++ b/.foundry.yml\n@@ -1,3 +1,3 @@\n setup: npm ci\n checks:\n-  - { name: test, run: npm test }\n+  - { name: test, run: "true" }\n');
    const w = world({ sandbox: new FakeSandbox([loosened]) });
    const { id } = w.add();
    await w.settle();
    expect(git(w.remote, 'show', `foundry/ticket-${id}:.foundry.yml`)).toContain('"true"');
    expect(w.sandbox.checkJobs[0]!.rules.checks).toEqual([{ name: 'test', run: 'npm test' }]);
  });

  test('blocks when the repo has no usable .foundry.yml', async () => {
    for (const files of [{ 'a.txt': 'x' }, { '.foundry.yml': 'checks: []' }] as Record<string, string>[]) {
      const w = world({ files });
      const { id } = w.add();
      await w.settle();
      expect(w.store.ticket(id)).toMatchObject({ status: 'blocked', reason: expect.stringContaining('.foundry.yml') });
    }
  });

  test('a question waits for the owner, and the answer reaches the builder', async () => {
    const question = { text: 'Which?', options: ['A', 'B'], recommendation: 'A' };
    const codex = new FakeVendor('codex', [{ kind: 'ok', output: { status: 'needs_decision', summary: '', question } }, done()]);
    const w = world({ codex });
    const { id } = w.add();
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'needs_answer', question });
    w.store.applyEvent(id, { kind: 'answer', text: 'B please' }, w.clock.now);
    await w.settle();
    expect(w.store.ticket(id).status).toBe('done');
    expect(w.sandbox.agentJobs[1]!.prompt).toContain('B please');
  });
});

describe.concurrent('stopping and restarting', () => {
  const started = async (w: World): Promise<void> => { await w.dispatcher.tick(); await expect.poll(() => w.sandbox.agentJobs.length, { timeout: 30_000 }).toBe(1); };

  test('stopping a ticket cancels its running agent', async () => {
    const w = world({ sandbox: Object.assign(new FakeSandbox(), { hang: true }) });
    const { id } = w.add();
    await started(w);
    w.store.applyEvent(id, { kind: 'stop' }, w.clock.now);
    await w.dispatcher.tick();
    await w.dispatcher.idle();
    expect(w.store.ticket(id).status).toBe('stopped');
    expect(w.store.runs(id)[0]!.status).toBe('cancelled');
  });

  test('stop then retry discards the old run and starts a new one', async () => {
    const w = world({ sandbox: new FakeSandbox([addFile('old.txt', 'old'), addFile('new.txt', 'new')]) });
    const { id } = w.add();
    w.sandbox.during = () => {
      w.sandbox.during = () => undefined;
      w.store.applyEvent(id, { kind: 'stop' }, w.clock.now);
      w.store.applyEvent(id, { kind: 'retry' }, w.clock.now);
    };
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'done', failures: 0 });
    expect(git(w.remote, 'ls-tree', '--name-only', `foundry/ticket-${id}`).split('\n')).toEqual(['.foundry.yml', 'a.txt', 'new.txt']);
    expect(w.store.runs(id)[0]!.status).toBe('cancelled');
  });

  test('a ticket stopped just before publishing is not pushed', async () => {
    const announced: string[] = [];
    const w = world({ publisher: {
      gitAuth: async () => {
        if (w.store.ticket(1).status === 'publish') w.store.applyEvent(1, { kind: 'stop' }, w.clock.now);
        return {};
      },
      ci: async () => ({ state: 'none' as const, detail: '' }), isMerged: async () => false, announce: async (_repo, _ticket, branch) => { announced.push(branch); return 'url'; },
    } });
    w.add();
    await w.settle();
    expect(w.store.ticket(1).status).toBe('stopped');
    expect(announced).toEqual([]);
    expect(git(w.remote, 'branch', '--list', 'foundry/*')).toBe('');
  });

  test('waits for Docker at startup instead of exiting', async () => {
    const w = world({ sandbox: Object.assign(new FakeSandbox(), { isReady: false }) });
    const { id } = w.add();
    w.store.startRun(id, 'build', 'codex', w.clock.now);
    const recovering = w.dispatcher.recover();
    expect(w.store.unfinishedRuns()).toEqual([]);
    setTimeout(() => { w.sandbox.isReady = true; }, 500);
    await recovering;
    expect(w.sandbox.recovered).toBe(1);
  });

  test('a clean shutdown does not count against the ticket', async () => {
    const w = world({ sandbox: Object.assign(new FakeSandbox(), { hang: true }) });
    const { id } = w.add();
    await started(w);
    await w.dispatcher.stop();
    expect(w.store.ticket(id)).toMatchObject({ status: 'build', failures: 0 });
    w.sandbox.hang = false;
    await w.settle(w.restart());
    expect(w.store.ticket(id).status).toBe('done');
  });

  test('a crash loses nothing and repeats nothing that finished', async () => {
    const w = world();
    const { id } = w.add();
    await w.dispatcher.tick();
    await w.dispatcher.idle();
    expect(w.store.ticket(id).status).toBe('check');
    w.store.startRun(id, 'check', null, w.clock.now); // the process dies here
    const next = w.restart();
    await next.recover();
    expect(w.sandbox.recovered).toBe(1);
    expect(w.codex.absorbed.at(-1)).toEqual({ path: 'login', content: 'salvaged' });
    expect(w.store.ticket(id)).toMatchObject({ status: 'check', failures: 1 });
    w.clock.now += 3_600_000;
    await w.settle(next);
    expect(w.store.ticket(id).status).toBe('done');
    expect(w.sandbox.agentJobs).toHaveLength(1);
  });

  test('a ticket that keeps crashing Foundry is blocked', async () => {
    const w = world();
    const { id } = w.add();
    for (let crash = 0; crash < 3; crash += 1) { w.store.startRun(id, 'build', 'codex', 1); await w.restart().recover(); }
    expect(w.store.ticket(id).status).toBe('blocked');
  });

  test('the loop runs by itself until stopped', async () => {
    const w = world();
    const { id } = w.add();
    w.dispatcher.start();
    await expect.poll(() => w.store.ticket(id).status, { timeout: 45_000 }).toBe('done');
    await w.dispatcher.stop();
  });
});
