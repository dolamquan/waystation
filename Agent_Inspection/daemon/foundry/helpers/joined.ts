import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { secretsDir } from '../config.ts';
import { ControlError, isStarting, wanted } from '../control.ts';
import { dispatcherRunning } from '../store.ts';
import { writeSecret } from './registry.ts';
import { post, type Post } from './transport.ts';
import { HELPER_PATH, pairedSchema } from './wire.ts';

/** This computer's side: which center it helps, and when. */

const joinedSchema = z.object({ url: z.string(), token: z.string(), on: z.boolean(), mode: z.enum(['idle', 'always']) });
export type Joined = z.infer<typeof joinedSchema>;
const stateSchema = z.object({ state: z.enum(['free', 'busy', 'resting', 'offline']), why: z.string(), at: z.number() });
export type HelpingState = z.infer<typeof stateSchema>;
export interface Helping extends Omit<Joined, 'token'> { readonly state: HelpingState | null }

const joinSchema = z.strictObject({ url: z.string().trim().min(1, 'Enter the center’s address.').max(300), code: z.string().trim().min(1, 'Enter the code.').max(40) });
const settingsSchema = z.strictObject({ on: z.boolean(), mode: z.enum(['idle', 'always']) });

const joinedPath = (home: string): string => join(secretsDir(home), 'helping.json');
const statePath = (home: string): string => join(home, 'helping-state.json');

function readJson<S extends z.ZodType>(schema: S, path: string): z.output<S> | null {
  try {
    return schema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return null;
  }
}

export const readJoined = (home: string): Joined | null => readJson(joinedSchema, joinedPath(home));

export function saveState(home: string, state: HelpingState): void {
  const draft = `${statePath(home)}.tmp`;
  writeFileSync(draft, JSON.stringify(state));
  renameSync(draft, statePath(home));
}

export const hasState = (home: string): boolean => existsSync(statePath(home));

/** Never includes the key. */
export function helping(home: string): Helping | null {
  const joined = readJoined(home);
  return joined && { url: joined.url, on: joined.on, mode: joined.mode, state: readJson(stateSchema, statePath(home)) };
}

/** The key travels to this address, so it has to be encrypted, or not leave the computer at all. */
export function centerAddress(text: string): string {
  const url = URL.parse(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  const local = url?.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if (!url || (url.protocol !== 'https:' && !local)) throw new ControlError('Use the center’s address that starts with https://.');
  return url.origin;
}

export async function joinCenter(home: string, raw: unknown, send: Post = post): Promise<void> {
  const parsed = joinSchema.safeParse(raw);
  if (!parsed.success) throw new ControlError(parsed.error.issues[0]?.message ?? 'Enter the address and the code.');
  // Switched on counts too: it may be starting, or come back by itself after a crash.
  if (dispatcherRunning(home) || wanted(home) || isStarting(home)) throw new ControlError('Foundry is switched on here. Stop it first: a computer is either the center or a helper.');
  const url = centerAddress(parsed.data.url);
  const answer = await send(`${url}${HELPER_PATH}pair`, { body: Buffer.from(JSON.stringify({ code: parsed.data.code, name: hostname() })) }).catch((error: unknown) => {
    throw new ControlError(`Could not reach the center: ${error instanceof Error ? error.message : String(error)}`);
  });
  if (answer.status === 403) throw new ControlError('The center does not accept that code. Get a new one there.');
  if (answer.status === 503) throw new ControlError('Foundry is not running on the center. Start it there first.');
  let token: string | undefined;
  try { token = pairedSchema.parse(JSON.parse(answer.body.toString())).token; } catch { token = undefined; }
  if (answer.status !== 200 || !token) throw new ControlError('That address did not answer like a Foundry center. Check it, and that both computers have the newest Waystation.');
  mkdirSync(secretsDir(home), { recursive: true, mode: 0o700 });
  writeSecret(joinedPath(home), { url, token, on: true, mode: 'idle' } satisfies Joined);
  rmSync(statePath(home), { force: true });
}

export function setHelping(home: string, raw: unknown): void {
  const parsed = settingsSchema.safeParse(raw);
  const joined = readJoined(home);
  if (!parsed.success || !joined) throw new ControlError('This computer is not helping another one.');
  writeSecret(joinedPath(home), { ...joined, ...parsed.data });
}

export function leaveCenter(home: string): void {
  rmSync(joinedPath(home), { force: true });
  rmSync(statePath(home), { force: true });
}
