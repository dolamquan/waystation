import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from './helpers.ts';

const HOME = tempDir('app-access-'); const PROJECT = tempDir('app-access-project-');
process.env.AGENT_TOWER_HOME = HOME; process.env.CLAUDE_HOME = tempDir('app-access-claude-');
const PORT = 47_361; const TOKEN = 'app-access-operator-test';
let tower: import('../daemon/tower.ts').Tower; let server: Server;
type Reply = { status: number; data: any; retryAfter: string | null };
const send = async (method: string, path: string, body: unknown, headers: Record<string, string>): Promise<Reply> => {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json(), retryAfter: res.headers.get('retry-after') };
};
const operator = (method: string, path: string, body?: unknown) => send(method, path, body, { 'x-tower-token': TOKEN });
const answer = (text: string) => ({ kind: 'api' as const, text, model: 'fixture-model', truncated: false, usage: { inputTokens: 5, outputTokens: 5, toolCalls: 0 } });
/** brains.run(connectionId, project, system, text, options) */
const mockBrain = (reply: (task: string) => Promise<string>) => vi.spyOn(tower.library.brains, 'run').mockImplementation(async (_id: any, _project: any, _role: any, task: any) => answer(await reply(String(task))));

beforeAll(async () => {
  const { Tower } = await import('../daemon/tower.ts'); const { startServer } = await import('../daemon/api/server.ts');
  tower = new Tower(join(HOME, 'state.db')); server = await startServer({ tower, port: PORT, host: '127.0.0.1', token: TOKEN });
}, 30_000);
afterAll(async () => { server?.close(); await tower?.shutdown(); });

describe('app access to deployed agents', () => {
  let deploymentId: string; let app: { id: string; path: string; token: string };
  const createApp = async (deployment: string) => {
    const { trigger } = (await operator('POST', `/api/agent-deployments/${deployment}/triggers`, { kind: 'app', name: 'Help desk' })).data;
    const key = (await operator('POST', `/api/agent-triggers/${trigger.id}/key`, {})).data;
    await operator('POST', `/api/agent-deployments/${deployment}/triggers/${trigger.id}`, { enabled: true });
    return { id: trigger.id as string, ...key as { path: string; token: string } };
  };
  const ask = (input: unknown, { to = app, query = '?wait=10', token = to.token }: { to?: typeof app; query?: string; token?: string } = {}) => send('POST', `${to.path}${query}`, { input }, { authorization: `Bearer ${token}` });
  const read = (runId: string, { to = app, query = '' } = {}) => send('GET', `${to.path}/${runId}${query}`, undefined, { authorization: `Bearer ${to.token}` });

  beforeEach(async () => {
    const brain = tower.library.brains.create(PROJECT, { label: 'App brain', provider: 'compatible', model: 'fixture-model', baseUrl: 'http://localhost:12345/v1' });
    const graph = { title: 'Support', description: '', edges: [], nodes: [{ id: 'support', kind: 'agent', name: 'Support agent', description: 'Answer the customer.', x: 0, y: 0, runtime: { kind: 'api', policy: 'chat-only', connectionId: brain.id, maxOutputTokens: 256 } }] };
    const { document } = (await operator('POST', '/api/architectures', { project: PROJECT, graph })).data;
    deploymentId = (await operator('POST', `/api/architectures/${document.id}/nodes/support/deploy`, { expectedRevision: document.revision })).data.deployment.id;
    expect((await operator('POST', `/api/agent-deployments/${deploymentId}/promote`, { override: 'Initial release for app access verification.' })).status).toBe(200);
    app = await createApp(deploymentId);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('answers the question the calling app sends and lets it fetch the result later', async () => {
    mockBrain(async task => `Answer to: ${task}`);
    const reply = await ask('Where is order 42?');
    expect(reply.status).toBe(200);
    expect(reply.data).toEqual({ runId: expect.any(String), status: 'succeeded', finished: true, output: expect.stringContaining('Where is order 42?') });
    const later = await read(reply.data.runId); expect(later.data).toEqual(reply.data);
    const queued = await ask('Second question', { query: '' }); expect(queued.data).toMatchObject({ finished: false });
    expect((await read(queued.data.runId, { query: '?wait=10' })).data.output).toContain('Second question');
    expect(tower.library.agentRuns.get(reply.data.runId).source).toBe('api');
  });

  it('works on simultaneous questions at the same time instead of refusing or serializing them', async () => {
    let active = 0; let peak = 0; let release!: () => void; const both = new Promise<void>(resolve => { release = resolve; });
    mockBrain(async task => { peak = Math.max(peak, ++active); if (active === 2) release(); await both; active--; return `Answer to: ${task}`; });
    const replies = await Promise.all([ask('first'), ask('second')]);
    expect(replies.map(r => r.data.status)).toEqual(['succeeded', 'succeeded']);
    expect(replies[0].data.output).toContain('first'); expect(replies[1].data.output).toContain('second'); expect(peak).toBe(2);
  });

  it('limits a key to its own agent and its own runs', async () => {
    mockBrain(async () => 'ok');
    const other = await createApp(deploymentId);
    const { data } = await ask('mine');
    expect((await read(data.runId, { to: other })).status).toBe(404);
    const operatorRun = (await operator('POST', `/api/agent-deployments/${deploymentId}/runs`, { text: 'private' })).data.run.id;
    expect((await read(operatorRun)).status).toBe(404); expect((await read('missing')).status).toBe(404);
    expect((await ask('x', { token: other.token })).status).toBe(401); expect((await ask('x', { token: '' })).status).toBe(401);
    expect((await ask('x', { token: TOKEN })).status).toBe(401);
    expect((await send('GET', '/api/agent-runs', undefined, { 'x-tower-token': app.token })).status).toBe(401);
    expect((await send('POST', `/agent/agent-platform/${app.id}/invoke`, {}, { authorization: `Bearer ${app.token}` })).status).toBe(401);
    expect((await send('POST', app.path, { input: 'x' }, { authorization: `Bearer ${app.token}`, origin: 'https://evil.example' })).status).toBe(403);
  });

  it('stops working when the key is replaced, switched off, or the agent is paused', async () => {
    mockBrain(async () => 'ok');
    const { data } = await ask('before');
    const replacement = (await operator('POST', `/api/agent-triggers/${app.id}/key`, {})).data;
    expect((await ask('old key')).status).toBe(401); app = { ...app, token: replacement.token }; expect((await ask('new key')).status).toBe(200);
    await operator('POST', `/api/agent-deployments/${deploymentId}/triggers/${app.id}`, { enabled: false });
    expect((await ask('off')).status).toBe(403); expect((await read(data.runId)).status).toBe(403);
    await operator('POST', `/api/agent-deployments/${deploymentId}/triggers/${app.id}`, { enabled: true });
    await operator('POST', `/api/agent-deployments/${deploymentId}/status`, { status: 'paused' });
    const paused = await ask('paused'); expect(paused.status).toBe(503); expect(paused.data.error).not.toMatch(/Resume/); // the reason stays with the operator
    expect((await operator('GET', `/api/agent-deployments/${deploymentId}`)).data.triggers.find((t: { id: string }) => t.id === app.id).lastError).toMatch(/paused/);
  });

  it('validates the question and the wait time, and cannot be started by hand', async () => {
    const run = mockBrain(async () => 'ok');
    for (const input of [undefined, '', '   ', 42, { text: 'x' }, 'x'.repeat(12_001)]) expect((await ask(input)).status).toBe(400);
    expect((await ask('x'.repeat(70_000))).status).toBe(413);
    for (const query of ['?wait=-1', '?wait=121', '?wait=soon']) expect((await ask('x', { query })).status).toBe(400);
    expect((await operator('POST', `/api/agent-triggers/${app.id}/invoke`, {})).status).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });

  it('caps unfinished questions per key and recovers once work finishes', async () => {
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    mockBrain(async () => { await gate; return 'ok'; });
    const started = await Promise.all(Array.from({ length: 10 }, (_, i) => ask(`question ${i}`, { query: '' })));
    expect(started.every(r => r.status === 200)).toBe(true);
    const refused = await ask('one too many'); expect(refused.status).toBe(429); expect(Number(refused.retryAfter)).toBeGreaterThan(0);
    release(); for (const r of started) expect((await read(r.data.runId, { query: '?wait=10' })).data.status).toBe('succeeded');
    expect((await ask('again')).status).toBe(200);
  });

  it('accepts a full-length question in any language', async () => {
    mockBrain(async () => 'ok'); expect((await ask('\u6f22'.repeat(12_000))).status).toBe(200);
  });

  it('lets a waiting chat go ahead of newer app questions', async () => {
    const order: string[] = []; const gates: (() => void)[] = [];
    mockBrain(async task => { order.push(task); await new Promise<void>(resolve => { gates.push(resolve); }); return 'ok'; });
    const first = await ask('app-1', { query: '' }); await vi.waitFor(() => expect(order).toHaveLength(1));
    const { conversation } = (await operator('POST', `/api/agent-deployments/${deploymentId}/conversations`, {})).data;
    await operator('POST', `/api/agent-conversations/${conversation.id}/messages`, { text: 'operator-chat' });
    const second = await ask('app-2', { query: '' }); await new Promise(resolve => setTimeout(resolve, 100)); expect(order).toHaveLength(1);
    gates[0](); await vi.waitFor(() => expect(order).toHaveLength(2)); expect(order[1]).toContain('operator-chat');
    gates[1](); await vi.waitFor(() => expect(order).toHaveLength(3)); gates[2]();
    for (const r of [first, second]) expect((await read(r.data.runId, { query: '?wait=10' })).data.status).toBe('succeeded');
  });

  it('leaves an environment slot free for other work', async () => {
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); let active = 0; let peak = 0;
    mockBrain(async () => { peak = Math.max(peak, ++active); await gate; active--; return 'ok'; });
    const runs = await Promise.all([1, 2, 3, 4].map(i => ask(`q${i}`, { query: '' }))); await new Promise(resolve => setTimeout(resolve, 150));
    expect(peak).toBe(2); release(); for (const r of runs) await read(r.data.runId, { query: '?wait=10' });
    expect(peak).toBe(2);
  });

  it('keeps internal failure details away from the app', async () => {
    mockBrain(async () => { throw new Error('connect ECONNREFUSED internal-db.corp:5432'); });
    const { data } = await ask('fail please'); expect(data).toMatchObject({ status: 'failed', finished: true }); expect(JSON.stringify(data)).not.toContain('internal-db');
  });

  it('neither loads saved exchanges into app questions nor records them', async () => {
    const brain = tower.library.brains.list(PROJECT)[0];
    const graph = { title: 'With memory', description: '', nodes: [
      { id: 'a', kind: 'agent', name: 'Memory agent', description: 'Answer.', x: 0, y: 0, runtime: { kind: 'api', policy: 'chat-only', connectionId: brain.id, maxOutputTokens: 256 } },
      { id: 'm', kind: 'memory', name: 'History', description: '', x: 300, y: 0, config: { type: 'memory', backend: 'sqlite', namespace: 'app-privacy', scope: 'shared', retentionDays: 1, maxEntries: 50, contextItems: 10 } },
    ], edges: [{ id: 'e', source: 'a', target: 'm', label: 'remember' }] };
    const { document } = (await operator('POST', '/api/architectures', { project: PROJECT, graph })).data;
    const deployed = (await operator('POST', `/api/architectures/${document.id}/nodes/a/deploy`, { expectedRevision: document.revision })).data.deployment.id;
    await operator('POST', `/api/agent-deployments/${deployed}/promote`, { override: 'Initial release for memory privacy verification.' });
    const contexts: string[] = []; vi.spyOn(tower.library.brains, 'run').mockImplementation(async (...args: any[]) => { contexts.push(JSON.stringify(args[4]?.context ?? '')); return answer('noted'); });
    const memoryRows = () => tower.store.loadRecords('agent_memory_records').length;
    const asOperator = async (text: string) => { const { run } = (await operator('POST', `/api/agent-deployments/${deployed}/runs`, { text })).data; await vi.waitFor(() => expect(tower.library.agentRuns.get(run.id).status).toBe('succeeded')); };
    await asOperator('the launch code is 7421'); const saved = memoryRows(); expect(saved).toBeGreaterThan(0);
    const memoryApp = await createApp(deployed); expect((await ask('what is the launch code?', { to: memoryApp })).data.status).toBe('succeeded');
    expect(contexts.at(-1)).not.toContain('7421'); expect(memoryRows()).toBe(saved);
    await asOperator('and again'); expect(contexts.at(-1)).toContain('7421'); // operators keep memory
  });

  it('reports a pending approval without exposing its details or letting the app decide it', async () => {
    mockBrain(async () => 'ok');
    const { data } = await ask('needs approval');
    const stored = tower.library.agentRuns.get(data.runId);
    vi.spyOn(tower.library.agentRuns, 'get').mockReturnValue({ ...stored, status: 'waiting_approval', output: undefined, pending: { id: 'p', title: 'Send refund', detail: 'private arguments', expiresAt: Date.now() + 60_000 } });
    const waiting = await read(data.runId, { query: '?wait=10' });
    expect(waiting.data).toEqual({ runId: data.runId, status: 'waiting_approval', finished: false });
    expect((await send('POST', `/api/agent-runs/${data.runId}/decision`, { pendingId: 'p', allow: true }, { authorization: `Bearer ${app.token}` })).status).toBe(401);
  });
});
