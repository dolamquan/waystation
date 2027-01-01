import { useState } from 'react';
import type { Agent, UsageSummary } from '../api.ts';
import { providerLabel } from '../../../shared/agentProviders.ts';
import { formatTokens, formatUsd, shortModel } from '../format.ts';
import { Icon } from './Icon.tsx';
import { PanelEmpty } from './SectionTabs.tsx';

const WEEK_DAYS = 7;
const TOP_AGENTS = 5;
/** Smallest visible bar, so a day with little spend still shows. */
const MIN_BAR_PERCENT = 3;

type UsageDay = UsageSummary['byDay'][number];

const dayKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/** The last seven days, oldest first. Days without recorded usage are zero, so the chart always spans a week. */
export function lastWeek(byDay: readonly UsageDay[], now: number): UsageDay[] {
  const today = new Date(now);
  return Array.from({ length: WEEK_DAYS }, (_, index) => {
    const day = dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (WEEK_DAYS - 1 - index)));
    return byDay.find((entry) => entry.day === day) ?? { day, tokens: 0, costUsd: 0 };
  });
}

export function SpendPanel({ usage }: { readonly usage?: UsageSummary }) {
  const days = lastWeek(usage?.byDay ?? [], Date.now());
  const today = days[days.length - 1];
  const cost = days.reduce((sum, day) => sum + day.costUsd, 0);
  const tokens = days.reduce((sum, day) => sum + day.tokens, 0);
  const maxCost = Math.max(...days.map((day) => day.costUsd));
  return <section className="workspace-panel" aria-labelledby="ops-spend">
    <div className="section-heading"><div><h2 id="ops-spend">Spending</h2><p>Estimated from list prices. A subscription may bill differently.</p></div></div>
    <div className="usage-spend">
      <dl className="usage-totals">
        <div><dt>Today</dt><dd>{formatUsd(today.costUsd)}</dd></div>
        <div><dt>Last 7 days</dt><dd>{formatUsd(cost)}</dd><dd className="usage-totals-note">{formatTokens(tokens)} tokens</dd></div>
      </dl>
      <ol className="spend-columns" aria-label="Estimated spend per day">{days.map((day) => <li key={day.day}>
        <span className="spend-column-value">{day.costUsd > 0 ? formatUsd(day.costUsd) : <span className="sr-only">No spend</span>}</span>
        <span className="spend-column-track"><span style={{ height: day.costUsd > 0 ? `${Math.max(MIN_BAR_PERCENT, Math.round(day.costUsd / maxCost * 100))}%` : 0 }} /></span>
        <span className="spend-column-day">{day === today ? 'Today' : new Date(`${day.day}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short' })}</span>
      </li>)}</ol>
    </div>
  </section>;
}

export function AgentUsagePanel({ usage, agents }: { readonly usage?: UsageSummary; readonly agents: readonly Agent[] }) {
  const [showAll, setShowAll] = useState(false);
  const [query, setQuery] = useState('');
  const rows = usage?.byAgent ?? [];
  const needle = query.trim().toLowerCase();
  const visible = showAll
    ? rows.filter((row) => `${row.name} ${row.project} ${row.model ?? ''}`.toLowerCase().includes(needle))
    : rows.slice(0, TOP_AGENTS);
  // Unknown usage is named, never counted as zero spend or zero tokens.
  const unmeasured = [...new Set(agents.filter((agent) => agent.observation).map((agent) => providerLabel(agent)))];
  const toggle = () => { setShowAll((value) => !value); setQuery(''); };
  return <section className="workspace-panel" aria-labelledby="ops-agent-usage">
    <div className="section-heading"><div><h2 id="ops-agent-usage">Top agents</h2><p>Highest spend first, over the last 7 days.</p></div>
      {showAll && <label className="resource-search"><Icon name="search" size={16} /><input type="search" aria-label="Search agent usage" placeholder="Find an agent or project…" value={query} onChange={(event) => setQuery(event.target.value)} /></label>}
    </div>
    {visible.length > 0
      ? <table className="spend-table"><caption className="sr-only">Usage by agent, last 7 days</caption>
        <thead><tr><th scope="col">Agent</th><th scope="col" className="num">Tokens</th><th scope="col" className="num">Spend</th></tr></thead>
        <tbody>{visible.map((row) => <tr key={row.agentId}>
          <td><strong>{row.name}</strong><small>{[row.project, shortModel(row.model ?? undefined)].filter(Boolean).join(' · ')}</small></td>
          <td className="num">{formatTokens(row.tokens)}</td>
          <td className="num">{row.priced ? formatUsd(row.costUsd) : <span title="This model has no price estimate">—<span className="sr-only">No price estimate</span></span>}</td>
        </tr>)}</tbody></table>
      : <PanelEmpty icon={needle ? 'search' : 'crew'} title={needle ? 'No matching agents' : 'No agent usage yet'}><p>{needle ? 'Try another agent name, model or project.' : 'Usage is recorded automatically as your agents work.'}</p></PanelEmpty>}
    {rows.length > TOP_AGENTS && <button className="btn btn-small usage-show-all" aria-expanded={showAll} onClick={toggle}>{showAll ? 'Show fewer' : `Show all ${rows.length} agents`}</button>}
    {unmeasured.length > 0 && <p className="usage-footnote">Not included, because they don’t report usage: {unmeasured.join(', ')}.</p>}
  </section>;
}
