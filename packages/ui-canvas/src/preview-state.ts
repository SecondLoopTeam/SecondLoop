import type {
  GraphDiff,
  GraphIssue,
  GraphMutation,
  TypeDiagnostic,
} from '@secondloop/core';

/**
 * The preview-then-apply state machine for draft edits.
 *
 * Every path that proposes a change — the agent, a type edit, a linking repair — runs the
 * same three steps: dry-run it, show the diff, then apply with the revision the preview was
 * computed against. Two invariants make that honest, and both live here rather than in a
 * component:
 *
 * 1. A preview never moves `revision`. If it did, cancelling would leave the client
 *    believing it had saved something, and the next real edit would 409 against itself.
 * 2. Applying is only legal from a preview whose `baseRevision` still matches. A 409 comes
 *    back as `conflicted`, which keeps the newer server revision and drops the preview
 *    rather than silently re-applying a change against a graph it was not computed for.
 */

export interface PendingPreview {
  /** The revision the preview was computed against; the apply must carry it. */
  baseRevision: number;
  mutations: readonly GraphMutation[];
  diff: GraphDiff;
  diagnostics: readonly TypeDiagnostic[];
  issues: readonly string[];
  /** What the change is, for the undo stack and the panel header. */
  label: string;
  /** The agent's own words, when the preview came from one. */
  summary?: string;
  /** Damage the agent found but was not allowed to fix. */
  conflicts: readonly string[];
  /** Structured structural issues from the dry run, for plain-Chinese rendering. */
  graphIssues?: readonly GraphIssue[];
  /** The agent proposal (tool-call id) this preview came from, when there is one. */
  proposalId?: string;
}

export interface PreviewState {
  /** Server-committed revision. Advanced only by a response that wrote something. */
  revision: number;
  canUndo: boolean;
  /** Whether the server's undo cursor can step forward onto an undone change. */
  canRedo: boolean;
  /** The proposal on screen. Non-null means "apply or cancel is waiting for a click". */
  preview: PendingPreview | null;
  /** The diff to keep highlighted after the preview closes (applied or undone). */
  lastDiff: GraphDiff | null;
  status: 'idle' | 'previewing' | 'applying';
  error: string | null;
  /** A stale `baseRevision` came back as 409; the newer revision is already adopted. */
  conflict: string | null;
}

export type PreviewAction =
  | { type: 'reset'; revision: number; canUndo: boolean; canRedo: boolean }
  | { type: 'previewStarted' }
  | { type: 'previewReady'; preview: PendingPreview }
  | { type: 'previewFailed'; error: string }
  | { type: 'applyStarted' }
  | { type: 'applied'; revision: number; canUndo: boolean; canRedo: boolean; diff: GraphDiff }
  | { type: 'applyFailed'; error: string }
  | { type: 'cancelled' }
  | { type: 'undone'; revision: number; canUndo: boolean; canRedo: boolean; diff: GraphDiff }
  | { type: 'conflicted'; revision: number; error: string; canUndo?: boolean; canRedo?: boolean }
  | { type: 'clearConflict' }
  | { type: 'dismissDiff' };

export function initialPreviewState(
  revision: number,
  canUndo: boolean,
  canRedo: boolean,
): PreviewState {
  return {
    revision,
    canUndo,
    canRedo,
    preview: null,
    lastDiff: null,
    status: 'idle',
    error: null,
    conflict: null,
  };
}

export function previewReducer(state: PreviewState, action: PreviewAction): PreviewState {
  switch (action.type) {
    case 'reset':
      return { ...initialPreviewState(action.revision, action.canUndo, action.canRedo) };

    case 'previewStarted':
      return { ...state, status: 'previewing', error: null, conflict: null };

    case 'previewReady':
      return {
        ...state,
        status: 'idle',
        error: null,
        // The revision is deliberately untouched: a dry run writes nothing.
        preview: action.preview,
      };

    case 'previewFailed':
      return { ...state, status: 'idle', error: action.error, preview: null };

    case 'applyStarted':
      return { ...state, status: 'applying', error: null };

    case 'applied':
      // Applying lands the change and clears the canvas highlight in the same beat: a diff
      // outline that lingers after the draft already contains it would look like a pending
      // proposal rather than a completed edit.
      return {
        ...state,
        status: 'idle',
        revision: action.revision,
        canUndo: action.canUndo,
        canRedo: action.canRedo,
        preview: null,
        lastDiff: null,
        error: null,
        conflict: null,
      };

    case 'applyFailed':
      // The preview survives: a transient failure must not make the operator rebuild the
      // proposal, and nothing was written, so the revision is still valid for a retry.
      return { ...state, status: 'idle', error: action.error };

    case 'cancelled':
      return { ...state, status: 'idle', preview: null, error: null };

    case 'undone':
      return {
        ...state,
        status: 'idle',
        revision: action.revision,
        canUndo: action.canUndo,
        canRedo: action.canRedo,
        preview: null,
        lastDiff: action.diff,
        error: null,
        conflict: null,
      };

    case 'conflicted':
      return {
        ...state,
        status: 'idle',
        revision: action.revision,
        // The reload that accompanies a conflict can also reveal a different undo stack
        // (another tab may have added or consumed a step), so it is carried when known.
        ...(action.canUndo === undefined ? {} : { canUndo: action.canUndo }),
        ...(action.canRedo === undefined ? {} : { canRedo: action.canRedo }),
        preview: null,
        error: null,
        conflict: action.error,
      };

    case 'dismissDiff':
      return { ...state, lastDiff: null };

    case 'clearConflict':
      // The conflict banner is informational; dismissing it must not touch the draft,
      // the preview, or the revision the operator is about to retry from.
      return { ...state, conflict: null };
  }
}

/** Whether the apply button may be clicked: there is a preview and nothing is in flight. */
export function canApply(state: PreviewState): boolean {
  return state.preview !== null && state.status === 'idle';
}

/** Whether the revision the preview was built on is still the one the server holds. */
export function previewIsCurrent(state: PreviewState): boolean {
  return state.preview !== null && state.preview.baseRevision === state.revision;
}
