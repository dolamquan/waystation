import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, screen, shell, Tray } from 'electron';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { buildUiIfNeeded, buildUiUrl, redactToken, towerHome } from '../scripts/waystation.mjs';
import { DesktopRuntime, requestDaemon, verifyNode } from './runtime.mjs';
import { daemonEnvironment, effectivePaths, PATH_KEYS, readSettings, validatePreferences, writeSettings } from './settings.mjs';
import { AttentionTracker, allowedPermission, externalUrl, isStationUrl, trustedSender } from './security.mjs';
import { desktopIdentity, DesktopNotifications, registerNotificationShortcut } from './notifications.mjs';
import { appIconPath } from './icon.mjs';
import { desktopLaunch } from './packaging.mjs';
import { attachDesktopUpdates } from './updates.mjs';
import electronUpdater from 'electron-updater';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const launch = desktopLaunch({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, env: process.env });
const home = resolve(towerHome());
mkdirSync(join(home, 'desktop-profile'), { recursive: true });
app.setName('Waystation');
app.setPath('userData', join(home, 'desktop-profile'));
app.setAppUserModelId(desktopIdentity({ packaged: app.isPackaged, execPath: process.execPath, projectRoot }).appUserModelId);

let settings = readSettings(home);
let mainWindow;
let tray;
let runtime;
let nodeVersion;
let stationOrigin;
let socket;
let reconnectTimer;
let finalQuit = false;
let quitPromise;
/** True while a question about quitting is on screen. */
let askingToQuit = false;
let connecting = false;
let notice;
let updates;
let status = 'Starting Waystation';
const agentNotifications = new DesktopNotifications({ Notification, icon: stationIcon, onClick: () => showWindow() });

let cachedStationIcon;

/** The Waystation mark for the window, taskbar, tray and notifications: desktop/assets/waystation.ico, or a drawn fallback. */
function stationIcon() {
  if (cachedStationIcon) return cachedStationIcon;
  const fromFile = nativeImage.createFromPath(appIconPath(projectRoot));
  if (fromFile.isEmpty()) console.error(`Waystation icon missing at ${appIconPath(projectRoot)}; run npm run desktop:icon. Using the drawn fallback.`);
  cachedStationIcon = fromFile.isEmpty() ? drawnStationIcon() : fromFile;
  return cachedStationIcon;
}

/** The Waystation planet in black and green (same artwork as web/public/waystation-mark.svg), drawn without an image file. */
function drawnStationIcon() {
  const size = 32;
  const pixels = Buffer.alloc(size * size * 4);
  const tile = [10, 10, 11], ring = [79, 211, 148], ringBack = [37, 104, 74], moon = [182, 245, 211];
  const lit = [61, 220, 147], shade = [10, 61, 40];
  const tilt = -22 * Math.PI / 180;
  for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) {
    const px = x + 0.5, py = y + 0.5;
    const cornerX = Math.max(0, Math.abs(px - 16) - 8.5), cornerY = Math.max(0, Math.abs(py - 16) - 8.5);
    if (Math.hypot(cornerX, cornerY) > 7.5) continue; // Outside the rounded tile: transparent.
    const dx = px - 16, dy = py - 16.5;
    const rx = dx * Math.cos(-tilt) - dy * Math.sin(-tilt), ry = dx * Math.sin(-tilt) + dy * Math.cos(-tilt);
    // Distance to the tilted ellipse, to first order: |f - 1| / |grad f|.
    const f = Math.hypot(rx / 12.6, ry / 3.9);
    const onRing = Math.abs(f - 1) * f / Math.max(1e-6, Math.hypot(rx / 12.6 ** 2, ry / 3.9 ** 2)) < 0.95;
    const planetDistance = Math.hypot(dx, dy);
    let color = tile;
    if (onRing) color = ringBack;
    if (planetDistance < 7.6) {
      const t = Math.min(1, Math.hypot(px - 13.3, py - 13.5) / 10);
      color = lit.map((channel, i) => Math.round(channel + (shade[i] - channel) * t));
    }
    if (onRing && (ry > 0 || planetDistance >= 7.6)) color = ry > 0 ? ring : ringBack;
    if (Math.hypot(px - 25, py - 6.6) < 2.2) color = moon;
    const offset = (y * size + x) * 4;
    pixels[offset] = color[2]; pixels[offset + 1] = color[1]; pixels[offset + 2] = color[0]; pixels[offset + 3] = 255;
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 1 });
}

function showWindow(destination) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (destination && stationOrigin) mainWindow.webContents.send('desktop:navigate', destination);
}

function updateTray(summary) {
  if (!tray) return;
  status = summary ? `${summary.busy} working · ${summary.attention} need attention · ${summary.approvals} approvals` : status;
  tray.setToolTip(`Waystation — ${status}`.slice(0, 127));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Waystation', click: () => showWindow() },
    { label: 'Needs attention', enabled: Boolean(stationOrigin), click: () => showWindow('attention') },
    { type: 'separator' },
    { label: 'Desktop setup', enabled: Boolean(stationOrigin), click: () => showWindow('setup') },
    { label: 'Attention notifications', type: 'checkbox', checked: settings.notifications, click: (item) => {
      settings.notifications = item.checked;
      writeSettings(home, settings);
      updateTray();
    } },
    ...(updates?.menuItems() ?? []),
    { type: 'separator' },
    { label: 'Quit Waystation', click: () => app.quit() },
  ]));
}

function persistWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  settings.window = { ...mainWindow.getNormalBounds(), maximized: mainWindow.isMaximized() };
  try { writeSettings(home, settings); } catch (error) { console.error('Could not save window preferences:', redactToken(error.message)); }
}

/** Links from the station open in the system browser; an agent's localhost server is fine, the daemon's port is not. */
function browserUrl(url) {
  const stationPort = stationOrigin ? new URL(stationOrigin).port : undefined;
  return externalUrl(url, { allowLoopback: true, blockedPorts: stationPort ? [stationPort] : [] });
}

function createWindow() {
  const display = screen.getPrimaryDisplay().workArea;
  const saved = settings.window;
  const width = Math.min(saved.width, display.width);
  const height = Math.min(saved.height, display.height);
  // Restore only if the window still intersects a connected display.
  const position = Number.isInteger(saved.x) && Number.isInteger(saved.y)
    && screen.getAllDisplays().some(({ workArea: area }) => saved.x + width > area.x + 80 && saved.x < area.x + area.width - 80 && saved.y >= area.y && saved.y < area.y + area.height - 80)
    ? { x: saved.x, y: saved.y } : {};
  mainWindow = new BrowserWindow({
    width, height, ...position, minWidth: Math.min(900, display.width), minHeight: Math.min(620, display.height),
    title: 'Waystation', icon: stationIcon(), backgroundColor: '#0e0e0f', show: false,
    webPreferences: { preload: join(projectRoot, 'desktop', 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false },
  });
  mainWindow.once('ready-to-show', () => { if (saved.maximized) mainWindow.maximize(); if (process.env.WAYSTATION_DESKTOP_HIDDEN !== '1') mainWindow.show(); });
  mainWindow.on('close', (event) => {
    persistWindow();
    if (!finalQuit && tray) { event.preventDefault(); mainWindow.hide(); }
  });
  for (const event of ['resize', 'move', 'maximize', 'unmaximize']) mainWindow.on(event, persistWindow);
  mainWindow.on('page-title-updated', (event) => { event.preventDefault(); });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (stationOrigin && isStationUrl(url, stationOrigin)) return;
    event.preventDefault();
    const external = browserUrl(url);
    if (external) void shell.openExternal(external).catch((error) => console.error('Could not open link:', redactToken(error.message)));
  });
  mainWindow.webContents.on('will-redirect', (event, url) => { if (!stationOrigin || !isStationUrl(url, stationOrigin)) event.preventDefault(); });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const external = browserUrl(url);
    if (external) void shell.openExternal(external).catch((error) => console.error('Could not open link:', redactToken(error.message)));
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  const session = mainWindow.webContents.session;
  // Everything is refused except clipboard writes from the station page itself; before this, every copy button failed.
  session.setPermissionCheckHandler((_contents, permission, requestingOrigin) => allowedPermission(permission, `${requestingOrigin}/`, stationOrigin));
  session.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(allowedPermission(permission, details?.requestingUrl ?? contents.getURL(), stationOrigin)));
  mainWindow.webContents.on('render-process-gone', () => {
    if (!finalQuit) void recover('The station window stopped responding. The daemon is still running.', true);
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Waystation', submenu: [
      { label: 'Desktop setup', accelerator: 'CmdOrCtrl+,', click: () => showWindow('setup') },
      { label: 'Hide to tray', click: () => mainWindow.hide() },
      { label: 'Check for updates…', click: () => void updates?.checkNow() }, { type: 'separator' },
      { label: 'Quit Waystation', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
    ] },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'toggleDevTools' }] },
  ]));
}

function closeFeed() {
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  if (socket) { socket.removeAllListeners(); socket.on('error', () => {}); socket.terminate(); socket = undefined; }
}

function attentionFeed(info) {
  closeFeed();
  const tracker = new AttentionTracker();
  let agents = [], pending = [];
  const connect = () => {
    if (finalQuit || connecting || runtime?.info !== info) return;
    const feed = new WebSocket(`ws://127.0.0.1:${info.port}/ws`, ['agent-tower', info.token], { maxPayload: 8 * 1024 * 1024 });
    socket = feed;
    feed.on('open', () => feed.send(JSON.stringify({ type: 'desktop:register' })));
    feed.on('error', () => {});
    feed.on('close', () => {
      status = 'Disconnected — reconnecting'; updateTray();
      if (!finalQuit && !connecting && runtime?.info === info) reconnectTimer = setTimeout(connect, 2000);
    });
    feed.on('message', (data) => {
      let message;
      try { message = JSON.parse(String(data)); } catch { return; }
      if (message.type === 'desktop:notify' && typeof message.id === 'string') {
        const acknowledge = (ok, error) => {
          if (feed.readyState === WebSocket.OPEN) feed.send(JSON.stringify({ type: 'desktop:ack', id: message.id, ok, ...(error ? { error } : {}) }));
        };
        void agentNotifications.show(message).then(() => acknowledge(true), (error) => acknowledge(false, error.message));
        return;
      }
      if (message.type === 'snapshot') { agents = message.agents ?? []; pending = message.pending ?? []; }
      else if (message.type === 'agents') agents = message.agents ?? [];
      else if (message.type === 'pending') pending = message.pending ?? [];
      else return;
      const summary = tracker.update(agents, pending);
      updateTray(summary);
      if (summary.raised && settings.notifications && Notification.isSupported()) {
        notice?.close();
        notice = new Notification({ title: 'Waystation needs your attention', body: 'An agent needs input, a tool decision, or a guard review. Open the station to respond.', icon: stationIcon() });
        notice.on('click', () => showWindow('attention'));
        notice.on('failed', (_event, error) => console.error('Attention notification failed:', redactToken(String(error))));
        notice.show();
      }
    });
  };
  connect();
}

function preferences() {
  return { ...settings, home, effectivePaths: effectivePaths(settings), nodeVersion, ownsDaemon: runtime?.owned ?? false, version: app.getVersion(), notificationsSupported: Notification.isSupported() };
}

function registerBridge() {
  const handle = (channel, action) => ipcMain.handle(channel, (event, ...args) => {
    if (!trustedSender(event, mainWindow, stationOrigin)) throw new Error('This action is only available inside the Waystation window.');
    return action(...args);
  });
  handle('desktop:settings', () => preferences());
  handle('desktop:choose-path', async (kind) => {
    const choices = {
      project: { title: 'Choose a project folder', properties: ['openDirectory'] },
      claudeHome: { title: 'Choose the Claude session folder', properties: ['openDirectory'] },
      codexHome: { title: 'Choose the Codex session folder', properties: ['openDirectory'] },
      claudeExe: { title: 'Choose Claude Code', properties: ['openFile'], filters: [{ name: 'Executables', extensions: ['exe'] }] },
      codexJs: { title: 'Choose the Codex JavaScript entry', properties: ['openFile'], filters: [{ name: 'JavaScript', extensions: ['js', 'mjs'] }] },
    };
    if (typeof kind !== 'string' || !Object.hasOwn(choices, kind)) throw new Error('That kind of path cannot be selected.');
    const result = await dialog.showOpenDialog(mainWindow, choices[kind]);
    return result.canceled ? undefined : result.filePaths[0];
  });
  handle('desktop:save-settings', async (raw) => {
    if (connecting || quitPromise) throw new Error('Waystation is restarting or shutting down. Try again when it is ready.');
    const next = validatePreferences(raw);
    const pathsChanged = PATH_KEYS.some((key) => settings.paths[key] !== next.paths[key]);
    if (pathsChanged) {
      if (!runtime.owned) throw new Error('These paths belong to a daemon started in a terminal. Stop that daemon, then reopen the desktop app to configure it.');
      const state = await requestDaemon(runtime.info, '/api/state');
      if (state.agents.some((agent) => (agent.tier === 'A' || agent.managed || agent.inTerminal) && agent.status !== 'stopped') || state.pending.length) {
        throw new Error('Stop agents launched by Waystation and resolve held approvals before changing session paths.');
      }
    }
    settings = { ...settings, ...next };
    writeSettings(home, settings);
    updateTray();
    if (pathsChanged) setImmediate(() => { void connectStation(true).catch((error) => recover(error.message)); });
    return preferences();
  });
}

async function connectStation(restart = false) {
  if (connecting) return;
  connecting = true;
  stationOrigin = undefined;
  closeFeed();
  try {
    await mainWindow.loadFile(join(projectRoot, 'desktop', 'status.html'));
    if (restart) await runtime.stop();
    try { nodeVersion = verifyNode(launch.nodePath); }
    catch (error) {
      if (!app.isPackaged) throw error;
      throw new Error('Waystation\'s bundled runtime is missing or damaged. Reinstall Waystation to repair it.');
    }
    if (launch.buildUi) {
      status = 'Building the station'; updateTray();
      mainWindow.webContents.send('desktop:status', 'Preparing your workspace. The first build may take a moment.');
      await buildUiIfNeeded(launch.nodePath);
    }
    if (!runtime || restart) runtime = new DesktopRuntime({ projectRoot, nodePath: launch.nodePath, home, env: { ...daemonEnvironment(settings), ...launch.extraEnv } });
    runtime.onExit = () => {
      closeFeed(); status = 'Daemon stopped'; updateTray();
      void recover('The Waystation daemon stopped. Restart it to reconnect your station.');
    };
    status = 'Connecting to your agents'; updateTray();
    mainWindow.webContents.send('desktop:status', 'Starting your local daemon and checking its connection.');
    const info = await runtime.start();
    stationOrigin = `http://127.0.0.1:${info.port}`;
    await mainWindow.loadURL(buildUiUrl({ ...info, dev: false }));
    status = 'Connected'; updateTray();
    connecting = false;
    attentionFeed(info);
  } finally { connecting = false; }
}

async function recover(message, replaceWindow = false) {
  if (finalQuit || quitPromise) return;
  showWindow();
  const result = await dialog.showMessageBox(mainWindow, { type: 'error', title: 'Waystation could not connect', message: redactToken(message), detail: app.isPackaged ? 'Your saved data is kept. Try again, or reinstall Waystation if this keeps happening.' : 'Your saved data is kept. Check the terminal output or docs/desktop.md for setup and recovery steps.', buttons: ['Try again', 'Quit Waystation'], defaultId: 0, cancelId: 1 });
  if (result.response === 0) {
    if (replaceWindow) {
      persistWindow();
      mainWindow.destroy();
      createWindow();
    }
    try { await connectStation(); }
    catch (error) { setImmediate(() => void recover(error.message)); }
  } else { void requestQuit(false); }
}

/** Stops the daemon this window started. Asks about forcing it only if it takes too long, and stops asking once it is gone. */
async function stopOwnedDaemon() {
  while (runtime?.owned) {
    try { await runtime.stop(); }
    catch (error) {
      if (!runtime.owned) return;
      const ended = new AbortController();
      runtime.child.once('exit', () => ended.abort());
      showWindow();
      askingToQuit = true;
      const decision = await dialog.showMessageBox(mainWindow, { type: 'warning', title: 'Waystation is shutting down', message: error.message, detail: 'Force quit ends the daemon and its child processes immediately. Normal approval cleanup may not finish.', buttons: ['Keep waiting', 'Force quit'], defaultId: 0, cancelId: 0, signal: ended.signal }).finally(() => { askingToQuit = false; });
      mainWindow.hide();
      if (decision.response !== 1) continue;
      try { runtime.forceStop(); }
      catch (failure) { console.error('Could not force the daemon to stop:', redactToken(failure.message)); }
      return;
    }
  }
}

/**
 * Ends the process as soon as Electron has finished quitting. Left alone it can stay in the background for many
 * seconds with no window. A waiting update is left alone: its installer starts from the same event.
 */
function endPromptlyAfterQuit() {
  if (updates?.state.phase === 'ready') return;
  app.once('quit', () => process.reallyExit(0));
}

async function finishQuit(confirm) {
  if (confirm && runtime?.owned && runtime.info) {
    let state;
    try { state = await requestDaemon(runtime.info, '/api/state', 3000); } catch { /* still shut down our process */ }
    const active = state?.agents.filter((agent) => (agent.tier === 'A' || agent.managed || agent.inTerminal) && agent.status !== 'stopped').length ?? 0;
    const held = state?.pending.length ?? 0;
    if (active || held) {
      // The question belongs to this window. Over a hidden one it has no taskbar button and is easy to lose.
      showWindow();
      askingToQuit = true;
      const decision = await dialog.showMessageBox(mainWindow, { type: 'question', title: 'Quit Waystation?', message: `Quit and stop ${active} managed agent${active === 1 ? '' : 's'}?`, detail: `Schedules stop until you reopen Waystation. ${held} held approval${held === 1 ? '' : 's'} will be released. Your external agent sessions stay in their terminals.`, buttons: ['Keep running', 'Quit Waystation'], defaultId: 0, cancelId: 0 }).finally(() => { askingToQuit = false; });
      if (decision.response !== 1) return;
    }
  }
  closeFeed();
  notice?.close();
  persistWindow();
  // Quit has been accepted: close the window now and let the daemon finish its cleanup in the background.
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.session.flushStorageData();
    mainWindow.hide();
  }
  await stopOwnedDaemon();
  finalQuit = true;
  tray?.destroy();
  // An adopted daemon needs no asynchronous stop. Finish the original
  // before-quit event before asking Electron to quit a second time.
  endPromptlyAfterQuit();
  setImmediate(() => app.quit());
}

function requestQuit(confirm = true) {
  // Choosing Quit again brings a covered question back to the front.
  if (askingToQuit) showWindow();
  if (!quitPromise) quitPromise = finishQuit(confirm).catch((error) => {
    console.error('Could not quit Waystation:', redactToken(error.message));
  }).finally(() => { quitPromise = undefined; });
  return quitPromise;
}

if (!app.requestSingleInstanceLock()) {
  finalQuit = true;
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.on('activate', () => showWindow());
  app.on('before-quit', (event) => { if (!finalQuit) { event.preventDefault(); void requestQuit(); } });
  app.on('window-all-closed', () => { if (!tray && !finalQuit) void requestQuit(); });
  process.on('message', (message) => { if (message?.type === 'waystation:quit') void requestQuit(false); });
  if (process.connected) process.on('disconnect', () => void requestQuit(false));
  process.on('SIGINT', () => void requestQuit(false));
  process.on('SIGTERM', () => void requestQuit(false));
  app.whenReady().then(async () => {
    try { registerNotificationShortcut({ app, shell, projectRoot }); }
    catch (error) { console.error('Windows notification registration failed:', redactToken(error.message)); }
    createWindow();
    tray = new Tray(stationIcon());
    tray.on('double-click', () => showWindow());
    updateTray();
    registerBridge();
    if (process.platform !== 'win32') throw new Error('Waystation currently supports Windows.');
    updates = attachDesktopUpdates({
      app, autoUpdater: electronUpdater.autoUpdater, Notification, dialog, icon: stationIcon, window: () => mainWindow,
      logFile: join(home, 'logs', 'desktop-updates.log'), onChange: () => updateTray(),
      quitForUpdate: () => requestQuit(true).then(() => finalQuit),
    });
    updates.start();
    updateTray();
    await connectStation();
  }).catch((error) => { console.error('Desktop startup failed:', redactToken(error.message)); void recover(error.message); });
}
