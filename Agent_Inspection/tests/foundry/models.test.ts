import { describe, expect, test } from 'vitest';
import { ConfigError, parseConfig } from '../../daemon/foundry/config.ts';
import { buildLevel, modelFor, reviewLevel, shouldUseOwnChoice } from '../../daemon/foundry/models.ts';
import { approvalHash, type Difficulty } from '../../daemon/foundry/pipeline.ts';
import { restFor } from '../../daemon/foundry/quota.ts';
import { parseTicket } from '../../daemon/foundry/ticketFile.ts';
import type { AgentOutcome } from '../../daemon/foundry/vendors/types.ts';
import { FakeSandbox, FakeVendor, addFile, done } from './helpers.ts';
import { NOTHING, world } from './world.ts';

const error = (message: string): AgentOutcome => ({ kind: 'error', message });
const REFUSED = error("The 'gpt-6-luna' model is not supported when using Codex with a ChatGPT account.");

function start(options: Parameters<typeof world>[0], difficulty: Difficulty) {
  const w = world(options);
  const input = { repo: 'me/pilot', title: 'Add b', body: 'Add b.txt', acceptance: ['b.txt exists'] };
  const { id } = w.store.addTicket({ ...input, difficulty }, w.clock.now);
  w.store.applyEvent(id, { kind: 'approve', hash: approvalHash(input) }, w.clock.now);
  return { ...w, id };
}

describe('which model does the work', () => {
  test('follows the difficulty, and steps up with every repair', () => {
    expect([buildLevel({ difficulty: 'simple', repairs: 0 }), buildLevel({ difficulty: 'simple', repairs: 1 }), buildLevel({ difficulty: 'simple', repairs: 2 })]).toEqual(['simple', 'normal', 'hard']);
    expect([buildLevel({ difficulty: null, repairs: 0 }), buildLevel({ difficulty: 'hard', repairs: 2 })]).toEqual(['normal', 'hard']);
    expect((['simple', 'normal', 'hard', null] as const).map(difficulty => reviewLevel({ difficulty }))).toEqual(['normal', 'normal', 'hard', 'normal']);
  });

  test('can be set in config.yml, for everything or per difficulty', () => {
    const models = (yaml: string) => parseConfig(`models: ${yaml}`, 'config.yml');
    const all = (config: ReturnType<typeof models>) => (['simple', 'normal', 'hard'] as const).map(level => modelFor(config, 'codex', level));
    expect(all(models('{}'))).toEqual(['gpt-6-luna', undefined, 'gpt-6.2-astra']);
    expect(all(models('{ codex: mine }'))).toEqual(['mine', 'mine', 'mine']);
    expect(all(models('{ codex: { hard: big, simple: default } }'))).toEqual([undefined, undefined, 'big']);
    expect(() => models('{ codex: { easy: x } }')).toThrow(ConfigError);
    expect(() => models('{ codex: "--flag" }')).toThrow(ConfigError);
  });

  test('a cheap model builds a simple ticket, the everyday one reviews it, and both are on record', async () => {
    const w = start({}, 'simple');
    await w.settle();
    expect([w.codex.models.at(-1), w.claude.models.at(-1)]).toEqual(['gpt-6-luna', undefined]);
    expect(w.store.runs(w.id).map(run => [run.stage, run.model])).toEqual([['build', 'gpt-6-luna'], ['check', null], ['review', null], ['publish', null]]);
  });

  test('the strongest models build and review a hard one', async () => {
    const w = start({}, 'hard');
    await w.settle();
    expect([w.codex.models.at(-1), w.claude.models.at(-1)]).toEqual(['gpt-6.2-astra', 'opus']);
  });

  test('a repair gets a stronger model', async () => {
    const sandbox = new FakeSandbox([addFile('b.txt', 'two'), addFile('c.txt', 'x')], [[{ name: 'test', ok: false, output: 'no' }], [{ name: 'test', ok: true, output: '' }]]);
    const w = start({ sandbox }, 'simple');
    await w.settle();
    expect(w.store.runs(w.id).filter(run => run.stage === 'build').map(run => run.model)).toEqual(['gpt-6-luna', null]);
  });
});

describe('a model the plan does not include', () => {
  test.each([['is refused', REFUSED], ['has no quota left', { kind: 'limit', until: null, message: 'You have hit your Opus limit' } as const]])('%s: the agent\'s own choice takes over', async (_name, outcome) => {
    const w = start({ codex: new FakeVendor('codex', [outcome, done()]), sandbox: new FakeSandbox([NOTHING, addFile('b.txt', 'two')]) }, 'simple');
    await w.settle();
    expect(w.store.ticket(w.id)).toMatchObject({ status: 'done', failures: 0 });
    expect(w.store.runs(w.id)[0]).toMatchObject({ status: 'ok', model: null });
    expect(w.store.vendorBlocks(w.clock.now)).toEqual([]);
  });

  test('does not get a second try once the plan is too full', async () => {
    const codex = new FakeVendor('codex', [{ kind: 'limit', until: null, message: 'limit' }, done()]);
    codex.planLimits = [{ window: 'five_hour', label: '5-hour', usedPercent: 85, resetsAt: 9_000_000, observedAt: 1, source: 'codex' }];
    const w = start({ codex, sandbox: new FakeSandbox([NOTHING]) }, 'hard');
    await w.dispatcher.tick();
    await w.dispatcher.idle();
    expect(codex.models.filter(model => model === undefined)).toHaveLength(0);
    expect(w.store.vendorBlocks(w.clock.now)).toMatchObject([{ vendor: 'codex', until: 9_000_000 }]);
  });

  test('is told apart from other trouble', () => {
    expect(shouldUseOwnChoice('x', REFUSED)).toBe(true);
    for (const message of ["There's an issue with the selected model (opus). It may not exist or you may not have access to it.", 'The model `x` does not exist', 'Unknown model: x', "The 'x' model requires a newer version of Codex."]) expect(shouldUseOwnChoice('x', error(message))).toBe(true);
    for (const message of ['it did not finish within 45 minutes.', 'The agent did not return its result in the expected form.', 'network error']) expect(shouldUseOwnChoice('x', error(message))).toBe(false);
    expect(shouldUseOwnChoice(undefined, REFUSED)).toBe(false);
  });

  test('a limit on one model does not rest the whole agent', () => {
    const limit = (window: string) => ({ window, label: window, usedPercent: 99, resetsAt: 50, observedAt: 1, source: 'claude-sdk' }) as const;
    const levels = { stopAtPercent: 70, stopAtWeeklyPercent: 90 };
    expect(restFor([limit('seven_day_opus')], levels, 1)).toBeNull();
    expect(restFor([limit('seven_day')], levels, 1)).not.toBeNull();
  });
});

test('a ticket can say how hard it is, and need not', () => {
  const ticket = { repo: 'me/a', title: 'Add b', body: 'x', acceptance: ['y'] };
  expect(parseTicket(ticket, 't').difficulty).toBeNull();
  expect(parseTicket({ ...ticket, difficulty: 'hard' }, 't').difficulty).toBe('hard');
  expect(() => parseTicket({ ...ticket, difficulty: 'extreme' }, 't')).toThrow();
});
