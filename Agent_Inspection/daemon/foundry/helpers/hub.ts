import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import type { Log } from '../dispatcher.ts';
import { claimCode, helperFor, listHelpers, type HelperInfo } from './registry.ts';
import { HELPER_PATH, HelperLost, JOB_HEADER, MAX_BEAT_BYTES, MAX_RESULT_BYTES, SEQ_HEADER, WireError, frame, pairSchema, resultSchema, statusSchema, unframe, type HelperJob, type HelperResult, type HelperStatus } from './wire.ts';

/**
 * The center's side of helper computers: hands out jobs and takes back results. Runs inside Foundry and listens only on this
 * machine; the remote gateway passes helpers through to it.
 */

/** A helper asks for work every few seconds. Silent for this long means it is gone. */
const SILENT_MS = 20_000;
/** Longer once it has a job: a short network break should not throw work away. */
const LOST_MS = 90_000;
/** A helper that failed or vanished is left alone for a while. */
const AVOID_MS = 10 * 60_000;
/** Slowest connection worth waiting for while a repo is on its way, in bytes per second. */
const SLOWEST = 100_000;
const SWEEP_MS = 2_000;
const SAVE_MS = 10_000;
const MAX_SMALL_BYTES = 16 * 1024;

export interface HubJob { readonly make: (id: string) => HelperJob; readonly bundle: Buffer; readonly signal: AbortSignal; readonly wrapUp?: AbortSignal; readonly onStdout?: (chunk: Buffer) => void }

interface Assignment {
  readonly id: string; readonly job: HubJob; readonly message: HelperJob;
  taken: boolean; heardAt: number; lastSeq: number;
  settle(result: HelperResult | Error, payload?: Buffer): void;
}
interface Seat { status: HelperStatus; seenAt: number; avoidUntil: number; work: Assignment | null }

const liveSchema = z.object({
  port: z.number().int().positive(), pid: z.number(),
  seats: z.array(z.object({ id: z.string(), state: z.enum(['free', 'busy', 'resting']), why: z.string(), seenAt: z.number(), runId: z.string().nullable() })),
});
export type HubState = z.infer<typeof liveSchema>;
const statePath = (home: string): string => join(home, 'helpers-live.json');

/** What the running hub last said about itself. Null when none has run. */
export function readHubState(home: string): HubState | null {
  try {
    return liveSchema.parse(JSON.parse(readFileSync(statePath(home), 'utf8')));
  } catch {
    return null;
  }
}

class Refused extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function bodyOf(request: IncomingMessage, limit: number, onProgress: () => void = () => undefined): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new Refused(413, 'That is too large.');
    chunks.push(chunk);
    onProgress();
  }
  return Buffer.concat(chunks);
}

function parsed<S extends z.ZodType>(schema: S, body: Buffer): z.output<S> {
  let raw: unknown;
  try { raw = JSON.parse(body.toString()); } catch { throw new Refused(400, 'Send JSON.'); }
  const result = schema.safeParse(raw);
  if (!result.success) throw new Refused(400, 'Both computers need the same version of Waystation.');
  return result.data;
}

/** Before the first sign of life, the helper is still receiving the repo. */
function patience({ taken, lastSeq, job }: Assignment): number {
  if (!taken) return SILENT_MS;
  return lastSeq ? LOST_MS : LOST_MS + (job.bundle.length / SLOWEST) * 1_000;
}

const reply = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
};

export class HelperHub {
  private readonly home: string;
  private readonly log: Log;
  private readonly now: () => number;
  private readonly seats = new Map<string, Seat>();
  private server: Server | undefined;
  private timer: NodeJS.Timeout | undefined;
  private port = 0;
  private savedAt = 0;

  constructor(options: { readonly home: string; readonly log: Log; readonly now: () => number }) {
    this.home = options.home;
    this.log = options.log;
    this.now = options.now;
  }

  async start(): Promise<void> {
    const server = createServer((request, response) => {
      this.answer(request, response).catch((error: unknown) => {
        if (response.headersSent) { response.destroy(); return; }
        if (error instanceof Refused) reply(response, error.status, { error: error.message });
        else if (error instanceof WireError) reply(response, 400, { error: error.message });
        else { this.log('a helper request failed', { error: error instanceof Error ? error.message : String(error) }); reply(response, 500, { error: 'Foundry could not handle that.' }); }
      });
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject).listen(0, '127.0.0.1', () => resolve()); });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    this.timer = setInterval(() => this.sweep(), SWEEP_MS);
    this.timer.unref();
    this.save();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.seats.forEach(seat => seat.work?.settle(new HelperLost('Foundry is stopping.')));
    const { server } = this;
    this.server = undefined;
    rmSync(statePath(this.home), { force: true });
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>(resolve => { server.close(() => resolve()); });
  }

  private freeSeats(): [string, Seat][] {
    const now = this.now();
    return [...this.seats].filter(([, seat]) => !seat.work && seat.status.state === 'free' && now - seat.seenAt < SILENT_MS && now >= seat.avoidUntil);
  }

  free(): number { return this.server ? this.freeSeats().length : 0; }

  /** How many checks the helpers can do at once, counting those they are doing. */
  checkRoom(): number { return this.free() + [...this.seats.values()].filter(seat => seat.work?.message.kind === 'check').length; }

  /** Runs a job on a free helper. Rejects with HelperLost if none can do it, or the chosen one goes away. */
  run(job: HubJob): Promise<{ result: Exclude<HelperResult, { kind: 'failed' }>; payload: Buffer }> {
    const [chosen] = this.freeSeats();
    if (!chosen) return Promise.reject(new HelperLost('No other computer is free.'));
    const [helperId, seat] = chosen;
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const cancel = (): void => work.settle(job.signal.reason instanceof Error ? job.signal.reason : new Error('Stopped.'));
      const work: Assignment = {
        id, job, message: job.make(id), taken: false, heardAt: this.now(), lastSeq: 0,
        settle: (result, payload = Buffer.alloc(0)) => {
          if (seat.work !== work) return;
          seat.work = null;
          job.signal.removeEventListener('abort', cancel);
          const error = result instanceof Error ? result : result.kind === 'failed' ? new HelperLost(`The other computer could not do it: ${result.message}`) : null;
          if (error instanceof HelperLost) seat.avoidUntil = this.now() + AVOID_MS;
          this.save();
          if (error) reject(error);
          else resolve({ result: result as Exclude<HelperResult, { kind: 'failed' }>, payload });
        },
      };
      seat.work = work;
      job.signal.addEventListener('abort', cancel, { once: true });
      if (job.signal.aborted) { cancel(); return; }
      this.log('handed to another computer', { computer: this.nameOf(helperId), run: work.message.runId, kind: work.message.kind });
      this.save();
    });
  }

  private nameOf(id: string): string { return listHelpers(this.home).find(helper => helper.id === id)?.name ?? id; }

  private sweep(): void {
    const now = this.now();
    const allowed = new Set(listHelpers(this.home).map(helper => helper.id));
    for (const [id, seat] of this.seats) {
      const silentFor = seat.work ? patience(seat.work) : 0;
      if (!allowed.has(id)) { seat.work?.settle(new HelperLost('That computer was removed.')); this.seats.delete(id); }
      else if (seat.work && now - seat.work.heardAt > silentFor) seat.work.settle(new HelperLost('The other computer went away.'));
    }
    if (now - this.savedAt > SAVE_MS) this.save();
  }

  private save(): void {
    if (!this.server) return;
    this.savedAt = this.now();
    const seats = [...this.seats].map(([id, { status, seenAt, work }]) => ({ id, state: work ? 'busy' as const : status.state, why: status.why, seenAt, runId: work?.message.runId ?? null }));
    const draft = `${statePath(this.home)}.tmp`;
    try {
      writeFileSync(draft, JSON.stringify({ port: this.port, pid: process.pid, seats } satisfies HubState), { mode: 0o600 });
      renameSync(draft, statePath(this.home));
    } catch (error) {
      // Windows can briefly refuse while the file is being read. The next save repairs it.
      this.log('could not save the list of helpers', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Web pages always send an origin. Helpers come through the gateway, which leaves it out.
    if (request.headers.origin) throw new Refused(403, 'Not for browsers.');
    if (request.method !== 'POST' || !request.url?.startsWith(HELPER_PATH)) throw new Refused(404, 'Not found.');
    const action = request.url.slice(HELPER_PATH.length);
    if (action === 'pair') {
      const { code, name } = parsed(pairSchema, await bodyOf(request, MAX_SMALL_BYTES));
      const token = claimCode(this.home, code, name, this.now());
      if (!token) throw new Refused(403, 'That code is wrong or too old. Get a new one on the center.');
      this.log('another computer may help now', { name });
      return reply(response, 200, { token });
    }
    const helper = this.helperOf(request);
    if (action === 'next') return this.next(helper, request, response);
    if (action === 'beat') return this.beat(helper, request, response);
    if (action === 'result') return this.result(helper, request, response);
    throw new Refused(404, 'Not found.');
  }

  private helperOf(request: IncomingMessage): HelperInfo {
    const helper = helperFor(this.home, /^Bearer (\S+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '');
    if (!helper) throw new Refused(401, 'This computer may not help here anymore. Add it again.');
    return helper;
  }

  private async next(helper: HelperInfo, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const status = parsed(statusSchema, await bodyOf(request, MAX_SMALL_BYTES));
    // It may have been removed while the message was still arriving.
    this.helperOf(request);
    const before = this.seats.get(helper.id);
    const seat: Seat = before ?? { status, seenAt: 0, avoidUntil: 0, work: null };
    const changed = !before || before.status.state !== status.state || before.status.why !== status.why;
    seat.status = status;
    seat.seenAt = this.now();
    this.seats.set(helper.id, seat);
    // It asks for new work while it should still be busy, so it restarted and lost the old job.
    if (seat.work?.taken) seat.work.settle(new HelperLost('The other computer started over.'));
    if (changed) this.save();
    if (!seat.work || status.state !== 'free') {
      seat.work?.settle(new HelperLost('The other computer is in use again.'));
      response.writeHead(204).end();
      return;
    }
    seat.work.taken = true;
    seat.work.heardAt = this.now();
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' }).end(frame(seat.work.message, seat.work.job.bundle));
  }

  private workOf(helper: HelperInfo, request: IncomingMessage): Assignment {
    const seat = this.seats.get(helper.id);
    if (!seat?.work?.taken || seat.work.id !== request.headers[JOB_HEADER]) throw new Refused(410, 'That job is over.');
    seat.seenAt = this.now();
    seat.work.heardAt = this.now();
    return seat.work;
  }

  private async beat(helper: HelperInfo, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const before = this.workOf(helper, request);
    const output = await bodyOf(request, MAX_BEAT_BYTES, () => { before.heardAt = this.now(); });
    // Again, because the job can end, or the helper be removed, while its output is still arriving.
    const work = this.workOf(this.helperOf(request), request);
    const seq = Number(request.headers[SEQ_HEADER]);
    if (!Number.isSafeInteger(seq) || seq < 1) throw new Refused(400, 'The message has no number.');
    // A message sent again after a lost answer must not count twice.
    if (seq > work.lastSeq) {
      work.lastSeq = seq;
      if (output.length) work.job.onStdout?.(output);
    }
    reply(response, 200, { next: work.job.wrapUp?.aborted ? 'wrap' : 'go' });
  }

  private async result(helper: HelperInfo, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const before = this.workOf(helper, request);
    const { meta, payload } = unframe(resultSchema, await bodyOf(request, MAX_RESULT_BYTES, () => { before.heardAt = this.now(); }));
    const work = this.workOf(this.helperOf(request), request);
    if (meta.kind !== 'failed' && meta.kind !== work.message.kind) throw new Refused(400, 'That is not the result of this job.');
    reply(response, 200, { ok: true });
    work.settle(meta, payload);
  }
}
