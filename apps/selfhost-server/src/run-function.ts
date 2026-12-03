import { eq } from 'drizzle-orm';
import { runs } from '@secondloop/db/schema';
import {
  APPROVAL_SUBMITTED_EVENT,
  RUN_REQUESTED_EVENT,
  SANDBOX_RESULT_EVENT,
  awaitApproval,
  type ApprovalSubmittedData,
  type RunRequestedData,
  type SandboxResultData,
} from '@secondloop/adapters-selfhost';
import {
  GraphInterpreter,
  type ApprovalRequester,
  type BlackboardSnapshot,
  type GraphIR,
  type NodeExecutionContext,
  type NodeOutcome,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { DEFAULT_BUDGET, executeFastNode, startSandboxNode } from './executors.js';
import { loadApprovalDecision } from './approvals.js';
import { loadSandboxArtifact } from './sandbox-results.js';

/**
 * One Inngest function per run.
 *
 * The whole graph walk happens inside a single durable function rather than one
 * function per node. That choice is what makes `branch_select` work: the decision
 * changes which nodes run *next*, and a per-node fan-out would have already enqueued
 * the losing branch before the human answered.
 *
 * Durability comes from wrapping the side-effecting units — sandbox dispatch and the
 * approval wait — in memoized steps. The pure planning around them is re-executed on
 * every replay, which is safe because it depends only on the frozen graph and the
 * artifacts already recorded.
 */

export function createRunFunction(deps: Dependencies) {
  return deps.inngest.createFunction(
    {
      id: 'secondloop-run',
      // One run must never overlap itself: a second in-flight execution would replay the
      // same steps against the same artifacts and double-dispatch sandbox jobs.
      concurrency: { limit: 1, key: 'event.data.runId' },
      retries: 2,
      triggers: [{ event: RUN_REQUESTED_EVENT }],
    },
    async ({ event, step }) => {
      const data = event.data as RunRequestedData;
      const runId = data.runId;

      const row = await step.run('load-run', async () => {
        const found = await deps.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
        const run = found[0];
        if (run === undefined) throw new Error(`run ${runId} disappeared`);
        return {
          graph: run.graphSnapshot,
          blackboard: run.blackboardSnapshot,
          workspaceId: run.workspaceId,
          startNodeIds: data.startNodeIds,
        };
      });

      const highestSeq = await step.run('load-seq', async () => {
        const published = await deps.eventBus.replayAfterSeq(runId, 0);
        return published.reduce((max, item) => Math.max(max, item.seq), 0);
      });

      const interpreter = new GraphInterpreter({
        sandbox: deps.sandbox,
        eventBus: deps.eventBus,
        repository: deps.repository,
      });

      const executeNode = async (context: NodeExecutionContext): Promise<NodeOutcome> => {
        if (context.planned.node.executionTier === 'fast') {
          const outcome = await executeFastNode(deps, context);
          // Record the row the cache lookup reads. Without it every run recomputes every
          // fast node, and the "unchanged input is a 100% cache hit" criterion can never
          // hold no matter how correct the input hash is.
          if (outcome.status === 'succeeded') {
            await step.run(`record:${context.planned.node.id}`, async () => {
              await deps.recordArtifact(outcome.artifact);
            });
          }
          return outcome;
        }

        // Dispatch is the expensive, non-idempotent unit, so it is memoized on
        // (run, node, attempt): a replay after a crash reuses the same job instead of
        // starting a second container.
        const job = await step.run(`dispatch:${context.planned.node.id}`, async () =>
          startSandboxNode(deps, context),
        );

        // The container reports over the signed callback, which records the row and
        // emits `secondloop/sandbox.result`. Waiting on the event rather than polling
        // keeps the run durable across a control-plane restart.
        const delivered = await step.waitForEvent(`await:${context.planned.node.id}`, {
          event: SANDBOX_RESULT_EVENT,
          // Same source as the executor's wall clock: a shorter wait here would abandon a
          // node the executor still considers healthy, and the two must not drift.
          timeout: `${context.planned.node.budget?.timeoutSec ?? DEFAULT_BUDGET.timeoutSec}s`,
          if: `async.data.runId == "${context.runId}" && async.data.nodeId == "${context.planned.node.id}"`,
        });

        if (delivered === null) {
          // Nobody reported back in time. Kill the container so it cannot keep burning
          // CPU or hold a session after the run has given up on it.
          await step.run(`kill:${context.planned.node.id}`, async () => {
            await deps.sandbox.killJob(job.jobId);
          });
          return { status: 'timed_out', error: `node ${context.planned.node.id} timed out` };
        }

        const reported = delivered.data as SandboxResultData;
        if (reported.status !== 'succeeded') {
          return {
            status: reported.status === 'aborted' ? 'aborted' : 'failed',
            error: reported.error ?? `sandbox reported ${reported.status}`,
          };
        }

        // The callback only records the row; the artifacts are read back from it so a
        // replayed step sees the same envelope rather than a fresh one.
        const artifact = await step.run(`collect:${context.planned.node.id}`, async () =>
          loadSandboxArtifact(deps, context.runId, context.planned.node.id),
        );
        if (artifact === null) {
          return {
            status: 'failed',
            error: `sandbox reported success but recorded no artifact for ${context.planned.node.id}`,
          };
        }
        return { status: 'succeeded', artifact };
      };

      const requestApproval: ApprovalRequester = async (request) =>
        awaitApproval(
          {
            // `step.run` hands back a JSON-normalised value; the checkpoint layer only
            // stores plain payloads, so the cast is at the boundary rather than spread
            // through the interpreter.
            step: <T>(id: string, work: () => Promise<T>) =>
              step.run(id, work) as unknown as Promise<T>,
            waitForApproval: async (params) => {
              const received = await step.waitForEvent(params.stepId, {
                event: APPROVAL_SUBMITTED_EVENT,
                timeout: params.timeout,
                // Match on both keys: a run can have several checkpoints, and a decision
                // for one node must never satisfy another's wait.
                if: `async.data.runId == "${params.runId}" && async.data.nodeId == "${params.nodeId}"`,
              });
              return received === null ? null : (received.data as ApprovalSubmittedData);
            },
          },
          {
            runId,
            nodeId: request.nodeId,
            attempt: request.attempt,
            // Long enough for an operator to answer after a night's sleep; the plan's
            // cross-day acceptance criterion needs this to survive a restart.
            timeout: '7d',
            loadApproval: (targetRunId, nodeId, attempt) =>
              loadApprovalDecision(deps, targetRunId, nodeId, attempt),
          },
        );

      const result = await interpreter.run({
        runId,
        graph: row.graph as GraphIR,
        blackboard: row.blackboard as BlackboardSnapshot,
        workspaceId: row.workspaceId,
        startSeq: highestSeq,
        ...(row.startNodeIds === undefined ? {} : { startNodeIds: row.startNodeIds }),
        executeNode,
        requestApproval,
      });

      await step.run('finish', async () => {
        await deps.db
          .update(runs)
          .set({
            status: result.status === 'succeeded' ? 'succeeded' : 'failed',
            updatedAt: new Date(),
          })
          .where(eq(runs.id, runId));
      });

      return { runId, status: result.status, executed: result.executed.length };
    },
  );
}
