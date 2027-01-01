import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

/**
 * Built-in Tailscale. Runs the bundled `waystation-tsnet` helper (tsnet/main.go), which joins the
 * operator's tailnet as its own device and forwards HTTPS to the remote gateway. No Tailscale app or
 * `tailscale serve` is needed on this machine; the sign-in happens in the operator's browser.
 */
export type TailnetState = 'off' | 'unavailable' | 'starting' | 'needs-login' | 'needs-approval' | 'running' | 'stopped' | 'error';

export interface TailnetStatus {
  readonly state: TailnetState;
  /** Tailscale sign-in page while the state is needs-login. */
  readonly authUrl?: string;
  /** This station's name on the tailnet while running, e.g. `waystation-pc.tail1234.ts.net`. */
  readonly dnsName?: string;
  /** The Tailscale account it is signed in with. */
  readonly loginName?: string;
  readonly tailnet?: string;
  readonly message?: string;
}

type Spawn = (command: string, args: readonly string[]) => ChildProcessWithoutNullStreams;

export interface TailnetOptions {
  /** Path to the helper, or undefined when this build does not include it. */
  readonly binary: string | undefined;
  /** Keeps this station signed in across restarts. */
  readonly stateDir: string;
  readonly hostname: string;
  /** host:port of the remote gateway. */
  readonly target: string;
  readonly onChange: (status: TailnetStatus) => void;
  readonly spawn?: Spawn;
}

const HELPER = process.platform === 'win32' ? 'waystation-tsnet.exe' : 'waystation-tsnet';
const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STATES: ReadonlySet<string> = new Set(['starting', 'needs-login', 'needs-approval', 'running', 'stopped', 'error']);
const DNS_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_TEXT = 300;
const STDERR_LINES = 20;
/** Waits before restarting a helper that stopped on its own; resets once it is running again. */
const RESTART_DELAYS_MS = [5_000, 30_000, 120_000];
const STOP_GRACE_MS = 5_000;
const LOGOUT_TIMEOUT_MS = 20_000;

const defaultSpawn: Spawn = (command, args) => nodeSpawn(command, [...args], { windowsHide: true });

/** The helper this install ships with (`npm run tsnet:build` makes it in development). */
export function findTailnetBinary(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string | undefined {
  const override = env.WAYSTATION_TSNET_BIN;
  if (override) return exists(override) ? override : undefined;
  const bundled = join(APP_ROOT, 'build', 'tsnet', HELPER);
  return exists(bundled) ? bundled : undefined;
}

/** `waystation-<computer name>`, as a valid tailnet device name. */
export function tailnetHostname(computer: string = osHostname()): string {
  const base = computer.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return base ? `waystation-${base}` : 'waystation';
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, MAX_TEXT) : undefined;
}

/** Only Tailscale's own HTTPS sign-in pages are shown to the operator as a link. */
function safeAuthUrl(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    const tailscale = url.hostname === 'tailscale.com' || url.hostname.endsWith('.tailscale.com');
    return url.protocol === 'https:' && tailscale ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** One stdout line from the helper, validated; undefined for anything else. */
export function parseTailnetEvent(line: string): TailnetStatus | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;
  const event = raw as Record<string, unknown>;
  if (typeof event.state !== 'string' || !STATES.has(event.state)) return undefined;
  const dnsName = text(event.dnsName)?.toLowerCase();
  const fields = {
    authUrl: safeAuthUrl(event.authUrl),
    dnsName: dnsName && DNS_NAME.test(dnsName) ? dnsName : undefined,
    loginName: text(event.loginName),
    tailnet: text(event.tailnet),
    message: text(event.message),
  };
  const present = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  return { state: event.state as TailnetState, ...present };
}

export class TailnetNode {
  private child?: ChildProcessWithoutNullStreams;
  private current: TailnetStatus = { state: 'off' };
  private stderr: readonly string[] = [];
  private stopping = false;
  private restarts = 0;
  private restartTimer?: NodeJS.Timeout;
  private exited: Promise<void> = Promise.resolve();

  constructor(private readonly options: TailnetOptions) {}

  status(): TailnetStatus {
    return this.current;
  }

  start(): void {
    if (this.child) return;
    this.stopping = false;
    if (!this.options.binary) {
      this.set({ state: 'unavailable', message: 'This build of Waystation does not include built-in Tailscale.' });
      return;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      mkdirSync(this.options.stateDir, { recursive: true });
      const args = ['--dir', this.options.stateDir, '--hostname', this.options.hostname, '--target', this.options.target];
      child = (this.options.spawn ?? defaultSpawn)(this.options.binary, args);
    } catch (error) {
      this.set({ state: 'error', message: `Built-in Tailscale could not start: ${(error as Error).message}` });
      return;
    }
    this.child = child;
    this.stderr = [];
    this.set({ state: 'starting' });
    createInterface({ input: child.stdout }).on('line', (line) => this.onEvent(line));
    createInterface({ input: child.stderr }).on('line', (line) => { this.stderr = [...this.stderr, line].slice(-STDERR_LINES); });
    child.once('error', (error) => this.set({ state: 'error', message: `Built-in Tailscale could not start: ${error.message}` }));
    this.exited = new Promise((resolve) => {
      child.once('close', (code) => {
        this.child = undefined;
        resolve();
        this.onExit(code);
      });
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    const child = this.child;
    if (child) {
      // Closing stdin asks the helper to shut down cleanly; kill it if it does not.
      child.stdin.end();
      await this.waitForExit(child, STOP_GRACE_MS);
    }
    this.set({ state: 'off' });
  }

  /** Signs this station out of the tailnet; the next start asks for a new sign-in. */
  async logout(): Promise<void> {
    const child = this.child;
    if (!child) throw new Error('Built-in Tailscale is not running.');
    this.stopping = true;
    child.stdin.write('logout\n');
    await this.waitForExit(child, LOGOUT_TIMEOUT_MS);
    this.set({ state: 'off' });
  }

  private async waitForExit(child: ChildProcessWithoutNullStreams, graceMs: number): Promise<void> {
    const timer = setTimeout(() => child.kill(), graceMs);
    await this.exited;
    clearTimeout(timer);
  }

  private onEvent(line: string): void {
    const event = parseTailnetEvent(line);
    if (!event) return;
    if (event.state === 'running') this.restarts = 0;
    this.set(event);
  }

  private onExit(code: number | null): void {
    if (this.stopping) return;
    const reason = this.current.state === 'error' ? this.current.message : this.stderr.at(-1);
    const delay = RESTART_DELAYS_MS[Math.min(this.restarts, RESTART_DELAYS_MS.length - 1)];
    this.restarts += 1;
    const detail = reason ? `: ${reason.slice(0, MAX_TEXT)}` : '';
    this.set({ state: 'error', message: `Built-in Tailscale stopped (exit ${code ?? 'signal'})${detail}. Retrying in ${Math.round(delay / 1000)} s.` });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (!this.stopping) this.start();
    }, delay);
    this.restartTimer.unref();
  }

  private set(status: TailnetStatus): void {
    this.current = status;
    this.options.onChange(status);
  }
}
