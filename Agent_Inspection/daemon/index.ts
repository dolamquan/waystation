import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { DAEMON_HOST, DAEMON_PORT, paths, usesDefaultHome } from './config.ts';
import { Tower } from './tower.ts';
import { startServer } from './api/server.ts';
import { DEV_WEB_PORT } from './api/security.ts';
import { acquireInstance, pidIsAlive } from './runtime/instance.ts';
import { foundryHome } from './foundry/config.ts';
import { HelperClient } from './foundry/helpers/client.ts';
import { KeepRunning } from './foundry/keepRunning.ts';
import { findTailnetBinary, tailnetHostname } from './remote/tailnet.ts';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const dev = process.argv.includes('--dev');

// One bad request or agent must never take the tower (and every managed agent) down.
process.on('unhandledRejection', (reason) => console.error('[tower] unhandled rejection:', reason));
process.on('uncaughtException', (error) => console.error('[tower] uncaught exception:', error));

/** Tells the desktop that cleanup is complete, so it can end this process if the exit itself freezes. */
function tellDesktopStopped(): Promise<void> {
  return new Promise((resolve) => {
    if (!process.send || !process.connected) { resolve(); return; }
    process.send({ type: 'waystation:stopped' }, () => resolve());
  });
}

const HELPER_EXIT_MS = 8_000;

async function main(): Promise<void> {
  mkdirSync(paths.towerHome, { recursive: true });
  const releaseInstance = acquireInstance(join(paths.towerHome, 'daemon.lock'));
  let tower: Tower | undefined;
  let server: Server | undefined;
  let published = false;
  let shuttingDown = false;
  const startedAt = Date.now();
  const foundry = new KeepRunning(foundryHome());
  const helper = new HelperClient({ home: foundryHome() });
  const shutdown = async (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    foundry.end();
    try {
      if (published) {
        rmSync(paths.daemonInfo, { force: true });
        rmSync(paths.channelsInfo, { force: true });
        rmSync(paths.mcpInfo, { force: true });
      }
      tower?.releaseAllIntercepts();
      // Gives a running job back, without letting a slow Docker hold up the exit.
      await Promise.race([helper.end(), new Promise(resolve => { setTimeout(resolve, HELPER_EXIT_MS); })]);
      server?.close();
      await tower?.shutdown();
    } finally {
      releaseInstance();
      await tellDesktopStopped();
      process.exit(code);
    }
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  // Signals terminate Windows children immediately. The desktop uses its private
  // parent/child IPC channel so approvals and managed agents are cleaned up first.
  process.on('message', (message: unknown) => {
    if (message && typeof message === 'object' && 'type' in message && message.type === 'waystation:shutdown') void shutdown();
  });
  process.on('disconnect', () => void shutdown());
  if (typeof process.send === 'function' && !process.connected) { await shutdown(); return; }
  try {
    // Older versions have no lock: also check their readiness file before SQLite.
    let oldPid: unknown;
    try { oldPid = JSON.parse(readFileSync(paths.daemonInfo, 'utf8')).pid; } catch { /* absent/stale */ }
    if (typeof oldPid === 'number' && oldPid !== process.pid && pidIsAlive(oldPid)) {
      throw new Error('Waystation is already running. Open it, or stop that daemon before starting a new one.');
    }
    const token = randomBytes(24).toString('hex');
    tower = new Tower();
    await tower.start();
    if (shuttingDown) return;
    const remoteTailnet = { binary: findTailnetBinary(), stateDir: join(paths.towerHome, 'tailnet'), hostname: tailnetHostname() };
    server = await startServer({ tower, port: DAEMON_PORT, host: DAEMON_HOST, token, webDist: join(projectRoot, 'web', 'dist'), dev, instance: { pid: process.pid, startedAt }, remoteTailnet });
    writeFileSync(paths.daemonInfo, JSON.stringify({ port: DAEMON_PORT, token, pid: process.pid, startedAt, dev }), { mode: 0o600 });
    // The agent channel CLI reads only this: a token that opens /agent/channel/*, never the operator API.
    writeFileSync(paths.channelsInfo, JSON.stringify({ port: DAEMON_PORT, token: tower.channels.token }), { mode: 0o600 });
    writeFileSync(paths.mcpInfo, JSON.stringify({ url: `http://${DAEMON_HOST}:${DAEMON_PORT}`, token: tower.library.automation.token }), { mode: 0o600 });
    published = true;
    // Test and demo copies of Waystation use their own data folder, and must not start the owner's Foundry.
    if (usesDefaultHome || process.env.FOUNDRY_HOME) { foundry.begin(); helper.begin(); }
    if (process.env.WAYSTATION_DESKTOP === '1') {
      console.log('Waystation desktop daemon is ready. Opening the application window.');
    } else {
      const uiPort = dev ? DEV_WEB_PORT : DAEMON_PORT;
      // Don't print the access token: stdout can land in scrollback, CI logs, or a
      // shared terminal. `npm run open` reads it from the 0600 daemon.json instead.
      console.log(`Waystation is running at http://127.0.0.1:${uiPort}/`);
      console.log('Run `npm run open` to open it (reads the access token from daemon.json).');
    }
  } catch (error) {
    console.error('Failed to start Waystation:', error instanceof Error ? error.message : 'unknown error');
    await shutdown(1);
  }
}

main().catch((error) => {
  console.error('Failed to start Waystation:', error instanceof Error ? error.message : 'unknown error');
  process.exit(1);
});
