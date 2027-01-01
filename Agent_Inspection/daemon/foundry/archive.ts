import type { FoundryBoard, FoundryCard } from './board.ts';
import type { MergeRecord } from './merge.ts';
import type { Ticket } from './pipeline.ts';

/** Which finished work the dashboard leaves out. Nothing is deleted: it stays in the archive. Side-effect free. */

/** The dashboard shows this many tickets, the most recent ones. Work that is not finished always shows, however much there is. */
export const MAX_SHOWN = 100;

type Merge = Pick<MergeRecord, 'sha' | 'status' | 'since'> | null | undefined;
type Finished = Pick<Ticket, 'status' | 'candidate' | 'updatedAt'>;

const current = (ticket: Finished, merge: Merge): Merge => (ticket.status === 'done' && merge?.sha === ticket.candidate ? merge : null);

/** Finished or stopped, with nothing left to decide or do. */
export function isSettled(ticket: Finished, merge: Merge): boolean {
  if (ticket.status === 'stopped') return true;
  const status = current(ticket, merge)?.status;
  return ticket.status === 'done' && (!status || status === 'declined' || status === 'merged' || status === 'reverted');
}

export const changedAt = (ticket: Finished, merge: Merge): number => Math.max(ticket.updatedAt, current(ticket, merge)?.since ?? 0);

/** Anything that happens after a ticket was archived brings it back, so news is never hidden. */
export const isArchived = (ticket: Finished, merge: Merge, archivedAt: number | undefined): boolean =>
  archivedAt !== undefined && isSettled(ticket, merge) && archivedAt >= changedAt(ticket, merge);

export function split(cards: readonly FoundryCard[]): { readonly shown: readonly FoundryCard[]; readonly hidden: readonly FoundryCard[] } {
  const open = cards.filter(card => !card.settled);
  // Archived work keeps its place in the count, so putting one ticket away does not bring an older one back.
  const recent = cards.filter(card => card.settled).sort((a, b) => b.changedAt - a.changedAt || b.id - a.id)
    .slice(0, Math.max(0, MAX_SHOWN - open.length)).filter(card => !card.archived);
  const keep = new Set([...open, ...recent].map(card => card.id));
  return { shown: cards.filter(card => keep.has(card.id)), hidden: cards.filter(card => !keep.has(card.id)) };
}

/** The board as Waystation shows it. */
export function dashboard(board: FoundryBoard): FoundryBoard & { readonly hidden: number } {
  const { shown, hidden } = split(board.tickets);
  const away = new Set(hidden.map(card => card.id));
  return { ...board, tickets: shown, recent: board.recent.filter(entry => !away.has(entry.ticketId)), hidden: hidden.length };
}
