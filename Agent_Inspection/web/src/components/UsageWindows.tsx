import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.ts';
import { formatTokens, formatUsd, timeAgo } from '../format.ts';
import type { ComputedWindow, PlanLimit, UsageWindowsReport, VendorWindows } from '../../../daemon/usage/windowTypes.ts';
import { Icon } from './Icon.tsx';
import { managedProvider } from '../../../shared/agentProviders.ts';
import { useProviders } from '../useProviders.ts';

/** The daemon caches the report for a minute, so polling faster gains nothing. */
const POLL_MS = 60_000;
/** Re-render "resets in" text between polls. */
const TICK_MS = 30_000;
const WARN_PERCENT = 75;
const FULL_PERCENT = 90;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "2h 14m", "3d 4h", "12m", "under 1m". */
export function formatDuration(ms: number): string {
  if (ms < MINUTE) return 'under 1m';
  const days = Math.floor(ms / DAY);
  const hours = Math.floor((ms % DAY) / HOUR);
  const minutes = Math.floor((ms % HOUR) / MINUTE);
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

export function resetText(resetsAt: number | undefined, now: number): string | undefined {
  if (resetsAt === undefined) return undefined;
  return resetsAt <= now ? 'Window has reset since this reading' : `Resets in ${formatDuration(resetsAt - now)}`;
}

export function meterLevel(percent: number): 'ok' | 'warn' | 'full' {
  if (percent >= FULL_PERCENT) return 'full';
  return percent >= WARN_PERCENT ? 'warn' : 'ok';
}

const FIVE_HOUR = 'five_hour';
const WEEKLY: Readonly<Record<string, string>> = { claude: 'seven_day', codex: 'weekly' };

const vendorName = (vendor: VendorWindows) => managedProvider(vendor.vendor)?.label ?? vendor.vendor;
const percentOf = (limit: PlanLimit) => limit.usedPercent !== undefined && Number.isFinite(limit.usedPercent)
  ? Math.min(100, Math.max(0, limit.usedPercent)) : undefined;

/** Five-hour and weekly first, then anything else the provider reported. */
function sortedLimits(vendor: VendorWindows): PlanLimit[] {
  const rank = (limit: PlanLimit) => (limit.window === FIVE_HOUR ? 0 : limit.window === WEEKLY[vendor.vendor] ? 1 : 2);
  return [...vendor.limits].sort((a, b) => rank(a) - rank(b));
}

/** Older readings say so: the page itself may have refreshed much later than the provider last reported. */
const STALE_READING_MS = 15 * MINUTE;

export function limitNote(limit: PlanLimit, now: number): string {
  const read = `read ${timeAgo(limit.observedAt, now)}`;
  if (limit.resetsAt !== undefined && limit.resetsAt <= now) return `Has reset since, ${read}`;
  const reset = resetText(limit.resetsAt, now);
  const status = limit.status === 'rejected' ? 'Limit reached' : limit.status === 'allowed_warning' ? 'Close to limit' : undefined;
  const note = [status, reset].filter(Boolean).join('. ') || (limit.status === 'allowed' ? 'Within limit' : 'Reset time not reported');
  return now - limit.observedAt > STALE_READING_MS ? `${note}, ${read}` : note;
}

function LimitRow({ limit, now }: { readonly limit: PlanLimit; readonly now: number }) {
  const expired = limit.resetsAt !== undefined && limit.resetsAt <= now;
  const percent = percentOf(limit);
  const level = limit.status === 'rejected' ? 'full' : limit.status === 'allowed_warning' ? 'warn' : percent === undefined ? 'ok' : meterLevel(percent);
  const value = percent === undefined ? '—' : `${Math.round(percent)}%`;
  return <li className={`limit-row limit-${expired ? 'expired' : level}`}>
    <span className="limit-label">{limit.label}</span>
    {percent === undefined
      ? <span className="limit-track" aria-hidden="true" />
      : <span className="limit-track" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)} aria-valuetext={`${value} ${expired ? 'at the last reading, window has since reset' : 'used'}. ${limitNote(limit, now)}`} aria-label={`${limit.label} plan usage`}><span style={{ width: `${percent}%` }} /></span>}
    <span className="limit-value">{value}</span>
    <span className="limit-note">{limitNote(limit, now)}</span>
  </li>;
}

function VendorLimits({ vendor, now }: { readonly vendor: VendorWindows; readonly now: number }) {
  return <article className="limit-vendor" aria-labelledby={`limits-${vendor.vendor}`}>
    <header><h3 id={`limits-${vendor.vendor}`}>{vendorName(vendor)}</h3>{vendor.planType && <span>{vendor.planType}</span>}</header>
    <div>
      {vendor.limits.length > 0 && <ul className="limit-rows">{sortedLimits(vendor).map((limit) => <LimitRow key={limit.window} limit={limit} now={now} />)}</ul>}
      {vendor.message && <p className="usage-footnote">{vendor.message}</p>}
    </div>
  </article>;
}

const cacheWrite = (window: ComputedWindow) => window.tokens.cacheWrite5m + window.tokens.cacheWrite1h;

/** Local token counts: exact, but only worth reading when something looks off, so they stay folded. */
function TokenDetails({ vendors, now }: { readonly vendors: readonly VendorWindows[]; readonly now: number }) {
  const rows = vendors.flatMap((vendor) => [
    ...(vendor.block ? [{ key: `${vendor.vendor}-block`, name: vendorName(vendor), period: `Current 5 hours. ${resetText(vendor.block.end, now) ?? ''}`, window: vendor.block }] : []),
    ...(vendor.week.totalTokens > 0 ? [{ key: `${vendor.vendor}-week`, name: vendorName(vendor), period: 'Last 7 days', window: vendor.week }] : []),
  ]);
  return <details className="usage-details">
    <summary><Icon name="chevronDown" size={14} />Token details</summary>
    {rows.length > 0 && <div className="spend-table-wrap"><table className="spend-table usage-token-table"><caption className="sr-only">Tokens recorded on this machine, by provider</caption>
      <thead><tr><th scope="col">Provider</th><th scope="col" className="num">Input</th><th scope="col" className="num">Output</th><th scope="col" className="num">Cache read</th><th scope="col" className="num">Cache write</th><th scope="col" className="num">Requests</th><th scope="col" className="num">Spend</th></tr></thead>
      <tbody>{rows.map(({ key, name, period, window }) => <tr key={key}>
        <td><strong>{name}</strong><small>{period}</small></td>
        <td className="num">{formatTokens(window.tokens.input)}</td><td className="num">{formatTokens(window.tokens.output)}</td>
        <td className="num">{formatTokens(window.tokens.cacheRead)}</td><td className="num">{formatTokens(cacheWrite(window))}</td>
        <td className="num">{window.requests}</td>
        <td className="num">{window.costUsd === undefined ? '—' : formatUsd(window.costUsd)}{window.costUsd !== undefined && window.unpricedTokens > 0 && <small>some tokens unpriced</small>}</td>
      </tr>)}</tbody></table></div>}
    <p className="usage-footnote">These counts cover this machine only, and Copilot counts cover sessions launched in Waystation. Plan percentages come from each provider and can include your other devices and apps. Dollar amounts use API list prices; Copilot is not converted to dollars. A 5-hour block starts at the hour of your first request after the last one ended.</p>
  </details>;
}

interface UsageWindowsProps {
  /** Bump to reload now (the page's Refresh button). */
  readonly refreshKey?: number;
}

export function UsageWindows({ refreshKey = 0 }: UsageWindowsProps) {
  const { providers } = useProviders();
  const [report, setReport] = useState<UsageWindowsReport>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api.usageWindows();
      setReport(result.windows);
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
      setNow(Date.now());
    }
  }, []);

  useEffect(() => {
    void load();
    const poll = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(poll);
  }, [load, refreshKey, providers]);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(tick);
  }, []);

  const shown = report?.vendors.filter((vendor) => vendor.limits.length > 0 || vendor.message) ?? [];
  const silent = report?.vendors.filter((vendor) => !shown.includes(vendor)) ?? [];

  return <section className="workspace-panel" aria-labelledby="ops-limits" aria-busy={loading}>
    <div className="section-heading"><div><h2 id="ops-limits">Plan limits</h2><p>{report ? `Updated ${timeAgo(report.generatedAt, now)}` : 'How much of each plan you’ve used.'}</p></div></div>
    {error && <div className="detail-load-error" role="alert"><p>Couldn’t update plan usage. {error}</p><button className="btn" disabled={loading} onClick={() => void load()}>Try again</button></div>}
    {!report && !error && <div className="workspace-loading" role="status"><Icon name="clock" />Reading plan usage…</div>}
    {report && <>
      {shown.length > 0 && <div className="limit-vendors">{shown.map((vendor) => <VendorLimits key={vendor.vendor} vendor={vendor} now={now} />)}</div>}
      {silent.length > 0 && <p className="usage-footnote">No limits reported yet: {silent.map(vendorName).join(', ')}.</p>}
      <TokenDetails vendors={report.vendors} now={now} />
    </>}
  </section>;
}
