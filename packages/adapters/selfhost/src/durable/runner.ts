import type {
  ApprovalPayload,
  BlackboardSnapshot,
  DurableRunnerPort,
  GraphIR,
  SendSandboxResultParams,
  TriggerRunParams,
} from '@secondloop/core';
import { approvals, runs, sandboxResults } from '@secondloop/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import type { Inngest } from 'inngest';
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
 * `DurableRunnerPort` on top of self-hosted Inngest.
 *
 * Every method is idempotent through a single atomic statement, never through an
 * in-memory guard: the port is called from HTTP handlers that may be retried,
 * delivered twice concurrently, or replayed after a crash, and only the database
 * survives all three.
 *
 * The split of responsibility is deliberate. Postgres decides *whether* a delivery
 * is new (`INSERT ... ON CONFLICT DO NOTHING`); Inngest only decides *when* work
 * runs. A send that fails after the row was written is therefore safe to retry —
 * the row is already there, and a second send is a no-op for the workflow engine.
 */

export interface DurableRunnerProbe {
  countRuns(runId: string): Promise<number>;
  countSandboxResultApplications(runId: string, nodeId: string, attempt: number): Promise<number>;
  countHumanSignals(runId: string, nodeId: string, attempt: number): Promise<number>;
}

export interface SelfhostDurableRunnerOptions {
  db: RepositoryDb;
  inngest: Inngest;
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
  const { db, inngest } = options;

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
      } = params;

      const inserted = await insertOnce(() =>
        db
          .insert(runs)
          .values({
            id: runId,
            // A run's workspace is fixed at trigger time; the graph snapshot is the
            // only record of what the run was asked to do, so it is frozen here.
            workspaceId: workspaceIdFor(graphSnapshot),
            graphId: graphSnapshot.graphId,
            graphVersion: graphSnapshot.version,
            graphSnapshot,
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
            status: 'queued',
          })
          .onConflictDoNothing()
          .returning({ id: runs.id }),
      );

      // A duplicate trigger is a no-op all the way down: the run already exists and
      // the workflow engine has already been told about it.
      if (!inserted) return;

      await inngest.send({
        // A stable id makes the send itself idempotent for the server's dedupe window.
        id: `run:${runId}`,
        name: RUN_REQUESTED_EVENT,
        data: {
          runId,
          workspaceId: workspaceIdFor(graphSnapshot),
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
      });
    },

    async sendHumanSignal(
      runId: string,
      nodeId: string,
      attempt: number,
      decision: ApprovalPayload,
      itemKey?: string,
    ): Promise<void> {
      // Persist first. If the event below is lost in the register-then-wait window,
      // the durable layer recovers the decision from this row.
      const inserted = await insertOnce(() =>
        db
          .insert(approvals)
          .values({
            runId,
            nodeId,
            itemKey: itemKey ?? '',
            attempt,
            decision: decision.decision,
            selectedBranchNodeId: decision.selectedBranchNodeId ?? null,
            annotations: decision.annotations ?? null,
            revisionInstruction: decision.revisionInstruction ?? null,
            actorId: decision.actorId,
            idempotencyKey: decision.idempotencyKey,
          })
          .onConflictDoNothing()
          .returning({ idempotencyKey: approvals.idempotencyKey }),
      );

      if (!inserted) return;

      await inngest.send({
        id: `approval:${decision.idempotencyKey}`,
        name: APPROVAL_SUBMITTED_EVENT,
        data: toApprovalEventData({
          runId,
          nodeId,
          ...(itemKey === undefined || itemKey === '' ? {} : { itemKey }),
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
      });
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

      const inserted = await insertOnce(() =>
        db
          .insert(sandboxResults)
          .values({
            runId,
            nodeId,
            attempt,
            itemKey: itemKey ?? '',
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
          })
          .onConflictDoNothing()
          .returning({ idempotencyKey: sandboxResults.idempotencyKey }),
      );

      if (!inserted) return;

      await inngest.send({
        id: `sandbox-result:${idempotencyKey}`,
        name: SANDBOX_RESULT_EVENT,
        data: {
          runId,
          nodeId,
          attempt,
          ...(itemKey === undefined || itemKey === '' ? {} : { itemKey }),
          idempotencyKey,
          status,
          ...(error === undefined ? {} : { error }),
        },
      });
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
 * A run's workspace comes from the graph snapshot's `graphId` owner in the cloud
 * build. Self-hosted installs are single-workspace, so the caller-supplied value is
 * threaded through the trigger event and this fallback only covers a direct call.
 */
function workspaceIdFor(_graph: GraphIR): string {
  return 'workspace-selfhost';
}

/** Re-exported so callers do not need to reach into `@secondloop/db` for the types. */
export type { BlackboardSnapshot, GraphIR };
