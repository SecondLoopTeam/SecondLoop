import { and, eq } from 'drizzle-orm';
import { sandboxResults } from '@secondloop/db/schema';
import type { ArtifactEnvelope, UsageReport } from '@secondloop/core';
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
  itemKey?: string,
): Promise<ArtifactEnvelope | null> {
  return (await loadSandboxResult(deps, runId, nodeId, attempt, itemKey)).artifact;
}

/**
 * Read back what a callback recorded: its artifact *and* what the container cost.
 *
 * The usage half is easy to strand. It arrives on the callback, is written to the row, and
 * then — if only the artifact is read back — never reaches the step's outcome, so the card
 * shows a node that took a minute and called a model five times as "0 tokens, 0s". Both
 * halves come from the same row, so they are read together.
 */
export async function loadSandboxResult(
  deps: Dependencies,
  runId: string,
  nodeId: string,
  attempt: number,
  itemKey?: string,
): Promise<{ artifact: ArtifactEnvelope | null; usage?: UsageReport }> {
  const rows = await deps.db
    .select()
    .from(sandboxResults)
    // Pinned to one attempt (and item): an earlier timed-out attempt or a sibling item also
    // has a row, and reading it would hand the run bytes it did not ask for.
    .where(
      and(
        eq(sandboxResults.runId, runId),
        eq(sandboxResults.nodeId, nodeId),
        eq(sandboxResults.itemKey, itemKey ?? ''),
        eq(sandboxResults.attempt, attempt),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (row === undefined) return { artifact: null };

  const artifacts = row.artifacts as ArtifactEnvelope[];
  const usage = row.usage as UsageReport | null;
  return {
    artifact: artifacts[0] ?? null,
    ...(usage === null ? {} : { usage }),
  };
}

/** The shape the wait step needs: what the container reported, or `null` if it never did. */
export interface RecordedSandboxResult {
  status: 'succeeded' | 'failed' | 'aborted';
  error?: string;
  /** What the container reported; carried so an aborted step's card is not shown as free. */
  usage?: UsageReport;
}

/**
 * The recorded outcome of one sandbox attempt, for the case where its event was missed.
 *
 * `waitForEvent` only observes events sent after it registers. Two sandbox steps in the
 * same wave can both dispatch, and the faster container can report before its sibling's
 * wait exists — the row lands, the event is dropped, and without this lookup the run would
 * sit in `running` forever while its container is already gone.
 */
export async function loadRecordedSandboxResult(
  deps: Dependencies,
  runId: string,
  nodeId: string,
  attempt: number,
  itemKey?: string,
): Promise<RecordedSandboxResult | null> {
  const rows = await deps.db
    .select()
    .from(sandboxResults)
    .where(
      and(
        eq(sandboxResults.runId, runId),
        eq(sandboxResults.nodeId, nodeId),
        eq(sandboxResults.itemKey, itemKey ?? ''),
        eq(sandboxResults.attempt, attempt),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (row === undefined) return null;
  const status = row.status;
  if (status !== 'succeeded' && status !== 'failed' && status !== 'aborted') return null;
  const usage = row.usage as UsageReport | null;
  return {
    status,
    ...(row.error === null || row.error === undefined ? {} : { error: row.error }),
    ...(usage === null || usage === undefined ? {} : { usage }),
  };
}
