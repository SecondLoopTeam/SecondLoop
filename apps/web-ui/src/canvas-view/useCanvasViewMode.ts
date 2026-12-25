import { useCallback, useEffect, useMemo, useState } from 'react';
import { buildCanvasSearch, canvasModeOf, readCanvasLocation } from './url.js';
import type { CanvasLocation, CanvasMode } from './url.js';

/**
 * The canvas view-mode router (Issue #122).
 *
 * Owns the `?run=` half of the URL — the switch between the editable workbench and the
 * read-only history replay — and mirrors it into React state so the shell can re-derive its
 * mode. The `?graph=` half is still written by the workflow chooser; because both sides write
 * the same query string, `syncFromUrl` is exposed so a chooser write can re-read it without a
 * navigation.
 *
 * Navigation semantics:
 *  - entering / switching / leaving history are real navigations → `pushState`
 *  - resolving a bad or run-only deep link is a correction, not a stop → `replaceState`
 */
export interface CanvasViewMode {
  location: CanvasLocation;
  mode: CanvasMode;
  historyMode: boolean;
  /** Re-read the live URL into state after a non-router `replaceState` (the chooser's). */
  syncFromUrl(): void;
  /** Open a history replay from the workbench (adds `run`, keeps `graph`). */
  enterHistory(graphId: string | null, runId: string): void;
  /** Move to another history run from within history (`pushState`). */
  switchHistoryRun(runId: string): void;
  /** Leave history for the draft (`pushState`, removes `run`, keeps `graph`). */
  returnToDraft(graphId: string | null): void;
  /** Point the workbench at a graph without touching history (`replaceState`). */
  setDraftGraph(graphId: string | null): void;
  /** Clear an invalid/cross-workflow `run` and fall back to the draft (`replaceState`). */
  replaceInvalidRunFallback(graphId: string | null): void;
  /** Complete a `?run=`-only deep link to `?graph=G&run=R` (`replaceState`). */
  normalizeDeepLinkRun(graphId: string, runId: string): void;
}

function applySearch(next: string, replace: boolean): void {
  const url = new URL(window.location.href);
  url.search = next;
  if (replace) window.history.replaceState(null, '', url);
  else window.history.pushState(null, '', url);
}

export function useCanvasViewMode(): CanvasViewMode {
  const [search, setSearch] = useState<string>(() => window.location.search);

  const syncFromUrl = useCallback(() => {
    setSearch(window.location.search);
  }, []);

  // A back/forward gesture changes the URL without any of our handlers running. Re-read it so
  // the derived mode follows the browser. `addEventListener` in an effect with a matching
  // cleanup is idempotent under React StrictMode's double-invoke.
  useEffect(() => {
    const onPopState = (): void => {
      setSearch(window.location.search);
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
    };
  }, []);

  const navigate = useCallback(
    (patch: { graphId?: string | null; runId?: string | null }, replace: boolean) => {
      const next = buildCanvasSearch(window.location.search, patch);
      // A navigation to the same URL would push a duplicate history entry for no change (e.g. a
      // second click on the run already being replayed). Corrections (replace) still run so the
      // state re-reads after an external write.
      if (!replace && next === window.location.search) return;
      applySearch(next, replace);
      setSearch(window.location.search);
    },
    [],
  );

  const enterHistory = useCallback(
    (graphId: string | null, runId: string) => navigate({ graphId, runId }, false),
    [navigate],
  );
  const switchHistoryRun = useCallback(
    (runId: string) => navigate({ runId }, false),
    [navigate],
  );
  const returnToDraft = useCallback(
    (graphId: string | null) => navigate({ graphId, runId: null }, false),
    [navigate],
  );
  const setDraftGraph = useCallback(
    (graphId: string | null) => navigate({ graphId, runId: null }, true),
    [navigate],
  );
  const replaceInvalidRunFallback = useCallback(
    (graphId: string | null) => navigate({ graphId, runId: null }, true),
    [navigate],
  );
  const normalizeDeepLinkRun = useCallback(
    (graphId: string, runId: string) => navigate({ graphId, runId }, true),
    [navigate],
  );

  const location = useMemo(() => readCanvasLocation(search), [search]);
  const mode = canvasModeOf(location);

  return {
    location,
    mode,
    historyMode: mode === 'history',
    syncFromUrl,
    enterHistory,
    switchHistoryRun,
    returnToDraft,
    setDraftGraph,
    replaceInvalidRunFallback,
    normalizeDeepLinkRun,
  };
}
