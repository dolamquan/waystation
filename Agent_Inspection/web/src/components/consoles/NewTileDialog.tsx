import type { ConsoleKind } from '../../api.ts';
import { Modal } from '../Modal.tsx';
import { TileChooser, type OpenConsoleOptions } from './TileChooser.tsx';
import './canvasTiles.css';

interface NewTileDialogProps {
  readonly defaultCwd: string;
  /** Throws with the daemon's reason when the console cannot be opened; the chooser shows it. */
  readonly onOpenConsole: (kind: ConsoleKind, cwd: string, name?: string, options?: OpenConsoleOptions) => Promise<unknown>;
  /** Makes a blank tile on the canvas instead, for the kinds that only live there. */
  readonly onUseCanvas: () => void;
  readonly onClose: () => void;
}

/** New tile from Tiles or Focus: starts a session without leaving the layout you are in. */
export function NewTileDialog({ defaultCwd, onOpenConsole, onUseCanvas, onClose }: NewTileDialogProps) {
  const openAndClose = async (...request: Parameters<NewTileDialogProps['onOpenConsole']>): Promise<boolean> => {
    await onOpenConsole(...request);
    onClose();
    return true;
  };
  return <Modal title="New tile" onClose={onClose} className="new-tile-modal">
    <TileChooser defaultCwd={defaultCwd} onOpenConsole={openAndClose} />
    <p className="tile-note">Browser, file, worktree and orchestrator tiles live on the canvas.{' '}
      <button type="button" className="new-tile-canvas" onClick={onUseCanvas}>Open the canvas</button>
    </p>
  </Modal>;
}
