import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { App, Octokit } from 'octokit';
import { ConfigError, secretsDir, type Config, type RepoConfig } from './config.ts';
import { githubAuthEnv } from './git.ts';
import { blockingFindings, type Review, type Ticket } from './pipeline.ts';

/** Where finished work goes. */
export interface Publisher {
  /** Environment that lets git reach the remote. */
  gitAuth(repo: RepoConfig): Promise<NodeJS.ProcessEnv>;
  /** Makes sure the pushed branch is up for review, and returns where to look. Safe to repeat. */
  announce(repo: RepoConfig, ticket: Ticket, branch: string): Promise<string>;
  /** How the checks the repo runs by itself went for a commit. */
  ci(repo: RepoConfig, sha: string): Promise<CiState>;
  /** Whether someone merged exactly this work, also as a squash that leaves no trace in the history. */
  isMerged(repo: RepoConfig, branch: string, sha: string): Promise<boolean>;
}
export interface CiState { readonly state: 'none' | 'pending' | 'passed' | 'failed'; readonly detail: string }

export const branchFor = (ticket: Pick<Ticket, 'id'>): string => `foundry/ticket-${ticket.id}`;

const MAX_SUMMARY = 3_000;
/** Shown as plain text, so an agent's words cannot mention people or close issues. */
const asPlainText = (text: string): string => `\`\`\`text\n${text.slice(0, MAX_SUMMARY).replaceAll('```', "'''")}\n\`\`\``;

function reviewText(review: Review | null): string[] {
  if (!review) return [];
  if (!review.by) return ['## Review', '**No second agent reviewed this.**', asPlainText(review.summary), ''];
  const findings = review.findings.map(({ severity, file, problem }) => `- ${severity}${file ? `, ${file}` : ''}: ${problem}`);
  return [
    `## Review by ${review.by}`, ...(blockingFindings(review).length ? ['**The owner chose to publish this although the reviewer objected.**'] : []),
    asPlainText([review.summary, ...findings].join('\n')), '',
  ];
}

export function pullRequestBody(ticket: Ticket): string {
  const decisions = ticket.decisions.map(entry => `${entry.question}\n  ${entry.answer}`).join('\n');
  // Tickets from a plan were written by an agent.
  const own = (text: string): string => (ticket.parent === null ? text : asPlainText(text));
  return [
    ...(ticket.after === null ? [] : [`**Merge ticket ${ticket.after} (\`foundry/ticket-${ticket.after}\`) first.** This builds on it, so its changes show here until then.`, '']),
    own(ticket.body), '',
    '## Acceptance criteria', own(ticket.acceptance.map(item => `- ${item}`).join('\n')), '',
    '## What changed', asPlainText(ticket.summary || '(no summary)'), '',
    ...(decisions.length ? ['## Decisions', asPlainText(decisions), ''] : []),
    ...reviewText(ticket.review?.sha === ticket.candidate ? ticket.review : null),
    `Foundry ticket ${ticket.id}. The repo's checks passed on ${ticket.candidate} before this was pushed.`,
  ].join('\n');
}

/** Pushes a branch and stops there. For trying Foundry on a local repo without a GitHub App. */
export class BranchPublisher implements Publisher {
  async gitAuth(): Promise<NodeJS.ProcessEnv> { return {}; }

  async announce(repo: RepoConfig, _ticket: Ticket, branch: string): Promise<string> { return `${repo.remote}#${branch}`; }

  async ci(): Promise<CiState> { return { state: 'none', detail: '' }; }

  async isMerged(): Promise<boolean> { return false; }
}

interface CheckRuns { readonly total_count: number; readonly check_runs: readonly { readonly name: string; readonly status: string; readonly conclusion: string | null }[] }
interface Statuses { readonly total_count: number; readonly statuses: readonly { readonly context: string; readonly state: string }[] }
const FINE: readonly (string | null)[] = ['success', 'neutral', 'skipped'];

/** Only an explicit success counts as passed. */
export function ciState({ total_count: runCount, check_runs: runs }: CheckRuns, { total_count: statusCount, statuses }: Statuses): CiState {
  const failed = [
    ...runs.filter(run => run.status === 'completed' && !FINE.includes(run.conclusion)).map(run => run.name),
    ...statuses.filter(status => status.state === 'failure' || status.state === 'error').map(status => status.context),
  ];
  if (failed.length) return { state: 'failed', detail: failed.join(', ').slice(0, 300) };
  if (!runCount && !statusCount) return { state: 'none', detail: '' };
  // More than one page is left waiting, because the rest is unknown.
  const unknown = runCount > runs.length || statusCount > statuses.length;
  const waiting = unknown || runs.some(run => run.status !== 'completed') || statuses.some(status => status.state === 'pending');
  return { state: waiting ? 'pending' : 'passed', detail: '' };
}

/** Acts as the GitHub App, with a short-lived token limited to the one repo. */
export class GitHubPublisher implements Publisher {
  private readonly loadApp: () => Promise<App>;
  private loaded: Promise<App> | undefined;

  constructor(loadApp: () => Promise<App>) { this.loadApp = loadApp; }

  private get app(): Promise<App> { return (this.loaded ??= this.loadApp()); }

  static fromConfig(config: Config): GitHubPublisher {
    const appId = config.github?.appId;
    if (!appId) throw new ConfigError('Set github.appId in config.yml to open pull requests.');
    const path = join(secretsDir(config.home), 'github-app.pem');
    let privateKey: string;
    try {
      privateKey = readFileSync(path, 'utf8');
    } catch {
      throw new ConfigError(`The GitHub App key is missing. Save it as ${path}.`);
    }
    // Loaded on first use: the package is large, and branch-only setups never need it.
    return new GitHubPublisher(async () => {
      const { App: GitHubApp } = await import('octokit');
      return new GitHubApp({ appId, privateKey });
    });
  }

  private async installation(repo: RepoConfig): Promise<{ owner: string; name: string; id: number }> {
    const [owner = '', name = ''] = repo.name.split('/');
    const { data } = await (await this.app).octokit.request('GET /repos/{owner}/{repo}/installation', { owner, repo: name });
    return { owner, name, id: data.id };
  }

  async gitAuth(repo: RepoConfig): Promise<NodeJS.ProcessEnv> {
    const { name, id } = await this.installation(repo);
    const { data } = await (await this.app).octokit.request('POST /app/installations/{installation_id}/access_tokens', {
      installation_id: id, repositories: [name], permissions: { contents: 'write' },
    });
    return githubAuthEnv(data.token);
  }

  private async client(repo: RepoConfig): Promise<{ owner: string; name: string; client: Octokit }> {
    const { owner, name, id } = await this.installation(repo);
    return { owner, name, client: await (await this.app).getInstallationOctokit(id) };
  }

  async ci(repo: RepoConfig, sha: string): Promise<CiState> {
    const { owner, name, client } = await this.client(repo);
    const about = { owner, repo: name, ref: sha, per_page: 100 };
    try {
      const [{ data: checks }, { data: statuses }] = await Promise.all([client.rest.checks.listForRef(about), client.rest.repos.getCombinedStatusForRef(about)]);
      return ciState(checks, statuses);
    } catch (error) {
      if ((error as { status?: number }).status !== 403) throw error;
      throw new ConfigError('The GitHub App may not read checks. Give it read access to "Checks" and "Commit statuses", then accept the change where it is installed.');
    }
  }

  async isMerged(repo: RepoConfig, branch: string, sha: string): Promise<boolean> {
    const { owner, name, client } = await this.client(repo);
    const { data } = await client.rest.pulls.list({ owner, repo: name, head: `${owner}:${branch}`, base: repo.base, state: 'closed' });
    return data.some(pull => pull.merged_at !== null && pull.head.sha === sha);
  }

  async announce(repo: RepoConfig, ticket: Ticket, branch: string): Promise<string> {
    const { owner, name, client } = await this.client(repo);
    const existing = await client.rest.pulls.list({ owner, repo: name, head: `${owner}:${branch}`, state: 'open' });
    const open = existing.data[0];
    if (open) return open.html_url;
    // Always the main branch, also for work that builds on another ticket: merging into that ticket's branch would never reach main.
    const created = await client.rest.pulls.create({
      owner, repo: name, head: branch, base: repo.base, title: ticket.title, body: pullRequestBody(ticket),
    });
    return created.data.html_url;
  }
}

export function publishers(config: Config): (repo: RepoConfig) => Publisher {
  const branch = new BranchPublisher();
  let github: GitHubPublisher | undefined;
  return repo => (repo.publish === 'branch' ? branch : (github ??= GitHubPublisher.fromConfig(config)));
}
