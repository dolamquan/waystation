import { createHash } from 'node:crypto';
import type { RepoRules } from './config.ts';
import { run, runOk, type ProcOptions, type ProcResult } from './proc.ts';
import type { AgentCommand, HomeFile } from './vendors/types.ts';

export const AGENT_IMAGE = 'foundry-agent:local';
export const PROXY_IMAGE = 'foundry-proxy:local';
const PROXY_URL = 'http://proxy:3128';
/** Agents may reach the model APIs and package registries; setup only the registries. Each has its own proxy. */
type ProxyKind = 'agent' | 'setup';
const PROXY_VARS = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'] as const;

const HOME = '/home/agent';
const SHORT_MS = 5 * 60_000;
const MAX_PATCH_BYTES = 20 * 1024 * 1024;
const MAX_CHECK_OUTPUT = 12_000;
const MAX_PIDS = '512';
/** The exit code `docker run` uses for its own failures. */
const DOCKER_FAILED = 125;

export interface AgentJob {
  readonly runId: string;
  readonly bundle: Buffer;
  readonly start: string;
  readonly command: AgentCommand;
  readonly prompt: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  /** Ends the agent early but keeps what it did so far. */
  readonly wrapUp: AbortSignal;
  readonly onStdout: (chunk: Buffer) => void;
}

export interface AgentResult {
  readonly code: number;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly patch: Buffer;
}

export interface CheckJob {
  readonly runId: string;
  readonly bundle: Buffer;
  readonly rules: RepoRules;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface CheckResult { readonly name: string; readonly ok: boolean; readonly output: string }

export interface Sandbox {
  ready(): Promise<boolean>;
  /** `onKept` receives login files even when the run fails, because a renewed login must never be lost. */
  runAgent(job: AgentJob, onKept: (files: readonly HomeFile[]) => void): Promise<AgentResult>;
  runChecks(job: CheckJob): Promise<CheckResult[]>;
  /** How many checks other computers can do at once. */
  checkRoom?(): number;
  /** Removes whatever a crashed dispatcher left behind, handing back any login files first. */
  recover(keep: readonly string[], onKept: (files: readonly HomeFile[]) => void): Promise<void>;
}

const RECEIVE = `set -e; cat > /tmp/repo.bundle; cd /work; git init -q -b work .
ref=$(git bundle list-heads /tmp/repo.bundle | head -n 1 | cut -d ' ' -f 2)
git fetch -q /tmp/repo.bundle "$ref"; git checkout -q -B work FETCH_HEAD
git config user.name agent; git config user.email agent@localhost`;
// Runs in its own offline container: the agent may have left hostile git settings in the folder.
const EXTRACT = 'cd /work && git add -A >&2 && git diff --cached --binary --no-color --no-ext-diff --no-textconv "$1"';
const WRITE_FILE = 'set -e; umask 077; mkdir -p "$(dirname "$1")"; cat > "$1"';
// Skips symlinks, so a hostile run cannot point the file somewhere else.
const READ_FILE = '[ -f "$1" ] && [ ! -L "$1" ] && head -c 65536 "$1" || true';

export interface DockerOptions { readonly home: string; readonly memory: string; readonly cpus: number }

export class DockerSandbox implements Sandbox {
  private readonly label: string;
  private readonly prefix: string;
  private readonly proxies = new Map<ProxyKind, Promise<void>>();
  private containers = 0;
  private readonly options: DockerOptions;

  constructor(options: DockerOptions) {
    this.options = options;
    // Two Foundry folders on one machine must not clean up each other's containers.
    const instance = createHash('sha256').update(options.home).digest('hex').slice(0, 10);
    this.label = `foundry.instance=${instance}`;
    this.prefix = `foundry-${instance}`;
  }

  async ready(): Promise<boolean> {
    try {
      const result = await run('docker', ['image', 'inspect', AGENT_IMAGE, PROXY_IMAGE], { timeoutMs: 30_000 });
      return result.code === 0;
    } catch {
      return false;
    }
  }

  private proxyName(kind: ProxyKind): string { return `${this.prefix}-${kind}-proxy`; }

  private names(runId: string, hasLogin = false): { work: string; home: string; net: string } {
    const prefix = `${this.prefix}-${runId}`;
    return { work: `${prefix}-work`, home: `${prefix}-${hasLogin ? 'login' : 'home'}`, net: `${prefix}-net` };
  }

  /** Every container: no extra privileges, bounded resources, no access to the host's files or Docker. */
  private runArgs(extra: readonly string[]): string[] {
    const { memory, cpus } = this.options;
    return [
      // Docker would otherwise keep a second, unlimited copy of everything a container prints.
      'run', '--rm', '-i', '--init', '--log-driver', 'none', '--label', this.label, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--pids-limit', MAX_PIDS, '--memory', memory, '--memory-swap', memory, '--cpus', String(cpus), ...extra,
    ];
  }

  private async offline(mount: string, script: string, args: readonly string[], options: ProcOptions = {}): Promise<Buffer> {
    const name = `${this.prefix}-step-${process.pid}-${this.containers += 1}`;
    const result = await this.cancellable(name, ['--network', 'none', '-v', mount], ['sh', '-c', script, 'sh', ...args], { timeoutMs: SHORT_MS, ...options });
    options.signal?.throwIfAborted();
    if (result.code !== 0) throw new Error(`A container step ${result.timedOut ? 'timed out' : `exited ${result.code}`}: ${result.stderr.trim().slice(-1000)}`);
    return result.stdout;
  }

  /** Runs a container that can be cancelled. Killing the docker client alone would leave it running. */
  private async cancellable(name: string, flags: readonly string[], command: readonly string[], options: ProcOptions): Promise<ProcResult> {
    try {
      return await run('docker', [...this.runArgs(['--name', name, ...flags]), AGENT_IMAGE, ...command], options);
    } finally {
      await run('docker', ['rm', '-f', name], { timeoutMs: SHORT_MS });
    }
  }

  /** One start at a time, or two runs would replace each other's proxy. */
  private ensureProxy(kind: ProxyKind): Promise<void> {
    const next = (this.proxies.get(kind) ?? Promise.resolve()).catch(() => undefined).then(() => this.startProxy(kind));
    this.proxies.set(kind, next);
    return next;
  }

  private async startProxy(kind: ProxyKind): Promise<void> {
    const name = this.proxyName(kind);
    const state = await run('docker', ['inspect', '-f', '{{.State.Running}}', name], { timeoutMs: SHORT_MS });
    if (state.code === 0 && state.stdout.toString().trim() === 'true') return;
    await run('docker', ['rm', '-f', name], { timeoutMs: SHORT_MS });
    await runOk('docker', [
      'run', '-d', '--name', name, '--label', this.label, '--log-driver', 'none', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--memory', '256m', '--pids-limit', '128', PROXY_IMAGE, 'squid', '-N', '-f', `/etc/squid/${kind}.conf`,
    ], { timeoutMs: SHORT_MS });
  }

  /** A private network per run whose only way out is the filtering proxy. */
  private async openNetwork(net: string, kind: ProxyKind): Promise<void> {
    await this.ensureProxy(kind);
    await runOk('docker', [
      'network', 'create', '--internal', '--label', this.label,
      // Without this, containers could reach services listening on the host itself.
      '-o', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', net,
    ], { timeoutMs: SHORT_MS });
    await runOk('docker', ['network', 'connect', '--alias', 'proxy', net, this.proxyName(kind)], { timeoutMs: SHORT_MS });
  }

  private async closeNetwork(net: string, kind: ProxyKind): Promise<void> {
    await run('docker', ['network', 'disconnect', '-f', net, this.proxyName(kind)], { timeoutMs: SHORT_MS });
    await run('docker', ['network', 'rm', net], { timeoutMs: SHORT_MS });
  }

  private async createVolume(name: string): Promise<void> {
    await runOk('docker', ['volume', 'create', '--label', this.label, name], { timeoutMs: SHORT_MS });
  }

  private async removeVolumes(names: readonly string[]): Promise<void> {
    await run('docker', ['volume', 'rm', '-f', ...names], { timeoutMs: SHORT_MS });
  }

  private async readKept(home: string, keep: readonly string[]): Promise<HomeFile[]> {
    const files: HomeFile[] = [];
    for (const path of keep) {
      const content = (await this.offline(`${home}:${HOME}:ro`, READ_FILE, [`${HOME}/${path}`])).toString();
      if (content) files.push({ path, content });
    }
    return files;
  }

  async runAgent(job: AgentJob, onKept: (files: readonly HomeFile[]) => void): Promise<AgentResult> {
    const { work, home, net } = this.names(job.runId, job.command.keep.length > 0);
    let loginSafe = true;
    try {
      await this.createVolume(work);
      await this.createVolume(home);
      await this.offline(`${work}:/work`, RECEIVE, [], { input: job.bundle, signal: job.signal });
      for (const file of job.command.files) {
        await this.offline(`${home}:${HOME}`, WRITE_FILE, [`${HOME}/${file.path}`], { input: file.content, signal: job.signal });
      }
      await this.openNetwork(net, 'agent');
      job.signal.throwIfAborted();
      // `-e NAME` without a value copies it from this process, keeping secrets out of the command line.
      const env = { ...Object.fromEntries(PROXY_VARS.map(name => [name, PROXY_URL])), ...job.command.env };
      const flags = ['--network', net, '-v', `${work}:/work`, '-v', `${home}:${HOME}`, '-w', '/work', ...Object.keys(env).flatMap(name => ['-e', name])];
      let exit: ProcResult;
      loginSafe = false;
      try {
        exit = await this.cancellable(`${work}-agent`, flags, job.command.args, {
          input: job.prompt, env: { ...process.env, ...env }, timeoutMs: job.timeoutMs, signal: AbortSignal.any([job.signal, job.wrapUp]), onStdout: job.onStdout,
        });
      } finally {
        onKept(await this.readKept(home, job.command.keep));
        loginSafe = true;
      }
      job.signal.throwIfAborted();
      const patch = await this.offline(`${work}:/work`, EXTRACT, [job.start], { maxBytes: MAX_PATCH_BYTES, signal: job.signal });
      return { code: exit.code, stderr: exit.stderr, timedOut: exit.timedOut, patch };
    } finally {
      await this.closeNetwork(net, 'agent');
      // If the login could not be read back, its volume stays so `recover` can try again.
      await this.removeVolumes(loginSafe ? [work, home] : [work]);
    }
  }

  private async checkStep(job: CheckJob, work: string, name: string, script: string, flags: readonly string[]): Promise<CheckResult> {
    let output = '';
    const exit = await this.cancellable(`${work}-check`, ['-v', `${work}:/work`, '-w', '/work', '-e', 'CI=1', ...flags], ['sh', '-c', `{ ${script}\n} 2>&1`], {
      timeoutMs: job.timeoutMs, signal: job.signal,
      onStdout: chunk => { output = (output + chunk.toString()).slice(-MAX_CHECK_OUTPUT); },
    });
    job.signal.throwIfAborted();
    // Docker's own failure says nothing about the ticket's code.
    if (exit.code === DOCKER_FAILED && !output) throw new Error(`Docker could not start "${name}": ${exit.stderr.trim()}`);
    return { name, ok: exit.code === 0 && !exit.timedOut, output: exit.timedOut ? `${output}\n(timed out)` : output };
  }

  async runChecks(job: CheckJob): Promise<CheckResult[]> {
    const { work, net } = this.names(job.runId);
    try {
      await this.createVolume(work);
      await this.offline(`${work}:/work`, RECEIVE, [], { input: job.bundle, signal: job.signal });
      if (job.rules.setup) {
        await this.openNetwork(net, 'setup');
        const proxyFlags = PROXY_VARS.flatMap(name => ['-e', `${name}=${PROXY_URL}`]);
        const setup = await this.checkStep(job, work, 'setup', job.rules.setup, ['--network', net, ...proxyFlags]);
        if (!setup.ok) return [setup];
      }
      const results: CheckResult[] = [];
      for (const check of job.rules.checks) results.push(await this.checkStep(job, work, check.name, check.run, ['--network', 'none']));
      return results;
    } finally {
      await this.closeNetwork(net, 'setup');
      await this.removeVolumes([work]);
    }
  }

  private async list(kind: 'container' | 'volume' | 'network', format: string): Promise<string[]> {
    const all = kind === 'container' ? ['--all'] : [];
    const out = await runOk('docker', [kind, 'ls', ...all, '--filter', `label=${this.label}`, '--format', format], { timeoutMs: SHORT_MS });
    return out.toString().split('\n').map(line => line.trim()).filter(Boolean);
  }

  async recover(keep: readonly string[], onKept: (files: readonly HomeFile[]) => void): Promise<void> {
    const containers = await this.list('container', '{{.Names}}');
    if (containers.length) await run('docker', ['rm', '-f', ...containers], { timeoutMs: SHORT_MS });
    const volumes = await this.list('volume', '{{.Name}}');
    for (const home of volumes.filter(name => name.endsWith('-login'))) onKept(await this.readKept(home, keep));
    if (volumes.length) await this.removeVolumes(volumes);
    const networks = await this.list('network', '{{.Name}}');
    if (networks.length) await run('docker', ['network', 'rm', ...networks], { timeoutMs: SHORT_MS });
  }
}
