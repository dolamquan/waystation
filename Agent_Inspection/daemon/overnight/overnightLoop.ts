import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TowerStore } from '../store/db.ts';
import { UserError } from '../userError.ts';
import { findLoop, findRepoRoot, readPlan, writePlan, type LoopPlan, type PlanInput } from './loopFiles.ts';

/** The daemon's window on the overnight loop (Agent_Inspection/overnight): read its state folder, start it, ask it to stop. */

const SETTINGS_ID = 'overnight-loop';
const MAX_ROUNDS_SHOWN = 60;
const HOUR_MS = 3_600_000;
/** Same rule as the loop (runner.py): a lock this much older than limits.max_hours is stale, whoever now has its pid. */
const LOCK_SLACK_HOURS = 2;
const DEFAULT_MAX_HOURS = 6;
const START_ERROR_MAX = 300;
const DEFAULT_SCRIPT = fileURLToPath(new URL('../../overnight/loop.py', import.meta.url));

export interface OvernightRound {
  readonly night: string;
  readonly round: number;
  readonly title: string;
  readonly mode: string;
  readonly landed: boolean;
  readonly stage: string;
  readonly reason: string;
  readonly costUsd: number;
  readonly sha: string;
  readonly endedAt?: string;
}

export interface OvernightStatus {
  readonly state?: string;
  readonly night?: string;
  readonly branch?: string;
  readonly round?: number;
  readonly costUsd?: number;
  readonly stopReason?: string;
  readonly updatedAt?: string;
}

export interface OvernightView {
  readonly configured: boolean;
  readonly stateDir?: string;
  /** While not configured: a loop on this computer that was made from this project. */
  readonly foundDir?: string;
  readonly plan?: LoopPlan;
  /** Why the goals or tasks could not be read. */
  readonly planError?: string;
  readonly running: boolean;
  readonly stopRequested: boolean;
  /** Why the last Run now ended before the loop could report anything itself. */
  readonly startError?: string;
  readonly status: OvernightStatus;
  readonly rounds: readonly OvernightRound[];
  readonly report: string;
}

export interface OvernightDeps {
  readonly store: Pick<TowerStore, 'loadRecords' | 'saveRecord'>;
  /** argv prefix that runs Python; defaults to WAYSTATION_PYTHON, then `python` (Windows) or `python3`. */
  readonly python?: readonly string[];
  readonly script?: string;
  /** The project to look for a loop of; defaults to the checkout Waystation runs from. */
  readonly repoRoot?: string;
}

type Json = Record<string, unknown>;

function readJson(path: string): Json {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
  } catch {
    return {};
  }
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

export function parseRounds(text: string): OvernightRound[] {
  const rounds: OvernightRound[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row: Json;
    try { row = JSON.parse(line) as Json; } catch { continue; }
    if (!row || typeof row !== 'object' || row.done) continue;
    rounds.push({
      night: str(row.night), round: num(row.round), title: str(row.title), mode: str(row.mode),
      landed: row.landed === true, stage: str(row.stage), reason: str(row.reason).slice(0, 500),
      costUsd: num(row.cost_usd), sha: str(row.sha), endedAt: str(row.ended_at) || undefined,
    });
  }
  return rounds.slice(-MAX_ROUNDS_SHOWN);
}

/** The last thing written to a log after `from` bytes: for Python, the error itself. */
function lastLine(path: string, from: number): string {
  try {
    const lines = readFileSync(path).subarray(from).toString('utf8').split(/\r?\n/).filter((line) => line.trim());
    return (lines.at(-1) ?? '').slice(0, START_ERROR_MAX);
  } catch {
    return '';
  }
}

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The process Run now started. It has no lock file yet for its first moments, and may die before writing one. */
interface Launch {
  readonly dir: string;
  readonly startedAt: number;
  ended: boolean;
  error?: string;
}

export class OvernightLoop {
  private launch?: Launch;
  private readonly python: readonly string[];
  private readonly script: string;
  private readonly repoRoot: string | undefined;

  constructor(private readonly deps: OvernightDeps) {
    const fromEnv = process.env.WAYSTATION_PYTHON;
    this.python = deps.python ?? [fromEnv || (process.platform === 'win32' ? 'python' : 'python3')];
    this.script = deps.script ?? DEFAULT_SCRIPT;
    this.repoRoot = deps.repoRoot ?? findRepoRoot(dirname(DEFAULT_SCRIPT));
  }

  stateDir(): string | undefined {
    const saved = this.deps.store.loadRecords<{ id: string; stateDir?: string }>('settings').find((r) => r.id === SETTINGS_ID);
    return saved?.stateDir;
  }

  configure(input: unknown): OvernightView {
    const dir = typeof input === 'string' ? input.trim() : '';
    if (!dir || !isAbsolute(dir)) throw new UserError('Give the absolute path of the loop\'s .overnight folder.');
    // Its overnight.json decides what runs, so only a local folder made by `loop.py init`.
    if (/^[\\/]{2}/.test(dir)) throw new UserError('Network paths are not allowed for the overnight loop.');
    const chosen = resolve(dir);
    // The loop's own folder is an easy thing to paste, and there is only one place its state can be.
    const inside = join(chosen, '.overnight');
    const stateDir = basename(chosen) !== '.overnight' && existsSync(join(inside, 'overnight.json')) ? inside : chosen;
    if (basename(stateDir) !== '.overnight') throw new UserError('Choose the folder named .overnight that "loop.py init" created.');
    if (!existsSync(join(stateDir, 'overnight.json'))) {
      throw new UserError(`No overnight.json in ${stateDir}. Run "python overnight/loop.py init" first.`);
    }
    this.deps.store.saveRecord('settings', { id: SETTINGS_ID, stateDir });
    return this.view();
  }

  private requireDir(): string {
    const dir = this.stateDir();
    if (!dir) throw new UserError('Set up the overnight loop first: choose its .overnight folder.');
    return dir;
  }

  private running(dir: string): boolean {
    if (this.launch && this.launch.dir === dir && !this.launch.ended) return true;
    const lock = join(dir, 'lock');
    if (!processAlive(num(readJson(lock).pid))) return false;
    const limits = readJson(join(dir, 'overnight.json')).limits as Json | undefined;
    const maxHours = num(limits?.max_hours) || DEFAULT_MAX_HOURS;
    try { return Date.now() - statSync(lock).mtimeMs < (maxHours + LOCK_SLACK_HOURS) * HOUR_MS; } catch { return false; }
  }

  view(): OvernightView {
    const dir = this.stateDir();
    if (!dir) return { configured: false, foundDir: this.repoRoot && findLoop(this.repoRoot), running: false, stopRequested: false, status: {}, rounds: [], report: '' };
    const raw = readJson(join(dir, 'status.json'));
    let scoreboard = '';
    let report = '';
    try { scoreboard = readFileSync(join(dir, 'scoreboard.jsonl'), 'utf8'); } catch { /* no rounds yet */ }
    try { report = readFileSync(join(dir, 'REPORT.md'), 'utf8'); } catch { /* no report yet */ }
    return {
      configured: true, stateDir: dir, ...this.plan(dir), running: this.running(dir), stopRequested: existsSync(join(dir, 'STOP')),
      startError: this.launch?.dir === dir && !this.reportedSince(dir, this.launch.startedAt) ? this.launch.error : undefined,
      status: {
        state: str(raw.state) || undefined, night: str(raw.night) || undefined, branch: str(raw.branch) || undefined,
        round: num(raw.round), costUsd: num(raw.cost_usd), stopReason: str(raw.stop_reason) || undefined,
        updatedAt: str(raw.updated_at) || undefined,
      },
      rounds: parseRounds(scoreboard),
      report,
    };
  }

  /** A locked or unreadable file must not hide the rest of the page. */
  private plan(dir: string): Pick<OvernightView, 'plan' | 'planError'> {
    try { return { plan: readPlan(dir) }; } catch (error) { return { planError: (error as Error).message }; }
  }

  /** Saves what the loop should work on. Not while it runs: it rewrites the backlog itself. */
  savePlan(input: PlanInput): OvernightView {
    const dir = this.requireDir();
    if (this.running(dir)) throw new UserError('Wait until the overnight loop has stopped, then save your goals.');
    writePlan(dir, input);
    return this.view();
  }

  /** Starts `loop.py run` detached, so it outlives the daemon. Output goes to <state>/daemon.log. */
  start(): OvernightView {
    const dir = this.requireDir();
    if (this.running(dir)) throw new UserError('The overnight loop is already running.');
    const startedAt = Date.now();
    // Clear an old request here and tell the loop to keep any newer one, so Stop works while it is still starting.
    rmSync(join(dir, 'STOP'), { force: true });
    const logPath = join(dir, 'daemon.log');
    const log = openSync(logPath, 'a');
    const logStart = statSync(logPath).size;
    try {
      const [command, ...prefix] = this.python;
      const child = spawn(command, [...prefix, this.script, 'run', '--state', dir, '--keep-stop'], {
        cwd: dir, detached: true, stdio: ['ignore', log, log], windowsHide: true,
      });
      const launch: Launch = { dir, startedAt, ended: false };
      this.launch = launch;
      child.on('error', (error) => {
        launch.ended = true;
        launch.error = `Could not start ${command}: ${error.message}`;
      });
      child.on('exit', (code) => {
        launch.ended = true;
        // Exit 1 with a finished status is a night that stopped itself; the status already says why.
        if (code && !this.reportedSince(dir, startedAt)) launch.error = lastLine(logPath, logStart) || `The loop exited with code ${code}.`;
      });
      child.unref();
    } finally {
      closeSync(log);
    }
    return this.view();
  }

  private reportedSince(dir: string, since: number): boolean {
    const status = readJson(join(dir, 'status.json'));
    try { return status.state === 'finished' && statSync(join(dir, 'status.json')).mtimeMs >= since; } catch { return false; }
  }

  /** The loop finishes its current round, then stops. */
  stop(): OvernightView {
    const dir = this.requireDir();
    if (!this.running(dir)) throw new UserError('The overnight loop is not running.');
    writeFileSync(join(dir, 'STOP'), new Date().toISOString());
    return this.view();
  }
}
