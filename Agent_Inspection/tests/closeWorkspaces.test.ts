import { describe, expect, it, vi } from 'vitest';
import type { Agent, ConsoleInfo, TeamView } from '../web/src/api.ts';
import { hasWorkToStop, planWorkspaceShutdown, shutDownWorkspaces, stopsMoreThan, type ShutdownActions } from '../web/src/closeWorkspaces.ts';
import { stationOffices } from '../web/src/stationOffices.ts';
import { makeAgent } from './helpers.ts';

const HERE = 'folder:c:/work/here';
const agent = (id: string, over: Partial<Agent> = {}): Agent => makeAgent({ id, name: id, cwd: 'C:/work/here', ...over });
const con = (id: string, over: Partial<ConsoleInfo> = {}): ConsoleInfo =>
  ({ id, name: `c${id}`, kind: 'claude', cwd: 'C:\\work\\Here', state: 'running', createdAt: 1, lastOutputAt: 0, ...over });
const team = (id: string, agentIds: readonly string[]): TeamView => ({
  id, name: id, repoRoot: 'C:/work/here', status: 'running',
  members: agentIds.map((agentId) => ({ id: agentId, name: agentId, role: 'worker', vendor: 'claude', agentId, worktree: '', branch: '', merged: false })),
} as unknown as TeamView);
const plan = (agents: readonly Agent[], consoles: readonly ConsoleInfo[] = [], teams: readonly TeamView[] = []) =>
  planWorkspaceShutdown([HERE], stationOffices(agents, teams), consoles, agents);
const ids = (list: readonly { readonly id: string }[]) => list.map((entry) => entry.id);

function actions(calls: string[] = []): ShutdownActions {
  const record = (name: string) => vi.fn(async (id: string) => { calls.push(`${name}:${id}`); });
  return { stopPreview: record('preview'), disbandTeam: record('team'), stopAgent: record('agent'), dismissConsole: record('console') };
}

describe('planWorkspaceShutdown', () => {
  it('takes the agents and consoles of the closed workspace only', () => {
    const result = plan([agent('a'), agent('b', { cwd: 'C:/work/other' })], [con('1'), con('2', { cwd: 'C:/work/other' })]);
    expect(ids(result.agents)).toEqual(['a']);
    expect(ids(result.consoles)).toEqual(['1']);
  });

  it('ends an agent running in a console through that console', () => {
    const result = plan([agent('a', { stopBlockedReason: 'shared app-server' })], [con('1', { agentId: 'a' })]);
    expect(result.agents).toEqual([]);
    expect(result.blocked).toEqual([]);
    expect(ids(result.consoles)).toEqual(['1']);
  });

  it('also stops an agent opened in a console, or it would come back when the console closes', () => {
    expect(ids(plan([agent('a', { tier: 'A', inTerminal: true })], [con('1', { agentId: 'a' })]).agents)).toEqual(['a']);
  });

  it('skips stopped agents and subagents, and lists agents that cannot be stopped', () => {
    const result = plan([agent('gone', { status: 'stopped' }), agent('p'), agent('sub', { parentId: 'p' }), agent('x', { stopBlockedReason: 'shared' })]);
    expect(ids(result.agents)).toEqual(['p']);
    expect(ids(result.blocked)).toEqual(['x']);
  });

  it('disbands teams, which stops their Waystation-run members', () => {
    const result = plan([agent('m', { tier: 'A', cwd: 'C:/trees/m' }), agent('a')], [], [team('t', ['m'])]);
    expect(ids(result.teams)).toEqual(['t']);
    expect(ids(result.agents)).toEqual(['a']);
  });

  it('ends a team member terminal running in its worktree', () => {
    const base = team('t', ['m']);
    const withTree = { ...base, members: base.members.map((member) => ({ ...member, worktree: 'C:/trees/m' })) };
    const result = plan([agent('cli', { cwd: 'C:/trees/m' })], [con('1', { cwd: 'C:/trees/m' })], [withTree]);
    expect(ids(result.consoles)).toEqual(['1']);
    expect(ids(result.agents)).toEqual(['cli']);
  });

  it('stops a preview left behind by a stopped agent', () => {
    expect(ids(plan([agent('gone', { status: 'stopped' })]).previewAgents)).toEqual(['gone']);
  });

  it('notices work that started after the person was asked', () => {
    const shown = plan([agent('a')]);
    expect(stopsMoreThan(plan([agent('a'), agent('new')]), shown)).toBe(true);
    expect(stopsMoreThan(plan([agent('a')], [con('1')]), shown)).toBe(true);
    expect(stopsMoreThan(plan([]), shown)).toBe(false);
  });

  it('has nothing to stop in an empty workspace or one with only exited sessions', () => {
    expect(hasWorkToStop(plan([]))).toBe(false);
    expect(hasWorkToStop(plan([agent('a', { status: 'stopped' })], [con('1', { state: 'exited' })]))).toBe(false);
    expect(hasWorkToStop(plan([], [con('1', { kind: 'shell' })]))).toBe(true);
  });
});

describe('shutDownWorkspaces', () => {
  it('stops previews, then teams, then agents, then consoles', async () => {
    const calls: string[] = [];
    const target = plan([agent('m', { tier: 'A' }), agent('a')], [con('1'), con('2', { state: 'exited' })], [team('t', ['m'])]);
    expect(await shutDownWorkspaces(target, actions(calls))).toEqual([]);
    expect(calls).toEqual(['preview:m', 'team:t', 'agent:a', 'console:1', 'console:2']);
  });

  it('carries on after a failure and reports what is still running', async () => {
    const failing = { ...actions(), stopAgent: vi.fn(async (id: string) => { if (id === 'a') throw new Error('refused'); }) };
    expect(await shutDownWorkspaces(plan([agent('a'), agent('b')], [con('1')]), failing)).toEqual(['a: refused']);
    expect(failing.stopAgent).toHaveBeenCalledWith('b');
    expect(failing.dismissConsole).toHaveBeenCalledWith('1');
  });

  it('treats a session that already exited as closed', async () => {
    const gone = { ...actions(), stopAgent: vi.fn(async () => { throw new Error('Process is no longer running.'); }) };
    expect(await shutDownWorkspaces(plan([agent('a')]), gone)).toEqual([]);
  });
});
