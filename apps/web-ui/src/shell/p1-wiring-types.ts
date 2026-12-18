import type { NodeAction, NodeMenuNode } from '@secondloop/ui-canvas';

/**
 * The P1 experience layer's frozen contracts, kept in step with the components that now
 * exist.
 *
 * These started life as placeholders so the three P1 work packages (A: command palette,
 * B: run data panel / history, C: node context menu) and the integration cut-over (INT)
 * could agree on props before any component was written. Now that the components ship, the
 * two palette/panel prop types are re-exported straight from their components so this file
 * can never drift from the real `props`. The two remaining shapes (the node context menu,
 * which lives in `@secondloop/ui-canvas`, and the canvas-level callbacks) mirror their
 * sources exactly.
 *
 * Nothing imports this module today; it is kept (not deleted) so an out-of-tree importer
 * does not break.
 */

export type { PaletteCommand } from './command-filter.js';
export type { CommandPaletteProps } from './CommandPalette.js';
export type { RunDataPanelProps } from './RunDataPanel.js';

/** Mirrors `NodeContextMenuProps` in `packages/ui-canvas/src/NodeContextMenu.tsx`. */
export interface NodeContextMenuProps {
  /** Where the menu should appear, in viewport pixels. */
  x: number;
  y: number;
  node: NodeMenuNode;
  onAction(action: NodeAction): void;
  onClose(): void;
  onRequestRename?(nodeId: string): void;
}

/** The canvas-level callbacks the shell passes down for the P1 gestures. */
export interface CanvasP1Callbacks {
  onRejectConnection?(message: string): void;
  onNodeAction?(action: NodeAction): void;
  onDisconnectEdge?(edgeId: string): void;
  renameRequest?: { nodeId: string; nonce: number };
}
