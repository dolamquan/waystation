import { describe, expect, test } from 'vitest';
import { REFINE_OUTPUT, refinerPrompt } from '../../daemon/foundry/refine.ts';
import { planHash } from '../../daemon/foundry/pipeline.ts';
import { FakeSandbox, FakeVendor, addFile, done, git } from './helpers.ts';
import { world } from './world.ts';

const text = 'Titles as URLs\nTurn post titles into URL slugs.';
const step = (title: string, after: number | null = null) => ({ title, body: `${title} please`, acceptance: ['It works'], after, difficulty: 'normal' });
const reply = (over: object = {}) => ({ kind: 'ok', output: { status: 'plan', questions: [], spec: 'A slug helper', outOfScope: ['Emoji'], tickets: [step('Add one'), step('Add two', 1)], lesson: '', ...over } }) as const;
const asking = reply({ status: 'questions', questions: [{ text: 'Keep accents?', options: ['Yes', 'No'], recommendation: 'No' }], spec: '', tickets: [] });

describe.concurrent('an idea', () => {
  test('is asked about, planned, changed, approved once, and then built without any more input', async () => {
    const claude = new FakeVendor('claude', [asking, reply({ tickets: [step('Too big')] }), reply()]);
    const w = world({ claude, sandbox: new FakeSandbox([addFile('junk.txt', 'x'), addFile('junk.txt', 'x'), addFile('junk.txt', 'x'), addFile('one.txt', '1'), addFile('two.txt', '2')]) });
    const { id } = w.store.addIdea({ repo: 'me/pilot', text }, w.clock.now);
    await w.settle();
    expect(w.store.ticket(id)).toMatchObject({ kind: 'idea', title: 'Titles as URLs', status: 'needs_answer', questions: [{ text: 'Keep accents?' }] });

    w.store.applyEvent(id, { kind: 'answers', texts: ['No'] }, w.clock.now);
    await w.settle();
    expect(w.sandbox.agentJobs[1]!.prompt).toMatch(/Keep accents\?\n  Answer: No/);
    expect(w.store.ticket(id)).toMatchObject({ status: 'proposed', plan: { tickets: [{ title: 'Too big' }] } });

    w.store.applyEvent(id, { kind: 'revise', text: 'Split it in two' }, w.clock.now);
    await w.settle();
    expect(w.sandbox.agentJobs[2]!.prompt).toContain('Split it in two');
    expect(w.sandbox.agentJobs[2]!.prompt).toContain('Too big');
    // Nothing is built, and nothing the refiner wrote is kept, before the owner approves.
    expect(git(w.remote, 'branch', '--list', 'foundry/*')).toBe('');

    const [one, two] = w.store.acceptPlan(id, planHash(w.store.ticket(id)), w.clock.now);
    await w.settle();
    expect(w.store.ticket(id).status).toBe('done');
    expect(w.store.ticket(two!.id)).toMatchObject({ status: 'done', parent: id, after: one!.id });
    // The second starts from the first, though nobody has merged it.
    expect(git(w.remote, 'ls-tree', '--name-only', `foundry/ticket-${two!.id}`).split('\n')).toEqual(['.foundry.yml', 'a.txt', 'one.txt', 'two.txt']);
    expect(git(w.remote, 'rev-parse', `foundry/ticket-${two!.id}~1`)).toBe(git(w.remote, 'rev-parse', `foundry/ticket-${one!.id}`));
    expect(w.store.history(id).map(entry => entry.kind)).toEqual(['added', 'started', 'asked', 'answers', 'started', 'proposed', 'revise', 'started', 'proposed', 'accept']);
  });

  test('a ticket cannot loosen the checks of the ones that build on it', async () => {
    const loosened = Buffer.from('diff --git a/.foundry.yml b/.foundry.yml\n--- a/.foundry.yml\n+++ b/.foundry.yml\n@@ -1,3 +1,3 @@\n setup: npm ci\n checks:\n-  - { name: test, run: npm test }\n+  - { name: test, run: "true" }\n');
    const w = world({ claude: new FakeVendor('claude', [reply()]), sandbox: new FakeSandbox([Buffer.alloc(0), loosened, addFile('two.txt', '2')]) });
    const { id } = w.store.addIdea({ repo: 'me/pilot', text }, w.clock.now);
    await w.settle();
    w.store.acceptPlan(id, planHash(w.store.ticket(id)), w.clock.now);
    await w.settle();
    expect(w.sandbox.checkJobs.map(job => job.rules.checks[0]!.run)).toEqual(['npm test', 'npm test']);
  });

  test('work waits for a ticket it builds on that got stuck, while other work goes on', async () => {
    const w = world({ claude: new FakeVendor('claude', [reply({ tickets: [step('Add one'), step('Add two', 1), step('Add three')] })]), sandbox: new FakeSandbox([Buffer.alloc(0), addFile('one.txt', '1'), addFile('three.txt', '3')]) });
    const { id } = w.store.addIdea({ repo: 'me/pilot', text }, w.clock.now);
    await w.settle();
    const [one, two, three] = w.store.acceptPlan(id, planHash(w.store.ticket(id)), w.clock.now);
    w.store.applyEvent(one!.id, { kind: 'stop' }, w.clock.now);
    await w.settle();
    expect([one, two, three].map(ticket => w.store.ticket(ticket!.id).status)).toEqual(['stopped', 'build', 'done']);
  });

  test('Claude plans and Codex builds; either stands in when the other is out', async () => {
    const w = world({ claude: new FakeVendor('claude', [reply()]), codex: new FakeVendor('codex', [done()]) });
    w.store.addIdea({ repo: 'me/pilot', text }, w.clock.now);
    w.add();
    await w.settle();
    expect([w.store.runs(1)[0]!.vendor, w.store.runs(2)[0]!.vendor]).toEqual(['claude', 'codex']);
    const alone = world({ codex: new FakeVendor('codex', [reply()]), claude: Object.assign(new FakeVendor('claude'), { signedIn: false }) });
    alone.store.addIdea({ repo: 'me/pilot', text }, alone.clock.now);
    await alone.settle();
    expect(alone.store.ticket(1).status).toBe('proposed');
    expect(alone.store.runs(1)[0]!.vendor).toBe('codex');
  });

  test('a stale plan or a partly answered set of questions is refused', async () => {
    const w = world({ claude: new FakeVendor('claude', [asking, reply()]) });
    const { id } = w.store.addIdea({ repo: 'me/pilot', text }, w.clock.now);
    await w.settle();
    expect(() => w.store.applyEvent(id, { kind: 'answers', texts: [] }, 1)).toThrow('Answer every question');
    expect(() => w.store.applyEvent(id, { kind: 'answer', text: 'x' }, 1)).toThrow('Answer every question');
    w.store.applyEvent(id, { kind: 'answers', texts: ['No'] }, 1);
    await w.settle();
    expect(() => w.store.acceptPlan(id, 'old', 1)).toThrow('changed since you read it');
    expect(w.store.tickets()).toHaveLength(1);
  });

  test('can be stopped and picked up again', async () => {
    const w = world({ claude: new FakeVendor('claude', [reply()]) });
    const { id } = w.store.addIdea({ repo: 'me/pilot', text }, w.clock.now);
    w.store.applyEvent(id, { kind: 'stop' }, 1);
    await w.settle();
    expect(w.store.runs(id)).toEqual([]);
    expect(w.store.applyEvent(id, { kind: 'retry' }, 1).status).toBe('refine');
  });
});

describe('the refiner', () => {
  test.each([
    ['no tickets', { tickets: [] }], ['too many tickets', { tickets: Array.from({ length: 9 }, () => step('Add one')) }],
    ['a ticket that needs a later one', { tickets: [step('Add one', 2), step('Add two')] }], ['a ticket that needs itself', { tickets: [step('Add one', 1)] }],
    ['a ticket nobody can check', { tickets: [{ ...step('Add one'), acceptance: [] }] }], ['no question', { status: 'questions' }], ['another shape', { status: 'maybe' }],
  ])('cannot hand in %s', (_name, over) => {
    expect(REFINE_OUTPUT.read(reply(over).output).kind).toBe('error');
  });

  test('is told the idea and nothing about checks it cannot run', () => {
    expect(refinerPrompt({ ...world().store.addIdea({ repo: 'me/pilot', text }, 1) })).toContain('Turn post titles into URL slugs.');
  });
});
