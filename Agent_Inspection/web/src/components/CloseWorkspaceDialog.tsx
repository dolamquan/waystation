import { runningConsoles, type WorkspaceShutdown } from '../closeWorkspaces.ts';
import { Confirm } from './Modal.tsx';

interface CloseWorkspaceDialogProps {
  readonly plan: WorkspaceShutdown;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}

const namesOf = (entries: readonly { readonly name: string }[]): string => entries.map((entry) => entry.name).join(', ');

/** Asks before closing workspaces that still have something running, naming everything that ends. */
export function CloseWorkspaceDialog({ plan, onConfirm, onClose }: CloseWorkspaceDialogProps) {
  const consoles = runningConsoles(plan);
  const title = plan.names.length === 1 ? `Close ${plan.names[0]}?` : `Close ${plan.names.length} workspaces?`;
  const stopsSomething = plan.teams.length + plan.agents.length + consoles.length > 0;
  const body = <>
    {stopsSomething && <p>This stops everything running here, including any work in progress. Files on disk are not changed.</p>}
    <ul>
      {plan.agents.length > 0 && <li><strong>Agents:</strong> {namesOf(plan.agents)}</li>}
      {consoles.length > 0 && <li><strong>Consoles:</strong> {namesOf(consoles)}</li>}
      {plan.teams.length > 0 && <li><strong>Teams (disbanded; branches and worktrees are kept):</strong> {namesOf(plan.teams)}</li>}
    </ul>
    {plan.blocked.length > 0 && <p>Waystation cannot stop these, so they keep running: {namesOf(plan.blocked)}.</p>}
  </>;
  return <Confirm title={title} danger={stopsSomething} confirmLabel={stopsSomething ? 'Close and stop all' : 'Close workspace'}
    onConfirm={onConfirm} onClose={onClose} body={body} />;
}
