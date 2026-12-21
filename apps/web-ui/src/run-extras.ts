import type { CanvasStreamEvent, GraphIR, RunHistoryEntry, RunView } from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';

/**
 * Fields Issue #52 adds to the run read models and event payloads.
 *
 * They are declared here rather than widened into `@secondloop/core` on purpose: the API
 * contract is owned by the backend work package, and the web bundle only needs to read the
 * fields defensively. Every accessor tolerates their absence, so a control plane built from
 * an older commit still renders — the new UI simply has nothing extra to show.
 */

/** The favorite/lock columns the run-lifecycle schema (WP-A0) added to `runs`. */
export interface RunFavoriteLockFields {
  favorite?: boolean;
  lockedAt?: string | null;
}

/** `logs` rides on each `RunNodeView` (WP-A1 fills it with scrubbed, truncated output). */
export interface RunNodeExtraFields {
  logs?: string;
  /** A browser step's key screenshot, when the backend returns a previewable asset. */
  screenshotUrl?: string;
}

export type RunViewExtra = RunView & { nodes: Array<RunView['nodes'][number] & RunNodeExtraFields> };

/** The favorites a run history entry currently holds, normalised to booleans. */
export function isRunFavorite(entry: RunHistoryEntry | RunFavoriteLockFields): boolean {
  return (entry as RunFavoriteLockFields).favorite === true;
}

/**
 * Whether a run is pinned.
 *
 * `lockedAt` is the schema's "pinned against the retention sweep" marker and `favorite` is
 * the operator-facing star; either one means the row is protected. A locked run shows a lock
 * badge and cannot be deleted from the history menu.
 */
export function isRunLocked(entry: RunHistoryEntry | RunFavoriteLockFields): boolean {
  const fields = entry as RunFavoriteLockFields;
  return fields.favorite === true || (fields.lockedAt !== undefined && fields.lockedAt !== null);
}

/**
 * Whether a DELETE failure is the locked-run refusal (409 `run_locked`).
 *
 * A locked run cannot be deleted until it is unlocked; the shell turns this into an
 * unlock prompt instead of a generic error banner. The route only answers 409 for this case,
 * so the status is the discriminator.
 */
export function isRunLockedConflict(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 409;
}

/** The scrubbed container log attached to a run node, if any. */
export function nodeLogs(node: unknown): string | undefined {
  const value = (node as { logs?: unknown } | undefined)?.logs;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The tool-result summary the backend folds onto a run node, if any. */
export function nodeToolResultSummary(node: unknown): string | undefined {
  const value = (node as { toolResultSummary?: unknown } | undefined)?.toolResultSummary;
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** A browser step's previewable screenshot URL, if the backend attached one. */
export function nodeScreenshotUrl(node: unknown): string | undefined {
  const value = (node as { screenshotUrl?: unknown } | undefined)?.screenshotUrl;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The tool-result summary carried on a trace event's payload (WP-A1). */
export function eventToolResultSummary(event: CanvasStreamEvent): string | undefined {
  const payload = event.payload ?? {};
  const value = payload['toolResultSummary'];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/**
 * A canonical, layout-independent fingerprint of a graph's topology.
 *
 * Two graphs share a topology when they have the same node ids and the same connections
 * (source, target, slot, kind, direction). Node labels, config and positions are irrelevant
 * here: the snapshot banner is about "this run was frozen from a different shape of graph",
 * not "some label changed". Edge ids are ignored because a regenerated draft can mint fresh
 * ids for an unchanged connection.
 */
export function graphTopologyKey(graph: GraphIR): string {
  const nodes = graph.nodes.map((node) => node.id).sort().join(',');
  const edges = graph.edges
    .map((edge) =>
      [edge.source, edge.target, edge.slot, edge.kind, edge.direction].join('>'),
    )
    .sort()
    .join(',');
  return `${nodes}|${edges}`;
}

/** Whether a run's frozen graph differs in topology from the operator's current draft. */
export function topologyDiffersFromDraft(
  snapshot: GraphIR | null,
  draft: GraphIR | null,
): boolean {
  if (snapshot === null || draft === null) return false;
  return graphTopologyKey(snapshot) !== graphTopologyKey(draft);
}
