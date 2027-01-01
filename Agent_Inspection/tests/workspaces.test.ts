import { afterEach, describe, expect, it, vi } from 'vitest';

// The browser API client reads window state on import; only its request function is used here.
const daemon = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../web/src/api.ts', () => ({ request: daemon.request }));
import type { Agent, ConsoleInfo } from '../web/src/api.ts';
import { buildBoardItems } from '../web/src/components/consoles/boardItems.ts';
import { boardFoldersFor, itemsOutside } from '../web/src/components/consoles/boardFolders.ts';
import { forgetProjectFolder, openProjectFolder, projectFoldersSnapshot, type ProjectFolder } from '../web/src/projectFolders.ts';
import { updateClosedOffices } from '../web/src/stationOfficeTabs.ts';
import { planCloseWorkspaces, workspaceList } from '../web/src/workspaces.ts';
import { makeAgent } from './helpers.ts';

const NOW = 1_000_000;
const agent = (id: string, cwd: string): Agent => makeAgent({ id, cwd });
const con = (id: string, cwd: string): ConsoleInfo =>
  ({ id, name: `c${id}`, kind: 'shell', cwd, state: 'running', createdAt: 1, lastOutputAt: 0 });
const opened = (id: string, path: string): ProjectFolder => ({ id, path, openedAt: 1 });

/** What each view shows: the overview's open tabs and the board's project chips. */
function bothStrips(agents: readonly Agent[], consoles: readonly ConsoleInfo[], openedPaths: readonly string[], closedKeys: readonly string[]) {
  const list = workspaceList(agents, [], openedPaths, closedKeys);
  const items = itemsOutside(buildBoardItems(consoles, agents), closedKeys);
  const board = boardFoldersFor(list.open, items, NOW);
  return {
    overview: list.open.map((office) => office.name),
    board: board.map((entry) => entry.name),
    boardCounts: board.map((entry) => entry.items.length),
    closed: list.closed.map((office) => office.name),
  };
}

describe('one workspace list for the overview and the console board', () => {
  const agents = [agent('a', 'C:/work/agents'), agent('g', 'C:/work/Graduate Application'), agent('p', 'C:/work/phil 120 - final project')];
  const openedPaths = ['C:/work/Resume', 'C:\\work\\agents\\'];
  const phil = 'folder:c:/work/phil 120 - final project';

  it('shows the same projects, in the same order and with the same names, in both views', () => {
    const strips = bothStrips(agents, [con('1', 'c:/work/agents')], openedPaths, []);
    expect(strips.overview).toEqual(['agents', 'Graduate Application', 'phil 120 - final project', 'Resume']);
    expect(strips.board).toEqual(strips.overview);
    expect(strips.boardCounts).toEqual([2, 1, 1, 0]);
  });

  it('leaves a workspace closed in the overview off the board, sessions included', () => {
    const strips = bothStrips(agents, [con('1', 'C:/work/phil 120 - final project')], openedPaths, [phil]);
    expect(strips.board).toEqual(['agents', 'Graduate Application', 'Resume']);
    expect(strips.board).toEqual(strips.overview);
    expect(strips.closed).toEqual(['phil 120 - final project']);
    const items = itemsOutside(buildBoardItems([con('1', 'C:/work/phil 120 - final project')], agents), [phil]);
    expect(items.map((item) => item.key)).toEqual(['agent:a', 'agent:g']);
  });

  it('takes projects only from the workspace list, not from remembered sketches or canvas tiles', () => {
    // Before, remembered planning sketches and canvas tiles each added a "0" chip to the board only (e.g. "nebius_test", "6").
    const strips = bothStrips(agents, [], [], []);
    expect(strips.board).not.toContain('nebius_test');
    expect(strips.board).not.toContain('6');
    expect(strips.board).toEqual(strips.overview);
  });

  it('keeps sessions from folders outside the list under All projects without adding a chip', () => {
    const items = buildBoardItems([con('1', 'C:/elsewhere')], agents);
    const board = boardFoldersFor(workspaceList(agents, [], [], []).open, items, NOW);
    expect(board.map((entry) => entry.name)).toEqual(['agents', 'Graduate Application', 'phil 120 - final project']);
    expect(itemsOutside(items, []).map((item) => item.key)).toContain('console:1');
  });
});

describe('closing workspaces', () => {
  it('forgets opened projects and hides only workspaces that still have sessions', () => {
    const list = workspaceList([agent('a', 'C:/work/busy')], [], ['C:/work/busy', 'C:/work/empty'], []);
    const plan = planCloseWorkspaces(['folder:c:/work/busy', 'folder:c:/work/empty'], [opened('1', 'C:/work/busy'), opened('2', 'C:/work/empty')], list.all);
    expect(plan.forget.map((folder) => folder.id)).toEqual(['1', '2']);
    expect(plan.hide).toEqual(['folder:c:/work/busy']);
  });

  it('hides a session-only workspace without forgetting anything', () => {
    const list = workspaceList([agent('a', 'C:/work/busy')], [], [], []);
    expect(planCloseWorkspaces(['folder:c:/work/busy'], [], list.all)).toEqual({ forget: [], hide: ['folder:c:/work/busy'] });
  });
});

describe('creating and deleting a project from the board updates both views', () => {
  afterEach(() => { daemon.request.mockReset(); });

  it('adds an opened folder to the shared list, then removes it again', async () => {
    daemon.request.mockResolvedValueOnce({ ok: true, folder: { ...opened('new', 'C:/work/fresh'), created: true } });
    await openProjectFolder({ parent: 'C:/work', name: 'fresh' });
    const afterOpen = bothStrips([], [], projectFoldersSnapshot().map((folder) => folder.path), []);
    expect(afterOpen.board).toEqual(['fresh']);
    expect(afterOpen.overview).toEqual(['fresh']);

    expect(daemon.request).toHaveBeenLastCalledWith('POST', '/api/project-folders', { parent: 'C:/work', name: 'fresh' });
    daemon.request.mockResolvedValueOnce({ ok: true, removed: true });
    await forgetProjectFolder('new');
    const afterForget = bothStrips([], [], projectFoldersSnapshot().map((folder) => folder.path), []);
    expect(afterForget.board).toEqual([]);
    expect(afterForget.overview).toEqual([]);
    expect(daemon.request).toHaveBeenLastCalledWith('POST', '/api/project-folders/new/forget');
  });

  it('keeps the list unchanged when the daemon refuses', async () => {
    daemon.request.mockRejectedValueOnce(new Error('nope'));
    const before = projectFoldersSnapshot();
    await expect(openProjectFolder({ path: 'C:/nowhere' })).rejects.toThrow('nope');
    expect(projectFoldersSnapshot()).toBe(before);
  });

  it('shares closed workspaces through one store, so closing on the board closes the overview tab', () => {
    updateClosedOffices((current) => [...current, 'folder:c:/work/busy']);
    let seen: readonly string[] = [];
    updateClosedOffices((current) => { seen = current; return current; });
    expect(seen).toEqual(['folder:c:/work/busy']);
    const strips = bothStrips([agent('a', 'C:/work/busy')], [], [], seen);
    expect(strips.overview).toEqual([]);
    expect(strips.board).toEqual([]);
    updateClosedOffices((current) => current.filter((key) => key !== 'folder:c:/work/busy'));
  });
});
