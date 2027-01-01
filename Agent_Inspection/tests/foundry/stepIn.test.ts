import { describe, expect, test } from 'vitest';
import { addFile, FakeSandbox, git, makeRemote, writeFiles } from './helpers.ts';
import { world, type World } from './world.ts';

const branch = (id: number): string => `foundry/ticket-${id}`;
const files = (w: World, id: number): string[] => git(w.remote, 'ls-tree', '--name-only', branch(id)).split('\n');

/** Does what the owner would do in their own copy of the repo. */
function byHand(w: World, id: number, changes: Record<string, string>, mergeMain = false): void {
  const { checkout } = makeRemote();
  git(checkout, 'fetch', '-q', w.remote, `+refs/heads/*:refs/remotes/o/*`);
  git(checkout, 'switch', '-qc', 'work', `o/${branch(id)}`);
  if (mergeMain) git(checkout, 'merge', '-q', '--no-edit', 'o/main');
  writeFiles(checkout, changes);
  git(checkout, 'add', '-A');
  git(checkout, 'commit', '-qm', 'by hand');
  git(checkout, 'push', '-q', w.remote, `HEAD:${branch(id)}`);
}

describe('correcting an agent', () => {
  test('while it works: its work so far is kept, and the next one gets the note', async () => {
    const sandbox = new FakeSandbox([addFile('half.txt', 'half'), addFile('rest.txt', 'rest')]);
    const w = world({ sandbox });
    const { id } = w.add();
    sandbox.busy = true;
    await w.dispatcher.tick();
    await expect.poll(() => sandbox.agentJobs.length, { timeout: 30_000 }).toBe(1);
    w.store.applyEvent(id, { kind: 'steer', text: 'Use the existing client' }, w.clock.now);
    w.store.applyEvent(id, { kind: 'steer', text: 'And keep it short' }, w.clock.now);
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'done', failures: 0 });
    expect(sandbox.agentJobs).toHaveLength(2);
    expect(sandbox.agentJobs[1]!.prompt).toContain('Use the existing client');
    expect(files(w, id)).toEqual(expect.arrayContaining(['half.txt', 'rest.txt']));
    expect(w.store.runs(id).find(run => run.stage === 'build')).toMatchObject({ status: 'cancelled', detail: expect.stringContaining('work so far was kept') });
  });

  test('after it finished: the same branch is updated', async () => {
    const w = world({ sandbox: new FakeSandbox([addFile('b.txt', 'two'), addFile('c.txt', 'three')]) });
    const { id } = w.add();
    await w.settle();
    w.store.applyEvent(id, { kind: 'steer', text: 'Add c too' }, w.clock.now);
    await w.settle();
    expect(w.store.ticket(id).status).toBe('done');
    expect(files(w, id)).toEqual(expect.arrayContaining(['b.txt', 'c.txt']));
  });

  test('forgets the verdict, and undone work can be corrected but not taken over', async () => {
    const w = world({ repo: { merge: true }, sandbox: new FakeSandbox([addFile('b.txt', 'two'), addFile('c.txt', 'three')]) });
    const { id } = w.add();
    await w.settle();
    for (const kind of ['merge', 'revert'] as const) { w.store.decideMerge(id, { kind, sha: w.store.merge(id)!.sha }, 1); await w.settle(); }
    expect(w.store.merge(id)!.status).toBe('reverted');
    expect(() => w.store.applyEvent(id, { kind: 'take_over' }, 1)).toThrow('was undone');
    w.store.applyEvent(id, { kind: 'steer', text: 'Fix it' }, 1);
    expect(w.store.merge(id)).toBeNull();
    await w.settle();
    w.store.decideMerge(id, { kind: 'merge', sha: w.store.merge(id)!.sha }, 1);
    await w.settle();
    // Everything is back, not only what the correction added.
    expect(git(w.remote, 'ls-tree', '--name-only', 'main').split('\n')).toEqual(expect.arrayContaining(['b.txt', 'c.txt']));
  });

  test('not once it is merged, and not before it is approved', async () => {
    const w = world({ repo: { merge: true } });
    const { id } = w.add();
    await w.settle();
    w.store.decideMerge(id, { kind: 'merge', sha: w.store.merge(id)!.sha }, 1);
    expect(() => w.store.applyEvent(id, { kind: 'steer', text: 'x' }, 1)).toThrow('Add a new ticket');
    expect(() => w.store.applyEvent(id, { kind: 'take_over' }, 1)).toThrow('Add a new ticket');
    const draft = w.store.addTicket({ repo: 'me/pilot', title: 'Draft', body: 'b', acceptance: ['a'] }, 1);
    expect(() => w.store.applyEvent(draft.id, { kind: 'steer', text: 'x' }, 1)).toThrow();
    w.store.applyEvent(draft.id, { kind: 'stop' }, 1);
    expect(() => w.store.applyEvent(draft.id, { kind: 'steer', text: 'x' }, 1)).toThrow('not approved');
  });
});

describe('taking over and handing back', () => {
  test('the owner’s work is checked, reviewed and published like an agent’s', async () => {
    const sandbox = new FakeSandbox([addFile('half.txt', 'half')]);
    const w = world({ sandbox });
    const { id } = w.add();
    sandbox.busy = true;
    await w.dispatcher.tick();
    await expect.poll(() => sandbox.agentJobs.length, { timeout: 30_000 }).toBe(1);
    w.store.applyEvent(id, { kind: 'take_over' }, w.clock.now);
    await w.settle();
    expect(w.store.ticket(id).status).toBe('yours');
    expect(files(w, id)).toContain('half.txt');

    byHand(w, id, { 'mine.txt': 'mine\n' });
    w.store.applyEvent(id, { kind: 'hand_back' }, w.clock.now);
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'done', authors: ['codex', 'you'] });
    expect(sandbox.checkJobs).toHaveLength(1);
    expect(sandbox.reviewJobs).toHaveLength(1);
    expect(files(w, id)).toEqual(expect.arrayContaining(['half.txt', 'mine.txt']));
  });

  test('commits already on the branch are never stranded', async () => {
    const w = world();
    const { id } = w.add();
    await w.settle();
    w.store.applyEvent(id, { kind: 'take_over' }, 1);
    await w.settle();
    byHand(w, id, { 'mine.txt': 'mine\n' });
    w.store.applyEvent(id, { kind: 'stop' }, 1);
    w.store.applyEvent(id, { kind: 'take_over' }, 1);
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'yours', reason: expect.stringContaining('commits of yours') });
    w.store.applyEvent(id, { kind: 'hand_back' }, 1);
    await w.settle();
    expect(w.store.ticket(id).status).toBe('done');
    expect(files(w, id)).toEqual(expect.arrayContaining(['b.txt', 'mine.txt']));
  });

  test('from a stopped ticket, with nothing done yet', async () => {
    const w = world();
    const { id } = w.add();
    w.store.applyEvent(id, { kind: 'stop' }, 1);
    w.store.applyEvent(id, { kind: 'take_over' }, 1);
    await w.settle();
    expect(w.store.ticket(id).status).toBe('yours');
    w.store.applyEvent(id, { kind: 'hand_back' }, 1);
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ status: 'yours', reason: expect.stringContaining('no changes yet') });

    byHand(w, id, { 'mine.txt': 'mine\n' });
    w.store.applyEvent(id, { kind: 'hand_back' }, 1);
    await w.settle();
    const ticket = w.store.ticket(id);
    expect(ticket).toMatchObject({ status: 'done', authors: ['you'], review: { sha: ticket.candidate } });
    expect(ticket.candidate).toBe(git(w.remote, 'rev-parse', branch(id)));
    expect(w.sandbox.reviewJobs).toHaveLength(1);
    expect(w.sandbox.agentJobs).toHaveLength(0);
  });

  test('bringing in a newer main does not count as the ticket’s own work', async () => {
    const w = world();
    const { id } = w.add();
    await w.settle();
    w.store.applyEvent(id, { kind: 'take_over' }, 1);
    await w.settle();
    const { checkout } = makeRemote();
    git(checkout, 'fetch', '-q', w.remote, 'main');
    writeFiles(checkout, { 'elsewhere.txt': 'x\n' });
    git(checkout, 'add', '-A');
    git(checkout, 'commit', '-qm', 'elsewhere');
    git(checkout, 'push', '-q', w.remote, 'HEAD:main');
    byHand(w, id, { 'mine.txt': 'mine\n' }, true);
    w.store.applyEvent(id, { kind: 'hand_back' }, 1);
    await w.settle();
    const { status, base } = w.store.ticket(id);
    expect(status).toBe('done');
    expect(base).toBe(git(w.remote, 'rev-parse', 'main'));
  });
});
