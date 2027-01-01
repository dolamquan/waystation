import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Agent, TeamView } from '../../api.ts';
import type { ProjectFolder } from '../../projectFolders.ts';
import type { StationOffice } from '../../stationOffices.ts';
import { useWorkspaces, type Workspaces } from '../../workspaces.ts';
import { ALL_PROJECTS, boardFoldersFor, itemsOutside, type BoardFolder } from './boardFolders.ts';
import type { BoardItem } from './boardItems.ts';

type Notify = (text: string, kind?: 'ok' | 'error') => void;

export interface BoardProjects extends Pick<Workspaces, 'pendingClose' | 'confirmClose' | 'cancelClose'> {
  /** Board items outside closed workspaces. */
  readonly items: readonly BoardItem[];
  /** The project strip: exactly the agent overview's open workspaces. */
  readonly folders: readonly BoardFolder[];
  readonly closed: readonly StationOffice[];
  readonly close: (keys: readonly string[]) => void;
  readonly reopen: (key: string) => void;
  /** Shows a folder just opened or created; returns its project key. */
  readonly showOpened: (opened: ProjectFolder) => string | undefined;
  /** Whether the canvas may stay on this project: it is listed, or was this visit and the person has not closed it. */
  readonly keepsCanvas: (key: string) => boolean;
}

/**
 * The console board's projects, from the same workspace list as the agent overview (see workspaces.ts).
 * Remembered planning sketches and canvas tiles no longer add projects of their own: that is what let removed or
 * closed folders linger on the board. Their notes are kept and come back when the folder is opened again.
 */
export function useBoardProjects(boardItems: readonly BoardItem[], agents: readonly Agent[], teams: readonly TeamView[], now: number, notify: Notify): BoardProjects {
  // Agents leaving must not switch a canvas underneath the person, so a project seen this visit stays usable there.
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const forgetSeen = useCallback((keys: readonly string[]) => {
    const removing = new Set(keys);
    setSeen((current) => new Set([...current].filter((key) => !removing.has(key))));
  }, []);
  const workspaces = useWorkspaces(agents, teams, notify, forgetSeen);
  const { closedKeys, open, close, pendingClose, confirmClose, cancelClose } = workspaces;
  const items = useMemo(() => itemsOutside(boardItems, closedKeys), [boardItems, closedKeys]);
  const folders = useMemo(() => boardFoldersFor(open, items, now), [open, items, now]);
  useEffect(() => {
    if (folders.every((entry) => seen.has(entry.key))) return;
    setSeen(new Set([...seen, ...folders.map((entry) => entry.key)]));
  }, [folders, seen]);
  const keepsCanvas = useCallback((key: string) => key === ALL_PROJECTS || folders.some((entry) => entry.key === key)
    || (seen.has(key) && !closedKeys.includes(key)), [folders, seen, closedKeys]);
  return { items, folders, closed: workspaces.closed, close, pendingClose, confirmClose, cancelClose, reopen: workspaces.reopen, showOpened: workspaces.showOpened, keepsCanvas };
}
