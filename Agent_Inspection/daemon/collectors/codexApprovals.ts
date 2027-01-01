/**
 * Whether a Codex thread is stopped on a question for the operator, read from its rollout.
 *
 * Codex never logs the approval prompt itself. It does log the call that needs it (marked `require_escalated`)
 * before asking, and the call's output only once it has run or been refused, so an unanswered one is a wait.
 * A call a saved rule approved looks the same until it ends, so a slow one is reported as a wait too.
 * Approvals without that mark (a patch outside the workspace, an MCP tool) are not visible here.
 */

type Json = Readonly<Record<string, unknown>>;

export interface CodexAsk {
  readonly policy?: string;
  readonly reviewer?: string;
  /** Calls that may need an answer and have no output yet: call id -> when it was made. Codex runs some in parallel. */
  readonly open?: ReadonlyMap<string, number>;
}

/** A saved rule approves some calls at once; only a call still open after this is a wait. */
export const ASK_GRACE_MS = 2000;
const ESCALATED = /sandbox_permissions["']?\s*:\s*\\?["']require_escalated/;
const QUESTION_TOOL = 'request_user_input';

const asJson = (value: unknown): Json | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** The operator is asked only under a policy that asks, and not when Codex reviews its own approvals. */
const asksOperator = (ask: CodexAsk): boolean => ask.policy !== 'never' && (ask.reviewer === undefined || ask.reviewer === 'user');

function withSettings(ask: CodexAsk, settings: Json | undefined): CodexAsk {
  return { ...ask, policy: text(settings?.approval_policy) ?? ask.policy, reviewer: text(settings?.approvals_reviewer) ?? ask.reviewer };
}

/** The state after one more rollout line. */
export function trackCodexAsk(ask: CodexAsk, line: unknown, now = Date.now()): CodexAsk {
  const entry = asJson(line);
  const payload = asJson(entry?.payload);
  if (!entry || !payload) return ask;
  if (entry.type === 'turn_context') return withSettings(ask, payload);
  switch (payload.type) {
    case 'thread_settings_applied':
      return withSettings(ask, asJson(payload.thread_settings));
    case 'function_call':
    case 'custom_tool_call': {
      const id = text(payload.call_id);
      const input = text(payload.input ?? payload.arguments) ?? JSON.stringify(payload.input ?? payload.arguments ?? '');
      if (!id || !(payload.name === QUESTION_TOOL || (ESCALATED.test(input) && asksOperator(ask)))) return ask;
      const since = Date.parse(text(entry.timestamp) ?? '');
      return { ...ask, open: new Map([...(ask.open ?? []), [id, Number.isNaN(since) ? now : since]]) };
    }
    case 'function_call_output':
    case 'custom_tool_call_output':
      return ask.open?.has(text(payload.call_id) ?? '') ? { ...ask, open: new Map([...ask.open].filter(([id]) => id !== payload.call_id)) } : ask;
    case 'task_started':
    case 'task_complete':
    case 'turn_aborted':
      return { ...ask, open: undefined };
    default:
      return ask;
  }
}

export const isAskingOperator = (ask: CodexAsk, now: number): boolean => [...(ask.open?.values() ?? [])].some((since) => now - since >= ASK_GRACE_MS);
