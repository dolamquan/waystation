import type { TowerStore } from '../store/db.ts';
import { ConsoleInputError } from './types.ts';

/** Running consoles allowed at once unless the operator sets another number. Each one is a live CLI process. */
export const DEFAULT_CONSOLE_LIMIT = 12;
export const MIN_CONSOLE_LIMIT = 1;
/** A backstop so a runaway agent or automation can never spawn processes without end. */
export const MAX_CONSOLE_LIMIT = 64;
/** Overrides the saved setting when set, for machines configured from the environment. */
export const CONSOLE_LIMIT_ENV = 'AGENT_TOWER_MAX_CONSOLES';

const SETTINGS_ID = 'console_limit';

export type ConsoleLimitSource = 'default' | 'saved' | 'env';

export interface ConsoleLimitView {
  readonly limit: number;
  readonly source: ConsoleLimitSource;
  readonly min: number;
  readonly max: number;
  readonly defaultLimit: number;
}

/** A whole number within the allowed range. Throws ConsoleInputError with a message fit to show the operator. */
export function validConsoleLimit(raw: unknown): number {
  const value = typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : raw;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_CONSOLE_LIMIT || value > MAX_CONSOLE_LIMIT) {
    throw new ConsoleInputError(`The console limit must be a whole number from ${MIN_CONSOLE_LIMIT} to ${MAX_CONSOLE_LIMIT}.`);
  }
  return value;
}

/** The limit from the environment, or undefined when it is unset or not a valid number. */
export function envConsoleLimit(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env[CONSOLE_LIMIT_ENV];
  if (raw === undefined || raw.trim() === '') return undefined;
  try {
    return validConsoleLimit(raw);
  } catch {
    return undefined;
  }
}

/** The running-console limit: the environment wins, then the saved setting, then the default. */
export class ConsoleLimit {
  constructor(private readonly store: TowerStore, private readonly env: NodeJS.ProcessEnv = process.env) {}

  view(): ConsoleLimitView {
    const fromEnv = envConsoleLimit(this.env);
    const saved = this.saved();
    const [limit, source]: [number, ConsoleLimitSource] =
      fromEnv !== undefined ? [fromEnv, 'env'] : saved !== undefined ? [saved, 'saved'] : [DEFAULT_CONSOLE_LIMIT, 'default'];
    return { limit, source, min: MIN_CONSOLE_LIMIT, max: MAX_CONSOLE_LIMIT, defaultLimit: DEFAULT_CONSOLE_LIMIT };
  }

  current(): number {
    return this.view().limit;
  }

  set(raw: unknown): ConsoleLimitView {
    const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const limit = validConsoleLimit(body.limit);
    this.store.saveRecord('settings', { id: SETTINGS_ID, limit });
    this.store.audit('console_limit', SETTINGS_ID, { limit });
    return this.view();
  }

  private saved(): number | undefined {
    const record = this.store.loadRecord<{ id: string; limit?: unknown }>('settings', SETTINGS_ID);
    if (!record) return undefined;
    try {
      return validConsoleLimit(record.limit);
    } catch {
      return undefined;
    }
  }
}
