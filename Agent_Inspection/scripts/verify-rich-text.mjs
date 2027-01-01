import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';

/* Formatting on the canvas, in a real browser with a stubbed daemon: nothing here touches running agents. */
const base = process.env.CANVAS_VERIFY_URL ?? 'http://127.0.0.1:5186';
mkdirSync('.impeccable/review', { recursive: true });
const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
const errors = [];
try {
  page.setDefaultTimeout(10_000);

  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) errors.push(message.text()); });
  await page.routeWebSocket('**/ws', ws => ws.send(JSON.stringify({ type: 'snapshot', agents: [], pending: [], teams: [], hooks: { installed: true } })));
  let withTile = false;
  const tile = { id: 'tile-1', kind: 'note', project: 'all', content: '# Tile\nplain' };
  await page.route('**/api/**', route => {
    const request = route.request();
    if (request.method() === 'POST' && request.url().endsWith('/tiles/tile-1')) { Object.assign(tile, { content: request.postDataJSON().content }); return route.fulfill({ json: { ok: true, tile } }); }
    return route.fulfill({ json: { ok: true, items: [], folders: [], tiles: withTile ? [tile] : [], consoles: [], saved: [], providers: [], sessions: [], prerequisites: [], events: [], messages: [], channels: [], updates: [], notifications: [], unread: 0 } });
  });
  await page.addInitScript(() => {
    localStorage.setItem('waystation-mode', 'consoles');
    localStorage.setItem('waystation-console-layout', 'canvas');
    if (localStorage.getItem('waystation-planning-v1:all')) return;
    const node = (id, kind, x, y, text, width = 380, height = 330) => ({ id, kind, x, y, width, height, text, color: 'sand' });
    localStorage.setItem('waystation-planning-v1:all', JSON.stringify({ version: 1, title: 'Formatting', nodes: [
      node('plain', 'note', 120, 160, 'Old note\n· kept\n| a | b |'), node('empty', 'note', 540, 160, ''), node('text', 'text', 960, 160, 'Canvas text', 300, 120), node('shape', 'shape', 960, 340, 'Shape', 300, 150)] }));
  });
  await page.goto(`${base}/#token=0123456789abcdef0123456789abcdef&autostart=1`);
  await page.getByRole('toolbar', { name: 'Whiteboard tools' }).waitFor();
  await page.locator('.standby').waitFor({ state: 'detached' });
  const saved = id => page.evaluate(async key => { await new Promise(done => setTimeout(done, 400)); return JSON.parse(localStorage.getItem('waystation-planning-v1:all')).nodes.find(node => node.id === key).text; }, id);
  const notes = page.getByRole('textbox', { name: 'Note text', exact: true });
  const bar = page.getByRole('toolbar', { name: 'Text formatting' });
  const press = name => bar.getByRole('button', { name, exact: true }).click();

  // Opening an old plain note changes nothing.
  await notes.first().click(); await bar.waitFor(); await page.keyboard.press('Escape'); await bar.waitFor({ state: 'detached' });
  assert.equal(await saved('plain'), 'Old note\n· kept\n| a | b |');

  // Styles from the toolbar and the keyboard.
  await notes.nth(1).click(); await bar.waitFor();
  await bar.getByRole('combobox', { name: 'Text style' }).selectOption('1');
  await page.keyboard.type('Plan'); await page.keyboard.press('Enter');
  await press('Bold'); await page.keyboard.type('bold'); await press('Bold'); await page.keyboard.type(' ');
  await page.keyboard.press('Control+i'); await page.keyboard.type('italic'); await page.keyboard.press('Control+i'); await page.keyboard.type(' ');
  await page.keyboard.press('Control+u'); await page.keyboard.type('under'); await page.keyboard.press('Control+u');
  await page.keyboard.press('Enter'); await page.keyboard.press('Tab'); await page.keyboard.type('indented'); await page.keyboard.press('Enter');
  await press('Decrease indent'); await press('Bulleted list'); await page.keyboard.type('one'); await page.keyboard.press('Enter');
  await page.keyboard.press('Tab'); await page.keyboard.type('nested'); await page.keyboard.press('Enter'); await page.keyboard.press('Shift+Tab'); await page.keyboard.type('two');
  assert.equal(await saved('empty'), '# Plan\n\n**bold** *italic* <u>under</u>\n\tindented\n\n- one\n  - nested\n- two');
  await page.screenshot({ path: '.impeccable/review/rich-text-editing.png' });

  // Editor keys stay in the text: no canvas shortcut fires, and Ctrl+Z undoes typing.
  const zoomed = () => page.locator('.planning-note').first().evaluate(element => element.style.transform);
  const zoomBefore = await zoomed();
  await page.keyboard.type(' +-0 v n'); await page.keyboard.press('Control+a'); await page.keyboard.press('ArrowRight');
  assert.equal(await zoomed(), zoomBefore); assert.equal(await page.locator('.planning-node').count(), 4);
  await page.keyboard.press('Escape'); await bar.waitFor({ state: 'detached' });
  assert.match(await saved('empty'), /two \+-0 v n$/);

  // Reading shows the same formatting; reload keeps it.
  await page.reload(); await page.getByRole('button', { name: 'Enter Waystation', exact: true }).click().catch(() => undefined);
  const second = page.locator('.planning-note').nth(1);
  await second.waitFor(); await page.locator('.standby').waitFor({ state: 'detached' });
  assert.equal(await second.getByRole('heading', { name: 'Plan', level: 1 }).count(), 1);
  assert.equal(await second.locator('strong').innerText(), 'bold'); assert.equal(await second.locator('ul ul li').innerText(), 'nested');
  assert.equal(await second.locator('p[data-indent="1"]').innerText(), 'indented');

  // Whole-selection formatting, links and checklists on text and shapes.
  await page.getByRole('textbox', { name: 'Canvas text', exact: true }).click(); await page.keyboard.press('Control+a'); await press('Bold'); await press('Strikethrough');
  assert.equal(await saved('text'), '**~~Canvas text~~**');
  await press('Clear formatting'); assert.equal(await saved('text'), 'Canvas text');
  await page.keyboard.press('Control+a'); await press('Link'); await bar.getByRole('textbox', { name: 'Link address' }).fill('javascript:alert(1)'); await bar.getByRole('button', { name: 'Apply' }).click();
  await bar.getByRole('alert').waitFor(); await bar.getByRole('textbox', { name: 'Link address' }).fill('example.com/a'); await bar.getByRole('button', { name: 'Apply' }).click();
  assert.equal(await saved('text'), '[Canvas text](https://example.com/a)');
  await page.getByRole('textbox', { name: 'Shape text', exact: true }).click(); await press('Checklist');
  assert.equal(await saved('shape'), '- [ ] Shape');
  await page.locator('.planning-shape input[type="checkbox"]').click(); assert.equal(await saved('shape'), '- [x] Shape');

  // The board's own undo still works, and moving a note by its handle still moves it.
  await page.getByRole('button', { name: 'Undo canvas change' }).click(); assert.equal(await saved('shape'), '- [ ] Shape');
  const handle = await page.locator('.planning-note .planning-node-handle').first().boundingBox();
  await page.mouse.move(handle.x + 20, handle.y + 10); await page.mouse.down(); await page.mouse.move(handle.x + 60, handle.y + 40, { steps: 4 }); await page.mouse.up();
  assert.ok((await page.locator('.planning-note .planning-node-handle').first().boundingBox()).x > handle.x + 30);

  await page.getByRole('button', { name: 'Share board', exact: true }).click();
  const [image] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export as an image', exact: true }).click()]);
  await image.saveAs('.impeccable/review/rich-text-export.png');
  await page.getByRole('button', { name: 'Share board', exact: true }).click();
  // The keyboard reaches the bar and comes back; the object's own handle does not end editing.
  await notes.first().click(); await page.keyboard.press('Alt+F10');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Text style');
  await page.keyboard.press('Escape'); await page.keyboard.type('Z');
  assert.match(await saved('plain'), /Z/);
  await page.locator('.planning-note .planning-node-handle').first().click(); assert.ok(await bar.isVisible());

  // Bold on a nearly full object is refused, so the board can always be opened again.
  await page.getByRole('textbox', { name: 'Canvas text', exact: true }).click(); await page.keyboard.press('Control+a');
  await press('Clear formatting'); await page.keyboard.press('Control+a'); await page.keyboard.insertText('x'.repeat(11_998)); assert.equal((await saved('text')).length, 11_998);
  await page.keyboard.press('Control+a'); await press('Bold'); assert.equal((await saved('text')).length, 11_998);
  await page.keyboard.insertText('short'); assert.equal(await saved('text'), 'short');
  // Board undo reaches the open editor.
  await page.keyboard.press('Escape'); await page.getByRole('button', { name: 'Undo canvas change' }).click();
  assert.notEqual(await saved('text'), 'short');

  // Note tiles share the editor and save on request.
  withTile = true; await page.reload(); await page.getByRole('button', { name: 'Enter Waystation', exact: true }).click().catch(() => undefined);
  const noteTile = page.getByRole('region', { name: 'Canvas note' });
  await noteTile.waitFor(); await page.locator('.standby').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Fit entire canvas', exact: true }).click();
  await noteTile.getByRole('button', { name: 'Edit note' }).click(); await page.keyboard.press('Control+a'); await page.keyboard.press('Control+b');
  await page.screenshot({ path: '.impeccable/review/rich-text-tile.png' });
  await page.keyboard.press('Escape'); await page.keyboard.press('Enter');
  await noteTile.getByRole('button', { name: 'Edit note' }).waitFor();
  assert.equal(tile.content, '# **Tile**\n\n**plain**');
  await page.setViewportSize({ width: 390, height: 844 }); await page.getByRole('button', { name: 'Fit entire canvas', exact: true }).click();
  await notes.first().click(); await bar.waitFor(); await page.screenshot({ path: '.impeccable/review/rich-text-mobile.png' });
  const box = await bar.boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= 390, 'toolbar fits a phone');
  assert.deepEqual(errors, []);
  console.log('Rich text verified.');
} catch (error) { console.error('Page errors:', errors); await page.screenshot({ path: '.impeccable/review/rich-text-failure.png' }); throw error; } finally { await browser.close(); }
