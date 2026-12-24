import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BlackboardSnapshot,
  CanvasPositions,
  GraphIR,
  SaveWorkbenchResponse,
  WorkbenchState,
} from '@secondloop/core';
import { ApiRequestError } from './http-error.js';

/**
 * The editable draft: graph, blackboard and card positions.
 *
 * Deliberately not the owner of `revision`. The revision advances only when a write
 * lands, and every write path already funnels through the preview state machine
 * (`preview-state.ts`), so having a second copy here would mean two numbers to keep in
 * step and a class of bug where they disagree after a 409. This hook stores the document;
 * the caller passes the revision in and gets the new one back.
 *
 * Graph and positions are separate state on purpose: dragging a card is a layout
 * gesture, and folding it into the graph would make every drag look like a graph edit to
 * anything that depends on `graph` identity.
 */

export interface WorkbenchApi {
  load(): Promise<WorkbenchState>;
  save(request: {
    graph: GraphIR;
    blackboard: BlackboardSnapshot;
    positions: CanvasPositions;
    baseRevision: number;
    /** `false` for a layout-only flush, so a card drag does not enter the undo stack. */
    pushUndo?: boolean;
  }): Promise<SaveWorkbenchResponse>;
}

export interface WorkbenchDraftState {
  graph: GraphIR | null;
  blackboard: BlackboardSnapshot | null;
  positions: CanvasPositions;
  loading: boolean;
  /** `true` once the draft has edits the server has not acknowledged. */
  dirty: boolean;
  /** The workspace has no draft yet, so the shell offers a starting graph. */
  missing: boolean;
  error: string | null;
  /** The revision the server handed out on load; the caller seeds its machine with it. */
  loadedRevision: number;
  /**
   * Whether the server has an undo step for this draft.
   *
   * It lives here rather than only in the preview machine because a reload — after a 409,
   * say — replaces the draft without any batch having been applied, and the toolbar's Undo
   * button has to describe the *server's* stack, not the client's memory of it.
   */
  canUndo: boolean;
  /**
   * Whether the server has a redo step for this draft.
   *
   * Like `canUndo`, this describes the *server's* cursor rather than the client's memory:
   * a reload can reveal a stack the client did not itself move.
   */
  canRedo: boolean;
  setGraph(graph: GraphIR): void;
  setBlackboard(blackboard: BlackboardSnapshot): void;
  setPositions(positions: CanvasPositions): void;
  /** Replaces the document with what a write returned. */
  replace(
    graph: GraphIR,
    blackboard: BlackboardSnapshot,
    canUndo: boolean,
    canRedo: boolean,
    nextPositions?: CanvasPositions,
  ): void;
  save(baseRevision: number, pushUndo?: boolean): Promise<SaveWorkbenchResponse>;
  /**
   * Reloads the draft and returns what it found.
   *
   * It returns the state rather than only setting it because every caller that reloads does
   * so to *recover* — after a 409, the client has to seed its revision from the newer
   * server value in the same tick. Reading `loadedRevision` off this hook after awaiting
   * would hand back the value from the render before the reload, which is exactly the stale
   * revision that caused the conflict.
   */
  reload(options?: { silent?: boolean }): Promise<WorkbenchState>;
}

export function useWorkbench(api: WorkbenchApi): WorkbenchDraftState {
  const [graph, setGraphState] = useState<GraphIR | null>(null);
  const [blackboard, setBlackboardState] = useState<BlackboardSnapshot | null>(null);
  const [positions, setPositionsState] = useState<CanvasPositions>({});
  const [loading, setLoading] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedRevision, setLoadedRevision] = useState(0);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  // `save` is invoked from a button handler; reading through a ref keeps it from
  // capturing a draft from a previous render.
  const draftRef = useRef({ graph, blackboard, positions });
  draftRef.current = { graph, blackboard, positions };

  const load = useCallback(async (options?: { silent?: boolean }): Promise<WorkbenchState> => {
    const silent = options?.silent === true;
    // A background reload (e.g. after a single-step fix applied/restored) must not flip the
    // shell into its initial full-screen spinner: that early return unmounts open drawers and
    // loses their applied-result state. Only the first load / workflow switch shows the spinner.
    if (!silent) setLoading(true);
    setError(null);
    try {
      const state = await api.load();
      setGraphState(state.graph);
      setBlackboardState(state.blackboard);
      setPositionsState(state.positions);
      setLoadedRevision(state.revision);
      setCanUndo(state.canUndo);
      setCanRedo(state.canRedo);
      setDirty(false);
      setMissing(false);
      return state;
    } catch (loadError) {
      // A 404 is not a broken server: this workspace has never been saved, and the
      // shell's job is to offer a starting graph rather than a dead end.
      if (loadError instanceof ApiRequestError && loadError.status === 404) {
        setMissing(true);
        setError(null);
        throw loadError;
      }
      setError(loadError instanceof Error ? loadError.message : String(loadError));
      throw loadError;
    } finally {
      if (!silent) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    // A workspace with no draft is an expected state, not a failure: the shell renders the
    // bootstrap prompt from `missing`, so the rejection is already accounted for.
    load().catch(() => undefined);
  }, [load]);

  const setGraph = useCallback((next: GraphIR) => {
    setGraphState(next);
    setDirty(true);
  }, []);

  const setBlackboard = useCallback((next: BlackboardSnapshot) => {
    setBlackboardState(next);
    setDirty(true);
  }, []);

  const setPositions = useCallback((next: CanvasPositions) => {
    setPositionsState(next);
    setDirty(true);
  }, []);

  const replace = useCallback(
    (
      nextGraph: GraphIR,
      nextBlackboard: BlackboardSnapshot,
      nextCanUndo: boolean,
      nextCanRedo: boolean,
      /**
       * Positions to adopt alongside the new graph. A just-created node has no layout slot
       * yet, so the shell passes where the operator dropped it; without this the card would
       * jump to a fallback position the first time the canvas re-reads props.
       */
      nextPositions?: CanvasPositions,
    ) => {
      setGraphState(nextGraph);
      setBlackboardState(nextBlackboard);
      setCanUndo(nextCanUndo);
      setCanRedo(nextCanRedo);
      if (nextPositions !== undefined) setPositionsState(nextPositions);
      setDirty(false);
    },
    [],
  );

  const save = useCallback(
    async (baseRevision: number, pushUndo = true): Promise<SaveWorkbenchResponse> => {
      const draft = draftRef.current;
      if (draft.graph === null || draft.blackboard === null) {
        throw new Error('the draft has not loaded yet');
      }
      const result = await api.save({
        graph: draft.graph,
        blackboard: draft.blackboard,
        positions: draft.positions,
        baseRevision,
        ...(pushUndo ? {} : { pushUndo: false }),
      });
      // Only the document that was actually sent is now saved; edits made while the
      // request was in flight are still unsaved, so the dirty flag has to survive them.
      const sent = draft;
      const current = draftRef.current;
      if (current.graph === sent.graph && current.positions === sent.positions) {
        setBlackboardState(result.blackboard);
        setDirty(false);
      }
      return result;
    },
    [api],
  );

  return {
    graph,
    blackboard,
    positions,
    loading,
    dirty,
    missing,
    error,
    loadedRevision,
    canUndo,
    canRedo,
    setGraph,
    setBlackboard,
    setPositions,
    replace,
    save,
    reload: load,
  };
}
