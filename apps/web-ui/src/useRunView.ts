import { useCallback, useEffect, useRef, useState } from 'react';
import type { CanvasStreamEvent, RunView } from '@secondloop/core';
import { getRun } from './api.js';

/**
 * The authoritative run state, refetched when the event log says it may have moved.
 *
 * The stream and `RunView` answer different questions: the stream says what a node is
 * doing right now, the view says what it *is* (state, attempt, artifact, checkpoint).
 * Deriving the second from the first would mean re-implementing the orchestrator in
 * the browser, so the stream only acts as a trigger and the view stays the truth.
 */

/** Events after which a node's `RunNodeView` may have changed. */
const STRUCTURAL_EVENTS: ReadonlySet<string> = new Set<CanvasStreamEvent['kind']>([
  'node_queued',
  'node_started',
  'checkpoint_waiting',
  'artifact_ready',
  'node_failed',
  'node_aborted',
]);

export interface RunViewState {
  run: RunView | null;
  loading: boolean;
  error: string | null;
  /**
   * Refetch and hand back the view that came back.
   *
   * Callers that write to a node and then immediately re-read it (replacing or restoring an
   * artifact) need the *new* view, not the one their closure captured — asking for a preview
   * with the id they still hold fetches the row the write just removed.
   */
  refresh(): Promise<RunView | null>;
}

export function useRunView(
  runId: string | null,
  events: readonly CanvasStreamEvent[],
): RunViewState {
  const [run, setRun] = useState<RunView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  // At most one request in flight and one queued: a burst of node_started events must
  // not turn into a burst of GETs, and the last event in the burst must still be seen.
  const inFlight = useRef(false);
  const queued = useRef(false);
  const nonceRef = useRef(0);
  // Each waiter names the fetch generation it will accept. A waiter that asks while a
  // request is already in flight must not be answered by *that* request: its response
  // describes the run as it was before the write that prompted the refresh.
  const awaiting = useRef<Array<{ resolve: (view: RunView | null) => void; after: number }>>([]);

  const settle = useCallback((generation: number, view: RunView | null) => {
    const keep: typeof awaiting.current = [];
    for (const entry of awaiting.current) {
      if (generation >= entry.after) entry.resolve(view);
      else keep.push(entry);
    }
    awaiting.current = keep;
  }, []);

  const drain = useCallback((view: RunView | null) => {
    const pending = awaiting.current;
    awaiting.current = [];
    for (const entry of pending) entry.resolve(view);
  }, []);

  const refresh = useCallback((): Promise<RunView | null> => {
    return new Promise((resolve) => {
      awaiting.current.push({ resolve, after: nonceRef.current + 1 });
      // Always ask for a new fetch: coalescing into the request already in flight would
      // answer with the state the caller is trying to move away from.
      setNonce((value) => value + 1);
    });
  }, []);

  // A refresh whose request never lands (unmount, run switch) must not leave its caller
  // waiting forever.
  useEffect(() => () => drain(null), [drain]);

  const structuralCount = events.reduce(
    (count, event) => (STRUCTURAL_EVENTS.has(event.kind) ? count + 1 : count),
    0,
  );

  useEffect(() => {
    if (structuralCount === 0) return;
    if (inFlight.current) {
      queued.current = true;
      return;
    }
    setNonce((value) => value + 1);
  }, [structuralCount]);

  useEffect(() => {
    if (runId === null) {
      setRun(null);
      setLoading(false);
      setError(null);
      drain(null);
      return;
    }

    let active = true;
    inFlight.current = true;
    nonceRef.current = nonce;
    setLoading(true);

    getRun(runId)
      .then((next) => {
        settle(nonce, next);
        if (!active) return;
        setRun(next);
        setError(null);
      })
      .catch((cause: unknown) => {
        settle(nonce, null);
        if (!active) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        inFlight.current = false;
        if (!active) return;
        setLoading(false);
        if (queued.current) {
          queued.current = false;
          setNonce((value) => value + 1);
        }
      });

    return () => {
      active = false;
    };
  }, [runId, nonce, settle, drain]);

  return { run, loading, error, refresh };
}
