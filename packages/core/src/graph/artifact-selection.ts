import type { ArtifactEnvelope } from '../contracts/graph.js';

/**
 * Which row wins when one artifact node has more than one.
 *
 * A manual version never overwrites the AI row: it is a second row for the same
 * `(runId, nodeId)`, so "which one does the canvas show" and "which one does a downstream
 * step consume" must not be left to whatever order the database happened to return. Both
 * readers call this, so the card and the step can never disagree — the plan's requirement
 * that restoring an artifact moves both back to the AI original at once depends on it.
 *
 * Three tiers, in order: `manual` (2) > `human_relay` (1) > `run` (0). A manual edit is the
 * operator's newest intent and must beat any relay it was based on; a relay in turn beats
 * the AI draft it replaced. Within a tier, the higher attempt wins, and the id breaks the
 * final tie so the answer is deterministic rather than random.
 *
 * Putting `manual` and `human_relay` on the same tier was the P0-2 bug: an edit saved over a
 * relayed artifact carries the same attempt (1) as the relay row, so the winner fell through
 * to a raw UUID comparison — the operator's fresh edit lost roughly half the time. Making
 * origin a strict tier fixes that; it also matches the writers, where a manual row only
 * exists while that intent stands (re-running a node deletes it).
 */
export function pickArtifactRow(
  rows: readonly ArtifactEnvelope[],
): ArtifactEnvelope | undefined {
  let best: ArtifactEnvelope | undefined;
  for (const row of rows) {
    if (best === undefined || outranks(row, best)) best = row;
  }
  return best;
}

function outranks(candidate: ArtifactEnvelope, incumbent: ArtifactEnvelope): boolean {
  const candidateRank = originRank(candidate);
  const incumbentRank = originRank(incumbent);
  if (candidateRank !== incumbentRank) return candidateRank > incumbentRank;
  if (candidate.attempt !== incumbent.attempt) return candidate.attempt > incumbent.attempt;
  // Two rows at the same attempt and the same origin is not a state the writers produce;
  // falling back to the id keeps the answer deterministic rather than arbitrary.
  return candidate.artifactId > incumbent.artifactId;
}

/** Rank of a row's origin: a manual edit outranks a relay, which outranks a step output. */
function originRank(row: ArtifactEnvelope): number {
  switch (row.origin) {
    case 'manual':
      return 2;
    case 'human_relay':
      return 1;
    default:
      return 0;
  }
}

/**
 * The `inputHash` a manual row carries.
 *
 * It lives in its own namespace so it can never collide with a real cache key, which is
 * what lets `artifacts_cache_idx` stay a plain unique index over `(workspace, input_hash)`
 * instead of becoming a partial one.
 */
export function manualInputHash(replacedArtifactId: string, ordinal: number): string {
  return `manual:${replacedArtifactId}:${ordinal}`;
}

/**
 * The `inputHash` a `human_relay` row carries.
 *
 * Like `manualInputHash`, it lives in its own namespace so it can never collide with a real
 * cache key or a `manual:` row. Keyed by the *new* run and the artifact node: a relay is
 * always the replacement artifact for one node of one continuation run, so the run id alone
 * already makes it unique, and naming the node keeps it readable while debugging.
 */
export function relayInputHash(nodeId: string, runId: string): string {
  return `relay:${runId}:${nodeId}:1`;
}
