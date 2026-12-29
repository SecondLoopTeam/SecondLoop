import {
  buildModelSnapshotV1,
  resolveRunModels,
  type ApprovalPayload,
  type BlackboardSnapshot,
  type DurableRunnerPort,
  type GraphIR,
  type ModelCatalogPort,
  type ModelResolutionPort,
  type RunModelCatalog,
  type RunModelSnapshotV1,
  type SendSandboxResultParams,
  type TriggerRunParams,
  type WorkflowEvent,
  mcpToolListHash,
  mcpToolSchemaSignature,
  type McpCatalogPort,
  type McpServerStorePort,
  type RunMcpSnapshotServer,
  type RunMcpSnapshotV1,
} from '@secondloop/core';
import { approvals, artifacts, canvasEvents, runs, sandboxResults, workflowEvents } from '@secondloop/db/schema';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { RepositoryDb } from '@secondloop/db';
import {
  APPROVAL_SUBMITTED_EVENT,
  RUN_REQUESTED_EVENT,
  SANDBOX_RESULT_EVENT,
  toApprovalEventData,
} from './inngest.js';
import { scrubRunText } from '../secret-registry.js';
import { scrubProcessSummary } from '../process-summary-scrub.js';

/**
 * `DurableRunnerPort` over the durable workflow event sink.
 *
 * Every method is idempotent through a single atomic statement, never through an
 * in-memory guard: the port is called from HTTP handlers that may be retried,
 * delivered twice concurrently, or replayed after a crash, and only the database
 * survives all three.
 *
 * Postgres decides *whether* a delivery is new (`INSERT ... ON CONFLICT DO NOTHING`).
 * If a process dies after that insert but before the workflow event is sent, a retry
 * recovers the missing event from the stored row (and skips when the event row is
 * already present), so the gap between durable state and delivery is self-healing.
 */

export interface DurableRunnerProbe {
  countRuns(runId: string): Promise<number>;
  countSandboxResultApplications(runId: string, nodeId: string, attempt: number): Promise<number>;
  countHumanSignals(runId: string, nodeId: string, attempt: number): Promise<number>;
}

export interface WorkflowEventSink {
  send(event: WorkflowEvent): Promise<unknown>;
  /**
   * Optional durable outbox hook. When present, the business row and its workflow event are
   * written in the same short transaction, so a crash before `send` cannot lose the event.
   */
  enqueueEventInTx?(tx: RepositoryDb, event: WorkflowEvent): Promise<void>;
}

export interface SelfhostDurableRunnerOptions {
  db: RepositoryDb;
  /** Issue #181: engine-agnostic event delivery (local scheduler runtime in desktop mode). */
  eventSink: WorkflowEventSink;
  /**
   * Issue #64 (Ticket 3): the workspace model catalogue used to freeze `runs.model_snapshot`
   * in the same insert as `graph_snapshot`. Optional so historical unit doubles that only test
   * the event payload keep working; production `deps.ts` always wires it.
   */
  catalog?: ModelCatalogPort & Pick<ModelResolutionPort, 'ready'>;
  /**
   * Issue #89: MCP server store + tool catalogue used to freeze `runs.mcp_snapshot` in the same
   * insert as `graph_snapshot`. Optional so historical unit doubles that only test the event
   * payload keep working; production `deps.ts` always wires both.
   */
  mcpStore?: McpServerStorePort;
  mcpCatalog?: McpCatalogPort;
}

/**
 * Hard cap on the container log persisted to `sandbox_results.logs` (Issue #52).
 *
 * The container's full log can be megabytes of repeated tool output; only enough to debug a
 * step is worth keeping, and the column is read on every node view. Truncation is by UTF-16
 * code unit, matching the route's own cap, so a value that already arrived bounded is kept
 * whole.
 */
export const MAX_PERSISTED_LOG_CHARS = 32_000;

export interface SelfhostDurableRunner {
  runner: DurableRunnerPort;
  probe: DurableRunnerProbe;
}

export function createSelfhostDurableRunner(
  options: SelfhostDurableRunnerOptions,
): SelfhostDurableRunner {
  const { db, eventSink, catalog, mcpStore, mcpCatalog } = options;

  async function sendEvent(event: WorkflowEvent): Promise<void> {
    await eventSink.send(event);
  }

  const enqueueEventInTx =
    eventSink.enqueueEventInTx === undefined
      ? undefined
      : eventSink.enqueueEventInTx.bind(eventSink);

  async function storedEvent(dedupeKey: string): Promise<typeof workflowEvents.$inferSelect | undefined> {
    const rows = await db
      .select()
      .from(workflowEvents)
      .where(eq(workflowEvents.dedupeKey, dedupeKey))
      .limit(1);
    return rows[0];
  }

  async function eventWasSent(dedupeKey: string): Promise<boolean> {
    const row = await storedEvent(dedupeKey);
    return row !== undefined && row.dispatchedAt !== null;
  }

  /**
   * `onConflictDoNothing()` with no explicit target catches *any* unique violation,
   * which is what both `approvals` and `sandbox_results` need: each carries a
   * primary key plus a separate idempotency-key index, and a replayed delivery can
   * collide on either one. Naming a single target would let the other slip through
   * as a thrown error instead of a quiet no-op.
   *
   * The return type is `unknown[]` because the three call sites project different
   * columns; only "did a row come back" is ever read.
   */
  async function insertOnce(insert: () => Promise<unknown[]>): Promise<boolean> {
    const rows = await insert();
    return rows.length > 0;
  }

  function triggerEventFromRow(
    existing: typeof runs.$inferSelect,
    eventId = `run:${existing.id}`,
  ): WorkflowEvent {
    return {
      id: eventId,
      name: RUN_REQUESTED_EVENT,
      data: {
        runId: existing.id,
        workspaceId: existing.workspaceId,
        ...(existing.startNodeIds === null || existing.startNodeIds === undefined
          ? {}
          : { startNodeIds: existing.startNodeIds }),
        ...(existing.baseRunId === null || existing.baseRunId === undefined
          ? {}
          : { baseRunId: existing.baseRunId }),
        ...(existing.trialScope === null || existing.trialScope === undefined
          ? {}
          : { trialScope: existing.trialScope }),
        ...(existing.retryItemKeys === null || existing.retryItemKeys === undefined
          ? {}
          : { itemSeedKeys: existing.retryItemKeys }),
        ...(existing.frozenLists === null || existing.frozenLists === undefined
          ? {}
          : { frozenLists: existing.frozenLists }),
      },
    };
  }

  function sandboxResultEventFromRow(
    existing: typeof sandboxResults.$inferSelect,
  ): WorkflowEvent {
    return {
      id: `sandbox-result:${existing.idempotencyKey}`,
      name: SANDBOX_RESULT_EVENT,
      data: {
        runId: existing.runId,
        nodeId: existing.nodeId,
        attempt: existing.attempt,
        ...(existing.itemKey === '' ? {} : { itemKey: existing.itemKey }),
        idempotencyKey: existing.idempotencyKey,
        status: existing.status,
        ...(existing.error === null ? {} : { error: existing.error }),
      },
    };
  }

  function approvalEventFromRow(existing: typeof approvals.$inferSelect): WorkflowEvent {
    return {
      id: `approval:${existing.idempotencyKey}`,
      name: APPROVAL_SUBMITTED_EVENT,
      data: toApprovalEventData({
        runId: existing.runId,
        nodeId: existing.nodeId,
        ...(existing.itemKey === '' ? {} : { itemKey: existing.itemKey }),
        attempt: existing.attempt,
        decision: existing.decision as ApprovalPayload['decision'],
        actorId: existing.actorId,
        idempotencyKey: existing.idempotencyKey,
        ...(existing.selectedBranchNodeId === null
          ? {}
          : { selectedBranchNodeId: existing.selectedBranchNodeId }),
        ...(existing.annotations === null ? {} : { annotations: existing.annotations }),
        ...(existing.revisionInstruction === null
          ? {}
          : { revisionInstruction: existing.revisionInstruction }),
      }),
    };
  }

  async function recoverTriggerEvent(existing: typeof runs.$inferSelect): Promise<void> {
    // Only a non-terminal business row may be recovered. A duplicate trigger for a finished
    // run is a no-op; never restart it with the retry request's new scope/instruction (F03).
    if (existing.status !== 'queued' && existing.status !== 'running') return;
    const eventId = `run:${existing.id}`;
    const stored = await storedEvent(eventId);
    if (stored !== undefined) {
      if (stored.dispatchedAt !== null) return;
      await sendEvent({
        id: stored.dedupeKey ?? eventId,
        name: stored.name,
        data: stored.data,
        ts: stored.ts,
      });
      return;
    }
    const event = triggerEventFromRow(existing);
    if (enqueueEventInTx !== undefined) {
      await db.transaction(async (tx) => {
        await enqueueEventInTx(tx, event);
      });
    }
    await sendEvent(event);
  }

  const runner: DurableRunnerPort = {
    async triggerRun(params: TriggerRunParams): Promise<void> {
      const {
        runId,
        graphSnapshot,
        blackboardSnapshot,
        startNodeIds,
        scope,
        baseRunId,
        revisionInstruction,
        humanRelay,
        trialScope,
        itemSeedKeys,
        frozenLists,
        forceExecuteNodeIds,
        imageStepIds,
      } = params;

      const workspaceId = workspaceIdFor(graphSnapshot);

      // Idempotency first, snapshot second (review P2-4). A duplicate trigger — a replay, a
      // concurrent retry, a double HTTP delivery — must stay a silent no-op even when the
      // catalogue is momentarily unreadable. Building the snapshot before we know the row
      // exists turned what `ON CONFLICT DO NOTHING` would have swallowed into a thrown error.
      const existingRows = await db
        .select()
        .from(runs)
        .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId)))
        .limit(1);
      const existingRow = existingRows[0];
      if (existingRow !== undefined) {
        await recoverTriggerEvent(existingRow);
        return;
      }

      // Issue #64: freeze the model decisions at trigger time, in the same INSERT as the graph
      // snapshot. A rerun/resume of an existing run reuses that run's snapshot verbatim, so a
      // later settings change can never route mid-run or retried steps to a different model.
      const modelSnapshot = await snapshotForTrigger({
        db,
        catalog,
        graphSnapshot,
        baseRunId,
        imageStepIds,
      });

      // Issue #89: freeze the MCP server/tool configuration the referenced steps will call, in
      // the same INSERT. A rerun/resume inherits the base run's snapshot verbatim. The frozen
      // graph is annotated with each step's server configVersion + tool schema hash so the
      // planner folds a tool upgrade or config change into the step's inputHash.
      const mcpSnapshot = await snapshotMcpForTrigger({
        db,
        ...(mcpStore === undefined ? {} : { mcpStore }),
        ...(mcpCatalog === undefined ? {} : { mcpCatalog }),
        graphSnapshot,
        baseRunId,
      });
      const frozenGraph = withMcpBindings(graphSnapshot, mcpSnapshot);

      const runValues = {
        id: runId,
        // A run's workspace is fixed at trigger time; the graph snapshot is the
        // only record of what the run was asked to do, so it is frozen here.
        workspaceId,
        graphId: frozenGraph.graphId,
        graphVersion: frozenGraph.version,
        graphSnapshot: frozenGraph,
        blackboardSnapshot,
        // Frozen here as well as sent on the event: a replay reads the row, and the
        // event is gone by then. Without this a rerun's start set was lost the moment
        // the function re-entered, so it walked the whole graph — and a rerun of a
        // sandbox step then dispatched with an empty upstream, because the earlier
        // artifacts were never carried into the new run.
        ...(startNodeIds === undefined ? {} : { startNodeIds }),
        ...(baseRunId === undefined ? {} : { baseRunId }),
        ...(trialScope === undefined ? {} : { trialScope }),
        ...(itemSeedKeys === undefined ? {} : { retryItemKeys: itemSeedKeys }),
        ...(frozenLists === undefined ? {} : { frozenLists }),
        // Same row insert as graph_snapshot: both columns commit or roll back together.
        modelSnapshot,
        mcpSnapshot,
        status: 'queued',
      };
      const insertNewRun = (target: RepositoryDb) =>
        target
          .insert(runs)
          .values(runValues)
          .onConflictDoNothing()
          .returning({ id: runs.id });
      const event: WorkflowEvent = {
        // A stable id makes the send itself idempotent for the server's dedupe window.
        id: `run:${runId}`,
        name: RUN_REQUESTED_EVENT,
        data: {
          runId,
          workspaceId,
          ...(startNodeIds === undefined ? {} : { startNodeIds }),
          ...(scope === undefined ? {} : { scope }),
          ...(baseRunId === undefined ? {} : { baseRunId }),
          // Not written to a run column, same reasoning as `scope`: Inngest replays the same
          // event payload into every step, so the steer/relay is as stable as a frozen column
          // without a migration for a value that never changes after trigger.
          ...(revisionInstruction === undefined ? {} : { revisionInstruction }),
          ...(humanRelay === undefined ? {} : { humanRelay }),
          ...(trialScope === undefined ? {} : { trialScope }),
          ...(itemSeedKeys === undefined ? {} : { itemSeedKeys }),
          ...(frozenLists === undefined ? {} : { frozenLists }),
          // Same reasoning as `scope`: event-only per-delivery fact, never a run column.
          ...(forceExecuteNodeIds === undefined ? {} : { forceExecuteNodeIds }),
        },
      };

      let inserted = false;
      if (enqueueEventInTx !== undefined) {
        await db.transaction(async (tx) => {
          const rows = await insertNewRun(tx);
          inserted = rows.length > 0;
          if (inserted) await enqueueEventInTx(tx, event);
        });
      } else {
        inserted = await insertOnce(() => insertNewRun(db));
      }

      // A concurrent duplicate lost the insert race: recover its event only if the first
      // writer never got to deliver it.
      if (!inserted) {
        const raced = await db
          .select()
          .from(runs)
          .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId)))
          .limit(1);
        const racedRow = raced[0];
        if (racedRow !== undefined) await recoverTriggerEvent(racedRow);
        return;
      }

      await sendEvent(event);
    },

    async sendHumanSignal(
      runId: string,
      nodeId: string,
      attempt: number,
      decision: ApprovalPayload,
      itemKey?: string,
    ): Promise<void> {
      const approvalKey = itemKey ?? '';
      const event: WorkflowEvent = {
        id: `approval:${decision.idempotencyKey}`,
        name: APPROVAL_SUBMITTED_EVENT,
        data: toApprovalEventData({
          runId,
          nodeId,
          ...(approvalKey === '' ? {} : { itemKey: approvalKey }),
          attempt,
          decision: decision.decision,
          actorId: decision.actorId,
          idempotencyKey: decision.idempotencyKey,
          ...(decision.selectedBranchNodeId === undefined
            ? {}
            : { selectedBranchNodeId: decision.selectedBranchNodeId }),
          ...(decision.annotations === undefined ? {} : { annotations: decision.annotations }),
          ...(decision.revisionInstruction === undefined
            ? {}
            : { revisionInstruction: decision.revisionInstruction }),
        }),
      };

      // Issue #191 [P0] S1/S2/S7: resolve the EXACT artifact(s) this decision is about, inside
      // the trusted run's own workspace, never a value supplied by the request. Returns every
      // target id + the primary/display id to record on the approval row; null when nothing can
      // be bound → the caller fails closed rather than silently skipping (no wide match).
      const resolveArtifactTargets = async (
        executor: RepositoryDb,
      ): Promise<{ primaryId: string; allIds: string[]; workspaceId: string } | null> => {
        const runRows = await executor
          .select({ workspaceId: runs.workspaceId })
          .from(runs)
          .where(eq(runs.id, runId))
          .limit(1);
        const workspaceId = runRows[0]?.workspaceId;
        if (workspaceId === undefined) return null;
        // 1) ALL rows this run owns for exactly (node, item, attempt). One attempt can hold both
        //    an `origin='manual'` edit and the `origin='ai'`/`run` draft; every one of them must
        //    be invalidated (`limit(1)` would leave the other selectable, letting a rejected
        //    version shadow the fresh AI artifact).
        const direct = await executor
          .select({ id: artifacts.id, origin: artifacts.origin })
          .from(artifacts)
          .where(
            and(
              eq(artifacts.workspaceId, workspaceId),
              eq(artifacts.runId, runId),
              eq(artifacts.nodeId, nodeId),
              eq(artifacts.itemKey, approvalKey),
              eq(artifacts.attempt, attempt),
            ),
          )
          .orderBy(desc(artifacts.createdAt), desc(artifacts.id));
        if (direct.length > 0) {
          const primary = direct.find((row) => row.origin !== 'manual') ?? direct[0]!;
          return { primaryId: primary.id, allIds: direct.map((row) => row.id), workspaceId };
        }
        // 2) A borrowed artifact: this run published an `artifact_ready` / `checkpoint_waiting`
        //    event naming the source artifact id. Whole-step lookups MUST filter
        //    `item_key IS NULL`, otherwise a whole-step reject could match a per-item
        //    (`itemKey='e1'`) event and invalidate an unrelated item artifact.
        const evRows = await executor
          .select({
            kind: canvasEvents.kind,
            payload: canvasEvents.payload,
            attempt: canvasEvents.attempt,
          })
          .from(canvasEvents)
          .where(
            and(
              eq(canvasEvents.runId, runId),
              eq(canvasEvents.nodeId, nodeId),
              approvalKey === ''
                ? isNull(canvasEvents.itemKey)
                : eq(canvasEvents.itemKey, approvalKey),
            ),
          )
          .orderBy(desc(canvasEvents.seq));
        const named = evRows
          .filter((row) => row.kind === 'artifact_ready' || row.kind === 'checkpoint_waiting')
          .map((row) => {
            const payload = row.payload as Record<string, unknown> | null;
            const id = payload?.['artifactId'];
            return typeof id === 'string' && id !== '' ? { attempt: row.attempt, id } : null;
          })
          .filter((entry): entry is { attempt: number; id: string } => entry !== null);
        // Exact-attempt match first. Only when there is no event for this attempt AND no newer
        // attempt event do we fall back to the newest event; a late reject for an old attempt
        // must never match (and poison) a newer valid attempt's artifact.
        const sameAttempt = named.find((entry) => entry.attempt === attempt);
        const hasNewerAttempt = named.some((entry) => entry.attempt > attempt);
        const chosen = sameAttempt ?? (hasNewerAttempt ? undefined : named[0]);
        if (chosen === undefined) return null;
        // Verify the borrowed id really belongs to the trusted run's workspace (S1 depth).
        const src = await executor
          .select({ id: artifacts.id })
          .from(artifacts)
          .where(and(eq(artifacts.id, chosen.id), eq(artifacts.workspaceId, workspaceId)))
          .limit(1);
        if (src.length === 0) return null;
        return { primaryId: chosen.id, allIds: [chosen.id], workspaceId };
      };

      let inserted = false;
      // The approval row and (for a reject) the artifact invalidation commit in ONE transaction:
      // a crash can never leave a stored reject whose artifact stays cacheable. The invalidation
      // is monotonic (true never flips back) and scoped to the exact id(s) + trusted workspace, so
      // a rejected row's historical identity survives for preview/download while never being reused.
      await db.transaction(async (tx) => {
        let artifactId: string | null = null;
        let allIds: string[] = [];
        let boundWorkspaceId: string | null = null;
        if (decision.decision === 'reject') {
          const targets = await resolveArtifactTargets(tx);
          if (targets === null) {
            // Fail closed: an unresolvable reject must not be silently accepted, and must never
            // fall back to a broad UPDATE. Throwing rolls the approval row back with it.
            throw new Error(
              `cannot bind reject to an artifact (run=${runId} node=${nodeId} item=${approvalKey} attempt=${attempt})`,
            );
          }
          artifactId = targets.primaryId;
          allIds = targets.allIds;
          boundWorkspaceId = targets.workspaceId;
        }
        const approvalValues = {
          runId,
          nodeId,
          itemKey: approvalKey,
          attempt,
          decision: decision.decision,
          selectedBranchNodeId: decision.selectedBranchNodeId ?? null,
          annotations: decision.annotations ?? null,
          revisionInstruction: decision.revisionInstruction ?? null,
          actorId: decision.actorId,
          idempotencyKey: decision.idempotencyKey,
          artifactId,
        };
        const rows = await tx
          .insert(approvals)
          .values(approvalValues)
          .onConflictDoNothing()
          .returning({ idempotencyKey: approvals.idempotencyKey });
        inserted = rows.length > 0;
        if (inserted && allIds.length > 0 && boundWorkspaceId !== null) {
          const updated = await tx
            .update(artifacts)
            .set({ invalidated: true })
            .where(and(inArray(artifacts.id, allIds), eq(artifacts.workspaceId, boundWorkspaceId)))
            .returning({ id: artifacts.id });
          if (updated.length !== allIds.length) {
            // Fail closed: the invalidation did not hit every bound row in this workspace.
            throw new Error(
              `cannot invalidate bound artifacts (run=${runId} node=${nodeId} item=${approvalKey} attempt=${attempt} expected=${String(allIds.length)} actual=${String(updated.length)})`,
            );
          }
        }
        if (inserted && enqueueEventInTx !== undefined) {
          await enqueueEventInTx(tx, event);
        }
      });

      if (!inserted) {
        // The row's primary key — not the retry request's freshly generated key — identifies
        // the decision that was already stored. Recover its original event from the row.
        const existingRows = await db
          .select()
          .from(approvals)
          .where(
            and(
              eq(approvals.runId, runId),
              eq(approvals.nodeId, nodeId),
              eq(approvals.itemKey, approvalKey),
              eq(approvals.attempt, attempt),
            ),
          )
          .limit(1);
        const existing = existingRows[0];
        if (existing === undefined) return;
        // A stored reject must have its bound artifact invalidated. Re-applying it here heals a
        // pre-atomic row (written before this change) and is idempotent; it never revives bytes
        // because invalidation is monotonic.
        if (existing.decision === 'reject' && existing.artifactId != null) {
          const wsRows = await db
            .select({ workspaceId: runs.workspaceId })
            .from(runs)
            .where(eq(runs.id, runId))
            .limit(1);
          const wsId = wsRows[0]?.workspaceId;
          if (wsId === undefined) {
            throw new Error(
              `cannot heal reject: run ${runId} workspace unknown (artifactId=${existing.artifactId})`,
            );
          }
          const healed = await db
            .update(artifacts)
            .set({ invalidated: true })
            .where(and(eq(artifacts.id, existing.artifactId), eq(artifacts.workspaceId, wsId)))
            .returning({ id: artifacts.id });
          if (healed.length === 0) {
            throw new Error(
              `cannot heal reject: artifact ${existing.artifactId} not found in workspace ${wsId}`,
            );
          }
        }
        const recoveryEvent = approvalEventFromRow(existing);
        const stored = await storedEvent(recoveryEvent.id ?? '');
        if (stored !== undefined && stored.dispatchedAt !== null) return;
        if (stored === undefined && enqueueEventInTx !== undefined) {
          await db.transaction(async (tx) => {
            await enqueueEventInTx(tx, recoveryEvent);
          });
        }
        await sendEvent(recoveryEvent);
        return;
      }

      await sendEvent(event);
    },

    async sendSandboxResult(params: SendSandboxResultParams): Promise<void> {
      const { runId, nodeId, attempt, idempotencyKey, status, itemKey } = params;

      // Issue #33 WP5: the container's reported error and each artifact's summary are output
      // text that may echo a sensitive value. Scrub them against the run's known secrets here,
      // before the row and the durable event are written — `sandbox_results` is a read surface
      // for the run view, so it must never hold a plaintext.
      const error = params.error === undefined ? undefined : scrubRunText(runId, params.error);
      const artifacts =
        params.artifacts === undefined
          ? []
          : params.artifacts.map((artifact) => ({
              ...artifact,
              summary: scrubRunText(runId, artifact.summary),
            }));
      // Issue #42 P0-2: `sandbox_results` is durable, so the process summary must be scrubbed
      // recursively here as well — never persist a plaintext echoed by a failed tool/script.
      const processSummary =
        params.processSummary === undefined || params.processSummary === null
          ? null
          : scrubProcessSummary(runId, params.processSummary);
      // Issue #52: the container log is the same durable read surface as error/summary, so it
      // is scrubbed against the run's known secrets and capped here even though the container
      // already scrubbed it once — a defense in depth against a caller that bypassed the
      // container path. Never a plaintext, never unbounded.
      const logs =
        params.logs === undefined ? null : scrubRunText(runId, params.logs).slice(0, MAX_PERSISTED_LOG_CHARS);

      const resultKey = itemKey ?? '';
      const resultValues = {
        runId,
        nodeId,
        attempt,
        itemKey: resultKey,
        idempotencyKey,
        status,
        artifacts,
        usage: params.usage ?? null,
        error: error ?? null,
        // Issue #42: the container's compact process summary lands on
        // `sandbox_results.process_summary` for WP4 to aggregate, scrubbed above.
        processSummary,
        // Issue #52: desensitised, truncated container log for the node drawer.
        logs,
      };
      const event: WorkflowEvent = {
        id: `sandbox-result:${idempotencyKey}`,
        name: SANDBOX_RESULT_EVENT,
        data: {
          runId,
          nodeId,
          attempt,
          ...(resultKey === '' ? {} : { itemKey: resultKey }),
          idempotencyKey,
          status,
          ...(error === undefined ? {} : { error }),
        },
      };

      let inserted = false;
      if (enqueueEventInTx !== undefined) {
        await db.transaction(async (tx) => {
          const rows = await tx
            .insert(sandboxResults)
            .values(resultValues)
            .onConflictDoNothing()
            .returning({ idempotencyKey: sandboxResults.idempotencyKey });
          inserted = rows.length > 0;
          if (inserted) await enqueueEventInTx(tx, event);
        });
      } else {
        inserted = await insertOnce(() =>
          db
            .insert(sandboxResults)
            .values(resultValues)
            .onConflictDoNothing()
            .returning({ idempotencyKey: sandboxResults.idempotencyKey }),
        );
      }

      if (!inserted) {
        const existingRows = await db
          .select()
          .from(sandboxResults)
          .where(
            and(
              eq(sandboxResults.runId, runId),
              eq(sandboxResults.nodeId, nodeId),
              eq(sandboxResults.itemKey, resultKey),
              eq(sandboxResults.attempt, attempt),
            ),
          )
          .limit(1);
        const existing = existingRows[0];
        if (existing === undefined) return;
        const recoveryEvent = sandboxResultEventFromRow(existing);
        const stored = await storedEvent(recoveryEvent.id ?? '');
        if (stored !== undefined && stored.dispatchedAt !== null) return;
        if (stored === undefined && enqueueEventInTx !== undefined) {
          await db.transaction(async (tx) => {
            await enqueueEventInTx(tx, recoveryEvent);
          });
        }
        await sendEvent(recoveryEvent);
        return;
      }

      await sendEvent(event);
    },
  };

  const probe: DurableRunnerProbe = {
    async countRuns(runId: string): Promise<number> {
      const rows = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(runs)
        .where(eq(runs.id, runId));
      return Number(rows[0]?.total ?? 0);
    },

    async countSandboxResultApplications(
      runId: string,
      nodeId: string,
      attempt: number,
    ): Promise<number> {
      const rows = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(sandboxResults)
        .where(
          and(
            eq(sandboxResults.runId, runId),
            eq(sandboxResults.nodeId, nodeId),
            eq(sandboxResults.attempt, attempt),
          ),
        );
      return Number(rows[0]?.total ?? 0);
    },

    async countHumanSignals(runId: string, nodeId: string, attempt: number): Promise<number> {
      const rows = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(approvals)
        .where(
          and(
            eq(approvals.runId, runId),
            eq(approvals.nodeId, nodeId),
            eq(approvals.attempt, attempt),
          ),
        );
      return Number(rows[0]?.total ?? 0);
    },
  };

  return { runner, probe };
}

/**
 * Build (or reuse) the `runs.model_snapshot` written alongside `graph_snapshot`.
 *
 * - A rerun/resume continues `baseRunId`, so it copies that run's frozen snapshot unchanged
 *   rather than re-resolving against the settings centre's current defaults.
 * - A fresh run resolves every step once from one catalogue batch (using the skill-derived
 *   `imageStepIds` the caller already folded into `graphSnapshot`), and delegates to the shared
 *   pure `buildModelSnapshotV1` writer.
 * - No catalogue (pre-#64 unit doubles) writes `null`; historical runs stay nullable.
 */
async function snapshotForTrigger(params: {
  db: RepositoryDb;
  catalog: (ModelCatalogPort & Pick<ModelResolutionPort, 'ready'>) | undefined;
  graphSnapshot: GraphIR;
  baseRunId: string | undefined;
  imageStepIds: readonly string[] | undefined;
}): Promise<RunModelSnapshotV1 | null> {
  const { db, catalog, graphSnapshot, baseRunId, imageStepIds } = params;
  if (catalog === undefined) return null;

  if (baseRunId !== undefined) {
    const rows = await db
      .select({ modelSnapshot: runs.modelSnapshot })
      .from(runs)
      .where(and(eq(runs.id, baseRunId), eq(runs.workspaceId, workspaceIdFor(graphSnapshot))))
      .limit(1);
    const inherited = normalizeModelSnapshot(rows[0]?.modelSnapshot);
    if (inherited !== null) return inherited;
  }

  const [models, providers, defaults] = await Promise.all([
    catalog.listModels(),
    catalog.listProviders().catch(() => []),
    catalog.readDefaults(),
  ]);
  const providerEnabled = new Map(providers.map((provider) => [provider.id, provider.enabled]));
  const modelCatalog: RunModelCatalog = {
    models: models.map((model) => ({
      modelId: model.id,
      modelKey: model.modelKey,
      displayName: model.displayName,
      kind: model.kind,
      providerId: model.providerId,
      providerName: model.providerName,
      protocol: model.protocol,
      enabled: model.enabled,
      ...(providerEnabled.has(model.providerId)
        ? { providerEnabled: providerEnabled.get(model.providerId) }
        : {}),
      capabilities: model.capabilities,
      defaults: model.defaults,
      visionState: model.visionState,
    })),
    defaults: {
      ...(defaults.llmModelId === undefined || defaults.llmModelId === null
        ? {}
        : { llm: defaults.llmModelId }),
      ...(defaults.imageModelId === undefined || defaults.imageModelId === null
        ? {}
        : { image: defaults.imageModelId }),
    },
    ...(imageStepIds === undefined || imageStepIds.length === 0 ? {} : { imageStepIds }),
  };
  const refs = new Set<string>();
  if (modelCatalog.defaults?.llm !== undefined) refs.add(modelCatalog.defaults.llm);
  if (modelCatalog.defaults?.image !== undefined) refs.add(modelCatalog.defaults.image);
  for (const model of modelCatalog.models) refs.add(model.modelId);
  const readiness =
    refs.size === 0 ? [] : await catalog.ready([...refs]).catch(() => []);
  const resolved = resolveRunModels(graphSnapshot, modelCatalog, readiness);
  return buildModelSnapshotV1(
    graphSnapshot,
    resolved,
    { defaults: modelCatalog.defaults ?? {} },
    new Date(),
  );
}

/** Only a structurally valid v1 snapshot is reused; a null/legacy row builds fresh. */
function normalizeModelSnapshot(value: unknown): RunModelSnapshotV1 | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Partial<RunModelSnapshotV1>;
  if (candidate.version !== 1) return null;
  if (typeof candidate.resolvedAt !== 'string') return null;
  if (typeof candidate.steps !== 'object' || candidate.steps === null) return null;
  if (typeof candidate.defaults !== 'object' || candidate.defaults === null) return null;
  return candidate as RunModelSnapshotV1;
}

/**
 * A run's workspace comes from the graph snapshot's `graphId` owner in the cloud
 * build. Self-hosted installs are single-workspace, so the caller-supplied value is
 * threaded through the trigger event and this fallback only covers a direct call.
 */
function workspaceIdFor(_graph: GraphIR): string {
  return 'workspace-selfhost';
}

/** Re-exported so callers do not need to reach into `@secondloop/db` for the types. */
export type { BlackboardSnapshot, GraphIR };

/**
 * Build (or inherit) the `runs.mcp_snapshot` frozen alongside `graph_snapshot` (Issue #89).
 *
 * - No referenced MCP step ⇒ `null`, so every pre-#89 graph writes null and is unaffected.
 * - A rerun/resume continues `baseRunId`, so it copies that run's snapshot verbatim instead of
 *   re-reading the live server (which is exactly what makes drift detectable against it).
 * - Otherwise freeze, per referenced server, its name/transport/`version` and, per referenced
 *   tool, its `schemaHash`/`requiredParamsHash`. Credentials are structurally absent — only
 *   these hashes are copied, never a `credentialRefs` value.
 */
async function snapshotMcpForTrigger(params: {
  db: RepositoryDb;
  mcpStore?: McpServerStorePort;
  mcpCatalog?: McpCatalogPort;
  graphSnapshot: GraphIR;
  baseRunId: string | undefined;
}): Promise<RunMcpSnapshotV1 | null> {
  const { db, mcpStore, mcpCatalog, graphSnapshot, baseRunId } = params;
  if (mcpStore === undefined || mcpCatalog === undefined) return null;

  const refs = new Map<string, Set<string>>();
  // Issue #93: whole-server mounts on a `kind:'skill'` step. Their snapshot is server-level
  // only (no per-tool schema), so a `toolListHash` change never blocks a run.
  const skillMountServers = new Set<string>();
  for (const node of graphSnapshot.nodes) {
    if (node.nodeType !== 'step') continue;
    if (node.kind === 'mcp' && node.mcp !== undefined) {
      const toolNames = refs.get(node.mcp.serverId) ?? new Set<string>();
      toolNames.add(node.mcp.toolName);
      refs.set(node.mcp.serverId, toolNames);
      continue;
    }
    if (node.kind === 'skill' && node.mcpServers !== undefined) {
      for (const mount of node.mcpServers) skillMountServers.add(mount.serverId);
    }
  }
  if (refs.size === 0 && skillMountServers.size === 0) return null;

  const workspaceId = workspaceIdFor(graphSnapshot);

  if (baseRunId !== undefined) {
    const rows = await db
      .select({ mcpSnapshot: runs.mcpSnapshot })
      .from(runs)
      .where(and(eq(runs.id, baseRunId), eq(runs.workspaceId, workspaceId)))
      .limit(1);
    const inherited = normalizeMcpSnapshot(rows[0]?.mcpSnapshot);
    if (inherited !== null) return inherited;
  }

  const servers: RunMcpSnapshotServer[] = [];
  const allServerIds = [
    ...new Set([...refs.keys(), ...skillMountServers]),
  ].sort((a, b) => a.localeCompare(b));
  for (const serverId of allServerIds) {
    const server = await mcpStore.describe(workspaceId, serverId).catch(() => null);
    let toolListHash: string;
    let tools: RunMcpSnapshotServer['tools'];
    if (refs.has(serverId)) {
      // Deterministic `kind:'mcp'`: freeze the exact referenced tools and their schemas.
      tools = [];
      for (const toolName of [...(refs.get(serverId) ?? [])].sort()) {
        const schema = await mcpCatalog
          .getToolSchema(workspaceId, serverId, toolName)
          .catch(() => null);
        if (schema === null) continue;
        const signature = mcpToolSchemaSignature(schema.inputSchema);
        tools.push({
          name: toolName,
          schemaHash: signature.schemaHash,
          requiredParamsHash: signature.requiredParamsHash,
        });
      }
      toolListHash = mcpToolListHash(tools);
    } else {
      // Skill whole-server mount: freeze only the server-level `toolListHash` over the enabled
      // tools' name + schema hash; per-tool schemas stay out of the snapshot on purpose.
      const summaries = await mcpCatalog.listTools(workspaceId, serverId).catch(() => []);
      const hashed: Array<{ name: string; schemaHash: string }> = [];
      for (const summary of summaries) {
        const schema = await mcpCatalog
          .getToolSchema(workspaceId, serverId, summary.name)
          .catch(() => null);
        hashed.push({
          name: summary.name,
          schemaHash: mcpToolSchemaSignature(schema?.inputSchema).schemaHash,
        });
      }
      toolListHash = mcpToolListHash(hashed);
      tools = [];
    }
    servers.push({
      serverId,
      name: server?.name ?? serverId,
      transport: server?.config.transport ?? 'stdio',
      configVersion: server?.version ?? 0,
      toolListHash,
      tools,
    });
  }

  return { version: 1, servers };
}

/** Only a structurally valid v1 MCP snapshot is reused; a null/legacy row builds fresh. */
function normalizeMcpSnapshot(value: unknown): RunMcpSnapshotV1 | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Partial<RunMcpSnapshotV1>;
  if (candidate.version !== 1) return null;
  if (!Array.isArray(candidate.servers)) return null;
  return candidate as RunMcpSnapshotV1;
}

/**
 * Annotate each referenced MCP step on the frozen graph with its server config version and the
 * referenced tool's schema hash (from the just-built snapshot). The planner reads this private
 * annotation and folds it into the step's `inputHash` (`mcpBinding`), so a tool upgrade or a
 * server config bump invalidates that step's cache across runs.
 *
 * Returns the SAME graph object when there is nothing to annotate, so a non-MCP (or MCP-less)
 * graph's frozen snapshot stays byte- and identity-identical to before Issue #89.
 */
function withMcpBindings(graph: GraphIR, snapshot: RunMcpSnapshotV1 | null): GraphIR {
  if (snapshot === null) return graph;
  const hasMcp = graph.nodes.some(
    (node) => node.nodeType === 'step' && node.kind === 'mcp' && node.mcp !== undefined,
  );
  if (!hasMcp) return graph;
  const serverById = new Map(snapshot.servers.map((server) => [server.serverId, server] as const));
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      if (node.nodeType !== 'step' || node.kind !== 'mcp' || node.mcp === undefined) return node;
      const server = serverById.get(node.mcp.serverId);
      const tool = server?.tools.find((entry) => entry.name === node.mcp?.toolName);
      const mcpBinding = {
        serverId: node.mcp.serverId,
        toolName: node.mcp.toolName,
        ...(server === undefined ? {} : { configVersion: server.configVersion }),
        ...(tool === undefined ? {} : { toolSchemaHash: tool.schemaHash }),
      };
      return { ...node, mcpBinding };
    }),
  };
}
