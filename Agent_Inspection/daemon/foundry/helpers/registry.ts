import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { secretsDir } from '../config.ts';
import { ControlError } from '../control.ts';
import { visible } from '../text.ts';

/** The computers allowed to help this Foundry. Only hashes of their keys are kept here. */

export const CODE_LIFE_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;
const MAX_HELPERS = 10;
const MAX_NAME = 60;
const CODE_LENGTH = 10;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const fileSchema = z.object({
  pending: z.object({ codeHash: z.string(), expires: z.number(), attempts: z.number() }).nullable(),
  helpers: z.array(z.object({ id: z.string(), name: z.string(), tokenHash: z.string(), addedAt: z.number() })),
});
type Registry = z.infer<typeof fileSchema>;
export interface HelperInfo { readonly id: string; readonly name: string; readonly addedAt: number }

const registryPath = (home: string): string => join(secretsDir(home), 'helpers.json');
const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const info = ({ id, name, addedAt }: Registry['helpers'][number]): HelperInfo => ({ id, name, addedAt });

function read(home: string): Registry {
  let text: string;
  try {
    text = readFileSync(registryPath(home), 'utf8');
  } catch (error) {
    // Anything else, such as the file being busy, must not look like an empty list: saving that would remove everyone.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { pending: null, helpers: [] };
  }
  try {
    return fileSchema.parse(JSON.parse(text));
  } catch {
    // Refusing everyone is safe: each computer can be added again.
    return { pending: null, helpers: [] };
  }
}

/** Written by Waystation and by Foundry, so it is swapped in whole. */
export function writeSecret(path: string, value: unknown): void {
  const draft = `${path}.${process.pid}.tmp`;
  writeFileSync(draft, JSON.stringify(value), { mode: 0o600 });
  renameSync(draft, path);
}

function write(home: string, registry: Registry): void {
  mkdirSync(secretsDir(home), { recursive: true, mode: 0o700 });
  writeSecret(registryPath(home), registry);
}

export const listHelpers = (home: string): HelperInfo[] => read(home).helpers.map(info);

/** A new code replaces the one before it. */
export function offerCode(home: string, now: number): { code: string; expires: number } {
  const registry = read(home);
  if (registry.helpers.length >= MAX_HELPERS) throw new ControlError(`At most ${MAX_HELPERS} computers can help. Remove one first.`);
  const code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  const expires = now + CODE_LIFE_MS;
  write(home, { ...registry, pending: { codeHash: hash(code), expires, attempts: 0 } });
  return { code, expires };
}

/** Trades a one-time code for a key of its own. Null when the code is wrong, used up or too old. */
export function claimCode(home: string, code: string, rawName: string, now: number): string | null {
  const registry = read(home);
  const { pending } = registry;
  if (!pending) return null;
  if (now > pending.expires) { write(home, { ...registry, pending: null }); return null; }
  if (!same(hash(code.trim().toUpperCase()), pending.codeHash)) {
    const attempts = pending.attempts + 1;
    write(home, { ...registry, pending: attempts >= MAX_ATTEMPTS ? null : { ...pending, attempts } });
    return null;
  }
  const token = randomBytes(32).toString('base64url');
  const name = visible(rawName).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME) || 'Computer';
  // Adding the same computer again replaces its old key.
  const others = registry.helpers.filter(helper => helper.name !== name);
  write(home, { pending: null, helpers: [...others, { id: randomUUID(), name, tokenHash: hash(token), addedAt: now }] });
  return token;
}

export function helperFor(home: string, token: string): HelperInfo | undefined {
  const wanted = hash(token);
  const found = read(home).helpers.find(helper => same(helper.tokenHash, wanted));
  return found && info(found);
}

export function removeHelper(home: string, id: string): void {
  const registry = read(home);
  if (!registry.helpers.some(helper => helper.id === id)) throw new ControlError('That computer is not on the list anymore.');
  write(home, { ...registry, helpers: registry.helpers.filter(helper => helper.id !== id) });
}
