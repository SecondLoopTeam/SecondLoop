import { collectDataDownstream, isArtifactNode, isStepNode, type GraphIR, type StepNode } from '@secondloop/core';
import { computeStepDefinitionFingerprint } from './skill-evolution-fingerprint.js';

/**
 * Issue #83 3A: read-only staleness derived from step-definition fingerprints.
 *
 * A finished run shows the artifacts its frozen `graph_snapshot` produced. When the operator
 * later edits a step in the draft, those artifacts are now "定义已更新，结果待刷新" — but the
 * old bytes must stay viewable. This decides that per step from the same deterministic
 * fingerprint the evolution machinery uses, never by a coarse `graphVersion` compare (which
 * would paint the whole graph stale on any edit).
 *
 * Pure: it reads two graphs and writes nothing.
 */

/** For every step present in both graphs, whether its definition fingerprint changed. */
export function computeDefinitionStale(
  snapshotGraph: GraphIR,
  draftGraph: GraphIR,
): Record<string, boolean> {
  const draftSteps = new Map<string, StepNode>();
  for (const node of draftGraph.nodes) {
    if (isStepNode(node)) draftSteps.set(node.id, node);
  }
  const stale: Record<string, boolean> = {};
  for (const node of snapshotGraph.nodes) {
    if (!isStepNode(node)) continue;
    const draftStep = draftSteps.get(node.id);
    // A removed step has no comparable definition; treat it as not stale here (removal is a
    // structural change, not a definition edit, and the rerun path refuses it separately).
    stale[node.id] = draftStep === undefined
      ? false
      : computeStepDefinitionFingerprint(node) !== computeStepDefinitionFingerprint(draftStep);
  }
  return stale;
}

/**
 * Map the per-step staleness onto artifact nodes: an artifact is stale when any step in its
 * *upstream production chain* changed, i.e. when the artifact falls in the data-downstream
 * closure of a changed step. Unrelated branches and entry artifacts are therefore never
 * marked stale.
 */
export function definitionStaleArtifactIds(
  snapshotGraph: GraphIR,
  staleSteps: Record<string, boolean>,
): Set<string> {
  const changedStepIds = Object.keys(staleSteps).filter((id) => staleSteps[id] === true);
  const stale = new Set<string>();
  if (changedStepIds.length === 0) return stale;
  const downstream = collectDataDownstream(snapshotGraph, changedStepIds);
  for (const node of snapshotGraph.nodes) {
    if (isArtifactNode(node) && downstream.has(node.id)) stale.add(node.id);
  }
  return stale;
}

/** Convenience: the artifact ids to mark stale between a run snapshot and the live draft. */
export function computeArtifactDefinitionStale(
  snapshotGraph: GraphIR,
  draftGraph: GraphIR,
): Set<string> {
  return definitionStaleArtifactIds(snapshotGraph, computeDefinitionStale(snapshotGraph, draftGraph));
}
