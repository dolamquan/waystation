import { existsSync } from 'node:fs';
import { totalmem, cpus } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DockerSandbox, type Sandbox } from '../sandbox.ts';
import { hasState, readJoined, saveState, type HelpingState, type Joined } from './joined.ts';
import { inUse, presenceFor, type Presence } from './presence.ts';
import { post, type Answer, type Post } from './transport.ts';
import { HELPER_PATH, HelperLost, JOB_HEADER, MAX_BEAT_BYTES, SEQ_HEADER, beatSchema, frame, jobSchema, unframe, type HelperJob, type HelperResult, type HelperStatus } from './wire.ts';

const ASK_MS = 5_000;
const BEAT_MS = 3_000;
/** Without a word from the center for this long, it has given the job to someone else. */
const CUT_OFF_MS = 80_000;
const DOCKER_RECHECK_MS = 60_000;
const BEAT_TIMEOUT_MS = 30_000;
/** Finished work is worth some patience, since repeating it costs part of the plan. */
const DELIVER_MS = 10 * 60_000;
const ROOMY_BYTES = 12 * 1024 ** 3;
const MAX_BUFFER = MAX_BEAT_BYTES / 4;
/** More output than this waiting to be sent is not normal. The end matters most, so the start is dropped. */
const MAX_WAITING = 64 * 1024 * 1024;
const MAX_REPLY = 64 * 1024;

export interface HelperClientDeps {
  readonly home: string;
  readonly sandbox?: Sandbox;
  readonly presence?: Presence;
  readonly send?: Post;
  readonly pace?: { readonly askMs: number; readonly beatMs: number };
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** Ends early, without an error, when the signal fires. */
const wait = (ms: number, signal?: AbortSignal): Promise<void> => sleep(ms, undefined, { signal }).catch(() => undefined);

/** At most half of this computer, so it stays usable if its owner comes back during a job. */
function ownSandbox(home: string): Sandbox {
  return new DockerSandbox({ home: join(home, 'helper'), memory: totalmem() >= ROOMY_BYTES ? '4g' : '2g', cpus: Math.max(1, Math.floor(cpus().length / 2)) });
}

/** Asks the center for work whenever this computer is not in use. Does nothing until the owner lets it help. */
export class HelperClient {
  private readonly home: string;
  private readonly sandbox: Sandbox;
  private readonly presence: Presence;
  private readonly send: Post;
  private readonly pace: { readonly askMs: number; readonly beatMs: number };
  private readonly stopping = new AbortController();
  private loop: Promise<void> | undefined;
  private docker = { ok: false, at: Number.NEGATIVE_INFINITY };
  private cleaned = false;
  private cleanAfter = 0;
  private shown = '';

  constructor(deps: HelperClientDeps) {
    this.home = deps.home;
    this.sandbox = deps.sandbox ?? ownSandbox(deps.home);
    this.presence = deps.presence ?? presenceFor(deps.home);
    this.send = deps.send ?? post;
    this.pace = deps.pace ?? { askMs: ASK_MS, beatMs: BEAT_MS };
  }

  begin(): void { this.loop ??= this.run(); }

  async end(): Promise<void> {
    this.stopping.abort();
    await this.loop;
    this.presence.end();
  }

  private async run(): Promise<void> {
    const { signal } = this.stopping;
    while (!signal.aborted) {
      const joined = readJoined(this.home);
      await this.clean();
      if (joined?.on) await this.ask(joined).catch((error: unknown) => this.show('offline', `Cannot reach the center: ${messageOf(error)}`));
      else this.presence.end();
      await wait(this.pace.askMs, signal);
    }
  }

  /** A crash can leave an agent running with nobody to stop it, so this comes first, also when not helping anymore. */
  private async clean(): Promise<void> {
    if (this.cleaned || Date.now() < this.cleanAfter || !existsSync(join(this.home, 'secrets', 'helping.json')) && !existsSync(join(this.home, 'helper'))) return;
    this.cleanAfter = Date.now() + DOCKER_RECHECK_MS;
    this.cleaned = await this.sandbox.recover([], () => undefined).then(() => true, () => false);
  }

  private show(state: HelpingState['state'], why = ''): void {
    const text = `${state} ${why}`;
    if (text === this.shown && hasState(this.home)) return;
    try {
      saveState(this.home, { state, why, at: Date.now() });
      this.shown = text;
    } catch (error) {
      console.error('[foundry] could not save whether this computer helps:', messageOf(error));
    }
  }

  private call(joined: Joined, action: string, body: Buffer, headers: Record<string, string> = {}, signal?: AbortSignal, maxBytes?: number): Promise<Answer> {
    return this.send(`${joined.url}${HELPER_PATH}${action}`, { body, maxBytes, headers: { authorization: `Bearer ${joined.token}`, ...headers }, signal });
  }

  private async status(joined: Joined): Promise<HelperStatus> {
    const why = inUse(joined.mode, this.presence);
    if (why) return { state: 'resting', why };
    if (Date.now() - this.docker.at > DOCKER_RECHECK_MS || !this.docker.ok) this.docker = { ok: await this.sandbox.ready(), at: Date.now() };
    if (!this.docker.ok || !this.cleaned) return { state: 'resting', why: 'Docker or the Foundry images are missing.' };
    return { state: 'free', why: '' };
  }

  private async ask(joined: Joined): Promise<void> {
    const status = await this.status(joined);
    const answer = await this.call(joined, 'next', Buffer.from(JSON.stringify(status)), {}, this.stopping.signal);
    if (answer.status === 204) { this.show(status.state, status.why); return; }
    if (answer.status === 401) { this.show('offline', 'The center removed this computer. Add it again.'); return; }
    if (answer.status === 503) { this.show('offline', 'Foundry is not running on the center.'); return; }
    if (answer.status !== 200) throw new Error(`it answered ${answer.status}.`);
    const { meta, payload } = unframe(jobSchema, answer.body);
    this.show('busy', meta.kind === 'check' ? 'Running checks.' : 'Running an agent.');
    this.presence.keepAwake(true);
    try {
      await this.work(joined, meta, payload);
    } finally {
      this.presence.keepAwake(false);
    }
  }

  private async work(joined: Joined, job: HelperJob, bundle: Buffer): Promise<void> {
    const cancel = new AbortController();
    const wrapUp = new AbortController();
    const signal = AbortSignal.any([cancel.signal, this.stopping.signal]);
    const line = new Line(joined, job.id, this.call.bind(this), cancel, wrapUp);
    const finished = { now: false };
    const beating = this.beatUntil(finished, line, joined, cancel, signal);
    let result: HelperResult;
    let patch = Buffer.alloc(0);
    try {
      if (job.kind === 'check') {
        result = { kind: 'check', results: (await this.sandbox.runChecks({ runId: job.runId, bundle, rules: job.rules, timeoutMs: job.timeoutMs, signal })).map(entry => ({ ...entry })) };
      } else {
        const done = await this.sandbox.runAgent({
          runId: job.runId, bundle, start: job.start, command: { ...job.command, keep: [] }, prompt: job.prompt, timeoutMs: job.timeoutMs, signal, wrapUp: wrapUp.signal, onStdout: chunk => line.add(chunk),
        }, () => undefined);
        result = { kind: 'agent', code: done.code, stderr: done.stderr, timedOut: done.timedOut };
        patch = Buffer.from(done.patch);
      }
    } catch (error) {
      result = { kind: 'failed', message: messageOf(error).slice(0, 2_000) };
      // Docker may be the reason, so look again before offering help.
      this.docker = { ok: false, at: 0 };
    }
    finished.now = true;
    await beating;
    line.end();
    if (!signal.aborted) await this.deliver(line, result, patch);
    // Stopped by the owner here: say so, or the center waits for nothing.
    else if (!line.over) await line.finish(frame({ kind: 'failed', message: 'It stopped helping.' } satisfies HelperResult), BEAT_TIMEOUT_MS);
  }

  /** Tells the center this computer is still there, with what the agent printed since the last time. */
  private async beatUntil(finished: { readonly now: boolean }, line: Line, joined: Joined, cancel: AbortController, signal: AbortSignal): Promise<void> {
    while (!finished.now && !signal.aborted) {
      await wait(this.pace.beatMs, signal);
      if (signal.aborted) return;
      const latest = readJoined(this.home);
      if (!latest?.on || latest.token !== joined.token) { cancel.abort(new HelperLost('You switched helping off.')); return; }
      await line.flush();
    }
  }

  private async deliver(line: Line, result: HelperResult, patch: Buffer): Promise<void> {
    const until = Date.now() + DELIVER_MS;
    while (!line.over && !this.stopping.signal.aborted && Date.now() < until) {
      // The output goes first: the center reads the agent's answer from it.
      if (await line.flushAll() && await line.finish(frame(result, patch), DELIVER_MS)) return;
      await wait(this.pace.beatMs, this.stopping.signal);
    }
  }
}

/** The connection for one job. Output is sent in order, and never twice. */
class Line {
  private readonly joined: Joined;
  private readonly id: string;
  private readonly call: (joined: Joined, action: string, body: Buffer, headers: Record<string, string>, signal?: AbortSignal, maxBytes?: number) => Promise<Answer>;
  private readonly cancel: AbortController;
  private readonly wrapUp: AbortController;
  /** The center has given up on this job, or cannot be reached. */
  over = false;
  private readonly watchdog: NodeJS.Timeout;
  private waiting: Buffer[] = [];
  private waitingBytes = 0;
  private sending: Buffer | undefined;
  private seq = 1;
  private heardAt = Date.now();

  constructor(joined: Joined, id: string, call: Line['call'], cancel: AbortController, wrapUp: AbortController) {
    this.joined = joined;
    this.id = id;
    this.call = call;
    this.cancel = cancel;
    this.wrapUp = wrapUp;
    // On its own clock, because a request can hang for a while before it fails.
    this.watchdog = setInterval(() => { if (Date.now() - this.heardAt > CUT_OFF_MS) this.giveUp('The center cannot be reached.'); }, 1_000);
  }

  end(): void { clearInterval(this.watchdog); }

  private giveUp(why: string): void {
    this.over = true;
    this.cancel.abort(new HelperLost(why));
  }

  add(chunk: Buffer): void {
    this.waiting.push(chunk);
    this.waitingBytes += chunk.length;
    while (this.waitingBytes > MAX_WAITING && this.waiting.length > 1) this.waitingBytes -= this.waiting.shift()!.length;
  }

  /** True once the center has what was sent. What did not arrive is sent again under the same number. */
  async flush(): Promise<boolean> {
    if (!this.sending) {
      const all = Buffer.concat(this.waiting);
      this.sending = all.subarray(0, MAX_BUFFER);
      this.waiting = all.length > MAX_BUFFER ? [all.subarray(MAX_BUFFER)] : [];
      this.waitingBytes = all.length - this.sending.length;
    }
    try {
      const answer = await this.call(this.joined, 'beat', this.sending, { [JOB_HEADER]: this.id, [SEQ_HEADER]: String(this.seq) }, AbortSignal.timeout(BEAT_TIMEOUT_MS), MAX_REPLY);
      if (answer.status === 410 || answer.status === 401) { this.giveUp('The center no longer needs this.'); return false; }
      if (answer.status !== 200) throw new Error(`The center answered ${answer.status}.`);
      if (beatSchema.parse(JSON.parse(answer.body.toString())).next === 'wrap') this.wrapUp.abort();
      this.heardAt = Date.now();
      this.sending = undefined;
      this.seq += 1;
      return true;
    } catch {
      // Sent again with the next one, until the watchdog gives up.
      return false;
    }
  }

  async flushAll(): Promise<boolean> {
    while (this.sending?.length || this.waiting.length) if (!(await this.flush())) return false;
    return true;
  }

  async finish(body: Buffer, timeoutMs: number): Promise<boolean> {
    try {
      const { status } = await this.call(this.joined, 'result', body, { [JOB_HEADER]: this.id }, AbortSignal.timeout(timeoutMs), MAX_REPLY);
      // Over already: nobody is waiting for it.
      return status === 200 || status === 410 || status === 401;
    } catch {
      return false;
    }
  }
}
