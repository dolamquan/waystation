import { describe, expect, it, vi } from 'vitest';

// The real client reads the page URL on import; these helpers never call it.
vi.mock('../web/src/api.ts', () => ({ api: {} }));
const { formatDuration, meterLevel, resetText } = await import('../web/src/components/UsageWindows.tsx');

const MIN = 60_000;
const HOUR = 60 * MIN;

describe('plan limit display helpers', () => {
  it('formats time until reset compactly', () => {
    expect(formatDuration(2 * HOUR + 14 * MIN + 30_000)).toBe('2h 14m');
    expect(formatDuration(3 * 24 * HOUR + 4 * HOUR)).toBe('3d 4h');
    expect(formatDuration(2 * 24 * HOUR)).toBe('2d');
    expect(formatDuration(5 * HOUR)).toBe('5h');
    expect(formatDuration(12 * MIN)).toBe('12m');
    expect(formatDuration(10_000)).toBe('under 1m');
  });

  it('says when a window resets, or that it already has', () => {
    const now = 1_000_000_000;
    expect(resetText(now + 90 * MIN, now)).toBe('Resets in 1h 30m');
    expect(resetText(now - MIN, now)).toBe('Window has reset since this reading');
    expect(resetText(undefined, now)).toBeUndefined();
  });

  it('colors the meter by how close the window is to its limit', () => {
    expect(meterLevel(10)).toBe('ok');
    expect(meterLevel(75)).toBe('warn');
    expect(meterLevel(95)).toBe('full');
  });
});

describe('weekly spend chart', () => {
  it('always spans seven days ending today, with zero for days without usage', async () => {
    const { lastWeek } = await import('../web/src/components/UsageSpend.tsx');
    const now = new Date(2026, 2, 2, 9).getTime();
    const days = lastWeek([{ day: '2026-02-27', tokens: 5, costUsd: 1 }], now);
    expect(days.map((day) => day.day)).toEqual(['2026-02-24', '2026-02-25', '2026-02-26', '2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02']);
    expect(days[3].costUsd).toBe(1);
    expect(days[6]).toEqual({ day: '2026-03-02', tokens: 0, costUsd: 0 });
  });
});

describe('plan limit notes', () => {
  const now = 1_800_000_000_000;
  const limit = { window: 'weekly', label: 'Weekly', usedPercent: 80, resetsAt: now + 90 * 60_000, observedAt: now, source: 'codex' as const };
  it('names the warning in words and dates old readings', async () => {
    const { limitNote } = await import('../web/src/components/UsageWindows.tsx');
    expect(limitNote(limit, now)).toBe('Resets in 1h 30m');
    expect(limitNote({ ...limit, status: 'allowed_warning' }, now)).toBe('Close to limit. Resets in 1h 30m');
    expect(limitNote({ ...limit, observedAt: now - 3 * 3_600_000 }, now)).toMatch(/^Resets in 1h 30m, read 3h/);
    expect(limitNote({ ...limit, resetsAt: now - 1 }, now)).toMatch(/^Has reset since/);
  });
});
