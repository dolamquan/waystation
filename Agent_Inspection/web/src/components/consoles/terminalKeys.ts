import type { ConsoleKind } from '../../api.ts';

/**
 * What Shift+Enter sends to an agent CLI. xterm.js sends a plain carriage return for Shift+Enter (the same as
 * Enter), so Claude Code and Codex submitted the prompt instead of starting a new line. ESC + CR (Alt+Enter) is the
 * "insert newline" sequence both CLIs accept; verified against Claude Code and Codex in a board console.
 */
export const AGENT_NEWLINE = '\x1b\r';

interface KeyLike {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
}

/** True for a bare Shift+Enter in an agent console; a shell keeps xterm's default handling. */
export function isAgentShiftEnter(event: KeyLike, kind: ConsoleKind | undefined): boolean {
  return (kind === 'claude' || kind === 'codex')
    && event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
}

export type ClipboardAction = 'copy' | 'paste';

/**
 * Copy and paste in a console, as in Windows Terminal. xterm.js turns Ctrl+C and Ctrl+V into control characters, so
 * without this nothing reaches the clipboard. Ctrl+C copies only while text is selected; with no selection it stays
 * the interrupt the program expects. Ctrl+Shift+C/V always copy and paste; on a Mac, Cmd+C/V do.
 */
export function clipboardActionFor(event: KeyLike, hasSelection: boolean): ClipboardAction | undefined {
  if (event.altKey) return undefined;
  const key = event.key.toLowerCase();
  const command = event.metaKey && !event.ctrlKey;
  const control = event.ctrlKey && !event.metaKey;
  if (key === 'c' && (command || (control && event.shiftKey) || (control && hasSelection))) return 'copy';
  if (key === 'v' && (command || control)) return 'paste';
  return undefined;
}

/** The address a terminal link may open: plain http(s) only, never credentials, scripts or local files. */
export function openableLink(uri: string): string | undefined {
  if (uri.length > 8192) return undefined;
  try {
    const url = new URL(uri);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}
