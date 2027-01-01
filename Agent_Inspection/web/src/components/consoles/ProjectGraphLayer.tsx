import type { CSSProperties } from 'react';
import { worldToScreen, type Viewport } from './canvasLayout.ts';
import { orchestratorTone } from './OrchestratorLinkLayer.tsx';
import type { ProjectGraph } from './projectGraph.ts';
import './projectGraph.css';

/** Hub labels are map labels: readable at any zoom, never as big as a tile title up close. */
const MIN_LABEL_PX = 12;
const MAX_LABEL_PX = 30;
const LABEL_SCALE = 64;

type Props = {
  readonly graph: ProjectGraph;
  readonly viewport: Viewport;
  /** Opens that project's own canvas. */
  readonly onOpenProject?: (key: string) => void;
};

/** The spokes (under the tiles) and a labelled hub per project, for the All projects graph. */
export function ProjectGraphLayer({ graph, viewport, onOpenProject }: Props) {
  const fontSize = Math.max(MIN_LABEL_PX, Math.min(MAX_LABEL_PX, LABEL_SCALE * viewport.zoom));
  return <>
    <svg className="project-graph-edges" aria-hidden="true">
      {graph.edges.map((edge) => {
        const from = worldToScreen(viewport, edge.from);
        const to = worldToScreen(viewport, edge.to);
        return <line key={edge.key} x1={from.x} y1={from.y} x2={to.x} y2={to.y} style={{ color: orchestratorTone(edge.index) }} />;
      })}
    </svg>
    {graph.hubs.map((hub) => {
      const at = worldToScreen(viewport, hub.center);
      const style = { left: at.x, top: at.y, fontSize, '--hub-tone': orchestratorTone(hub.index) } as CSSProperties;
      const label = `${hub.name}, ${hub.count} ${hub.count === 1 ? 'tile' : 'tiles'}`;
      return <button key={hub.key} type="button" className="project-graph-hub" style={style} disabled={!onOpenProject}
        onClick={() => onOpenProject?.(hub.key)} title={`Open ${hub.name}'s canvas`} aria-label={`${label}. Open its canvas.`}>
        <span className="project-graph-dot" aria-hidden="true" />
        <span className="project-graph-name">{hub.name}</span>
        <span className="project-graph-count">{hub.count}</span>
      </button>;
    })}
  </>;
}
