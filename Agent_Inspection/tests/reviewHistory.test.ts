import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TowerStore } from '../daemon/store/db.ts';
import type { Agent, AgentEvent } from '../daemon/domain/types.ts';
import { ReviewService, type ReviewHost } from '../daemon/review/service.ts';
import { ReviewHolds, type HoldHost } from '../daemon/review/holds.ts';
import { ReviewSnapshots } from '../daemon/review/snapshots.ts';
import { cachedDiffCount, cachedTreeDiff } from '../daemon/review/treeGit.ts';
import { turnChangesFrom } from '../daemon/towerReview.ts';
import { makeAgent, makeRepo } from './helpers.ts';

interface Harness {
  readonly store: TowerStore;
  readonly service: ReviewService;
  readonly holds: ReviewHolds;
  readonly cwd: string;
  readonly events: AgentEvent[];
  readonly sent: string[];
  readonly calls: { waiting: [string, boolean][]; resumed: string[]; stopped: string[] };
  readonly agents: Map<string, Agent>;
  readonly history: Promise<unknown>[];
}

function harness(): Harness {
  const store = new TowerStore(':memory:');
  const cwd = makeRepo({ 'app.txt': 'hello\n', 'keep.txt': 'same\n' });
  const agents = new Map<string, Agent>();
  const add = (id: string) => agents.set(id, makeAgent({ id, name: `Agent ${id}`, cwd, status: 'idle', tier: 'A', canInstruct: true, startedAt: 0 }));
  add('a1');
  add('a2');
  const events: AgentEvent[] = [];
  const sent: string[] = [];
  // Real time plus a step: approvals must sort after the edits they cover.
  let step = 0;
  const clock = (): number => Date.now() + (step += 10);
  const host: ReviewHost = {
    store,
    agent: (id) => agents.get(id),
    agents: () => [...agents.values()],
    events: (id) => events.filter((event) => event.agentId === id),
    instruct: async (_id, text) => { sent.push(text); return 'Sent.'; },
    heldAtApproval: () => false,
    audit: () => undefined,
    now: clock,
  };
  const service = new ReviewService(host);
  const calls = { waiting: [] as [string, boolean][], resumed: [] as string[], stopped: [] as string[] };
  const history: Promise<unknown>[] = [];
  const holdHost: HoldHost = {
    store,
    now: clock,
    canHold: (agent) => agent.tier === 'A' && !!agent.cwd,
    turnChanges: (id) => turnChangesFrom(host.events(id, 3000), cwd),
    setWaiting: (id, waiting) => calls.waiting.push([id, waiting]),
    resume: (id) => calls.resumed.push(id),
    stop: async (id) => { calls.stopped.push(id); },
    recordHistory: (id, decision, details) => { history.push(service.recordHistory(id, decision, details)); },
    event: () => undefined,
    audit: () => undefined,
  };
  const holds = new ReviewHolds(holdHost);
  service.useHolds(holds);
  return { store, service, holds, cwd, events, sent, calls, agents, history };
}

async function turn(h: Harness, agentId: string, file: string, text: string): Promise<void> {
  const prompt: AgentEvent = { agentId, ts: Date.now(), kind: 'prompt', summary: 'do the work' };
  h.events.push(prompt);
  h.service.observe(prompt);
  await h.service.snapshots.settle();
  writeFileSync(join(h.cwd, file), text);
  h.events.push({ agentId, ts: Date.now() + 1, kind: 'tool_call', summary: `Edit: ${join(h.cwd, file)}` });
}

/** Reports busy then idle, as a managed runner does when a turn ends; returns whether the agent was held. */
function endTurn(h: Harness, agentId: string): boolean {
  const agent = h.agents.get(agentId)!;
  h.holds.onAgentUpdate({ ...agent, status: 'busy' });
  return h.holds.onAgentUpdate({ ...agent, status: 'idle' });
}

const settled = async (h: Harness): Promise<void> => { await Promise.all(h.history); };

describe('review history', () => {
  it('moves an approved review into history, lists it, rebuilds its diff and removes it', async () => {
    const h = harness();
    await turn(h, 'a1', 'app.txt', 'approved text\n');
    const seen = await h.service.workspace('a1');
    expect(h.service.inbox().map((item) => item.agentId)).toEqual(['a1']);

    await h.service.approve('a1', { expectedTree: seen.tree, note: 'Looks right' });

    expect(h.service.inbox()).toEqual([]);
    const [summary] = h.service.history.list();
    expect(summary).toMatchObject({ agentId: 'a1', decision: 'approved', fileCount: 1, note: 'Looks right' });
    const entry = h.service.history.get(summary.id);
    expect(entry.files.map((file) => file.path)).toEqual(['app.txt']);
    expect(entry.tree).toBe(seen.tree);
    const diff = await h.service.history.diff(summary.id);
    expect(diff.unavailable).toBeUndefined();
    expect(diff.files[0].hunks[0].lines.some((line) => line.kind === 'add' && line.text === 'approved text')).toBe(true);

    h.service.history.remove(summary.id);
    expect(h.service.history.list()).toEqual([]);
    expect(() => h.service.history.get(summary.id)).toThrow(/no longer in your history/);
    expect(() => h.service.history.remove(summary.id)).toThrow(/no longer in your history/);
  });

  it('lists entries newest first and survives a new service on the same store', async () => {
    const h = harness();
    h.service.history.record({ agentId: 'a1', agentName: 'Old', vendor: 'claude', project: 'p', decision: 'finished', decidedAt: 10, scope: 'turn', scopeLabel: 'Last turn', files: [], checks: [], comments: [], evidence: [] });
    h.service.history.record({ agentId: 'a2', agentName: 'New', vendor: 'claude', project: 'p', decision: 'rejected', decidedAt: 20, scope: 'turn', scopeLabel: 'Last turn', files: [], checks: [], comments: [], evidence: [] });
    const reopened = new ReviewService({ store: h.store, agent: () => undefined, agents: () => [], events: () => [], instruct: async () => '', heldAtApproval: () => false, audit: () => undefined });
    expect(reopened.history.list().map((entry) => entry.agentName)).toEqual(['New', 'Old']);
  });
});

describe('review loading caches', () => {
  it('reuses the diff between two object ids instead of running git again', async () => {
    const h = harness();
    await turn(h, 'a1', 'app.txt', 'cached\n');
    const first = await h.service.workspace('a1');
    const count = cachedDiffCount();
    const second = await h.service.workspace('a1');
    expect(second.tree).toBe(first.tree);
    expect(cachedDiffCount()).toBe(count);
    const base = h.service.snapshots.list('a1')[0].tree;
    expect(cachedTreeDiff(h.cwd, base, first.tree!)).toBe(cachedTreeDiff(h.cwd, base, first.tree!));
  });

  it('shares one queued snapshot between refreshes that arrive together', async () => {
    let runs = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const snapshots = new ReviewSnapshots({
      store: new TowerStore(':memory:'), agent: () => undefined,
      snapshot: async () => { runs += 1; await gate; return 'a'.repeat(40); },
    });
    const busy = snapshots.current('/repo');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runs).toBe(1);
    const waiting = [snapshots.current('/repo'), snapshots.current('/repo'), snapshots.current('/repo')];
    release();
    await Promise.all([busy, ...waiting]);
    // One running, one shared by the three that queued behind it.
    expect(runs).toBe(2);
  });

  it('marks a file viewed from the tree on screen without a new snapshot', async () => {
    const h = harness();
    await turn(h, 'a1', 'app.txt', 'viewed\n');
    const seen = await h.service.workspace('a1');
    writeFileSync(join(h.cwd, 'app.txt'), 'changed after loading\n');
    await h.service.setViewed('a1', 'app.txt', true, 'since-review', seen.tree);
    // The newer edit differs from what was viewed, so it shows as unviewed.
    expect((await h.service.workspace('a1')).files[0].viewed).toBe(false);
  });
});

describe('require my review', () => {
  it('holds a turn that changed files until approved, then resumes the agent', async () => {
    const h = harness();
    h.holds.setRequired(true);
    await turn(h, 'a1', 'app.txt', 'needs review\n');

    expect(endTurn(h, 'a1')).toBe(true);
    expect(h.holds.isHeld('a1')).toBe(true);
    expect(h.calls.waiting).toEqual([['a1', true]]);
    // Further idle updates while held stay held: no delivery, no team hand-off.
    expect(h.holds.onAgentUpdate({ ...h.agents.get('a1')!, status: 'idle' })).toBe(true);
    expect(h.calls.resumed).toEqual([]);
    expect(h.service.inbox()[0]).toMatchObject({ agentId: 'a1', awaitingReview: true });
    expect((await h.service.workspace('a1')).hold).toMatchObject({ agentId: 'a1', filesChanged: 1 });

    await h.service.decideHold('a1', { decision: 'approve' });
    await settled(h);
    expect(h.holds.isHeld('a1')).toBe(false);
    expect(h.calls.resumed).toEqual(['a1']);
    expect(h.calls.waiting.at(-1)).toEqual(['a1', false]);
    expect(h.service.history.list()[0]).toMatchObject({ agentId: 'a1', decision: 'approved', fileCount: 1 });
  });

  it('delivers the feedback as the next instruction when changes are requested', async () => {
    const h = harness();
    h.holds.setRequired(true);
    await turn(h, 'a1', 'app.txt', 'not quite\n');
    endTurn(h, 'a1');
    await expect(h.service.decideHold('a1', { decision: 'changes' })).rejects.toThrow(/Write what should change/);
    expect(h.holds.isHeld('a1')).toBe(true);

    const result = await h.service.decideHold('a1', { decision: 'changes', feedback: 'Use a constant for the greeting.' });
    await settled(h);
    expect(result.delivery).toBe('Sent.');
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toContain('Use a constant for the greeting.');
    expect(h.calls.resumed).toEqual([]);
    expect(h.service.history.list()[0]).toMatchObject({ decision: 'changes-requested', note: 'Use a constant for the greeting.' });
  });

  it('stops the agent when the review is rejected', async () => {
    const h = harness();
    h.holds.setRequired(true);
    await turn(h, 'a1', 'app.txt', 'wrong\n');
    endTurn(h, 'a1');
    await h.service.decideHold('a1', { decision: 'reject' });
    await settled(h);
    expect(h.calls.stopped).toEqual(['a1']);
    expect(h.service.history.list()[0].decision).toBe('rejected');
  });

  it('does not wait when the switch is off, but keeps the turn in history', async () => {
    const h = harness();
    await turn(h, 'a1', 'app.txt', 'free to go\n');
    expect(endTurn(h, 'a1')).toBe(false);
    await settled(h);
    expect(h.holds.isHeld('a1')).toBe(false);
    expect(h.service.history.list()[0]).toMatchObject({ agentId: 'a1', decision: 'finished' });
  });

  it('does not wait after a turn that changed no files, or for a per-agent "never"', async () => {
    const h = harness();
    h.holds.setRequired(true);
    h.events.push({ agentId: 'a1', ts: Date.now(), kind: 'prompt', summary: 'just answer' });
    expect(endTurn(h, 'a1')).toBe(false);
    h.holds.setAgentMode('a2', 'off');
    await turn(h, 'a2', 'keep.txt', 'edited\n');
    expect(endTurn(h, 'a2')).toBe(false);
    expect(h.holds.modeFor('a2')).toBe('off');
  });

  it('releases every waiting agent when the switch is turned off', async () => {
    const h = harness();
    h.holds.setRequired(true);
    await turn(h, 'a1', 'app.txt', 'one\n');
    endTurn(h, 'a1');
    await turn(h, 'a2', 'keep.txt', 'two\n');
    endTurn(h, 'a2');
    expect(h.holds.list().map((hold) => hold.agentId).sort()).toEqual(['a1', 'a2']);

    h.holds.setRequired(false);
    await settled(h);
    expect(h.holds.list()).toEqual([]);
    expect(h.calls.resumed.sort()).toEqual(['a1', 'a2']);
    expect(h.service.history.list().every((entry) => entry.decision === 'released')).toBe(true);
  });

  it('releases the hold without resuming when the agent stops while waiting', async () => {
    const h = harness();
    h.holds.setRequired(true);
    await turn(h, 'a1', 'app.txt', 'stopping\n');
    endTurn(h, 'a1');
    expect(h.holds.onAgentUpdate({ ...h.agents.get('a1')!, status: 'stopped' })).toBe(false);
    await settled(h);
    expect(h.holds.isHeld('a1')).toBe(false);
    expect(h.calls.resumed).toEqual([]);
    expect(h.service.history.list()[0]).toMatchObject({ decision: 'released' });
  });

  it('closes holds left by a daemon restart with a note in history', async () => {
    const h = harness();
    h.holds.setRequired(true);
    await turn(h, 'a1', 'app.txt', 'restart\n');
    endTurn(h, 'a1');
    expect(h.holds.recoverAfterRestart()).toBe(1);
    await settled(h);
    expect(h.holds.list()).toEqual([]);
    expect(h.service.history.list()[0].note).toMatch(/Waystation restarted/);
  });

  it('approval in the Review workspace also lifts the hold', async () => {
    const h = harness();
    h.holds.setRequired(true);
    await turn(h, 'a1', 'app.txt', 'workspace approval\n');
    endTurn(h, 'a1');
    const seen = await h.service.workspace('a1');
    await h.service.approve('a1', { expectedTree: seen.tree });
    expect(h.holds.isHeld('a1')).toBe(false);
    expect(h.calls.resumed).toEqual(['a1']);
    expect(h.service.history.list().filter((entry) => entry.decision === 'approved')).toHaveLength(1);
  });
});
