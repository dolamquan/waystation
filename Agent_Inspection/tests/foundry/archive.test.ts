import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { foundryRoutes } from '../../daemon/api/routes/foundry.ts';
import { MAX_SHOWN, dashboard, split } from '../../daemon/foundry/archive.ts';
import { foundryBoard, foundryTicket, type FoundryBoard } from '../../daemon/foundry/board.ts';
import { actOnTicket, archiveFinished } from '../../daemon/foundry/control.ts';
import { approvalHash } from '../../daemon/foundry/pipeline.ts';
import { Store } from '../../daemon/foundry/store.ts';
import { tempDir } from './helpers.ts';

const NOW = 1_000;
const input = { repo: 'me/pilot', title: 'Add b', body: 'Add b.txt', acceptance: ['b.txt exists'] };

function setUp() {
  const home = tempDir();
  writeFileSync(join(home, 'config.yml'), 'repos:\n  - { name: me/pilot, remote: /nowhere, publish: branch }\n');
  const store = new Store(join(home, 'foundry.db'));
  const add = (): number => store.addTicket(input, 1).id;
  const stopped = (at = 2): number => { const id = add(); store.applyEvent(id, { kind: 'stop' }, at); return id; };
  /** Finished, judged, and waiting for the owner to decide about merging. */
  const finished = (): number => {
    const id = add();
    const sha = `sha${id}`;
    store.applyEvent(id, { kind: 'approve', hash: approvalHash(input) }, 2);
    store.applyEvent(id, { kind: 'built', sha, base: 'b', summary: '' }, 2);
    store.applyEvent(id, { kind: 'checks_passed' }, 2);
    store.applyEvent(id, { kind: 'reviewed', review: { by: 'claude', sha, summary: '', findings: [], risk: '' } }, 2);
    store.applyEvent(id, { kind: 'published', url: 'x' }, 2);
    store.saveAssessment(store.ticket(id), [], 3);
    return id;
  };
  const view = () => dashboard(foundryBoard(home, NOW));
  const ids = (): number[] => view().tickets.map(card => card.id);
  return { home, store, add, stopped, finished, view, ids };
}

describe('the archive', () => {
  test('takes a finished ticket off the dashboard, keeps everything about it, and gives it back', () => {
    const { home, stopped, view, ids } = setUp();
    const id = stopped();
    actOnTicket(home, id, { action: 'archive' }, NOW);
    expect(view()).toMatchObject({ tickets: [], recent: [], hidden: 1 });
    expect(foundryTicket(home, id).history.map(entry => entry.kind)).toEqual(['added', 'stop']);
    // The phone's summary and lookups still see it.
    expect(foundryBoard(home, NOW).tickets).toMatchObject([{ id, archived: true }]);
    actOnTicket(home, id, { action: 'unarchive' }, NOW);
    expect(ids()).toEqual([id]);
  });

  test('refuses work that is unfinished or waits for a decision', () => {
    const { home, add, finished } = setUp();
    for (const id of [add(), finished()]) expect(() => actOnTicket(home, id, { action: 'archive' }, NOW)).toThrow(/not finished yet, or still needs a decision/);
    expect(() => actOnTicket(home, 99, { action: 'archive' }, NOW)).toThrow('There is no ticket 99.');
    expect(() => actOnTicket(home, 99, { action: 'unarchive' }, NOW)).toThrow('There is no ticket 99.');
  });

  test('clears everything finished at once and leaves the rest', () => {
    const { home, store, add, stopped, finished, ids } = setUp();
    const [draft, waiting, declined] = [add(), finished(), finished()];
    store.decideMerge(declined, { kind: 'decline', sha: `sha${declined}` }, 4);
    stopped();
    expect(archiveFinished(home, NOW)).toBe(2);
    expect(ids()).toEqual([draft, waiting]);
    expect(archiveFinished(home, NOW)).toBe(0);
  });

  test('brings a ticket back when main breaks after its merge', () => {
    const { home, store, finished, ids } = setUp();
    const id = finished();
    store.decideMerge(id, { kind: 'merge', sha: `sha${id}` }, 4);
    store.applyMerge(store.merge(id)!, { kind: 'merge_ready', mergeSha: 'm' }, 5);
    store.applyMerge(store.merge(id)!, { kind: 'merged', watch: true }, 6);
    actOnTicket(home, id, { action: 'archive' }, 7);
    expect(ids()).toEqual([]);
    store.applyMerge(store.merge(id)!, { kind: 'main_broken', note: 'build fails' }, 8);
    expect(ids()).toEqual([id]);
    // Settled again, but not archived since.
    store.changeRepo('me/pilot', 'carry_on', id);
    expect(ids()).toEqual([id]);
  });

  test('brings a stopped ticket back when it is tried again, also after it stops once more', () => {
    const { home, store, stopped, ids } = setUp();
    const id = stopped();
    actOnTicket(home, id, { action: 'archive' }, 5);
    store.applyEvent(id, { kind: 'retry' }, 6);
    expect(ids()).toEqual([id]);
    store.applyEvent(id, { kind: 'stop' }, 7);
    expect(ids()).toEqual([id]);
  });
});

describe('the limit', () => {
  test('keeps the most recently changed tickets, and never hides unfinished ones', () => {
    const { store, add, stopped, view, ids } = setUp();
    const oldDraft = add();
    const revived = stopped(2);
    const others = Array.from({ length: MAX_SHOWN }, () => stopped(3));
    store.applyEvent(revived, { kind: 'retry' }, 50);
    store.applyEvent(revived, { kind: 'stop' }, 51);
    expect(ids()).toHaveLength(MAX_SHOWN);
    expect(ids()).toEqual([oldDraft, revived, ...others.slice(2)]);
    expect(view().hidden).toBe(2);
    // Putting one away does not bring an older one back.
    store.archive(revived, NOW);
    expect(ids()).toEqual([oldDraft, ...others.slice(2)]);
  });

  test('shows all open work, even when there is more than the limit', () => {
    const card = (id: number, settled: boolean) => ({ id, settled, archived: false, changedAt: id }) as FoundryBoard['tickets'][number];
    const { shown, hidden } = split([...Array.from({ length: MAX_SHOWN + 5 }, (_, index) => card(index + 1, false)), card(500, true)]);
    expect([shown.length, hidden.map(entry => entry.id)]).toEqual([MAX_SHOWN + 5, [500]]);
  });
});

test('the routes list the archive and clear finished work', async () => {
  const { home, add, stopped } = setUp();
  const [draft, id] = [add(), stopped()];
  const audits: string[] = [];
  const call = async (method: string, path: string): Promise<unknown> => {
    const route = foundryRoutes((kind, subject) => audits.push(`${kind} ${subject}`), home).find(entry => entry.method === method && entry.pattern.test(path))!;
    return route.handler({ params: [], body: undefined, req: undefined as never, res: undefined as never });
  };
  expect(await call('GET', '/api/foundry/archive')).toEqual({ tickets: [] });
  expect(await call('POST', '/api/foundry/archive')).toEqual({ ok: true, count: 1 });
  expect(audits).toEqual(['foundry_archive_finished 1']);
  expect(await call('GET', '/api/foundry/archive')).toMatchObject({ tickets: [{ id, archived: true }] });
  expect(await call('GET', '/api/foundry')).toMatchObject({ foundry: { hidden: 1, tickets: [{ id: draft }] } });
});
