import type { ManagedVendor } from '../../shared/agentProviders.ts';
export type Vendor = ManagedVendor | 'other';

/**
 * A: launched by the tower (full control)
 * B: existing Claude Code session (control via hooks)
 * C: observed only (read + maybe stop)
 */
export type Tier = 'A' | 'B' | 'C';

export type AgentStatus = 'busy' | 'idle' | 'waiting' | 'stopped' | 'unknown';

export interface Agent {
  readonly id: string;
  readonly vendor: Vendor;
  /** Discovery provider identity; vendor remains the integration/control family. */
  readonly providerId?: string;
  readonly providerLabel?: string;
  readonly observation?: { readonly processName: string; readonly created: string; readonly host: 'cli' | 'editor' };
  readonly tier: Tier;
  readonly name: string;
  readonly sessionId?: string;
  readonly pid?: number;
  readonly cwd?: string;
  readonly project: string;
  readonly status: AgentStatus;
  readonly source: string;
  readonly currentActivity?: string;
  readonly startedAt?: number;
  /**
   * When a process last opened this session (Codex: its thread lock was created). Later than startedAt for a
   * resumed thread; console linking uses it to tell which console a resumed thread runs in.
   */
  readonly openedAt?: number;
  readonly lastEventAt?: number;
  readonly hooked: boolean;
  readonly intercepting: boolean;
  /** Review mode: changes wait for the operator's approval on the canvas; reads pass. */
  readonly reviewMode?: boolean;
  /** Present when the Stop action is disabled; explains why. */
  readonly stopBlockedReason?: string;
  readonly canInstruct: boolean;
  /** Negotiated adapter capabilities; absent for native integrations. */
  readonly capabilities?: { readonly resume: boolean; readonly model?: boolean };
  /** The original Claude CLI process is connected through the local VS Code terminal bridge. */
  readonly terminalConnected?: boolean;
  /** Model the agent is running, when known (launch override, transcript or session metadata). */
  readonly model?: string;
  readonly usage?: AgentUsage;
  /** Set by the runaway guard once it has stepped in. */
  readonly breaker?: BreakerInfo;
  /** Why a managed agent ended unexpectedly (crash or failed turn); cleared by the next good turn. */
  readonly lastError?: string;
  /** A Waystation agent currently open in the operator's terminal (real CLI). It comes back when that closes. */
  readonly inTerminal?: boolean;
  /** Registry id of the agent that spawned this one (Claude Code or Codex subagents). */
  readonly parentId?: string;
  /** Present on subagents: what was asked of them, from the spawn metadata. */
  readonly subagent?: SubagentInfo;
  /** Claude Code slash commands this session runs when sent as a message (agents launched from Waystation). */
  readonly slashCommands?: readonly SlashCommandInfo[];
}

export interface SlashCommandInfo {
  /** Without the leading slash, e.g. "compact". */
  readonly name: string;
  readonly description?: string;
  /** e.g. "<file>"; empty when the command takes no arguments. */
  readonly argumentHint?: string;
}

export interface SubagentInfo {
  /** Subagent type, e.g. "Explore" or "general-purpose". */
  readonly type?: string;
  readonly description?: string;
  /** Display name of the parent agent at the time of the last scan. */
  readonly parentName?: string;
}

export interface TokenCounts {
  /** Uncached input tokens. */
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
}

export interface AgentUsage {
  readonly tokens: TokenCounts;
  /** False when only context occupancy was reported; zeros are not usage measurements. */
  readonly tokensReported?: boolean;
  /** Latest raw reading when ACP reporting scope is unknown. Never included in totals. */
  readonly reportedTokens?: TokenCounts;
  /** List-price estimate; absent when the model has no known price (e.g. Codex). */
  readonly costUsd?: number;
  /** Tokens in the most recent request's context window, and the window size. */
  readonly contextTokens?: number;
  readonly contextWindow?: number;
}

export type BreakerLevel = 'ok' | 'warned' | 'constrained' | 'stopped';

export interface BreakerInfo {
  readonly level: BreakerLevel;
  readonly reason: string;
  readonly since: number;
}

export type EventKind =
  | 'prompt'
  | 'assistant'
  | 'tool_call'
  | 'tool_result'
  | 'status'
  | 'stop'
  | 'system'
  | 'error';

export interface AgentEvent {
  readonly agentId: string;
  readonly ts: number;
  readonly kind: EventKind;
  readonly summary: string;
  /** Structured execution evidence; missing outcomes remain unknown in completion reviews. */
  readonly tool?: {
    readonly id?: string;
    readonly name?: string;
    readonly command?: string;
    readonly exitCode?: number;
    readonly failed?: boolean;
    readonly output?: string;
  };
}

export interface PendingInterception {
  readonly id: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly createdAt: number;
  readonly origin: 'hook' | 'managed';
}

export type InterceptionDecision =
  | { readonly behavior: 'allow'; readonly updatedInput?: Record<string, unknown> }
  | { readonly behavior: 'deny'; readonly message: string }
  | { readonly behavior: 'ask' };
