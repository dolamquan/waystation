import { useCallback, useEffect, useState } from 'react';
import { api, type OvernightRound, type OvernightView } from '../api.ts';
import { formatUsd } from '../format.ts';
import { Icon } from './Icon.tsx';
import { PanelEmpty } from './SectionTabs.tsx';

const POLL_RUNNING_MS = 5_000;
const POLL_IDLE_MS = 30_000;

/** Unsaved edits. Kept by the panel so a refresh, an error or a run starting never loses them. */
interface PlanDraft {
  readonly goals: string;
  readonly baseGoals: string;
  readonly newTasks: string;
}

interface PlanFormProps {
  readonly plan: NonNullable<OvernightView['plan']>;
  readonly draft?: PlanDraft;
  readonly disabled: boolean;
  readonly onChange: (draft: PlanDraft | undefined) => void;
  readonly onSave: (draft: PlanDraft) => void;
}

/** What the loop should work on. Goals are replaced; tasks are added to the ones already waiting. */
function PlanForm({ plan, draft, disabled, onChange, onSave }: PlanFormProps) {
  const value = draft ?? { goals: plan.goals, baseGoals: plan.goals, newTasks: '' };
  const goalsElsewhere = !plan.needsGoals && !plan.goals;
  const canSave = draft !== undefined && (value.goals.trim() !== '' || (goalsElsewhere && value.newTasks.trim() !== ''));
  return <form className="overnight-setup" onSubmit={(e) => { e.preventDefault(); onSave(value); }}>
    <label htmlFor="overnight-goals">Goals</label>
    <textarea id="overnight-goals" rows={4} value={value.goals} onChange={(e) => onChange({ ...value, goals: e.target.value })} placeholder="Make error messages say what to do next" aria-describedby="overnight-goals-hint" />
    <small id="overnight-goals-hint">{goalsElsewhere ? 'Your GOALS.md already has goals under its own headings. Anything here is added to them.' : 'One per line. Work that doesn’t serve a goal is rejected.'}</small>
    {plan.tasks.length > 0 && <><span>Waiting tasks</span><ul className="overnight-tasks">{plan.tasks.map((task, index) => <li key={`${index}-${task}`}>{task}</li>)}</ul></>}
    <label htmlFor="overnight-tasks">Add tasks (optional)</label>
    <textarea id="overnight-tasks" rows={3} value={value.newTasks} onChange={(e) => onChange({ ...value, newTasks: e.target.value })} aria-describedby="overnight-tasks-hint" />
    <small id="overnight-tasks-hint">One per line, most important first. With no tasks, the loop picks work from your goals.</small>
    <div className="overnight-actions">
      <button className="btn btn-go" type="submit" disabled={disabled || !canSave}>Save</button>
      {draft && <button className="btn btn-ghost" type="button" disabled={disabled} onClick={() => onChange(undefined)}>Discard changes</button>}
    </div>
  </form>;
}

interface OvernightPanelProps {
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
}

function RoundRow({ round }: { readonly round: OvernightRound }) {
  const result = round.landed ? `Landed ${round.sha.slice(0, 8)}` : round.stage === 'limit' ? 'Usage limit' : `Rejected at ${round.stage}`;
  return <li className={`ops-row overnight-round ${round.landed ? 'prereq-ok' : 'prereq-missing'}`}>
    <span className="prereq-mark"><Icon name={round.landed ? 'check' : 'alert'} size={16} /></span>
    <div className="ops-row-main">
      <strong>{round.night} · round {round.round}: {round.title || 'No task picked'}</strong>
      <p title={round.reason}>{round.reason}</p>
      <small>{round.mode || 'n/a'} · {formatUsd(round.costUsd)}{round.endedAt ? ` · ${new Date(round.endedAt).toLocaleString()}` : ''}</small>
    </div>
    <span className={`status-pill ${round.landed ? 'status-active' : 'status-warning'}`}>{result}</span>
  </li>;
}

/** The overnight loop: where it lives, whether it is running, and what each round did. */
export function OvernightPanel({ notify }: OvernightPanelProps) {
  const [view, setView] = useState<OvernightView>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [folder, setFolder] = useState('');
  const [draft, setDraft] = useState<PlanDraft>();

  const load = useCallback(async () => {
    try {
      setView((await api.overnight()).overnight);
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const timer = window.setInterval(() => { void load(); }, view?.running ? POLL_RUNNING_MS : POLL_IDLE_MS);
    return () => window.clearInterval(timer);
  }, [load, view?.running]);

  const act = async (fn: () => Promise<{ overnight: OvernightView }>, ok: string): Promise<boolean> => {
    setBusy(true);
    try {
      setView((await fn()).overnight);
      notify(ok);
      return true;
    } catch (err) {
      notify((err as Error).message, 'error');
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (error && !view) return <div className="detail-load-error" role="alert"><p>Couldn’t load the overnight loop. {error}</p><button className="btn" onClick={() => void load()}>Try again</button></div>;
  if (!view) return <div className="workspace-loading" role="status"><Icon name="clock" />Loading the overnight loop…</div>;

  const connect = async (dir: string) => {
    if (await act(() => api.configureOvernight(dir), 'Overnight loop connected')) setDraft(undefined);
  };
  const savePlan = async (next: PlanDraft) => {
    if (await act(() => api.saveOvernightPlan(next), 'Goals and tasks saved')) setDraft(undefined);
  };
  const stale = error && <div className="detail-load-error" role="alert"><p>Couldn’t refresh, so this may be out of date. {error}</p></div>;
  const setup = <form className="overnight-setup" onSubmit={(e) => { e.preventDefault(); void connect(folder); }}>
    <label htmlFor="overnight-folder">The loop’s <code>.overnight</code> folder</label>
    <div className="overnight-setup-row">
      <input id="overnight-folder" value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="C:\code\agents-overnight\.overnight" spellCheck={false} />
      <button className="btn btn-go" type="submit" disabled={busy || !folder.trim()}>Connect</button>
    </div>
  </form>;

  if (!view.configured) {
    const { foundDir } = view;
    return <section className="ops-section workspace-panel" aria-labelledby="ops-overnight">
      <div className="section-heading"><div><h2 id="ops-overnight">Overnight loop</h2><p>Agents plan, build, test and review improvements while you sleep, on their own branch.</p></div></div>
      {stale}
      {foundDir ? <>
        <PanelEmpty icon="clock" title="Your loop is ready to connect"><p>Found one made from this project in <code>{foundDir}</code>.</p>
          <button className="btn btn-go" disabled={busy} onClick={() => void connect(foundDir)}>Connect</button></PanelEmpty>
        <details className="schedule-details"><summary>Use a different folder</summary>{setup}</details>
      </> : <>
      <PanelEmpty icon="clock" title="Not set up yet"><p>Make a loop clone with <code>python overnight/loop.py init --source &lt;repo&gt; --dest &lt;clone&gt;</code>, then connect its folder here.</p></PanelEmpty>
      {setup}
      </>}
    </section>;
  }

  const { status, plan } = view;
  const needsGoals = !view.running && plan?.needsGoals === true;
  // status.costUsd covers only the latest run; a night can span several runs, as the report does.
  const nightCost = view.rounds.filter((r) => r.night === status.night).reduce((sum, r) => sum + r.costUsd, 0);
  const interrupted = !view.running && status.state === 'running';
  const activity = status.round ? `Running round ${status.round}` : 'Checking the project first';
  const state = view.running ? (view.stopRequested ? 'Stopping after this round' : activity)
    : needsGoals ? 'Needs your goals' : view.startError ? 'Could not start' : interrupted ? 'Interrupted' : status.state === 'finished' ? 'Finished' : 'Not run yet';
  const planForm = plan && <PlanForm plan={plan} draft={draft} disabled={busy} onChange={setDraft} onSave={(next) => void savePlan(next)} />;
  return <section className="ops-section workspace-panel" aria-labelledby="ops-overnight">
    <div className="section-heading">
      <div><h2 id="ops-overnight">Overnight loop</h2><p title={view.stateDir}>{status.branch ? <>Branch <code>{status.branch}</code></> : view.stateDir}</p></div>
      <span className={`status-pill ${view.running ? 'status-active' : ''}`}>{state}</span>
    </div>
    {stale}
    {view.planError && <div className="detail-load-error" role="alert"><p>Couldn’t read the goals and tasks. {view.planError}</p></div>}
    {view.startError && <div className="detail-load-error" role="alert"><p>The loop could not start. {view.startError}</p></div>}
    <div className="workspace-note"><Icon name="info" size={16} /><span>
      {interrupted ? 'The last run was cut off before it finished. ' : ''}{status.stopReason ? `Last stop: ${status.stopReason}. ` : ''}Spent {formatUsd(nightCost)} this night. Nothing lands on main; review the branch in the morning.
    </span></div>
    {plan && (needsGoals
      ? <><p>Tell the loop what to work on. It can’t start until you do.</p>{planForm}</>
      : !view.running && <details className="schedule-details"><summary>Goals and tasks</summary>{planForm}</details>)}
    {draft && !view.running && !needsGoals && <p>Save or discard your changes to goals and tasks before you run the loop.</p>}
    <div className="overnight-actions">
      {view.running
        ? <button className="btn" disabled={busy || view.stopRequested} onClick={() => void act(api.stopOvernight, 'The loop will stop after this round')}><Icon name="pause" size={15} />Stop after this round</button>
        : <button className="btn btn-go" disabled={busy || needsGoals || draft !== undefined} onClick={() => void act(api.runOvernight, 'Overnight loop started')}><Icon name="play" size={15} />Run now</button>}
      <button className="btn btn-ghost" disabled={busy} onClick={() => void load()}><Icon name="refresh" size={15} />Refresh</button>
    </div>
    {view.rounds.length === 0
      ? !needsGoals && <PanelEmpty icon="clock" title="No rounds yet"><p>Run it now, or schedule it with <code>overnight/schedule.ps1</code>.</p></PanelEmpty>
      : <ul className="ops-list setup-list">{[...view.rounds].reverse().map((round) => <RoundRow key={`${round.night}-${round.round}`} round={round} />)}</ul>}
    {view.report && <details className="schedule-details"><summary>Morning report</summary><pre className="overnight-report">{view.report}</pre></details>}
    <details className="schedule-details"><summary>Connect a different loop</summary>{setup}</details>
  </section>;
}
