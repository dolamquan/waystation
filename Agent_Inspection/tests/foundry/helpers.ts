import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';
import type { Config } from '../../daemon/foundry/config.ts';
import type { AgentJob, AgentResult, CheckJob, CheckResult, Sandbox } from '../../daemon/foundry/sandbox.ts';
import type { AgentOutcome, BuildOutput, HomeFile, OutputParser, OutputSpec, Vendor } from '../../daemon/foundry/vendors/types.ts';
import type { PlanLimit } from '../../daemon/usage/windowTypes.ts';
import { REVIEW_OUTPUT, type ReviewOutput } from '../../daemon/foundry/review.ts';
import { BUILD_OUTPUT_JSON_SCHEMA } from '../../daemon/foundry/vendors/types.ts';

// Generous because starting git is slow on a busy Windows machine.
vi.setConfig({ testTimeout: 180_000 });

export const tempDir = (): string => mkdtempSync(join(tmpdir(), 'foundry-test-'));

export function git(cwd: string, ...args: string[]): string {
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false'];
  return execFileSync('git', [...identity, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

export const RULES = 'setup: npm ci\nchecks:\n  - { name: test, run: npm test }\n';

interface Remote { readonly remote: string; readonly checkout: string }

const templates = new Map<string, string>();

function buildTemplate(files: Record<string, string>): string {
  const root = tempDir();
  const remote = join(root, 'remote.git');
  const checkout = join(root, 'checkout');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'init', '-q', '-b', 'main', checkout);
  writeFiles(checkout, files);
  git(checkout, 'add', '-A');
  git(checkout, 'commit', '-qm', 'start');
  git(checkout, 'push', '-q', remote, 'main');
  return root;
}

/** A bare "remote" with one commit on main, and a checkout to push more from. Built once, then copied: git is slow to start on Windows. */
export function makeRemote(files: Record<string, string> = { '.foundry.yml': RULES, 'a.txt': 'one\n' }): Remote {
  const key = JSON.stringify(files);
  const template = templates.get(key) ?? buildTemplate(files);
  templates.set(key, template);
  const root = tempDir();
  cpSync(template, root, { recursive: true });
  return { remote: join(root, 'remote.git'), checkout: join(root, 'checkout') };
}

export function testConfig(remote: string, over: Partial<Config> = {}): Config {
  return {
    home: tempDir(), repos: [{ name: 'me/pilot', remote, base: 'main', publish: 'branch', merge: false, risky: [] }], builders: ['codex', 'claude'], refiners: ['claude', 'codex'], reviewers: ['claude', 'codex'], models: {},
    limits: { buildMinutes: 1, refineMinutes: 1, reviewMinutes: 1, checkMinutes: 1, stopAtPercent: 70, stopAtWeeklyPercent: 90, memory: '1g', cpus: 1 }, upkeep: { summaryHour: null, keepBackups: 2 }, ...over,
  };
}

/** A patch that adds one file. */
export const addFile = (path: string, line: string): Buffer =>
  Buffer.from(`diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`);

export const done = (summary = 'Did it', lesson = ''): AgentOutcome => ({ kind: 'ok', output: { status: 'done', summary, question: null, lesson } });

export const reviewed = (...findings: ReviewOutput['findings']): AgentOutcome<ReviewOutput> => ({ kind: 'ok', output: { summary: 'Looks right', findings, risk: '' } });

/** A vendor whose replies are scripted. Each build uses the next outcome; the last one repeats. */
export class FakeVendor implements Vendor {
  readonly name: 'codex' | 'claude';
  signedIn = true;
  absorbed: HomeFile[] = [];
  lines: string[] = [];
  /** What it finds when it reviews, in turn. The last one repeats. */
  reviews: AgentOutcome<unknown>[] = [reviewed()];
  planLimits: PlanLimit[] = [];
  private readonly outcomes: AgentOutcome<unknown>[];

  constructor(name: 'codex' | 'claude', outcomes: AgentOutcome<unknown>[] = [done()]) { this.name = name; this.outcomes = [...outcomes]; }

  configured(): boolean { return this.signedIn; }
  /** The models it was asked for, one per run. */
  models: (string | undefined)[] = [];
  command(model?: string, schema = BUILD_OUTPUT_JSON_SCHEMA): ReturnType<Vendor['command']> { this.models = [...this.models, model]; return { args: [this.name, schema], env: {}, files: [], keep: ['login'] }; }
  parser<T = BuildOutput>(spec?: OutputSpec<T>): OutputParser<T> {
    const queue = (spec as unknown) === REVIEW_OUTPUT ? this.reviews : this.outcomes;
    return {
      line: raw => { this.lines = [...this.lines, raw]; }, limits: () => this.planLimits,
      finish: () => (queue.length > 1 ? queue.shift()! : queue[0]!) as AgentOutcome<T>,
    };
  }
  absorb(files: readonly HomeFile[]): void { this.absorbed = [...this.absorbed, ...files]; }
}

/** Stands in for Docker. `patches` are what successive agents produce; `checks` what successive check runs report. */
export class FakeSandbox implements Sandbox {
  isReady = true;
  /** Builds and plans. Reviews are kept apart, and use up no patches. */
  agentJobs: AgentJob[] = [];
  reviewJobs: AgentJob[] = [];
  checkJobs: CheckJob[] = [];
  recovered = 0;
  timedOut = false;
  hang = false;
  stdout = '{"type":"x"}\npartial';
  /** Runs while the agent is working. */
  during: () => void = () => undefined;
  failWith: Error | undefined;
  private readonly patches: Buffer[];
  private readonly checks: CheckResult[][];

  constructor(patches: Buffer[] = [addFile('b.txt', 'two')], checks: CheckResult[][] = [[{ name: 'test', ok: true, output: 'ok' }]]) {
    this.patches = [...patches];
    this.checks = [...checks];
  }

  async ready(): Promise<boolean> { return this.isReady; }

  private async maybeHang(signal: AbortSignal): Promise<void> {
    if (this.failWith) throw this.failWith;
    signal.throwIfAborted();
    if (this.hang) await new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); });
  }

  /** Set to keep the agent busy until the owner steps in. */
  busy = false;
  private async untilWrappedUp(wrapUp: AbortSignal): Promise<void> {
    if (this.busy && !wrapUp.aborted) await new Promise<void>(resolve => { wrapUp.addEventListener('abort', () => resolve()); });
    this.busy = false;
  }

  async runAgent(job: AgentJob, onKept: (files: readonly HomeFile[]) => void): Promise<AgentResult> {
    const isReview = job.command.args.includes(REVIEW_OUTPUT.jsonSchema);
    if (isReview) this.reviewJobs = [...this.reviewJobs, job];
    else this.agentJobs = [...this.agentJobs, job];
    await this.maybeHang(job.signal);
    if (isReview) return { code: 0, stderr: '', timedOut: false, patch: Buffer.alloc(0) };
    this.during();
    await this.untilWrappedUp(job.wrapUp);
    for (let at = 0; at < this.stdout.length; at += 65_536) job.onStdout(Buffer.from(this.stdout.slice(at, at + 65_536)));
    onKept([{ path: 'login', content: 'renewed' }]);
    return { code: 0, stderr: '', timedOut: this.timedOut, patch: this.patches.shift() ?? Buffer.alloc(0) };
  }

  async runChecks(job: CheckJob): Promise<CheckResult[]> {
    this.checkJobs = [...this.checkJobs, job];
    await this.maybeHang(job.signal);
    return this.checks.length > 1 ? this.checks.shift()! : this.checks[0]!;
  }

  async recover(_keep: readonly string[], onKept: (files: readonly HomeFile[]) => void): Promise<void> {
    this.recovered += 1;
    onKept([{ path: 'login', content: 'salvaged' }]);
  }
}
