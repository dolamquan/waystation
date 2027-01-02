import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { loadConfig } from '../../daemon/foundry/config.ts';
import { addGitHubRepo, connectGitHub, gitHubState, startGitHubSetup, type Fetch } from '../../daemon/foundry/github.ts';
import { publishers } from '../../daemon/foundry/publisher.ts';
import { tempDir } from './helpers.ts';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const ALL = { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read', metadata: 'read' };
const home = (): string => {
  const path = tempDir();
  writeFileSync(join(path, 'config.yml'), '# mine\nrepos: []\n');
  return path;
};
const keyFile = (at: string): string => join(at, 'secrets', 'github-app.pem');

type Answer = { status?: number; body?: unknown };
/** Stands in for api.github.com. Paths without an answer are "not found". */
function gitHub(answers: Record<string, Answer | unknown[]> = {}, permissions: object = ALL) {
  const calls: string[] = [];
  const known: Record<string, unknown> = {
    'GET /app': { body: { id: 7, html_url: 'https://github.com/apps/foundry-x' } },
    'GET /app/installations': { body: [{ id: 9, suspended_at: null, permissions }, { id: 10, suspended_at: '2026-01-01', permissions: {} }] },
    'POST /app/installations/9/access_tokens': { status: 201, body: { token: 'ghs_x', expires_at: '2099-01-01T00:00:00Z', permissions, repository_selection: 'selected' } },
    'GET /installation/repositories': { body: { total_count: 3, repositories: [{ full_name: 'me/web', private: true, archived: false }, { full_name: 'me/api', private: false, archived: false }, { full_name: 'me/old', private: true, archived: true }] } },
    'GET /repos/me/web/installation': { body: { id: 9 } },
    'GET /repos/me/web': { body: { full_name: 'me/Web', default_branch: 'trunk' } },
    'GET /repos/me/web/git/ref/heads%2Ftrunk': { body: { ref: 'refs/heads/trunk' } },
    'GET /repos/me/web/git/ref/heads/trunk': { body: { ref: 'refs/heads/trunk' } },
    ...answers,
  };
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const call = `${init?.method ?? 'GET'} ${url.pathname}`;
    calls.push(call);
    const answer = known[call] as Answer | undefined;
    return new Response(JSON.stringify(answer ? answer.body ?? {} : { message: 'Not Found' }), { status: answer?.status ?? (answer ? 200 : 404), headers: { 'content-type': 'application/json' } });
  }) as Fetch;
  return { fetcher, calls };
}

function get(address: string, host?: string): Promise<{ status: number; body: string; headers: NodeJS.Dict<string | string[]> }> {
  return new Promise((resolve, reject) => {
    request(address, { headers: host ? { host } : {} }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; }).on('end', () => resolve({ status: response.statusCode!, body, headers: response.headers }));
    }).on('error', reject).end();
  });
}

const unescape = (text: string): string => text.replace(/&#(\d+);/g, (_all, code) => String.fromCharCode(Number(code)));
/** What the setup page would send to GitHub. */
async function readSetup(address: string) {
  const { status, body, headers } = await get(address);
  const manifest = JSON.parse(unescape(/name="manifest" value="([^"]*)"/.exec(body)![1]!));
  return { status, headers, manifest, state: /apps\/new\?state=([0-9a-f]+)"/.exec(body)![1]! };
}

describe('creating the GitHub App', () => {
  const made = { status: 201, body: { id: 42, pem, html_url: 'https://github.com/apps/foundry-x', client_secret: 'no', webhook_secret: null } };

  test('asks for only what is needed, saves the key, and sends the owner on to pick repos', async () => {
    const at = home();
    const { fetcher, calls } = gitHub({ 'POST /app-manifests/abc/conversions': made });
    const { manifest, state, headers } = await readSetup(await startGitHubSetup(at, fetcher));
    expect(manifest).toMatchObject({ public: false, default_permissions: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' }, default_events: [], hook_attributes: { active: false } });
    expect(headers['referrer-policy']).toBe('origin');
    expect(headers['content-security-policy']).toContain('form-action https://github.com;');
    const back = await get(`${manifest.redirect_url}?code=abc&state=${state}`);
    expect([back.status, back.headers.location]).toEqual([302, 'https://github.com/apps/foundry-x/installations/new']);
    expect(calls).toEqual(['POST /app-manifests/abc/conversions']);
    expect(loadConfig(at).github).toEqual({ appId: 42 });
    expect(readFileSync(join(at, 'config.yml'), 'utf8')).toContain('# mine');
    expect(readFileSync(keyFile(at), 'utf8')).toMatch(/^-----BEGIN PRIVATE\x20KEY-----/);
    expect(() => publishers(loadConfig(at))({ name: 'me/web', base: 'main', publish: 'github', merge: true, risky: [] })).not.toThrow();
    // It works once, and then the page is gone.
    await expect(get(manifest.redirect_url)).rejects.toThrow();
  });

  test('ignores a wrong state, another host name and unknown addresses', async () => {
    const at = home();
    const { fetcher, calls } = gitHub({ 'POST /app-manifests/abc/conversions': made });
    const address = await startGitHubSetup(at, fetcher);
    const { manifest, state } = await readSetup(address);
    expect((await get(`${manifest.redirect_url}?code=abc&state=wrong`)).status).toBe(400);
    expect((await get(`${manifest.redirect_url}?code=../../user&state=${state}`)).status).toBe(400);
    expect((await get(address, 'evil.example')).status).toBe(404);
    expect((await get(new URL('/', address).href)).status).toBe(404);
    // A path that is no address at all must not take Waystation down.
    const { hostname, port, host } = new URL(address);
    expect(await new Promise(resolve => { request({ hostname, port, path: '//', headers: { host } }, response => { response.resume(); resolve(response.statusCode); }).end(); })).toBe(404);
    expect([calls, existsSync(keyFile(at))]).toEqual([[], false]);
  });

  test('says so when GitHub refuses, and saves nothing', async () => {
    const at = home();
    const { manifest, state } = await readSetup(await startGitHubSetup(at, gitHub().fetcher));
    const back = await get(`${manifest.redirect_url}?code=abc&state=${state}`);
    expect([back.status, back.body]).toEqual([502, expect.stringContaining('GitHub answered with an error (404).')]);
    expect([existsSync(keyFile(at)), loadConfig(at).github]).toEqual([false, undefined]);
  });

  test('a new start closes the page from before', async () => {
    const at = home();
    const first = await startGitHubSetup(at, gitHub().fetcher);
    const second = await startGitHubSetup(at, gitHub().fetcher);
    await expect(get(first)).rejects.toThrow();
    expect((await get(second)).status).toBe(200);
  });
});

describe('an App that exists already', () => {
  test('is checked with GitHub before it is saved', async () => {
    const at = home();
    await expect(connectGitHub(at, { appId: 'x', key: pem }, gitHub().fetcher)).rejects.toThrow('The App ID is a number.');
    await expect(connectGitHub(at, { appId: '7', key: 'hello' }, gitHub().fetcher)).rejects.toThrow('not a private key');
    await expect(connectGitHub(at, { appId: '7', key: pem }, gitHub({ 'GET /app': { status: 401 } }).fetcher)).rejects.toThrow('does not accept this App ID and key');
    await expect(connectGitHub(at, { appId: '7', key: pem }, (async () => { throw new TypeError('fetch failed'); }) as Fetch)).rejects.toThrow('could not be reached');
    expect(existsSync(keyFile(at))).toBe(false);
    await connectGitHub(at, { appId: ' 7 ', key: `\n${pem}\n` }, gitHub().fetcher);
    expect(loadConfig(at).github).toEqual({ appId: 7 });
  });
});

describe('repos on GitHub', () => {
  const connected = async (): Promise<string> => { const at = home(); await connectGitHub(at, { appId: '7', key: pem }, gitHub().fetcher); return at; };

  test('lists what the App may use, and what it still lacks', async () => {
    expect(await gitHubState(home(), gitHub().fetcher)).toEqual({ connected: false, installUrl: null, repos: [], problem: null });
    const at = await connected();
    expect(await gitHubState(at, gitHub().fetcher)).toEqual({
      connected: true, installUrl: 'https://github.com/apps/foundry-x/installations/new', problem: null,
      repos: [{ name: 'me/api', private: false, added: false }, { name: 'me/web', private: true, added: false }],
    });
    expect((await gitHubState(at, gitHub({}, { contents: 'read', pull_requests: 'write', checks: 'write' }).fetcher)).problem).toContain('contents (write), statuses (read)');
    expect(await gitHubState(at, gitHub({ 'GET /app': { status: 401 } }).fetcher)).toMatchObject({ connected: true, repos: [], problem: expect.stringContaining('does not accept') });
  });

  test('adds one under the name and main branch GitHub gives', async () => {
    const at = await connected();
    expect(await addGitHubRepo(at, { name: 'me/web', check: 'npm test', setup: 'npm ci' }, gitHub().fetcher)).toBe('me/Web');
    expect(loadConfig(at).repos).toMatchObject([{ name: 'me/Web', base: 'trunk', publish: 'github', rules: { setup: 'npm ci', checks: [{ run: 'npm test' }] } }]);
    expect((await gitHubState(at, gitHub().fetcher)).repos).toContainEqual({ name: 'me/web', private: true, added: true });
    await expect(addGitHubRepo(at, { name: 'me/web', check: 'x' }, gitHub().fetcher)).rejects.toThrow('already here');
  });

  test('needs no command when the repo says how to check itself', async () => {
    const at = await connected();
    await expect(addGitHubRepo(at, { name: 'me/web' }, gitHub().fetcher)).rejects.toThrow('Give the command that checks the work');
    await addGitHubRepo(at, { name: 'me/web' }, gitHub({ 'GET /repos/me/web/contents/.foundry.yml': { body: {} } }).fetcher);
    expect(loadConfig(at).repos[0]!.rules).toBeUndefined();
  });

  test('refuses what it cannot work with', async () => {
    await expect(addGitHubRepo(home(), { name: 'me/web', check: 'x' }, gitHub().fetcher)).rejects.toThrow('Connect GitHub first.');
    const at = await connected();
    await expect(addGitHubRepo(at, { name: 'https://github.com/me/web', check: 'x' }, gitHub().fetcher)).rejects.toThrow('owner/name');
    await expect(addGitHubRepo(at, { name: 'me/secret', check: 'x' }, gitHub().fetcher)).rejects.toThrow('has no access to me/secret');
    const empty = { 'GET /repos/me/web/git/ref/heads/trunk': { status: 409 }, 'GET /repos/me/web/git/ref/heads%2Ftrunk': { status: 409 } };
    await expect(addGitHubRepo(at, { name: 'me/web', check: 'x' }, gitHub(empty).fetcher)).rejects.toThrow('has no commits yet');
    expect(loadConfig(at).repos).toEqual([]);
  });
});
