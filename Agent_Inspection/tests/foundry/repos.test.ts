import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { loadConfig } from '../../daemon/foundry/config.ts';
import { switchOff, wanted } from '../../daemon/foundry/control.ts';
import { KeepRunning } from '../../daemon/foundry/keepRunning.ts';
import { liveConfig, livePublishers } from '../../daemon/foundry/live.ts';
import { addRepo } from '../../daemon/foundry/repos.ts';
import { Store, acquireDispatcherLock } from '../../daemon/foundry/store.ts';
import { FakeSandbox, makeRemote, tempDir } from './helpers.ts';
import { world } from './world.ts';

function homeWith(config: string): string {
  const home = tempDir();
  writeFileSync(join(home, 'config.yml'), config);
  return home;
}

describe('adding a repo', () => {
  test('keeps the owner\'s comments and saves how to check the work', async () => {
    const home = homeWith('# mine\nrepos:\n#  - name: you/pilot\nbuilders: [codex] # only codex\n');
    const { checkout } = makeRemote({ 'a.txt': 'one\n' });
    expect(await addRepo(home, { path: checkout, setup: 'npm ci', check: 'npm test' })).toBe('local/checkout');
    expect(readFileSync(join(home, 'config.yml'), 'utf8')).toMatch(/# mine[\s\S]*# only codex/);
    expect(loadConfig(home).repos).toMatchObject([{ name: 'local/checkout', base: 'main', publish: 'branch', rules: { setup: 'npm ci', checks: [{ run: 'npm test' }] } }]);
    await expect(addRepo(home, { path: checkout, check: 'x' })).rejects.toThrow('already here as local/checkout');
    const other = makeRemote({ 'a.txt': 'two\n' });
    expect(await addRepo(home, { path: other.checkout, check: 'npm test' })).toBe('local/checkout-2');
  });

  test('never reuses a name that old tickets still have', async () => {
    const home = homeWith('repos: []\n');
    const store = new Store(join(home, 'foundry.db'));
    store.addIdea({ repo: 'local/checkout', text: 'An old idea' }, 1);
    store.close();
    expect(await addRepo(home, { path: makeRemote().checkout })).toBe('local/checkout-2');
  });

  test('a repo with its own .foundry.yml needs no command', async () => {
    const home = homeWith('repos: []\n');
    await addRepo(home, { path: makeRemote().remote });
    expect(loadConfig(home).repos[0]).toMatchObject({ name: 'local/remote' });
    expect(loadConfig(home).repos[0]!.rules).toBeUndefined();
  });

  test.each([
    ['a relative path', { path: 'code' }, /full path/], ['a network path', { path: '\\\\server\\share' }, /full path/], ['nothing', {}, /./],
    ['a folder without git', { path: tempDir() }, /not a git repo/], ['a missing branch', { path: makeRemote().checkout, base: 'release' }, /no commits on a branch called release/],
    ['a branch that is an option', { path: tempDir(), base: '--upload-pack=x' }, /not a branch name/], ['no way to check it', { path: makeRemote({ a: '1' }).checkout }, /command that checks/],
  ])('refuses %s', async (_name, input, message) => {
    const home = homeWith('repos: []\n');
    await expect(addRepo(home, input)).rejects.toThrow(message);
    expect(readFileSync(join(home, 'config.yml'), 'utf8')).toBe('repos: []\n');
  });

  test('refuses a folder inside a repo', async () => {
    const { checkout } = makeRemote({ 'sub/a.txt': 'one\n' });
    await expect(addRepo(homeWith('repos: []\n'), { path: join(checkout, 'sub'), check: 'x' })).rejects.toThrow('not its top folder');
  });

  test('checks from the config are used when the repo has none', async () => {
    const w = world({ files: { 'a.txt': 'one\n' }, sandbox: new FakeSandbox() });
    Object.assign(w.config.repos[0]!, { rules: { checks: [{ name: 'check', run: 'make test' }] } });
    const { id } = w.add();
    await w.settle();
    expect(w.store.ticket(id).status).toBe('done');
    expect(w.sandbox.checkJobs[0]!.rules.checks[0]!.run).toBe('make test');
  });
});

describe('the config while Foundry runs', () => {
  const change = (home: string, text: string): void => {
    const path = join(home, 'config.yml');
    const next = new Date(statSync(path).mtimeMs + 5_000);
    writeFileSync(path, text);
    utimesSync(path, next, next);
  };

  test('is picked up when it changes, and a mistake keeps the last good one', () => {
    const home = homeWith('repos: []\n');
    const mistakes: string[] = [];
    const live = liveConfig(home, message => { mistakes.push(message); });
    const publisherFor = livePublishers(live);
    expect(live()).toBe(live());
    change(home, 'repos: [{ name: me/a, remote: /x, publish: branch }]\n');
    expect(live().repos).toHaveLength(1);
    expect(publisherFor(live().repos[0]!)).toBeDefined();
    change(home, 'repos: 5\n');
    expect(live().repos).toHaveLength(1);
    live();
    expect(mistakes).toHaveLength(1);
    writeFileSync(join(home, 'config.yml'), 'repos: []\n');
    expect(live().repos).toHaveLength(0);
  });
});

describe('staying on', () => {
  test('starts Foundry again, more and more slowly, only while it is switched on', () => {
    const home = homeWith('repos: []\n');
    let starts = 0;
    let now = 1_000;
    const keeper = new KeepRunning(home, () => { starts += 1; }, () => now);
    keeper.check();
    expect(starts).toBe(0);
    writeFileSync(join(home, 'keep-running'), '');
    keeper.check();
    keeper.check();
    expect(starts).toBe(1);
    now += 30_000;
    keeper.check();
    now += 30_000;
    keeper.check();
    expect(starts).toBe(2);
    now += 600_000;
    const release = acquireDispatcherLock(home);
    keeper.check();
    release();
    expect(starts).toBe(2);
    switchOff(home);
    expect(wanted(home)).toBe(false);
    keeper.check();
    expect(starts).toBe(2);
  });

  test('survives a start that fails', () => {
    const home = homeWith('repos: []\n');
    writeFileSync(join(home, 'keep-running'), '');
    expect(() => new KeepRunning(home).check()).not.toThrow();
  });
});
