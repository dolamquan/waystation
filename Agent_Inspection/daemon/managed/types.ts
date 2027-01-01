import type { ManagedVendor } from '../../shared/agentProviders.ts';
import type { Agent, AgentEvent, InterceptionDecision, PendingInterception } from '../domain/types.ts';
import type { ReadGuard } from './writeGuard.ts';

export interface StdioMcpServer {
  readonly command: string;
  readonly args: readonly string[];
  /** Non-secret values; they may appear on a command line. */
  readonly env: Readonly<Record<string, string>>;
  /** Names of variables from the agent's own environment (`ManagedLaunch.env`) to forward, for secrets. */
  readonly inheritEnv?: readonly string[];
}

/** A remote (HTTP or SSE) MCP server. Header values may be secrets: never log them. */
export interface RemoteMcpServer {
  readonly type: 'http' | 'sse';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** A tool that runs inside Waystation (see libraryTools.ts). */
export interface HostTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, { readonly type: 'string' | 'number'; readonly description: string; readonly isOptional?: boolean }>>;
  /** What the agent reads. A thrown error's message is shown to it too. */
  readonly run: (args: Record<string, unknown>) => Promise<string>;
}

/** What a research agent gets on top of its project folder. */
export interface ResearchAccess {
  readonly tools: readonly HostTool[];
  /** Where the project's notes folder leads when the notes are kept in a vault. Asked at each call: it can change. */
  readonly notesRoot: () => string | undefined;
  /** Whether the operator lets the current question use the web. Asked at each call. */
  readonly mayUseWeb: () => boolean;
}

export interface ManagedLaunch {
  readonly vendor: ManagedVendor;
  readonly cwd: string;
  /** First instruction. Empty only when resuming a session: the agent then waits, idle, for one. */
  readonly prompt: string;
  /** Keep this agent id (an agent coming back from the operator's terminal stays the same agent). */
  readonly agentId?: string;
  readonly name?: string;
  /** Continue an existing session: Claude resumes (and by default forks) it, Codex resumes the thread. */
  readonly resumeSessionId?: string;
  readonly fork?: boolean;
  readonly appendSystemPrompt?: string;
  readonly intercept?: boolean;
  /**
   * Architecture agents: enforce conversation only, or require operator review for every tool.
   * Research agents: no shell or MCP, read the project folder, write notes (see researchGuard.ts).
   */
  readonly toolPolicy?: 'chat-only' | 'review-tools' | 'research';
  /** With the research policy only. Never saved with a session: the Research tab gives it again. */
  readonly research?: ResearchAccess;
  /** Model override, e.g. "claude-sonnet-5-5" or a Codex model name. */
  readonly model?: string;
  /** Extra stdio MCP servers (the team bridge, library MCP servers, the notify bridge). */
  readonly mcpServers?: Readonly<Record<string, StdioMcpServer>>;
  /** Remote MCP servers from the library. */
  readonly remoteMcpServers?: Readonly<Record<string, RemoteMcpServer>>;
  /** Claude only: local Claude Code plugin directories to load (library skills bundle, installed plugins). */
  readonly plugins?: readonly string[];
  /**
   * Sandbox root. Claude: file-writing tools are denied outside it. Codex: runs with the
   * workspace-write sandbox, which confines writes to the working folder.
   */
  readonly writeRoot?: string;
  /** Claude only: file-reading tools may not open `deny` (except `allow`). */
  readonly readGuard?: ReadGuard;
  /** Extra environment for the agent process (kept out of argv so other processes cannot read it from the command line). */
  readonly env?: Readonly<Record<string, string>>;
}

export interface ManagedHost {
  readonly usageBaseline?: (vendor: string, sessionId: string) => import('../domain/types.ts').TokenCounts;
  readonly onUsage?: (sample: import('../usage/usageBlocks.ts').UsageEntry & { readonly id: string; readonly vendor: ManagedVendor; readonly sessionId?: string; readonly cumulative?: import('../domain/types.ts').TokenCounts }) => void;
  readonly onAgent: (agent: Agent) => void;
  readonly onEvent: (event: AgentEvent) => void;
  readonly onExit: (agentId: string) => void;
  /** Review gate: a deny reason when this shell command (git commit/push) must wait for the operator's review. */
  readonly reviewGate?: (agentId: string, command: string) => Promise<string | undefined>;
  /** The signal aborts when the SDK abandons the permission request (interrupt/stop). */
  readonly requestDecision: (
    item: Omit<PendingInterception, 'id' | 'createdAt'>,
    signal?: AbortSignal,
  ) => Promise<InterceptionDecision>;
}

export interface ManagedRunner {
  readonly id: string;
  readonly sessionId: string | undefined;
  /** Model override the agent was launched with, carried over when its session moves to the real CLI. */
  readonly model?: string;
  /** How it was launched, so it can be relaunched on the same session after a spell in the operator's terminal. */
  readonly launch?: ManagedLaunch;
  snapshot(): Agent;
  send(text: string): Promise<void>;
  interrupt(): Promise<void>;
  setIntercepting(on: boolean): void;
  /** Uses another model from the next message, keeping the conversation. Absent when only a restart can do that. */
  setModel?(model: string): Promise<void>;
  stop(): Promise<void>;
}
