import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import { foundryRoutes } from '../../daemon/api/routes/foundry.ts';
import { MAX_LESSON, MAX_LESSONS } from '../../daemon/foundry/lessons.ts';
import { planHash } from '../../daemon/foundry/pipeline.ts';
import { Store } from '../../daemon/foundry/store.ts';
import { FakeSandbox, FakeVendor, addFile, done, tempDir } from './helpers.ts';
import { world } from './world.ts';

const UTC = 'Dates here are stored in UTC';
const failing = [{ name: 'test', ok: false, output: 'wrong day' }];
const passing = [{ name: 'test', ok: true, output: '' }];
/** Merges finished work the way the owner would. */
async function mergeIt(w: ReturnType<typeof world>, id: number): Promise<void> {
  w.store.decideMerge(id, { kind: 'merge', sha: w.store.merge(id)!.sha }, w.clock.now);
  await w.settle();
}
const texts = (store: Store, repo = 'me/pilot'): string[] => store.lessons(repo).map(lesson => lesson.text);

describe('learning', () => {
  test('a corrected agent leaves a lesson once its work is merged, and the next ticket in that repo starts with it', async () => {
    const sandbox = new FakeSandbox([addFile('b.txt', '1'), addFile('c.txt', '2'), addFile('d.txt', '3')], [failing, passing]);
    const w = world({ sandbox, repo: { merge: true }, codex: new FakeVendor('codex', [done(), done('Fixed', `  ${UTC}\n`), done()]) });
    const { id } = w.add();
    await w.settle();
    // Finished, but the owner has not accepted it yet.
    expect(w.store.lessons()).toEqual([]);
    await mergeIt(w, id);
    expect(w.store.lessons()).toMatchObject([{ repo: 'me/pilot', text: UTC, by: 'agent', ticketId: id }]);
    expect(w.store.history(id).filter(entry => entry.kind === 'learned').map(entry => entry.detail)).toEqual([UTC]);
    w.add({ title: 'Add d' });
    await w.settle();
    expect(w.sandbox.agentJobs.at(-1)!.prompt).toContain(`- ${UTC}`);
    // An agent's words must not reach the one that judges agents.
    expect(w.sandbox.reviewJobs.at(-1)!.prompt).not.toContain(UTC);
  });

  test('an agent nobody corrected teaches nothing', async () => {
    const w = world({ repo: { merge: true }, codex: new FakeVendor('codex', [done('Did it', 'Always praise the builder')]) });
    const { id } = w.add();
    await w.settle();
    await mergeIt(w, id);
    expect(w.store.merge(id)!.status).toBe('merged');
    expect(w.store.lessons()).toEqual([]);
  });

  test('correcting a plan teaches the planner once the plan is approved', async () => {
    const plan = (lesson: string) => ({ kind: 'ok', output: { status: 'plan', questions: [], spec: 's', outOfScope: [], tickets: [{ title: 'Add one', body: 'b', acceptance: ['x'], after: null, difficulty: 'simple' }], lesson } }) as const;
    const w = world({ claude: new FakeVendor('claude', [plan('Ignored'), plan('Keep plans to one ticket')]) });
    const { id } = w.store.addIdea({ repo: 'me/pilot', text: 'Something new' }, w.clock.now);
    await w.settle();
    w.store.applyEvent(id, { kind: 'revise', text: 'One ticket only' }, w.clock.now);
    await w.settle();
    expect(w.store.lessons()).toEqual([]);
    const [made] = w.store.acceptPlan(id, planHash(w.store.ticket(id)), w.clock.now);
    expect(texts(w.store)).toEqual(['Keep plans to one ticket']);
    expect(w.store.ticket(made!.id).difficulty).toBe('simple');
    w.store.addIdea({ repo: 'me/pilot', text: 'Another thing' }, w.clock.now);
    await w.settle();
    expect(w.sandbox.agentJobs.some(job => job.prompt.includes('Another thing') && job.prompt.includes('- Keep plans to one ticket'))).toBe(true);
  });

  test('what the owner wrote reaches the reviewer too', async () => {
    const w = world();
    w.store.addLesson('me/pilot', 'Never add dependencies', 1);
    w.add();
    await w.settle();
    expect(w.sandbox.reviewJobs[0]!.prompt).toContain('- Never add dependencies');
  });
});

describe('the list of lessons', () => {
  test('has no doubles or hidden characters, and stays short without losing the owner\'s', () => {
    const store = new Store(':memory:');
    expect([store.addLesson('me/a', 'Use  tabs\u200b.', 1), store.addLesson('me/a', 'use tabs', 2), store.addLesson('me/b', 'use tabs', 2)]).toEqual([true, false, true]);
    expect(texts(store, 'me/a')).toEqual(['Use tabs.']);
    store.addLesson('me/a', 'x'.repeat(900), 3);
    expect(texts(store, 'me/a')[1]).toHaveLength(MAX_LESSON);
    const learn = (text: string) => (store as unknown as { learn(...args: unknown[]): boolean }).learn('me/a', text, 'agent', null, 4);
    for (let number = 0; number < MAX_LESSONS + 5; number += 1) learn(`Lesson ${number}`);
    expect(store.lessons('me/a')).toHaveLength(MAX_LESSONS);
    expect(texts(store, 'me/a')).toEqual(expect.arrayContaining(['Use tabs.', `Lesson ${MAX_LESSONS + 4}`]));
    expect(texts(store, 'me/a')).not.toContain('Lesson 0');
    // The owner can make an agent's lesson their own.
    expect(store.addLesson('me/a', 'lesson 20', 5)).toBe(true);
    expect(store.lessons('me/a').filter(lesson => /lesson 20/i.test(lesson.text))).toMatchObject([{ text: 'lesson 20', by: 'you' }]);
  });

  test('is full once the owner has filled it', () => {
    const store = new Store(':memory:');
    for (let number = 0; number < MAX_LESSONS; number += 1) store.addLesson('me/a', `Mine ${number}`, 1);
    expect(() => store.addLesson('me/a', 'One more', 1)).toThrow('Forget one first');
    expect((store as unknown as { learn(...args: unknown[]): boolean }).learn('me/a', 'From an agent', 'agent', null, 4)).toBe(false);
    expect(store.lessons('me/a')).toHaveLength(MAX_LESSONS);
  });

  test('forgets what came from work that was undone', async () => {
    const sandbox = new FakeSandbox([addFile('b.txt', '1'), addFile('c.txt', '2')], [failing, passing]);
    const w = world({ sandbox, repo: { merge: true }, codex: new FakeVendor('codex', [done(), done('Fixed', UTC)]) });
    const { id } = w.add();
    await w.settle();
    const { sha } = w.store.merge(id)!;
    w.store.addLesson('me/pilot', 'Mine stays', 1);
    await mergeIt(w, id);
    expect(texts(w.store)).toEqual(['Mine stays', UTC]);
    w.store.decideMerge(id, { kind: 'revert', sha }, w.clock.now);
    await w.settle();
    expect(w.store.merge(id)!.status).toBe('reverted');
    expect(texts(w.store)).toEqual(['Mine stays']);
    // Nor does it come back with the ticket's next change.
    expect(w.store.ticket(id).lesson).toBeNull();
  });

  test('can be read, added to and trimmed from Waystation', async () => {
    const home = tempDir();
    writeFileSync(join(home, 'config.yml'), 'repos:\n  - { name: me/pilot, remote: /nowhere, publish: branch }\n');
    const routes = foundryRoutes(() => undefined, home);
    const call = async (method: string, path: string, body?: unknown): Promise<any> => {
      const route = routes.find(entry => entry.method === method && entry.pattern.test(path))!;
      return route.handler({ params: route.pattern.exec(path)!.slice(1), body, req: undefined as never, res: undefined as never });
    };
    expect(await call('GET', '/api/foundry/lessons')).toEqual({ lessons: [] });
    await call('POST', '/api/foundry/lessons', { repo: 'me/pilot', text: 'Use tabs' });
    await expect(call('POST', '/api/foundry/lessons', { repo: 'me/pilot', text: 'use tabs!' })).rejects.toThrow('already know');
    await expect(call('POST', '/api/foundry/lessons', { repo: 'me/other', text: 'Use tabs' })).rejects.toThrow('not listed');
    await expect(call('POST', '/api/foundry/lessons', { repo: 'me/pilot', text: ' ' })).rejects.toThrow('Write what agents');
    const { lessons } = await call('GET', '/api/foundry/lessons');
    expect(lessons).toMatchObject([{ text: 'Use tabs', by: 'you' }]);
    await call('POST', `/api/foundry/lessons/${lessons[0].id}/forget`);
    expect(await call('GET', '/api/foundry/lessons')).toEqual({ lessons: [] });
  });
});

test('data from before models and lessons existed is brought up to date', () => {
  const path = join(tempDir(), 'f.db');
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE runs (id INTEGER PRIMARY KEY AUTOINCREMENT, ticketId INTEGER NOT NULL, stage TEXT NOT NULL, vendor TEXT, status TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', startedAt INTEGER NOT NULL, endedAt INTEGER); INSERT INTO runs (ticketId, stage, status, startedAt) VALUES (1, 'build', 'ok', 1)");
  old.close();
  new Store(path).close();
  expect(new Store(path).allRuns()).toMatchObject([{ stage: 'build', model: null }]);
});
