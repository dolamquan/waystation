import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { HelperClient } from '../../daemon/foundry/helpers/client.ts';
import { HelperHub, readHubState } from '../../daemon/foundry/helpers/hub.ts';
import { centerAddress, helping, joinCenter, leaveCenter, readJoined, setHelping } from '../../daemon/foundry/helpers/joined.ts';
import { PooledSandbox } from '../../daemon/foundry/helpers/pool.ts';
import { inUse, readSeen, type Presence, type Seen } from '../../daemon/foundry/helpers/presence.ts';
import { claimCode, helperFor, listHelpers, offerCode, removeHelper } from '../../daemon/foundry/helpers/registry.ts';
import { post } from '../../daemon/foundry/helpers/transport.ts';
import { HELPER_PATH, HelperLost, WireError, frame, jobSchema, unframe } from '../../daemon/foundry/helpers/wire.ts';
import type { AgentJob, CheckJob, CheckResult } from '../../daemon/foundry/sandbox.ts';
import { RemoteGateway } from '../../daemon/remote/gateway.ts';
import { FakeSandbox, FakeVendor, addFile, tempDir } from './helpers.ts';
import { world } from './world.ts';

const ID = '3f2b8c1e-6c55-4c53-9a63-0c6a3c1f8d11';
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const eventually = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 20_000, interval: 20 });

class FakePresence implements Presence {
  now: Seen | null = { idleSeconds: 3_600, onBattery: false };
  awake: boolean[] = [];
  seen(): Seen | null { return this.now; }
  keepAwake(on: boolean): void { this.awake = [...this.awake, on]; }
  end(): void { /* nothing runs */ }
}

/** A center with its gateway, and one computer that joined it, talking over real connections. */
async function network() {
  const center = tempDir();
  const other = tempDir();
  const clock = { now: Date.now() };
  const log: string[] = [];
  const hub = new HelperHub({ home: center, log: message => { log.push(message); }, now: () => clock.now });
  await hub.start();
  const port = await freePort();
  const gateway = new RemoteGateway({ devices: { authenticate: () => undefined } as never, localHost: '127.0.0.1', localPort: 1, token: 'local-secret', hostnames: [], audit: () => undefined, helperPort: () => readHubState(center)?.port }, port);
  await gateway.start();
  const url = `http://127.0.0.1:${port}`;
  cleanups.push(() => hub.stop(), () => gateway.stop());
  await joinCenter(other, { url, code: offerCode(center, clock.now).code });
  const local = new FakeSandbox();
  const remote = new FakeSandbox();
  const presence = new FakePresence();
  const client = new HelperClient({ home: other, sandbox: remote, presence, pace: { askMs: 20, beatMs: 20 } });
  cleanups.push(() => client.end());
  return { center, other, clock, log, hub, url, local, remote, presence, client, pool: new PooledSandbox(local, hub, message => { log.push(message); }) };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  await new Promise(resolve => { server.close(resolve); });
  return port;
}

const checkJob = (over: Partial<CheckJob> = {}): CheckJob => ({ runId: 'run5', bundle: Buffer.from('repo'), rules: { checks: [{ name: 'test', run: 'npm test' }] }, timeoutMs: 1_000, signal: new AbortController().signal, ...over });
const agentJob = (over: Partial<AgentJob> = {}): AgentJob => ({
  runId: 'run6', bundle: Buffer.from('repo'), start: 'a'.repeat(40), command: { args: ['claude'], env: { CLAUDE_CODE_OAUTH_TOKEN: 't' }, files: [], keep: [] }, prompt: 'Do it',
  timeoutMs: 1_000, signal: new AbortController().signal, wrapUp: new AbortController().signal, onStdout: () => undefined, ...over,
});
const hangingCheck = (sandbox: FakeSandbox): void => { sandbox.hang = true; };

describe('sharing work', () => {
  test('checks run on the free computer, and its answer comes back', async () => {
    const n = await network();
    n.client.begin();
    await eventually(() => expect(n.hub.free()).toBe(1));
    expect(await n.pool.runChecks(checkJob())).toEqual([{ name: 'test', ok: true, output: 'ok' }]);
    expect([n.remote.checkJobs.length, n.local.checkJobs.length]).toEqual([1, 0]);
    expect(n.remote.checkJobs[0]).toMatchObject({ runId: 'run5', rules: { checks: [{ name: 'test', run: 'npm test' }] } });
    expect(n.remote.checkJobs[0]!.bundle.toString()).toBe('repo');
    await eventually(() => expect(n.presence.awake).toEqual([true, false]));
  });

  test('without a helper, everything happens here, one check at a time', async () => {
    const n = await network();
    let running = 0;
    let most = 0;
    n.local.runChecks = async (): Promise<CheckResult[]> => { running += 1; most = Math.max(most, running); await new Promise(resolve => { setTimeout(resolve, 20); }); running -= 1; return []; };
    await Promise.all([n.pool.runChecks(checkJob()), n.pool.runChecks(checkJob({ runId: 'run7' }))]);
    expect(most).toBe(1);
  });

  test('an agent moves only when this computer is busy and its login cannot change', async () => {
    const n = await network();
    n.client.begin();
    await eventually(() => expect(n.hub.free()).toBe(1));
    await n.pool.runAgent(agentJob(), () => undefined);
    expect([n.local.agentJobs.length, n.remote.agentJobs.length]).toEqual([1, 0]);
    let release = (): void => undefined;
    n.local.runChecks = () => new Promise(resolve => { release = () => resolve([]); });
    const original = n.hub.free.bind(n.hub);
    n.hub.free = () => 0;
    const busy = n.pool.runChecks(checkJob());
    await new Promise(resolve => { setTimeout(resolve, 20); });
    n.hub.free = original;
    const heard: string[] = [];
    const result = await n.pool.runAgent(agentJob({ onStdout: chunk => { heard.push(chunk.toString()); } }), () => undefined);
    expect(result.patch).toEqual(addFile('b.txt', 'two'));
    expect(heard.join('')).toBe(n.remote.stdout);
    expect(n.remote.agentJobs[0]!.command).toMatchObject({ env: { CLAUDE_CODE_OAUTH_TOKEN: 't' }, keep: [] });
    await eventually(() => expect(n.hub.free()).toBe(1));
    await n.pool.runAgent(agentJob({ command: { args: ['codex'], env: {}, files: [], keep: ['auth.json'] } }), () => undefined);
    expect([n.local.agentJobs.length, n.remote.agentJobs.length]).toEqual([2, 1]);
    release();
    await busy;
  });

  test('when the other computer goes silent, checks are done here instead', async () => {
    const n = await network();
    hangingCheck(n.remote);
    n.client.begin();
    await eventually(() => expect(n.hub.free()).toBe(1));
    const result = n.pool.runChecks(checkJob());
    await eventually(() => expect(n.remote.checkJobs.length + Number(readHubState(n.center)?.seats[0]?.runId === 'run5')).toBeGreaterThan(0));
    void n.client.end();
    await new Promise(resolve => { setTimeout(resolve, 100); });
    n.clock.now += 100_000;
    expect(await result).toHaveLength(1);
    expect(n.local.checkJobs).toHaveLength(1);
    expect(n.log).toContain('doing it here instead');
    expect(n.hub.free()).toBe(0);
  });

  test('a computer that cannot do the work is left alone for a while', async () => {
    const n = await network();
    n.remote.failWith = new Error('Docker is broken');
    n.client.begin();
    await eventually(() => expect(n.hub.free()).toBe(1));
    expect(await n.pool.runChecks(checkJob())).toHaveLength(1);
    expect(n.local.checkJobs).toHaveLength(1);
    await new Promise(resolve => { setTimeout(resolve, 100); });
    expect(n.hub.free()).toBe(0);
  });

  test('stopping the ticket stops the other computer too', async () => {
    const n = await network();
    hangingCheck(n.remote);
    n.client.begin();
    await eventually(() => expect(n.hub.free()).toBe(1));
    const stop = new AbortController();
    const result = n.pool.runChecks(checkJob({ signal: stop.signal }));
    const outcome = expect(result).rejects.toThrow();
    await eventually(() => expect(readHubState(n.center)?.seats[0]?.state).toBe('busy'));
    await eventually(() => expect(helping(n.other)?.state?.state).toBe('busy'));
    stop.abort();
    await outcome;
    await eventually(() => expect(n.hub.free()).toBe(1));
    expect(n.local.checkJobs).toHaveLength(0);
  });

  test('a computer in use takes nothing, and switching helping off gives its job back', async () => {
    const n = await network();
    n.presence.now = { idleSeconds: 5, onBattery: false };
    n.client.begin();
    await eventually(() => expect(readHubState(n.center)?.seats[0]).toMatchObject({ state: 'resting', why: 'In use.' }));
    expect(n.hub.free()).toBe(0);
    setHelping(n.other, { on: true, mode: 'always' });
    await eventually(() => expect(n.hub.free()).toBe(1));
    hangingCheck(n.remote);
    const result = n.pool.runChecks(checkJob());
    await eventually(() => expect(helping(n.other)?.state?.state).toBe('busy'));
    setHelping(n.other, { on: false, mode: 'always' });
    expect(await result).toHaveLength(1);
    expect(n.local.checkJobs).toHaveLength(1);
  });

  test('the owner stepping in ends the agent but keeps its work', async () => {
    const n = await network();
    n.remote.busy = true;
    n.client.begin();
    await eventually(() => expect(n.hub.free()).toBe(1));
    const wrapUp = new AbortController();
    const running = n.hub.run({ bundle: Buffer.from('repo'), signal: new AbortController().signal, wrapUp: wrapUp.signal, make: id => ({ kind: 'agent', id, runId: 'run9', start: 'a'.repeat(40), prompt: 'x', timeoutMs: 1_000, command: { args: ['claude'], env: {}, files: [] } }) });
    await eventually(() => expect(helping(n.other)?.state?.state).toBe('busy'));
    wrapUp.abort();
    expect((await running).payload).toEqual(addFile('b.txt', 'two'));
  });
});

describe('bad connections', () => {
  test('a finished result is kept and sent again until the center answers, once', async () => {
    const n = await network();
    await n.client.end();
    let down = false;
    const sent: string[] = [];
    const client = new HelperClient({ home: n.other, sandbox: n.remote, presence: n.presence, pace: { askMs: 20, beatMs: 20 }, send: async (url, options) => {
      if (url.endsWith('result')) { sent.push(url); down = sent.length < 8; }
      if (down) { if (sent.length < 8) down = false; throw new Error('offline'); }
      return post(url, options);
    } });
    cleanups.push(() => client.end());
    client.begin();
    await eventually(() => expect(n.hub.free()).toBe(1));
    expect(await n.pool.runChecks(checkJob())).toHaveLength(1);
    expect([sent.length, n.remote.checkJobs.length, n.local.checkJobs.length]).toEqual([8, 1, 0]);
  });

  test('a big repo on a slow line is not mistaken for a lost helper', async () => {
    const n = await network();
    const { token } = readJoined(n.other)!;
    const ask = () => post(`${n.url}${HELPER_PATH}next`, { body: Buffer.from('{"state":"free","why":""}'), headers: { authorization: `Bearer ${token}` } });
    await ask();
    const result = n.pool.runChecks(checkJob({ bundle: Buffer.alloc(20_000_000) }));
    expect((await ask()).body.length).toBeGreaterThan(20_000_000);
    n.clock.now += 200_000;
    await new Promise(resolve => { setTimeout(resolve, 2_500); });
    expect(n.local.checkJobs).toHaveLength(0);
    n.clock.now += 200_000;
    expect(await result).toHaveLength(1);
    expect(n.local.checkJobs).toHaveLength(1);
  });

  test('what a crash left running is cleaned up even while the computer is in use', async () => {
    const n = await network();
    let cleaned = 0;
    n.remote.recover = async () => { cleaned += 1; };
    n.presence.now = { idleSeconds: 0, onBattery: false };
    n.client.begin();
    await eventually(() => expect(helping(n.other)?.state?.state).toBe('resting'));
    expect(cleaned).toBe(1);
  });

  test('joining again shows the state again', async () => {
    const n = await network();
    n.client.begin();
    await eventually(() => expect(helping(n.other)?.state?.state).toBe('free'));
    leaveCenter(n.other);
    await joinCenter(n.other, { url: n.url, code: offerCode(n.center, n.clock.now).code });
    await eventually(() => expect(helping(n.other)?.state?.state).toBe('free'));
  });
});

describe('who may help', () => {
  test('a code works once, not after too many guesses, and not for long', () => {
    const home = tempDir();
    const { code } = offerCode(home, 1);
    const token = claimCode(home, ` ${code.toLowerCase()} `, 'Main\u200b  laptop', 2)!;
    expect(helperFor(home, token)).toMatchObject({ name: 'Main laptop' });
    expect(claimCode(home, code, 'x', 2)).toBeNull();
    expect(helperFor(home, 'nope')).toBeUndefined();
    const second = offerCode(home, 1).code;
    for (let guess = 0; guess < 5; guess += 1) expect(claimCode(home, 'WRONG', 'x', 2)).toBeNull();
    expect(claimCode(home, second, 'x', 2)).toBeNull();
    expect(claimCode(home, offerCode(home, 1).code, 'x', 11 * 60_000)).toBeNull();
    removeHelper(home, listHelpers(home)[0]!.id);
    expect(helperFor(home, token)).toBeUndefined();
  });

  test('a removed computer is turned away and told so', async () => {
    const n = await network();
    n.client.begin();
    await eventually(() => expect(n.hub.free()).toBe(1));
    removeHelper(n.center, listHelpers(n.center)[0]!.id);
    await eventually(() => expect(helping(n.other)?.state?.why).toContain('Add it again'));
    await eventually(() => expect(n.hub.free()).toBe(0));
  });

  test('the gateway lets helpers reach only the job desk, and never with the local token', async () => {
    const n = await network();
    const call = (path: string, headers = {}) => post(`${n.url}${path}`, { body: Buffer.from('{}'), headers });
    expect((await call(`${HELPER_PATH}next`)).status).toBe(401);
    const { token } = readJoined(n.other)!;
    expect((await call('/api/foundry/start', { authorization: `Bearer ${token}` })).status).toBe(401);
    expect((await call(`${HELPER_PATH}../api/foundry/start`, { authorization: `Bearer ${token}` })).status).toBe(401);
    expect((await call(`${HELPER_PATH}next`, { origin: 'https://evil.example' })).status).toBe(403);
    await n.hub.stop();
    expect((await call(`${HELPER_PATH}next`)).status).toBe(503);
    for (let attempt = 0; attempt < 10; attempt += 1) await call(`${HELPER_PATH}pair`);
    expect((await call(`${HELPER_PATH}pair`)).status).toBe(429);
  });

  test('joining needs an encrypted address, a right code and a stopped Foundry', async () => {
    expect(centerAddress('spare.tail1.ts.net/')).toBe('https://spare.tail1.ts.net');
    expect(() => centerAddress('http://spare.tail1.ts.net')).toThrow('https://');
    const n = await network();
    const home = tempDir();
    await expect(joinCenter(home, { url: n.url, code: 'WRONG' })).rejects.toThrow('does not accept that code');
    await expect(joinCenter(home, { url: n.url, code: 'x' }, async () => ({ status: 200, body: Buffer.from('<html>') }))).rejects.toThrow('did not answer like');
    await expect(joinCenter(home, { url: n.url, code: 'x' }, async () => { throw new Error('no route'); })).rejects.toThrow('Could not reach');
    expect(helping(home)).toBeNull();
    expect(JSON.stringify(helping(n.other))).not.toContain(readJoined(n.other)!.token);
    leaveCenter(n.other);
    expect(helping(n.other)).toBeNull();
  });
});

describe('what may be sent', () => {
  const check = { kind: 'check', id: ID, runId: 'run1', rules: { checks: [{ name: 'a', run: 'b' }] }, timeoutMs: 1 };
  const agent = { kind: 'agent', id: ID, runId: 'run1', start: 'a'.repeat(40), prompt: '', timeoutMs: 1, command: { args: ['claude'], env: {}, files: [] } };

  test('bytes and details arrive as sent, and broken messages are refused', () => {
    const { meta, payload } = unframe(jobSchema, frame(check, Buffer.from([0, 255])));
    expect([meta, [...payload]]).toEqual([check, [0, 255]]);
    for (const bad of [Buffer.alloc(2), Buffer.from([0, 0, 0, 9, 1]), frame({ kind: 'other' })]) expect(() => unframe(jobSchema, bad)).toThrow(WireError);
  });

  test('a job cannot reach past its container', () => {
    const bad = [
      { ...check, runId: 'run1 --privileged' }, { ...agent, start: '--output=/x' },
      { ...agent, command: { ...agent.command, env: { DOCKER_HOST: 'tcp://x' } } }, { ...agent, command: { ...agent.command, files: [{ path: '../x', content: '' }] } },
    ];
    expect(jobSchema.safeParse(agent).success).toBe(true);
    for (const job of bad) expect(jobSchema.safeParse(job).success).toBe(false);
  });
});

test('a computer counts as unused after 10 minutes, and only on mains power', () => {
  const at = (seen: Seen | null) => inUse('idle', { seen: () => seen });
  expect(at({ idleSeconds: 601, onBattery: false })).toBeNull();
  expect([at({ idleSeconds: 599, onBattery: false }), at({ idleSeconds: 601, onBattery: true })]).toEqual(['In use.', 'Running on battery.']);
  expect(at(null)).toContain('Cannot tell');
  expect(inUse('always', { seen: () => null })).toBeNull();
  expect([readSeen('12 Online\r'), readSeen('12 Offline'), readSeen('x')]).toEqual([{ idleSeconds: 12, onBattery: false }, { idleSeconds: 12, onBattery: true }, null]);
});

test('losing a helper costs the ticket nothing', async () => {
  const claude = new FakeVendor('claude');
  const sandbox = new FakeSandbox();
  const w = world({ sandbox, claude });
  const { id } = w.add();
  sandbox.failWith = new HelperLost('The other computer went away.');
  await w.dispatcher.tick();
  await w.dispatcher.idle();
  expect(w.store.ticket(id)).toMatchObject({ status: 'build', failures: 0 });
  expect(w.store.runs(id)[0]).toMatchObject({ status: 'cancelled', detail: 'The other computer went away. It starts again.' });
  sandbox.failWith = undefined;
  await w.settle();
  expect(w.store.ticket(id).status).toBe('done');
});

test.each([[true, 2], [false, 1]])('with a helper free (%s), up to %i tickets are checked at once', async (free, expected) => {
  const sandbox = Object.assign(new FakeSandbox([addFile('b.txt', '1'), addFile('c.txt', '2')]), { checkRoom: () => (free ? 1 : 0) });
  let running = 0;
  let most = 0;
  sandbox.runChecks = async () => {
    running += 1;
    most = Math.max(most, running);
    await new Promise(resolve => { setTimeout(resolve, 1_500); });
    running -= 1;
    return [{ name: 'test', ok: true, output: '' }];
  };
  const w = world({ sandbox });
  w.add();
  w.add({ title: 'Add c' });
  await w.settle();
  expect(w.store.tickets().map(ticket => ticket.status)).toEqual(['done', 'done']);
  expect(most).toBe(expected);
});
