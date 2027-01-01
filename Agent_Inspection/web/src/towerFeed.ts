import type { Agent, AgentEvent } from './api.ts';

/** Most events one batch holds; a tab hidden for a long time must not buffer without bound. */
export const MAX_EVENT_BATCH = 500;

export const NO_EVENTS: readonly AgentEvent[] = Object.freeze([]);

/**
 * Reuses the previous object for every agent whose data did not change, and the previous array when nothing
 * changed at all. With stable identities `React.memo` and `useMemo` can skip agents that were not touched.
 */
export function stableAgents(previous: readonly Agent[], incoming: readonly Agent[]): Agent[] {
  const before = new Map(previous.map((agent) => [agent.id, agent] as const));
  let changed = previous.length !== incoming.length;
  const next = incoming.map((agent, index) => {
    const old = before.get(agent.id);
    const kept = old && sameJson(old, agent) ? old : agent;
    if (kept !== previous[index]) changed = true;
    return kept;
  });
  return changed ? next : (previous as Agent[]);
}

/** Appends an event to a pending batch, keeping only the newest `MAX_EVENT_BATCH`. */
export function appendEvent(batch: readonly AgentEvent[], event: AgentEvent): readonly AgentEvent[] {
  const next = [...batch, event];
  return next.length > MAX_EVENT_BATCH ? next.slice(-MAX_EVENT_BATCH) : next;
}

/** The events in a batch that belong to one agent; the shared empty array when there are none. */
export function eventsFor(batch: readonly AgentEvent[], agentId: string): readonly AgentEvent[] {
  const own = batch.filter((event) => event.agentId === agentId);
  return own.length > 0 ? own : NO_EVENTS;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
