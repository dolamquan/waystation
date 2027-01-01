// Auto-update for the installed Windows app (electron-updater + the feed in resources/app-update.yml).
// The pure parts (feed resolution, state transitions, labels, messages) are exported for tests;
// attachDesktopUpdates() is the Electron glue that desktop/main.mjs calls once.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

/** How often an installed app looks for a newer release while it stays open. */
export const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** The update log rolls over to `<file>.old` past this size. */
export const UPDATE_LOG_MAX_BYTES = 1024 * 1024;
/** Overrides the built-in feed with a static (generic) feed URL, e.g. for testing or self-hosting. */
export const UPDATE_URL_ENV = 'WAYSTATION_UPDATE_URL';
/** Set to `off` to turn automatic updates off. */
export const UPDATES_ENV = 'WAYSTATION_UPDATES';

const OFF_VALUES = new Set(['off', '0', 'false', 'no', 'disabled']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_ERROR_LENGTH = 300;

/**
 * @typedef {{ phase: 'disabled' | 'idle' | 'checking' | 'downloading' | 'ready' | 'current' | 'error', version?: string, percent?: number, message?: string }} UpdateState
 * @typedef {{ type: 'checking' } | { type: 'available', version: string } | { type: 'not-available', version?: string } | { type: 'progress', percent: number } | { type: 'downloaded', version: string } | { type: 'error', message: string }} UpdateEvent
 * @typedef {{ mode: 'off' } | { mode: 'built-in', warning?: string } | { mode: 'generic', url: string }} UpdateFeed
 * @typedef {{ info: (message: unknown) => void, warn: (message: unknown) => void, error: (message: unknown) => void }} UpdateLog
 */

/** @type {UpdateState} */
export const IDLE_UPDATE_STATE = Object.freeze({ phase: 'idle' });

/**
 * Which feed to use: the one built into app-update.yml (electron-builder.yml `publish`), a generic
 * feed from WAYSTATION_UPDATE_URL, or none. Only https feeds are accepted, plus http on localhost for testing.
 * @param {Record<string, string | undefined>} env
 * @returns {UpdateFeed}
 */
export function resolveUpdateFeed(env) {
  if (OFF_VALUES.has(String(env[UPDATES_ENV] ?? '').trim().toLowerCase())) return { mode: 'off' };
  const raw = String(env[UPDATE_URL_ENV] ?? '').trim();
  if (!raw) return { mode: 'built-in' };
  let url;
  try { url = new URL(raw); } catch { return { mode: 'built-in', warning: `${UPDATE_URL_ENV} is not a valid URL; using the built-in update feed.` }; }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));
  if (!secure) return { mode: 'built-in', warning: `${UPDATE_URL_ENV} must use https (http only for localhost); using the built-in update feed.` };
  if (url.username || url.password) return { mode: 'built-in', warning: `${UPDATE_URL_ENV} must not contain credentials; using the built-in update feed.` };
  url.search = '';
  url.hash = '';
  return { mode: 'generic', url: url.href.endsWith('/') ? url.href : `${url.href}/` };
}

/**
 * The next update state. A downloaded update stays "ready" through later checks and errors, because it
 * is still on disk and will install on restart.
 * @param {UpdateState} state @param {UpdateEvent} event @returns {UpdateState}
 */
export function nextUpdateState(state, event) {
  if (state.phase === 'disabled') return state;
  switch (event.type) {
    case 'checking':
      return state.phase === 'ready' || state.phase === 'downloading' || state.phase === 'checking' ? state : { phase: 'checking' };
    case 'available':
      if ((state.phase === 'ready' || state.phase === 'downloading') && state.version === event.version) return state;
      return { phase: 'downloading', version: event.version, percent: 0 };
    case 'not-available':
      return state.phase === 'ready' ? state : { phase: 'current', ...(event.version ? { version: event.version } : {}) };
    case 'progress': {
      if (state.phase !== 'downloading') return state;
      const percent = Math.max(0, Math.min(100, Math.round(Number(event.percent) || 0)));
      return percent === state.percent ? state : { ...state, percent };
    }
    case 'downloaded':
      return state.phase === 'ready' && state.version === event.version ? state : { phase: 'ready', version: event.version };
    case 'error':
      if (state.phase === 'ready' || (state.phase === 'error' && state.message === event.message)) return state;
      return { phase: 'error', message: event.message };
    default:
      return state;
  }
}

/**
 * The tray / menu entry for a state.
 * @param {UpdateState} state
 * @returns {{ label: string, enabled: boolean, action: 'check' | 'restart' | null }}
 */
export function updateMenuItem(state) {
  switch (state.phase) {
    case 'disabled': return { label: state.message ?? 'Updates are off', enabled: false, action: null };
    case 'checking': return { label: 'Checking for updates…', enabled: false, action: null };
    case 'downloading': return { label: `Downloading update ${state.version} (${state.percent ?? 0}%)`, enabled: false, action: null };
    case 'ready': return { label: `Restart to update to ${state.version}`, enabled: true, action: 'restart' };
    default: return { label: 'Check for updates', enabled: true, action: 'check' };
  }
}

/**
 * A short, readable reason for a failed check or download (full stack traces go to the log).
 * @param {unknown} error @returns {string}
 */
export function describeUpdateError(error) {
  const code = /** @type {{ code?: unknown }} */ (error ?? {}).code;
  const text = error instanceof Error ? error.message : String(error);
  if (code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' || /No published versions/i.test(text)) return 'No release has been published to the update feed yet.';
  if (code === 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' || /\b404\b/.test(text)) return 'The update feed has no latest.yml for this release (HTTP 404).';
  if (/ERR_INTERNET_DISCONNECTED|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ERR_NAME_NOT_RESOLVED/i.test(text)) return 'The update feed could not be reached (offline or blocked).';
  const firstLine = text.split(/\r?\n/, 1)[0].trim() || 'Unknown error';
  return firstLine.length > MAX_ERROR_LENGTH ? `${firstLine.slice(0, MAX_ERROR_LENGTH - 1)}…` : firstLine;
}

/**
 * What a manual "Check for updates" tells the user.
 * @param {UpdateState} state @param {string} currentVersion @param {string} logFile
 * @returns {{ type: 'info' | 'warning', message: string, detail: string, offerRestart: boolean }}
 */
export function manualCheckMessage(state, currentVersion, logFile) {
  switch (state.phase) {
    case 'ready': return { type: 'info', message: `Waystation ${state.version} is ready to install.`, detail: 'Restart now to update. Otherwise it installs the next time you quit Waystation.', offerRestart: true };
    case 'downloading': return { type: 'info', message: `Downloading Waystation ${state.version}.`, detail: 'It downloads in the background. You will be told when it is ready to install.', offerRestart: false };
    case 'current': return { type: 'info', message: 'Waystation is up to date.', detail: `You have version ${currentVersion}.`, offerRestart: false };
    case 'error': return { type: 'warning', message: 'Could not check for updates.', detail: `${state.message}\n\nDetails are in ${logFile}`, offerRestart: false };
    case 'disabled': return { type: 'info', message: state.message ?? 'Updates are off.', detail: `You have version ${currentVersion}.`, offerRestart: false };
    default: return { type: 'info', message: 'Still checking for updates.', detail: 'Try again in a moment.', offerRestart: false };
  }
}

/** @param {unknown[]} parts */
function formatLogParts(parts) {
  return parts.map((part) => (part instanceof Error ? part.stack ?? part.message : typeof part === 'string' ? part : JSON.stringify(part))).join(' ');
}

/**
 * A small file logger (electron-updater's `logger` interface). Warnings and errors are mirrored to stderr.
 * @param {string} file
 * @param {{ maxBytes?: number, now?: () => Date, mirror?: (line: string) => void }} [options]
 * @returns {UpdateLog}
 */
export function createUpdateLog(file, { maxBytes = UPDATE_LOG_MAX_BYTES, now = () => new Date(), mirror = (line) => console.error(line) } = {}) {
  /** @param {string} level @param {unknown[]} parts */
  const write = (level, parts) => {
    const line = `${now().toISOString()} ${level} ${formatLogParts(parts)}`;
    try {
      mkdirSync(dirname(file), { recursive: true });
      try { if (statSync(file).size > maxBytes) renameSync(file, `${file}.old`); } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error; }
      appendFileSync(file, `${line}\n`);
    } catch (error) {
      mirror(`Could not write the update log ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (level !== 'INFO') mirror(line);
  };
  return { info: (...parts) => write('INFO', parts), warn: (...parts) => write('WARN', parts), error: (...parts) => write('ERROR', parts) };
}

/**
 * @typedef {{
 *   checkForUpdates: () => Promise<unknown>,
 *   install: (isSilent?: boolean, isForceRunAfter?: boolean) => boolean,
 *   setFeedURL: (options: { provider: 'generic', url: string }) => void,
 *   on: (event: string, listener: (...args: any[]) => void) => unknown,
 *   logger: unknown, autoDownload: boolean, autoInstallOnAppQuit: boolean,
 * }} AutoUpdaterLike
 * @typedef {{ once: (event: 'quit', listener: () => void) => unknown, removeListener: (event: 'quit', listener: () => void) => unknown }} QuitEmitter
 */

/**
 * The update state machine wired to electron-updater, without any UI. Downloads happen in the background;
 * a downloaded update installs on restartToUpdate() or, failing that, the next time the app quits.
 * @param {{
 *   packaged: boolean, autoUpdater: AutoUpdaterLike, app: QuitEmitter, log: UpdateLog,
 *   env?: Record<string, string | undefined>, intervalMs?: number,
 *   quitForUpdate: () => Promise<boolean>, onChange?: (state: UpdateState) => void, onReady?: (version: string) => void,
 * }} options
 */
export function createUpdateController({ packaged, autoUpdater, app, log, env = process.env, intervalMs = UPDATE_INTERVAL_MS, quitForUpdate, onChange = () => {}, onReady = () => {} }) {
  const feed = resolveUpdateFeed(env);
  /** @type {UpdateState} */
  let state = !packaged ? { phase: 'disabled', message: 'Updates apply to the installed app' }
    : feed.mode === 'off' ? { phase: 'disabled', message: `Automatic updates are off (${UPDATES_ENV})` } : IDLE_UPDATE_STATE;
  /** @type {Promise<UpdateState> | undefined} */
  let pending;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let timer;
  let announced;

  /** @param {UpdateEvent} event */
  const apply = (event) => {
    const previous = state;
    state = nextUpdateState(state, event);
    if (state === previous) return;
    onChange(state);
    if (state.phase === 'ready' && announced !== state.version) { announced = state.version; onReady(state.version ?? ''); }
  };

  if (state.phase !== 'disabled') {
    autoUpdater.logger = log;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    if (feed.mode === 'built-in' && feed.warning) log.warn(feed.warning);
    if (feed.mode === 'generic') { autoUpdater.setFeedURL({ provider: 'generic', url: feed.url }); log.info(`Using the update feed ${feed.url} (${UPDATE_URL_ENV}).`); }
    autoUpdater.on('checking-for-update', () => apply({ type: 'checking' }));
    autoUpdater.on('update-available', (info) => { log.info(`Update ${info?.version} found; downloading in the background.`); apply({ type: 'available', version: String(info?.version) }); });
    autoUpdater.on('update-not-available', (info) => apply({ type: 'not-available', version: info?.version }));
    autoUpdater.on('download-progress', (progress) => apply({ type: 'progress', percent: progress?.percent }));
    autoUpdater.on('update-downloaded', (info) => { log.info(`Update ${info?.version} downloaded; it installs on restart or quit.`); apply({ type: 'downloaded', version: String(info?.version) }); });
    autoUpdater.on('error', (error) => { const message = describeUpdateError(error); log.error(`Update failed: ${message}`); apply({ type: 'error', message }); });
  }

  /** Checks once. Concurrent calls share one check; a check is skipped while a download is underway or ready. */
  function check() {
    if (state.phase === 'disabled' || state.phase === 'downloading' || state.phase === 'ready') return Promise.resolve(state);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => autoUpdater.checkForUpdates())
        .then(() => state, (error) => { apply({ type: 'error', message: describeUpdateError(error) }); return state; })
        .finally(() => { pending = undefined; });
    }
    return pending;
  }

  /** Checks now and every intervalMs. Returns a function that stops the periodic checks. */
  function start() {
    if (state.phase === 'disabled') { log.info(`Update checks skipped: ${state.message}.`); return () => {}; }
    void check();
    timer = setInterval(() => void check(), intervalMs);
    timer.unref?.();
    return stop;
  }

  function stop() { clearInterval(timer); timer = undefined; }

  /**
   * Quits through the app's normal shutdown (so the daemon stops cleanly), then installs silently and
   * relaunches. If the user cancels the quit, the update stays ready and installs on the next quit.
   */
  async function restartToUpdate() {
    if (state.phase !== 'ready') return false;
    log.info(`Restarting to install ${state.version}.`);
    autoUpdater.autoInstallOnAppQuit = false;
    const install = () => {
      if (!autoUpdater.install(true, true)) log.error('The update installer did not start; Waystation will quit without updating.');
    };
    app.once('quit', install);
    let quitting = false;
    try { quitting = await quitForUpdate(); }
    catch (error) { log.error(`Could not quit to install the update: ${error instanceof Error ? error.message : String(error)}`); }
    if (!quitting) {
      app.removeListener('quit', install);
      autoUpdater.autoInstallOnAppQuit = true;
      log.info('Restart cancelled; the update installs the next time Waystation quits.');
    }
    return quitting;
  }

  return { get state() { return state; }, check, start, stop, restartToUpdate };
}

/**
 * Electron glue: wires the controller to a tray/menu entry, a "ready" notification and dialogs.
 * @param {{
 *   app: QuitEmitter & { isPackaged: boolean, getVersion: () => string }, autoUpdater: AutoUpdaterLike,
 *   Notification: any, dialog: any, icon: () => unknown, logFile: string, window: () => any,
 *   quitForUpdate: () => Promise<boolean>, onChange?: () => void, env?: Record<string, string | undefined>,
 * }} options
 */
export function attachDesktopUpdates({ app, autoUpdater, Notification, dialog, icon, logFile, window, quitForUpdate, onChange = () => {}, env = process.env }) {
  const log = createUpdateLog(logFile);
  let notice;

  const promptRestart = async (version) => {
    const result = await dialog.showMessageBox(window(), { type: 'info', title: 'Update ready', message: `Waystation ${version} is ready to install.`, detail: 'Restart now to update. Otherwise it installs the next time you quit Waystation.', buttons: ['Restart now', 'Later'], defaultId: 0, cancelId: 1 });
    if (result.response === 0) await controller.restartToUpdate();
  };

  const controller = createUpdateController({
    packaged: app.isPackaged, autoUpdater, app, log, env, quitForUpdate, onChange: () => onChange(),
    onReady: (version) => {
      if (!Notification.isSupported()) return;
      notice?.close();
      notice = new Notification({ title: 'Waystation update ready', body: `Version ${version} is downloaded. Click to restart and update, or it installs when you quit.`, icon: icon() });
      notice.on('click', () => void promptRestart(version).catch((error) => log.error(`Update prompt failed: ${error.message}`)));
      notice.show();
    },
  });

  const checkNow = async () => {
    try {
      if (controller.state.phase === 'ready') return await promptRestart(controller.state.version);
      const state = await controller.check();
      const message = manualCheckMessage(state, app.getVersion(), logFile);
      if (message.offerRestart) return await promptRestart(state.version);
      await dialog.showMessageBox(window(), { type: message.type, title: 'Waystation updates', message: message.message, detail: message.detail, buttons: ['OK'] });
    } catch (error) { log.error(`Manual update check failed: ${error instanceof Error ? error.message : String(error)}`); }
  };

  /** Tray / menu entries for the current state. */
  const menuItems = () => {
    const item = updateMenuItem(controller.state);
    const click = item.action === 'restart' ? () => void controller.restartToUpdate() : item.action === 'check' ? () => void checkNow() : undefined;
    return [{ label: item.label, enabled: item.enabled, click }];
  };

  return { start: controller.start, stop: controller.stop, checkNow, menuItems, get state() { return controller.state; } };
}
