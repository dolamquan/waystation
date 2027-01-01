import { useEffect, useState } from 'react';
import { uniqueAgents } from '../../daemon/domain/agentIdentity.ts';
import {
  isRemote, socketProtocols, token, type Agent, type AgentEvent, type FileContention, type PendingInterception, type TeamLogEntry, type TeamView,
} from './api.ts';
import { EMPTY_TURN_WATCH, watchAgents, watchEvent, type TurnWatch } from './readyToLook.ts';
import type { CanvasReveal } from '../../shared/canvasReveal.ts';
import { NO_EVENTS, appendEvent, stableAgents } from './towerFeed.ts';

export interface TeamLogItem {
  readonly seq: number;
  readonly entry: TeamLogEntry;
}

const TEAM_LOG_FEED_MAX = 200;
let teamLogSeq = 0;

export interface TowerState {
  readonly canvasReveal?: CanvasReveal;
  readonly connected: boolean;
  readonly snapshotReady: boolean;
  readonly agents: Agent[];
  readonly pending: PendingInterception[];
  readonly hooksInstalled: boolean;
  /**
   * Every event streamed since the previous render, oldest first. A new array only when new events arrived,
   * so an effect keyed on it merges each event exactly once.
   */
  readonly eventBatch: readonly AgentEvent[];
  readonly teams: TeamView[];
  /** Recent team log entries, numbered so bursts arriving between renders are never dropped. */
  readonly teamLogFeed: readonly TeamLogItem[];
  readonly authError: boolean;
  /** Agents that just finished a turn that changed files ("Ready to look"). */
  readonly turns: TurnWatch;
  /** Files that agents in one checkout both wrote in the last few minutes. */
  readonly contention: readonly FileContention[];
}

type Message =
  | { type: 'canvas_reveal'; reveal: CanvasReveal }
  | { type: 'snapshot'; agents: Agent[]; pending: PendingInterception[]; hooks: { installed: boolean }; teams?: TeamView[]; contention?: FileContention[] }
  | { type: 'contention'; contention: FileContention[] }
  | { type: 'agents'; agents: Agent[]; hooks: { installed: boolean } }
  | { type: 'pending'; pending: PendingInterception[] }
  | { type: 'event'; event: AgentEvent }
  | { type: 'teams'; teams: TeamView[] }
  | { type: 'team_log'; entry: TeamLogEntry };

const RECONNECT_MS = 1500;
/** Window event carrying `{ project, revision }` each time the daemon saves a planning sketch. */
export const SKETCH_CHANGED_EVENT = 'waystation:sketch-changed';
const INITIAL: TowerState = { connected: false, snapshotReady: false, agents: [], pending: [], hooksInstalled: false, authError: false, teams: [], teamLogFeed: [], turns: EMPTY_TURN_WATCH, contention: [], eventBatch: NO_EVENTS };

function withAgents(state: TowerState, incoming: Agent[]): Pick<TowerState, 'agents' | 'turns'> {
  const agents = stableAgents(state.agents, uniqueAgents(incoming));
  if (agents === state.agents) return { agents, turns: state.turns };
  return { agents, turns: watchAgents(state.turns, state.agents, agents, Date.now()) };
}

function reduce(state: TowerState, msg: Message): TowerState {
  switch (msg.type) {
    case 'canvas_reveal': return { ...state, canvasReveal: msg.reveal };
    case 'snapshot':
      return { ...state, snapshotReady: true, ...withAgents(state, msg.agents), pending: msg.pending, hooksInstalled: msg.hooks.installed, teams: msg.teams ?? [], contention: msg.contention ?? [] };
    case 'agents':
      return { ...state, snapshotReady: true, ...withAgents(state, msg.agents), hooksInstalled: msg.hooks.installed };
    case 'pending':
      return { ...state, pending: msg.pending };
    case 'event':
      return { ...state, eventBatch: appendEvent(state.eventBatch, msg.event), turns: watchEvent(state.turns, msg.event) };
    case 'teams':
      return { ...state, teams: msg.teams };
    case 'contention':
      return { ...state, contention: msg.contention };
    case 'team_log':
      return { ...state, teamLogFeed: [...state.teamLogFeed, { seq: ++teamLogSeq, entry: msg.entry }].slice(-TEAM_LOG_FEED_MAX) };
    default:
      return state;
  }
}

/**
 * Applies queued updates at most once per animation frame, so a burst of socket frames costs one render.
 * Hidden windows get no animation frames, so they fall back to a timer and keep badges and titles current.
 */
function frameScheduler(flush: () => void): { schedule: () => void; cancel: () => void } {
  let cancelPending: (() => void) | undefined;
  const run = () => { cancelPending = undefined; flush(); };
  return {
    schedule: () => {
      if (cancelPending) return;
      if (typeof requestAnimationFrame === 'function' && document.visibilityState !== 'hidden') {
        // The backstop covers a window hidden after the frame was requested (that frame would never come).
        const frame = requestAnimationFrame(() => { clearTimeout(backstop); run(); });
        const backstop = setTimeout(() => { cancelAnimationFrame(frame); run(); }, HIDDEN_FLUSH_MS);
        cancelPending = () => { cancelAnimationFrame(frame); clearTimeout(backstop); };
      } else {
        const handle = setTimeout(run, HIDDEN_FLUSH_MS);
        cancelPending = () => clearTimeout(handle);
      }
    },
    cancel: () => {
      cancelPending?.();
      cancelPending = undefined;
    },
  };
}

/** How often a hidden window applies updates (browsers clamp background timers to about 1 s anyway). */
const HIDDEN_FLUSH_MS = 250;

/** Live connection to the daemon. Reconnects automatically. */
export function useTower(enabled: boolean): TowerState {
  const [state, setState] = useState<TowerState>(INITIAL);

  useEffect(() => {
    if (!enabled) return undefined;
    if (!token() && !isRemote()) {
      setState({ ...INITIAL, authError: true });
      return undefined;
    }
    let closed = false;
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // Frames are reduced here as they arrive and handed to React once per frame. The batch starts empty after
    // each render, so components see each event once.
    let latest: TowerState = INITIAL;
    const frames = frameScheduler(() => {
      const rendered = latest;
      latest = { ...latest, eventBatch: NO_EVENTS };
      setState(rendered);
    });
    const update = (change: (s: TowerState) => TowerState) => {
      latest = change(latest);
      frames.schedule();
    };

    const connect = () => {
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${scheme}://${location.host}/ws`, socketProtocols());
      socket = ws;
      ws.onopen = () => update((s) => ({ ...s, connected: true, snapshotReady: false, authError: false }));
      ws.onclose = () => {
        if (closed) return;
        update((s) => ({ ...s, connected: false }));
        retry = setTimeout(connect, RECONNECT_MS);
      };
      ws.onmessage = (raw) => {
        let msg: Message;
        try {
          msg = JSON.parse(String(raw.data)) as Message;
        } catch {
          return; // ignore malformed frames
        }
        // A sketch was saved (from another device, window or an agent): open boards fetch it now, not at their next poll.
        if ((msg as { type: string }).type === 'sketch_changed') { window.dispatchEvent(new CustomEvent(SKETCH_CHANGED_EVENT, { detail: (msg as unknown as { change: unknown }).change })); return; }
        update((s) => reduce(s, msg));
      };
    };
    connect();
    return () => {
      closed = true;
      frames.cancel();
      if (retry) clearTimeout(retry);
      if (socket) {
        socket.onopen = null;
        socket.onclose = null;
        socket.onmessage = null;
        socket.close();
      }
      setState(INITIAL);
    };
  }, [enabled]);

  return state;
}
