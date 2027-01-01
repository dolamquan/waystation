import type { PlanLimit } from '../usage/windowTypes.ts';

/** Keeps part of each plan free for the owner. Side-effect free. */

const DAY_MIN = 24 * 60;
const DEFAULT_REST_MS = 30 * 60_000;

export interface StopLevels { readonly stopAtPercent: number; readonly stopAtWeeklyPercent: number }
export interface Rest { readonly until: number; readonly reason: string }

const isLong = ({ window, windowMinutes }: PlanLimit): boolean => (windowMinutes ?? 0) >= DAY_MIN || /^(?:weekly|seven_day)/.test(window);
/** Extra usage is paid for separately, so it says nothing about the plan. */
export const planLimitsOnly = (limits: readonly PlanLimit[]): PlanLimit[] => limits
  .map(limit => (limit.status === 'rejected' ? { ...limit, usedPercent: 100 } : limit))
  .filter(limit => limit.window !== 'overage' && limit.usedPercent !== undefined);

/** Claude counts some models separately. When one of those is used up, its other models still work. */
const isForOneModel = ({ window }: PlanLimit): boolean => /^seven_day_(?!oauth)/.test(window);

/** How long an agent should rest, or null if it may carry on. The limit that resets last decides. */
export function restFor(limits: readonly PlanLimit[], levels: StopLevels, now: number): Rest | null {
  return planLimitsOnly(limits)
    .filter(limit => !isForOneModel(limit) && limit.usedPercent! >= (isLong(limit) ? levels.stopAtWeeklyPercent : levels.stopAtPercent) && (limit.resetsAt ?? Infinity) > now)
    .map((limit): Rest => ({ until: limit.resetsAt ?? now + DEFAULT_REST_MS, reason: `${Math.round(limit.usedPercent!)}% of its ${limit.label.toLowerCase()} limit is used. The rest is kept for you.` }))
    .reduce<Rest | null>((longest, rest) => (!longest || rest.until > longest.until ? rest : longest), null);
}
