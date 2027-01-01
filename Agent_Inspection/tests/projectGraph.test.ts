import { describe, expect, it } from 'vitest';
import { WORLD_HALF, type Rect } from '../web/src/components/consoles/canvasLayout.ts';
import { projectGraph, type GraphCluster } from '../web/src/components/consoles/projectGraph.ts';

const cluster = (key: string, count: number): GraphCluster =>
  ({ key, name: key.toUpperCase(), members: Array.from({ length: count }, (_, i) => `${key}:${i}`) });

const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const centreOf = (rect: Rect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });

describe('projectGraph', () => {
  it('returns an empty graph when no project has tiles', () => {
    const graph = projectGraph([cluster('a', 0)]);
    expect(graph).toEqual({ rects: {}, hubs: [], edges: [] });
  });

  it('gives each non-empty project one hub and one spoke per tile', () => {
    const graph = projectGraph([cluster('a', 3), cluster('empty', 0), cluster('b', 1)]);
    expect(graph.hubs.map((hub) => [hub.key, hub.name, hub.count])).toEqual([['a', 'A', 3], ['b', 'B', 1]]);
    expect(graph.edges).toHaveLength(4);
    expect(Object.keys(graph.rects).sort()).toEqual(['a:0', 'a:1', 'a:2', 'b:0']);
  });

  it('draws each spoke from its own project hub to the centre of the tile', () => {
    const graph = projectGraph([cluster('a', 2), cluster('b', 2)]);
    for (const edge of graph.edges) {
      const project = edge.key.split('>')[0]!;
      const hub = graph.hubs.find((candidate) => candidate.key === project)!;
      expect(edge.from).toEqual(hub.center);
      expect(edge.to).toEqual(centreOf(graph.rects[edge.key.slice(project.length + 1)]!));
    }
  });

  it('never overlaps tiles, within or across projects, nor puts a tile on a hub', () => {
    const graph = projectGraph([cluster('a', 1), cluster('b', 7), cluster('c', 23), cluster('d', 4)]);
    const rects = Object.values(graph.rects);
    rects.forEach((rect, i) => rects.slice(i + 1).forEach((other) => expect(overlaps(rect, other)).toBe(false)));
    for (const hub of graph.hubs) {
      for (const rect of rects) {
        const inside = hub.center.x > rect.x && hub.center.x < rect.x + rect.width && hub.center.y > rect.y && hub.center.y < rect.y + rect.height;
        expect(inside).toBe(false);
      }
    }
  });

  it('keeps every tile of a project closer to its own hub than to any other hub', () => {
    const graph = projectGraph([cluster('a', 5), cluster('b', 5), cluster('c', 5)]);
    const distance = (p: { x: number; y: number }, q: { x: number; y: number }) => Math.hypot(p.x - q.x, p.y - q.y);
    for (const hub of graph.hubs) {
      const own = Object.entries(graph.rects).filter(([key]) => key.startsWith(`${hub.key}:`));
      for (const [, rect] of own) {
        const nearest = [...graph.hubs].sort((p, q) => distance(p.center, centreOf(rect)) - distance(q.center, centreOf(rect)))[0]!;
        expect(nearest.key).toBe(hub.key);
      }
    }
  });

  it('centres the graph on the origin and stays inside the world', () => {
    const graph = projectGraph([cluster('a', 4), cluster('b', 4)]);
    const rects = Object.values(graph.rects);
    const minX = Math.min(...rects.map((r) => r.x));
    const maxX = Math.max(...rects.map((r) => r.x + r.width));
    expect(Math.abs(minX + maxX)).toBeLessThan(1);
    for (const rect of rects) {
      expect(rect.x).toBeGreaterThanOrEqual(-WORLD_HALF);
      expect(rect.x + rect.width).toBeLessThanOrEqual(WORLD_HALF);
    }
  });

  it('is deterministic, so the overview does not jump between renders', () => {
    const input = [cluster('a', 3), cluster('b', 2)];
    expect(projectGraph(input)).toEqual(projectGraph(input));
  });
});
