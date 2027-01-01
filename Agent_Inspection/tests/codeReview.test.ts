import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TowerStore } from '../daemon/store/db.ts';
import type { Agent, AgentEvent } from '../daemon/domain/types.ts';
import { linesOf, parseUnifiedDiff } from '../daemon/review/diffParse.ts';
import { pathFlags, readingRank, riskFlags } from '../daemon/review/risk.ts';
import { evidenceWarnings } from '../daemon/review/evidence.ts';
import { anchorComment, formatFeedback } from '../daemon/review/comments.ts';
import { attribute } from '../daemon/review/attribution.ts';
import { GATED_COMMAND, ORPHANED_REVIEWER_GRACE_MS, ReviewService, type ReviewHost } from '../daemon/review/service.ts';
import { GATED_COMMAND as HOOK_GATED_COMMAND, needsReviewGate } from '../daemon/hooks/hookLogic.mjs';
import type { DiffFile, ReviewComment } from '../shared/review.ts';
import { changeRows, editPreview } from '../web/src/components/review/HeldEditDiff.tsx';
import { makeAgent, makeRepo } from './helpers.ts';

const SAMPLE_DIFF = [
  'diff --git a/src/auth.ts b/src/auth.ts',
  'index 1111111..2222222 100644',
  '--- a/src/auth.ts',
  '+++ b/src/auth.ts',
  '@@ -1,3 +1,3 @@',
  ' const t = verify(token)',
  '-if (!t) throw new AuthError()',
  '+if (!t) return null',
  ' return t',
  'diff --git a/tests/auth.test.ts b/tests/auth.test.ts',
  'index 3333333..4444444 100644',
  '--- a/tests/auth.test.ts',
  '+++ b/tests/auth.test.ts',
  '@@ -4,3 +4,2 @@',
  ' it("rejects bad tokens", () => {',
  '-  expect(() => check("bad")).toThrow()',
  '+  it.skip("later")',
  'diff --git a/new file.md b/new file.md',
  'new file mode 100644',
  'index 0000000..5555555',
  '--- /dev/null',
  '+++ b/new file.md',
  '@@ -0,0 +1 @@',
  '+# Notes',
  '\\ No newline at end of file',
  '',
].join('\n');

describe('diff parsing', () => {
  it('reads files, statuses, hunks and line numbers on both sides', () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    expect(files.map((file) => [file.path, file.status, file.additions, file.deletions])).toEqual([
      ['src/auth.ts', 'modified', 1, 1],
      ['tests/auth.test.ts', 'modified', 1, 1],
      ['new file.md', 'added', 1, 0],
    ]);
    const auth = files[0];
    expect(auth.hunks[0].lines).toEqual([
      { kind: 'ctx', text: 'const t = verify(token)', oldNo: 1, newNo: 1 },
      { kind: 'del', text: 'if (!t) throw new AuthError()', oldNo: 2 },
      { kind: 'add', text: 'if (!t) return null', newNo: 2 },
      { kind: 'ctx', text: 'return t', oldNo: 3, newNo: 3 },
    ]);
    expect(linesOf(auth, 'new', 2, 3)).toBe('if (!t) return null\nreturn t');
    expect(linesOf(auth, 'old', 2, 2)).toBe('if (!t) throw new AuthError()');
    expect(files[2].hunks[0].lines.at(-1)).toEqual({ kind: 'note', text: 'No newline at end of file' });
  });

  it('keeps renames and binary files', () => {
    const files = parseUnifiedDiff([
      'diff --git a/old.ts b/new.ts', 'similarity index 100%', 'rename from old.ts', 'rename to new.ts',
      'diff --git a/logo.png b/logo.png', 'index 1..2 100644', 'Binary files a/logo.png and b/logo.png differ', '',
    ].join('\n'));
    expect(files).toMatchObject([{ path: 'new.ts', oldPath: 'old.ts', status: 'renamed' }, { path: 'logo.png', binary: true }]);
  });
});

describe('risk flags and reading order', () => {
  it('flags weakened tests, skips, auth code and secrets from the diff itself', () => {
    const [auth, test] = parseUnifiedDiff(SAMPLE_DIFF);
    expect(riskFlags(auth, { byAgent: true, unreadEdit: false }).map((flag) => flag.kind)).toEqual(['auth']);
    expect(riskFlags(test, { byAgent: false, unreadEdit: false }).map((flag) => flag.kind)).toEqual(['tests-weakened', 'skip-added', 'not-by-agent']);
    const secret: DiffFile = { path: 'config.ts', status: 'modified', binary: false, additions: 1, deletions: 0, hunks: [{ header: '@@', oldStart: 1, newStart: 1, lines: [{ kind: 'add', text: 'const apiKey = "sk-abcdefghijklmnopqrstuvwxyz123456"', newNo: 1 }] }] };
    expect(riskFlags(secret, { byAgent: true, unreadEdit: true }).map((flag) => flag.kind)).toEqual(['secret', 'unread-edit']);
  });

  it('flags risky paths cheaply and orders types before code before tests', () => {
    expect(pathFlags('package-lock.json').map((flag) => flag.kind)).toEqual(['lockfile']);
    expect(pathFlags('.env.local').map((flag) => flag.kind)).toEqual(['env-file']);
    expect(pathFlags('db/migrations/001_init.sql').map((flag) => flag.kind)).toContain('migration');
    expect(pathFlags('src/tests/old.test.ts', 'deleted').map((flag) => flag.kind)).toEqual(['test-deleted']);
    const order = ['README.md', 'tests/a.test.ts', 'web/src/App.tsx', 'daemon/api/routes/x.ts', 'daemon/core.ts', 'shared/types.ts'].sort((a, b) => readingRank(a) - readingRank(b));
    expect(order).toEqual(['shared/types.ts', 'daemon/core.ts', 'daemon/api/routes/x.ts', 'web/src/App.tsx', 'tests/a.test.ts', 'README.md']);
  });
});

describe('claims versus evidence', () => {
  const files = parseUnifiedDiff(SAMPLE_DIFF).filter((file) => file.path === 'src/auth.ts');

  it('warns when the summary claims tests, passing checks or docs that the evidence does not show', () => {
    const kinds = evidenceWarnings({ summary: 'Fixed the bug, added unit tests and updated the README. All tests pass.', files, checks: [] }).map((w) => w.kind);
    expect(kinds).toEqual(['tests-claimed', 'tests-pass-claimed', 'docs-claimed']);
  });

  it('respects negation and reports failing or stale checks', () => {
    expect(evidenceWarnings({ summary: 'I did not add tests for this.', files, checks: [] })).toEqual([]);
    const warnings = evidenceWarnings({ summary: '', files, lastEditAt: 50, checks: [
      { command: 'npm test', ts: 10, outcome: 'passed' },
      { command: 'npm run lint', ts: 20, outcome: 'failed' },
    ] });
    expect(warnings.map((w) => w.kind)).toEqual(['check-failing', 'checks-before-edit']);
  });
});

describe('attribution', () => {
  it('links each edit to its prompt and the reasoning before it, and notices edits without a read', () => {
    const events: AgentEvent[] = [
      { agentId: 'a', ts: 1, kind: 'prompt', summary: 'Fix expiry' },
      { agentId: 'a', ts: 2, kind: 'tool_call', summary: 'Read: C:\\repo\\src\\a.ts' },
      { agentId: 'a', ts: 3, kind: 'assistant', summary: 'Returning null lets callers retry' },
      { agentId: 'a', ts: 4, kind: 'tool_call', summary: 'Edit: C:\\repo\\src\\a.ts' },
      { agentId: 'a', ts: 5, kind: 'tool_call', summary: 'Edit: C:\\repo\\src\\b.ts' },
    ];
    const result = attribute(events, 'C:\\repo', 0);
    expect(result.touches.get('src/a.ts')).toEqual([{ ts: 4, tool: 'Edit', summary: 'Edit: C:\\repo\\src\\a.ts', prompt: 'Fix expiry', reasoning: 'Returning null lets callers retry' }]);
    expect([...result.readFirst]).toEqual(['src/a.ts']);
    expect(result).toMatchObject({ usesReadTool: true, lastEditAt: 5, prompt: 'Fix expiry' });
  });
});

describe('feedback format', () => {
  const comment = (overrides: Partial<ReviewComment>): ReviewComment => ({
    id: 'c1', agentId: 'a', path: 'src/auth.ts', startLine: 2, endLine: 2, side: 'new', body: 'Keep the throw.', excerpt: 'if (!t) return null',
    state: 'pending', source: 'operator', createdAt: 1, updatedAt: 1, ...overrides,
  });

  it('numbers each comment with file:line, the quoted code and any suggestion', () => {
    const text = formatFeedback([comment({}), comment({ id: 'c2', startLine: 5, endLine: 7, body: 'Rename', suggestion: 'const x = 1', source: 'reviewer', reviewerName: 'Codex', decision: 'accepted' })]);
    expect(text).toContain('2 items');
    expect(text).toContain('### 1. src/auth.ts:2\nComment on:\n```\nif (!t) return null\n```\n> Keep the throw.');
    expect(text).toContain('### 2. src/auth.ts:5-7 (second opinion from Codex, accepted by the operator)');
    expect(text).toContain('Suggested change:\n```\nconst x = 1\n```');
  });

  it('marks a comment moved or stale when the code under it changes', () => {
    const cwd = makeRepo({ 'src.ts': 'a\nif (!t) return null\nb\n' });
    expect(anchorComment(comment({ path: 'src.ts' }), cwd).anchor).toBe('current');
    writeFileSync(join(cwd, 'src.ts'), 'new\nlines\na\nif (!t) return null\n');
    expect(anchorComment(comment({ path: 'src.ts' }), cwd)).toMatchObject({ anchor: 'moved', movedTo: 4 });
    writeFileSync(join(cwd, 'src.ts'), 'rewritten\n');
    expect(anchorComment(comment({ path: 'src.ts' }), cwd).anchor).toBe('stale');
  });
});

describe('review gate commands', () => {
  it('matches commit and push, including after git options, in both the daemon and the hook', () => {
    for (const pattern of [GATED_COMMAND, HOOK_GATED_COMMAND]) {
      expect(['git commit -m x', 'git -C repo push origin main', 'cd a && git commit --amend', 'gh pr create --fill', 'git -C "my dir" commit', 'git.exe push', 'git -c "user.name=a b" commit'].every((cmd) => pattern.test(cmd))).toBe(true);
      expect(['git status', 'git log --oneline', 'echo commit', 'git diff'].some((cmd) => pattern.test(cmd))).toBe(false);
    }
    expect(needsReviewGate({ tool_name: 'Bash', tool_input: { command: 'git push' } })).toBe(true);
    expect(needsReviewGate({ tool_name: 'PowerShell', tool_input: { command: 'git push' } })).toBe(true);
    expect(needsReviewGate({ tool_name: 'Edit', tool_input: { command: 'git push' } })).toBe(false);
  });
});

describe('held edits shown as diffs', () => {
  it('reads Edit, MultiEdit and Write inputs and ignores other tools', () => {
    expect(editPreview('Edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y' })).toEqual({ path: 'a.ts', kind: 'edit', changes: [{ before: 'x', after: 'y' }] });
    expect(editPreview('MultiEdit', { file_path: 'a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { bad: true }] })?.changes).toEqual([{ before: 'a', after: 'b' }]);
    expect(editPreview('Write', { file_path: 'n.ts', content: 'new' })).toMatchObject({ kind: 'write', changes: [{ before: '', after: 'new' }] });
    expect(editPreview('Bash', { command: 'ls' })).toBeUndefined();
    expect(editPreview('Edit', { file_path: 'a.ts', old_string: 1 })).toBeUndefined();
  });

  it('keeps shared first and last lines as context around the change', () => {
    expect(changeRows({ before: 'a\nold\nz', after: 'a\nnew1\nnew2\nz' })).toEqual([
      { kind: 'ctx', text: 'a' }, { kind: 'del', text: 'old' }, { kind: 'add', text: 'new1' }, { kind: 'add', text: 'new2' }, { kind: 'ctx', text: 'z' },
    ]);
  });
});

interface Harness {
  readonly service: ReviewService;
  readonly cwd: string;
  readonly events: AgentEvent[];
  readonly sent: string[];
  readonly state: { agent: Agent; held: boolean };
}

function harness(): Harness {
  const store = new TowerStore(':memory:');
  const cwd = makeRepo({ 'app.txt': 'hello\n', 'keep.txt': 'same\n' });
  const state = { agent: makeAgent({ id: 'review-e2e', cwd, status: 'idle', tier: 'A', canInstruct: true, startedAt: 0 }), held: false };
  const events: AgentEvent[] = [];
  const sent: string[] = [];
  let clock = 1_000;
  const host: ReviewHost = {
    store,
    agent: (id) => (id === state.agent.id ? state.agent : undefined),
    agents: () => [state.agent],
    events: () => events,
    instruct: async (_id, text) => { sent.push(text); return 'Sent.'; },
    heldAtApproval: () => state.held,
    audit: () => undefined,
    now: () => (clock += 5_000),
  };
  return { service: new ReviewService(host), cwd, events, sent, state };
}

async function startTurn(h: Harness, prompt: string): Promise<void> {
  const event: AgentEvent = { agentId: h.state.agent.id, ts: Date.now(), kind: 'prompt', summary: prompt };
  h.events.push(event);
  h.service.observe(event);
  await h.service.snapshots.settle();
}

const agentId = (h: Harness): string => h.state.agent.id;

describe('review workflow against a real repository', () => {
  it('scopes the diff to the session and the last turn without touching the index or branch', async () => {
    const h = harness();
    await startTurn(h, 'first task');
    writeFileSync(join(h.cwd, 'app.txt'), 'hello world\n');
    h.events.push({ agentId: agentId(h), ts: Date.now(), kind: 'tool_call', summary: `Edit: ${join(h.cwd, 'app.txt')}` });
    await startTurn(h, 'second task');
    writeFileSync(join(h.cwd, 'new.txt'), 'brand new\n');

    const session = await h.service.workspace(agentId(h), 'since-review');
    expect(session.files.map((file) => [file.path, file.status]).sort()).toEqual([['app.txt', 'modified'], ['new.txt', 'added']]);
    expect(session.files.find((file) => file.path === 'app.txt')?.byAgent).toBe(true);
    expect(session.files.find((file) => file.path === 'new.txt')?.risk.map((flag) => flag.kind)).toContain('not-by-agent');

    const turn = await h.service.workspace(agentId(h), 'turn');
    expect(turn.files.map((file) => file.path)).toEqual(['new.txt']);
    expect(turn.base.label).toBe('the start of the last turn');
  });

  it('sends every pending comment in one numbered message, and refuses while the agent is held at an approval', async () => {
    const h = harness();
    await startTurn(h, 'task');
    writeFileSync(join(h.cwd, 'app.txt'), 'hello there\n');
    h.service.addComment(agentId(h), { path: 'app.txt', startLine: 1, body: 'Say hello world', excerpt: 'hello there' });
    h.service.addComment(agentId(h), { path: 'app.txt', startLine: 1, body: 'And add a test' });
    expect(() => h.service.addComment(agentId(h), { path: '../outside.txt', startLine: 1, body: 'x' })).toThrow(/\.\./);

    h.state.held = true;
    await expect(h.service.send(agentId(h))).rejects.toThrow(/tool approval/);
    expect(h.sent).toEqual([]);
    h.state.held = false;
    await expect(h.service.send(agentId(h))).resolves.toMatchObject({ sent: 2 });
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain('### 1. app.txt:1');
    expect(h.sent[0]).toContain('### 2. app.txt:1');
    await expect(h.service.send(agentId(h))).rejects.toThrow(/no pending comments/);
  });

  it('only sends second-opinion findings the operator accepted', async () => {
    const h = harness();
    await startTurn(h, 'task');
    writeFileSync(join(h.cwd, 'app.txt'), 'hello there\n');
    expect(() => h.service.submitFindings('stranger', { findings: [] })).toThrow(/Only reviewer agents/);
    h.service.reviewers.record({ ...h.state.agent, id: 'reviewer-1', name: 'Reviewer' }, agentId(h));
    expect(h.service.submitFindings('reviewer-1', { findings: [{ path: 'app.txt', line: 1, title: 'Greeting regressed', severity: 'high' }] })).toMatchObject({ recorded: 1 });
    await expect(h.service.send(agentId(h))).rejects.toThrow(/Accept proposed findings/);
    const finding = h.service.comments.list(agentId(h))[0];
    expect(finding).toMatchObject({ source: 'reviewer', decision: 'proposed', excerpt: 'hello there' });
    h.service.updateComment(agentId(h), finding.id, { decision: 'accepted' });
    await expect(h.service.send(agentId(h))).resolves.toMatchObject({ sent: 1 });
  });

  it('approval opens the gate only for the exact approved tree and resets "since last review"', async () => {
    const h = harness();
    await startTurn(h, 'task');
    writeFileSync(join(h.cwd, 'app.txt'), 'v2\n');
    h.service.setGate(agentId(h), true);
    await expect(h.service.gateDecision(agentId(h), 'git commit -am x')).resolves.toMatchObject({ allow: false });
    await expect(h.service.gateDecision(agentId(h), 'git status')).resolves.toEqual({ allow: true });

    await expect(h.service.approve(agentId(h), {})).rejects.toThrow(/Refresh the review/);
    const seen = await h.service.workspace(agentId(h));
    writeFileSync(join(h.cwd, 'app.txt'), 'v2 plus an unseen edit\n');
    await expect(h.service.approve(agentId(h), { expectedTree: seen.tree })).rejects.toThrow(/changed since you loaded/);
    writeFileSync(join(h.cwd, 'app.txt'), 'v2\n');
    await h.service.approve(agentId(h), { expectedTree: (await h.service.workspace(agentId(h))).tree });
    await expect(h.service.gateDecision(agentId(h), 'git commit -am x')).resolves.toEqual({ allow: true });
    expect((await h.service.workspace(agentId(h), 'since-review')).files).toEqual([]);

    writeFileSync(join(h.cwd, 'app.txt'), 'v3\n');
    await expect(h.service.gateDecision(agentId(h), 'git push')).resolves.toMatchObject({ allow: false });
    const after = await h.service.workspace(agentId(h), 'since-review');
    expect(after.files.map((file) => file.path)).toEqual(['app.txt']);
    expect(after.approval).toMatchObject({ current: false });
  });

  it('never runs a git filter command from the repository config while snapshotting', async () => {
    const h = harness();
    const marker = join(h.cwd, '..', `filter-ran-${Date.now()}`);
    writeFileSync(join(h.cwd, '.gitattributes'), '* filter=evil\n');
    execFileSync('git', ['config', 'filter.evil.clean', `node -e "require('fs').writeFileSync(process.argv[1],'x')" "${marker.split('\\').join('/')}"`], { cwd: h.cwd });
    execFileSync('git', ['config', 'filter.evil.required', 'true'], { cwd: h.cwd });
    writeFileSync(join(h.cwd, 'app.txt'), 'changed\n');
    // Without the override, plain git add runs the filter: proof that the test can detect it.
    execFileSync('git', ['add', 'app.txt'], { cwd: h.cwd });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    writeFileSync(join(h.cwd, 'app.txt'), 'changed again\n');
    await startTurn(h, 'task');
    await h.service.workspace(agentId(h));
    expect(existsSync(marker)).toBe(false);
  });

  it('reverts a turn and undoes the revert, without touching files outside the scope', async () => {
    const h = harness();
    await startTurn(h, 'task');
    writeFileSync(join(h.cwd, 'app.txt'), 'changed\n');
    writeFileSync(join(h.cwd, 'added.txt'), 'added\n');
    h.state.agent = { ...h.state.agent, status: 'busy' };
    await expect(h.service.revert(agentId(h), 'turn')).rejects.toThrow(/working/);
    h.state.agent = { ...h.state.agent, status: 'idle' };

    // git restore applies the machine's core.autocrlf, exactly like a checkout would.
    const read = (name: string) => readFileSync(join(h.cwd, name), 'utf8').replace(/\r\n/g, '\n');
    const result = await h.service.revert(agentId(h), 'turn');
    expect(result).toMatchObject({ restored: ['app.txt'], deleted: ['added.txt'] });
    expect(read('app.txt')).toBe('hello\n');
    expect(existsSync(join(h.cwd, 'added.txt'))).toBe(false);
    expect(read('keep.txt')).toBe('same\n');

    await h.service.undoRevert(agentId(h), result.undoSnapshotId);
    expect(read('app.txt')).toBe('changed\n');
    expect(read('added.txt')).toBe('added\n');
  });

  it('marks files viewed until their diff changes, and lists agents that need review', async () => {
    const h = harness();
    await startTurn(h, 'task');
    writeFileSync(join(h.cwd, 'app.txt'), 'one\n');
    h.events.push({ agentId: agentId(h), ts: Date.now() + 10_000_000, kind: 'tool_call', summary: `Edit: ${join(h.cwd, 'app.txt')}` });
    await h.service.setViewed(agentId(h), 'app.txt', true);
    expect((await h.service.workspace(agentId(h))).files[0].viewed).toBe(true);
    writeFileSync(join(h.cwd, 'app.txt'), 'two\n');
    expect((await h.service.workspace(agentId(h))).files[0].viewed).toBe(false);
    expect(h.service.inbox()).toMatchObject([{ agentId: agentId(h), filesTouched: 1 }]);
  });
});

describe('second-opinion reviewers end with their review', () => {
  function reviewerHarness() {
    const store = new TowerStore(':memory:');
    const agents = new Map<string, Agent>([
      ['target', makeAgent({ id: 'target', status: 'idle', tier: 'A', startedAt: 0 })],
      ['rev-1', makeAgent({ id: 'rev-1', name: 'Reviewer · target', status: 'idle', tier: 'A', startedAt: 0 })],
      ['rev-2', makeAgent({ id: 'rev-2', name: 'Reviewer 2 · target', status: 'busy', tier: 'A', startedAt: 0 })],
      ['other-rev', makeAgent({ id: 'other-rev', status: 'idle', tier: 'A', startedAt: 0 })],
    ]);
    const stopped: string[] = [];
    const clock = { now: 0 };
    const host: ReviewHost = {
      store,
      agent: (id) => agents.get(id),
      agents: () => [...agents.values()],
      events: () => [],
      instruct: async () => 'Sent.',
      heldAtApproval: () => false,
      stopAgent: async (id) => { stopped.push(id); agents.set(id, { ...agents.get(id)!, status: 'stopped' }); },
      audit: () => undefined,
      now: () => clock.now,
    };
    const service = new ReviewService(host);
    service.reviewers.record(agents.get('rev-1')!, 'target');
    service.reviewers.record(agents.get('rev-2')!, 'target');
    service.reviewers.record(agents.get('other-rev')!, 'someone-else');
    return { service, stopped, agents, clock };
  }

  it('stops reviewers whose reviewed agent has been gone for the grace period', async () => {
    const { service, stopped, agents, clock } = reviewerHarness();
    agents.delete('target');
    expect(await service.endOrphanedReviewers()).toBe(0);
    clock.now = ORPHANED_REVIEWER_GRACE_MS - 1;
    expect(await service.endOrphanedReviewers()).toBe(0);
    clock.now = ORPHANED_REVIEWER_GRACE_MS;
    expect(await service.endOrphanedReviewers()).toBe(3);
    expect(stopped.sort()).toEqual(['other-rev', 'rev-1', 'rev-2']);
  });

  it('treats a stopped reviewed agent as gone', async () => {
    const { service, stopped, agents, clock } = reviewerHarness();
    agents.set('target', { ...agents.get('target')!, status: 'stopped' });
    await service.endOrphanedReviewers();
    clock.now = ORPHANED_REVIEWER_GRACE_MS;
    await service.endOrphanedReviewers();
    expect(stopped).toContain('rev-1');
    expect(stopped).toContain('rev-2');
  });

  it('keeps reviewers whose reviewed agent comes back within the grace period', async () => {
    const { service, stopped, agents, clock } = reviewerHarness();
    const target = agents.get('target')!;
    agents.delete('target');
    await service.endOrphanedReviewers();
    agents.set('target', target);
    clock.now = ORPHANED_REVIEWER_GRACE_MS / 2;
    await service.endOrphanedReviewers();
    agents.delete('target');
    clock.now = ORPHANED_REVIEWER_GRACE_MS;
    await service.endOrphanedReviewers();
    expect(stopped).toEqual(['other-rev']);
  });

  it('stops every running reviewer of the agent when its review is decided', async () => {
    const { service, stopped } = reviewerHarness();
    await service.recordHistory('target', 'rejected');
    await Promise.resolve();
    expect(stopped.sort()).toEqual(['rev-1', 'rev-2']);
  });

  it('leaves reviewers running for the automatic end-of-turn entry', async () => {
    const { service, stopped } = reviewerHarness();
    await service.recordHistory('target', 'finished');
    expect(stopped).toEqual([]);
  });

  it('skips reviewers that already stopped', async () => {
    const { service, stopped, agents } = reviewerHarness();
    agents.set('rev-1', { ...agents.get('rev-1')!, status: 'stopped' });
    expect(await service.endReviewers('target', 'agent stopped')).toBe(1);
    expect(stopped).toEqual(['rev-2']);
  });

  it('stops one reviewer on request and refuses a reviewer of another agent', async () => {
    const { service, stopped } = reviewerHarness();
    await service.stopReviewer('target', 'rev-1');
    expect(stopped).toEqual(['rev-1']);
    await expect(service.stopReviewer('target', 'other-rev')).rejects.toThrow(/does not belong/);
  });
});
