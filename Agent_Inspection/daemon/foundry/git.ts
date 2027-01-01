import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, runOk } from './proc.ts';

const AUTHOR = { name: 'foundry[bot]', email: 'foundry-bot@users.noreply.github.com' };
const GIT_TIMEOUT_MS = 10 * 60_000;
/** A small binary patch can unpack to gigabytes, so the sizes it declares are capped. */
const MAX_UNPACKED_BYTES = 100 * 1024 * 1024;

const MAX_DIFF = 200_000;

/** Ignores personal and system git settings, so a hook or filter can never run here. */
function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: AUTHOR.name, GIT_AUTHOR_EMAIL: AUTHOR.email, GIT_COMMITTER_NAME: AUTHOR.name, GIT_COMMITTER_EMAIL: AUTHOR.email,
    ...extra,
  };
}

/** Passes a GitHub token through the environment, so it never shows up in a process list or on disk. */
export function githubAuthEnv(token: string): NodeJS.ProcessEnv {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
}

/** Files the agent programs read as instructions. */
export const INSTRUCTIONS = /(?:^|\/)(?:(?:agents|claude)(?:\.\w+)?\.md$|\.(?:claude|codex|agents)\/)/i;

export class PatchError extends Error {}
export class BranchMoved extends Error {}
/** Someone else changed the main branch first. Worth another try. */
export class MainMoved extends Error {}
/** The repo will not take this push, however often it is tried. */
export class PushRefused extends Error {}

function pushError(branch: string, stderr: string): Error {
  if (/checked out/i.test(stderr)) return new PushRefused(`${branch} is checked out in the repo's own folder, and Foundry does not touch your files. Switch that folder to another branch first, or run "git merge" there yourself.`);
  if (/stale info|fetch first|non-fast-forward|cannot lock ref/i.test(stderr)) return new MainMoved(`${branch} changed in the meantime.`);
  const why = stderr.trim().split('\n').filter(line => /remote:|rejected|error|fatal|denied/i.test(line)).join('\n').slice(-600);
  return /remote rejected|protected|denied|403|not permitted/i.test(stderr) ? new PushRefused(`The repo does not let Foundry push to ${branch}.\n${why}`) : new Error(`Pushing to ${branch} failed: ${why}`);
}

/** Removes locks left by a git that was killed. Only safe while no Foundry git is running. */
export function clearStaleLocks(mirrors: string): void {
  if (!existsSync(mirrors)) return;
  readdirSync(mirrors, { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith('.lock'))
    .forEach(path => rmSync(join(mirrors, path), { force: true }));
}

function checkUnpackedSize(patch: Buffer): void {
  const sizes = patch.toString('latin1').matchAll(/^(?:literal|delta) (\d+)\r?$/gm);
  const total = [...sizes].reduce((sum, match) => sum + Number(match[1]), 0);
  if (total > MAX_UNPACKED_BYTES) throw new PatchError('The agent added more binary data than Foundry accepts.');
}

/**
 * A bare copy of one repository. Agent work arrives only as a patch and becomes a commit through a
 * temporary index: nothing an agent wrote is ever checked out on this machine.
 */
export class Mirror {
  private static readonly fetches = new Map<string, Promise<unknown>>();
  readonly dir: string;
  private readonly remote: string;
  private readonly signal: AbortSignal | undefined;

  constructor(dir: string, remote: string, signal?: AbortSignal) {
    this.dir = dir;
    this.remote = remote;
    this.signal = signal;
  }

  private git(args: readonly string[], options: { input?: string | Buffer; env?: NodeJS.ProcessEnv } = {}): Promise<Buffer> {
    return runOk('git', ['--git-dir', this.dir, ...args], { input: options.input, env: gitEnv(options.env), timeoutMs: GIT_TIMEOUT_MS, signal: this.signal });
  }

  private async text(args: readonly string[], options: { input?: string | Buffer; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
    return (await this.git(args, options)).toString().trim();
  }

  /** Updates the mirror and returns the newest commit on the base branch. One fetch at a time per mirror. */
  fetch(base: string, auth: NodeJS.ProcessEnv = {}): Promise<string> {
    const previous = Mirror.fetches.get(this.dir) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.fetchNow(base, auth));
    Mirror.fetches.set(this.dir, next);
    return next;
  }

  private async fetchNow(base: string, auth: NodeJS.ProcessEnv): Promise<string> {
    if (!existsSync(join(this.dir, 'HEAD'))) {
      mkdirSync(this.dir, { recursive: true });
      await runOk('git', ['init', '--quiet', '--bare', this.dir], { env: gitEnv() });
    }
    const ref = `refs/remotes/origin/${base}`;
    await this.git(['fetch', '--quiet', '--no-tags', this.remote, `+refs/heads/${base}:${ref}`], { env: auth });
    return this.text(['rev-parse', '--verify', `${ref}^{commit}`]);
  }

  /** A file's content at a commit, or undefined if it is not there. */
  async readFile(sha: string, path: string): Promise<string | undefined> {
    const result = await run('git', ['--git-dir', this.dir, 'show', `${sha}:${path}`], { env: gitEnv(), timeoutMs: GIT_TIMEOUT_MS });
    return result.code === 0 ? result.stdout.toString() : undefined;
  }

  /** The commit and its history as one stream that a container can clone from. */
  async bundle(sha: string): Promise<Buffer> {
    const ref = `refs/foundry/bundle-${sha}`;
    await this.git(['update-ref', ref, sha]);
    return this.git(['bundle', 'create', '--quiet', '-', ref]);
  }

  /** Applies a patch on top of `start` and saves the result as a single commit on `base`. */
  async commitPatch(input: { base: string; start: string; patch: Buffer; message: string; ticketId: number }): Promise<string> {
    const { base, start, patch, message, ticketId } = input;
    checkUnpackedSize(patch);
    const scratch = mkdtempSync(join(tmpdir(), 'foundry-index-'));
    const env = { GIT_INDEX_FILE: join(scratch, 'index') };
    try {
      await this.git(['read-tree', start], { env });
      if (patch.length) {
        await this.git(['apply', '--cached', '--binary', '--whitespace=nowarn', '-'], { env, input: patch }).catch((error: unknown) => {
          throw new PatchError(`The agent's changes could not be applied: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      const tree = await this.text(['write-tree'], { env });
      const sha = await this.text(['commit-tree', tree, '-p', base, '-F', '-'], { input: message });
      await this.git(['update-ref', `refs/foundry/ticket-${ticketId}`, sha]);
      return sha;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** The commit with agent instructions as they were on `base`, so work cannot instruct its own reviewer. The commit itself stays in the history. */
  async withInstructionsOf(base: string, sha: string): Promise<string> {
    const changed = (await this.git(['diff', '--name-only', '-z', '--no-renames', base, sha])).toString().split('\0').filter(path => INSTRUCTIONS.test(path));
    if (!changed.length) return sha;
    const scratch = mkdtempSync(join(tmpdir(), 'foundry-index-'));
    const env = { GIT_INDEX_FILE: join(scratch, 'index') };
    try {
      await this.git(['read-tree', sha], { env });
      const removed = changed.map(path => `0 ${'0'.repeat(40)}\t${path}\0`).join('');
      const before = (await this.git(['--literal-pathspecs', 'ls-tree', '-z', base, '--', ...changed])).toString();
      await this.git(['update-index', '-z', '--index-info'], { env, input: removed + before });
      const tree = await this.text(['write-tree'], { env });
      return await this.text(['commit-tree', tree, '-p', sha, '-F', '-'], { input: 'Agent instructions as they were before this work' });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  /** What a commit changed, for people to read. */
  async changes(base: string, sha: string): Promise<{ files: { path: string; added: number; removed: number }[]; diff: string; truncated: boolean }> {
    const diff = ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
    const [stat, text] = await Promise.all([this.text([...diff, '--numstat', base, sha]), this.text([...diff, base, sha])]);
    const files = stat.split('\n').filter(Boolean).map(line => {
      const [added, removed, ...path] = line.split('\t');
      return { path: path.join('\t'), added: Number(added) || 0, removed: Number(removed) || 0 };
    });
    const truncated = text.length > MAX_DIFF;
    return { files, truncated, diff: truncated ? `${text.slice(0, MAX_DIFF)}\n… the rest is too long to show` : text };
  }

  async sameTree(a: string, b: string): Promise<boolean> {
    return (await this.text(['rev-parse', `${a}^{tree}`])) === (await this.text(['rev-parse', `${b}^{tree}`]));
  }

  /** Whether `sha` is already part of `head`. */
  async isAncestor(sha: string, head: string): Promise<boolean> {
    const { code, stderr } = await run('git', ['--git-dir', this.dir, 'merge-base', '--is-ancestor', sha, head], { env: gitEnv(), timeoutMs: GIT_TIMEOUT_MS, signal: this.signal });
    if (code > 1 || code < 0) throw new Error(`git could not compare two commits: ${stderr.trim().slice(-300)}`);
    return code === 0;
  }

  async mergeBase(a: string, b: string): Promise<string> { return this.text(['merge-base', a, b]); }

  /** The commit a branch of the remote is at, or empty if there is no such branch. */
  async remoteTip(branch: string, auth: NodeJS.ProcessEnv = {}): Promise<string> {
    return (await this.text(['ls-remote', this.remote, `refs/heads/${branch}`], { env: auth })).split(/\s/)[0] ?? '';
  }

  /** Merges two commits without checking anything out. Undefined if they conflict. Needs git 2.40. */
  private async mergedTree(ours: string, theirs: string, base?: string): Promise<string | undefined> {
    const from = base ? [`--merge-base=${base}`] : [];
    const { code, stdout, stderr } = await run('git', ['--git-dir', this.dir, 'merge-tree', '--write-tree', ...from, ours, theirs], { env: gitEnv(), timeoutMs: GIT_TIMEOUT_MS, signal: this.signal });
    if (code === 1) return undefined;
    if (code !== 0) throw new Error(`git could not merge: ${stderr.trim().slice(-300)}`);
    return stdout.toString().split('\n')[0]!.trim();
  }

  /** The work merged into the main branch as one merge commit, not pushed yet. */
  async mergeCommit({ head, sha, message }: { head: string; sha: string; message: string }): Promise<string | undefined> {
    const tree = await this.mergedTree(head, sha);
    return tree && this.text(['commit-tree', tree, '-p', head, '-p', sha, '-F', '-'], { input: message });
  }

  /** A commit on `head` that takes back what `merge` brought in. */
  async revertCommit({ head, merge, message }: { head: string; merge: string; message: string }): Promise<string | undefined> {
    const tree = await this.mergedTree(head, `${merge}^1`, merge);
    return tree && this.text(['commit-tree', tree, '-p', head, '-F', '-'], { input: message });
  }

  async hasRevert(merge: string, head: string): Promise<boolean> {
    return (await this.text(['log', '--fixed-strings', `--grep=Foundry-Reverts: ${merge}`, '--format=%H', `${merge}..${head}`])) !== '';
  }

  /** Moves the main branch forward, but only from the exact commit this was made and checked on. */
  async pushMain({ sha, base, head, auth = {} }: { sha: string; base: string; head: string; auth?: NodeJS.ProcessEnv }): Promise<void> {
    await this.pushRef(sha, base, head, auth);
  }

  private async pushRef(sha: string, branch: string, expected: string, auth: NodeJS.ProcessEnv): Promise<void> {
    const ref = `refs/heads/${branch}`;
    const { code, stderr } = await run('git', ['--git-dir', this.dir, 'push', '--quiet', `--force-with-lease=${ref}:${expected}`, this.remote, `${sha}:${ref}`], { env: gitEnv(auth), timeoutMs: GIT_TIMEOUT_MS, signal: this.signal });
    if (code !== 0) throw pushError(branch, stderr);
  }

  /** Pushes the commit unless the branch holds something Foundry did not put there. Safe to repeat. */
  async push(input: { sha: string; branch: string; lastPushed: string | null; auth?: NodeJS.ProcessEnv }): Promise<void> {
    const { sha, branch, lastPushed, auth = {} } = input;
    const current = await this.remoteTip(branch, auth);
    if (current === sha) return;
    if (current && current !== lastPushed) throw new BranchMoved(`${branch} has commits Foundry did not make. Merge or delete the branch, then retry.`);
    await this.pushRef(sha, branch, current, auth);
  }
}
