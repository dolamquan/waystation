import { execFile } from 'node:child_process';
import { folder } from '../../web/src/stationOffices.ts';
import { LibraryInputError } from '../library/types.ts';
import type { AgentTrigger, TriggerEvent } from '../../shared/agentPlatform.ts';
import type { Agent, AgentStatus } from '../domain/types.ts';
import type { OvernightView } from '../overnight/overnightLoop.ts';

/**
 * Fires enabled `event` triggers when something happens in a developer's workspace: a new git commit, a coding agent
 * finishing a turn, or the overnight loop finishing. Each source is polled; the first observation is only a baseline,
 * so restarting Waystation (or re-enabling a trigger) never replays old events.
 *
 * Loop guards: commits that land while a trigger's own run is active are attributed to that run and ignored; sessions
 * launched by agent runs never count as "a coding agent finished"; and an event trigger fires at most once per
 * MIN_EVENT_INTERVAL_MS.
 */

export const EVENT_POLL_MS = 15_000;
export const MIN_EVENT_INTERVAL_MS = 2 * 60_000;
const GIT_TIMEOUT_MS = 10_000;
const FIELD_MAX = 300;
const FINISHED: readonly AgentStatus[] = ['idle', 'stopped'];

export interface CommitInfo { readonly sha: string; readonly subject: string; readonly branch: string }
export interface EventPlatform {
  enabledTriggers(kinds: readonly ['event']): { trigger: AgentTrigger; project: string }[];
  fireTrigger(id: string, context?: string): unknown;
  triggerFailed(id: string, message: string): void;
}
export interface EventSources {
  agents(): readonly Agent[];
  /** Coding-agent sessions started by agent runs: their own turns must not re-trigger agents. */
  runAgentIds(): ReadonlySet<string>;
  /** Timing of a trigger's previous run, to attribute commits made while it ran. */
  run(id: string): { createdAt: number; finishedAt?: number } | undefined;
  overnight(): OvernightView;
  head(root: string): Promise<CommitInfo | undefined>;
}
type Watched = { trigger: AgentTrigger; project: string };

const projectKey = (path: string | undefined): string | undefined => path ? folder(path)?.key : undefined;

/** Event text such as a commit subject is attacker-influenced: one line, no control characters, bounded. */
export function cleanField(value: unknown, max = FIELD_MAX): string {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The current commit of a project folder, or undefined when it is not a git repository. */
export function gitHead(root: string): Promise<CommitInfo | undefined> {
  return new Promise(resolve => {
    execFile('git', ['-C', root, 'log', '-1', '--format=%H%x00%s%x00%D'], { windowsHide: true, timeout: GIT_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout) => {
        if (error) { resolve(undefined); return; }
        const [sha, subject = '', refs = ''] = String(stdout).trim().split('\0');
        const branch = /HEAD -> ([^,]+)/.exec(refs)?.[1] ?? 'detached';
        resolve(sha ? { sha, subject, branch } : undefined);
      });
  });
}

export class EventTriggers {
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private readonly heads = new Map<string, { sha: string; at: number }>();
  private readonly statuses = new Map<string, AgentStatus>();
  private overnightSeen?: string;

  constructor(private readonly platform: EventPlatform, private readonly sources: EventSources, private readonly intervalMs = EVENT_POLL_MS, private readonly now: () => number = Date.now) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.poll(); }, this.intervalMs);
    this.timer.unref();
  }

  shutdown(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const triggers = this.platform.enabledTriggers(['event']);
      const of = (event: TriggerEvent): Watched[] => triggers.filter(t => t.trigger.event === event);
      await this.commits(of('git_commit'));
      this.agents(of('agent_finished'));
      this.overnight(of('overnight_finished'));
    } finally { this.polling = false; }
  }

  private async commits(triggers: Watched[]): Promise<void> {
    const roots = new Map<string, string>();
    for (const t of triggers) { const key = projectKey(t.project); if (key && !roots.has(key)) roots.set(key, t.project); }
    // A project nobody watches loses its baseline, so re-enabling a trigger starts fresh instead of replaying.
    for (const key of [...this.heads.keys()]) if (!roots.has(key)) this.heads.delete(key);
    for (const [key, root] of roots) {
      const head = await this.sources.head(root);
      const matching = triggers.filter(t => projectKey(t.project) === key);
      if (!head) { for (const t of matching) this.platform.triggerFailed(t.trigger.id, 'This project folder is not a git repository.'); continue; }
      const previous = this.heads.get(key);
      const now = this.now();
      this.heads.set(key, { sha: head.sha, at: now });
      if (!previous || previous.sha === head.sha) continue;
      const mine = (t: Watched) => this.ranSince(t.trigger, previous.at);
      for (const t of matching.filter(mine)) this.platform.triggerFailed(t.trigger.id, `Ignored commit ${head.sha.slice(0, 12)}: it landed while this trigger's own run was active.`);
      this.fire(matching.filter(t => !mine(t)), `New commit ${head.sha.slice(0, 12)} on branch ${cleanField(head.branch, 120)}\nSubject: ${cleanField(head.subject)}\nProject: ${cleanField(root)}`);
    }
  }

  /** True when the trigger's previous run was active at any time after `since`. */
  private ranSince(trigger: AgentTrigger, since: number): boolean {
    const run = trigger.lastRunId ? this.sources.run(trigger.lastRunId) : undefined;
    return !!run && (run.finishedAt === undefined || run.finishedAt >= since);
  }

  private agents(triggers: Watched[]): void {
    const own = this.sources.runAgentIds();
    for (const agent of this.sources.agents()) {
      const previous = this.statuses.get(agent.id);
      // Stopped on an approval or question is still mid-turn.
      this.statuses.set(agent.id, agent.status === 'waiting' ? 'busy' : agent.status);
      if (previous !== 'busy' || !FINISHED.includes(agent.status) || own.has(agent.id)) continue;
      const key = projectKey(agent.cwd ?? agent.project);
      const matching = triggers.filter(t => key !== undefined && projectKey(t.project) === key);
      const activity = agent.currentActivity ? `\nLast activity: ${cleanField(agent.currentActivity)}` : '';
      this.fire(matching, `Coding agent "${cleanField(agent.name, 80)}" (${cleanField(agent.vendor, 40)}) finished a turn and is now ${agent.status}.${activity}\nFolder: ${cleanField(agent.cwd ?? agent.project)}`);
    }
  }

  private overnight(triggers: Watched[]): void {
    let view: OvernightView;
    try { view = this.sources.overnight(); } catch { return; }
    const status = view.status;
    const marker = status.state === 'finished' ? `${status.night ?? ''}:${status.updatedAt ?? ''}` : '';
    const previous = this.overnightSeen;
    this.overnightSeen = marker;
    if (previous === undefined || !marker || marker === previous) return;
    const landed = view.rounds.filter(round => round.night === status.night && round.landed).length;
    this.fire(triggers, `Overnight loop finished night ${cleanField(status.night ?? '?', 60)} on branch ${cleanField(status.branch ?? '?', 120)}: ${landed} round(s) landed, cost $${(status.costUsd ?? 0).toFixed(2)}.\nStop reason: ${cleanField(status.stopReason ?? 'none given')}`);
  }

  private fire(triggers: Watched[], context: string): void {
    const now = this.now();
    for (const { trigger } of triggers) {
      if (trigger.lastFiredAt && now - trigger.lastFiredAt < MIN_EVENT_INTERVAL_MS) {
        this.platform.triggerFailed(trigger.id, 'Skipped an event: this trigger already ran in the last 2 minutes.');
        continue;
      }
      try { this.platform.fireTrigger(trigger.id, context); }
      catch (error) { this.platform.triggerFailed(trigger.id, error instanceof LibraryInputError ? error.message : 'Trigger failed.'); }
    }
  }
}
