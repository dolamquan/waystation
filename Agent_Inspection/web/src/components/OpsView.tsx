import { providerLabel, managedProvider } from '../../../shared/agentProviders.ts';
﻿import { AnimatePresence } from 'framer-motion';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type Agent, type AgentTemplate, type Prerequisite, type ScheduleView, type UsageSummary } from '../api.ts';
import { AgentDiscovery } from './AgentDiscovery.tsx';
import { CopilotAccountPanel } from './CopilotAccountPanel.tsx';
import { shortModel } from '../format.ts';
import { Icon } from './Icon.tsx';
import { SpendCapPanel } from './SpendCapPanel.tsx';
import { ConsoleLimitPanel } from './ConsoleLimitPanel.tsx';
import { OvernightPanel } from './OvernightPanel.tsx';
import { RemoteAccessPanel } from './RemoteAccessPanel.tsx';
import { Confirm } from './Modal.tsx';
import { ScheduleForm } from './ScheduleForm.tsx';
import { ScheduleRow } from './ScheduleRow.tsx';
import { PanelEmpty, SectionTabs, type SectionTab } from './SectionTabs.tsx';
import { AgentUsagePanel, SpendPanel } from './UsageSpend.tsx';
import { UsageWindows } from './UsageWindows.tsx';

interface OpsViewProps {
  readonly agents: readonly Agent[];
  readonly onSelect: (id: string) => void;
  readonly defaultCwd?: string;
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
  readonly onNewAgent: () => void;
  /** The section to open on, e.g. Limits from the spend cap banner. */
  readonly initialTab?: OpsTab;
}
interface Loaded {
  readonly usage?: UsageSummary;
  readonly schedules: ScheduleView[];
  readonly templates: AgentTemplate[];
  readonly prerequisites: Prerequisite[];
}
export type OpsTab = 'usage' | 'limits' | 'schedules' | 'overnight' | 'templates' | 'setup';
type ScheduleFilter = 'all' | 'active' | 'paused';

export function OpsView({ agents, onSelect, defaultCwd, notify, onNewAgent, initialTab = 'usage' }: OpsViewProps) {
  const [tab, setTab] = useState<OpsTab>(initialTab);
  const [data, setData] = useState<Loaded>({ schedules: [], templates: [], prerequisites: [] });
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ScheduleFilter>('all');
  const [confirm, setConfirm] = useState<{ title: string; body: string; action: () => Promise<void> }>();
  const [windowsKey, setWindowsKey] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [usage, schedules, templates, prerequisites] = await Promise.all([
        api.usage(7), api.schedules(), api.templates(), api.prerequisites(),
      ]);
      setData({ usage: usage.usage, schedules: schedules.schedules, templates: templates.templates, prerequisites: prerequisites.prerequisites });
      setError(undefined);
      setLoaded(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const act = async (id: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(id);
    try {
      await fn();
      notify(ok);
      await load();
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setBusy(undefined);
    }
  };
  const tabs: readonly SectionTab<OpsTab>[] = [
    { id: 'usage', label: 'Usage', icon: 'usage' },
    { id: 'limits', label: 'Limits', icon: 'shield' },
    { id: 'schedules', label: 'Schedules', icon: 'calendar', count: loaded ? data.schedules.length : undefined },
    { id: 'overnight', label: 'Overnight', icon: 'moon' },
    { id: 'templates', label: 'Templates', icon: 'template', count: loaded ? data.templates.length : undefined },
    { id: 'setup', label: 'Setup checks', icon: 'settings' },
  ];
  const schedules = useMemo(() => data.schedules.filter((s) =>
    (filter === 'all' || s.enabled === (filter === 'active')) &&
    `${s.label} ${s.launch.cwd} ${s.launch.prompt}`.toLowerCase().includes(query.trim().toLowerCase()),
  ), [data.schedules, filter, query]);
  const missing = data.prerequisites.filter((p) => !p.ok).length;
  const createSchedule = () => { setTab('schedules'); setEditingId(undefined); setShowNew(true); };

  return <div className="ops-view ops-workspace">
    <div className="workspace-toolbar">
      <SectionTabs tabs={tabs} value={tab} onChange={setTab} label="Usage and automation sections" panelId="ops-panel" />
      <button className="btn btn-ghost" disabled={loading} onClick={() => { setWindowsKey((k) => k + 1); void load(); }}><Icon name="refresh" size={15} />{loading ? 'Refreshing…' : 'Refresh'}</button>
    </div>
    {error && <div className="detail-load-error" role="alert"><p>Couldn’t load this page. {error}</p><button className="btn" onClick={() => void load()}>Try again</button></div>}
    {!loaded && loading && <div className="workspace-loading" role="status"><Icon name="clock" />Loading usage and schedules…</div>}
    {loaded && <div id="ops-panel" role="tabpanel" aria-label={tabs.find((t) => t.id === tab)?.label} className="ops-tab-panel" aria-busy={loading}>
      {tab === 'usage' && <div className="usage-dashboard">
        <UsageWindows refreshKey={windowsKey} />
        <SpendPanel usage={data.usage} />
        <AgentUsagePanel usage={data.usage} agents={agents} />
      </div>}

      {tab === 'limits' && <div className="usage-dashboard">
        <SpendCapPanel projects={[...new Set(agents.map((agent) => agent.project))].sort()} notify={notify} />
        <ConsoleLimitPanel notify={notify} />
      </div>}

      {tab === 'schedules' && <section className="ops-section workspace-panel" aria-labelledby="ops-schedules">
        <div className="section-heading"><div><h2 id="ops-schedules">Recurring tasks</h2><p>Tasks that run on the days you choose.</p></div><button className="btn btn-go" onClick={createSchedule} disabled={showNew}><Icon name="plus" size={16} />New schedule</button></div>
        <div className="workspace-note"><Icon name="info" size={16} /><span>Times use this machine’s timezone ({Intl.DateTimeFormat().resolvedOptions().timeZone}). Keep Waystation running; missed runs are skipped.</span></div>
        {showNew && <ScheduleForm defaultCwd={defaultCwd} onDone={() => { setShowNew(false); void load(); }} notify={notify} />}
        {data.schedules.length > 0 && <div className="resource-toolbar"><label className="resource-search"><Icon name="search" size={17} /><input type="search" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search schedules" placeholder="Search tasks or projects…" /></label><div className="filter-buttons" aria-label="Schedule status">{(['all', 'active', 'paused'] as const).map((f) => <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f === 'all' ? 'All schedules' : f === 'active' ? 'Active' : 'Paused'}</button>)}</div></div>}
        {data.schedules.length === 0 && !showNew && <PanelEmpty icon="calendar" title="No schedules yet"><p>A daily PR review or a weekly project update is a good place to start.</p><button className="btn btn-go" onClick={createSchedule}><Icon name="plus" size={16} />New schedule</button></PanelEmpty>}
        {data.schedules.length > 0 && schedules.length === 0 && <PanelEmpty icon="search" title="No matching schedules"><p>Try a different search or show all schedules.</p><button className="btn" onClick={() => { setQuery(''); setFilter('all'); }}>Clear filters</button></PanelEmpty>}
        {schedules.length > 0 && <ul className="schedule-list">
          {schedules.map((s) => <li key={s.id}>{editingId === s.id
            ? <ScheduleForm schedule={s} onDone={() => { setEditingId(undefined); void load(); }} notify={notify} />
            : <ScheduleRow schedule={s} busy={busy}
              onToggle={() => void act(s.id, () => api.setScheduleEnabled(s.id, !s.enabled), s.enabled ? 'Schedule paused' : 'Schedule on')}
              onRun={() => void act(s.id, () => api.runSchedule(s.id), `Launched ${s.label}`)}
              onEdit={() => { setShowNew(false); setEditingId(s.id); }}
              onDelete={() => setConfirm({ title: `Delete ${s.label}?`, body: 'It will no longer launch agents. Agents it already launched keep running.', action: () => act(s.id, () => api.deleteSchedule(s.id), 'Schedule deleted') })} />}
          </li>)}
        </ul>}
      </section>}

      {tab === 'overnight' && <OvernightPanel notify={notify} />}

      {tab === 'templates' && <section className="ops-section workspace-panel" aria-labelledby="ops-templates">
        <div className="section-heading"><div><h2 id="ops-templates">Templates</h2><p>Reuse an agent’s model, instructions and task when you start new work.</p></div><button className="btn btn-go" onClick={onNewAgent}><Icon name="plus" size={16} />New agent</button></div>
        <div className="workspace-note"><Icon name="info" size={16} /><span>Create a template with <b>Save as template</b> in New agent. To use one, choose it from the template menu before launching.</span></div>
        {data.templates.length === 0 && <PanelEmpty icon="template" title="No saved setups yet"><p>Save a setup in New agent to use it again later.</p><button className="btn" onClick={onNewAgent}>Open New agent<Icon name="arrow" size={15} /></button></PanelEmpty>}
        {data.templates.length > 0 && <ul className="template-list">{data.templates.map((t) => <li key={t.id} className="template-row"><div><h3>{t.label}</h3><span className="status-pill">{providerLabel(t)} · {t.model ? shortModel(t.model) : 'Default model'}</span>{t.prompt && <p>{t.prompt}</p>}{t.agentName && <small>Agent name: {t.agentName}</small>}{t.instructions && <small>Includes role instructions</small>}</div><button className="icon-btn" disabled={!!busy} aria-label={`Delete ${t.label}`} onClick={() => setConfirm({ title: `Delete ${t.label}?`, body: 'Agents launched from it are not affected.', action: () => act(t.id, () => api.deleteTemplate(t.id), 'Template deleted') })}><Icon name="trash" size={16} /></button></li>)}</ul>}
      </section>}

      {tab === 'setup' && <><RemoteAccessPanel notify={notify} /><CopilotAccountPanel /><AgentDiscovery agents={agents} onSelect={onSelect} notify={notify} /><section className="ops-section workspace-panel" aria-labelledby="ops-prereqs">
        <div className="section-heading"><div><h2 id="ops-prereqs">Setup checks</h2><p>What’s installed on this machine, and what it’s used for.</p></div><span className={`status-pill ${missing ? 'status-warning' : 'status-active'}`}>{missing ? `${missing} to check` : 'All checks passed'}</span></div>
        <div className="workspace-note"><Icon name="info" size={16} /><span>These checks only report what’s installed. Use Refresh to check again after setting up a tool.</span></div>
        <ul className="ops-list setup-list">{data.prerequisites.map((p) => <li key={p.id} className={`ops-row prereq-${p.ok ? 'ok' : 'missing'}`}><span className="prereq-mark"><Icon name={p.ok ? 'check' : 'alert'} size={16} /></span><div className="ops-row-main"><strong>{p.label}</strong><p>{p.purpose}</p><small>{p.detail}</small></div><span className={`status-pill ${p.ok ? 'status-active' : 'status-warning'}`}>{p.ok ? 'Available' : 'Not found'}</span></li>)}</ul>
      </section></>}
    </div>}
    <AnimatePresence>{confirm && <Confirm title={confirm.title} body={confirm.body} confirmLabel="Delete" danger onConfirm={() => void confirm.action()} onClose={() => setConfirm(undefined)} />}</AnimatePresence>
  </div>;
}
