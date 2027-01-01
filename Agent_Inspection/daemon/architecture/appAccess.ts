import { settleRun } from '../automation/agentInvoke.ts';
import { LibraryInputError, RequestError } from '../library/types.ts';
import { ACTIVE_AGENT_RUNS, type AgentRun } from '../../shared/agentRuns.ts';
import type { AgentTrigger } from '../../shared/agentPlatform.ts';

/**
 * Lets another application ask a deployed agent its own questions with a key scoped to that one agent. Runs use the
 * same queue, budgets, approvals and traces as every other source; the key can read only the runs it started.
 */

const MINUTE_MS = 60_000;
const MAX_TRACKED_KEYS = 10_000;
export const QUESTIONS_PER_MINUTE = 60;
export const READS_PER_MINUTE = 300;
/** Unfinished questions one key may hold, so a single app cannot fill the shared run queue. */
export const MAX_UNFINISHED_PER_KEY = 10;
/** Requests one key may hold open with `?wait=`. */
export const MAX_WAITING_PER_KEY = 20;
const MAX_QUESTION = 12_000;
const BUSY_RETRY_SECONDS = 5;
const UNAVAILABLE_RETRY_SECONDS = 30;

/** What the calling app sees. Approval details, tool calls, file paths and traces stay with the operator. */
export interface AppRunReply { readonly runId: string; readonly status: AgentRun['status']; readonly finished: boolean; readonly output?: string; readonly error?: string }

export interface AppPlatform {
  authenticateApp(triggerId: string, token: string): AgentTrigger;
  runForApp(trigger: AgentTrigger, input: string): AgentRun;
  triggerFailed(id: string, message: string): void;
}
export interface AppRuns {
  get(id: string): AgentRun;
  startedByTrigger(runId: string, triggerId: string): boolean;
  unfinishedForTrigger(triggerId: string): number;
}

/** Fixed one-minute window per key, held in memory. */
export class RequestLimiter {
  private readonly windows = new Map<string, { readonly startedAt: number; readonly count: number }>();
  constructor(private readonly perMinute: number, private readonly now: () => number = Date.now) {}
  take(key: string): void {
    const at = this.now(); const window = this.windows.get(key);
    if (!window || at - window.startedAt >= MINUTE_MS) {
      if (this.windows.size >= MAX_TRACKED_KEYS) for (const [id, w] of this.windows) if (at - w.startedAt >= MINUTE_MS) this.windows.delete(id);
      this.windows.set(key, { startedAt: at, count: 1 }); return;
    }
    if (window.count >= this.perMinute) throw new RequestError(429, 'Too many requests for this key. Retry shortly.', Math.ceil((window.startedAt + MINUTE_MS - at) / 1000));
    this.windows.set(key, { ...window, count: window.count + 1 });
  }
}

export class AppAccess {
  private readonly questions = new RequestLimiter(QUESTIONS_PER_MINUTE);
  private readonly reads = new RequestLimiter(READS_PER_MINUTE);
  private readonly waiting = new Map<string, number>();
  constructor(private readonly platform: AppPlatform, private readonly runs: AppRuns) {}

  async ask(triggerId: string, token: string, input: unknown, waitSeconds: number): Promise<AppRunReply> {
    const trigger = this.platform.authenticateApp(triggerId, token);
    this.questions.take(trigger.id);
    if (typeof input !== 'string' || !input.trim() || input.length > MAX_QUESTION) throw new RequestError(400, `Send {"input":"…"} with a question between 1 and ${MAX_QUESTION} characters.`);
    if (this.runs.unfinishedForTrigger(trigger.id) >= MAX_UNFINISHED_PER_KEY) throw new RequestError(429, `This key already has ${MAX_UNFINISHED_PER_KEY} unfinished questions. Collect those first.`, BUSY_RETRY_SECONDS);
    return this.hold(trigger.id, waitSeconds, () => this.settle(this.start(trigger, input).id, waitSeconds));
  }

  /** Why an agent cannot start (paused, no production version, missing connection) is for the operator; the app only learns to retry. */
  private start(trigger: AgentTrigger, input: string): AgentRun {
    try { return this.platform.runForApp(trigger, input); }
    catch (error) {
      if (!(error instanceof LibraryInputError)) throw error;
      this.platform.triggerFailed(trigger.id, error.message);
      throw new RequestError(503, 'This agent is not available right now. Its operator can see why in Waystation.', UNAVAILABLE_RETRY_SECONDS);
    }
  }

  async read(triggerId: string, token: string, runId: string, waitSeconds: number): Promise<AppRunReply> {
    const trigger = this.platform.authenticateApp(triggerId, token);
    this.reads.take(trigger.id);
    if (!this.runs.startedByTrigger(runId, trigger.id)) throw new RequestError(404, 'Run not found.');
    return this.hold(trigger.id, waitSeconds, () => this.settle(runId, waitSeconds));
  }

  private async hold(key: string, waitSeconds: number, work: () => Promise<AppRunReply>): Promise<AppRunReply> {
    if (!waitSeconds) return work();
    const held = this.waiting.get(key) ?? 0;
    if (held >= MAX_WAITING_PER_KEY) throw new RequestError(429, 'Too many open requests for this key. Retry shortly.', BUSY_RETRY_SECONDS);
    this.waiting.set(key, held + 1);
    try { return await work(); }
    finally { const left = this.waiting.get(key)! - 1; if (left) this.waiting.set(key, left); else this.waiting.delete(key); }
  }

  private async settle(runId: string, waitSeconds: number): Promise<AppRunReply> {
    const run = await settleRun(id => this.runs.get(id), runId, waitSeconds);
    const finished = !ACTIVE_AGENT_RUNS.includes(run.status);
    return {
      runId: run.id, status: run.status, finished,
      ...(run.status === 'succeeded' && run.output ? { output: run.output } : {}), 
      // The real error can name internal hosts, connections or tools, so it stays in Agent activity.
      ...(finished && run.status !== 'succeeded' ? { error: 'The agent did not finish this question. Give the run id to its operator.' } : {}),
    };
  }
}
