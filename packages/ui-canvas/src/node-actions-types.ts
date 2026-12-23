/**
 * The node context menu's vocabulary, shared by the menu component, the rename editor and
 * the canvas that wires them.
 *
 * These are *intents*, not mutations. The canvas component expresses what the operator
 * asked for; the shell (WP-INT) turns a `NodeAction` into the frozen `node-actions.ts`
 * builders and lands it. Keeping the two apart is what lets this package ship the whole
 * menu before any write path exists.
 */

/** Everything the context menu and the rename editor can ask the shell to do. */
export type NodeAction =
  | { kind: 'runNode'; nodeId: string }
  | { kind: 'rerunDownstream'; nodeId: string }
  | { kind: 'rename'; nodeId: string; label: string }
  | { kind: 'copy'; nodeId: string }
  | { kind: 'delete'; nodeId: string }
  | { kind: 'toggleApproval'; nodeId: string; next: boolean }
  | { kind: 'toggleDeliverable'; nodeId: string; next: boolean }
  /** Open (or focus) the single-step AI edit drawer for this step (Issue #82). */
  | { kind: 'openAgent'; nodeId: string };

/**
 * The slice of a graph node the menu needs to decide which items to show.
 *
 * Deliberately narrower than `GraphNode`: the menu must not reach into execution definitions
 * or budgets, only into what changes the list of actions. A step never carries the artifact
 * flags; an artifact carries them plus the fact of whether anything produces it (an entry
 * artifact has no run semantics to offer).
 */
export interface NodeMenuNode {
  id: string;
  nodeType: 'artifact' | 'step';
  label: string;
  requiresApproval?: boolean;
  deliverable?: boolean;
  /** The step whose output feeds this artifact; absent for an entry artifact. */
  producerStepId?: string;
  /** An artifact nothing feeds — the run starts here, so run-type items do not apply. */
  isEntry?: boolean;
}
