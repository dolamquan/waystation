import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ControlError } from '../control.ts';
import { Store, dispatcherRunning } from '../store.ts';
import { readHubState } from './hub.ts';
import { helping, type Helping } from './joined.ts';
import { listHelpers, offerCode, type HelperInfo } from './registry.ts';

/** What Waystation shows about the computers that work together. */

/** A helper asks for work every few seconds, and the list is saved a little less often. */
const ONLINE_MS = 45_000;

export interface HelperCard extends HelperInfo {
  readonly state: 'free' | 'busy' | 'resting' | 'offline';
  readonly why: string;
  readonly seenAt: number | null;
  /** The ticket it is working on. */
  readonly ticketId: number | null;
}
export interface Computers { readonly name: string; readonly running: boolean; readonly helpers: readonly HelperCard[]; readonly helping: Helping | null }

function ticketOf(home: string, runId: string | null): number | null {
  const path = join(home, 'foundry.db');
  if (!runId || !existsSync(path)) return null;
  const store = new Store(path);
  try {
    return store.allRuns().find(run => `run${run.id}` === runId)?.ticketId ?? null;
  } finally {
    store.close();
  }
}

export function computers(home: string, now: number): Computers {
  const running = dispatcherRunning(home);
  const seats = new Map((running ? readHubState(home)?.seats ?? [] : []).map(seat => [seat.id, seat]));
  const helpers = listHelpers(home).map((helper): HelperCard => {
    const seat = seats.get(helper.id);
    if (!seat || now - seat.seenAt > ONLINE_MS) return { ...helper, state: 'offline', why: '', seenAt: seat?.seenAt ?? null, ticketId: null };
    return { ...helper, state: seat.state, why: seat.why, seenAt: seat.seenAt, ticketId: ticketOf(home, seat.runId) };
  });
  return { name: hostname(), running, helpers, helping: helping(home) };
}

/** Only while Foundry runs, because Foundry is what answers the other computer. */
export function inviteHelper(home: string, now: number): { code: string; expires: number } {
  if (!dispatcherRunning(home)) throw new ControlError('Start Foundry first. The other computer connects to it.');
  return offerCode(home, now);
}
