import { useMemo } from 'react';
import type { AgentEvent } from '../../api.ts';
import { eventsFor } from '../../towerFeed.ts';
import { AgentFeed } from './AgentFeed.tsx';
import type { BoardItem } from './boardItems.ts';
import { TerminalPane } from './TerminalPane.tsx';

/** What fills a tile under its header: a real terminal for a console, the live feed for an agent session. */
export function BoardItemBody({ item, eventBatch, notify, scale }: {
  readonly item: BoardItem;
  /** Events streamed since the last render, for every agent; only this tile's agent's reach its feed. */
  readonly eventBatch: readonly AgentEvent[];
  readonly notify: (text: string, kind?: 'ok' | 'error') => void;
  /** The canvas zoom, when the tile sits on the canvas; the terminal's text scales with it. An agent feed scales through CSS. */
  readonly scale?: number;
}) {
  const agentId = item.agent?.id;
  // Shared empty array when the batch has nothing for this agent, so the memoized feed skips the render.
  const ownEvents = useMemo(() => (agentId ? eventsFor(eventBatch, agentId) : eventBatch), [eventBatch, agentId]);
  if (item.console) return <TerminalPane consoleId={item.console.id} label={item.console.name} kind={item.console.kind} scale={scale} />;
  if (item.agent) return <AgentFeed agent={item.agent} events={ownEvents} notify={notify} />;
  return null;
}
