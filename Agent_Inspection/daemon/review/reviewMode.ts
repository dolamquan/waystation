/**
 * Review mode: while it is on for an agent, every tool call that can change something (edits, writes, shell
 * commands, unknown or MCP tools) waits for the operator's approval on the canvas. Tool calls that only look
 * (read, search, list, plan) pass straight through, so the agent is not stopped for every file it opens.
 *
 * Built on Intercept: review mode turns Intercept on for the agent and lets read-only calls pass. Unknown tools
 * are held, so a new tool is reviewed rather than silently allowed.
 */

/** Tools that cannot change files, run commands or reach outside the session. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite', 'TodoRead', 'WebSearch', 'WebFetch',
  'ToolSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'BashOutput', 'TaskOutput',
  // These hand control back to the person in the terminal, which is itself a review step.
  'AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode',
  // A subagent's own tool calls go through the same hook, so starting one changes nothing by itself.
  'Task', 'Agent',
]);

export function isReadOnlyTool(toolName: string): boolean {
  return READ_ONLY_TOOLS.has(toolName);
}

/** The hook answer that means "no opinion": Claude Code applies its own permission rules. */
export const PASS_DECISION = { behavior: 'pass' } as const;
export type PassDecision = typeof PASS_DECISION;

/** Which agents are in review mode. In memory: Intercept flags are cleared when Waystation shuts down, so is this. */
export class ReviewModes {
  private readonly agents = new Set<string>();

  has(agentId: string): boolean {
    return this.agents.has(agentId);
  }

  set(agentId: string, on: boolean): void {
    if (on) this.agents.add(agentId);
    else this.agents.delete(agentId);
  }

  /** Review mode passes this call through without asking: the agent is in review mode and the tool only reads. */
  passes(agentId: string, toolName: string): boolean {
    return this.has(agentId) && isReadOnlyTool(toolName);
  }

  list(): string[] {
    return [...this.agents];
  }

  clear(): void {
    this.agents.clear();
  }
}
