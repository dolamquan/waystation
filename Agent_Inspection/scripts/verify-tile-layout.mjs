/**
 * Tiles view with many sessions, and creating a tile without leaving Tiles or Focus. The API is a fixture, so no agent
 * starts. Run `npm run build` and `npx vite preview --port 5186` first, or set TILE_VERIFY_URL.
 */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';

const base = process.env.TILE_VERIFY_URL ?? 'http://127.0.0.1:5186';
const root = 'C:/Work/Waystation';
const VIEWPORT = { width: 1206, height: 715 };
const MIN_TILE_HEIGHT = 270;
const FIRST_LOAD_MS = 20_000;
const CLOSE_WAIT_MS = 2000;
const SHOTS = process.env.TILE_VERIFY_SHOTS ?? '.impeccable/review';
const consoles = [];
const canvasTiles = [];
const GROUPS_KEY = 'waystation-canvas-groups';
const consoleId = (number) => `aaaaaaaa-bbbb-4ccc-8ddd-${String(number).padStart(12, '0')}`;
let made = 0;
const errors = [];
const addConsole = (body) => {
  made += 1;
  const added = { ...body, id: consoleId(made), name: body.name ?? `Claude Code ${consoles.length + 1}`,
    state: 'running', createdAt: Date.now() + consoles.length, lastOutputAt: Date.now(), attention: 'ready' };
  consoles.push(added);
  return added;
};
for (let index = 0; index < 3; index += 1) addConsole({ kind: 'claude', cwd: root });

mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
try {
  const page = await browser.newPage({ viewport: VIEWPORT, reducedMotion: 'reduce' });
  page.setDefaultTimeout(6_000);
  page.on('pageerror', (error) => errors.push(error.stack ?? error.message));
  await page.routeWebSocket('**/ws', (socket) => socket.send(JSON.stringify({ type: 'snapshot', agents: [], pending: [], teams: [], hooks: { installed: true } })));
  await page.routeWebSocket('**/pty/**', (socket) => socket.send(JSON.stringify({ type: 'replay', data: 'Terminal fixture\r\n' })));
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const reply = (json) => route.fulfill({ status: 200, json });
    if (pathname === '/api/consoles') return reply(request.method() === 'POST' ? { ok: true, console: addConsole(request.postDataJSON()) } : { consoles });
    if (pathname === '/api/canvas/tiles') {
      if (request.method() === 'POST') canvasTiles.push(request.postDataJSON());
      return reply({ ok: true, tiles: canvasTiles });
    }
    if (pathname.startsWith('/api/sketch/')) return reply({ ok: true, revision: 0, doc: { version: 1, title: 'Untitled canvas', nodes: [] } });
    return reply({ ok: true, items: [], projects: [], folders: [{ id: 'fixture', name: 'Waystation', path: root, openedAt: 1, createdAt: 1 }], consoles: [], saved: [], providers: [], sessions: [], prerequisites: [], events: [], messages: [], channels: [], updates: [], notifications: [], unread: 0 });
  });
  await page.addInitScript(({ cwd, groupsKey, members }) => {
    // A team launched outside the canvas, one of whose consoles has ended since.
    localStorage.setItem(groupsKey, JSON.stringify([{ id: 'team', name: 'Team', members, arranged: false }]));
    localStorage.setItem('waystation-mode', 'consoles');
    localStorage.setItem('waystation-console-layout', 'tiles');
    localStorage.setItem('waystation-console-cwd', cwd);
  }, { cwd: root, groupsKey: GROUPS_KEY, members: [1, 2, 99].map((number) => `console:${consoleId(number)}`) });
  await page.goto(`${base}/#token=0123456789abcdef0123456789abcdef&autostart=1`);

  const layoutButton = (name) => page.locator('.console-layout').first().getByRole('button', { name, exact: true });
  const pressed = async (name) => assert.equal(await layoutButton(name).getAttribute('aria-pressed'), 'true', `${name} stays selected`);
  const tileCount = (count) => page.waitForFunction((wanted) => document.querySelectorAll('.console-tile').length === wanted, count);
  const boxes = () => page.locator('.console-tile').evaluateAll((tiles) => tiles.map((tile) => { const { width, height, top, bottom } = tile.getBoundingClientRect(); return { width, height, top, bottom }; }));
  const newTile = async (name) => {
    await page.getByRole('button', { name: 'New tile', exact: true }).first().click();
    const dialog = page.getByRole('dialog', { name: 'New tile' });
    await dialog.waitFor();
    await dialog.getByLabel(/^Name/).fill(name);
    await dialog.getByRole('button', { name: 'Open Claude Code', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
  };

  await page.getByRole('button', { name: 'Full screen', exact: true }).click({ timeout: FIRST_LOAD_MS });
  // All projects: two rows per screen, and a new session opens a collapsed folder.
  await tileCount(3);
  await page.waitForFunction((key) => JSON.parse(localStorage.getItem(key))[0].members.length === 2, GROUPS_KEY); // the ended member left its team
  await page.locator('.folder-head').click();
  await newTile('Into collapsed');
  await page.locator('.console-tile', { hasText: 'Into collapsed' }).waitFor();
  const board = await page.locator('.console-sections').boundingBox();
  const grouped = await boxes();
  assert.ok(grouped[3].top > grouped[0].top, 'the fourth tile starts a second row');
  assert.ok(grouped[3].bottom - grouped[0].top <= board.height + 1, 'All projects shows two rows at once');
  consoles.pop();
  await tileCount(3);
  await page.locator('.project-tab', { hasText: 'Waystation' }).click();
  await tileCount(3);
  const three = await boxes();
  assert.ok(three.every((box) => box.top === three[0].top), 'three tiles sit side by side');
  await page.screenshot({ path: `${SHOTS}/tiles-3.png` });

  await newTile('Made in Tiles');
  await tileCount(4);
  await pressed('Tiles');
  const four = await boxes();
  assert.ok(four[3].width > four[0].width * 2.8, 'a single leftover tile fills its row');

  for (let index = consoles.length; index < 14; index += 1) addConsole({ kind: 'claude', cwd: root });
  await tileCount(14);
  const many = await boxes();
  assert.ok(many.every((box) => box.height >= MIN_TILE_HEIGHT), `tiles keep a readable height with 14 sessions: ${Math.min(...many.map((box) => box.height))}`);
  assert.ok(many.every((box) => box.width > VIEWPORT.width * 0.31), 'never more than three tiles across');
  assert.equal(many.filter((box) => box.top === many[0].top).length, 3, 'three tiles across');
  assert.ok(many[13].width > many[0].width * 1.4 && many[12].top === many[13].top, 'two leftover tiles share the last row');
  await page.screenshot({ path: `${SHOTS}/tiles-14.png` });
  await page.setViewportSize({ width: 1000, height: VIEWPORT.height });
  const narrow = await boxes();
  assert.equal(narrow.filter((box) => box.top === narrow[0].top).length, 2, 'two across on a narrow window');
  await page.setViewportSize(VIEWPORT);

  await newTile('Fifteenth');
  await tileCount(15);
  await pressed('Tiles');
  const last = page.locator('.console-tile', { hasText: 'Fifteenth' });
  await page.waitForFunction(() => {
    const tile = [...document.querySelectorAll('.console-tile')].find((entry) => entry.textContent.includes('Fifteenth'));
    const box = tile?.getBoundingClientRect();
    return box && box.top >= 0 && box.bottom <= innerHeight + 1;
  });
  assert.ok(await last.isVisible());

  await layoutButton('Focus').click();
  await newTile('Made in Focus');
  await pressed('Focus');
  await page.locator('.console-tile', { hasText: 'Made in Focus' }).waitFor();
  await tileCount(1);

  await layoutButton('Tiles').click();
  await page.getByRole('button', { name: 'New tile', exact: true }).first().click();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.modal-backdrop')).opacity === '1');
  await page.screenshot({ path: `${SHOTS}/tiles-new-dialog.png` });
  await page.getByRole('button', { name: 'Open the canvas' }).click();
  await pressed('Canvas');
  await page.getByRole('radio', { name: /^Browser/ }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Tile layout verified.');
} catch (error) {
  await browser.contexts()[0]?.pages()[0]?.screenshot({ path: `${SHOTS}/tiles-failure.png` });
  if (errors.length) console.error('Page errors:', errors);
  console.error(error);
  process.exitCode = 1;
} finally {
  // A graceful close can hang for most of a minute on Windows; Playwright ends its browser when this process exits.
  await Promise.race([browser.close(), new Promise((done) => setTimeout(done, CLOSE_WAIT_MS))]);
}
process.exit();
