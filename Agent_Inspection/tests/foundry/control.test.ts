import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { foundryRoutes } from '../../daemon/api/routes/foundry.ts';
import { foundryBoard, foundryTicket } from '../../daemon/foundry/board.ts';
import { clearControlFiles, controlState, stopRequested } from '../../daemon/foundry/control.ts';
import { Store, acquireDispatcherLock, dispatcherRunning } from '../../daemon/foundry/store.ts';
import { requiredRole } from '../../daemon/remote/access.ts';
import { UserError } from '../../daemon/userError.ts';
import { stopAsked, supervise } from '../../daemon/foundry/supervise.ts';
import { FakeSandbox, tempDir } from './helpers.ts';
import { world } from './world.ts';

const ticket = { repo: 'me/pilot', title: 'Add b', body: 'Add b.txt', acceptance: ['b.txt exists'] };

function setUp(signedIn = false) {
  const home = tempDir();
  const audits: string[] = [];
  writeFileSync(join(home, 'config.yml'), 'repos:\n  - { name: me/pilot, remote: /nowhere, publish: branch }\n');
  mkdirSync(join(home, 'secrets'));
  if (signedIn) writeFileSync(join(home, 'secrets', 'claude-token'), 'not-a-real-token');
  const routes = foundryRoutes((kind, subject) => { audits.push(`${kind} ${subject}`); }, home);
  const post = async (path: string, body?: unknown): Promise<unknown> => {
    const route = routes.find(entry => entry.method === 'POST' && entry.pattern.test(path))!;
    return route.handler({ params: route.pattern.exec(path)!.slice(1), body, req: undefined as never, res: undefined as never });
  };
  return { home, audits, post, status: (id: number) => foundryBoard(home, Date.now()).tickets.find(card => card.id === id)?.status };
}

describe('tickets from the tab', () => {
  test('are added as drafts, then approved, stopped and retried', async () => {
    const { home, audits, post, status } = setUp();
    expect(await post('/api/foundry/tickets', ticket)).toEqual({ ok: true, id: 1 });
    expect(status(1)).toBe('draft');
    await post('/api/foundry/tickets/1/action', { action: 'approve', hash: foundryTicket(home, 1).hash });
    expect(status(1)).toBe('build');
    await post('/api/foundry/tickets/1/action', { action: 'stop' });
    expect(status(1)).toBe('stopped');
    await post('/api/foundry/tickets/1/action', { action: 'retry', fresh: true });
    expect(status(1)).toBe('build');
    expect(audits).toEqual(['foundry_add 1', 'foundry_approve 1', 'foundry_stop 1', 'foundry_retry 1']);
  });

  test('an answer sends the ticket back to its agent', async () => {
    const { home, post, status } = setUp();
    await post('/api/foundry/tickets', ticket);
    await post('/api/foundry/tickets/1/action', { action: 'approve', hash: foundryTicket(home, 1).hash });
    const store = new Store(join(home, 'foundry.db'));
    store.applyEvent(1, { kind: 'needs_decision', sha: null, base: 'b', question: { text: 'Which?', options: ['x'], recommendation: 'x' } }, 1);
    const { epoch } = foundryBoard(home, 1).tickets[0]!;
    await expect(post('/api/foundry/tickets/1/action', { action: 'answer', epoch: epoch - 1, text: 'x' })).rejects.toThrow('already been answered');
    expect(status(1)).toBe('needs_answer');
    await post('/api/foundry/tickets/1/action', { action: 'answer', epoch, text: 'x' });
    expect(status(1)).toBe('build');
    expect(store.ticket(1).decisions).toEqual([{ question: 'Which?', answer: 'x' }]);
    store.close();
  });

  test.each([
    ['approving text other than what was shown', '/api/foundry/tickets/1/action', { action: 'approve', hash: 'old' }, /changed since you read it/],
    ['an event only the dispatcher may send', '/api/foundry/tickets/1/action', { action: 'published', url: 'x' }, /Invalid/],
    ['an action that does not apply', '/api/foundry/tickets/1/action', { action: 'retry' }, /does not apply/],
    ['an empty answer', '/api/foundry/tickets/1/action', { action: 'answer', epoch: 0, text: ' ' }, /Write an answer/],
    ['an unknown repo', '/api/foundry/tickets', { ...ticket, repo: 'me/other' }, /not listed/],
    ['a ticket without criteria', '/api/foundry/tickets', { ...ticket, acceptance: [] }, /acceptance/],
  ])('refuses %s', async (_name, path, body, message) => {
    const { audits, post, status } = setUp();
    await post('/api/foundry/tickets', ticket);
    await expect(post(path, body)).rejects.toBeInstanceOf(UserError);
    await expect(post(path, body)).rejects.toThrow(message);
    expect(status(1)).toBe('draft');
    expect(audits).toEqual(['foundry_add 1']);
  });

  test('a rejected draft can be brought back and approved', async () => {
    const { home, post, status } = setUp();
    await post('/api/foundry/tickets', ticket);
    await post('/api/foundry/tickets/1/action', { action: 'stop' });
    expect(foundryBoard(home, 1).tickets[0]).toMatchObject({ status: 'stopped', approved: false });
    await post('/api/foundry/tickets/1/action', { action: 'retry' });
    await post('/api/foundry/tickets/1/action', { action: 'approve', hash: foundryTicket(home, 1).hash });
    expect(status(1)).toBe('build');
  });

  test('remote devices need full access', async () => {
    ['tickets', 'tickets/1/action', 'start', 'stop'].forEach(path => expect(requiredRole('POST', `/api/foundry/${path}`)).toBe('full'));
  });
});

describe('starting and stopping', () => {
  test('needs a signed-in agent, and a running Foundry to stop', async () => {
    const { post } = setUp();
    await expect(post('/api/foundry/start')).rejects.toThrow('Sign in an agent first.');
    await expect(post('/api/foundry/stop')).rejects.toThrow('not running');
  });

  test('runs in the background until it is stopped, then can start again', async () => {
    const { home, post } = setUp(true);
    try {
      for (let round = 0; round < 2; round += 1) {
        await post('/api/foundry/start');
        await expect(post('/api/foundry/start')).rejects.toThrow('already starting');
        await expect.poll(() => dispatcherRunning(home), { timeout: 60_000 }).toBe(true);
        await expect(post('/api/foundry/start')).rejects.toThrow('already running');
        await expect.poll(() => foundryBoard(home, 1).starting).toBe(false);
        await post('/api/foundry/stop');
        await expect.poll(() => dispatcherRunning(home), { timeout: 60_000 }).toBe(false);
      }
    } finally {
      writeFileSync(join(home, 'stop-requested'), '');
    }
    expect(foundryBoard(home, Date.now())).toMatchObject({ running: false, stopping: false, problem: null });
  });

  test('stopping cancels a running agent without counting it as a failure', async () => {
    const w = world({ sandbox: Object.assign(new FakeSandbox(), { hang: true }) });
    const { id } = w.add();
    const states: string[] = [];
    const finished = supervise(w.dispatcher, stopAsked(w.config.home), state => { states.push(state); });
    await expect.poll(() => w.sandbox.agentJobs.length, { timeout: 60_000 }).toBe(1);
    writeFileSync(join(w.config.home, 'stop-requested'), '');
    expect(await finished).toBe(true);
    expect(states).toEqual(['running', 'stopping']);
    expect(w.store.ticket(id)).toMatchObject({ status: 'build', failures: 0 });
    expect(w.store.runs(id)[0]!.status).toBe('cancelled');
  });

  test('can be stopped while still waiting for Docker', async () => {
    const w = world({ sandbox: Object.assign(new FakeSandbox(), { isReady: false }) });
    writeFileSync(join(w.config.home, 'stop-requested'), '');
    expect(await supervise(w.dispatcher, stopAsked(w.config.home), () => undefined)).toBe(false);
    w.sandbox.isReady = true;
  });

  test('says why Foundry is waiting or gave up', async () => {
    const { home } = setUp();
    writeFileSync(join(home, 'dispatcher.log'), '{"message":"waiting for Docker and the Foundry images"}\n');
    expect(controlState(home, true).problem).toBe('waiting for Docker and the Foundry images');
    expect(controlState(home, false).problem).toBeNull();
    writeFileSync(join(home, 'dispatcher.log'), '{"message":"running"}\nError: disk full\n    at main\n');
    expect(controlState(home, false).problem).toBe('Error: disk full');
    writeFileSync(join(home, 'config.yml'), 'repos: 5');
    expect(controlState(home, false).problem).toContain('config.yml');
  });

  test('shows a stop in progress, and which agents are signed in', async () => {
    const { home, post } = setUp(true);
    const release = acquireDispatcherLock(home);
    await post('/api/foundry/stop');
    expect(stopRequested(home)).toBe(true);
    expect(foundryBoard(home, 1)).toMatchObject({ stopping: true, repos: [{ name: 'me/pilot', where: '/nowhere', base: 'main', opensPullRequests: false }], agents: [{ name: 'codex', signedIn: false }, { name: 'claude', signedIn: true }] });
    release();
    clearControlFiles(home);
    expect(existsSync(join(home, 'stop-requested'))).toBe(false);
  });
});
