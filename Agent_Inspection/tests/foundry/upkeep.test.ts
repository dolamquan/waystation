import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { loadConfig, type Config } from '../../daemon/foundry/config.ts';
import { Store } from '../../daemon/foundry/store.ts';
import { Upkeep, backupRoot } from '../../daemon/foundry/upkeep.ts';
import { tempDir, testConfig } from './helpers.ts';

const DAY = 24 * 60 * 60_000;
const URL_WITH_KEY = 'https://hc.example/secret-key';

function setup(upkeep: Partial<Config['upkeep']> = {}) {
  const plain = testConfig('/nowhere');
  const config = { ...plain, upkeep: { ...plain.upkeep, ...upkeep } };
  writeFileSync(join(config.home, 'config.yml'), 'repos: []\n');
  mkdirSync(join(config.home, 'secrets'));
  writeFileSync(join(config.home, 'secrets', 'claude-token'), 'hidden');
  const store = new Store(join(config.home, 'foundry.db'));
  store.addTicket({ repo: 'me/pilot', title: 'Kept', body: 'b', acceptance: ['a'] }, 1);
  const clock = { now: Date.parse('2026-05-10T12:00:00'), tick: 0 };
  clock.tick = clock.now;
  const logs: string[] = [];
  const calls: string[] = [];
  const answer = { status: 200 };
  const job = new Upkeep({
    config: () => config, store, log: (message, fields) => { logs.push(`${message} ${JSON.stringify(fields ?? {})}`); }, now: () => clock.now, lastTickAt: () => clock.tick,
    fetch: async url => { calls.push(url); if (!answer.status) throw new Error(`could not reach ${url}`); return new Response(null, { status: answer.status }); },
  });
  return { config, clock, logs, calls, answer, job };
}

test('backs up once a day, keeps the newest, and never copies logins', async () => {
  const { config, clock, logs, job } = setup();
  await job.round();
  await job.round();
  expect(logs.filter(line => line.startsWith('backed up'))).toHaveLength(1);
  writeFileSync(join(backupRoot(config), 'mine.txt'), 'the owner’s own file');
  for (let day = 0; day < 3; day += 1) { clock.now += DAY; await job.round(); }
  expect(readdirSync(backupRoot(config)).sort()).toEqual(['foundry-2026-05-12', 'foundry-2026-05-13', 'mine.txt']);
  const copy = join(backupRoot(config), 'foundry-2026-05-13');
  expect(readdirSync(copy).sort()).toEqual(['config.yml', 'foundry.db']);
  expect(new Store(join(copy, 'foundry.db')).ticket(1).title).toBe('Kept');
});

test('a backup that fails is reported once and stops nothing', async () => {
  const blocked = join(tempDir(), 'file');
  writeFileSync(blocked, '');
  const { logs, job, calls } = setup({ backupDir: blocked, heartbeatUrl: URL_WITH_KEY });
  await job.round();
  await job.round();
  expect(logs.filter(line => line.startsWith('the backup failed'))).toHaveLength(1);
  expect(calls).toEqual([URL_WITH_KEY]);
});

test('sends a sign of life every 5 minutes, but not while the dispatcher hangs', async () => {
  const { clock, calls, answer, logs, job } = setup({ heartbeatUrl: URL_WITH_KEY });
  await job.round();
  await job.round();
  expect(calls).toHaveLength(1);
  clock.now += 6 * 60_000;
  await job.round();
  expect(calls).toHaveLength(1);
  clock.tick = clock.now;
  answer.status = 0;
  await job.round();
  expect(calls).toHaveLength(2);
  expect(logs.at(-1)).toContain('the heartbeat did not arrive');
  expect(logs.join()).not.toContain('secret-key');
});

test('the address must be https, and the settings have defaults', () => {
  const home = tempDir();
  writeFileSync(join(home, 'config.yml'), 'repos: []\n');
  expect(loadConfig(home).upkeep).toEqual({ summaryHour: 8, keepBackups: 14 });
  writeFileSync(join(home, 'config.yml'), 'repos: []\nupkeep: { heartbeatUrl: "http://hc.example/x" }\n');
  expect(() => loadConfig(home)).toThrow();
  expect(existsSync(join(home, 'backups'))).toBe(false);
});
