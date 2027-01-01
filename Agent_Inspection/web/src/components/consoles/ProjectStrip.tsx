import { useId, type KeyboardEvent } from 'react';
import { Icon } from '../Icon.tsx';
import { WorkspaceMenu } from '../OfficeTabs.tsx';
import type { OpenFolderMode } from '../OpenFolderDialog.tsx';
import type { StationOffice } from '../../stationOffices.ts';
import { ALL_PROJECTS, type BoardFolder } from './boardFolders.ts';
import './projectStrip.css';

export { ALL_PROJECTS };

/** Opening, closing and reopening projects: the same actions as the agent overview's workspace tabs. */
export interface ProjectStripActions {
  /** Workspaces the person closed, offered again in the Workspaces menu. */
  readonly closed: readonly StationOffice[];
  /** Closes workspaces and stops everything running in them, asking first. */
  readonly onClose: (keys: readonly string[]) => void;
  readonly onReopen: (key: string) => void;
  /** Opens or creates a project folder; left out while the daemon is unreachable. */
  readonly onOpenFolder?: (mode: OpenFolderMode) => void;
}

export interface ProjectStripProps {
  readonly folders: readonly BoardFolder[];
  readonly total: number;
  /** ALL_PROJECTS or a folder key. */
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** Shown beside the strip, e.g. why "All projects" is not selectable on the canvas. */
  readonly hint?: string;
  readonly actions?: ProjectStripActions;
}

interface StripTab {
  readonly key: string;
  readonly name: string;
  readonly count: number;
  readonly needsYou: number;
  readonly path?: string;
}

/** One chip per workspace, like the overview's office tabs, plus "All projects". Arrow keys move between chips; Delete closes one. */
export function ProjectStrip({ folders, total, value, onChange, hint, actions }: ProjectStripProps) {
  const id = useId();
  const tabs: readonly StripTab[] = [{ key: ALL_PROJECTS, name: 'All projects', count: total, needsYou: 0 },
    ...folders.map((folder) => ({ key: folder.key, name: folder.name, count: folder.items.length, needsYou: folder.needsYou, path: folder.path }))];
  const idleKeys = folders.filter((folder) => folder.items.length === 0).map((folder) => folder.key);
  const closeTab = (index: number) => {
    const tab = tabs[index];
    if (!actions || !tab || tab.key === ALL_PROJECTS) return;
    actions.onClose([tab.key]);
    document.getElementById(`${id}-${Math.max(0, index - 1)}`)?.focus();
  };
  const onKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === 'Delete') { event.preventDefault(); closeTab(index); return; }
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
      : event.key === 'ArrowRight' ? (index + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : undefined;
    if (next === undefined) return;
    event.preventDefault();
    onChange(tabs[next]!.key);
    document.getElementById(`${id}-${next}`)?.focus();
  };
  return <div className="project-strip">
    <div className="project-tabs" role="tablist" aria-label="Projects">
      {tabs.map((tab, index) => {
        const on = tab.key === value;
        const closable = Boolean(actions) && tab.key !== ALL_PROJECTS;
        return <span key={tab.key} role="presentation" className={`project-tab-wrap${on ? ' project-tab-on' : ''}${closable ? ' project-tab-closable' : ''}`}>
          <button id={`${id}-${index}`} role="tab" type="button" className="project-tab" aria-selected={on}
            aria-keyshortcuts={closable ? 'Delete' : undefined} tabIndex={on ? 0 : -1}
            title={closable ? `${tab.path ?? tab.name} · Delete closes this project` : tab.path ?? tab.name}
            onClick={() => onChange(tab.key)} onKeyDown={(event) => onKey(event, index)}>
            <Icon name="folder" size={13} />
            <span className="project-tab-name">{tab.name}</span>
            <span className="project-tab-count" aria-label={`${tab.count} sessions`}>{tab.count}</span>
            {tab.needsYou > 0 && <span className="project-tab-needs" title={`${tab.needsYou} need you`}>{tab.needsYou} needs you</span>}
          </button>
          {closable && <button type="button" className="project-tab-close" tabIndex={-1} aria-label={`Close ${tab.name} project`}
            title="Close project and stop everything running in it. Nothing on disk changes." onClick={() => closeTab(index)}><Icon name="close" size={11} /></button>}
        </span>;
      })}
    </div>
    {actions && <WorkspaceMenu closed={actions.closed} idleOpenKeys={idleKeys} onOpen={(key) => { actions.onReopen(key); onChange(key); }}
      onCloseIdle={() => actions.onClose(idleKeys)} onOpenFolder={actions.onOpenFolder} />}
    {hint && <span className="project-hint" role="status">{hint}</span>}
  </div>;
}
