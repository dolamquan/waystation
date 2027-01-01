/* The board's browser side of the planning sketch: the model lives in shared/sketch.ts (the daemon and agents use it too). */
import { emptyPlanning, parsePlanning, type PlanningDocument } from '../../../../shared/sketch.ts';
export * from '../../../../shared/sketch.ts';

export const PLANNING_KEY = 'waystation-planning-v1:';

/** A smooth path through the points: each sample bends the line toward the next, so pen strokes don't look faceted. */
export function inkPath(points: readonly { readonly x: number; readonly y: number }[]): string {
  if (!points.length) return '';
  const [first] = points;
  if (points.length < 3) return points.map((point, index) => `${index ? 'L' : 'M'}${point.x} ${point.y}`).join(' ');
  let path = `M${first!.x} ${first!.y}`;
  for (let index = 1; index < points.length - 1; index += 1) {
    const point = points[index]!, next = points[index + 1]!;
    path += ` Q${point.x} ${point.y} ${(point.x + next.x) / 2} ${(point.y + next.y) / 2}`;
  }
  const last = points.at(-1)!;
  return `${path} L${last.x} ${last.y}`;
}


export function loadPlanning(project: string): PlanningDocument {
  return readPlanning(project).doc;
}

export function readPlanning(project: string): { doc: PlanningDocument; unreadable?: string } {
  let raw: string | null;
  try { raw = localStorage.getItem(PLANNING_KEY + project); } catch { return { doc: emptyPlanning() }; }
  if (!raw) return { doc: emptyPlanning() };
  try { return { doc: parsePlanning(JSON.parse(raw)) }; }
  catch { return { doc: emptyPlanning(), unreadable: raw }; }
}

/** Keep a project's planning space reachable after its last live agent exits. */
export function savedPlanningProjects(): readonly string[] {
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(PLANNING_KEY))
      .map((key) => key.slice(PLANNING_KEY.length)).filter((key) => key && key !== 'all' && key.length < 2048).slice(0, 64);
  } catch { return []; }
}

