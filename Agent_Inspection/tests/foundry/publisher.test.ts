import type { App } from 'octokit';
import { describe, expect, test } from 'vitest';
import { ConfigError, type RepoConfig } from '../../daemon/foundry/config.ts';
import { newTicket, type Ticket } from '../../daemon/foundry/pipeline.ts';
import { BranchPublisher, GitHubPublisher, publishers, pullRequestBody, ciState } from '../../daemon/foundry/publisher.ts';
import { testConfig } from './helpers.ts';

const repo: RepoConfig = { name: 'me/pilot', base: 'main', publish: 'github', merge: true, risky: [] };
const ticket: Ticket = {
  ...newTicket({ repo: 'me/pilot', title: 'Greet', body: 'Say hi', acceptance: ['prints hi'] }, 1), id: 4, candidate: 'abc', summary: 'Added hi',
  decisions: [{ question: 'Tone?', answer: 'Friendly' }],
};

function fakeApp(open: { html_url: string }[]): { app: App; calls: [string, unknown][] } {
  const calls: [string, unknown][] = [];
  const pulls = {
    list: async (args: unknown) => { calls.push(['list', args]); return { data: open }; },
    create: async (args: unknown) => { calls.push(['create', args]); return { data: { html_url: 'https://pr/new' } }; },
  };
  const request = async (route: string, args: unknown): Promise<{ data: object }> => { calls.push([route, args]); return { data: { id: 9, token: 'tok' } }; };
  return { app: { octokit: { request }, getInstallationOctokit: async () => ({ rest: { pulls } }) } as unknown as App, calls };
}

describe('GitHub', () => {
  test('opens a pull request that explains the work', async () => {
    const { app, calls } = fakeApp([]);
    expect(await new GitHubPublisher(async () => app).announce(repo, ticket, 'foundry/ticket-4')).toBe('https://pr/new');
    expect(calls.at(-1)).toEqual(['create', expect.objectContaining({ owner: 'me', repo: 'pilot', head: 'foundry/ticket-4', base: 'main', title: 'Greet' })]);
    for (const part of ['Say hi', 'prints hi', 'Added hi', 'Friendly', 'abc']) expect(pullRequestBody(ticket)).toContain(part);
  });

  test('reuses the open pull request', async () => {
    const { app, calls } = fakeApp([{ html_url: 'https://pr/1' }]);
    expect(await new GitHubPublisher(async () => app).announce(repo, ticket, 'foundry/ticket-4')).toBe('https://pr/1');
    expect(calls.map(([name]) => name)).not.toContain('create');
  });

  test('work that builds on another ticket still targets main, and says what to merge first', async () => {
    const { app, calls } = fakeApp([]);
    const stacked = { ...ticket, parent: 1, after: 3, body: 'Fixes #12 @someone' };
    await new GitHubPublisher(async () => app).announce(repo, stacked, 'foundry/ticket-4');
    expect(calls.at(-1)).toEqual(['create', expect.objectContaining({ base: 'main', body: expect.stringContaining('Merge ticket 3') })]);
    // An agent wrote this ticket, so its words must not mention people or close issues.
    expect(pullRequestBody(stacked)).toContain('```text\nFixes #12 @someone\n```');
  });

  test('git gets a token limited to one repo and to contents', async () => {
    const { app, calls } = fakeApp([]);
    expect((await new GitHubPublisher(async () => app).gitAuth(repo)).GIT_CONFIG_COUNT).toBe('1');
    expect(calls.at(-1)?.[1]).toMatchObject({ repositories: ['pilot'], permissions: { contents: 'write' } });
  });

  test('explains missing setup', () => {
    const config = testConfig('r');
    expect(() => publishers(config)(repo)).toThrow(ConfigError);
    expect(() => publishers({ ...config, github: { appId: 1 } })(repo)).toThrow(/key is missing/);
    expect(publishers(config)({ ...repo, publish: 'branch' })).toBeInstanceOf(BranchPublisher);
  });
});

describe('the repo’s own checks', () => {
  const run = (status: string, conclusion: string | null, name = 'build') => ({ name, status, conclusion });
  const state = (runs: ReturnType<typeof run>[], statuses: { context: string; state: string }[] = [], total = runs.length): string =>
    ciState({ total_count: total, check_runs: runs }, { total_count: statuses.length, statuses }).state;

  test('only an explicit success of everything counts as passed', () => {
    expect(state([])).toBe('none');
    expect(state([run('completed', 'success'), run('completed', 'skipped')])).toBe('passed');
    expect(state([run('completed', 'success'), run('in_progress', null)])).toBe('pending');
    expect(state([run('completed', 'success')], [{ context: 'ci', state: 'pending' }])).toBe('pending');
    expect(state([run('completed', 'success')], [], 150)).toBe('pending');
    for (const bad of ['failure', 'cancelled', 'timed_out', 'action_required', 'stale', null]) expect(state([run('completed', bad)])).toBe('failed');
    expect(state([run('completed', 'success')], [{ context: 'ci', state: 'error' }])).toBe('failed');
  });
});
