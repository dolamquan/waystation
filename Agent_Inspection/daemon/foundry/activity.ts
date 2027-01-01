import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { USAGE_MARK } from './vendors/codex.ts';
import { parseLine, type Json } from './vendors/types.ts';

/** Turns the end of a run's log into short lines a person can follow. */

const TAIL_BYTES = 256 * 1024;
const MAX_ENTRIES = 60;
const MAX_TEXT = 600;
const TOO_LONG = 'The latest entry is too long to show.';

export interface ActivityEntry { readonly kind: 'says' | 'does' | 'problem' | 'output'; readonly text: string }

export function readTail(path: string): string {
  let file: number;
  try {
    file = openSync(path, 'r');
  } catch {
    return '';
  }
  try {
    const { size } = fstatSync(file);
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const text = buffer.toString('utf8', 0, readSync(file, buffer, 0, buffer.length, start));
    // The first line is cut off when reading from the middle.
    if (!start) return text;
    const cut = text.indexOf('\n');
    const rest = cut < 0 ? '' : text.slice(cut + 1);
    return rest.trim() ? rest : TOO_LONG;
  } finally {
    closeSync(file);
  }
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') as Json[] : []);

function codexItem(item: Json): ActivityEntry[] {
  switch (item.type) {
    case 'agent_message': return [{ kind: 'says', text: str(item.text) }];
    case 'command_execution': return [{ kind: 'does', text: `Ran ${str(item.command)}` }];
    case 'file_change': return list(item.changes).map(change => ({ kind: 'does', text: `Changed ${str(change.path)}` }));
    default: return [];
  }
}

function claudeBlock(block: Json): ActivityEntry[] {
  if (block.type === 'text') return [{ kind: 'says', text: str(block.text) }];
  if (block.type !== 'tool_use') return [];
  const input = (block.input ?? {}) as Json;
  const target = str(input.command) || str(input.file_path) || str(input.pattern) || str(input.description);
  return [{ kind: 'does', text: `${str(block.name)} ${target}`.trim() }];
}

function entriesOf(line: string): ActivityEntry[] {
  if (line.startsWith(USAGE_MARK)) return [];
  const event = parseLine(line);
  // A half-written event is skipped: raw, it could show things the cases below leave out on purpose.
  if (!event) return line.trim() && !line.startsWith('{') ? [{ kind: 'output', text: line }] : [];
  if (event.type === 'item.completed') return codexItem((event.item ?? {}) as Json);
  if (event.type === 'assistant') return list((event.message as Json | undefined)?.content).flatMap(claudeBlock);
  if (event.type === 'error') return [{ kind: 'problem', text: str(event.message) }];
  if (event.type === 'turn.failed') return [{ kind: 'problem', text: str((event.error as Json | undefined)?.message) }];
  return [];
}

/** The final reply is JSON for Foundry. People get the part written for them. */
function readable(entry: ActivityEntry): ActivityEntry {
  const reply = entry.kind === 'says' ? parseLine(entry.text) : undefined;
  return reply ? { ...entry, text: str(reply.summary) || str(reply.spec) } : entry;
}

export function readActivity(path: string): ActivityEntry[] {
  return readTail(path).split('\n').flatMap(entriesOf).map(readable).filter(entry => entry.text.trim())
    .slice(-MAX_ENTRIES).map(entry => ({ ...entry, text: entry.text.slice(0, MAX_TEXT) }));
}
