import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRegistry } from '../daemon/domain/registry.ts';
import { coalesceLatest } from '../daemon/api/coalesce.ts';
import { SessionHistory } from '../daemon/sessions/history.ts';
import type { TowerStore } from '../daemon/store/db.ts';
import { MAX_EVENT_BATCH, NO_EVENTS, appendEvent, eventsFor, stableAgents } from '../web/src/towerFeed.ts';
import { makeAgent } from './helpers.ts';

describe('AgentRegistry with many agents', () => {
  it('does not emit when an upsert carries the same agent again', () => {
    // Arrange
    const registry = new AgentRegistry();
    const onAgents = vi.fn();
    registry.on('agents', onAgents);

    // Act
    registry.upsert('managed', makeAgent({ status: 'busy' }));
    registry.upsert('managed', makeAgent({ status: 'busy' }));
    registry.upsert('managed', makeAgent({ status: 'idle' }));

    // Assert
    expect(onAgents).toHaveBeenCalledTimes(2);
    expect(registry.get(makeAgent().id)?.status).toBe('idle');
  });

  it('rebuilds the cached list after every kind of change', () => {
    // Arrange
    const registry = new AgentRegistry();
    const id = makeAgent().id;
    registry.upsert('managed', makeAgent({ name: 'one' }));
    expect(registry.get(id)?.name).toBe('one');

    // Act + Assert: overrides, drops and source replacements each invalidate the cache.
    registry.setOverride(id, { name: 'renamed' });
    expect(registry.get(id)?.name).toBe('renamed');
    registry.drop('managed', id);
    expect(registry.get(id)).toBeUndefined();
    registry.replaceSource('observed', [makeAgent({ name: 'back' })]);
    expect(registry.findBySessionId(makeAgent().sessionId!)?.name).toBe('renamed');
  });

  it('hands callers a copy they can change without corrupting the registry', () => {
    const registry = new AgentRegistry();
    registry.upsert('managed', makeAgent());
    registry.list().pop();
    expect(registry.list()).toHaveLength(1);
  });
});

describe('coalesceLatest', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends the first value at once and collapses a burst into one trailing call with the newest value', () => {
    // Arrange
    const run = vi.fn();
    const feed = coalesceLatest<number>(run, 150);

    // Act
    for (let value = 1; value <= 50; value += 1) feed.push(value);

    // Assert
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenLastCalledWith(1);
    vi.advanceTimersByTime(150);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith(50);
    vi.advanceTimersByTime(1000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('runs immediately again once a quiet window has passed', () => {
    const run = vi.fn();
    const feed = coalesceLatest<string>(run, 150);
    feed.push('a');
    vi.advanceTimersByTime(300);
    feed.push('b');
    expect(run.mock.calls).toEqual([['a'], ['b']]);
  });

  it('drops a waiting value when cancelled', () => {
    const run = vi.fn();
    const feed = coalesceLatest<string>(run, 150);
    feed.push('a');
    feed.push('b');
    feed.cancel();
    vi.advanceTimersByTime(1000);
    expect(run.mock.calls).toEqual([['a']]);
  });
});

describe('SessionHistory', () => {
  it('writes a record only when the agent actually changed', () => {
    // Arrange
    const saveRecord = vi.fn();
    const store = { loadRecords: () => [], saveRecord } as unknown as TowerStore;
    const history = new SessionHistory(store);
    const agent = makeAgent({ lastEventAt: 1000 });

    // Act
    history.sync([agent], () => undefined);
    history.sync([agent], () => undefined);
    history.sync([{ ...agent, lastEventAt: 2000 }], () => undefined);

    // Assert
    expect(saveRecord).toHaveBeenCalledTimes(2);
  });
});

describe('tower feed helpers', () => {
  it('keeps unchanged agent objects and the same array when nothing changed', () => {
    // Arrange
    const first = makeAgent({ id: 'a', name: 'A' });
    const second = makeAgent({ id: 'b', name: 'B', sessionId: 'sb' });
    const previous = [first, second];

    // Act
    const same = stableAgents(previous, [{ ...first }, { ...second }]);
    const changed = stableAgents(previous, [{ ...first }, { ...second, status: 'idle' as const }]);

    // Assert
    expect(same).toBe(previous);
    expect(changed).not.toBe(previous);
    expect(changed[0]).toBe(first);
    expect(changed[1]).not.toBe(second);
  });

  it('notices reordering and removed agents', () => {
    const first = makeAgent({ id: 'a' });
    const second = makeAgent({ id: 'b', sessionId: 'sb' });
    expect(stableAgents([first, second], [second, first])).toEqual([second, first]);
    expect(stableAgents([first, second], [first])).toEqual([first]);
  });

  it('bounds the event batch and filters it per agent', () => {
    // Arrange
    let batch = NO_EVENTS;

    // Act
    for (let ts = 0; ts < MAX_EVENT_BATCH + 10; ts += 1) {
      batch = appendEvent(batch, { agentId: ts % 2 === 0 ? 'a' : 'b', ts, kind: 'tool_call', summary: `step ${ts}` });
    }

    // Assert
    expect(batch).toHaveLength(MAX_EVENT_BATCH);
    expect(batch[0].ts).toBe(10);
    expect(eventsFor(batch, 'a').every((event) => event.agentId === 'a')).toBe(true);
    expect(eventsFor(batch, 'nobody')).toBe(NO_EVENTS);
  });
});
