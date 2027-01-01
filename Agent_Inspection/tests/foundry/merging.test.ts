import { describe, expect, test } from 'vitest';
import { AGREEMENTS_NEEDED } from '../../daemon/foundry/merge.ts';
import { approvalHash } from '../../daemon/foundry/pipeline.ts';
import type { CiState, Publisher } from '../../daemon/foundry/publisher.ts';
import { addFile, FakeSandbox, git, makeRemote, reviewed, writeFiles } from './helpers.ts';
import { world, type World, type WorldOptions } from './world.ts';

const ON = { merge: true } as const;
const MINUTE = 60_000;
const main = (w: World): string => git(w.remote, 'rev-parse', 'main');
const files = (w: World, ref = 'main'): string[] => git(w.remote, 'ls-tree', '--name-only', ref).split('\n');
const status = (w: World, id: number): string | undefined => w.store.merge(id)?.status;
const decide = (w: World, id: number, kind: 'merge' | 'decline' | 'revert'): void => w.store.decideMerge(id, { kind, sha: w.store.merge(id)!.sha }, w.clock.now);
const passed = [{ name: 'test', ok: true, output: '' }];
const broken = [{ name: 'test', ok: false, output: 'nope' }];

async function finished(options: WorldOptions = {}): Promise<{ w: World; id: number }> {
  const w = world({ ...options, repo: { ...ON, ...options.repo } });
  const { id } = w.add();
  await w.settle();
  return { w, id };
}

/** Pushes something to main behind Foundry's back. */
function pushToMain(w: World, changes: Record<string, string>): void {
  const { checkout } = makeRemote();
  git(checkout, 'fetch', '-q', w.remote, 'main');
  git(checkout, 'reset', '-q', '--hard', 'FETCH_HEAD');
  writeFiles(checkout, changes);
  git(checkout, 'add', '-A');
  git(checkout, 'commit', '-qm', 'by hand');
  git(checkout, 'push', '-q', w.remote, 'HEAD:main');
}

/** Long enough for the repo's own checks to have been listed. */
async function later(w: World, minutes = 4): Promise<void> { w.clock.now += minutes * MINUTE; await w.settle(); }

/** GitHub with scripted checks. */
function github(states: CiState['state'][]): Publisher & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked, gitAuth: async () => ({}), announce: async () => 'https://github.com/me/pilot/pull/1', isMerged: async () => false,
    ci: async (_repo, sha) => { asked.push(sha); return { state: states.length > 1 ? states.shift()! : states[0]!, detail: 'build' }; },
  };
}

describe('judging and merging', () => {
  test('low-risk work is only offered, and merged with its checks run again when the owner agrees', async () => {
    const { w, id } = await finished();
    const before = main(w);
    expect(w.store.merge(id)).toMatchObject({ status: 'waiting', reasons: [], by: null });
    expect(files(w)).not.toContain('b.txt');
    decide(w, id, 'merge');
    await w.settle();
    expect(w.store.merge(id)).toMatchObject({ status: 'merged', by: 'you', watching: false, mergeSha: main(w) });
    expect(files(w)).toContain('b.txt');
    expect(git(w.remote, 'rev-parse', 'main^1')).toBe(before);
    expect(w.store.runs(id).map(run => run.stage)).toContain('merge');
    expect(w.store.repoState('me/pilot').streak).toBe(1);
    expect(() => decide(w, id, 'merge')).toThrow('moved on');
  });

  test('risky work says why, and agreeing with it does not count', async () => {
    const { w, id } = await finished({ sandbox: new FakeSandbox([addFile('package.json', '{}')]) });
    expect(w.store.merge(id)!.reasons.join()).toContain('Dependencies');
    decide(w, id, 'merge');
    await w.settle();
    expect(status(w, id)).toBe('merged');
    expect(w.store.repoState('me/pilot').streak).toBe(0);
  });

  test('automatic merging must be earned, is a choice, and one disagreement takes it back', async () => {
    const patches = Array.from({ length: AGREEMENTS_NEEDED + 4 }, (_, index) => addFile(`f${index}.txt`, 'x'));
    const w = world({ repo: ON, sandbox: new FakeSandbox(patches) });
    for (let index = 0; index < AGREEMENTS_NEEDED; index += 1) {
      expect(() => w.store.changeRepo('me/pilot', 'auto_on')).toThrow(`So far: ${index}`);
      const { id } = w.add({ title: `Add f${index}` });
      await w.settle();
      decide(w, id, 'merge');
      await w.settle();
      expect(status(w, id)).toBe('merged');
    }
    const asks = w.add({ title: 'Still asks' });
    await w.settle();
    expect(status(w, asks.id)).toBe('waiting');
    w.store.changeRepo('me/pilot', 'auto_on');
    const alone = w.add({ title: 'Merges alone' });
    await w.settle();
    expect(w.store.merge(alone.id)).toMatchObject({ status: 'merged', by: 'foundry' });
    decide(w, asks.id, 'decline');
    expect(w.store.repoState('me/pilot')).toMatchObject({ auto: false, streak: 0 });
    const again = w.add({ title: 'Asks again' });
    await w.settle();
    expect(status(w, again.id)).toBe('waiting');
  });

  test('switching automatic merging off gives queued work back to the owner', async () => {
    const { w, id } = await finished();
    const record = w.store.merge(id)!;
    const internals = w.store as unknown as { saveMerge(value: unknown): void; saveRepo(value: unknown): void };
    internals.saveRepo({ repo: 'me/pilot', streak: 10, auto: true, hold: null });
    internals.saveMerge({ ...record, status: 'queued', by: 'foundry' });
    expect(w.store.mayStillMerge(w.store.merge(id)!)).toBe(true);
    w.store.changeRepo('me/pilot', 'auto_off');
    await w.settle();
    expect(w.store.merge(id)).toMatchObject({ status: 'waiting', by: null });
    expect(files(w)).not.toContain('b.txt');
  });

  test('an approval can be taken back until the push, also while it waits for something', async () => {
    const { w, id } = await finished();
    decide(w, id, 'merge');
    decide(w, id, 'decline');
    expect(w.store.repoState('me/pilot').streak).toBe(0);
    await w.settle();
    expect(status(w, id)).toBe('declined');
    expect(files(w)).not.toContain('b.txt');
    decide(w, id, 'merge');
    // Changing your mind back and forth earns nothing.
    expect(w.store.repoState('me/pilot').streak).toBe(0);
    w.store.applyMerge(w.store.merge(id)!, { kind: 'merge_ready', mergeSha: 'm' }, 1);
    expect(() => decide(w, id, 'decline')).toThrow('right now');
  });

  test('a ticket does not go in without the one it builds on', async () => {
    const w = world({ repo: ON, sandbox: new FakeSandbox([addFile('b.txt', 'two'), addFile('c.txt', 'three')]) });
    const first = w.add();
    const input = { repo: 'me/pilot', title: 'Second', body: 'More', acceptance: ['c'] };
    const second = w.store.addTicket(input, 1);
    (w.store as unknown as { save(ticket: unknown): unknown }).save({ ...second, status: 'build', after: first.id, approvedHash: approvalHash(input) });
    await w.settle();
    for (const kind of ['merge', 'revert'] as const) { decide(w, first.id, kind); await w.settle(); }
    decide(w, second.id, 'merge');
    await w.settle();
    expect(w.store.merge(second.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('was undone') });
  });

  test('switching it off while the push is under way does not lose the merge', async () => {
    const { w, id } = await finished();
    const internals = w.store as unknown as { saveMerge(value: unknown): void; saveRepo(value: unknown): void };
    internals.saveRepo({ repo: 'me/pilot', streak: 10, auto: true, hold: null });
    internals.saveMerge({ ...w.store.merge(id)!, status: 'queued', by: 'foundry', mergeSha: 'pushed' });
    w.store.changeRepo('me/pilot', 'auto_off');
    expect(status(w, id)).toBe('queued');
  });

  test('work already agreed to stays put once merging is switched off for the repo', async () => {
    const { w, id } = await finished();
    decide(w, id, 'merge');
    Object.assign(w.config.repos[0]!, { merge: false });
    await w.settle();
    expect(status(w, id)).toBe('queued');
    expect(files(w)).not.toContain('b.txt');
  });

  test('work that fails together with the newest main, or conflicts with it, is not merged', async () => {
    const { w, id } = await finished({ sandbox: new FakeSandbox([addFile('b.txt', 'two')], [passed, broken, passed]) });
    pushToMain(w, { 'c.txt': 'new\n' });
    const head = main(w);
    decide(w, id, 'merge');
    await w.settle();
    expect(w.store.merge(id)).toMatchObject({ status: 'failed', note: expect.stringContaining('nope') });
    expect(main(w)).toBe(head);
    pushToMain(w, { 'b.txt': 'mine\n' });
    decide(w, id, 'merge');
    await w.settle();
    expect(w.store.merge(id)).toMatchObject({ status: 'failed', note: expect.stringContaining('conflicts') });
  });

  test('when main moves during the checks, it starts over and overwrites nothing', async () => {
    const sandbox = new FakeSandbox();
    const { w, id } = await finished({ sandbox });
    const runChecks = sandbox.runChecks.bind(sandbox);
    let raced = false;
    sandbox.runChecks = async job => { if (!raced) { raced = true; pushToMain(w, { 'c.txt': 'mine\n' }); } return runChecks(job); };
    decide(w, id, 'merge');
    await w.settle();
    expect(w.store.merge(id)).toMatchObject({ status: 'queued', note: expect.stringContaining('just changed') });
    w.clock.now += 5 * MINUTE;
    await w.settle();
    expect(status(w, id)).toBe('merged');
    expect(files(w)).toEqual(expect.arrayContaining(['b.txt', 'c.txt']));
  });

  test('a ticket that builds on another waits for it', async () => {
    const w = world({ repo: ON, sandbox: new FakeSandbox([addFile('b.txt', 'two'), addFile('c.txt', 'three')]) });
    const first = w.add();
    const input = { repo: 'me/pilot', title: 'Second', body: 'More', acceptance: ['c'] };
    const second = w.store.addTicket(input, 1);
    (w.store as unknown as { save(ticket: unknown): unknown }).save({ ...second, status: 'build', after: first.id, approvedHash: approvalHash(input) });
    await w.settle();
    expect([first.id, second.id].map(id => w.store.ticket(id).status)).toEqual(['done', 'done']);
    decide(w, second.id, 'merge');
    await w.settle();
    expect(w.store.merge(second.id)).toMatchObject({ status: 'queued', note: expect.stringContaining(`#${first.id}`) });
    decide(w, first.id, 'merge');
    await w.settle();
    w.clock.now += 2 * MINUTE;
    await w.settle();
    expect(status(w, second.id)).toBe('merged');
    expect(files(w)).toEqual(expect.arrayContaining(['b.txt', 'c.txt']));
  });

  test('commits someone added to the branch are never merged unseen', async () => {
    const { w, id } = await finished();
    git(w.remote, 'update-ref', `refs/heads/foundry/ticket-${id}`, main(w));
    decide(w, id, 'merge');
    await w.settle();
    expect(w.store.merge(id)).toMatchObject({ status: 'failed', note: expect.stringContaining('has not seen') });
  });

  test('notices work merged by hand, and a crash right after the push', async () => {
    const { w, id } = await finished();
    git(w.remote, 'update-ref', 'refs/heads/main', w.store.merge(id)!.sha);
    w.clock.now += 6 * MINUTE;
    await w.settle();
    expect(w.store.merge(id)).toMatchObject({ status: 'merged', by: null });

    const other = await finished();
    decide(other.w, other.id, 'merge');
    await other.w.settle();
    const record = other.w.store.merge(other.id)!;
    (other.w.store as unknown as { saveMerge(value: unknown): void }).saveMerge({ ...record, status: 'queued' });
    const head = main(other.w);
    await other.w.settle(other.w.restart());
    expect(other.w.store.merge(other.id)).toMatchObject({ status: 'merged', mergeSha: head });
    expect(main(other.w)).toBe(head);
  });

  test('a decision only counts for the work that was on screen', async () => {
    const { w, id } = await finished();
    expect(() => w.store.decideMerge(id, { kind: 'merge', sha: 'other' }, 1)).toThrow('changed since you looked');
    expect(() => w.store.decideMerge(99, { kind: 'merge', sha: 'other' }, 1)).toThrow();
  });

  test('main checked out in the owner’s own folder is left alone', async () => {
    const { w, id } = await finished();
    git(w.remote, 'config', 'core.bare', 'false');
    git(w.remote, 'config', 'core.worktree', makeRemote().checkout);
    const head = main(w);
    decide(w, id, 'merge');
    await w.settle();
    expect(w.store.merge(id)).toMatchObject({ status: 'failed', note: expect.stringContaining('checked out') });
    expect(main(w)).toBe(head);
  });

  test('stopping Foundry during a merge changes nothing, and it goes on afterwards', async () => {
    const sandbox = new FakeSandbox();
    const { w, id } = await finished({ sandbox });
    decide(w, id, 'merge');
    sandbox.hang = true;
    await w.dispatcher.tick();
    await expect.poll(() => sandbox.checkJobs.length, { timeout: 30_000 }).toBe(2);
    await w.dispatcher.stop();
    expect(status(w, id)).toBe('queued');
    sandbox.hang = false;
    await w.settle(w.restart());
    expect(status(w, id)).toBe('merged');
  });
});

describe('with GitHub checks', () => {
  const repo = { publish: 'github' as const };

  test('waits for the repo’s own checks, and does not merge when they fail', async () => {
    const waiting = await finished({ repo, publisher: github(['passed', 'pending', 'passed']) });
    decide(waiting.w, waiting.id, 'merge');
    await waiting.w.settle();
    // One quick check passed, but others may not have been listed yet.
    expect(status(waiting.w, waiting.id)).toBe('queued');
    waiting.w.clock.now += 4 * MINUTE;
    await waiting.w.settle();
    expect(waiting.w.store.merge(waiting.id)).toMatchObject({ status: 'queued', note: expect.stringContaining('own checks') });
    waiting.w.clock.now += 2 * MINUTE;
    await waiting.w.settle();
    expect(status(waiting.w, waiting.id)).toBe('merged');

    const failing = await finished({ repo, publisher: github(['failed']) });
    decide(failing.w, failing.id, 'merge');
    await failing.w.settle();
    expect(failing.w.store.merge(failing.id)).toMatchObject({ status: 'failed', note: expect.stringContaining('build') });
    expect(files(failing.w)).not.toContain('b.txt');
  });

  test('checks that never finish give up instead of merging', async () => {
    const { w, id } = await finished({ repo, publisher: github(['pending']) });
    decide(w, id, 'merge');
    await w.settle();
    w.clock.now += 3 * 60 * MINUTE;
    await w.settle();
    expect(w.store.merge(id)).toMatchObject({ status: 'failed', note: expect.stringContaining('2 hours') });
  });

  test('a broken main stops the repo until the merge is undone', async () => {
    const { w, id } = await finished({ repo, publisher: github(['passed', 'failed']), sandbox: new FakeSandbox([addFile('b.txt', 'two'), addFile('c.txt', 'three')]) });
    w.clock.now += 4 * MINUTE;
    decide(w, id, 'merge');
    await w.settle();
    expect(status(w, id)).toBe('broken');
    expect(w.store.repoState('me/pilot')).toMatchObject({ streak: 0, auto: false, hold: { ticketId: id } });
    const next = w.add({ title: 'Next' });
    await w.settle();
    expect(w.store.ticket(next.id).status).toBe('build');
    const merge = main(w);
    decide(w, id, 'revert');
    await w.settle();
    expect(status(w, id)).toBe('reverted');
    expect(git(w.remote, 'rev-parse', 'main^1')).toBe(merge);
    expect(files(w)).not.toContain('b.txt');
    expect(w.store.repoState('me/pilot').hold).toBeNull();
    await w.settle();
    expect(w.store.ticket(next.id).status).not.toBe('build');
  });

  test('the owner can also carry on, and a passing main ends the watch', async () => {
    const { w, id } = await finished({ repo, publisher: github(['passed', 'failed']) });
    w.clock.now += 4 * MINUTE;
    decide(w, id, 'merge');
    await w.settle();
    expect(() => w.store.changeRepo('me/pilot', 'carry_on', id + 1)).toThrow('not on hold for that');
    w.store.changeRepo('me/pilot', 'carry_on', id);
    expect(w.store.repoState('me/pilot').hold).toBeNull();

    const fine = await finished({ repo, publisher: github(['passed']) });
    decide(fine.w, fine.id, 'merge');
    await later(fine.w);
    expect(fine.w.store.merge(fine.id)).toMatchObject({ status: 'merged', watching: true });
    await later(fine.w);
    expect(fine.w.store.merge(fine.id)).toMatchObject({ status: 'merged', watching: false });
  });

  test('undoing a merge that is still being watched ends the watch, and one problem never hides another', async () => {
    const { w, id } = await finished({ repo, publisher: github(['passed']), sandbox: new FakeSandbox([addFile('b.txt', 'two'), addFile('c.txt', 'three')]) });
    const other = w.add({ title: 'Other' });
    await w.settle();
    w.clock.now += 4 * MINUTE;
    for (const each of [id, other.id]) { decide(w, each, 'merge'); await w.settle(); }
    for (const each of [id, other.id]) w.store.applyMerge(w.store.merge(each)!, { kind: 'main_broken', note: `after ${each}` }, w.clock.now);
    decide(w, other.id, 'revert');
    await w.settle();
    expect(w.store.merge(other.id)).toMatchObject({ status: 'reverted', watching: false });
    expect(w.store.repoState('me/pilot').hold).toMatchObject({ ticketId: id });
    w.store.changeRepo('me/pilot', 'carry_on', id);
    expect(status(w, id)).toBe('merged');
  });

  test('a merge that later work built on cannot be undone automatically, and says so', async () => {
    const { w, id } = await finished();
    decide(w, id, 'merge');
    await w.settle();
    pushToMain(w, { 'b.txt': 'changed by hand\n' });
    decide(w, id, 'revert');
    await w.settle();
    expect(w.store.merge(id)).toMatchObject({ status: 'merged', note: expect.stringContaining('cannot be undone') });
    expect(files(w)).toContain('b.txt');
  });
});

test('a reviewer’s concern reaches the verdict', async () => {
  const w = world({ repo: ON });
  const outcome = reviewed();
  w.claude.reviews = [outcome.kind === 'ok' ? { ...outcome, output: { ...outcome.output, risk: 'It changes prices.' } } : outcome];
  const { id } = w.add();
  await w.settle();
  expect(w.store.merge(id)!.reasons).toEqual(['The reviewer says you should look: It changes prices.']);
});
