import type { Log } from '../dispatcher.ts';
import type { AgentJob, AgentResult, CheckJob, CheckResult, Sandbox } from '../sandbox.ts';
import type { HomeFile } from '../vendors/types.ts';
import type { HelperHub } from './hub.ts';
import { HelperLost } from './wire.ts';

type Hub = Pick<HelperHub, 'free' | 'checkRoom' | 'run'>;

/** Runs work on this computer, or on another one that offered to help. The rest of Foundry does not notice the difference. */
export class PooledSandbox implements Sandbox {
  private readonly local: Sandbox;
  private readonly hub: Hub;
  private readonly log: Log;
  private running = 0;
  private lastCheck: Promise<unknown> = Promise.resolve();

  constructor(local: Sandbox, hub: Hub, log: Log) {
    this.local = local;
    this.hub = hub;
    this.log = log;
  }

  ready(): Promise<boolean> { return this.local.ready(); }
  checkRoom(): number { return this.hub.checkRoom(); }
  private canHelp(): boolean { return this.hub.free() > 0; }
  recover(keep: readonly string[], onKept: (files: readonly HomeFile[]) => void): Promise<void> { return this.local.recover(keep, onKept); }

  private async here<T>(work: () => Promise<T>): Promise<T> {
    this.running += 1;
    try { return await work(); } finally { this.running -= 1; }
  }

  /** Checks need no login and lose little when a computer leaves, so they go to a helper whenever one is free. */
  async runChecks(job: CheckJob): Promise<CheckResult[]> {
    if (this.canHelp()) {
      try {
        const { result } = await this.hub.run({ bundle: job.bundle, signal: job.signal, make: id => ({ kind: 'check', id, runId: job.runId, rules: job.rules, timeoutMs: job.timeoutMs }) });
        if (result.kind === 'check') return result.results;
      } catch (error) {
        if (!(error instanceof HelperLost)) throw error;
        this.log('doing it here instead', { run: job.runId, why: error.message });
      }
    }
    // One at a time keeps this computer usable, also when several helpers leave at once.
    const mine = this.lastCheck.catch(() => undefined).then(() => {
      job.signal.throwIfAborted();
      return this.here(() => this.local.runChecks(job));
    });
    this.lastCheck = mine;
    return mine;
  }

  /**
   * An agent moves only when this computer is busy, since losing it halfway wastes part of the plan. One whose login renews
   * itself never moves: if the other computer vanished at the wrong moment, the login would be lost with it.
   */
  async runAgent(job: AgentJob, onKept: (files: readonly HomeFile[]) => void): Promise<AgentResult> {
    const { args, env, files, keep } = job.command;
    if (!this.running || keep.length || !this.canHelp()) return this.here(() => this.local.runAgent(job, onKept));
    const { result, payload } = await this.hub.run({
      bundle: job.bundle, signal: job.signal, wrapUp: job.wrapUp, onStdout: job.onStdout,
      make: id => ({ kind: 'agent', id, runId: job.runId, start: job.start, prompt: job.prompt, timeoutMs: job.timeoutMs, command: { args: [...args], env: { ...env }, files: files.map(file => ({ ...file })) } }),
    });
    if (result.kind !== 'agent') throw new HelperLost('The other computer sent back something else.');
    return { code: result.code, stderr: result.stderr, timedOut: result.timedOut, patch: payload };
  }
}
