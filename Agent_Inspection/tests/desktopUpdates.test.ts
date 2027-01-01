import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createUpdateController, createUpdateLog, describeUpdateError, IDLE_UPDATE_STATE, manualCheckMessage, nextUpdateState,
  resolveUpdateFeed, UPDATE_INTERVAL_MS, UPDATE_URL_ENV, UPDATES_ENV, updateMenuItem,
} from '../desktop/updates.mjs';
import { compareVersions, nextVersion, parseReleaseArgs, publishProvider, releaseProblems } from '../scripts/release.mjs';

describe('update feed resolution', () => {
  it('uses the built-in feed by default', () => {
    expect(resolveUpdateFeed({})).toEqual({ mode: 'built-in' });
  });
  it('turns updates off with WAYSTATION_UPDATES=off', () => {
    expect(resolveUpdateFeed({ [UPDATES_ENV]: ' OFF ' })).toEqual({ mode: 'off' });
    expect(resolveUpdateFeed({ [UPDATES_ENV]: 'on' })).toEqual({ mode: 'built-in' });
  });
  it('accepts an https generic feed and normalizes the trailing slash', () => {
    expect(resolveUpdateFeed({ [UPDATE_URL_ENV]: 'https://updates.example.com/waystation?x=1#y' })).toEqual({ mode: 'generic', url: 'https://updates.example.com/waystation/' });
  });
  it('allows plain http only on localhost', () => {
    expect(resolveUpdateFeed({ [UPDATE_URL_ENV]: 'http://127.0.0.1:8080/' })).toEqual({ mode: 'generic', url: 'http://127.0.0.1:8080/' });
    expect(resolveUpdateFeed({ [UPDATE_URL_ENV]: 'http://updates.example.com/' })).toMatchObject({ mode: 'built-in', warning: expect.stringContaining('https') });
  });
  it('rejects invalid URLs and URLs with credentials', () => {
    expect(resolveUpdateFeed({ [UPDATE_URL_ENV]: 'not a url' })).toMatchObject({ mode: 'built-in', warning: expect.stringContaining('not a valid URL') });
    expect(resolveUpdateFeed({ [UPDATE_URL_ENV]: 'https://user:pw@example.com/' })).toMatchObject({ mode: 'built-in', warning: expect.stringContaining('credentials') });
  });
});

describe('update state transitions', () => {
  it('walks checking -> downloading -> ready', () => {
    let state = nextUpdateState(IDLE_UPDATE_STATE, { type: 'checking' });
    expect(state).toEqual({ phase: 'checking' });
    state = nextUpdateState(state, { type: 'available', version: '0.2.0' });
    expect(state).toEqual({ phase: 'downloading', version: '0.2.0', percent: 0 });
    state = nextUpdateState(state, { type: 'progress', percent: 41.6 });
    expect(state).toEqual({ phase: 'downloading', version: '0.2.0', percent: 42 });
    state = nextUpdateState(state, { type: 'downloaded', version: '0.2.0' });
    expect(state).toEqual({ phase: 'ready', version: '0.2.0' });
  });
  it('reports up to date and errors', () => {
    expect(nextUpdateState({ phase: 'checking' }, { type: 'not-available', version: '0.1.0' })).toEqual({ phase: 'current', version: '0.1.0' });
    expect(nextUpdateState({ phase: 'checking' }, { type: 'error', message: 'offline' })).toEqual({ phase: 'error', message: 'offline' });
  });
  it('keeps a downloaded update ready through later checks and errors', () => {
    const ready = { phase: 'ready', version: '0.2.0' } as const;
    expect(nextUpdateState(ready, { type: 'checking' })).toBe(ready);
    expect(nextUpdateState(ready, { type: 'not-available' })).toBe(ready);
    expect(nextUpdateState(ready, { type: 'error', message: 'offline' })).toBe(ready);
    expect(nextUpdateState(ready, { type: 'downloaded', version: '0.2.0' })).toBe(ready);
    expect(nextUpdateState(ready, { type: 'available', version: '0.3.0' })).toEqual({ phase: 'downloading', version: '0.3.0', percent: 0 });
  });
  it('never leaves the disabled state, ignores stray progress and repeated errors', () => {
    const disabled = { phase: 'disabled', message: 'off' } as const;
    expect(nextUpdateState(disabled, { type: 'downloaded', version: '1.0.0' })).toBe(disabled);
    expect(nextUpdateState(IDLE_UPDATE_STATE, { type: 'progress', percent: 50 })).toBe(IDLE_UPDATE_STATE);
    const error = { phase: 'error', message: 'offline' } as const;
    expect(nextUpdateState(error, { type: 'error', message: 'offline' })).toBe(error);
  });
});

describe('update menu entries and messages', () => {
  it('offers a check, progress or a restart depending on the state', () => {
    expect(updateMenuItem(IDLE_UPDATE_STATE)).toEqual({ label: 'Check for updates', enabled: true, action: 'check' });
    expect(updateMenuItem({ phase: 'checking' })).toMatchObject({ enabled: false, action: null });
    expect(updateMenuItem({ phase: 'downloading', version: '0.2.0', percent: 30 })).toMatchObject({ label: 'Downloading update 0.2.0 (30%)', enabled: false });
    expect(updateMenuItem({ phase: 'ready', version: '0.2.0' })).toEqual({ label: 'Restart to update to 0.2.0', enabled: true, action: 'restart' });
    expect(updateMenuItem({ phase: 'disabled', message: 'Updates apply to the installed app' })).toMatchObject({ enabled: false, action: null });
  });
  it('explains manual check results, including where the log is', () => {
    expect(manualCheckMessage({ phase: 'current' }, '0.1.0', 'log.txt').detail).toContain('0.1.0');
    expect(manualCheckMessage({ phase: 'ready', version: '0.2.0' }, '0.1.0', 'log.txt').offerRestart).toBe(true);
    expect(manualCheckMessage({ phase: 'error', message: 'boom' }, '0.1.0', 'C:/log.txt')).toMatchObject({ type: 'warning', detail: expect.stringContaining('C:/log.txt') });
  });
  it('turns updater errors into short reasons', () => {
    expect(describeUpdateError(Object.assign(new Error('x'), { code: 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' }))).toMatch(/No release has been published/);
    expect(describeUpdateError(new Error('net::ERR_INTERNET_DISCONNECTED'))).toMatch(/could not be reached/);
    expect(describeUpdateError(new Error('Cannot find latest.yml in the latest release artifacts: HttpError: 404'))).toMatch(/HTTP 404/);
    expect(describeUpdateError(new Error(`first line\n${'stack '.repeat(100)}`))).toBe('first line');
    expect(describeUpdateError('x'.repeat(1000)).length).toBeLessThanOrEqual(300);
  });
});

describe('update log', () => {
  let dir: string;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('writes timestamped lines, mirrors problems and rolls over when large', () => {
    dir = mkdtempSync(join(tmpdir(), 'waystation-update-log-'));
    const file = join(dir, 'logs', 'updates.log');
    const mirror = vi.fn();
    const log = createUpdateLog(file, { maxBytes: 200, now: () => new Date('2026-12-03T00:00:00Z'), mirror });
    log.info('Checking for update');
    log.error(new Error('boom'));
    expect(readFileSync(file, 'utf8')).toMatch(/^2026-12-03T00:00:00.000Z INFO Checking for update\n2026-12-03T00:00:00.000Z ERROR Error: boom/);
    expect(mirror).toHaveBeenCalledTimes(1);
    writeFileSync(file, 'x'.repeat(500));
    log.info('after rollover');
    expect(existsSync(`${file}.old`)).toBe(true);
    expect(readFileSync(file, 'utf8')).toContain('after rollover');
  });
});

function fakeUpdater() {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    checkForUpdates: vi.fn(async () => null),
    install: vi.fn(() => true),
    setFeedURL: vi.fn(),
    logger: null as unknown, autoDownload: false, autoInstallOnAppQuit: false,
  });
}
const silentLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe('update controller', () => {
  it('does nothing outside an installed app', () => {
    const autoUpdater = fakeUpdater();
    const controller = createUpdateController({ packaged: false, autoUpdater, app: new EventEmitter(), log: silentLog(), env: {}, quitForUpdate: vi.fn() });
    controller.start();
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(controller.state.phase).toBe('disabled');
  });

  it('configures electron-updater and a generic feed override', () => {
    const autoUpdater = fakeUpdater();
    const log = silentLog();
    createUpdateController({ packaged: true, autoUpdater, app: new EventEmitter(), log, env: { [UPDATE_URL_ENV]: 'https://feed.example.com/w' }, quitForUpdate: vi.fn() });
    expect(autoUpdater).toMatchObject({ logger: log, autoDownload: true, autoInstallOnAppQuit: true });
    expect(autoUpdater.setFeedURL).toHaveBeenCalledWith({ provider: 'generic', url: 'https://feed.example.com/w/' });
  });

  it('checks now and on an interval, and stops cleanly', async () => {
    vi.useFakeTimers();
    try {
      const autoUpdater = fakeUpdater();
      const controller = createUpdateController({ packaged: true, autoUpdater, app: new EventEmitter(), log: silentLog(), env: {}, quitForUpdate: vi.fn() });
      const stop = controller.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
      stop();
      await vi.advanceTimersByTimeAsync(UPDATE_INTERVAL_MS * 3);
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('records a failed check as an error state instead of throwing', async () => {
    const autoUpdater = fakeUpdater();
    autoUpdater.checkForUpdates.mockRejectedValueOnce(Object.assign(new Error('nope'), { code: 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' }));
    const onChange = vi.fn();
    const controller = createUpdateController({ packaged: true, autoUpdater, app: new EventEmitter(), log: silentLog(), env: {}, quitForUpdate: vi.fn(), onChange });
    const state = await controller.check();
    expect(state).toEqual({ phase: 'error', message: 'No release has been published to the update feed yet.' });
    expect(onChange).toHaveBeenCalledWith(state);
  });

  it('follows updater events, announces a ready update once, and logs errors', () => {
    const autoUpdater = fakeUpdater();
    const log = silentLog();
    const onReady = vi.fn();
    const controller = createUpdateController({ packaged: true, autoUpdater, app: new EventEmitter(), log, env: {}, quitForUpdate: vi.fn(), onReady });
    autoUpdater.emit('checking-for-update');
    autoUpdater.emit('update-available', { version: '0.2.0' });
    autoUpdater.emit('download-progress', { percent: 50 });
    expect(controller.state).toEqual({ phase: 'downloading', version: '0.2.0', percent: 50 });
    autoUpdater.emit('update-downloaded', { version: '0.2.0' });
    autoUpdater.emit('update-downloaded', { version: '0.2.0' });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith('0.2.0');
    autoUpdater.emit('error', new Error('later failure'));
    expect(controller.state.phase).toBe('ready');
    expect(log.error).toHaveBeenCalledWith('Update failed: later failure');
  });

  it('skips checks while an update is downloading or ready', async () => {
    const autoUpdater = fakeUpdater();
    const controller = createUpdateController({ packaged: true, autoUpdater, app: new EventEmitter(), log: silentLog(), env: {}, quitForUpdate: vi.fn() });
    autoUpdater.emit('update-downloaded', { version: '0.2.0' });
    await controller.check();
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('restarts through the normal quit, then installs silently and relaunches', async () => {
    const autoUpdater = fakeUpdater();
    const app = new EventEmitter();
    const quitForUpdate = vi.fn(async () => { app.emit('quit'); return true; });
    const controller = createUpdateController({ packaged: true, autoUpdater, app, log: silentLog(), env: {}, quitForUpdate });
    expect(await controller.restartToUpdate()).toBe(false); // nothing downloaded yet
    autoUpdater.emit('update-downloaded', { version: '0.2.0' });
    expect(await controller.restartToUpdate()).toBe(true);
    expect(autoUpdater.install).toHaveBeenCalledWith(true, true);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
  });

  it('keeps the update for the next quit when the user cancels the restart', async () => {
    const autoUpdater = fakeUpdater();
    const app = new EventEmitter();
    const controller = createUpdateController({ packaged: true, autoUpdater, app, log: silentLog(), env: {}, quitForUpdate: vi.fn(async () => false) });
    autoUpdater.emit('update-downloaded', { version: '0.2.0' });
    expect(await controller.restartToUpdate()).toBe(false);
    expect(app.listenerCount('quit')).toBe(0);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    expect(controller.state.phase).toBe('ready');
  });
});

describe('release script helpers', () => {
  it('bumps versions and refuses to go backwards', () => {
    expect(nextVersion('0.1.0', 'patch')).toBe('0.1.1');
    expect(nextVersion('0.1.9', 'minor')).toBe('0.2.0');
    expect(nextVersion('0.9.3', 'major')).toBe('1.0.0');
    expect(nextVersion('0.1.0', '0.3.0')).toBe('0.3.0');
    expect(() => nextVersion('0.2.0', '0.1.5')).toThrow(/not newer/);
    expect(() => nextVersion('0.1.0', '0.2.0-beta.1')).toThrow(/X\.Y\.Z/);
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
  });

  it('parses arguments', () => {
    expect(parseReleaseArgs(['patch'])).toEqual({ bump: 'patch', local: false, dryRun: false });
    expect(parseReleaseArgs(['1.2.3', '--local', '--dry-run'])).toEqual({ bump: '1.2.3', local: true, dryRun: true });
    expect(() => parseReleaseArgs([])).toThrow(/Usage/);
    expect(() => parseReleaseArgs(['huge'])).toThrow(/patch, minor, major/);
    expect(() => parseReleaseArgs(['patch', '--force'])).toThrow(/Unknown option/);
  });

  it('reads the publish provider from electron-builder.yml', () => {
    expect(publishProvider('appId: x\npublish:\n  - provider: github\n    owner: me\n')).toBe('github');
    expect(publishProvider('publish:\n  provider: generic\n  url: https://x/\n')).toBe('generic');
    expect(publishProvider('appId: x\n# publish:\n')).toBeUndefined();
    expect(publishProvider(readFileSync(join(__dirname, '..', 'electron-builder.yml'), 'utf8'))).toBe('github');
  });

  const ok = { provider: 'github', local: false, platform: 'win32', hasToken: false, dirty: [], tagExists: false, workflowTracked: true, branch: 'main', version: '0.2.0' };
  it('lets a clean GitHub Actions release through', () => {
    expect(releaseProblems(ok)).toEqual([]);
  });
  it('blocks a dirty tree, an existing tag, a detached HEAD or an uncommitted workflow for CI releases', () => {
    const problems = releaseProblems({ ...ok, dirty: ['a.ts'], tagExists: true, branch: undefined, workflowTracked: false });
    expect(problems).toHaveLength(4);
  });
  it('requires GH_TOKEN and Windows for local GitHub releases, but not a clean tree', () => {
    expect(releaseProblems({ ...ok, local: true, dirty: ['a.ts'] })).toEqual([expect.stringContaining('GH_TOKEN')]);
    expect(releaseProblems({ ...ok, local: true, hasToken: true, platform: 'linux' })).toEqual([expect.stringContaining('Windows')]);
  });
  it('builds generic-feed releases locally without a token', () => {
    expect(releaseProblems({ ...ok, provider: 'generic', dirty: ['a.ts'] })).toEqual([]);
    expect(releaseProblems({ ...ok, provider: undefined })).toEqual([expect.stringContaining('publish provider')]);
  });
});
