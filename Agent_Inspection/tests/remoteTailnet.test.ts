import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteAccess } from '../daemon/remote/remoteAccess.ts';
import { TailnetNode, findTailnetBinary, parseTailnetEvent, tailnetHostname, type TailnetStatus } from '../daemon/remote/tailnet.ts';
import { TowerStore } from '../daemon/store/db.ts';
import { tempDir } from './helpers.ts';

const DNS_NAME = 'waystation-test.tail0000.ts.net';
const GATEWAY_PORT = 47_361;

/** Stands in for waystation-tsnet: prints FAKE_EVENTS, answers "logout", exits when stdin closes. */
const FAKE_HELPER = `
const events = JSON.parse(process.env.FAKE_EVENTS || '[]');
let i = 0;
const next = () => { if (i < events.length) { console.log(JSON.stringify(events[i++])); setTimeout(next, 20); } };
next();
if (process.env.FAKE_EXIT) setTimeout(() => process.exit(Number(process.env.FAKE_EXIT)), 60);
process.stdin.on('data', (data) => {
  if (String(data).includes('logout')) { console.log(JSON.stringify({ state: 'stopped', message: 'signed out' })); setTimeout(() => process.exit(0), 10); }
});
process.stdin.on('end', () => process.exit(0));
`;
const helperDir = tempDir('tsnet-fake-');
const helperScript = join(helperDir, 'fake-tsnet.cjs');
writeFileSync(helperScript, FAKE_HELPER);

function fakeSpawn(events: readonly object[], exit?: number) {
  const calls: (readonly string[])[] = [];
  const run = (_command: string, args: readonly string[]): ChildProcessWithoutNullStreams => {
    calls.push(args);
    return spawn(process.execPath, [helperScript, ...args], {
      env: { ...process.env, FAKE_EVENTS: JSON.stringify(events), ...(exit === undefined ? {} : { FAKE_EXIT: String(exit) }) },
    });
  };
  return { run, calls };
}

async function until(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function hostStatus(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: GATEWAY_PORT, path: '/remote/session', headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('parseTailnetEvent', () => {
  it('reads helper states and keeps only safe fields', () => {
    expect(parseTailnetEvent('{"state":"running","dnsName":"Waystation-PC.tail1.ts.net","loginName":"me@example.com"}'))
      .toEqual({ state: 'running', dnsName: 'waystation-pc.tail1.ts.net', loginName: 'me@example.com' });
    expect(parseTailnetEvent('{"state":"needs-login","authUrl":"https://login.tailscale.com/a/abc123"}'))
      .toEqual({ state: 'needs-login', authUrl: 'https://login.tailscale.com/a/abc123' });
  });

  it('drops sign-in links that are not Tailscale HTTPS pages, and bad host names', () => {
    expect(parseTailnetEvent('{"state":"needs-login","authUrl":"javascript:alert(1)"}')).toEqual({ state: 'needs-login' });
    expect(parseTailnetEvent('{"state":"needs-login","authUrl":"https://login.tailscale.com.evil.example/a"}')).toEqual({ state: 'needs-login' });
    expect(parseTailnetEvent('{"state":"needs-login","authUrl":"http://login.tailscale.com/a"}')).toEqual({ state: 'needs-login' });
    expect(parseTailnetEvent('{"state":"running","dnsName":"bad host/../x"}')).toEqual({ state: 'running' });
  });

  it('ignores anything that is not a known event', () => {
    for (const line of ['not json', '[]', 'null', '{"state":"off"}', '{"state":"hacked"}', '{}']) expect(parseTailnetEvent(line), line).toBeUndefined();
  });
});

describe('tailnet helpers', () => {
  it('names the device after the computer', () => {
    expect(tailnetHostname('DESKTOP-AB12')).toBe('waystation-desktop-ab12');
    expect(tailnetHostname('My PC (home)')).toBe('waystation-my-pc-home');
    expect(tailnetHostname('***')).toBe('waystation');
  });

  it('finds the helper from the override or the bundled build, never a missing file', () => {
    expect(findTailnetBinary({ WAYSTATION_TSNET_BIN: 'C:/x/tsnet.exe' }, () => true)).toBe('C:/x/tsnet.exe');
    expect(findTailnetBinary({ WAYSTATION_TSNET_BIN: 'C:/x/tsnet.exe' }, () => false)).toBeUndefined();
    expect(findTailnetBinary({}, () => false)).toBeUndefined();
    expect(findTailnetBinary({}, (path) => path.endsWith('waystation-tsnet.exe') || path.endsWith('waystation-tsnet'))).toMatch(/build[\\/]tsnet[\\/]waystation-tsnet/);
  });
});

describe('TailnetNode', () => {
  let node: TailnetNode | undefined;
  afterEach(async () => { await node?.stop(); node = undefined; });

  it('passes its settings to the helper and follows its states', async () => {
    const statuses: TailnetStatus[] = [];
    const fake = fakeSpawn([{ state: 'starting' }, { state: 'needs-login', authUrl: 'https://login.tailscale.com/a/x' }, { state: 'running', dnsName: DNS_NAME }]);
    node = new TailnetNode({ binary: 'tsnet', stateDir: join(helperDir, 'state'), hostname: 'waystation-test', target: '127.0.0.1:4318', spawn: fake.run, onChange: (s) => statuses.push(s) });
    node.start();
    await until(() => node?.status().state === 'running');
    expect(fake.calls[0]).toEqual(['--dir', join(helperDir, 'state'), '--hostname', 'waystation-test', '--target', '127.0.0.1:4318']);
    expect(statuses.map((s) => s.state)).toEqual(['starting', 'starting', 'needs-login', 'running']);
    await node.stop();
    expect(node.status()).toEqual({ state: 'off' });
  });

  it('reports a missing helper instead of failing', () => {
    node = new TailnetNode({ binary: undefined, stateDir: helperDir, hostname: 'w', target: '127.0.0.1:1', onChange: () => undefined });
    node.start();
    expect(node.status().state).toBe('unavailable');
  });

  it('reports a helper that stops on its own and schedules a retry', async () => {
    const fake = fakeSpawn([{ state: 'error', message: 'could not start: no network' }], 1);
    node = new TailnetNode({ binary: 'tsnet', stateDir: helperDir, hostname: 'w', target: '127.0.0.1:1', spawn: fake.run, onChange: () => undefined });
    node.start();
    await until(() => /Retrying/.test(node?.status().message ?? ''));
    expect(node.status().message).toContain('could not start: no network');
  });
});

describe('RemoteAccess with built-in Tailscale', () => {
  let access: RemoteAccess | undefined;
  afterEach(async () => { await access?.stop(); access = undefined; });

  /** `binary: null` stands for a build without the helper. */
  function setup(events: readonly object[], binary: string | null = 'tsnet') {
    const store = new TowerStore(':memory:');
    const fake = fakeSpawn(events);
    access = new RemoteAccess({ store, localHost: '127.0.0.1', localPort: 47_360, token: 't', tailnet: { binary: binary ?? undefined, stateDir: join(helperDir, 'ra'), hostname: 'waystation-test', spawn: fake.run } });
    return { store, access, fake };
  }

  it('reads older settings without the tailnet switch as off', () => {
    const { store, access: remote } = setup([]);
    store.saveRecord('settings', { id: 'remote_access', enabled: true, port: GATEWAY_PORT, hostnames: ['pc.tail0000.ts.net'] });
    expect(remote.config()).toEqual({ enabled: true, port: GATEWAY_PORT, hostnames: ['pc.tail0000.ts.net'], tailnet: false });
  });

  it('answers on the tailnet name once the helper is running, and stops after sign-out', async () => {
    const { access: remote } = setup([{ state: 'running', dnsName: DNS_NAME, loginName: 'me@example.com' }]);
    await remote.configure({ enabled: true, tailnet: true, port: GATEWAY_PORT, hostnames: [] });
    await until(() => remote.status().tailnet.state === 'running');
    expect(remote.status()).toMatchObject({ running: true, tailnetAvailable: true, tailnet: { dnsName: DNS_NAME } });
    expect(await hostStatus(DNS_NAME)).toBe(200);
    expect(await hostStatus('someone-else.tail0000.ts.net')).toBe(403);

    const after = await remote.tailnetLogout();
    expect(after.tailnet.state).toBe('off');
    expect(after.config.tailnet).toBe(false);
    expect(await hostStatus(DNS_NAME)).toBe(403);
    await expect(remote.tailnetLogout()).rejects.toThrow('not running');
  });

  it('keeps the helper running across a save that leaves it on', async () => {
    const { access: remote, fake } = setup([{ state: 'running', dnsName: DNS_NAME }]);
    await remote.configure({ enabled: true, tailnet: true, port: GATEWAY_PORT, hostnames: [] });
    await until(() => remote.status().tailnet.state === 'running');
    await remote.configure({ enabled: true, tailnet: true, port: GATEWAY_PORT, hostnames: ['pc.tail0000.ts.net'] });
    expect(fake.calls).toHaveLength(1);
    expect(await hostStatus(DNS_NAME)).toBe(200);
    await remote.configure({ enabled: false, tailnet: true, port: GATEWAY_PORT, hostnames: [] });
    expect(remote.status()).toMatchObject({ running: false, tailnet: { state: 'off' } });
  });

  it('says so when this build has no helper', async () => {
    const { access: remote } = setup([], null);
    const status = await remote.configure({ enabled: true, tailnet: true, port: GATEWAY_PORT, hostnames: [] });
    expect(status).toMatchObject({ running: true, tailnetAvailable: false, tailnet: { state: 'unavailable' } });
  });
});
