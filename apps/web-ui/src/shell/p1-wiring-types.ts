import type { RunView } from '@secondloop/core';
import type { PaletteCommand } from './command-filter.js';

/**
 * The P1 experience layer's frozen contracts.
 *
 * These are types only — no components, no implementation. They exist so the three P1
 * work packages (A: command palette, B: run data panel / history, C: node context menu)
 * and the integration cut-over (INT) all agree on the exact props and callbacks *before*
 * any of them writes a component. A field renamed here must be renamed at every call site;
 * this file is the single source of the shape.
 *
 * No new graph or run semantics live here: it reuses `RunView` and `PaletteCommand` and
 * only describes how the shell wires callbacks into the presentational components.
 */

/** Every callback the command palette needs from the shell. */
export type PaletteCommandHandlers = {
  onRun(): void;
  onStop(): void;
  onTidy(): void;
  onUndo(): void;
  onRedo(): void;
  onFocusNextPending(): void;
  onToggleDataPanel(): void;
  onExportDeliverables(): void;
  onOpenSettings(): void;
  onGotoNode(nodeId: string): void;
  onSwitchWorkflow(graphId: string): void;
  onSelectRun(runId: string): void;
};

export interface CommandPaletteProps {
  open: boolean;
  commands: PaletteCommand[];
  onClose(): void;
  onExecute(id: string): void;
}

export interface RunDataPanelProps {
  open: boolean;
  run: RunView | null;
  onToggle(): void;
  /** Copy user-visible text (a value, a URL) to the clipboard. */
  onCopy(text: string): void;
  /** Jump the canvas focus to a node the panel references. */
  onFocusNode(nodeId: string): void;
  /** Replay this run's inputs into a fresh run. */
  onReplay(): void;
  /**
   * Resolve a preview for one artifact, or `null`/`undefined` when it has none yet.
   *
   * The panel is presentational: the shell (which owns the API client) resolves the
   * preview and hands back a ready-to-render shape.
   */
  resolvePreview(
    artifactId: string,
  ): { url: string; text?: string; media: string } | null | undefined;
}

/** The node context menu, drawn at a client-space anchor. */
export interface NodeContextMenuProps {
  nodeId: string;
  nodeType: 'artifact' | 'step';
  anchor: { x: number; y: number };
  onClose(): void;
  onRunNode(nodeId: string): void;
  onRerunDownstream(nodeId: string): void;
  onRename(nodeId: string): void;
  onCopy(nodeId: string): void;
  onDelete(nodeId: string): void;
  onToggleApproval(nodeId: string, next: boolean): void;
  onToggleDeliverable(nodeId: string, next: boolean): void;
}

/** The canvas-level callbacks the shell passes down for the P1 gestures. */
export interface CanvasP1Callbacks {
  onDisconnectEdge(edgeId: string): void;
  onNodeContextMenu(nodeId: string, client: { x: number; y: number }): void;
}
