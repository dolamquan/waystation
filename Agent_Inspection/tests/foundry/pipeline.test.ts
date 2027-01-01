import { describe, expect, test } from 'vitest';
import { InvalidTransition, MAX_FAILURES, MAX_REPAIRS, approvalHash, newTicket, transition, type Ticket } from '../../daemon/foundry/pipeline.ts';

const NOW = 1_000_000;
const draft = (over: Partial<Ticket> = {}): Ticket => ({
  ...newTicket({ repo: 'me/pilot', title: 'Add a greeting', body: 'Say hello', acceptance: ['prints hello'] }, NOW), id: 7, ...over,
});
const at = (status: Ticket['status'], over: Partial<Ticket> = {}): Ticket => draft({ status, ...over });

describe('approval', () => {
  test('queues the ticket when the approved text is the current text', () => {
    const ticket = draft();
    const next = transition(ticket, { kind: 'approve', hash: approvalHash(ticket) }, NOW);
    expect(next.status).toBe('build');
    expect(next.approvedHash).toBe(approvalHash(ticket));
  });

  test('refuses approval of text that has since changed', () => {
    const seen = approvalHash(draft());
    expect(() => transition(draft({ body: 'Delete everything' }), { kind: 'approve', hash: seen }, NOW)).toThrow(/changed/);
  });

  test('covers title, body, acceptance criteria and repo', () => {
    const base = approvalHash(draft());
    for (const change of [{ title: 'x' }, { body: 'x' }, { acceptance: ['x'] }, { repo: 'me/other' }]) {
      expect(approvalHash(draft(change))).not.toBe(base);
    }
  });
});

describe('happy path', () => {
  test('goes build, check, review, publish, done', () => {
    const built = transition(at('build'), { kind: 'built', sha: 'a1', base: 'b0', summary: 'Added it' }, NOW);
    expect(built).toMatchObject({ status: 'check', candidate: 'a1', base: 'b0', summary: 'Added it' });
    const checked = transition(built, { kind: 'checks_passed' }, NOW);
    expect(checked.status).toBe('review');
    const reviewed = transition(checked, { kind: 'reviewed', review: { by: 'claude', sha: 'a1', summary: 'Good', findings: [] } }, NOW);
    expect(reviewed.status).toBe('publish');
    expect(transition(reviewed, { kind: 'published', url: 'https://pr/1' }, NOW)).toMatchObject({ status: 'done', prUrl: 'https://pr/1' });
  });

  test('never mutates its input', () => {
    const ticket = Object.freeze(at('build'));
    expect(() => transition(ticket, { kind: 'built', sha: 'a', base: 'b', summary: '' }, NOW)).not.toThrow();
  });
});

describe('repairs', () => {
  test('failed checks go back to the builder with their output', () => {
    const next = transition(at('check'), { kind: 'checks_failed', output: '1 test failed' }, NOW);
    expect(next).toMatchObject({ status: 'build', repairs: 1, feedback: '1 test failed' });
  });

  test('blocks when the repair budget is spent', () => {
    const next = transition(at('check', { repairs: MAX_REPAIRS }), { kind: 'checks_failed', output: 'still failing' }, NOW);
    expect(next.status).toBe('blocked');
    expect(next.reason).toContain('still failing');
  });
});

describe('failures', () => {
  test.each(['build', 'check', 'publish'] as const)('a failure in %s retries the same stage after a delay', status => {
    const next = transition(at(status), { kind: 'stage_failed', message: 'docker is down' }, NOW);
    expect(next).toMatchObject({ status, failures: 1 });
    expect(next.notBefore).toBeGreaterThan(NOW);
  });

  test('blocks after too many failures in a row', () => {
    const next = transition(at('build', { failures: MAX_FAILURES - 1 }), { kind: 'stage_failed', message: 'crash' }, NOW);
    expect(next).toMatchObject({ status: 'blocked', reason: 'crash' });
  });

  test('a success clears the failure count', () => {
    expect(transition(at('build', { failures: 2 }), { kind: 'built', sha: 'a', base: 'b', summary: '' }, NOW).failures).toBe(0);
  });

  test('an unrecoverable problem blocks at once', () => {
    expect(transition(at('publish'), { kind: 'block', message: 'branch was edited' }, NOW)).toMatchObject({ status: 'blocked', reason: 'branch was edited' });
  });
});

describe('decisions', () => {
  const question = { text: 'Postgres or SQLite?', options: ['Postgres', 'SQLite'], recommendation: 'SQLite' };

  test('waits for an answer, then resumes building with it', () => {
    const waiting = transition(at('build'), { kind: 'needs_decision', question, sha: 'wip', base: 'b0' }, NOW);
    expect(waiting).toMatchObject({ status: 'needs_answer', question, candidate: 'wip' });
    const resumed = transition(waiting, { kind: 'answer', text: 'SQLite' }, NOW);
    expect(resumed).toMatchObject({ status: 'build', question: null });
    expect(resumed.decisions).toEqual([{ question: 'Postgres or SQLite?', answer: 'SQLite' }]);
  });
});

describe('operator controls', () => {
  test('stop works from any unfinished state and keeps the work', () => {
    for (const status of ['draft', 'build', 'check', 'publish', 'needs_answer', 'blocked'] as const) {
      expect(transition(at(status, { candidate: 'a1' }), { kind: 'stop' }, NOW)).toMatchObject({ status: 'stopped', candidate: 'a1' });
    }
  });

  test('retry rebuilds an approved ticket with fresh budgets and why it blocked', () => {
    const blocked = at('blocked', { repairs: 2, failures: 3, reason: 'tests fail' });
    const approved = { ...blocked, approvedHash: approvalHash(blocked) };
    expect(transition(approved, { kind: 'retry' }, NOW)).toMatchObject({ status: 'build', repairs: 0, failures: 0, reason: null });
  });

  test('progress clears an earlier failure', () => {
    const events = [
      ['build', { kind: 'built', sha: 'a', base: 'b', summary: '' }],
      ['build', { kind: 'needs_decision', sha: null, base: 'b', question: { text: '?', options: [], recommendation: '' } }],
      ['check', { kind: 'checks_passed' }], ['check', { kind: 'checks_failed', output: 'x' }],
    ] as const;
    events.forEach(([status, event]) => expect(transition(at(status, { failures: 1, reason: 'network' }), event, NOW).reason).toBeNull());
  });

  test('a fresh retry forgets earlier work, so fixed rules on main take effect', () => {
    const blocked = at('blocked', { base: 'b0', candidate: 'a1', feedback: 'x' });
    const approved = { ...blocked, approvedHash: approvalHash(blocked) };
    expect(transition(approved, { kind: 'retry' }, NOW)).toMatchObject({ base: 'b0', candidate: 'a1' });
    expect(transition(approved, { kind: 'retry', fresh: true }, NOW)).toMatchObject({ after: null, base: null, candidate: null, feedback: null });
  });

  test('retry cannot bypass approval', () => {
    expect(() => transition(at('stopped', { approvedHash: 'other text' }), { kind: 'retry' }, NOW)).toThrow(/approv/);
    expect(transition(at('stopped'), { kind: 'retry' }, NOW).status).toBe('draft');
  });

  test('rejects events that do not fit the current state', () => {
    expect(() => transition(at('done'), { kind: 'stop' }, NOW)).toThrow(InvalidTransition);
    expect(() => transition(at('draft'), { kind: 'checks_passed' }, NOW)).toThrow(InvalidTransition);
    expect(() => transition(at('stopped'), { kind: 'built', sha: 'a', base: 'b', summary: '' }, NOW)).toThrow(InvalidTransition);
  });
});
