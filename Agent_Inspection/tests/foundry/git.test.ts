import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { BranchMoved, Mirror, PatchError, clearStaleLocks, githubAuthEnv } from '../../daemon/foundry/git.ts';
import { ProcError, run, runOk } from '../../daemon/foundry/proc.ts';
import { addFile, git, makeRemote, tempDir, writeFiles } from './helpers.ts';

const setUp = async (): Promise<{ mirror: Mirror; base: string; remote: string; checkout: string }> => {
  const { remote, checkout } = makeRemote();
  const mirror = new Mirror(join(tempDir(), 'm.git'), remote);
  return { mirror, base: await mirror.fetch('main'), remote, checkout };
};
const commit = (mirror: Mirror, base: string, patch: Buffer, start = base): Promise<string> =>
  mirror.commitPatch({ base, start, patch, message: 'Add b', ticketId: 1 });

describe.concurrent('mirror', () => {
  test('follows the remote, also when fetched twice at once', async () => {
    const { mirror, base, remote, checkout } = await setUp();
    writeFiles(checkout, { 'c.txt': 'x' });
    git(checkout, 'add', '-A');
    git(checkout, 'commit', '-qm', 'more');
    git(checkout, 'push', '-q', remote, 'main');
    const [a, b] = await Promise.all([mirror.fetch('main'), mirror.fetch('main')]);
    expect(a).toBe(b);
    expect(a).not.toBe(base);
  });

  test('turns a patch into one commit on the base without checking anything out', async () => {
    const { mirror, base } = await setUp();
    const sha = await commit(mirror, base, addFile('b.txt', 'two'));
    expect(await mirror.readFile(sha, 'b.txt')).toBe('two\n');
    expect(git(mirror.dir, 'rev-parse', `${sha}^`)).toBe(base);
    expect(existsSync(join(mirror.dir, 'b.txt'))).toBe(false);
  });

  test('a repair builds on earlier work but stays one commit', async () => {
    const { mirror, base } = await setUp();
    const first = await commit(mirror, base, addFile('b.txt', 'two'));
    const second = await commit(mirror, base, addFile('c.txt', 'three'), first);
    expect(await mirror.readFile(second, 'b.txt')).toBe('two\n');
    expect(git(mirror.dir, 'rev-list', '--count', `${base}..${second}`)).toBe('1');
  });

  test('an empty patch changes nothing', async () => {
    const { mirror, base } = await setUp();
    expect(await mirror.sameTree(await commit(mirror, base, Buffer.alloc(0)), base)).toBe(true);
  });

  test.each([['../escape.txt'], ['.git/hooks/pre-commit'], ['/etc/passwd']])('refuses a patch that writes to %s', async path => {
    const { mirror, base } = await setUp();
    await expect(commit(mirror, base, addFile(path, 'x'))).rejects.toThrow(PatchError);
    expect(readdirSync(mirror.dir)).not.toContain('escape.txt');
  });

  test('refuses a small patch that unpacks to something huge', async () => {
    const { mirror, base } = await setUp();
    const bomb = Buffer.from('diff --git a/x b/x\nnew file mode 100644\nGIT binary patch\nliteral 9000000000\nzc\n');
    await expect(commit(mirror, base, bomb)).rejects.toThrow(/more binary data/);
  });

  test('recovers from a lock left by a killed git', async () => {
    const { mirror, remote, checkout } = await setUp();
    writeFiles(checkout, { 'c.txt': 'x' });
    git(checkout, 'add', '-A');
    git(checkout, 'commit', '-qm', 'more');
    git(checkout, 'push', '-q', remote, 'main');
    writeFileSync(join(mirror.dir, 'refs/remotes/origin/main.lock'), '');
    await expect(mirror.fetch('main')).rejects.toThrow();
    clearStaleLocks(join(mirror.dir, '..'));
    expect(await mirror.fetch('main')).toBe(git(checkout, 'rev-parse', 'HEAD'));
    clearStaleLocks(join(mirror.dir, 'no-such-folder'));
  });

  test('a missing file reads as undefined', async () => {
    const { mirror, base } = await setUp();
    expect(await mirror.readFile(base, 'nope')).toBeUndefined();
  });

  test('a bundle holds the commit and its history', async () => {
    const { mirror, base } = await setUp();
    const sha = await commit(mirror, base, addFile('b.txt', 'two'));
    expect((await mirror.bundle(sha)).subarray(0, 20).toString()).toContain('git bundle');
  });
});

describe.concurrent('push', () => {
  test('creates the branch, and repeating it is harmless', async () => {
    const { mirror, base, remote } = await setUp();
    const sha = await commit(mirror, base, addFile('b.txt', 'two'));
    await mirror.push({ sha, branch: 'foundry/ticket-1', lastPushed: null });
    await mirror.push({ sha, branch: 'foundry/ticket-1', lastPushed: null });
    expect(git(remote, 'rev-parse', 'refs/heads/foundry/ticket-1')).toBe(sha);
  });

  test("replaces Foundry's own earlier push but never someone else's commits", async () => {
    const { mirror, base, remote } = await setUp();
    const first = await commit(mirror, base, addFile('b.txt', 'two'));
    const second = await commit(mirror, base, addFile('b.txt', 'three'));
    const branch = 'foundry/ticket-1';
    await mirror.push({ sha: first, branch, lastPushed: null });
    await mirror.push({ sha: second, branch, lastPushed: first });
    git(remote, 'update-ref', `refs/heads/${branch}`, base);
    await expect(mirror.push({ sha: first, branch, lastPushed: second })).rejects.toThrow(BranchMoved);
    expect(git(remote, 'rev-parse', `refs/heads/${branch}`)).toBe(base);
  });

  test('the GitHub token only travels in the environment, scoped to github.com', () => {
    const env = githubAuthEnv('tok');
    expect(env.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader');
    expect(env.GIT_CONFIG_VALUE_0).toContain(Buffer.from('x-access-token:tok').toString('base64'));
  });
});

describe.concurrent('running programs', () => {
  const node = (code: string): string[] => ['-e', code];

  test('reports exit codes, input and timeouts', async () => {
    expect((await run(process.execPath, node('process.exit(3)'))).code).toBe(3);
    const echo = await run(process.execPath, node('process.stdin.pipe(process.stdout)'), { input: 'hi' });
    expect(echo.stdout.toString()).toBe('hi');
    expect((await run(process.execPath, node('setTimeout(()=>{},60000)'), { timeoutMs: 300 })).timedOut).toBe(true);
  });

  test('can be cancelled before and during a run', async () => {
    expect((await run(process.execPath, node('setTimeout(()=>{},60000)'), { signal: AbortSignal.abort() })).aborted).toBe(true);
    await expect(runOk(process.execPath, node('setTimeout(()=>{},60000)'), { signal: AbortSignal.timeout(300) })).rejects.toThrow(/cancelled/);
  });

  test('an error while handling output fails the run instead of crashing Foundry', async () => {
    const onStdout = (): void => { throw new Error('disk full'); };
    await expect(run(process.execPath, node('console.log(1);setTimeout(()=>{},60000)'), { onStdout })).rejects.toThrow('disk full');
  });

  test('a timeout ends the run even if a grandchild keeps the output open', async () => {
    const spawnChild = `require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{stdio:'inherit'});setTimeout(()=>{},60000)`;
    const began = Date.now();
    expect((await run(process.execPath, node(spawnChild), { timeoutMs: 2_000 })).timedOut).toBe(true);
    expect(Date.now() - began).toBeLessThan(15_000);
  });

  test('rejects missing programs, failures and runaway output', async () => {
    await expect(run('no-such-program-here', [])).rejects.toThrow(ProcError);
    await expect(runOk(process.execPath, node('console.error("bad");process.exit(1)'))).rejects.toThrow(/bad/);
    await expect(run(process.execPath, node('console.log("x".repeat(5000))'), { maxBytes: 100 })).rejects.toThrow(/more than/);
  });
});
