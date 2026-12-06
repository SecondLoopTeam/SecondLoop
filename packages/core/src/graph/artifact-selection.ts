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
 * Order: any manual row first, then the AI row at the highest attempt. Manual beats AI
 * because the operator's edit is the newer intent, and because a manual row only exists
 * while that intent stands — re-running the node deletes it, which is what stops a stale
 * edit from outliving the output it described. Making attempt outrank origin here instead
 * would silently discard an edit the operator had just made.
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
  const candidateManual = candidate.origin === 'manual';
  const incumbentManual = incumbent.origin === 'manual';
  if (candidateManual !== incumbentManual) return candidateManual;
  if (candidate.attempt !== incumbent.attempt) return candidate.attempt > incumbent.attempt;
  // Two rows at the same attempt and the same origin is not a state the writers produce;
  // falling back to the id keeps the answer deterministic rather than arbitrary.
  return candidate.artifactId > incumbent.artifactId;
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
