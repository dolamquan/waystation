import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requiredRole } from '../daemon/remote/access.ts';
import { OvernightLoop, parseRounds, processAlive } from '../daemon/overnight/overnightLoop.ts';
import { findLoop, readPlan, writePlan } from '../daemon/overnight/loopFiles.ts';
import { tempDir } from './helpers.ts';

process.env.AGENT_TOWER_HOME = tempDir('overnight-api-home-');
process.env.CLAUDE_HOME = tempDir('overnight-api-claude-');
const TOKEN = 'overnight-operator-test-token';
const PORT = 47_461;
const PYTHON = process.env.WAYSTATION_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const LOOP = resolve('overnight/loop.py');
const FAKE = resolve('overnight/tests/fake_claude.py');
let tower: import('../daemon/tower.ts').Tower;
let server: Server;
let origin: string;

async function api(method: string, path: string, body?: unknown, token = TOKEN) {
  const response = await fetch(`${origin}${path}`, { method, headers: { 'x-tower-token': token, 'content-type': 'application/json', connection: 'close' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, json: await response.json() as Record<string, any> };
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

/** A source repo, a loop clone made by `loop.py init`, and a fake-claude scenario that lands one round. */
function makeLoop(): { stateDir: string; clone: string } {
  const root = tempDir('overnight-api-loop-');
  const source = join(root, 'source');
  mkdirSync(source);
  git(source, 'init', '--quiet', '-b', 'main');
  git(source, 'config', 'user.email', 't@example.com');
  git(source, 'config', 'user.name', 'T');
  writeFileSync(join(source, 'calc.py'), 'def add(a, b):\n    return 5\n');
  git(source, 'add', '-A');
  git(source, 'commit', '--quiet', '-m', 'initial');
  const clone = join(root, 'clone');
  const gate = `"${PYTHON}" -c "import calc; assert calc.add(2, 3) == 5"`;
  execFileSync(PYTHON, [LOOP, 'init', '--source', source, '--dest', clone, '--gate', gate], { encoding: 'utf8' });
  git(clone, 'config', 'user.email', 'loop@example.com');
  git(clone, 'config', 'user.name', 'Loop');
  const stateDir = join(clone, '.overnight');
  const scenario = join(root, 'scenario.json');
  const task = { status: 'task', backlog_item: 'Add add()', title: 'Add add()', mode: 'direct', task: 'Make add real', acceptance: ['add(2, 3) == 5'] };
  writeFileSync(scenario, JSON.stringify({
    plan: [{ reply: JSON.stringify(task) }, { reply: '{"status": "done", "reason": "nothing left"}' }],
    direct: [{ write: { 'calc.py': 'def add(a, b):\n    return a + b\n' }, cost: 0.4 }],
    review: [{ reply: '{"verdict": "accept", "reasons": ["ok"], "followups": []}', cost: 0.1 }],
  }));
  const configPath = join(stateDir, 'overnight.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(configPath, JSON.stringify({ ...config, claude: [PYTHON, FAKE], env: { FAKE_CLAUDE_SCENARIO: scenario } }));
  writeFileSync(join(stateDir, 'GOALS.md'), '# Goals\n- Make calc correct\n');
  writeFileSync(join(stateDir, 'BACKLOG.md'), '# Backlog\n\n## Todo\n- [ ] Add add()\n\n## Done\n\n## Needs human\n');
  return { stateDir, clone };
}

beforeAll(async () => {
  const { Tower } = await import('../daemon/tower.ts');
  const { startServer } = await import('../daemon/api/server.ts');
  tower = new Tower(':memory:');
  server = await startServer({ tower, host: '127.0.0.1', port: PORT, token: TOKEN });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 30_000);
afterAll(async () => { server?.close(); await tower?.shutdown(); });

describe('overnight loop API', () => {
  it('needs the operator token, and remote devices need Full access', async () => {
    expect((await api('GET', '/api/overnight', undefined, 'wrong')).status).toBe(401);
    expect((await api('POST', '/api/overnight/run', undefined, 'wrong')).status).toBe(401);
    for (const [method, path] of [['GET', '/api/overnight'], ['POST', '/api/overnight/run'], ['POST', '/api/overnight/config'], ['POST', '/api/overnight/plan'], ['POST', '/api/overnight/stop']]) {
      expect(requiredRole(method, path)).toBe('full');
    }
  });

  it('reports an unconfigured loop and rejects bad folders and early actions', async () => {
    const empty = await api('GET', '/api/overnight');
    expect(empty.json.overnight).toMatchObject({ configured: false, running: false, rounds: [] });
    expect((await api('POST', '/api/overnight/run')).status).toBe(400);
    expect((await api('POST', '/api/overnight/config', { stateDir: 'relative/.overnight' })).status).toBe(400);
    const emptyState = join(tempDir('overnight-empty-'), '.overnight');
    mkdirSync(emptyState);
    const missing = await api('POST', '/api/overnight/config', { stateDir: emptyState });
    expect(missing.status).toBe(400);
    expect(missing.json.error).toContain('overnight.json');
    const wrongName = await api('POST', '/api/overnight/config', { stateDir: tempDir('overnight-other-') });
    expect(wrongName.json.error).toContain('named .overnight');
    const unc = await api('POST', '/api/overnight/config', { stateDir: '\\\\server\\share\\.overnight' });
    expect(unc.status).toBe(400);
    expect(unc.json.error).toContain('Network paths');
  });

  it('starts the real loop, which lands a round, and shows its rounds and report', async () => {
    const { stateDir, clone } = makeLoop();
    const configured = await api('POST', '/api/overnight/config', { stateDir });
    expect(configured.status).toBe(200);
    expect(configured.json.overnight).toMatchObject({ configured: true, stateDir: resolve(stateDir) });
    expect((await api('POST', '/api/overnight/stop')).status).toBe(400);

    const started = await api('POST', '/api/overnight/run');
    expect(started.status).toBe(200);
    expect(started.json.overnight.running).toBe(true); // before the loop has written its lock
    expect((await api('POST', '/api/overnight/run')).status).toBe(400);
    await expect.poll(async () => (await api('GET', '/api/overnight')).json.overnight.status.state, { timeout: 90_000, interval: 1000 }).toBe('finished');
    await expect.poll(async () => (await api('GET', '/api/overnight')).json.overnight.running, { timeout: 10_000 }).toBe(false);
    const view = (await api('GET', '/api/overnight')).json.overnight;
    expect(view.running).toBe(false);
    expect(view.status.stopReason).toContain('backlog is empty');
    expect(view.rounds).toHaveLength(1);
    expect(view.rounds[0]).toMatchObject({ round: 1, title: 'Add add()', landed: true, stage: 'land', mode: 'direct' });
    expect(view.rounds[0].costUsd).toBeCloseTo(0.51, 5);
    expect(view.report).toContain('landed');
    expect(git(clone, 'show', `${view.status.branch}:calc.py`)).toContain('return a + b');
    expect(tower.store.auditLog().map((entry: { action: string }) => entry.action)).toEqual(expect.arrayContaining(['overnight_config', 'overnight_run']));
    expect(git(clone, 'remote', 'get-url', '--push', 'origin')).toContain('PUSH-DISABLED');
  }, 120_000);
});

describe('overnight launch problems', () => {
  const store = () => {
    const records: any[] = [];
    return { loadRecords: () => records, saveRecord: (_table: string, record: any) => { records.push(record); } } as any;
  };
  const stateDir = () => {
    const dir = join(tempDir('overnight-launch-'), '.overnight');
    mkdirSync(dir);
    writeFileSync(join(dir, 'overnight.json'), '{}');
    return dir;
  };

  it('shows why the loop could not start', async () => {
    const dir = stateDir();
    const missing = new OvernightLoop({ store: store(), python: ['no-such-python-here'] });
    missing.configure(dir);
    missing.start();
    await expect.poll(() => missing.view().startError, { timeout: 10_000 }).toContain('Could not start no-such-python-here');
    expect(missing.view().running).toBe(false);
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ state: 'finished' })); // a later scheduled night worked
    expect(missing.view().startError).toBeUndefined();
    rmSync(join(dir, 'status.json'));

    const refused = new OvernightLoop({ store: store(), python: [PYTHON] });
    refused.configure(dir);
    refused.start();
    await expect.poll(() => refused.view().startError, { timeout: 20_000 }).toContain('overnight.json needs');
  }, 40_000);

  it('does not believe a lock older than a night, even if its pid is in use again', () => {
    const dir = stateDir();
    const loop = new OvernightLoop({ store: store() });
    loop.configure(dir);
    writeFileSync(join(dir, 'lock'), JSON.stringify({ pid: process.pid }));
    expect(loop.view().running).toBe(true);
    const yesterday = new Date(Date.now() - 24 * 3_600_000);
    utimesSync(join(dir, 'lock'), yesterday, yesterday);
    expect(loop.view().running).toBe(false);
  });
});

describe('overnight setup from the app', () => {
  /** A project and its loop clone's folders, without running git. */
  const project = (origin?: string) => {
    const repoRoot = join(tempDir('overnight-found-'), 'Agents');
    const clone = `${repoRoot}-overnight`;
    const dir = join(clone, '.overnight');
    for (const path of [repoRoot, join(clone, '.git'), dir]) mkdirSync(path, { recursive: true });
    const url = (origin ?? repoRoot).replace(/\\/g, '\\\\');
    writeFileSync(join(clone, '.git', 'config'), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tpushurl = PUSH-DISABLED\n`);
    writeFileSync(join(dir, 'overnight.json'), '{}');
    for (const name of ['GOALS.md', 'BACKLOG.md']) copyFileSync(resolve('overnight/templates', name), join(dir, name));
    return { repoRoot, dir };
  };
  const emptyStore = () => {
    const records: any[] = [];
    return { loadRecords: () => records, saveRecord: (_table: string, record: any) => { records.push(record); } } as any;
  };

  it('offers a loop made from this project, and no other', () => {
    const { repoRoot, dir } = project();
    const loop = new OvernightLoop({ store: emptyStore(), repoRoot });
    expect(loop.view()).toMatchObject({ configured: false, foundDir: dir });
    expect(loop.configure(dir)).toMatchObject({ configured: true, stateDir: dir, plan: { needsGoals: true, goals: '', tasks: [] } });
    expect(findLoop(project('C:/some/other/repo').repoRoot)).toBeUndefined();
    expect(findLoop(join(tempDir('overnight-none-'), 'nothing'))).toBeUndefined();
  });

  it('accepts the folder that holds .overnight', () => {
    const { repoRoot, dir } = project();
    const loop = new OvernightLoop({ store: emptyStore(), repoRoot });
    expect(loop.configure(resolve(dir, '..'))).toMatchObject({ configured: true, stateDir: dir });
  });

  it('writes goals and tasks the loop accepts, and keeps the rest of both files', () => {
    const { repoRoot, dir } = project();
    const loop = new OvernightLoop({ store: emptyStore(), repoRoot });
    loop.configure(dir);
    const saved = loop.savePlan({ goals: 'Clear errors\n## Fast tests', baseGoals: '', newTasks: '- Add retry — only for GET\nFix the title\n\nFix the title' });
    expect(saved.plan).toEqual({ needsGoals: false, goals: 'Clear errors\nFast tests', tasks: ['Add retry — only for GET', 'Fix the title'] });
    const goals = readFileSync(join(dir, 'GOALS.md'), 'utf8');
    expect(goals).toContain('## Never\n- Change public API routes');
    expect(goals).not.toContain('(example)');
    const readTodo = `import sys; sys.path.insert(0, 'overnight'); from pathlib import Path; from nightloop import backlog; print(len(backlog.items(Path(sys.argv[1]))))`;
    expect(execFileSync(PYTHON, ['-c', readTodo, join(dir, 'BACKLOG.md')], { encoding: 'utf8' }).trim()).toBe('2');

    writePlan(dir, { goals: 'Only this', baseGoals: 'Clear errors\nFast tests', newTasks: 'fix the title' });
    expect(readPlan(dir)).toMatchObject({ goals: 'Only this', tasks: ['Add retry — only for GET', 'Fix the title'] });
    expect(readFileSync(join(dir, 'BACKLOG.md'), 'utf8')).toContain('## Needs human');
  });

  it('never undoes or drops what the owner wrote in the files', () => {
    const { dir } = project();
    writeFileSync(join(dir, 'GOALS.md'), '# Goals\n\n## What matters now\n### Reliability\n#12 first\n\n## Never\n- Touch docs/(example)/\n');
    writeFileSync(join(dir, 'BACKLOG.md'), '# Backlog\n\n## Todo\n- [ ] Fix the (example) text in README\n');
    const opened = readPlan(dir);
    expect(opened).toEqual({ needsGoals: false, goals: '### Reliability\n#12 first', tasks: ['Fix the (example) text in README'] });
    writePlan(dir, { goals: `${opened.goals}\nSpeed`, baseGoals: opened.goals, newTasks: 'Another' });
    expect(readPlan(dir)).toMatchObject({ goals: '### Reliability\n#12 first\nSpeed', tasks: ['Fix the (example) text in README', 'Another'] });
    expect(readFileSync(join(dir, 'GOALS.md'), 'utf8')).toContain('- Touch docs/(example)/');

    const before = readFileSync(join(dir, 'BACKLOG.md'), 'utf8'); // the form was opened before "Speed" was added
    expect(() => writePlan(dir, { goals: 'Mine', baseGoals: opened.goals, newTasks: 'Third' })).toThrow('changed after you opened');
    expect(readPlan(dir).goals).toContain('Speed');
    expect(readFileSync(join(dir, 'BACKLOG.md'), 'utf8')).toBe(before);
  });

  it('adds a task without touching goals kept under other headings', () => {
    const { dir } = project();
    writeFileSync(join(dir, 'GOALS.md'), '# Goals\n- Make calc correct\n');
    writePlan(dir, { goals: '', baseGoals: '', newTasks: 'Add add()' });
    expect(readFileSync(join(dir, 'GOALS.md'), 'utf8')).toBe('# Goals\n- Make calc correct\n');
    expect(readPlan(dir)).toEqual({ needsGoals: false, goals: '', tasks: ['Add add()'] });
  });

  it('still shows the loop when its goals cannot be read', () => {
    const { repoRoot, dir } = project();
    rmSync(join(dir, 'GOALS.md'));
    mkdirSync(join(dir, 'GOALS.md'));
    const loop = new OvernightLoop({ store: emptyStore(), repoRoot });
    const view = loop.configure(dir);
    expect(view).toMatchObject({ configured: true, stateDir: dir });
    expect(view.plan).toBeUndefined();
    expect(view.planError).toBeTruthy();
  });

  it('refuses empty or placeholder goals, and saving while the loop runs', () => {
    const { repoRoot, dir } = project();
    const loop = new OvernightLoop({ store: emptyStore(), repoRoot });
    loop.configure(dir);
    expect(() => loop.savePlan({ goals: '  ' })).toThrow('at least one goal');
    expect(() => loop.savePlan({ goals: '(example) x' })).toThrow('placeholders');
    writeFileSync(join(dir, 'lock'), JSON.stringify({ pid: process.pid }));
    expect(() => loop.savePlan({ goals: 'Clear errors' })).toThrow('has stopped');
    expect(readPlan(dir).needsGoals).toBe(true);
  });
});

describe('overnight helpers', () => {
  it('parses scoreboard lines, skipping junk and planner "done" rows', () => {
    const rows = parseRounds([
      JSON.stringify({ night: 'n', round: 1, title: 'A', mode: 'arena', landed: true, stage: 'land', reason: 'ok', cost_usd: 1.5, sha: 'abc' }),
      'not json',
      JSON.stringify({ night: 'n', round: 2, done: true }),
      '',
    ].join('\n'));
    expect(rows).toEqual([expect.objectContaining({ round: 1, title: 'A', mode: 'arena', landed: true, costUsd: 1.5, sha: 'abc' })]);
  });

  it('knows whether a pid is alive', () => {
    expect(processAlive(process.pid)).toBe(true);
    expect(processAlive(0)).toBe(false);
    expect(processAlive(2 ** 22 + 7)).toBe(false);
  });
});
