import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import type { Store } from './store.ts';

/** Looks after an unattended machine: a nightly backup, and a sign of life for an outside service. */

const ROUND_MS = 60_000;
const HEARTBEAT_MS = 5 * 60_000;
const HEARTBEAT_TIMEOUT_MS = 15_000;
/** With no round of the dispatcher for this long, something hangs and no sign of life is sent. */
const HANGING_MS = 5 * 60_000;
const BACKUP = /^foundry-\d{4}-\d{2}-\d{2}$/;

type Log = (message: string, fields?: Record<string, unknown>) => void;
export interface UpkeepDeps {
  readonly config: () => Config;
  readonly store: Store;
  readonly log: Log;
  readonly now: () => number;
  /** When the dispatcher last came round. */
  readonly lastTickAt: () => number;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The date where the machine is. */
export function dayOf(now: number): string {
  const date = new Date(now);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');
}

export const backupRoot = (config: Config): string => config.upkeep.backupDir ?? join(config.home, 'backups');

/** Copies tickets, history and settings. Logins are left out on purpose: signing in again is easy, and a leaked copy is not. */
export function backUp(config: Config, store: Store, now: number): string {
  const root = backupRoot(config);
  const target = join(root, `foundry-${dayOf(now)}`);
  const draft = `${target}.partial`;
  mkdirSync(root, { recursive: true });
  // Only ever this program's own unfinished or same-day copy.
  rmSync(draft, { recursive: true, force: true });
  mkdirSync(draft);
  store.backUp(join(draft, 'foundry.db'));
  copyFileSync(join(config.home, 'config.yml'), join(draft, 'config.yml'));
  rmSync(target, { recursive: true, force: true });
  renameSync(draft, target);
  const old = readdirSync(root).filter(name => BACKUP.test(name)).sort().slice(0, -config.upkeep.keepBackups);
  old.forEach(name => rmSync(join(root, name), { recursive: true, force: true }));
  return target;
}

export class Upkeep {
  private readonly deps: UpkeepDeps;
  private timer: NodeJS.Timeout | undefined;
  private beatAt = Number.NEGATIVE_INFINITY;
  private failedOn = '';
  private silent = false;

  constructor(deps: UpkeepDeps) { this.deps = deps; }

  start(): void {
    void this.round();
    this.timer = setInterval(() => { void this.round(); }, ROUND_MS);
  }

  stop(): void { clearInterval(this.timer); }

  async round(): Promise<void> {
    this.backUpOnce();
    await this.beat();
  }

  private backUpOnce(): void {
    const { config, store, log, now } = this.deps;
    const today = dayOf(now());
    if (this.failedOn === today || existsSync(join(backupRoot(config()), `foundry-${today}`))) return;
    try {
      log('backed up', { to: backUp(config(), store, now()) });
    } catch (error) {
      this.failedOn = today;
      log('the backup failed', { error: messageOf(error) });
    }
  }

  /** Sends nothing but the call itself. */
  private async beat(): Promise<void> {
    const { config, log, now, lastTickAt, fetch: send = fetch } = this.deps;
    const url = config().upkeep.heartbeatUrl;
    if (!url || now() - this.beatAt < HEARTBEAT_MS || now() - lastTickAt() > HANGING_MS) return;
    this.beatAt = now();
    try {
      const { ok, status } = await send(url, { signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS), redirect: 'error' });
      if (!ok) throw new Error(`it answered ${status}`);
      this.silent = false;
    } catch (error) {
      // The address is as good as a password, so it stays out of the log.
      if (!this.silent) log('the heartbeat did not arrive', { error: messageOf(error).replaceAll(url, 'the address') });
      this.silent = true;
    }
  }
}
