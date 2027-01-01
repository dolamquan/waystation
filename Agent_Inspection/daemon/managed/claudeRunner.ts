import { randomUUID } from 'node:crypto';
import {
  query, type CanUseTool, type HookCallbackMatcher, type McpServerConfig, type McpStdioServerConfig, type Query, type SDKMessage,
  type SdkPluginConfig, type SDKUserMessage, type SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import { engineOption } from './claudeEngine.ts';
import { READ_TOOL_MATCHER, WRITE_TOOL_MATCHER, readViolation, writeViolation } from './writeGuard.ts';
import { claudeHostTools } from './libraryTools.ts';
import { RESEARCH_TOOLS, researchDenial } from './researchGuard.ts';
import { MANAGED_ENV_FLAG, paths } from '../config.ts';
import type { Agent, AgentStatus, SlashCommandInfo } from '../domain/types.ts';
import { projectName, summarize, taskTitle } from '../domain/text.ts';
import { normalizeClaudeLine } from '../collectors/normalizers.ts';
import { AsyncQueue } from './asyncQueue.ts';
import { extractImageRefs, readImageBase64 } from './attachments.ts';
import type { ManagedHost, ManagedLaunch, ManagedRunner } from './types.ts';
import { UsageMeter, claudeUsageSample } from '../usage/usageMeter.ts';
import { claudeSdkLimits } from '../usage/planLimits.ts';
import { remoteHeaderPlan } from './cliCommands.ts';
import { WAYSTATION_CONTEXT, waystationInstructions } from './waystationContext.ts';
import { activityFromEvent } from '../../shared/plainActivity.ts';
import type { SwitchableMode } from '../../shared/claudeCommands.ts';
import type { ControlAccount, ControlAgentType, ControlContext, ControlMcpServer, ControlModel } from '../commands/types.ts';

/** Claude Code's built-in "ask the user" tool. Managed agents have no terminal, so the tower answers. */
export const ASK_TOOL = 'AskUserQuestion';

/** A user turn. Pasted images (`[Image #N: path]` references) become image blocks, as in Claude Code. */
export function userMessage(text: string, attachmentsDir: string = paths.attachmentsDir): SDKUserMessage {
  const { text: label, images } = extractImageRefs(text, attachmentsDir);
  const content = images.length
    ? [
      ...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: readImageBase64(image) } })),
      ...(label ? [{ type: 'text', text: label }] : []),
    ]
    : text;
  return { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null } as SDKUserMessage;
}

/** The commands a remote composer can offer: terminal-bound ones (exit, statusline…) need Claude Code's own UI. */
export function composerCommands(commands: readonly SlashCommand[], terminalOnly: ReadonlySet<string>): SlashCommandInfo[] {
  return commands
    .filter((command) => command.name && !terminalOnly.has(command.name))
    .map((command) => ({ name: command.name, description: command.description || undefined, argumentHint: command.argumentHint || undefined }));
}

/** Host tools must be visible from the first turn, not deferred behind tool search. */
const ALWAYS_LOAD = new Set(['team', 'notify']);

export interface ClaudeSdkMcp {
  readonly mcpServers?: Record<string, McpServerConfig>;
  /** Secret values the CLI expands from its own environment (`${VAR}` in `--mcp-config`). */
  readonly env: Readonly<Record<string, string>>;
}

/**
 * The SDK passes MCP config to the CLI on its command line, readable by any local process. So secrets never
 * go into it: stdio secrets are inherited by name and remote header values become `${VAR}` placeholders
 * the CLI expands from its environment.
 */
export function claudeSdkMcp(launch: Pick<ManagedLaunch, 'mcpServers' | 'remoteMcpServers'>): ClaudeSdkMcp {
  const plan = remoteHeaderPlan(launch.remoteMcpServers);
  const stdio = Object.entries(launch.mcpServers ?? {}).map(([name, server]): [string, McpServerConfig] => [name, {
    type: 'stdio',
    command: server.command,
    args: [...server.args],
    env: { ...server.env, ...Object.fromEntries((server.inheritEnv ?? []).map((key) => [key, `\${${key}}`])) },
    ...(ALWAYS_LOAD.has(name) ? { alwaysLoad: true } : {}),
  } satisfies McpStdioServerConfig]);
  const remote = Object.entries(launch.remoteMcpServers ?? {}).map(([name, server]): [string, McpServerConfig] => {
    const headers = Object.fromEntries(Object.entries(plan.vars[name] ?? {}).map(([header, variable]) => [header, `\${${variable}}`]));
    return [name, { type: server.type, url: server.url, ...(Object.keys(headers).length ? { headers } : {}) }];
  });
  const all = [...stdio, ...remote];
  return { mcpServers: all.length ? Object.fromEntries(all) : undefined, env: plan.env };
}

export function sdkPlugins(plugins: ManagedLaunch['plugins']): SdkPluginConfig[] | undefined {
  return plugins?.length ? [...new Set(plugins)].map((path) => ({ type: 'local' as const, path })) : undefined;
}

type Violation = (toolName: string, input: Record<string, unknown>) => string | undefined | Promise<string | undefined>;

function denyHook(matcher: string, violation: Violation): HookCallbackMatcher {
  return {
    matcher,
    hooks: [async (input) => {
      if (input.hook_event_name !== 'PreToolUse') return {};
      const reason = await violation(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>);
      return reason
        ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
        : {};
    }],
  };
}

/** Programmatic hooks run even when user settings pre-approve a tool, unlike canUseTool. */
export function guardHooks(launch: ManagedLaunch): HookCallbackMatcher[] {
  const { writeRoot, readGuard, cwd } = launch;
  return [
    ...(launch.toolPolicy === 'chat-only' ? [denyHook('.*', () => 'This agent is restricted to conversation. Tools are disabled.')] : []),
    ...(launch.toolPolicy === 'research' ? [denyHook('.*', (tool, input) => researchDenial(tool, input, cwd, launch.research))] : []),
    ...(writeRoot ? [denyHook(WRITE_TOOL_MATCHER, (tool, input) => writeViolation(tool, input, writeRoot))] : []),
    ...(readGuard ? [denyHook(READ_TOOL_MATCHER, (tool, input) => readViolation(tool, input, cwd, readGuard))] : []),
  ];
}

/** Tier A Claude agent driven through the Claude Agent SDK with streaming input. */
export class ClaudeRunner implements ManagedRunner {
  readonly id: string;
  private sid: string | undefined;
  private status: AgentStatus = 'busy';
  private activity: string | undefined;
  private lastEventAt = Date.now();
  private readonly startedAt = Date.now();
  private intercepting: boolean;
  private readonly input = new AsyncQueue<SDKUserMessage>();
  private readonly abort = new AbortController();
  private readonly q: Query;
  private readonly meter: UsageMeter;
  private lastError: string | undefined;
  private slashCommands: readonly SlashCommandInfo[] | undefined;
  private permissionMode: string | undefined;
  private cliVersion: string | undefined;
  private terminalCommands: ReadonlySet<string> = new Set();

  constructor(readonly launch: ManagedLaunch, private readonly host: ManagedHost) {
    this.id = launch.agentId ?? `managed:${randomUUID()}`;
    this.meter = new UsageMeter(launch.model);
    this.intercepting = launch.intercept ?? false;
    // Continuing a session without a fork keeps its id, so it is known before the SDK reports it.
    if (launch.resumeSessionId && launch.fork === false) this.sid = launch.resumeSessionId;
    if (launch.prompt) this.input.push(userMessage(launch.prompt));
    else this.status = 'idle';
    const mcp = claudeSdkMcp(launch);
    const plugins = sdkPlugins(launch.plugins);
    const systemPrompt = waystationInstructions(launch);
    this.q = query({
      prompt: this.input,
      options: {
        cwd: launch.cwd,
        ...engineOption(),
        abortController: this.abort,
        canUseTool: this.canUseTool,
        disallowedTools: ['PushNotification'],
        permissionMode: 'default',
        settingSources: launch.toolPolicy ? [] : ['user', 'project', 'local'],
        ...(launch.toolPolicy === 'chat-only' ? { tools: [] } : {}),
        ...(launch.toolPolicy === 'research' ? { tools: [...RESEARCH_TOOLS], strictMcpConfig: true } : {}),
        // These agents are given text from papers, pages and messages. Without this, Claude Code reads every `@path` in it
        // and attaches that file, which is not a tool call: none of the limits below would see it.
        ...(launch.toolPolicy ? { verbatimPrompts: true } : {}),
        // Reading a stack of papers takes many steps; the runaway guard still watches a research agent.
        ...(launch.toolPolicy && launch.toolPolicy !== 'research' ? { maxTurns: 8 } : {}),
        // Secrets in launch.env stay in the environment (inherited by stdio MCP servers), never in argv.
        env: { ...process.env, ...launch.env, ...mcp.env, [MANAGED_ENV_FLAG]: '1' } as Record<string, string>,
        ...(launch.model ? { model: launch.model } : {}),
        ...(mcp.mcpServers || launch.research ? { mcpServers: { ...mcp.mcpServers, ...claudeHostTools(launch.research?.tools ?? []) } } : {}),
        ...(plugins ? { plugins } : {}),
        hooks: {
          PreToolUse: [
            // Review gate: git commit/push waits until the operator approved exactly this working tree.
            { matcher: 'Bash|PowerShell', hooks: [async (input) => {
              if (input.hook_event_name !== 'PreToolUse' || !this.host.reviewGate) return {};
              const toolInput = input.tool_input as { command?: unknown } | undefined;
              const command = typeof toolInput?.command === 'string' ? toolInput.command : '';
              const denied = await this.host.reviewGate(this.id, command);
              return denied ? { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: denied } } : {};
            }] } satisfies HookCallbackMatcher,
            ...(launch.writeRoot || launch.readGuard || launch.toolPolicy ? [
            ...guardHooks(launch),
            ...(launch.toolPolicy === 'review-tools' ? [{ matcher: '.*', hooks: [async (input) => {
              if (input.hook_event_name !== 'PreToolUse') return {};
              const decision = await this.host.requestDecision({ agentId: this.id, sessionId: this.sid ?? this.id, toolName: input.tool_name, input: (input.tool_input ?? {}) as Record<string, unknown>, origin: 'managed' }, this.abort.signal);
              return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: decision.behavior === 'allow' ? 'allow' as const : 'deny' as const,
                ...(decision.behavior === 'allow' && decision.updatedInput ? { updatedInput: decision.updatedInput } : {}), permissionDecisionReason: decision.behavior === 'deny' ? decision.message : 'Operator tool review.' } };
            }] } satisfies HookCallbackMatcher] : []),
            ] : []),
          ],
          SubagentStart: [{ hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: WAYSTATION_CONTEXT } })] }],
        },
        ...(launch.resumeSessionId ? { resume: launch.resumeSessionId, forkSession: launch.fork ?? true } : {}),
        // Keep new conversations' rendered prefix stable. Adopting a session must refresh any older
        // recorded prompt so current Waystation instructions take effect. SDK caching stays enabled.
        systemPrompt: { type: 'preset', preset: 'claude_code', append: systemPrompt, snapshot: !launch.resumeSessionId },
      },
    });
    this.publish();
    if (launch.prompt) this.event('prompt', summarize(launch.prompt));
    void this.pump();
  }

  get sessionId(): string | undefined {
    return this.sid;
  }

  get model(): string | undefined {
    return this.launch.model;
  }

  snapshot(): Agent {
    return {
      id: this.id,
      vendor: 'claude',
      tier: 'A',
      name: this.launch.name ?? taskTitle(this.launch.prompt) ?? `Managed Claude · ${projectName(this.launch.cwd)}`,
      sessionId: this.sid,
      cwd: this.launch.cwd,
      project: projectName(this.launch.cwd),
      status: this.status,
      source: `Claude Agent SDK${this.launch.model ? ` · ${this.launch.model}` : ''} · launched here`,
      currentActivity: this.activity,
      startedAt: this.startedAt,
      lastEventAt: this.lastEventAt,
      hooked: false,
      intercepting: this.intercepting,
      canInstruct: this.status !== 'stopped',
      model: this.meter.model,
      usage: this.meter.snapshot(),
      lastError: this.lastError,
      slashCommands: this.slashCommands,
    };
  }

  async send(text: string): Promise<void> {
    if (this.input.isClosed) throw new Error('agent has stopped');
    this.input.push(userMessage(text));
    this.status = 'busy';
    this.event('prompt', summarize(extractImageRefs(text, paths.attachmentsDir).text));
  }

  async interrupt(): Promise<void> {
    if (this.status === 'stopped') throw new Error('agent has stopped');
    await this.q.interrupt();
    this.event('system', 'Interrupted from the tower');
  }

  // Live controls behind the composer's /model, /mcp, /context, /status and /agents (see daemon/commands).
  get mode(): string | undefined { return this.permissionMode; }
  get version(): string | undefined { return this.cliVersion; }
  get currentModel(): string | undefined { return this.meter.model ?? this.launch.model; }

  async models(): Promise<ControlModel[]> {
    return (await this.q.supportedModels()).map((m) => ({ value: m.value, displayName: m.displayName, description: m.description }));
  }

  async setModel(model: string): Promise<void> {
    await this.q.setModel(model);
    this.meter.setModel(model);
    this.event('system', `Model switched to ${model}`);
  }

  async mcpStatus(): Promise<ControlMcpServer[]> {
    return (await this.q.mcpServerStatus()).map((s) => ({ name: s.name, status: s.status, scope: s.scope, error: s.error }));
  }

  async mcpReconnect(name: string): Promise<void> {
    await this.q.reconnectMcpServer(name);
  }

  async mcpToggle(name: string, enabled: boolean): Promise<void> {
    await this.q.toggleMcpServer(name, enabled);
  }

  async contextUsage(): Promise<ControlContext> {
    const usage = await this.q.getContextUsage({ detail: 'summary' });
    return {
      totalTokens: usage.totalTokens, maxTokens: usage.maxTokens, percentage: usage.percentage,
      categories: usage.categories.filter((c) => c.kind === 'used' && c.tokens > 0).map((c) => ({ name: c.name, tokens: c.tokens })),
    };
  }

  async setPermissionMode(mode: SwitchableMode): Promise<void> {
    await this.q.setPermissionMode(mode);
    this.permissionMode = mode;
    this.event('system', `Permission mode set to ${mode}`);
  }

  async agentTypes(): Promise<ControlAgentType[]> {
    return (await this.q.supportedAgents()).map((a) => ({ name: a.name, description: a.description }));
  }

  async account(): Promise<ControlAccount> {
    const info = await this.q.accountInfo();
    return { subscriptionType: info.subscriptionType, organization: info.organization, apiProvider: info.apiProvider };
  }

  setIntercepting(on: boolean): void {
    this.intercepting = on;
    this.publish();
  }

  async stop(): Promise<void> {
    this.input.close();
    this.abort.abort();
    this.status = 'stopped';
    this.event('stop', 'Stopped from the tower');
  }

  private canUseTool: CanUseTool = async (toolName, input, options) => {
    if (this.launch.toolPolicy === 'chat-only') return { behavior: 'deny', message: 'Tools are disabled for this conversation-only agent.' };
    // Review policy is enforced in PreToolUse even for normally pre-approved tools.
    if (this.launch.toolPolicy === 'review-tools') return { behavior: 'allow', updatedInput: input };
    if (this.launch.toolPolicy === 'research') {
      const message = await researchDenial(toolName, input, this.launch.cwd, this.launch.research);
      if (message) return { behavior: 'deny', message };
    }
    // A question for the operator is always held for an answer, intercepting or not.
    if (toolName === ASK_TOOL) return this.askOperator(input, options?.signal);
    if (!this.intercepting) return { behavior: 'allow', updatedInput: input };
    this.status = 'waiting';
    this.publish();
    const decision = await this.host.requestDecision({
      agentId: this.id,
      sessionId: this.sid ?? this.id,
      toolName,
      input,
      origin: 'managed',
    }, options?.signal);
    this.status = 'busy';
    this.publish();
    if (decision.behavior === 'allow') return { behavior: 'allow', updatedInput: decision.updatedInput ?? input };
    if (decision.behavior === 'deny') return { behavior: 'deny', message: decision.message };
    return { behavior: 'deny', message: 'No decision from the operator in time; tool call skipped.' };
  };

  /** The operator answers in the tower; the answers ride back in the tool input, as Claude Code's own prompt does. */
  private async askOperator(input: Record<string, unknown>, signal?: AbortSignal) {
    this.status = 'waiting';
    this.publish();
    const decision = await this.host.requestDecision({
      agentId: this.id, sessionId: this.sid ?? this.id, toolName: ASK_TOOL, input, origin: 'managed',
    }, signal);
    this.status = 'busy';
    this.publish();
    if (decision.behavior === 'allow') return { behavior: 'allow' as const, updatedInput: decision.updatedInput ?? input };
    if (decision.behavior === 'deny') return { behavior: 'deny' as const, message: decision.message };
    return { behavior: 'deny' as const, message: 'The operator did not answer in time. Continue with your best judgement and say which option you chose.' };
  }

  /** Asked once the session is up; the list then follows commands_changed pushes. */
  private async loadCommands(): Promise<void> {
    try {
      this.setCommands(await this.q.supportedCommands());
    } catch {
      // Older CLIs cannot list commands; the composer then offers Waystation's own commands only.
    }
  }

  private setCommands(commands: readonly SlashCommand[]): void {
    this.slashCommands = composerCommands(commands, this.terminalCommands);
    this.publish();
  }

  private async pump(): Promise<void> {
    try {
      for await (const message of this.q) this.handle(message);
    } catch (error) {
      if (!this.abort.signal.aborted) {
        this.lastError = summarize((error as Error).message, 300);
        this.event('error', summarize((error as Error).message));
      }
    } finally {
      this.status = 'stopped';
      this.input.close();
      this.publish();
      this.host.onExit(this.id);
    }
  }

  private handle(message: SDKMessage): void {
    if (message.type === 'system' && 'session_id' in message && typeof message.session_id === 'string') {
      this.sid = message.session_id;
    }
    if (message.type === 'system' && message.subtype === 'init') {
      if (typeof message.model === 'string') this.meter.setModel(message.model);
      this.terminalCommands = new Set(message.terminal_slash_commands ?? []);
      this.permissionMode = message.permissionMode;
      this.cliVersion = message.claude_code_version;
      void this.loadCommands();
    }
    if (message.type === 'system' && message.subtype === 'commands_changed') this.setCommands(message.commands);
    // Plan-limit utilization for the Usage page (claude.ai subscriptions only).
    if (message.type === 'rate_limit_event') claudeSdkLimits.record(message);
    if (message.type === 'user') {
      for (const event of normalizeClaudeLine(this.id, message).events) if (event.kind === 'tool_result') this.event(event.kind, event.summary, event.tool);
    }
    if (message.type === 'assistant') {
      const sample = claudeUsageSample(message);
      if (sample) this.meter.addClaude(sample);
      for (const event of normalizeClaudeLine(this.id, message).events) this.event(event.kind, event.summary, event.tool);
    }
    if (message.type === 'result') {
      this.status = 'idle';
      const window = this.meter.model ? message.modelUsage?.[this.meter.model]?.contextWindow : undefined;
      this.meter.setContext(undefined, window);
      this.lastError = message.subtype === 'success' ? undefined : `Turn ended: ${message.subtype.replace(/_/g, ' ')}`;
      const cost = 'total_cost_usd' in message && typeof message.total_cost_usd === 'number'
        ? ` · $${message.total_cost_usd.toFixed(4)}` : '';
      this.event('status', `turn complete (${message.subtype})${cost}`);
    }
  }

  private event(kind: Parameters<ManagedHost['onEvent']>[0]['kind'], summary: string, tool?: Parameters<ManagedHost['onEvent']>[0]['tool']): void {
    this.lastEventAt = Date.now();
    if (kind !== 'status') this.activity = activityFromEvent({ kind, summary });
    this.host.onEvent({ agentId: this.id, ts: this.lastEventAt, kind, summary, ...(tool ? { tool } : {}) });
    this.publish();
  }

  private publish(): void {
    this.host.onAgent(this.snapshot());
  }
}
