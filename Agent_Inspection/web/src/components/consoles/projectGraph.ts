/**
 * The "All projects" canvas as a graph: each project is a hub with its tiles as nodes around it, and the projects sit
 * side by side. Pure geometry (no React, no DOM). The layout is derived, never saved, so a project's own canvas keeps
 * the arrangement the operator made there.
 */
import { clampRect, TILE_HEIGHT, TILE_WIDTH, type Point, type Rect } from './canvasLayout.ts';

export interface GraphCluster {
  readonly key: string;
  readonly name: string;
  /** Tile keys in this project, in display order. */
  readonly members: readonly string[];
}

export interface GraphHub {
  readonly key: string;
  readonly name: string;
  readonly count: number;
  readonly center: Point;
  /** Index among the drawn projects, for picking a colour. */
  readonly index: number;
}

export interface GraphEdge {
  readonly key: string;
  readonly from: Point;
  readonly to: Point;
  readonly index: number;
}

export interface ProjectGraph {
  readonly rects: Readonly<Record<string, Rect>>;
  readonly hubs: readonly GraphHub[];
  readonly edges: readonly GraphEdge[];
}

/** Room between neighbouring nodes on one ring. */
const NODE_GAP = 140;
/** Distance from the hub to the first ring, so the hub label never sits under a tile. */
const MIN_RADIUS = 760;
/** More nodes than this go onto another ring further out, so a big project stays compact. */
const RING_CAPACITY = 10;
const RING_STEP = TILE_WIDTH + NODE_GAP;
/** Space between projects. */
const CLUSTER_GAP = 700;

/** The radius at which `count` tiles fit around a circle without touching, a full tile outside the ring within it. */
function ringRadius(count: number, inner: number | undefined): number {
  const fit = count < 2 ? 0 : (TILE_WIDTH + NODE_GAP) / (2 * Math.sin(Math.PI / count));
  return Math.max(inner === undefined ? MIN_RADIUS : inner + RING_STEP, fit);
}

interface LocalCluster {
  readonly cluster: GraphCluster;
  /** Node centres relative to the hub. */
  readonly offsets: readonly Point[];
  readonly halfWidth: number;
  readonly halfHeight: number;
}

/** Puts a project's members on rings around its hub, first one straight above it, going clockwise. */
function layoutCluster(cluster: GraphCluster): LocalCluster {
  const offsets: Point[] = [];
  let radius: number | undefined;
  for (let start = 0, ring = 0; start < cluster.members.length; start += RING_CAPACITY, ring++) {
    const count = Math.min(RING_CAPACITY, cluster.members.length - start);
    radius = ringRadius(count, radius);
    // Each ring is turned half a step so its tiles do not line up behind the inner ring's.
    const turn = ring % 2 === 0 ? 0 : Math.PI / count;
    for (let i = 0; i < count; i++) {
      const angle = -Math.PI / 2 + turn + (2 * Math.PI * i) / count;
      offsets.push({ x: Math.cos(angle) * radius, y: Math.sin(angle) * radius });
    }
  }
  const outer = radius ?? 0;
  return { cluster, offsets, halfWidth: outer + TILE_WIDTH / 2, halfHeight: outer + TILE_HEIGHT / 2 };
}

/**
 * Lays every non-empty project out as a hub with spokes, placed in rows (about as many per row as rows), and centred on
 * the world's origin so the whole graph stays inside the world.
 */
export function projectGraph(clusters: readonly GraphCluster[]): ProjectGraph {
  const laid = clusters.filter((cluster) => cluster.members.length > 0).map(layoutCluster);
  const perRow = Math.max(1, Math.ceil(Math.sqrt(laid.length)));
  const centres: Point[] = [];
  let top = 0;
  let width = 0;
  for (let start = 0; start < laid.length; start += perRow) {
    const row = laid.slice(start, start + perRow);
    const rowHalf = Math.max(...row.map((entry) => entry.halfHeight));
    let left = 0;
    for (const entry of row) {
      centres.push({ x: left + entry.halfWidth, y: top + rowHalf });
      left += entry.halfWidth * 2 + CLUSTER_GAP;
    }
    width = Math.max(width, left - CLUSTER_GAP);
    top += rowHalf * 2 + CLUSTER_GAP;
  }
  const height = Math.max(0, top - CLUSTER_GAP);
  const shift = { x: -width / 2, y: -height / 2 };

  const rects: Record<string, Rect> = {};
  const hubs: GraphHub[] = [];
  const edges: GraphEdge[] = [];
  laid.forEach((entry, index) => {
    const center = { x: centres[index]!.x + shift.x, y: centres[index]!.y + shift.y };
    hubs.push({ key: entry.cluster.key, name: entry.cluster.name, count: entry.cluster.members.length, center, index });
    entry.cluster.members.forEach((member, i) => {
      const offset = entry.offsets[i]!;
      const rect = clampRect({ x: center.x + offset.x - TILE_WIDTH / 2, y: center.y + offset.y - TILE_HEIGHT / 2, width: TILE_WIDTH, height: TILE_HEIGHT });
      rects[member] = rect;
      edges.push({ key: `${entry.cluster.key}>${member}`, from: center, to: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, index });
    });
  });
  return { rects, hubs, edges };
}
