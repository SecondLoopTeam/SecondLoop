import type {
  BuildDraftSnapshot,
  BuildEvent,
  BuildJobPatch,
  BuildJobRecord,
  BuildJobStatus,
  BuildRoundLogEntry,
  CreateBuildJobParams,
} from '@secondloop/core';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { buildEvents, buildJobs } from './schema.js';

/**
 * Drizzle data access for background build jobs (Issue #35).
 *
 * The adapter ports (`BuildJobPort` / `BuildEventPort`) are backed by these thin helpers so
 * the SQL lives in one place and both the self-hosted adapters and any future cloud adapter
 * can share it. Everything is plain JSON in / JSON out.
 */

export type BuildJobDb = PgDatabase<any>;

/** Terminal jobs keep their draft + timeline for 24h before `prune` removes them. */
export const BUILD_JOB_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The statuses a completed/abandoned job never returns to. Everything else is *recoverable* —
 * the 2B badge shows it (Protocol #4): in-flight, soft-paused, restart-failed and manually
 * stopped jobs all stay visible (while unexpired) so the operator can resume or retry.
 */
const TERMINAL_HIDDEN_STATUSES: readonly BuildJobStatus[] = ['completed', 'abandoned'];

/** The in-flight (non-recoverable) statuses a process restart has to fail. */
export const IN_FLIGHT_BUILD_JOB_STATUSES: readonly BuildJobStatus[] = [
  'queued',
  'running',
  'drafting',
  'repairing',
];

type BuildJobRow = typeof buildJobs.$inferSelect;

function toRecord(row: BuildJobRow): BuildJobRecord {
  return {
    creationId: row.creationId,
    workspaceId: row.workspaceId,
    graphId: row.graphId,
    instruction: row.instruction,
    attachments: (row.attachments ?? []) as BuildJobRecord['attachments'],
    status: row.status as BuildJobStatus,
    round: row.round,
    seq: row.seq,
    lastValidDraft: (row.lastValidDraft ?? null) as BuildDraftSnapshot | null,
    roundLog: (row.roundLog ?? []) as BuildRoundLogEntry[],
    failureReason: row.failureReason ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt ?? null,
  };
}

/** Insert one brand-new job (status `queued`) and read it back. */
export async function insertBuildJob(
  db: BuildJobDb,
  creationId: string,
  params: CreateBuildJobParams,
  nowMs: number,
): Promise<BuildJobRecord> {
  await db.insert(buildJobs).values({
    creationId,
    workspaceId: params.workspaceId,
    graphId: params.graphId,
    instruction: params.instruction,
    attachments: params.attachments ?? [],
    status: 'queued',
    round: 0,
    seq: 0,
    lastValidDraft: null,
    roundLog: [],
    failureReason: null,
    createdAt: nowMs,
    updatedAt: nowMs,
    expiresAt: null,
  });
  const record = await getBuildJob(db, creationId);
  if (record === null) throw new Error(`build job ${creationId} vanished right after insert`);
  return record;
}

/** One job by id, or null. */
export async function getBuildJob(db: BuildJobDb, creationId: string): Promise<BuildJobRecord | null> {
  const rows = await db
    .select()
    .from(buildJobs)
    .where(eq(buildJobs.creationId, creationId))
    .limit(1);
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}

/**
 * Recoverable jobs for a workspace, newest first (2B top-bar badge, Protocol #4).
 *
 * Recoverable = not `completed`/`abandoned` and not past its TTL. That deliberately includes
 * a restart-failed or manually-stopped job (both carry `expires_at = now + 24h`), so a refresh
 * after a crash or a stop still shows the resume entry until it expires.
 */
export async function listActiveBuildJobs(
  db: BuildJobDb,
  workspaceId: string,
): Promise<BuildJobRecord[]> {
  const now = Date.now();
  const rows = await db
    .select()
    .from(buildJobs)
    .where(
      and(
        eq(buildJobs.workspaceId, workspaceId),
        notInArray(buildJobs.status, [...TERMINAL_HIDDEN_STATUSES]),
        or(isNull(buildJobs.expiresAt), gt(buildJobs.expiresAt, now)),
      ),
    )
    .orderBy(desc(buildJobs.updatedAt));
  return rows.map(toRecord);
}

/** Apply a status transition plus the narrow counter/pointer patch that rides with it. */
export async function updateBuildJob(
  db: BuildJobDb,
  creationId: string,
  status: BuildJobStatus,
  patch: BuildJobPatch | undefined,
  nowMs: number,
): Promise<void> {
  const set: Record<string, unknown> = { status, updatedAt: nowMs };
  if (patch?.round !== undefined) set['round'] = patch.round;
  if (patch?.seq !== undefined) set['seq'] = patch.seq;
  if (patch !== undefined && 'failureReason' in patch) {
    set['failureReason'] = patch.failureReason ?? null;
  }
  if (patch !== undefined && 'expiresAt' in patch) {
    set['expiresAt'] = patch.expiresAt ?? null;
  }
  await db.update(buildJobs).set(set).where(eq(buildJobs.creationId, creationId));
}

/** Persist the latest valid draft snapshot + round pointer (2B resume). */
export async function saveBuildJobDraft(
  db: BuildJobDb,
  creationId: string,
  draft: BuildDraftSnapshot,
  round: number,
  nowMs: number,
): Promise<void> {
  await db
    .update(buildJobs)
    .set({ lastValidDraft: draft, round, updatedAt: nowMs })
    .where(eq(buildJobs.creationId, creationId));
}

/** Append one round's audit entry to `round_log` atomically (jsonb concat in one statement). */
export async function appendBuildJobRoundLog(
  db: BuildJobDb,
  creationId: string,
  entry: BuildRoundLogEntry,
  nowMs: number,
): Promise<void> {
  await db
    .update(buildJobs)
    .set({
      roundLog: sql`${buildJobs.roundLog} || ${JSON.stringify([entry])}::jsonb`,
      updatedAt: nowMs,
    })
    .where(eq(buildJobs.creationId, creationId));
}

/**
 * Fail every in-flight job a process restart orphaned, keeping its draft + timeline so the
 * operator can still see what happened and retry. Returns the affected `creationId`s so the
 * caller can append a `failed` event for each (the SSE replay needs it — Protocol/P0-2).
 */
export async function failInFlightBuildJobs(
  db: BuildJobDb,
  reason: string,
  nowMs: number,
): Promise<string[]> {
  const changed = await db
    .update(buildJobs)
    .set({ status: 'failed', failureReason: reason, expiresAt: nowMs + BUILD_JOB_TTL_MS, updatedAt: nowMs })
    .where(inArray(buildJobs.status, [...IN_FLIGHT_BUILD_JOB_STATUSES]))
    .returning({ creationId: buildJobs.creationId });
  return changed.map((row) => row.creationId);
}

/**
 * Atomically claim a soft-paused job to continue (Protocol: `continue`). A conditional
 * `WHERE status IN (paused_*) RETURNING` is what stops two concurrent clicks from launching two
 * runners that would overwrite each other's `AbortController`. Returns the claimed row, or null
 * when another caller already took it (or the status is not paused).
 */
export async function claimBuildJobForContinue(
  db: BuildJobDb,
  creationId: string,
  nowMs: number,
): Promise<BuildJobRecord | null> {
  const rows = await db
    .update(buildJobs)
    .set({ status: 'running', failureReason: null, expiresAt: null, updatedAt: nowMs })
    .where(
      and(
        eq(buildJobs.creationId, creationId),
        inArray(buildJobs.status, ['paused_duplicate', 'paused_max_rounds']),
      ),
    )
    .returning();
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}

/**
 * Atomically claim a recoverable job to retry cleanly (Protocol: `retry`, both variants). It
 * clears the stale draft/round log and resets to round 0 so a bad draft cannot bias the model,
 * and only fires when the job is actually retryable (`stopped`/`failed`/`paused_*`). Returns
 * the claimed row, or null when the job is in flight / already completed / abandoned.
 */
export async function claimBuildJobForRetry(
  db: BuildJobDb,
  creationId: string,
  instruction: string | undefined,
  nowMs: number,
): Promise<BuildJobRecord | null> {
  const set: Record<string, unknown> = {
    status: 'queued',
    round: 0,
    lastValidDraft: null,
    roundLog: [],
    failureReason: null,
    expiresAt: null,
    updatedAt: nowMs,
  };
  if (instruction !== undefined) set['instruction'] = instruction;
  const rows = await db
    .update(buildJobs)
    .set(set)
    .where(
      and(
        eq(buildJobs.creationId, creationId),
        inArray(buildJobs.status, ['stopped', 'failed', 'paused_duplicate', 'paused_max_rounds']),
      ),
    )
    .returning();
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}

/**
 * Delete terminal jobs past their TTL *and their events* in one transaction (P0-6).
 *
 * `build_events` has no foreign key (repo style), so a job's reasoning/heartbeat/draft rows
 * would otherwise accumulate forever. We delete the removed jobs' events explicitly, then any
 * residual orphan events whose job no longer exists.
 */
export async function pruneBuildJobs(db: BuildJobDb, nowMs: number): Promise<number> {
  return await db.transaction(async (tx) => {
    const removed = await tx
      .delete(buildJobs)
      .where(and(isNotNull(buildJobs.expiresAt), lt(buildJobs.expiresAt, nowMs)))
      .returning({ creationId: buildJobs.creationId });
    const ids = removed.map((row) => row.creationId);
    if (ids.length > 0) {
      await tx.delete(buildEvents).where(inArray(buildEvents.creationId, ids));
    }
    // Cascade any event whose owning job is gone (a pre-existing orphan, or one just removed).
    await tx.delete(buildEvents).where(
      sql`NOT EXISTS (SELECT 1 FROM ${buildJobs} WHERE ${buildJobs.creationId} = ${buildEvents.creationId})`,
    );
    return ids.length;
  });
}

/** Record the highest published event seq on the job (P2-3: keep `build_jobs.seq` truthful). */
export async function setBuildJobSeq(
  db: BuildJobDb,
  creationId: string,
  seq: number,
): Promise<void> {
  await db.update(buildJobs).set({ seq }).where(eq(buildJobs.creationId, creationId));
}

/** The highest event seq already committed for a job (0 when none). */
export async function readMaxBuildEventSeq(db: BuildJobDb, creationId: string): Promise<number> {
  const rows = await db
    .select({ seq: buildEvents.seq })
    .from(buildEvents)
    .where(eq(buildEvents.creationId, creationId))
    .orderBy(desc(buildEvents.seq))
    .limit(1);
  return rows[0]?.seq ?? 0;
}

/**
 * Insert one event under a fixed seq. Returns false when that (creationId, seq) is already
 * taken, which is the signal the caller must resync past the real max and retry once.
 */
export async function insertBuildEventRow(
  db: BuildJobDb,
  creationId: string,
  seq: number,
  ts: number,
  phase: string,
  kind: string,
  payload: BuildEvent,
): Promise<boolean> {
  const written = await db
    .insert(buildEvents)
    .values({ creationId, seq, ts, phase, kind, payload })
    .onConflictDoNothing({ target: [buildEvents.creationId, buildEvents.seq] })
    .returning({ seq: buildEvents.seq });
  return written.length > 0;
}

/** Every event with `seq > afterSeq`, ordered ascending (SSE reconnection replay). */
export async function readBuildEventsAfterSeq(
  db: BuildJobDb,
  creationId: string,
  afterSeq: number,
): Promise<Array<{ seq: number; ts: number; kind: string; payload: BuildEvent }>> {
  const rows = await db
    .select({
      seq: buildEvents.seq,
      ts: buildEvents.ts,
      kind: buildEvents.kind,
      payload: buildEvents.payload,
    })
    .from(buildEvents)
    .where(and(eq(buildEvents.creationId, creationId), gt(buildEvents.seq, afterSeq)))
    .orderBy(asc(buildEvents.seq));
  return rows.map((row) => ({
    seq: row.seq,
    ts: row.ts,
    kind: row.kind,
    payload: row.payload as BuildEvent,
  }));
}
