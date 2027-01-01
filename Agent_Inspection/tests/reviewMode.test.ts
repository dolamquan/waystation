import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPreToolUseOutput } from '../daemon/hooks/hookLogic.mjs';
import { commandLineFor, PtyManager } from '../daemon/pty/ptyManager.ts';
import { isReadOnlyTool, PASS_DECISION, ReviewModes } from '../daemon/review/reviewMode.ts';
import { ConsoleInputError, type PtyHandle, type PtySpawn } from '../daemon/pty/types.ts';

const SESSION = '0862ffad-c0dd-4138-96b5-778c574d5945';

describe('review mode tool rules', () => {
  it('lets reading, searching and planning tools through', () => {
    for (const tool of ['Read', 'Grep', 'Glob', 'WebSearch', 'TodoWrite', 'Task']) expect(isReadOnlyTool(tool)).toBe(true);
  });

  it('holds anything that can change files or run commands, and any tool it does not know', () => {
    for (const tool of ['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell', 'mcp__github__create_pull_request', 'SomeNewTool']) {
      expect(isReadOnlyTool(tool)).toBe(false);
    }
  });

  it('passes a read only for agents in review mode', () => {
    const modes = new ReviewModes();
    expect(modes.passes('claude:a', 'Read')).toBe(false);
    modes.set('claude:a', true);
    expect(modes.passes('claude:a', 'Read')).toBe(true);
    expect(modes.passes('claude:a', 'Edit')).toBe(false);
    expect(modes.passes('claude:b', 'Read')).toBe(false);
    modes.set('claude:a', false);
    expect(modes.list()).toEqual([]);
  });

  it('clears every agent at shutdown', () => {
    const modes = new ReviewModes();
    modes.set('claude:a', true);
    modes.set('claude:b', true);
    modes.clear();
    expect(modes.has('claude:a') || modes.has('claude:b')).toBe(false);
  });
});

describe('the hook answer for a passed read', () => {
  it('prints nothing, so Claude Code applies its own permission rules', () => {
    expect(buildPreToolUseOutput(PASS_DECISION)).toBeUndefined();
  });

  it('still answers allow, deny and ask as before', () => {
    expect(buildPreToolUseOutput({ behavior: 'allow' }).hookSpecificOutput.permissionDecision).toBe('allow');
    expect(buildPreToolUseOutput({ behavior: 'deny', message: 'no' }).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(buildPreToolUseOutput({ behavior: 'ask' }).hookSpecificOutput.permissionDecision).toBe('ask');
  });
});

describe('a Claude console started in review mode', () => {
  let folder: string;
  let launched: Array<readonly string[]>;
  const spawn: PtySpawn = async (_file, args) => {
    launched.push(args);
    const pty: PtyHandle = { pid: 1, write: () => undefined, resize: () => undefined, kill: () => undefined, onData: () => undefined, onExit: () => undefined };
    return pty;
  };
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'waystation-review-')); launched = []; });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it('runs claude under the session id Waystation chose', () => {
    expect(commandLineFor('claude', 'win32', {}, false, SESSION).args.at(-1)).toBe(`claude --session-id ${SESSION}`);
    expect(commandLineFor('claude', 'linux', { SHELL: '/bin/bash' }, false, SESSION).args).toEqual(['-c', `claude --session-id ${SESSION}; exec "/bin/bash"`]);
  });

  it('refuses a chosen session for other CLIs or a malformed id', () => {
    expect(() => commandLineFor('codex', 'win32', {}, false, SESSION)).toThrow(ConsoleInputError);
    expect(() => commandLineFor('claude', 'win32', {}, false, 'x; rm -rf /')).toThrow(ConsoleInputError);
  });

  it('is linked to its agent from the start, so the review tile can find it', async () => {
    const manager = new PtyManager(spawn, () => 1);
    const info = await manager.create({ kind: 'claude', cwd: folder }, { newSessionId: SESSION });
    expect(info.agentId).toBe(`claude:${SESSION}`);
    expect(launched[0]?.at(-1)).toContain(`--session-id ${SESSION}`);
  });

  it('ignores a review flag in the request body itself: only the daemon chooses a session', async () => {
    const manager = new PtyManager(spawn, () => 1);
    const info = await manager.create({ kind: 'claude', cwd: folder, review: true, sessionId: SESSION });
    expect(info.agentId).toBeUndefined();
    expect(launched[0]?.join(' ')).not.toContain('--session-id');
  });
});
