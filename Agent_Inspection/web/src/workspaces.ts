import { useCallback, useMemo, useRef, useState } from 'react';
import { api, type Agent, type TeamView } from './api.ts';
import { hasWorkToStop, planWorkspaceShutdown, shutDownWorkspaces, stopsMoreThan, type ShutdownActions, type WorkspaceShutdown } from './closeWorkspaces.ts';
import { forgetProjectFolder, useProjectFolders, type ProjectFolder } from './projectFolders.ts';
import { folder, stationOffices, type StationOffice } from './stationOffices.ts';
import { splitOffices, useClosedOffices } from './stationOfficeTabs.ts';

/**
 * The one list of project workspaces, shared by the Station overview's folder tabs and the console board's project strip.
 * A workspace is a working folder of a session or team, or a folder opened from Waystation (kept by the daemon).
 * Workspaces the person closed (remembered in this browser) are left out of `open` and offered in `closed`.
 */
export interface WorkspaceList {
  readonly all: readonly StationOffice[];
  readonly open: readonly StationOffice[];
  readonly closed: readonly StationOffice[];
}

export function workspaceList(
  agents: readonly Agent[],
  teams: readonly TeamView[],
  openedPaths: readonly string[],
  closedKeys: readonly string[],
): WorkspaceList {
  const all = stationOffices(agents, teams, openedPaths);
  const { open, closed } = splitOffices(all, closedKeys);
  return { all, open, closed };
}

/** What closing workspaces does: opened projects are forgotten by the daemon, and workspaces with sessions are hidden. */
export interface CloseWorkspacesPlan {
  readonly forget: readonly ProjectFolder[];
  readonly hide: readonly string[];
}

/**
 * Closing an opened project removes it from Waystation's list (nothing on disk changes). A workspace with sessions or a
 * team is also hidden, so it leaves at once while they stop, and can be reopened if something could not be stopped.
 */
export function planCloseWorkspaces(
  keys: readonly string[],
  openedFolders: readonly ProjectFolder[],
  offices: readonly StationOffice[],
): CloseWorkspacesPlan {
  const closing = new Set(keys);
  return {
    forget: openedFolders.filter((opened) => closing.has(folder(opened.path)?.key ?? '')),
    hide: keys.filter((key) => offices.some((office) => office.key === key && (office.agents.length > 0 || office.teams.length > 0))),
  };
}

type Notify = (text: string, kind?: 'ok' | 'error') => void;

const shutdownActions: ShutdownActions = {
  stopPreview: (id) => api.stopPreview(id),
  // Worktrees stay: closing a workspace never touches files.
  disbandTeam: (id) => api.disbandTeam(id, false),
  stopAgent: (id) => api.stop(id),
  dismissConsole: (id) => api.dismissConsole(id),
};

/** A close waiting for the person's go-ahead because it would end running work. */
export interface PendingClose {
  readonly keys: readonly string[];
  readonly plan: WorkspaceShutdown;
}

export interface Workspaces extends WorkspaceList {
  readonly closedKeys: readonly string[];
  readonly openedFolders: readonly ProjectFolder[];
  /** Closes workspaces and stops everything in them, the same way from the overview and the board. Asks first if anything is running. */
  readonly close: (keys: readonly string[]) => void;
  /** Set while a close waits for confirmation. */
  readonly pendingClose?: PendingClose;
  readonly confirmClose: () => void;
  readonly cancelClose: () => void;
  /** Brings a closed workspace back. */
  readonly reopen: (key: string) => void;
  /** The opened project behind a workspace, if it was opened from Waystation. */
  readonly openedFor: (key: string | undefined) => ProjectFolder | undefined;
  /** Shows a folder that was just opened or created; returns its workspace key. */
  readonly showOpened: (opened: ProjectFolder) => string | undefined;
}

/** The shared workspace list and its open, close and reopen actions. `onClosed` runs once a close actually goes ahead. */
export function useWorkspaces(agents: readonly Agent[], teams: readonly TeamView[], notify?: Notify, onClosed?: (keys: readonly string[]) => void): Workspaces {
  const openedFolders = useProjectFolders();
  const { closedKeys, close: hide, open: reopen } = useClosedOffices();
  const list = useMemo(
    () => workspaceList(agents, teams, openedFolders.map((opened) => opened.path), closedKeys),
    [agents, teams, openedFolders, closedKeys],
  );
  const [pendingClose, setPendingClose] = useState<PendingClose>();
  const removeWorkspaces = useCallback((keys: readonly string[]) => {
    const plan = planCloseWorkspaces(keys, openedFolders, list.all);
    for (const opened of plan.forget) {
      forgetProjectFolder(opened.id).catch((error: Error) => notify?.(`Could not close ${opened.path}: ${error.message}`, 'error'));
    }
    if (plan.hide.length) hide(plan.hide);
    onClosed?.(keys);
  }, [openedFolders, list.all, hide, notify, onClosed]);
  const closeNow = useCallback(async ({ keys, plan }: PendingClose) => {
    removeWorkspaces(keys);
    const failures = await shutDownWorkspaces(plan, shutdownActions);
    if (failures.length) notify?.(`Some of this workspace could not be stopped. ${failures.join(' · ')}`, 'error');
    else if (hasWorkToStop(plan)) notify?.(`Closed ${plan.names.join(', ')}.`);
  }, [removeWorkspaces, notify]);
  const checking = useRef(false);
  /** Closes when nothing would stop beyond what `shown` listed; otherwise asks (again) with the current list. */
  const checkAndClose = useCallback((keys: readonly string[], shown?: WorkspaceShutdown) => {
    if (keys.length === 0 || checking.current) return;
    checking.current = true;
    // Asked fresh: the overview does not track consoles, and one may have opened since the board's last poll.
    api.consoles().then(({ consoles }) => {
      const request = { keys, plan: planWorkspaceShutdown(keys, list.all, consoles, agents) };
      const needsConsent = shown ? stopsMoreThan(request.plan, shown) : hasWorkToStop(request.plan);
      if (needsConsent) setPendingClose(request);
      else void closeNow(request);
    }).catch((error: Error) => notify?.(`Could not close the workspace: ${error.message}`, 'error'))
      .finally(() => { checking.current = false; });
  }, [list.all, agents, closeNow, notify]);
  const close = useCallback((keys: readonly string[]) => checkAndClose(keys), [checkAndClose]);
  const confirmClose = () => { if (pendingClose) checkAndClose(pendingClose.keys, pendingClose.plan); setPendingClose(undefined); };
  const cancelClose = useCallback(() => setPendingClose(undefined), []);
  const openedFor = useCallback(
    (key: string | undefined) => openedFolders.find((opened) => folder(opened.path)?.key === key),
    [openedFolders],
  );
  const showOpened = useCallback((opened: ProjectFolder) => {
    const key = folder(opened.path)?.key;
    if (key) reopen(key);
    return key;
  }, [reopen]);
  return { ...list, closedKeys, openedFolders, close, pendingClose, confirmClose, cancelClose, reopen, openedFor, showOpened };
}
