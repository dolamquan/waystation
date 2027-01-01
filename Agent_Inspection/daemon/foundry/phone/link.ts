import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { secretsDir } from '../config.ts';
import { ControlError } from '../control.ts';
import { PhoneMemory } from './memory.ts';
import { Telegram, TelegramError, type Send } from './telegram.ts';

/** Which bot Foundry uses, and the one Telegram account it obeys. */

const CODE_LIFE_MS = 15 * 60_000;
const CODE_BYTES = 8;

const linkSchema = z.object({
  token: z.string(), botName: z.string(),
  owner: z.object({ id: z.number(), name: z.string() }).nullable(),
  linkedAt: z.number(), code: z.string().nullable(), codeExpires: z.number(),
});
export type PhoneLink = z.infer<typeof linkSchema>;

export interface PhoneState {
  readonly status: 'off' | 'waiting' | 'expired' | 'linked';
  readonly botName: string | null;
  readonly name: string | null;
  readonly code: string | null;
  readonly problem: string | null;
}

const connectSchema = z.strictObject({ token: z.string().trim().regex(/^\d+:[\w-]{30,}$/, 'That does not look like a bot token. BotFather shows it as numbers, a colon, then letters.').optional() });
const linkPath = (home: string): string => join(secretsDir(home), 'telegram.json');

export function readLink(home: string): PhoneLink | null {
  try {
    return linkSchema.parse(JSON.parse(readFileSync(linkPath(home), 'utf8')));
  } catch {
    return null;
  }
}

function writeLink(home: string, link: PhoneLink): void {
  mkdirSync(secretsDir(home), { recursive: true, mode: 0o700 });
  // Foundry and Waystation both read this file, so it is swapped in whole.
  const draft = `${linkPath(home)}.${process.pid}.tmp`;
  writeFileSync(draft, JSON.stringify(link), { mode: 0o600 });
  renameSync(draft, linkPath(home));
}

/** Saves the bot and makes a one-time code. Whoever sends that code to the bot becomes its owner. Without a token, the saved bot gets a new code. */
export async function connectPhone(home: string, raw: unknown, now: number, send?: Send): Promise<void> {
  const parsed = connectSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new ControlError(parsed.error.issues[0]?.message ?? 'Paste the bot token.');
  const token = parsed.data.token ?? readLink(home)?.token;
  if (!token) throw new ControlError('Paste the bot token first.');
  const bot = new Telegram(token, send);
  let botName: string;
  try {
    botName = await bot.botName();
    if (await bot.usedElsewhere()) throw new ControlError('Another service already uses this bot. Create a new one with BotFather.');
  } catch (error) {
    if (!(error instanceof TelegramError)) throw error;
    throw new ControlError(error.code === 401 || error.code === 404 ? 'Telegram does not accept this token. Copy it again from BotFather.' : error.message);
  }
  // The tab may not know yet that the last code was just used.
  if (parsed.data.token === undefined && readLink(home)?.owner) throw new ControlError('Your phone is already linked.');
  writeLink(home, { token, botName, owner: null, linkedAt: 0, code: randomBytes(CODE_BYTES).toString('hex'), codeExpires: now + CODE_LIFE_MS });
}

const sameText = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** True if the code was right. It works once. */
export function claimLink(home: string, code: string, owner: { readonly id: number; readonly name: string }, now: number): boolean {
  const link = readLink(home);
  if (!link?.code || link.owner || now > link.codeExpires || !/^[0-9a-f]+$/.test(code) || !sameText(link.code, code)) return false;
  writeLink(home, { ...link, owner, linkedAt: now, code: null });
  return true;
}

export function disconnectPhone(home: string): void { rmSync(linkPath(home), { force: true }); }

export function phoneState(home: string, now: number): PhoneState {
  const link = readLink(home);
  if (!link) return { status: 'off', botName: null, name: null, code: null, problem: null };
  const { botName, owner, code, codeExpires } = link;
  const problem = PhoneMemory.problemIn(home);
  if (owner) return { status: 'linked', botName, name: owner.name, code: null, problem };
  return now > codeExpires ? { status: 'expired', botName, name: null, code: null, problem } : { status: 'waiting', botName, name: null, code, problem };
}
