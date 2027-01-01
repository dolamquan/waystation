import type { Agent, AgentStatus } from '../domain/types.ts';
import type { TowerStore } from '../store/db.ts';
import type {
  HoldDecision, ReviewDecision, ReviewHold, ReviewRequirementMode, ReviewRequirementSettings,
} from '../../shared/review.ts';
import { ReviewInputError } from './comments.ts';

/**
 * "Require my review": an agent Waystation runs that ends a turn with file changes is held there, shown as
 * waiting, until the operator approves (it carries on with queued work), requests changes (the feedback is its
 * next instruction) or rejects (it is stopped). While held, queued messages and team hand-offs wait too.
 */

const HOLD_TABLE = 'review_holds';
const SETTINGS_TABLE = 'settings';
const SETTINGS_ID = 'review-requirement';

interface StoredSettings extends ReviewRequirementSettings {
  readonly id: string;
}

export interface TurnChanges {
  readonly filesChanged: number;
  readonly turnStartedAt: number;
}

export interface HoldHost {
  readonly store: TowerStore;
  now(): number;
  /** Only agents whose turns Waystation controls can be held (managed, with a folder, not a reviewer). */
  canHold(agent: Agent): boolean;
  turnChanges(agentId: string): TurnChanges;
  setWaiting(agentId: string, waiting: boolean): void;
  /** The turn is over after all: deliver queued messages and let teams see the agent idle. */
  resume(agentId: string): void;
  stop(agentId: string): Promise<void>;
  /** Adds a review history entry in the background; never throws. */
  recordHistory(agentId: string, decision: ReviewDecision, details: { note?: string; since?: number; agentName?: string }): void;
  event(agentId: string, text: string): void;
  audit(action: string, target: string, detail: unknown): void;
}

const fail = (message: string): never => { throw new ReviewInputError(message); };
const ACTIVE: readonly AgentStatus[] = ['busy', 'waiting'];

export function parseHoldDecision(raw: unknown): HoldDecision {
  if (raw === 'approve' || raw === 'changes' || raw === 'reject') return raw;
  return fail('decision must be approve, changes or reject.');
}

export function parseRequirementMode(raw: unknown): ReviewRequirementMode {
  if (raw === 'default' || raw === 'on' || raw === 'off') return raw;
  return fail('mode must be default, on or off.');
}

export class ReviewHolds {
  /** Last status seen per agent, so only a busy → idle change counts as the end of a turn. */
  private readonly lastStatus = new Map<string, AgentStatus>();

  constructor(private readonly host: HoldHost) {}

  settings(): ReviewRequirementSettings {
    const stored = this.host.store.loadRecord<StoredSettings>(SETTINGS_TABLE, SETTINGS_ID);
    return { requireReview: stored?.requireReview === true, agents: stored?.agents ?? {} };
  }

  modeFor(agentId: string): ReviewRequirementMode {
    return this.settings().agents[agentId] ?? 'default';
  }

  requiredFor(agentId: string): boolean {
    const settings = this.settings();
    const override = settings.agents[agentId];
    return override ? override === 'on' : settings.requireReview;
  }

  setRequired(on: boolean): ReviewRequirementSettings {
    const next = { ...this.settings(), requireReview: on };
    this.save(next);
    this.host.audit(on ? 'review_required_on' : 'review_required_off', 'station', {});
    this.releaseUnrequired('You turned off “Require my review”, so the agent carried on.');
    return next;
  }

  setAgentMode(agentId: string, mode: ReviewRequirementMode): ReviewRequirementSettings {
    const current = this.settings();
    const agents = Object.fromEntries(Object.entries(current.agents).filter(([id]) => id !== agentId));
    const next = { ...current, agents: mode === 'default' ? agents : { ...agents, [agentId]: mode } };
    this.save(next);
    this.host.audit('review_required_agent', agentId, { mode });
    this.releaseUnrequired('Review is no longer required for this agent, so it carried on.');
    return next;
  }

  list(): ReviewHold[] {
    return this.host.store.loadRecords<ReviewHold>(HOLD_TABLE).sort((a, b) => a.heldAt - b.heldAt);
  }

  get(agentId: string): ReviewHold | undefined {
    return this.host.store.loadRecord<ReviewHold>(HOLD_TABLE, agentId);
  }

  isHeld(agentId: string): boolean {
    return this.get(agentId) !== undefined;
  }

  /**
   * Called for every update of an agent Waystation runs. Returns true while the agent is held: the caller must
   * then skip delivering queued messages and telling teams the turn ended.
   */
  onAgentUpdate(agent: Agent): boolean {
    const previous = this.lastStatus.get(agent.id);
    this.lastStatus.set(agent.id, agent.status);
    if (this.isHeld(agent.id)) {
      if (agent.status !== 'stopped') return true;
      this.release(agent.id, 'released', 'The agent stopped while it was waiting for your review.', false);
      return false;
    }
    const turnEnded = agent.status === 'idle' && previous !== undefined && ACTIVE.includes(previous);
    if (!turnEnded || agent.lastError || !this.host.canHold(agent)) return false;
    const changes = this.host.turnChanges(agent.id);
    if (changes.filesChanged === 0) return false;
    if (!this.requiredFor(agent.id)) {
      this.host.recordHistory(agent.id, 'finished', { since: changes.turnStartedAt });
      return false;
    }
    this.hold(agent, changes);
    return true;
  }

  /** The operator's answer to a held turn. Feedback for "changes" is delivered by the caller once the hold is lifted. */
  async decide(agentId: string, decision: HoldDecision, note?: string): Promise<ReviewHold> {
    const hold = this.get(agentId) ?? fail('This agent is not waiting for a review.');
    this.clear(agentId);
    this.host.audit('review_hold_decision', agentId, { decision });
    if (decision === 'approve') {
      this.host.recordHistory(agentId, 'approved', { note, since: hold.turnStartedAt, agentName: hold.agentName });
      this.host.event(agentId, 'Review approved: the agent carries on.');
      this.host.resume(agentId);
    } else if (decision === 'changes') {
      this.host.recordHistory(agentId, 'changes-requested', { note, since: hold.turnStartedAt, agentName: hold.agentName });
      this.host.event(agentId, 'Changes requested in review: the feedback is the agent’s next instruction.');
    } else {
      this.host.recordHistory(agentId, 'rejected', { note, since: hold.turnStartedAt, agentName: hold.agentName });
      this.host.event(agentId, 'Review rejected: the agent was stopped.');
      await this.host.stop(agentId);
    }
    return hold;
  }

  /** Approval from the Review workspace also ends the hold; the workspace records its own history entry. */
  approveFromWorkspace(agentId: string): boolean {
    if (!this.isHeld(agentId)) return false;
    this.clear(agentId);
    this.host.audit('review_hold_decision', agentId, { decision: 'approve', from: 'workspace' });
    this.host.event(agentId, 'Review approved: the agent carries on.');
    this.host.resume(agentId);
    return true;
  }

  /** At daemon start: agents Waystation ran did not survive the restart, so their holds are closed with a note. */
  recoverAfterRestart(): number {
    const stale = this.list();
    for (const hold of stale) {
      this.host.store.deleteRecord(HOLD_TABLE, hold.id);
      this.host.recordHistory(hold.agentId, 'released', {
        since: hold.turnStartedAt, agentName: hold.agentName,
        note: 'Waystation restarted while this turn was waiting for your review. The agent was not continued; resume it from Session history if needed.',
      });
    }
    return stale.length;
  }

  private hold(agent: Agent, changes: TurnChanges): void {
    const hold: ReviewHold = {
      id: agent.id, agentId: agent.id, agentName: agent.name, heldAt: this.host.now(),
      turnStartedAt: changes.turnStartedAt, filesChanged: changes.filesChanged,
    };
    this.host.store.saveRecord(HOLD_TABLE, hold);
    this.host.setWaiting(agent.id, true);
    this.host.event(agent.id, `Waiting for your review: ${changes.filesChanged} file(s) changed this turn. Approve, request changes or reject in Review.`);
    this.host.audit('review_hold', agent.id, { files: changes.filesChanged });
  }

  private clear(agentId: string): void {
    this.host.store.deleteRecord(HOLD_TABLE, agentId);
    this.host.setWaiting(agentId, false);
  }

  private release(agentId: string, decision: ReviewDecision, note: string, resume: boolean): void {
    const hold = this.get(agentId);
    if (!hold) return;
    this.clear(agentId);
    this.host.recordHistory(agentId, decision, { note, since: hold.turnStartedAt, agentName: hold.agentName });
    this.host.event(agentId, note);
    if (resume) this.host.resume(agentId);
  }

  private releaseUnrequired(note: string): void {
    for (const hold of this.list()) if (!this.requiredFor(hold.agentId)) this.release(hold.agentId, 'released', note, true);
  }

  private save(settings: ReviewRequirementSettings): void {
    this.host.store.saveRecord<StoredSettings>(SETTINGS_TABLE, { id: SETTINGS_ID, requireReview: settings.requireReview, agents: settings.agents });
  }
}
