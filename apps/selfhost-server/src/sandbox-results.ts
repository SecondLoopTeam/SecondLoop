import { and, eq } from 'drizzle-orm';
import { sandboxResults } from '@secondloop/db/schema';
import type { ArtifactEnvelope } from '@secondloop/core';
import type { Dependencies } from './deps.js';

/**
 * Read back the artifact a callback recorded.
 *
 * The callback runs in a different process from the workflow step that waits for it, so
 * the artifact has to travel through the database. Reading it back here — rather than
 * letting the callback event carry it — keeps the event payload small and, more
 * importantly, makes the step replayable: a re-executed `collect` step reads the same
 * row instead of inventing a second envelope.
 */
export async function loadSandboxArtifact(
  deps: Dependencies,
  runId: string,
  nodeId: string,
  attempt: number,
): Promise<ArtifactEnvelope | null> {
  const rows = await deps.db
    .select()
    .from(sandboxResults)
    // Pinned to one attempt: an earlier timed-out attempt for the same node also has a
    // row, and reading it would hand the run an artifact the operator already rejected.
    .where(
      and(
        eq(sandboxResults.runId, runId),
        eq(sandboxResults.nodeId, nodeId),
        eq(sandboxResults.attempt, attempt),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (row === undefined) return null;

  const artifacts = row.artifacts as ArtifactEnvelope[];
  return artifacts[0] ?? null;
}
