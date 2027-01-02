import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopRuntime, probeDaemon, readDaemon, requestDaemon } from '../desktop/runtime.mjs';
import { tempDir } from './helpers.ts';

const runtimes: DesktopRuntime[] = [];
afterEach(async () => { for (const runtime of runtimes.splice(0)) await runtime.stop(); });

async function freePort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const port = (socket.address() as import('node:net').AddressInfo).port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

async function makeRuntime() {
  const home = tempDir('desktop daemon with spaces-');
  const claudeHome = join(home, 'claude'); mkdirSync(claudeHome);
  const codexHome = join(home, 'codex'); mkdirSync(codexHome);
  const runtime = new DesktopRuntime({ projectRoot: resolve(__dirname, '..'), nodePath: process.execPath, home,
    env: { ...process.env, AGENT_TOWER_PORT: String(await freePort()), CLAUDE_HOME: claudeHome, CODEX_HOME: codexHome, APPDATA: home },
  });
  runtimes.push(runtime);
  return runtime;
}

describe('real desktop daemon lifecycle', () => {
  it('replaces a stale daemon.json whose pid was reused by another process and whose port is closed', async () => {
    const runtime = await makeRuntime();
    const stale = { port: await freePort(), token: 'deadbeef'.repeat(8), pid: process.pid, startedAt: Date.now() - 86_400_000, dev: false };
    writeFileSync(join(runtime.home, 'daemon.json'), JSON.stringify(stale));
    writeFileSync(join(runtime.home, 'daemon.lock'), JSON.stringify({ pid: process.pid, id: 'stale-lock' }));
    const info = await runtime.start();
    expect(info.pid).not.toBe(process.pid);
    expect(runtime.owned).toBe(true);
    expect(await probeDaemon(info)).toBe(true);
  }, 90_000);

  it('authenticates readiness, reuses the daemon without taking ownership, and releases flags on IPC shutdown', async () => {
    const owner = await makeRuntime();
    const info = await owner.start();
    expect(await probeDaemon(info)).toBe(true);
    expect(owner.owned).toBe(true);
    const guest = new DesktopRuntime({ projectRoot: owner.projectRoot, nodePath: process.execPath, home: owner.home, env: owner.env });
    runtimes.push(guest);
    expect((await guest.start()).pid).toBe(info.pid);
    expect(guest.owned).toBe(false);
    await guest.stop();
    expect(await probeDaemon(info)).toBe(true);
    const flag = join(owner.home, 'intercept', '11111111-2222-3333-4444-555555555555');
    mkdirSync(join(owner.home, 'intercept')); writeFileSync(flag, '1');
    expect((await requestDaemon(info, '/api/state')).agents).toBeDefined();
    await owner.stop();
    expect(existsSync(flag)).toBe(false);
    expect(existsSync(join(owner.home, 'daemon.lock'))).toBe(false);
    expect(readDaemon(owner.home)).toBeUndefined();
    expect(await probeDaemon(info)).toBe(false);
  }, 45000);

  it('exits by itself after a shutdown with consoles open', async () => {
    const owner = await makeRuntime();
    const info = await owner.start();
    for (let index = 0; index < 2; index += 1) {
      const response = await fetch(`http://127.0.0.1:${info.port}/api/consoles`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-tower-token': info.token },
        body: JSON.stringify({ kind: 'shell', cwd: owner.home }),
      });
      expect(response.status).toBe(200);
    }
    // The freeze on exit only happens once the shells are up and drawing.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const child = owner.child!;
    await owner.stop();
    // A null code would mean the desktop had to end a frozen daemon.
    expect(child.exitCode).toBe(0);
    expect(owner.owned).toBe(false);
  }, 90_000);

  it('ends a daemon that finished its cleanup but froze while exiting', async () => {
    const runtime = await makeRuntime();
    const frozen = "process.on('message', () => process.send({ type: 'waystation:stopped' }, () => { for (;;); })); process.send('ready')";
    const child = spawn(process.execPath, ['-e', frozen], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    await new Promise<void>((resolve) => child.once('message', () => resolve()));
    runtime.child = child;
    try { await runtime.stop(15_000); } finally { child.kill('SIGKILL'); }
    expect(runtime.owned).toBe(false);
  }, 30_000);

  it('still ends a frozen daemon whose cleanup finished after the first wait ran out', async () => {
    const runtime = await makeRuntime();
    const late = "let asked = false; process.on('message', () => { if (asked) return; asked = true; setTimeout(() => process.send({ type: 'waystation:stopped' }, () => { for (;;); }), 1000); }); process.send('ready')";
    const child = spawn(process.execPath, ['-e', late], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    await new Promise<void>((resolve) => child.once('message', () => resolve()));
    runtime.child = child;
    const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    try {
      await expect(runtime.stop(300)).rejects.toThrow(/still shutting down/);
      await gone;
    } finally { child.kill('SIGKILL'); }
    expect(runtime.owned).toBe(false);
  }, 15_000);

  it('shuts down after its desktop parent disconnects', async () => {
    const owner = await makeRuntime();
    await owner.start();
    const child = owner.child!;
    const closed = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.disconnect();
    await closed;
    expect(readDaemon(owner.home)).toBeUndefined();
    expect(existsSync(join(owner.home, 'daemon.lock'))).toBe(false);
  }, 45000);
});
