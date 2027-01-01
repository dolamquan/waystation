import type { Tool } from '@github/copilot-sdk';
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { HostTool } from './types.ts';

/**
 * Tools that run inside Waystation and are handed to one agent, without a separate MCP server process. Research agents
 * get their library search this way: the rest of their tools stay limited by researchGuard.ts.
 */

const SERVER = 'library';

async function answer(host: HostTool, args: Record<string, unknown>): Promise<{ readonly text: string; readonly isError: boolean }> {
  try { return { text: await host.run(args), isError: false }; }
  catch (error) { return { text: error instanceof Error ? error.message : 'That did not work.', isError: true }; }
}

const fieldOf = ({ type, description, isOptional }: HostTool['parameters'][string]) => {
  const field = (type === 'number' ? z.number() : z.string()).describe(description);
  return isOptional ? field.optional() : field;
};

export function claudeHostTools(tools: readonly HostTool[]): Record<string, McpSdkServerConfigWithInstance> {
  if (!tools.length) return {};
  return { [SERVER]: createSdkMcpServer({
    name: SERVER, alwaysLoad: true,
    tools: tools.map((host) => tool(host.name, host.description, Object.fromEntries(Object.entries(host.parameters).map(([name, field]) => [name, fieldOf(field)])), async (args) => {
      const { text, isError } = await answer(host, args);
      return { content: [{ type: 'text' as const, text }], isError };
    }, { annotations: { readOnlyHint: true, openWorldHint: false } })),
  }) };
}

export function copilotHostTools(tools: readonly HostTool[]): Tool[] {
  return tools.map((host) => ({
    name: host.name, description: host.description, skipPermission: true, defer: 'never' as const,
    parameters: {
      type: 'object', additionalProperties: false,
      properties: Object.fromEntries(Object.entries(host.parameters).map(([name, { type, description }]) => [name, { type, description }])),
      required: Object.entries(host.parameters).filter(([, field]) => !field.isOptional).map(([name]) => name),
    },
    handler: async (args: unknown) => (await answer(host, args && typeof args === 'object' ? args as Record<string, unknown> : {})).text,
  }));
}
