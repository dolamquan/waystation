import { describe, expect, it } from 'vitest';
import {
  CONSOLE_LIMIT_ENV, ConsoleLimit, DEFAULT_CONSOLE_LIMIT, MAX_CONSOLE_LIMIT, envConsoleLimit, validConsoleLimit,
} from '../daemon/pty/consoleLimit.ts';
import { ConsoleInputError } from '../daemon/pty/types.ts';
import { TowerStore } from '../daemon/store/db.ts';

describe('validConsoleLimit', () => {
  it('accepts whole numbers in range, as numbers or numeric strings', () => {
    expect(validConsoleLimit(24)).toBe(24);
    expect(validConsoleLimit(' 30 ')).toBe(30);
    expect(validConsoleLimit(1)).toBe(1);
    expect(validConsoleLimit(MAX_CONSOLE_LIMIT)).toBe(MAX_CONSOLE_LIMIT);
  });

  it.each([0, -1, 2.5, MAX_CONSOLE_LIMIT + 1, 'abc', '', null, undefined, Number.NaN, Infinity])('rejects %j', (raw) => {
    expect(() => validConsoleLimit(raw)).toThrow(ConsoleInputError);
  });
});

describe('envConsoleLimit', () => {
  it('reads a valid value and ignores a missing or invalid one', () => {
    expect(envConsoleLimit({ [CONSOLE_LIMIT_ENV]: '20' })).toBe(20);
    expect(envConsoleLimit({})).toBeUndefined();
    expect(envConsoleLimit({ [CONSOLE_LIMIT_ENV]: 'lots' })).toBeUndefined();
    expect(envConsoleLimit({ [CONSOLE_LIMIT_ENV]: '9999' })).toBeUndefined();
  });
});

describe('ConsoleLimit', () => {
  it('uses the default until a limit is saved', () => {
    const limit = new ConsoleLimit(new TowerStore(':memory:'), {});
    expect(limit.view()).toMatchObject({ limit: DEFAULT_CONSOLE_LIMIT, source: 'default' });
  });

  it('saves a new limit that a fresh reader sees', () => {
    const store = new TowerStore(':memory:');
    const limit = new ConsoleLimit(store, {});
    expect(limit.set({ limit: 24 })).toMatchObject({ limit: 24, source: 'saved' });
    expect(new ConsoleLimit(store, {}).current()).toBe(24);
  });

  it('refuses an invalid limit and keeps the old one', () => {
    const limit = new ConsoleLimit(new TowerStore(':memory:'), {});
    limit.set({ limit: 20 });
    expect(() => limit.set({ limit: 0 })).toThrow(ConsoleInputError);
    expect(() => limit.set({})).toThrow(ConsoleInputError);
    expect(limit.current()).toBe(20);
  });

  it('lets the environment override a saved limit', () => {
    const store = new TowerStore(':memory:');
    new ConsoleLimit(store, {}).set({ limit: 20 });
    expect(new ConsoleLimit(store, { [CONSOLE_LIMIT_ENV]: '40' }).view()).toMatchObject({ limit: 40, source: 'env' });
  });
});
