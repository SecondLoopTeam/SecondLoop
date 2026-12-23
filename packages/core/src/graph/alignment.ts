import type { GraphIR } from '../contracts/graph.js';
import { fieldFocusForDiagnostic } from './field-focus.js';
import { validateTypes } from './topology.js';

/**
 * Issue #83 §1: the pure projection behind the unified 「上下游联动对齐」 view.
 *
 * `validateTypes` decides *whether* an edge is misaligned; `fieldFocusForDiagnostic` decides
 * *which* node must actually sync and which fields are still missing. This module folds those
 * two pure facts into one list, and lives in `@secondloop/core` so the canvas AND the server's
 * 1B alignment gate read the exact same gaps (one source of truth, no drift).
 */

/** One misaligned field group, grouped by the node that still needs to sync. */
export interface AlignmentItem {
  /** Stable handle for React keys / focus; the diagnostic's edge id when present. */
  key: string;
  focusNodeId: string;
  focusKind: 'artifact' | 'step';
  upstreamStepId: string;
  upstreamLabel: string;
  downstreamNodeId: string;
  downstreamLabel: string;
  /** Every field still missing — never truncated. */
  missingFields: string[];
}

/** Fold `validateTypes` + `fieldFocusForDiagnostic` into the alignment list (deduped by key). */
export function buildAlignmentItems(graph: GraphIR): AlignmentItem[] {
  const seen = new Set<string>();
  const items: AlignmentItem[] = [];
  for (const diagnostic of validateTypes(graph)) {
    const focus = fieldFocusForDiagnostic(graph, diagnostic);
    if (focus === null) continue;
    const key =
      diagnostic.edgeId ??
      `${focus.focusNodeId}:${[...focus.missingFields].sort().join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      key,
      focusNodeId: focus.focusNodeId,
      focusKind: focus.focusKind,
      upstreamStepId: focus.upstreamStepId,
      upstreamLabel: focus.upstreamLabel,
      downstreamNodeId: focus.downstreamNodeId,
      downstreamLabel: focus.downstreamLabel,
      missingFields: [...focus.missingFields],
    });
  }
  return items;
}
