import { describe, expect, it, vi } from 'vitest';
import { TowerStore } from '../daemon/store/db.ts';
import { SecretStore } from '../daemon/library/secretStore.ts';
import { ArchitectureStore } from '../daemon/architecture/store.ts';
import { BrainConnections } from '../daemon/architecture/brains.ts';
import { AgentResources } from '../daemon/architecture/resources.ts';
import { AgentRuns } from '../daemon/architecture/runs.ts';
import { AgentPlatform } from '../daemon/architecture/platform.ts';
import { AgentInvoker } from '../daemon/automation/agentInvoke.ts';
import { WaystationAutomation } from '../daemon/automation/automation.ts';
import { tempDir } from './helpers.ts';

const reply = (text: string) => new Response(JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }));

function setup(send: typeof fetch) {
  const project = tempDir('invoke-'); const other = tempDir('invoke-other-');
  const store = new TowerStore(':memory:'); const deps = { store, secrets: new SecretStore(':memory:'), audit: vi.fn(), paths: {} as any };
  const architectures = new ArchitectureStore(store); const brains = new BrainConnections(deps, send); const resources = new AgentResources(deps);
  const runs = new AgentRuns(deps, architectures, brains, resources); const platform = new AgentPlatform(deps, architectures, brains, resources, runs);
  const agentDoc = (root: string, name: string) => {
    const connection = brains.create(root, { label: 'Brain', provider: 'compatible', model: 'model-v1', baseUrl: 'http://localhost:12345/v1' });
    return architectures.create({ project: root, graph: { title: `${name} flow`, description: '', nodes: [{ id: 'agent', kind: 'agent', name, description: `You are the ${name}.`, x: 0, y: 0,
      runtime: { kind: 'api', connectionId: connection.id, policy: 'configured-tools', maxOutputTokens: 512, maxSteps: 4, maxToolCalls: 3 } }], edges: [] } }).document;
  };
  const invoker = new AgentInvoker(platform, runs);
  const close = async () => { platform.shutdown(); await runs.shutdown(); store.close(); };
  return { project, other, store, platform, runs, invoker, agentDoc, close };
}

describe('AgentInvoker (run deployed agents over MCP)', () => {
  it('lists deployed agents in the caller project only, one entry per agent', async () => {
    const s = setup(vi.fn(async () => reply('ok')));
    try {
      const doc = s.agentDoc(s.project, 'Reviewer'); s.platform.deploy(doc.id, 'agent', { expectedRevision: doc.revision });
      const v2 = s.platform.deploy(doc.id, 'agent', { expectedRevision: doc.revision });
      const foreign = s.agentDoc(s.other, 'Secret agent'); s.platform.deploy(foreign.id, 'agent', { expectedRevision: foreign.revision });

      const { agents } = s.invoker.list(s.project);

      expect(agents).toHaveLength(1);
      expect(agents[0]).toMatchObject({ agent: 'Reviewer', deploymentId: v2.id, version: 2, status: 'active', role: 'You are the Reviewer.' });
    } finally { await s.close(); }
  });

  it('runs an agent by name, waits for its answer and records the run as MCP-sourced', async () => {
    const s = setup(vi.fn(async () => reply('Looks good, ship it.')));
    try {
      const doc = s.agentDoc(s.project, 'Reviewer'); s.platform.deploy(doc.id, 'agent', { expectedRevision: doc.revision });

      const report = await s.invoker.run(s.project, 'reviewer', 'Review the diff', 10);

      expect(report).toMatchObject({ agent: 'Reviewer', status: 'succeeded', finished: true, output: 'Looks good, ship it.' });
      expect(s.runs.get(report.runId).source).toBe('mcp');
    } finally { await s.close(); }
  });

  it('returns a runId without waiting, then get_agent_run collects the result', async () => {
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const s = setup(vi.fn(async () => { await gate; return reply('Done later'); }));
    try {
      const doc = s.agentDoc(s.project, 'Writer'); s.platform.deploy(doc.id, 'agent', { expectedRevision: doc.revision });

      const started = await s.invoker.run(s.project, 'Writer', 'Draft notes', 0);
      expect(started.finished).toBe(false);
      expect(started.next).toMatch(/get_agent_run/);

      release();
      const final = await s.invoker.status(s.project, started.runId, 10);
      expect(final).toMatchObject({ status: 'succeeded', output: 'Done later' });
    } finally { await s.close(); }
  });

  it('refuses unknown, paused and other-project agents and runs', async () => {
    const s = setup(vi.fn(async () => reply('ok')));
    try {
      const doc = s.agentDoc(s.project, 'Reviewer'); const d = s.platform.deploy(doc.id, 'agent', { expectedRevision: doc.revision });
      const foreign = s.agentDoc(s.other, 'Outsider'); const fd = s.platform.deploy(foreign.id, 'agent', { expectedRevision: foreign.revision });
      const foreignRun = s.platform.run(fd.id, 'Hidden work');

      await expect(s.invoker.run(s.project, 'Nobody', 'x', 0)).rejects.toThrow(/No deployed agent/);
      await expect(s.invoker.run(s.project, fd.id, 'x', 0)).rejects.toThrow(/No deployed agent/);
      await expect(s.invoker.status(s.project, foreignRun.id, 0)).rejects.toThrow(/not found/);
      await expect(s.invoker.run(s.project, 'Reviewer', 'x', 99)).rejects.toThrow(/waitSeconds/);
      s.platform.setStatus(d.id, 'paused');
      await expect(s.invoker.run(s.project, 'Reviewer', 'x', 0)).rejects.toThrow(/paused/);
    } finally { await s.close(); }
  });

  it('runs the production version by name, skips retired versions, and still runs a retired version by exact id', async () => {
    const s = setup(vi.fn(async () => reply('ok')));
    try {
      const doc = s.agentDoc(s.project, 'Reviewer');
      const v1 = s.platform.deploy(doc.id, 'agent', { expectedRevision: doc.revision });
      const v2 = s.platform.deploy(doc.id, 'agent', { expectedRevision: doc.revision });
      const reason = 'Explicit release for the MCP invocation test.';
      s.platform.promote(v1.id, { override: reason });
      s.platform.promote(v2.id, { override: reason });
      expect(s.platform.stage(s.platform.deployment(v1.id))).toBe('retired');

      expect(s.invoker.list(s.project).agents).toEqual([expect.objectContaining({ deploymentId: v2.id, stage: 'production' })]);
      const byName = await s.invoker.run(s.project, 'Reviewer', 'x', 5);
      expect(byName.version).toBe(2);
      const byId = await s.invoker.run(s.project, v1.id, 'x', 5);
      expect(byId.version).toBe(1);
    } finally { await s.close(); }
  });

  it('asks for a deploymentId when two agents share a name', async () => {
    const s = setup(vi.fn(async () => reply('ok')));
    try {
      const a = s.agentDoc(s.project, 'Helper'); s.platform.deploy(a.id, 'agent', { expectedRevision: a.revision });
      const b = s.agentDoc(s.project, 'Helper'); s.platform.deploy(b.id, 'agent', { expectedRevision: b.revision });

      await expect(s.invoker.run(s.project, 'Helper', 'x', 0)).rejects.toThrow(/Several deployed agents/);
    } finally { await s.close(); }
  });

  it('is exposed through the Waystation MCP tools, scoped to the agent project', async () => {
    const s = setup(vi.fn(async () => reply('ok')));
    const automation = new WaystationAutomation(s.store); automation.agentInvoker = s.invoker;
    const host = { agents: () => [], consoles: () => [] };
    try {
      const doc = s.agentDoc(s.project, 'Reviewer'); s.platform.deploy(doc.id, 'agent', { expectedRevision: doc.revision });
      const names = automation.toolsFor({ agentId: 'external' }).map(t => t.name);
      expect(names).toEqual(expect.arrayContaining(['list_agents', 'run_agent', 'get_agent_run']));

      const listed = await automation.call('list_agents', { project: s.project }, { agentId: 'external' }, host) as { agents: unknown[] };
      expect(listed.agents).toHaveLength(1);
      await expect(automation.call('list_agents', { project: s.other }, { agentId: 'a', cwd: s.project }, host)).rejects.toThrow(/own project/);
      await expect(automation.call('run_agent', { project: s.project, agent: 'Reviewer', task: 'x', waitSeconds: '5' }, { agentId: 'external' }, host)).rejects.toThrow(/Invalid argument/);
    } finally { await s.close(); }
  });
});
