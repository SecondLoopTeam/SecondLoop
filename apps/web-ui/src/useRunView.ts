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
  refresh(): void;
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

  const refresh = useCallback(() => setNonce((value) => value + 1), []);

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
      return;
    }

    let active = true;
    inFlight.current = true;
    setLoading(true);

    getRun(runId)
      .then((next) => {
        if (!active) return;
        setRun(next);
        setError(null);
      })
      .catch((cause: unknown) => {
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
  }, [runId, nonce]);

  return { run, loading, error, refresh };
}
