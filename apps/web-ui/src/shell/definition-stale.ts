import type { RunView } from '@secondloop/core';

/**
 * Issue #83 3A: the stale-artifact set the canvas paints the 「定义已更新 · 结果待刷新」 light mark
 * on. Pure and read-only — the server already decided per-node `definitionStale` from the run
 * snapshot vs the current draft; this only lifts those artifact ids into a set.
 */
export function definitionStaleArtifactIds(run: RunView | null): Set<string> {
  const stale = new Set<string>();
  if (run === null) return stale;
  for (const node of run.nodes) {
    if (node.definitionStale === true) stale.add(node.nodeId);
  }
  return stale;
}
