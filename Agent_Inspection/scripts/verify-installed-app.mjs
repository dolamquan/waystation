// Verifies the packaged desktop app (release/win-unpacked) the way a new user would run it:
// no Node.js on PATH, a fresh profile, the bundled runtime only. Never touches your real
// Waystation, Claude or Codex data, and never starts a paid agent.
// Usage: npm run dist:win && npm run desktop:verify:installed
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';
import { pidIsAlive, probeDaemon, readDaemon, requestDaemon } from '../desktop/runtime.mjs';

if (process.platform !== 'win32') throw new Error('Installed-app verification requires Windows.');
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const appDir = join(projectRoot, 'release', 'win-unpacked');
const executablePath = join(appDir, 'Waystation.exe');
const bundledNode = join(appDir, 'resources', 'node', 'node.exe');
if (!existsSync(executablePath)) throw new Error('No packaged app found. Run npm run dist:win first.');

const runRoot = join(projectRoot, '.desktop-verification', `installed-${randomUUID()}`);
// The hook installer only writes under a folder named agent-tower, like the real default home.
const home = join(runRoot, 'agent-tower');
const claudeHome = join(runRoot, 'claude');
for (const dir of [home, claudeHome, join(runRoot, 'appdata'), join(runRoot, 'user')]) mkdirSync(dir, { recursive: true });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const record = (name) => console.log(`PASS ${name}`);

async function until(predicate, label, timeout = 90_000) {
  for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
    if (await predicate()) return;
    await pause(200);
  }
  throw new Error(`Timed out: ${label}`);
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  await new Promise((resolve) => server.close(resolve));
  return String(port);
}

/** The executable path of a running process, via CIM (no extra tooling needed). @param {number} pid */
function processPath(pid) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ExecutablePath`], { encoding: 'utf8', windowsHide: true }).trim();
}

// Like a machine without Node: drop every PATH entry that provides node or npm.
const withoutNode = (process.env.PATH ?? '').split(';').filter((dir) => dir && !['node.exe', 'npm.cmd'].some((file) => existsSync(join(dir, file)))).join(';');
const env = {
  ...process.env, PATH: withoutNode,
  APPDATA: join(runRoot, 'appdata'), USERPROFILE: join(runRoot, 'user'),
  AGENT_TOWER_HOME: home, AGENT_TOWER_PORT: await freePort(), CLAUDE_HOME: claudeHome, CODEX_HOME: join(runRoot, 'codex'),
  AGENT_TOWER_CLAUDE_EXE: join(runRoot, 'missing-claude.exe'), AGENT_TOWER_CODEX_JS: join(runRoot, 'missing-codex.js'),
};
for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'WAYSTATION_NODE', 'npm_execpath', 'npm_node_execpath']) delete env[key];

let application;
let daemonPid;
try {
  application = await _electron.launch({ executablePath, cwd: runRoot, env, timeout: 90_000 });
  const electronPid = application.process().pid;
  const page = await application.firstWindow();
  page.setDefaultTimeout(90_000);
  assert.equal(await application.evaluate(({ app }) => app.isPackaged), true, 'App reports itself as packaged');
  record('packaged app launches with no Node.js on PATH');

  await until(async () => { const info = readDaemon(home); return Boolean(info && await probeDaemon(info)); }, 'daemon readiness');
  const info = readDaemon(home);
  daemonPid = info.pid;
  assert.equal(processPath(info.pid).toLowerCase(), bundledNode.toLowerCase(), 'Daemon runs on the bundled Node runtime');
  record('daemon runs on the bundled Node runtime');

  await until(() => page.url().startsWith(`http://127.0.0.1:${info.port}/`), 'window loads the station');
  await page.getByRole('button', { name: 'Desktop setup', exact: true }).waitFor();
  record('station UI loads from the prebuilt bundle');

  // First launch scans for agents and providers, so allow more than the usual 8 seconds.
  const state = await requestDaemon(info, '/api/state', 30_000);
  assert.ok(Array.isArray(state.agents), 'State API answers');
  record('daemon API answers with the desktop token');

  const response = await fetch(`http://127.0.0.1:${info.port}/api/hooks/install`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-tower-token': info.token }, body: JSON.stringify({ confirm: true }), signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200, 'Hook install succeeds');
  const settings = readFileSync(join(claudeHome, 'settings.json'), 'utf8');
  assert.ok(settings.includes(bundledNode.replaceAll('\\', '/')), 'Claude hooks run on the bundled Node');
  const hookFile = JSON.parse(settings).hooks.PreToolUse[0].hooks[0].command.match(/"([^"]+claude-hook\.mjs)"/)[1];
  execFileSync(bundledNode, ['--check', hookFile], { windowsHide: true });
  record('Claude hooks install with the bundled Node and parse');

  const closed = new Promise((resolve) => application.once('close', resolve));
  await application.evaluate(({ app, dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    setTimeout(() => app.quit(), 50);
  });
  await closed;
  await until(() => !pidIsAlive(electronPid) && !pidIsAlive(daemonPid), 'app and daemon exit after Quit', 30_000);
  application = undefined;
  record('Quit stops the window and its daemon');
  console.log('Installed app verification passed.');
} catch (error) {
  console.error(`Installed app verification failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (application) await application.close().catch(() => {});
  if (daemonPid && pidIsAlive(daemonPid)) {
    try { execFileSync('taskkill.exe', ['/T', '/F', '/PID', String(daemonPid)], { windowsHide: true, stdio: 'ignore' }); } catch { /* already gone */ }
  }
  // Windows can hold profile files briefly after exit; a leftover folder is harmless (.gitignored).
  if (!process.exitCode) {
    try { rmSync(runRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); }
    catch { console.log(`Left verification files in ${runRoot}.`); }
  }
}
