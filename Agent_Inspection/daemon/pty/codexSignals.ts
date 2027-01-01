import type { ConsoleAttention } from './types.ts';

/**
 * Codex has no hook for "I need you", but its terminal UI announces approvals, questions and finished turns as
 * OSC 9 notifications (switched on by CODEX_TERMINAL_FLAGS). This reads them out of what the console prints.
 */

const START = '\x1b]9;';
const NOTIFICATION = /\x1b\]9;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
/** Longest unfinished notification kept between two chunks of output. */
const MAX_CARRY = 4096;
const ASKS = /^(?:Approval requested|Codex wants to edit |Question: |Question requested|\d+ questions requested|Plan mode prompt: )/;
/** `OSC 9 ; 4 ; …` is a progress bar, not a message. */
const PROGRESS = /^4;/;
/** Arrow keys, focus reports, mouse reports and other replies the terminal sends without the operator answering. */
const TERMINAL_REPLY = /\x1b(?:\[M[\s\S]{3}|\[[0-9;?<>]*[ -/]*[@-~]|O[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

/** The end of `data` that may be the beginning of a notification finished by the next chunk. */
function unfinished(data: string): string {
  const open = data.lastIndexOf(START);
  if (open >= 0 && !/[\x07\x1b]/.test(data.slice(open + START.length))) return data.slice(open).slice(0, MAX_CARRY + 1);
  // The terminator itself (ESC \) may be split.
  if (open >= 0 && /^[^\x07\x1b]*\x1b$/.test(data.slice(open + START.length))) return data.slice(open);
  for (let length = START.length - 1; length > 0; length -= 1) if (data.endsWith(START.slice(0, length))) return data.slice(-length);
  return '';
}

export interface CodexSignals {
  /** What the newest notification means; undefined when there was none. */
  readonly attention?: ConsoleAttention;
  /** Prefix for the next chunk. */
  readonly carry: string;
}

export function readCodexSignals(carry: string, chunk: string): CodexSignals {
  const data = carry + chunk;
  if (!data.includes('\x1b')) return { carry: '' };
  const last = [...data.matchAll(NOTIFICATION)].map((match) => match[1]).filter((message) => !PROGRESS.test(message)).at(-1);
  const rest = unfinished(data);
  return {
    ...(last === undefined ? {} : { attention: ASKS.test(last) ? 'needs-you' as const : 'ready' as const }),
    carry: rest.length > MAX_CARRY ? '' : rest,
  };
}

/** What a console's attention becomes once the operator types `data` into it. Undefined falls back to output-recency. */
export function attentionAfterInput(current: ConsoleAttention | undefined, data: string): ConsoleAttention | undefined {
  if (!current) return current;
  const typed = data.replace(TERMINAL_REPLY, '');
  if (!typed) return current;
  return current === 'needs-you' || /[\r\n\x1b\x03]/.test(typed) ? undefined : current;
}
