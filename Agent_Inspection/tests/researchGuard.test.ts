import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import dns from 'node:dns';
import { describe, expect, it, vi } from 'vitest';
import { guardHooks } from '../daemon/managed/claudeRunner.ts';
import { validateLaunch } from '../daemon/managed/managedAgents.ts';
import { researchDenial, researchViolation } from '../daemon/managed/researchGuard.ts';
import { tempDir } from './helpers.ts';

function project(): string {
  const root = tempDir('research-guard-');
  for (const folder of ['notes', 'sources']) mkdirSync(join(root, folder));
  writeFileSync(join(root, 'sources', 'S1.md'), 'text');
  return root;
}

describe('research agent limits', () => {
  it('allows reading the project, writing notes and searching the web', () => {
    const cwd = project();
    const allowed: [string, Record<string, unknown>][] = [
      ['Read', { file_path: join(cwd, 'sources', 'S1.md') }], ['Read', { file_path: 'SOURCES.md' }],
      ['Grep', { pattern: '../anything', path: 'sources' }], ['Glob', { pattern: 'notes/*.md' }], ['Grep', { pattern: 'x' }],
      ['Write', { file_path: join(cwd, 'notes', 'Review.md') }], ['Edit', { file_path: 'notes/Review.md' }], ['Write', { file_path: join(cwd, 'visuals', 'loss-curve.html') }],
      ['WebSearch', { query: 'x' }], ['mcp__library__web_read', { url: 'https://arxiv.org/abs/1' }], ['web_image', { url: 'https://a.org/x.png' }],
    ];
    for (const [tool, input] of allowed) expect(researchViolation(tool, input, cwd, { mayUseWeb: true }), `${tool} ${JSON.stringify(input)}`).toBeUndefined();
  });

  it('refuses the web unless the operator chose it, and always fetching without keeping the page', () => {
    const cwd = project();
    for (const tool of ['WebSearch', 'web_search', 'web_read', 'mcp__library__web_image']) expect(researchViolation(tool, { query: 'x' }, cwd), tool).toMatch(/limited this question/);
    for (const tool of ['WebFetch', 'web_fetch']) expect(researchViolation(tool, { url: 'https://a.org' }, cwd, { mayUseWeb: true }), tool).toMatch(/web_read/);
  });

  it('refuses shells, MCP tools and anything unknown', () => {
    const cwd = project();
    for (const tool of ['Bash', 'PowerShell', 'Agent', 'Task', 'mcp__waystation__run_agent', 'BrandNewTool']) expect(researchViolation(tool, {}, cwd), tool).toBeTruthy();
  });

  it('refuses reads outside the project, by any spelling', () => {
    const cwd = project();
    const inputs: [string, Record<string, unknown>][] = [
      ['Read', { file_path: 'C:\\Windows\\win.ini' }], ['Read', { file_path: '../other/secret.txt' }], ['Read', { file_path: `${cwd}-sibling/a.md` }],
      ['Grep', { pattern: 'x', path: '..' }], ['Glob', { pattern: 'sources/../../*' }], ['Glob', { pattern: 'C:/Users/**' }], ['Grep', { pattern: 'x', glob: '../*.md' }],
      ['view', { path: ['sources/S1.md', '../x'] }], ['Read', { file_path: { evil: true } }],
      // Expanded or trimmed by the tool after the check.
      ['Grep', { pattern: 'x', path: '~' }], ['Grep', { pattern: 'x', path: '~/.ssh' }], ['Grep', { pattern: 'x', path: ' C:\\Users' }], ['Glob', { pattern: '*', path: '\nC:\\Users' }], ['Glob', { pattern: '~/*' }], ['Glob', { pattern: ' C:/*' }],
    ];
    for (const [tool, input] of inputs) expect(researchViolation(tool, input, cwd), `${tool} ${JSON.stringify(input)}`).toBeTruthy();
  });

  it('refuses to follow a linked folder out of the project', () => {
    const cwd = project();
    const outside = tempDir('research-outside-');
    writeFileSync(join(outside, 'secret.md'), 'secret');
    symlinkSync(outside, join(cwd, 'notes', 'linked'), 'junction');
    expect(researchViolation('Read', { file_path: 'notes/linked/secret.md' }, cwd)).toBeTruthy();
  });

  it('refuses writes that are not Markdown notes', () => {
    const cwd = project();
    for (const path of ['SOURCES.md', 'sources/S1.md', 'notes/run.ps1', 'notes/deep/x.md', 'notes/.hidden.md', 'notes/x.md:stream', 'notes/../chat.md', '.claude/settings.json', 'notes/x.html', 'visuals/x.md', 'visuals/x.js', 'visuals/deep/x.html', 'visuals/x.html:s', 'visuals/../SOURCES.html', 'x.html']) {
      expect(researchViolation('Write', { file_path: path }, cwd), path).toBeTruthy();
    }
    expect(researchViolation('Write', {}, cwd)).toBeTruthy();
  });

  it('refuses links into this machine', () => {
    for (const url of ['http://127.0.0.1:4317/api/state', 'http://169.254.169.254/', 'http://localhost/', 'file:///C:/Windows/win.ini', 'nonsense']) expect(researchViolation('web_read', { url }, project(), { mayUseWeb: true }), url).toMatch(/must not point|not valid|only open web links/);
  });

  it('is enforced by the Claude hook, which runs before any saved permission', async () => {
    const cwd = project();
    const [matcher] = guardHooks({ vendor: 'claude', cwd, prompt: 'x', toolPolicy: 'research' });
    const call = (tool_name: string, tool_input: unknown) => matcher!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name, tool_input } as never, undefined, { signal: new AbortController().signal });
    expect(await call('Bash', { command: 'dir' })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(await call('Read', { file_path: 'SOURCES.md' })).toEqual({});
  });

  it('accepts the policy only for runners that enforce it', () => {
    const cwd = project();
    expect(validateLaunch({ vendor: 'claude', cwd, prompt: 'x', toolPolicy: 'research' }).toolPolicy).toBe('research');
    expect(() => validateLaunch({ vendor: 'codex', cwd, prompt: 'x', toolPolicy: 'research' })).toThrow(/Claude or Copilot/);
    expect(() => validateLaunch({ vendor: 'codex', cwd, prompt: 'x', toolPolicy: 'chat-only' })).toThrow(/Claude and Copilot/);
  });

  it('still refuses when the notes folder cannot be looked up, and never lets the check itself throw', async () => {
    const cwd = project();
    const gone = () => { throw new Error('the vault is away'); };
    const [matcher] = guardHooks({ vendor: 'claude', cwd, prompt: 'x', toolPolicy: 'research', research: { tools: [], notesRoot: gone, mayUseWeb: () => false } });
    const call = (tool_name: string, tool_input: unknown) => matcher!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name, tool_input } as never, undefined, { signal: new AbortController().signal });
    for (const [tool, input] of [['Bash', { command: 'dir' }], ['Read', { file_path: 'C:/Windows/win.ini' }], ['Write', { file_path: '../x.md' }]] as const) {
      expect(await call(tool, input), tool).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    }
    expect(await call('Read', { file_path: 'SOURCES.md' })).toEqual({});
  });

  it('refuses patterns whose braces hide a path', () => {
    const cwd = project();
    for (const pattern of ['{C:/Windows,x}/*', '{//server/s,x}/*', '{.,x}{.,x}/*']) expect(researchViolation('Glob', { pattern }, cwd), pattern).toBeTruthy();
    expect(researchViolation('Glob', { pattern: '**/*.{md,html}' }, cwd)).toBeUndefined();
  });

  it('refuses network paths without looking at them', () => {
    const cwd = project();
    const started = Date.now();
    for (const path of ['\\\\no-such-host.invalid\\s\\a', '//no-such-host.invalid/s/a', '\\\\?\\C:\\Windows\\win.ini']) expect(researchViolation('Read', { file_path: path }, cwd), path).toBeTruthy();
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('checks where a public name leads', async () => {
    const lookup = vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '192.168.1.1', family: 4 }] as never);
    try { expect(await researchDenial('web_read', { url: 'http://looks-public.example/' }, project(), { notesRoot: () => undefined, mayUseWeb: () => true })).toMatch(/private/); }
    finally { lookup.mockRestore(); }
  });
});
