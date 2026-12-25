/**
 * Cross-workflow / missing-run ownership check (Issue #122 scenario G).
 *
 * A URL may name a run that belongs to a different workflow, or one that no longer exists
 * (deleted, or a stale shared link). Either way the A-workflow draft must never be painted
 * with B-workflow's frozen snapshot, so the graph the run reports has to be reconciled with
 * the graph the URL names before the snapshot is accepted.
 */

export interface RunGraphOwnershipInput {
  /** The graph id in the URL (`?graph=`), or null for a `?run=`-only deep link. */
  urlGraphId: string | null;
  /** The graph id the run reports (`GET /runs/:id/graph`), if known. */
  fetchedGraphId: string | null | undefined;
  /** Whether the run itself could be fetched at all. */
  runExists: boolean;
}

export type RunGraphOwnership =
  | { ok: true }
  | { ok: false; reason: 'run_missing' | 'graph_mismatch' };

/**
 * Decide whether a fetched run may be replayed for the graph currently in the URL.
 *
 * A `?run=`-only deep link (no `?graph=`) has nothing to mismatch against, so it is owned by
 * the run's own graph and gets normalised later. A mismatch is only declared when both ids
 * are known and differ; a run that cannot be fetched is always a miss.
 */
export function checkRunGraphOwnership({
  urlGraphId,
  fetchedGraphId,
  runExists,
}: RunGraphOwnershipInput): RunGraphOwnership {
  if (!runExists) return { ok: false, reason: 'run_missing' };
  if (
    urlGraphId !== null &&
    fetchedGraphId !== null &&
    fetchedGraphId !== undefined &&
    fetchedGraphId !== urlGraphId
  ) {
    return { ok: false, reason: 'graph_mismatch' };
  }
  return { ok: true };
}
