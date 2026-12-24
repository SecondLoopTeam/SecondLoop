import type {
  CreateStepEditTaskParams,
  ScriptsPatch,
  StepEditDiagnosisPlan,
  StepEditDraftSummary,
  StepEditTask,
  StepEditTaskPatch,
  StepEditTaskStatus,
} from '@secondloop/core';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import type { GraphMutation } from '@secondloop/core';
import { stepEditEvents, stepEditTasks } from './schema.js';

/**
 * Drizzle data access for Agent single-step edit tasks (Issue #82 WP1).
 *
 * Parallel to `build-jobs.ts` but on its own `step_edit_tasks` / `step_edit_events` tables and
 * with NO seq column on the task row (a step-edit task does not persist a high-water event seq —
 * the event log's max is authoritative). The adapter ports are thin wrappers over these helpers.
 */

export type StepEditDb = PgDatabase<any>;

/** Terminal step-edit tasks keep their draft + timeline for 24h before `prune` removes them. */
export const STEP_EDIT_TASK_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The statuses that keep a task occupying its `(graph, node)` active slot — exactly the set the
 * partial unique index `step_edit_tasks_active_node_idx` covers. Outside this set a fresh task
 * for the same node may be created again.
 */
export const STEP_EDIT_ACTIVE_STATUSES: readonly StepEditTaskStatus[] = [
  'queued',
  'running',
  'paused_repair',
  'stopping',
  'ready',
  // Issue #95: awaiting_input is an active status (holds the single-active slot) even though no
  // process-internal runner is attached — it must block a concurrent diagnosis task for the node.
  'awaiting_input',
];

/** The statuses a task a process restart orphaned has to be failed away from. */
export const STEP_EDIT_IN_FLIGHT_STATUSES: readonly StepEditTaskStatus[] = ['queued', 'running', 'stopping'];

/** Statuses that are permanently settled and never shown for recovery. */
const TERMINAL_HIDDEN_STATUSES: readonly StepEditTaskStatus[] = ['applied', 'abandoned', 'expired'];

type StepEditTaskRow = typeof stepEditTasks.$inferSelect;

function toRecord(row: StepEditTaskRow): StepEditTask {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    graphId: row.graphId,
    nodeId: row.nodeId,
    status: row.status as StepEditTaskStatus,
    triggerKind: (row.triggerKind ?? 'manual') as 'manual' | 'failure_diagnosis',
    sourceRunId: row.sourceRunId ?? null,
    sourceAttempt: row.sourceAttempt ?? null,
    diagnosisPlan: (row.diagnosisPlan ?? null) as StepEditDiagnosisPlan | null,
    round: row.round,
    baseRevision: row.baseRevision,
    instruction: row.instruction,
    syncDownstream: row.syncDownstream,
    autoApply: row.autoApply,
    lastValidDraft: (row.lastValidDraft ?? null) as GraphMutation[] | null,
    lastValidScriptsPatches: (row.lastValidScriptsPatches ?? null) as ScriptsPatch[] | null,
    prevDraftSummary: (row.prevDraftSummary ?? null) as StepEditDraftSummary | null,
    errorCode: row.errorCode ?? null,
    expiresAt: row.expiresAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Insert one brand-new task (status `queued`) and read it back. */
export async function insertStepEditTask(
  db: StepEditDb,
  id: string,
  params: CreateStepEditTaskParams,
  nowMs: number,
): Promise<StepEditTask> {
  await db.insert(stepEditTasks).values({
    id,
    workspaceId: params.workspaceId,
    graphId: params.graphId,
    nodeId: params.nodeId,
    status: 'queued',
    round: 0,
    baseRevision: params.baseRevision,
    instruction: params.instruction,
    triggerKind: params.triggerKind ?? 'manual',
    sourceRunId: params.sourceRunId ?? null,
    sourceAttempt: params.sourceAttempt ?? null,
    diagnosisPlan: null,
    syncDownstream: params.syncDownstream ?? false,
    autoApply: params.autoApply ?? false,
    lastValidDraft: null,
    lastValidScriptsPatches: null,
    prevDraftSummary: null,
    errorCode: null,
    createdAt: nowMs,
    updatedAt: nowMs,
    expiresAt: null,
  });
  const record = await getStepEditTask(db, id);
  if (record === null) throw new Error(`step-edit task ${id} vanished right after insert`);
  return record;
}

/** One task by id, or null. */
export async function getStepEditTask(db: StepEditDb, id: string): Promise<StepEditTask | null> {
  const rows = await db.select().from(stepEditTasks).where(eq(stepEditTasks.id, id)).limit(1);
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}

/** The single live task for a `(graph, node)` within one workspace (partial-unique-index invariant), or null. */
export async function findActiveStepEditTaskByNode(
  db: StepEditDb,
  workspaceId: string,
  graphId: string,
  nodeId: string,
): Promise<StepEditTask | null> {
  const rows = await db
    .select()
    .from(stepEditTasks)
    .where(
      and(
        eq(stepEditTasks.workspaceId, workspaceId),
        eq(stepEditTasks.graphId, graphId),
        eq(stepEditTasks.nodeId, nodeId),
        inArray(stepEditTasks.status, [...STEP_EDIT_ACTIVE_STATUSES]),
      ),
    )
    .orderBy(desc(stepEditTasks.updatedAt))
    .limit(1);
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}

/**
 * Every recoverable task of one graph, newest first — the badge / mini-capsule / refresh-recovery
 * source. Recoverable = not permanently settled and not past its TTL, so a stopped/failed task
 * still shows its "未完成待重试" state until it expires.
 */
export async function listActiveStepEditTasks(
  db: StepEditDb,
  workspaceId: string,
  graphId: string,
  options: { includeApplied?: boolean } = {},
): Promise<StepEditTask[]> {
  const now = Date.now();
  // Issue #95 WP6 D1: a drawer remount needs to rebuild the applied fix panel from the task
  // detail. Applied tasks stay hidden from the badge/capsule list by default, but the drawer's
  // recovery query opts in (still bounded by the 24h terminal TTL and excluding abandoned/expired).
  const hidden = options.includeApplied === true
    ? TERMINAL_HIDDEN_STATUSES.filter((status) => status !== 'applied')
    : TERMINAL_HIDDEN_STATUSES;
  const rows = await db
    .select()
    .from(stepEditTasks)
    .where(
      and(
        eq(stepEditTasks.workspaceId, workspaceId),
        eq(stepEditTasks.graphId, graphId),
        notInArray(stepEditTasks.status, [...hidden]),
        or(isNull(stepEditTasks.expiresAt), gt(stepEditTasks.expiresAt, now)),
      ),
    )
    .orderBy(desc(stepEditTasks.updatedAt));
  return rows.map(toRecord);
}

/** Build the `SET` fields a status transition writes, shared by the unconditional and guarded updates. */
function stepEditTaskSet(
  status: StepEditTaskStatus,
  patch: StepEditTaskPatch | undefined,
  nowMs: number,
): Record<string, unknown> {
  const set: Record<string, unknown> = { status, updatedAt: nowMs };
  if (patch?.round !== undefined) set['round'] = patch.round;
  if (patch?.instruction !== undefined) set['instruction'] = patch.instruction;
  if (patch?.baseRevision !== undefined) set['baseRevision'] = patch.baseRevision;
  if (patch !== undefined && 'lastValidDraft' in patch) {
    set['lastValidDraft'] = patch.lastValidDraft ?? null;
  }
  if (patch !== undefined && 'lastValidScriptsPatches' in patch) {
    set['lastValidScriptsPatches'] = patch.lastValidScriptsPatches ?? null;
  }
  if (patch !== undefined && 'prevDraftSummary' in patch) {
    set['prevDraftSummary'] = patch.prevDraftSummary ?? null;
  }
  if (patch !== undefined && 'diagnosisPlan' in patch) {
    set['diagnosisPlan'] = patch.diagnosisPlan ?? null;
  }
  if (patch !== undefined && 'errorCode' in patch) {
    set['errorCode'] = patch.errorCode ?? null;
  }
  if (patch !== undefined && 'expiresAt' in patch) {
    set['expiresAt'] = patch.expiresAt ?? null;
  }
  return set;
}

/** Apply a status transition plus the narrow counter/pointer patch that rides with it. */
export async function updateStepEditTask(
  db: StepEditDb,
  id: string,
  status: StepEditTaskStatus,
  patch: StepEditTaskPatch | undefined,
  nowMs: number,
): Promise<void> {
  await db
    .update(stepEditTasks)
    .set(stepEditTaskSet(status, patch, nowMs))
    .where(eq(stepEditTasks.id, id));
}

/**
 * Guarded status transition: only fires while the row's current status is one of `fromStatuses`.
 *
 * This is the concurrency primitive behind the stop/finalize race fixes (P0-2/P0-3): an operator
 * `stop` that lands after the runner already settled to a terminal state must never overwrite that
 * terminal row (which would strand the task in `stopping` and lock the single-active slot forever).
 * Returns `true` when the row was actually updated.
 */
export async function updateStepEditTaskStatusIf(
  db: StepEditDb,
  id: string,
  status: StepEditTaskStatus,
  fromStatuses: readonly StepEditTaskStatus[],
  patch: StepEditTaskPatch | undefined,
  nowMs: number,
): Promise<boolean> {
  const rows = await db
    .update(stepEditTasks)
    .set(stepEditTaskSet(status, patch, nowMs))
    .where(and(eq(stepEditTasks.id, id), inArray(stepEditTasks.status, [...fromStatuses])))
    .returning({ id: stepEditTasks.id });
  return rows.length > 0;
}

/**
 * Guarded progress transition: never resurrects a task that already reached a terminal state.
 *
 * Every runner status advance (running → round bump → ready/paused/failed) goes through this so a
 * late callback after a `finalize(discard)`/`stop` cannot flip a stopped/applied/abandoned/expired
 * task back to an active one (P0-3). Returns `true` when the row was actually updated.
 */
export async function updateStepEditTaskIfActive(
  db: StepEditDb,
  id: string,
  status: StepEditTaskStatus,
  patch: StepEditTaskPatch | undefined,
  nowMs: number,
): Promise<boolean> {
  const rows = await db
    .update(stepEditTasks)
    .set(stepEditTaskSet(status, patch, nowMs))
    .where(
      and(
        eq(stepEditTasks.id, id),
        notInArray(stepEditTasks.status, [...STEP_EDIT_TERMINAL_GUARD_STATUSES]),
      ),
    )
    .returning({ id: stepEditTasks.id });
  return rows.length > 0;
}

/**
 * Terminal statuses a runner must never overwrite (P0-3). `failed` is included because a failed
 * task is settled too — a late `running`/`ready` write must not revive it.
 */
const STEP_EDIT_TERMINAL_GUARD_STATUSES: readonly StepEditTaskStatus[] = [
  'stopped',
  'failed',
  'applied',
  'abandoned',
  'expired',
];

/**
 * Atomically claim a `ready` or `paused_repair` task to continue (round++ handled by the runner via
 * `initialRound`). A conditional `WHERE status IN (...)` RETURNING stops two concurrent continues
 * from launching two runners. Returns the claimed row, or null when another caller already took it.
 *
 * Instruction handling (P1-2):
 * - a `ready` continue **accumulates** the new instruction onto the persisted one, so a second round
 *   that starts from the original draft does not lose the first round's request;
 * - a `paused_repair` continue may omit the instruction (`undefined`), in which case the previous
 *   accumulated instruction is kept and the caller supplies the pause reason as `initialRepair`.
 */
export async function claimStepEditTaskForContinue(
  db: StepEditDb,
  id: string,
  instruction: string | undefined,
  nowMs: number,
): Promise<StepEditTask | null> {
  const set: Record<string, unknown> = {
    status: 'running',
    errorCode: null,
    expiresAt: null,
    updatedAt: nowMs,
  };
  if (instruction !== undefined && instruction !== '') {
    // Append to the accumulated instruction rather than replacing it (first round's context).
    set['instruction'] = sql`CASE WHEN ${stepEditTasks.instruction} = '' THEN ${instruction} ELSE ${stepEditTasks.instruction} || chr(10) || ${instruction} END`;
  }
  const rows = await db
    .update(stepEditTasks)
    .set(set)
    .where(
      and(
        eq(stepEditTasks.id, id),
        inArray(stepEditTasks.status, ['ready', 'paused_repair']),
      ),
    )
    .returning();
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}

/**
 * Atomically claim a recoverable task to retry cleanly. Resets round + draft + summary so a bad
 * draft cannot bias the model, and only fires from a retryable status. Returns the claimed row,
 * or null when the task is in flight / already applied / abandoned.
 */
export async function claimStepEditTaskForRetry(
  db: StepEditDb,
  id: string,
  instruction: string | undefined,
  nowMs: number,
): Promise<StepEditTask | null> {
  const set: Record<string, unknown> = {
    status: 'queued',
    round: 0,
    lastValidDraft: null,
    lastValidScriptsPatches: null,
    prevDraftSummary: null,
    errorCode: null,
    expiresAt: null,
    updatedAt: nowMs,
  };
  if (instruction !== undefined) set['instruction'] = instruction;
  const rows = await db
    .update(stepEditTasks)
    .set(set)
    .where(
      and(
        eq(stepEditTasks.id, id),
        inArray(stepEditTasks.status, ['stopped', 'failed', 'paused_repair']),
      ),
    )
    .returning();
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}

/**
 * Issue #95: atomically claim an `awaiting_input` task when the operator answers its direction
 * card, moving it to `running` so the diagnosis runner resumes Phase C. Returns the claimed row,
 * or null when the task was stopped / already resumed elsewhere (concurrency-safe CAS).
 *
 * `cardId` is accepted so the caller's contract mirrors the spec (`claimAwaitingInputForAnswer(taskId,
 * cardId)`); the durable card→task link lives on `agent_interaction_cards.task_id`, so this store
 * only needs the task-side CAS.
 *
 * P2-6: the CALLER (WP2 respond branch) must (a) verify the answered card's `task_id`/`node_id`
 * belongs to this task, and (b) refresh `base_revision` to the latest draft revision before
 * resuming Phase C — otherwise apply-time CAS may 409 on a stale revision. This store deliberately
 * stays a single-purpose CAS and does not read the draft.
 */
export async function claimAwaitingInputForAnswer(
  db: StepEditDb,
  taskId: string,
  cardId: string,
  nowMs: number,
): Promise<StepEditTask | null> {
  void cardId;
  const rows = await db
    .update(stepEditTasks)
    .set({ status: 'running', errorCode: null, expiresAt: null, updatedAt: nowMs })
    .where(and(eq(stepEditTasks.id, taskId), eq(stepEditTasks.status, 'awaiting_input')))
    .returning();
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}

/**
 * Fail every in-flight task a process restart orphaned, keeping draft + timeline so the operator
 * can still see it and retry. Returns the affected ids so the caller can append a `failed` event.
 */
export async function failInFlightStepEditTasks(
  db: StepEditDb,
  reason: string,
  nowMs: number,
): Promise<string[]> {
  const changed = await db
    .update(stepEditTasks)
    .set({ status: 'failed', errorCode: 'interrupted', expiresAt: nowMs + STEP_EDIT_TASK_TTL_MS, updatedAt: nowMs })
    .where(inArray(stepEditTasks.status, [...STEP_EDIT_IN_FLIGHT_STATUSES]))
    .returning({ id: stepEditTasks.id });
  void reason;
  return changed.map((row) => row.id);
}

/** Delete terminal tasks past their TTL *and their events* in one transaction. */
export async function pruneStepEditTasks(db: StepEditDb, nowMs: number): Promise<number> {
  return await db.transaction(async (tx) => {
    const removed = await tx
      .delete(stepEditTasks)
      .where(and(isNotNull(stepEditTasks.expiresAt), lt(stepEditTasks.expiresAt, nowMs)))
      .returning({ id: stepEditTasks.id });
    const ids = removed.map((row) => row.id);
    if (ids.length > 0) {
      await tx.delete(stepEditEvents).where(inArray(stepEditEvents.taskId, ids));
    }
    await tx.delete(stepEditEvents).where(
      sql`NOT EXISTS (SELECT 1 FROM ${stepEditTasks} WHERE ${stepEditTasks.id} = ${stepEditEvents.taskId})`,
    );
    return ids.length;
  });
}

/** The highest event seq already committed for a task (0 when none). */
export async function readMaxStepEditEventSeq(db: StepEditDb, taskId: string): Promise<number> {
  const rows = await db
    .select({ seq: stepEditEvents.seq })
    .from(stepEditEvents)
    .where(eq(stepEditEvents.taskId, taskId))
    .orderBy(desc(stepEditEvents.seq))
    .limit(1);
  return rows[0]?.seq ?? 0;
}

/**
 * Insert one event under a fixed seq. Returns false when that (taskId, seq) is already taken,
 * signalling the caller to resync past the real max and retry once.
 */
export async function insertStepEditEventRow(
  db: StepEditDb,
  taskId: string,
  seq: number,
  ts: number,
  kind: string,
  phase: string,
  payload: unknown,
): Promise<boolean> {
  const written = await db
    .insert(stepEditEvents)
    .values({ taskId, seq, ts, kind, phase, payload })
    .onConflictDoNothing({ target: [stepEditEvents.taskId, stepEditEvents.seq] })
    .returning({ seq: stepEditEvents.seq });
  return written.length > 0;
}

/** Every event with `seq > afterSeq`, ordered ascending (SSE reconnection replay). */
export async function readStepEditEventsAfterSeq(
  db: StepEditDb,
  taskId: string,
  afterSeq: number,
): Promise<Array<{ seq: number; ts: number; kind: string; phase: string; payload: unknown }>> {
  const rows = await db
    .select({
      seq: stepEditEvents.seq,
      ts: stepEditEvents.ts,
      kind: stepEditEvents.kind,
      phase: stepEditEvents.phase,
      payload: stepEditEvents.payload,
    })
    .from(stepEditEvents)
    .where(and(eq(stepEditEvents.taskId, taskId), gt(stepEditEvents.seq, afterSeq)))
    .orderBy(asc(stepEditEvents.seq));
  return rows.map((row) => ({
    seq: row.seq,
    ts: row.ts,
    kind: row.kind,
    phase: row.phase,
    payload: row.payload,
  }));
}
