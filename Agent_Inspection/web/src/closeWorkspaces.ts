import type { Agent, ConsoleInfo, TeamView } from './api.ts';
import { folder, type StationOffice } from './stationOffices.ts';

/** Everything that ends when workspaces are closed. */
export interface WorkspaceShutdown {
  readonly names: readonly string[];
  readonly teams: readonly TeamView[];
  /** Agents to stop themselves; those ended with their console, team or parent are not repeated here. */
  readonly agents: readonly Agent[];
  /** Consoles to end and take off the board, exited ones included. */
  readonly consoles: readonly ConsoleInfo[];
  /** Agents Waystation is not able to stop (e.g. a runtime an editor owns); they keep running. */
  readonly blocked: readonly Agent[];
  /** One agent per working folder, through which that folder's app preview is stopped. */
  readonly previewAgents: readonly Agent[];
}

export interface ShutdownActions {
  readonly stopPreview: (agentId: string) => Promise<unknown>;
  readonly disbandTeam: (teamId: string) => Promise<unknown>;
  readonly stopAgent: (agentId: string) => Promise<unknown>;
  readonly dismissConsole: (consoleId: string) => Promise<unknown>;
}

/** The daemon's answers for something that ended by itself in the meantime: the outcome we wanted. */
const ALREADY_GONE = /no longer running|may have exited|may have been closed|already disbanded/i;

export function planWorkspaceShutdown(
  keys: readonly string[],
  offices: readonly StationOffice[],
  consoles: readonly ConsoleInfo[],
  allAgents: readonly Agent[],
): WorkspaceShutdown {
  const closing = new Set(keys);
  const closingOffices = offices.filter((office) => closing.has(office.key));
  const teams = closingOffices.flatMap((office) => office.teams);
  // A member's own terminal runs in its worktree, a different folder from the team's workspace.
  const worktrees = new Set(teams.flatMap((team) => team.members.flatMap((member) => folder(member.worktree)?.key ?? [])));
  const inWorktree = (cwd: string | undefined): boolean => worktrees.has(folder(cwd)?.key ?? '');
  const officeAgentIds = new Set([
    ...closingOffices.flatMap((office) => office.agents.map((agent) => agent.id)),
    ...allAgents.filter((agent) => inWorktree(agent.cwd)).map((agent) => agent.id),
  ]);
  const closingConsoles = consoles.filter((info) => closing.has(folder(info.cwd)?.key ?? '') || inWorktree(info.cwd)
    || (info.agentId !== undefined && officeAgentIds.has(info.agentId)));
  const inConsole = new Set(closingConsoles.flatMap((info) => (info.state === 'running' && info.agentId ? [info.agentId] : [])));
  const memberIds = new Set(teams.flatMap((team) => team.members.flatMap((member) => (member.agentId ? [member.agentId] : []))));

  const listed = allAgents.filter((agent) => (officeAgentIds.has(agent.id) || inConsole.has(agent.id)) && !agent.parentId);
  const live = listed.filter((agent) => agent.status !== 'stopped');
  const remaining = live.filter((agent) => {
    // An agent handed to a terminal returns to Waystation when that terminal closes, unless it is stopped first.
    if (agent.inTerminal) return true;
    const endsWithTeam = memberIds.has(agent.id) && agent.tier === 'A';
    return !endsWithTeam && !inConsole.has(agent.id);
  });
  // A preview can outlive the agent that started it, so stopped agents count here.
  const byFolder = new Map(listed.flatMap((agent) => {
    const key = folder(agent.cwd)?.key;
    return key ? [[key, agent] as const] : [];
  }).reverse());
  return {
    names: closingOffices.map((office) => office.name),
    teams,
    agents: remaining.filter((agent) => !agent.stopBlockedReason),
    consoles: closingConsoles,
    blocked: remaining.filter((agent) => agent.stopBlockedReason),
    previewAgents: [...byFolder.values()],
  };
}

export const runningConsoles = (plan: WorkspaceShutdown): readonly ConsoleInfo[] => plan.consoles.filter((info) => info.state === 'running');

/** Whether closing would end something, so the person is asked first. */
export const hasWorkToStop = (plan: WorkspaceShutdown): boolean =>
  plan.teams.length > 0 || plan.agents.length > 0 || plan.blocked.length > 0 || runningConsoles(plan).length > 0;

/** Whether `next` would end something the person was not shown in `shown`. */
export function stopsMoreThan(next: WorkspaceShutdown, shown: WorkspaceShutdown): boolean {
  const targets = (plan: WorkspaceShutdown) => [...plan.teams, ...plan.agents, ...plan.blocked, ...runningConsoles(plan)].map((entry) => entry.id);
  const known = new Set(targets(shown));
  return targets(next).some((id) => !known.has(id));
}

/** Runs one kind of stop for every target; returns "name: reason" for each that failed. */
async function stopEach<T extends { readonly id: string; readonly name: string }>(
  targets: readonly T[],
  stop: (id: string) => Promise<unknown>,
): Promise<readonly string[]> {
  const results = await Promise.allSettled(targets.map((target) => stop(target.id)));
  return results.flatMap((result, index) => {
    if (result.status === 'fulfilled') return [];
    const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
    return ALREADY_GONE.test(reason) ? [] : [`${targets[index]!.name}: ${reason}`];
  });
}

/**
 * Ends everything in the plan and returns what could not be ended. The order matters: previews are addressed through an
 * agent, teams would wake a stopped member again, and agents opened in a console must be stopped before it closes.
 */
export async function shutDownWorkspaces(plan: WorkspaceShutdown, actions: ShutdownActions): Promise<readonly string[]> {
  const previews = await stopEach(plan.previewAgents, actions.stopPreview);
  const teams = await stopEach(plan.teams, actions.disbandTeam);
  const agents = await stopEach(plan.agents, actions.stopAgent);
  const consoles = await stopEach(plan.consoles, actions.dismissConsole);
  return [...previews.map((failure) => `App preview of ${failure}`), ...teams, ...agents, ...consoles];
}
