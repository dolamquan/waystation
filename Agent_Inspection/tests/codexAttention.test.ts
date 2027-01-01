import { afterAll, describe, expect, it, vi } from 'vitest';
import { ASK_GRACE_MS, isAskingOperator, trackCodexAsk, type CodexAsk } from '../daemon/collectors/codexApprovals.ts';
import { attentionAfterInput, readCodexSignals } from '../daemon/pty/codexSignals.ts';
import type { ConsoleInfo } from '../daemon/pty/types.ts';
import { makeAgent, tempDir } from './helpers.ts';

process.env.AGENT_TOWER_HOME = tempDir('codex-attention-home-');
process.env.CLAUDE_HOME = tempDir('codex-attention-claude-');
process.env.CODEX_HOME = tempDir('codex-attention-codex-');

const T0 = Date.parse('2026-12-31T10:00:00.000Z');
const line = (type: string, payload: object) => ({ type, timestamp: new Date(T0).toISOString(), payload });
const context = (policy: string, reviewer = 'user') => line('turn_context', { approval_policy: policy, approvals_reviewer: reviewer });
const escalated = (input = 'tools.exec("git push",{sandbox_permissions:"require_escalated",justification:"x"})') =>
  line('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'c1', input });
const output = (id = 'c1') => line('response_item', { type: 'custom_tool_call_output', call_id: id, output: 'ok' });
const after = (...lines: object[]) => lines.reduce<CodexAsk>((ask, next) => trackCodexAsk(ask, next, T0), {});
const asking = (...lines: object[]) => isAskingOperator(after(...lines), T0 + ASK_GRACE_MS);

describe('approval requests in a Codex rollout', () => {
  it('sees an escalated call without an output as a wait, in either call format', () => {
    expect(asking(context('on-request'), escalated())).toBe(true);
    expect(asking(context('on-request'), escalated("x',{sandbox_permissions:'require_escalated'}"))).toBe(true);
    const json = JSON.stringify({ cmd: 'git push', sandbox_permissions: 'require_escalated' });
    expect(asking(context('on-request'), line('response_item', { type: 'function_call', name: 'shell', call_id: 'c1', arguments: json }))).toBe(true);
  });

  it('gives calls a saved rule approves a moment to finish', () => {
    expect(isAskingOperator(after(context('on-request'), escalated()), T0 + ASK_GRACE_MS - 1)).toBe(false);
  });

  it('ends the wait on its own output, a finished or an interrupted turn', () => {
    expect(asking(context('on-request'), escalated(), output('other'))).toBe(true);
    expect(asking(context('on-request'), escalated(), output())).toBe(false);
    expect(asking(context('on-request'), escalated(), line('event_msg', { type: 'task_complete' }))).toBe(false);
    expect(asking(context('on-request'), escalated(), line('event_msg', { type: 'turn_aborted' }))).toBe(false);
  });

  it('ignores ordinary calls, full access and approvals Codex reviews itself', () => {
    expect(asking(context('on-request'), escalated('tools.exec("ls")'))).toBe(false);
    expect(asking(context('never'), escalated())).toBe(false);
    expect(asking(context('on-request', 'auto_review'), escalated())).toBe(false);
    const fullAccess = line('event_msg', { type: 'thread_settings_applied', thread_settings: { approval_policy: 'never' } });
    expect(asking(context('on-request'), fullAccess, escalated())).toBe(false);
  });

  it('keeps waiting for one call while a parallel one finishes', () => {
    const second = { ...escalated(), payload: { ...escalated().payload, call_id: 'c2' } };
    expect(asking(context('on-request'), escalated(), second, output('c2'))).toBe(true);
    expect(asking(context('on-request'), escalated(), second, output('c2'), output('c1'))).toBe(false);
  });

  it('sees a question under any policy', () => {
    expect(asking(context('never'), line('response_item', { type: 'function_call', name: 'request_user_input', call_id: 'c1', arguments: '{}' }))).toBe(true);
  });
});

describe('notifications a Codex console prints', () => {
  const osc = (message: string, end = '\x07') => `text\x1b]9;${message}${end}more`;

  it.each([
    ['Approval requested: git push', 'needs-you'], ['Approval requested by figma', 'needs-you'], ['Codex wants to edit 3 files', 'needs-you'],
    ['Question: Which one?', 'needs-you'], ['2 questions requested.', 'needs-you'], ['Plan mode prompt: Go?', 'needs-you'],
    ['Agent turn complete', 'ready'], ['Questions about the plan are answered', 'ready'],
  ])('reads "%s" as %s', (message, expected) => {
    expect(readCodexSignals('', osc(message)).attention).toBe(expected);
    expect(readCodexSignals('', osc(message, '\x1b\\')).attention).toBe(expected);
  });

  it('finds a notification split at any point', () => {
    for (const whole of [osc('Approval requested: git push'), osc('Approval requested: git push', '\x1b\\')]) {
      for (let cut = 1; cut < whole.length; cut += 1) {
        const first = readCodexSignals('', whole.slice(0, cut));
        const second = readCodexSignals(first.carry, whole.slice(cut));
        expect([first.attention, second.attention].filter(Boolean), `cut at ${cut}`).toEqual(['needs-you']);
      }
    }
  });

  it('takes the newest one, and ignores progress bars, titles and endless sequences', () => {
    expect(readCodexSignals('', osc('Approval requested: a') + osc('Agent turn complete')).attention).toBe('ready');
    expect(readCodexSignals('', '\x1b]9;4;1;50\x07\x1b]0;Approval requested\x07')).toEqual({ carry: '' });
    expect(readCodexSignals('', `\x1b]9;${'x'.repeat(9000)}`).carry).toBe('');
  });

  it('clears when the operator answers, not when the terminal replies', () => {
    for (const reply of ['\x1b[I', '\x1b[O', '\x1b[A', '\x1b[<35;10;5M', '\x1b[12;4R']) expect(attentionAfterInput('needs-you', reply)).toBe('needs-you');
    for (const answer of ['y', 'n', '\r', '\x1b', '\x03']) expect(attentionAfterInput('needs-you', answer)).toBeUndefined();
    expect(attentionAfterInput('ready', 'next')).toBe('ready');
    expect(attentionAfterInput('ready', '\r')).toBeUndefined();
    expect(attentionAfterInput(undefined, 'y')).toBeUndefined();
  });
});

describe('agents that need the operator', async () => {
  const { Tower } = await import('../daemon/tower.ts');
  const tower = new Tower(':memory:');
  afterAll(() => tower.shutdown());

  it('follows the Codex console the agent runs in, next to held tool calls', () => {
    tower.registry.replaceSource('codex-sessions', [makeAgent({ id: 'codex:t1', vendor: 'codex', tier: 'C', status: 'idle' })]);
    const show = (patch: Partial<ConsoleInfo>) => {
      vi.spyOn(tower.consoles, 'list').mockReturnValue([{ id: 'c', name: 'c', kind: 'codex', cwd: 'C:\\w', state: 'running', createdAt: 0, lastOutputAt: 0, agentId: 'codex:t1', ...patch }]);
      tower.consoles.emit('changed', tower.consoles.list());
      return tower.registry.get('codex:t1')?.status;
    };
    expect(show({})).toBe('idle');
    expect(show({ attention: 'needs-you' })).toBe('waiting');
    expect(show({})).toBe('idle');
    expect(show({ attention: 'ready' })).toBe('idle');
    const held = tower.interceptions.request({ agentId: 'codex:t1', toolName: 'Bash', input: {}, origin: 'managed' } as never, 60_000);
    expect(show({})).toBe('waiting');
    tower.interceptions.cancel(held.id);
    expect(show({ attention: 'needs-you', state: 'exited' })).toBe('idle');
  });
});
