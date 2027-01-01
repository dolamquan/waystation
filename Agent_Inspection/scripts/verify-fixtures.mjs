import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Shared by the verify-*.mjs scripts.

/** The app's own stylesheet imports, in order, so component fixtures always look like the real app. */
export const APP_STYLES = readFileSync(resolve(import.meta.dirname, '../web/src/main.tsx'), 'utf8')
  .split('\n').filter(line => /^import '\.\/[\w-]+\.css';/.test(line)).map(line => line.trim().replace("'./", "'./src/")).join('\n');

/** Answers what the app shell always asks for. Call after the page's catch-all API route: Playwright tries the newest route first. */
export async function mockAppShell(page, folders = []) {
  const day = new Date().toISOString().slice(0, 10);
  const answer = (path, json) => page.route(`**${path}`, route => route.request().method() === 'GET' ? route.fulfill({ json }) : route.fallback());
  await answer('/api/project-folders', { folders });
  await answer('/api/factory', { items: [], sources: [] });
  await answer('/api/review/inbox', { items: [] });
  await answer('/api/spend-cap', { config: { projects: {}, constrainRunning: false }, status: { day, totalUsd: 0, scopes: [] } });
  await answer('/api/providers/claude/models', { models: [] });
}

/** Answers what the console board asks for: no consoles, saved consoles or canvas tiles. */
export async function mockEmptyBoard(page) {
  await page.route('**/api/consoles', route => route.fulfill({ json: { consoles: [], agents: [] } }));
  await page.route('**/api/consoles/saved', route => route.fulfill({ json: { saved: [] } }));
  await page.route('**/api/canvas/tiles', route => route.fulfill({ json: { tiles: [] } }));
  await page.route('**/api/canvas/import', route => route.fulfill({ json: { tiles: [], rejected: [] } }));
}

/** Goes to a page by its label: from the sidebar, or from the "More" menu on a phone-sized window. */
export async function openView(page, label) {
  const sidebar = page.locator('.sidebar-nav button').filter({ hasText: label });
  if (await sidebar.isVisible()) return sidebar.click();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: /More$/ }).click();
  await page.getByRole('dialog', { name: 'All destinations' }).getByRole('button').filter({ hasText: label }).first().click();
}
