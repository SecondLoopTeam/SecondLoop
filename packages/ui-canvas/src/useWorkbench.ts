import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BlackboardSnapshot,
  CanvasPositions,
  GraphIR,
  WorkbenchState,
} from '@secondloop/core';
import { ApiRequestError } from './http-error.js';

/**
 * The editable draft.
 *
 * Graph and positions are kept in separate pieces of state on purpose: dragging a card
 * is a layout gesture, and folding it into the same object as the graph would make
 * every drag look like a graph edit to any effect that depends on `graph` identity.
 *
 * The revision is the save guard. It is only advanced from a server response, never
 * optimistically, so two tabs cannot both believe they are current.
 */

export interface WorkbenchApi {
  load(): Promise<WorkbenchState>;
  save(request: {
    graph: GraphIR;
    blackboard: BlackboardSnapshot;
    positions: CanvasPositions;
    baseRevision?: number;
  }): Promise<{ revision: number; blackboard: BlackboardSnapshot }>;
}

export interface WorkbenchDraft {
  graph: GraphIR | null;
  blackboard: BlackboardSnapshot | null;
  positions: CanvasPositions;
  revision: number;
}

export interface WorkbenchDraftState extends WorkbenchDraft {
  loading: boolean;
  saving: boolean;
  /** `true` once the draft has edits the server has not acknowledged. */
  dirty: boolean;
  /** Save conflict or load failure, phrased for the operator. */
  conflict: string | null;
  error: string | null;
  setGraph(graph: GraphIR): void;
  setBlackboard(blackboard: BlackboardSnapshot): void;
  setPositions(positions: CanvasPositions): void;
  save(): Promise<void>;
  /** Discard local edits and reload from the server. */
  reload(): Promise<void>;
}

export function useWorkbench(api: WorkbenchApi): WorkbenchDraftState {
  const [graph, setGraphState] = useState<GraphIR | null>(null);
  const [blackboard, setBlackboardState] = useState<BlackboardSnapshot | null>(null);
  const [positions, setPositionsState] = useState<CanvasPositions>({});
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The save callback is handed to a button; reading the draft through a ref keeps it
  // from capturing a stale revision and silently overwriting a newer save. Every write
  // path below updates this ref in the same tick as the state it mirrors — a
  // render-time sync effect would be too late for an edit-then-save in one handler.
  const draftRef = useRef({ graph, blackboard, positions, revision });

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setConflict(null);
    try {
      const state = await api.load();
      draftRef.current = {
        graph: state.graph,
        blackboard: state.blackboard,
        positions: state.positions,
        revision: state.revision,
      };
      setGraphState(state.graph);
      setBlackboardState(state.blackboard);
      setPositionsState(state.positions);
      setRevision(state.revision);
      setDirty(false);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const setGraph = useCallback((next: GraphIR) => {
    draftRef.current = { ...draftRef.current, graph: next };
    setGraphState(next);
    setDirty(true);
  }, []);

  const setBlackboard = useCallback((next: BlackboardSnapshot) => {
    draftRef.current = { ...draftRef.current, blackboard: next };
    setBlackboardState(next);
    setDirty(true);
  }, []);

  const setPositions = useCallback((next: CanvasPositions) => {
    draftRef.current = { ...draftRef.current, positions: next };
    setPositionsState(next);
    setDirty(true);
  }, []);

  const save = useCallback(async () => {
    const draft = draftRef.current;
    if (draft.graph === null || draft.blackboard === null) return;

    setSaving(true);
    setError(null);
    try {
      const result = await api.save({
        graph: draft.graph,
        blackboard: draft.blackboard,
        positions: draft.positions,
        baseRevision: draft.revision,
      });
      const current = draftRef.current;
      // The revision advances even if the operator typed during the request: the next
      // save must build on the revision this one produced, or it would 409 against
      // itself. Only the blackboard is taken from the server, since it may have been
      // normalised there.
      draftRef.current = {
        graph: current.graph,
        blackboard: isSameDraft(draft, current) ? result.blackboard : current.blackboard,
        positions: current.positions,
        revision: result.revision,
      };
      setRevision(result.revision);
      if (isSameDraft(draft, current)) setBlackboardState(result.blackboard);
      setConflict(null);
      // Only the draft that was actually sent is now saved. Edits made while the
      // request was in flight are still unsaved, so the dirty flag must survive them.
      setDirty(!isSameDraft(draft, current));
    } catch (saveError) {
      // A 409 is not a failure to report as a broken server: someone else moved the
      // draft, so the only safe recovery is to reload and let the operator re-apply.
      if (saveError instanceof ApiRequestError && saveError.status === 409) {
        setConflict(
          'This draft was saved elsewhere. Reloaded the newer version; re-apply your edits.',
        );
        setDirty(false);
        await load();
      } else {
        setError(saveError instanceof Error ? saveError.message : String(saveError));
      }
    } finally {
      setSaving(false);
    }
  }, [api, load]);

  return {
    graph,
    blackboard,
    positions,
    revision,
    loading,
    saving,
    dirty,
    conflict,
    error,
    setGraph,
    setBlackboard,
    setPositions,
    save,
    reload: load,
  };
}

/**
 * Whether the draft is still the one that was just sent.
 *
 * Identity comparison is exact here: every setter replaces its slice rather than
 * mutating it, so an unchanged draft keeps its object identity and an edited one does
 * not. A value comparison would have to walk the whole graph on every save.
 */
function isSameDraft(
  sent: { graph: GraphIR | null; blackboard: BlackboardSnapshot | null; positions: CanvasPositions },
  current: { graph: GraphIR | null; blackboard: BlackboardSnapshot | null; positions: CanvasPositions },
): boolean {
  return (
    sent.graph === current.graph &&
    sent.blackboard === current.blackboard &&
    sent.positions === current.positions
  );
}
