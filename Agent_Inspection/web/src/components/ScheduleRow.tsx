import { providerLabel } from '../../../shared/agentProviders.ts';
import type { ScheduleView } from '../api.ts';
import { shortModel } from '../format.ts';
import { Icon } from './Icon.tsx';
import { DAY_NAMES } from './ScheduleForm.tsx';

type ScheduleRowProps = {
  readonly schedule: ScheduleView;
  /** Id of whatever is being changed right now; any value holds the controls. */
  readonly busy?: string;
  readonly onToggle: () => void;
  readonly onRun: () => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
};

const NEXT_RUN: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };

const daysText = (days: readonly number[]) => days.length === 7 ? 'Every day' : days.map((day) => DAY_NAMES[day]).join(', ');

function updatesText({ notify }: ScheduleView): string {
  if (!notify || notify.when === 'never') return 'Notifications off';
  const channels = notify.channelIds.length ? ` and ${notify.channelIds.length} channels` : '';
  return `Updates ${notify.when === 'failure' ? 'on failure' : 'after every run'} to inbox${channels}`;
}

function NextRun({ schedule }: { readonly schedule: ScheduleView }) {
  if (!schedule.enabled) return <span>Paused until you turn it on</span>;
  if (!schedule.nextRunAt) return <span>Waiting for the next run</span>;
  const next = new Date(schedule.nextRunAt);
  return <span>Next run <time dateTime={next.toISOString()}>{next.toLocaleString(undefined, NEXT_RUN)}</time></span>;
}

/** One recurring task as a line in the timetable: when it runs, what it does, and its controls. */
export function ScheduleRow({ schedule, busy, onToggle, onRun, onEdit, onDelete }: ScheduleRowProps) {
  const { launch, label, enabled } = schedule;
  return <article className={`schedule-row${enabled ? '' : ' schedule-row-paused'}`}>
    <div className="schedule-when"><strong>{schedule.time}</strong><span>{daysText(schedule.days)}</span></div>
    <div className="schedule-what">
      <h3>{label}</h3>
      <p className="schedule-task">{launch.prompt}</p>
      <p className="schedule-meta"><span>{providerLabel(launch)}{launch.model ? ` · ${shortModel(launch.model)}` : ''}</span><span className="schedule-path" title={launch.cwd}>{launch.cwd}</span></p>
      <details className="schedule-details"><summary>Resources &amp; run settings</summary>
        <p>{schedule.resources?.length ?? 0} resources · {schedule.maxMinutes ?? 60} minute limit · {schedule.stopWhenDone === false ? 'keeps running when done' : 'stops when done'}</p>
        <p>{updatesText(schedule)}</p>
      </details>
    </div>
    <div className="schedule-next"><NextRun schedule={schedule} />{schedule.lastResult && <span>Last run: {schedule.lastResult}</span>}</div>
    <div className="schedule-controls">
      <button className="btn btn-small" disabled={!!busy} onClick={onRun}><Icon name="play" size={14} />{busy === schedule.id ? 'Working…' : 'Run now'}</button>
      <button className="btn btn-small btn-ghost" aria-label={`Edit ${label}`} onClick={onEdit}>Edit</button>
      <button className="icon-btn schedule-delete" aria-label={`Delete ${label}`} title="Delete schedule" disabled={!!busy} onClick={onDelete}><Icon name="trash" size={15} /></button>
      <span className="schedule-enable">{enabled ? 'On' : 'Off'}<button className="detail-switch" role="switch" aria-checked={enabled} aria-label={`${label} enabled`} disabled={!!busy} onClick={onToggle}><span /></button></span>
    </div>
  </article>;
}
