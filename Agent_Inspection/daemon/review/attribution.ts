import type { AgentEvent } from '../domain/types.ts';
import type { FileTouch } from '../../shared/review.ts';
import { filesFromToolSummary, locatePath } from '../outputs/extract.ts';

/** Tools whose call summary names a file the agent read ("Read: C:\repo\a.ts"). */
const READ_TOOL = /^(Read|View|read_file|view_file|NotebookRead)\s*:\s*(.+)$/;
const MAX_TOUCHES_PER_FILE = 12;
const MAX_TEXT = 600;

export interface Attribution {
  /** Keyed by path relative to the agent's folder, lower-cased on Windows. */
  readonly touches: ReadonlyMap<string, readonly FileTouch[]>;
  /** Files read before their first edit in scope. */
  readonly readFirst: ReadonlySet<string>;
  /** The agent used a Read tool at all; only then is "edited without reading" meaningful. */
  readonly usesReadTool: boolean;
  /** The latest prompt and final summary in scope. */
  readonly prompt?: string;
  readonly summary?: string;
  /** When the agent last wrote a file in scope. */
  readonly lastEditAt?: number;
}

const clip = (text: string): string => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text);

/** Folds a path the same way the review diff keys its files (Windows folders compare case-insensitively). */
export function pathKey(path: string, cwd: string | undefined): string {
  return cwd && /^[a-zA-Z]:/.test(cwd) ? path.toLowerCase() : path;
}

interface Walk {
  prompt?: string;
  reasoning?: string;
  summary?: string;
  lastEditAt?: number;
  usesReadTool: boolean;
  readonly touches: Map<string, FileTouch[]>;
  readonly read: Set<string>;
  readonly readFirst: Set<string>;
}

function noteRead(walk: Walk, summary: string, cwd: string | undefined): void {
  const match = READ_TOOL.exec(summary);
  if (!match) return;
  walk.usesReadTool = true;
  const located = locatePath(match[2].trim(), cwd);
  if (located.insideCwd) walk.read.add(pathKey(located.path, cwd));
}

function noteWrite(walk: Walk, event: AgentEvent, cwd: string | undefined): void {
  for (const touch of filesFromToolSummary(event.summary)) {
    const located = locatePath(touch.path, cwd);
    if (!located.insideCwd) continue;
    const key = pathKey(located.path, cwd);
    const list = walk.touches.get(key) ?? [];
    if (list.length === 0 && walk.read.has(key)) walk.readFirst.add(key);
    const entry: FileTouch = {
      ts: event.ts, tool: touch.tool, summary: clip(event.summary),
      ...(walk.prompt ? { prompt: clip(walk.prompt) } : {}),
      ...(walk.reasoning ? { reasoning: clip(walk.reasoning) } : {}),
    };
    walk.touches.set(key, list.length < MAX_TOUCHES_PER_FILE ? [...list, entry] : list);
    walk.lastEditAt = event.ts;
  }
}

/**
 * Walks an agent's events from `since` and records, per file, each tool call that wrote it together with the
 * prompt that started that turn and the agent's last message before the edit (its stated reason).
 */
export function attribute(events: readonly AgentEvent[], cwd: string | undefined, since: number | undefined): Attribution {
  const walk: Walk = { usesReadTool: false, touches: new Map(), read: new Set(), readFirst: new Set() };
  for (const event of events) {
    if (event.kind === 'prompt') walk.prompt = event.summary;
    if (since !== undefined && event.ts < since) continue;
    if (event.kind === 'assistant') { walk.reasoning = event.summary; walk.summary = event.summary; continue; }
    if (event.kind !== 'tool_call') continue;
    noteRead(walk, event.summary, cwd);
    noteWrite(walk, event, cwd);
  }
  return { touches: walk.touches, readFirst: walk.readFirst, usesReadTool: walk.usesReadTool, prompt: walk.prompt, summary: walk.summary, lastEditAt: walk.lastEditAt };
}
