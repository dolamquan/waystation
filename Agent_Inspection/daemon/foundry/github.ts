import { createPrivateKey, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { App, Octokit } from 'octokit';
import { z } from 'zod';
import { loadConfig, secretsDir } from './config.ts';
import { ControlError } from './control.ts';
import { editConfig, saveRepo } from './repos.ts';

/** Connects Foundry to GitHub: creates its own GitHub App with one click, and adds repos that App was given. */

const SETUP_LIFE_MS = 30 * 60_000;
const PAGE = 100;
const MAX_PAGES = 10;
const PERMISSIONS = { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' } as const;
const keyPath = (home: string): string => join(secretsDir(home), 'github-app.pem');

/** Replaced in tests. */
export type Fetch = typeof fetch;
interface Credentials { readonly appId: number; readonly privateKey: string }

export interface GitHubRepo { readonly name: string; readonly private: boolean; readonly added: boolean }
export interface GitHubState {
  readonly connected: boolean;
  /** Where to choose which repos the App may use. */
  readonly installUrl: string | null;
  readonly repos: readonly GitHubRepo[];
  readonly problem: string | null;
}

const statusOf = (error: unknown): number | undefined => (error as { status?: number }).status;

/** One plain sentence for the owner. GitHub's own words could be anything. */
function explain(error: unknown): ControlError {
  if (error instanceof ControlError) return error;
  const status = statusOf(error);
  if (status === 401) return new ControlError('GitHub does not accept this App ID and key together. Check both, or create the App again.');
  if (status === 403 || status === 429) return new ControlError('GitHub refused this for now. Try again in a few minutes.');
  return new ControlError(status && status < 500 ? `GitHub answered with an error (${status}).` : 'GitHub could not be reached. Check the internet connection and try again.');
}

function credentials(home: string): Credentials | null {
  const appId = loadConfig(home).github?.appId;
  if (!appId) return null;
  try {
    return { appId, privateKey: readFileSync(keyPath(home), 'utf8') };
  } catch {
    return null;
  }
}

async function appFor({ appId, privateKey }: Credentials, fetcher: Fetch): Promise<App> {
  const octokit = await import('octokit');
  return new octokit.App({ appId, privateKey, Octokit: octokit.Octokit.defaults({ request: { fetch: fetcher }, retry: { enabled: false }, throttle: { enabled: false } }) });
}

/** The same key in the one format every library reads. Undefined if it is not a key. */
function readableKey(pem: string): string | undefined {
  try {
    return createPrivateKey(pem.trim()).export({ type: 'pkcs8', format: 'pem' }).toString();
  } catch {
    return undefined;
  }
}

function saveApp(home: string, { appId, privateKey }: Credentials): void {
  mkdirSync(secretsDir(home), { recursive: true, mode: 0o700 });
  const draft = `${keyPath(home)}.${process.pid}.tmp`;
  writeFileSync(draft, privateKey, { mode: 0o600 });
  renameSync(draft, keyPath(home));
  // Last, because a running Foundry looks at the key again when this file changes.
  editConfig(home, document => { document.setIn(['github', 'appId'], appId); });
}

// Creating the App

const convertedSchema = z.object({ id: z.number().int().positive(), pem: z.string(), html_url: z.string().regex(/^https:\/\/github\.com\/[\w./-]+$/) });

async function exchange(code: string, fetcher: Fetch): Promise<{ app: Credentials; page: string }> {
  const response = await fetcher(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, { method: 'POST', headers: { accept: 'application/vnd.github+json', 'user-agent': 'foundry' } });
  if (!response.ok) throw Object.assign(new Error('refused'), { status: response.status });
  const made = convertedSchema.parse(await response.json());
  const privateKey = readableKey(made.pem);
  if (!privateKey) throw new ControlError('GitHub did not send a usable key. Create the App again.');
  return { app: { appId: made.id, privateKey }, page: made.html_url };
}

export const manifest = (origin: string, done: string): object => ({
  // Names are shared by all of GitHub, so it gets a random end.
  name: `Foundry ${randomBytes(3).toString('hex')}`, url: 'https://github.com', redirect_url: `${origin}${done}`, public: false,
  hook_attributes: { url: 'https://example.com', active: false }, default_permissions: PERMISSIONS, default_events: [],
});

const escape = (text: string): string => text.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);

function page(response: ServerResponse, status: number, body: string, nonce = ''): void {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
    // Keeps the secret address of this page from GitHub's logs.
    'referrer-policy': 'origin',
    'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action https://github.com; frame-ancestors 'none'; base-uri 'none'${nonce && `; script-src 'nonce-${nonce}'`}`,
  });
  response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Foundry and GitHub</title><body style="font:16px/1.6 system-ui;max-width:34rem;margin:15vh auto;padding:0 16px">${body}</body></html>`);
}

let open: Server | undefined;
function closeSetup(): void {
  open?.close();
  open?.closeAllConnections();
  open = undefined;
}

/**
 * Opens a small page on this machine that hands GitHub the App's settings and receives its key. Separate from Waystation's own
 * server, because GitHub's redirect cannot carry its access token. The address is secret, works once, and closes by itself.
 */
export async function startGitHubSetup(home: string, fetcher: Fetch = fetch): Promise<string> {
  loadConfig(home);
  closeSetup();
  const start = `/${randomBytes(24).toString('hex')}`;
  const done = `/${randomBytes(24).toString('hex')}`;
  const state = randomBytes(24).toString('hex');
  let origin = '';
  let used = false;
  const receive = async (query: URLSearchParams, response: ServerResponse): Promise<void> => {
    const code = query.get('code') ?? '';
    if (used || query.get('state') !== state || !/^[\w-]{1,200}$/.test(code)) return page(response, 400, '<p>This link does not work. Go back to Waystation and start again.</p>');
    used = true;
    try {
      const { app, page: address } = await exchange(code, fetcher);
      saveApp(home, app);
      response.writeHead(302, { location: `${address}/installations/new`, 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' });
      response.end();
    } catch (error) {
      page(response, 502, `<p>${escape(explain(error).message)}</p><p>Go back to Waystation and start again.</p>`);
    } finally {
      response.once('finish', () => { if (open === server) closeSetup(); });
    }
  };
  const server = createServer((request, response) => {
    const url = URL.parse(request.url ?? '/', origin);
    // Another name for this machine would mean some website is trying to get in.
    if (!url || request.headers.host !== new URL(origin).host || request.method !== 'GET') return page(response, 404, '');
    if (url.pathname === done) return void receive(url.searchParams, response);
    if (url.pathname !== start) return page(response, 404, '');
    const nonce = randomBytes(16).toString('base64');
    page(response, 200, `<form method="post" action="https://github.com/settings/apps/new?state=${state}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest(origin, done)))}"><p>Taking you to GitHub…</p><button style="font:inherit;padding:8px 14px">Continue to GitHub</button></form><script nonce="${nonce}">document.forms[0].submit()</script>`, nonce);
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject).listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  open = server;
  server.unref();
  setTimeout(() => { if (open === server) closeSetup(); }, SETUP_LIFE_MS).unref();
  return origin + start;
}

const appSchema = z.strictObject({
  appId: z.coerce.number('The App ID is a number.').int('The App ID is a number.').positive('The App ID is a number.'),
  key: z.string().trim().min(1, 'Paste the private key.').max(20_000),
});

/** For an App that exists already, such as the one made on another machine. */
export async function connectGitHub(home: string, raw: unknown, fetcher: Fetch = fetch): Promise<void> {
  const parsed = appSchema.safeParse(raw);
  if (!parsed.success) throw new ControlError(parsed.error.issues[0]?.message ?? 'Give the App ID and its key.');
  const privateKey = readableKey(parsed.data.key);
  if (!privateKey) throw new ControlError('That is not a private key. Paste the whole .pem file, including its first and last line.');
  const app = { appId: parsed.data.appId, privateKey };
  try {
    await (await appFor(app, fetcher)).octokit.request('GET /app');
  } catch (error) {
    throw explain(error);
  }
  saveApp(home, app);
}

// Repos

/** What the App lacks, in GitHub's own names for it. */
function missing(granted: Readonly<Record<string, string | undefined>>): string[] {
  return Object.entries(PERMISSIONS).filter(([name, needed]) => granted[name] !== 'write' && granted[name] !== needed).map(([name, needed]) => `${name.replace('_', ' ')} (${needed})`);
}

async function reposOf(client: Octokit): Promise<{ readonly full_name: string; readonly private: boolean; readonly archived: boolean }[]> {
  const found = [];
  for (let number = 1; number <= MAX_PAGES; number += 1) {
    const { data } = await client.request('GET /installation/repositories', { per_page: PAGE, page: number });
    found.push(...data.repositories);
    if (data.repositories.length < PAGE) break;
  }
  return found;
}

export async function gitHubState(home: string, fetcher: Fetch = fetch): Promise<GitHubState> {
  const saved = credentials(home);
  if (!saved) return { connected: false, installUrl: null, repos: [], problem: null };
  const added = new Set(loadConfig(home).repos.filter(repo => repo.publish === 'github').map(repo => repo.name.toLowerCase()));
  try {
    const app = await appFor(saved, fetcher);
    const [{ data: about }, { data: installations }] = await Promise.all([app.octokit.request('GET /app'), app.octokit.request('GET /app/installations', { per_page: PAGE })]);
    const usable = installations.filter(entry => !entry.suspended_at);
    const lists = await Promise.all(usable.map(async entry => reposOf(await app.getInstallationOctokit(entry.id))));
    const lacking = [...new Set(usable.flatMap(entry => missing(entry.permissions as Record<string, string | undefined>)))];
    return {
      connected: true, installUrl: about?.html_url ? `${about.html_url}/installations/new` : null,
      repos: lists.flat().filter(repo => !repo.archived).map(repo => ({ name: repo.full_name, private: repo.private, added: added.has(repo.full_name.toLowerCase()) })).sort((a, b) => a.name.localeCompare(b.name)),
      problem: lacking.length ? `The GitHub App still needs: ${lacking.join(', ')}. Change that in its settings on GitHub, then accept the change where it is installed.` : null,
    };
  } catch (error) {
    return { connected: true, installUrl: null, repos: [], problem: explain(error).message };
  }
}

const repoSchema = z.strictObject({
  name: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Give the repo as owner/name.'),
  setup: z.string().trim().max(2_000).default(''),
  check: z.string().trim().max(2_000).default(''),
});
export type NewGitHubRepo = z.input<typeof repoSchema>;

/** Undefined when GitHub says it is not there. An empty repo answers 409. */
async function ifThere<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if (statusOf(error) === 404 || statusOf(error) === 409) return undefined;
    throw error;
  }
}

export async function addGitHubRepo(home: string, raw: unknown, fetcher: Fetch = fetch): Promise<string> {
  const parsed = repoSchema.safeParse(raw);
  if (!parsed.success) throw new ControlError(parsed.error.issues[0]?.message ?? 'Give the repo as owner/name.');
  const { setup, check } = parsed.data;
  const [owner = '', repo = ''] = parsed.data.name.split('/');
  const saved = credentials(home);
  if (!saved) throw new ControlError('Connect GitHub first.');
  let found: { name: string; base: string };
  try {
    const app = await appFor(saved, fetcher);
    const installation = await ifThere(app.octokit.request('GET /repos/{owner}/{repo}/installation', { owner, repo }));
    if (!installation) throw new ControlError(`The GitHub App has no access to ${owner}/${repo}. Choose "Pick repos on GitHub" and add it there.`);
    const client = await app.getInstallationOctokit(installation.data.id);
    const { data } = await client.request('GET /repos/{owner}/{repo}', { owner, repo });
    found = { name: data.full_name, base: data.default_branch };
    if (!await ifThere(client.request('GET /repos/{owner}/{repo}/git/ref/{ref}', { owner, repo, ref: `heads/${found.base}` }))) throw new ControlError(`${found.name} has no commits yet. Push something to ${found.base} first.`);
    if (!check && !await ifThere(client.request('GET /repos/{owner}/{repo}/contents/{path}', { owner, repo, path: '.foundry.yml', ref: found.base }))) {
      throw new ControlError('Give the command that checks the work, such as "npm test".');
    }
  } catch (error) {
    throw explain(error);
  }
  if (loadConfig(home).repos.some(entry => entry.name.toLowerCase() === found.name.toLowerCase())) throw new ControlError(`${found.name} is already here.`);
  saveRepo(home, { ...found, publish: 'github' }, { setup, check });
  return found.name;
}
