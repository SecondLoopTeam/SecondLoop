import { and, eq, inArray, ne } from 'drizzle-orm';
import { approvals, artifacts as artifactsTable, runs, sandboxResults } from '@secondloop/db/schema';
import {
  APPROVAL_SUBMITTED_EVENT,
  RUN_ABORTED_EVENT,
  RUN_REQUESTED_EVENT,
  SANDBOX_RESULT_EVENT,
  awaitApproval,
  type ApprovalSubmittedData,
  type RunRequestedData,
  type SandboxResultData,
} from '@secondloop/adapters-selfhost';
import {
  GraphInterpreter,
  onceOnlyEventKey,
  pickArtifactRow,
  type ApprovalRequester,
  type ArtifactEnvelope,
  type BlackboardSnapshot,
  type CanvasStreamEvent,
  type GraphIR,
  type NodeExecutionContext,
  type NodeOutcome,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  executeBuiltinTransform,
  executeFastStep,
  resolveDefaultActiveWallclockSec,
  startSandboxStep,
  stepPath,
} from './executors.js';
import { loadApprovalDecision } from './approvals.js';
import { withApprovedManualArtifact } from './artifact-routes.js';
import { loadRecordedSandboxResult, loadSandboxResult } from './sandbox-results.js';
import type { RecordedSandboxResult } from './sandbox-results.js';

/**
 * Unattended stall wait (ms), mirrored from `@secondloop/skill-runner`'s step-progress
 * constant so the outer durable wait extends by at most one full stall window while paused.
 * Kept local to avoid pulling the harness bundle into the server runtime.
 */
const DEFAULT_STALL_UNATTENDED_TIMEOUT_MS = 600_000;
/**
 * Floor for the paused extension of the outer durable wait: covers an attended 30-minute
 * operator takeover plus login/stall waits and slicing margin (Issue #23 P0-3).
 */
const DEFAULT_MAX_PAUSED_SEC = 3600;

function stallUnattendedTimeoutMs(): number {
  const raw = Number.parseInt(process.env.SECONDLOOP_STALL_UNATTENDED_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STALL_UNATTENDED_TIMEOUT_MS;
}

/** Default paused-wait cap (seconds) for `awaitSandboxResult`. */
export function resolveDefaultMaxPausedSec(sliceSec: number): number {
  const raw = Number.parseInt(process.env.SECONDLOOP_STEP_MAX_PAUSED_SEC ?? '', 10);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return Math.max(
    DEFAULT_MAX_PAUSED_SEC,
    Math.ceil(stallUnattendedTimeoutMs() / 1000) + sliceSec * 2,
  );
}

/**
 * Wait for a sandbox step's result without charging paused time against its budget
 * (Issue #23 WP2).
 *
 * The container reports over a signed callback that lands as a durable event *and* a row. The
 * wait polls in bounded slices (a bounded `waitForEvent` plus a row read) because a single
 * long wait drops events sent before it registers and holds a losing race in parallel waves.
 *
 * The difference from the pre-WP2 loop: when the node's active clock is paused for a human
 * (a browser login, a stall checkpoint, an operator takeover), a slice is *not* charged to
 * `budgetSec`. That is what stops a long pause from being killed by the outer wait before the
 * operator can answer. The total paused extension is capped by one stall window so a dead
 * control plane cannot park the loop forever; the stall timeout's own auto-stop ends the step
 * well before that cap.
 *
 * Steps are keyed on `iteration`, not on elapsed seconds, because paused slices do not advance
 * elapsed active seconds and would otherwise reuse — and memoize — the same step id.
 */
export async function awaitSandboxResult(params: {
  budgetSec: number;
  stepIdPrefix: string;
  sliceSec?: number;
  maxPausedSec?: number;
  loadRecorded: (iteration: number) => Promise<RecordedSandboxResult | null>;
  waitForSlice: (stepId: string, seconds: number) => Promise<RecordedSandboxResult | null>;
  isPaused: () => boolean;
  /**
   * Whether the node was aborted/killed out from under the wait (Issue #25 Cap5). Checked
   * before every slice so a stopped run returns `aborted` within one slice instead of
   * spinning to the node's whole budget. A `null` row is the primary signal; this catches
   * the kill-without-a-row case (the container was destroyed, so it can never report).
   */
  probeAbort?: () => Promise<boolean>;
}): Promise<RecordedSandboxResult | null> {
  const sliceSec = params.sliceSec ?? 15;
  // Long enough to cover a full 30-minute attended takeover plus waits/margin; the stall or
  // takeover auto-stop's own abort lands before this cap, so the loop returns the aborted row
  // rather than racing the final probe.
  const maxPausedSec = params.maxPausedSec ?? resolveDefaultMaxPausedSec(sliceSec);
  let activeWaited = 0;
  let pausedWaited = 0;
  let iteration = 0;
  while (activeWaited < params.budgetSec && pausedWaited < maxPausedSec) {
    const fromRow = await params.loadRecorded(iteration);
    if (fromRow !== null) return fromRow;
    if (params.probeAbort !== undefined && (await params.probeAbort())) {
      return { status: 'aborted', error: 'aborted before the node reported a result' };
    }
    const paused = params.isPaused();
    const slice = Math.min(sliceSec, Math.max(1, params.budgetSec - activeWaited));
    const delivered = await params.waitForSlice(`${params.stepIdPrefix}:${iteration}`, slice);
    if (delivered !== null) return delivered;
    if (paused) pausedWaited += slice;
    else activeWaited += slice;
    iteration += 1;
  }
  // One last look: the container may have reported during the final slice.
  return params.loadRecorded(iteration);
}

/**
 * One Inngest function per run.
 *
 * The whole graph walk happens inside a single durable function rather than one function
 * per node. That choice is what makes `branch_select` work: the decision changes which
 * nodes run *next*, and a per-node fan-out would have already enqueued the losing branch
 * before the human answered.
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
      // A stop request cancels the orchestration itself rather than one step. Matching on
      // `runId` keeps it scoped: one operator stopping a run must not stop another's.
      cancelOn: [{ event: RUN_ABORTED_EVENT, if: 'async.data.runId == event.data.runId' }],
      retries: 2,
      triggers: [{ event: RUN_REQUESTED_EVENT }],
    },
    async ({ event, step }) => {
      const data = event.data as RunRequestedData;
      const runId = data.runId;
      // Read off the event rather than the run row: `scope` describes this one delivery,
      // and Inngest replays the same payload on every step, so it is as stable as a frozen
      // column would be without a migration for a value that never changes after trigger.
      const scope = data.scope ?? 'downstream';
      // A steered retry: the instruction is folded into the seeded step's input hash by the
      // planner, so the retry misses the cache and the executor injects it as an operator
      // correction. It is not written to the draft template, matching the API contract.
      const revisionInstruction = data.revisionInstruction;

      const row = await step.run('load-run', async () => {
        const found = await deps.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
        const run = found[0];
        if (run === undefined) throw new Error(`run ${runId} disappeared`);
        return {
          graph: run.graphSnapshot,
          blackboard: run.blackboardSnapshot,
          workspaceId: run.workspaceId,
          // The frozen row is authoritative: a re-run started from the canvas records its
          // start set on the run, and reading it from the event would lose it on replay.
          startNodeIds: run.startNodeIds ?? data.startNodeIds,
          baseRunId: run.baseRunId ?? data.baseRunId ?? undefined,
        };
      });

      // Both of the reads below are deliberately *not* `step.run`.
      //
      // An approval parks the run on `waitForEvent`; when the human answers, Inngest replays
      // this function body and every memoized step returns the value it recorded on the
      // first pass. These two observe rows this same run writes *after* that pass — the
      // event log grows as the run proceeds, and the approvals row appears only when the
      // wait is answered. Memoizing them froze the pre-approval snapshot:
      //
      //   - a stale seq made the interpreter re-emit 1..N, and `onConflictDoNothing` (which
      //     exists so a replayed publish cannot duplicate) swallowed every one of them, so
      //     the canvas never learned that the downstream steps had run at all;
      //   - a stale attempt map made a rejection retry reuse attempt 1, colliding with the
      //     approval row it had just written.
      //
      // `loadExistingArtifacts` below is read inline for the same reason, and it is the
      // precedent this follows.
      const priorEvents = await deps.eventBus.replayAfterSeq(runId, 0);
      const highestSeq = priorEvents.reduce((max, item) => Math.max(max, item.seq), 0);
      // What this run already published, as once-only lifecycle keys. A replay re-runs this
      // body and `interpreter.run` re-emits every step's `node_queued`/`node_started` under a
      // fresh seq; handing it this set lets it suppress the pairs already in the log instead
      // of stacking another "排队→开始" group on every durable slice.
      const alreadyEmitted = replayOnceOnlyKeys(priorEvents);

      /**
       * Attempt numbers already used for each artifact node in this run.
       *
       * A rejection re-runs the producing step, and the `approvals` / `sandbox_results`
       * primary keys include the attempt. Reusing one collides on insert, so the counter
       * has to be read back from what was actually written rather than assumed to be 1.
       */
      const nextAttemptByNode = await (async () => {
        const approvalRows = await deps.db.select().from(approvals).where(eq(approvals.runId, runId));
        const resultRows = await deps.db
          .select()
          .from(sandboxResults)
          .where(eq(sandboxResults.runId, runId));
        const highest = new Map<string, number>();
        for (const entry of approvalRows) {
          highest.set(entry.nodeId, Math.max(highest.get(entry.nodeId) ?? 0, entry.attempt));
        }
        for (const entry of resultRows) {
          highest.set(entry.nodeId, Math.max(highest.get(entry.nodeId) ?? 0, entry.attempt));
        }
        return [...highest.entries()];
      })();

      const graph = row.graph as GraphIR;
      // The step a partial re-run was seeded at. A revision instruction belongs to the node
      // being re-run, which is the first (and, for a rerun, only) start node.
      const seedStepId = (row.startNodeIds ?? data.startNodeIds ?? [])[0];

      const interpreter = new GraphInterpreter({
        sandbox: deps.sandbox,
        eventBus: deps.eventBus,
        repository: deps.repository,
      });

      const executeNode = async (context: NodeExecutionContext): Promise<NodeOutcome> => {
        const path = stepPath(context.planned.node);

        if (path === 'builtin_transform') {
          const outcome = await executeBuiltinTransform(deps, context);
          if (outcome.status === 'succeeded') {
            await step.run(`record:${context.outputArtifact.id}`, async () => {
              await deps.recordArtifact(outcome.artifact);
            });
          }
          return outcome;
        }

        if (path === 'fast') {
          const outcome = await executeFastStep(deps, context);
          // Record the row the cache lookup reads. Without it every run recomputes every
          // fast step, and the "unchanged input is a 100% cache hit" criterion can never
          // hold no matter how correct the input hash is.
          if (outcome.status === 'succeeded') {
            await step.run(`record:${context.outputArtifact.id}`, async () => {
              await deps.recordArtifact(outcome.artifact);
            });
          }
          return outcome;
        }

        // Dispatch is the expensive, non-idempotent unit, so it is memoized on
        // (run, node, attempt): a replay after a crash reuses the same job instead of
        // starting a second container. The attempt is part of the id because a rejection
        // legitimately starts a new job for the same node.
        const job = await step.run(`dispatch:${context.planned.node.id}:${context.attempt}`, async () =>
          startSandboxStep(deps, context),
        );

        // The container reports over the signed callback, which records the row and emits
        // `secondloop/sandbox.result`.
        //
        // Two Inngest behaviours make a single long `waitForEvent` unsafe here, both stated
        // in its docs: a wait only sees events sent after it registers (so an event that
        // lands first is dropped), and in a parallel race a *losing* wait stays active until
        // its timeout, holding the run in `running`. Two sandbox steps in one wave hit both
        // at once — the containers finish in ~45s, long after a single pre-read, and each
        // step's wait would otherwise hold the wave for the full 600s budget.
        //
        // So: poll in bounded slices, reading the row before each wait. The row is the
        // source of truth, so a missed event costs one short slice, not the whole budget.
        const budgetSec =
          context.planned.node.budget?.timeoutSec ?? resolveDefaultActiveWallclockSec();
        // Dropping the active marker is a terminal side effect. It runs inside a memoized
        // step (and, on success, after `record` inside the record step) so a replay that
        // re-enters this node to execute a later step cannot observe a half-finished node.
        const clearActive = async (): Promise<void> => {
          try {
            await deps.repository.clearActiveJob?.(context.runId, context.planned.node.id);
          } catch {
            // Best effort: a stale marker must never fail the node's outcome.
          }
        };
        const clearActiveInStep = async (): Promise<void> => {
          await step.run(`clear-active:${context.planned.node.id}:${context.attempt}`, clearActive);
        };
        const reported = await awaitSandboxResult({
          budgetSec,
          stepIdPrefix: `${context.planned.node.id}:${context.attempt}`,
          // The row read *and* the abort probe share one memoized step. When Inngest replays
          // the function body to execute a later step (e.g. `record`), this step returns its
          // recorded value instead of re-probing live state — the probe can no longer see an
          // already-cleared `active_jobs` row and turn a succeeded step into `aborted`.
          loadRecorded: (iteration) =>
            step.run(`sandbox-replay:${context.planned.node.id}:${context.attempt}:${iteration}`, () =>
              loadOrProbeSandboxResult(
                deps,
                context.runId,
                context.planned.node.id,
                context.attempt,
              ),
            ),
          waitForSlice: async (stepId, seconds) => {
            const delivered = await step.waitForEvent(stepId, {
              event: SANDBOX_RESULT_EVENT,
              timeout: `${seconds}s`,
              if: `async.data.runId == "${context.runId}" && async.data.nodeId == "${context.planned.node.id}" && async.data.attempt == ${context.attempt}`,
            });
            return delivered === null ? null : (delivered.data as RecordedSandboxResult);
          },
          // A human pause (login, stall checkpoint, takeover) is not charged to the node's
          // active budget, so a long answer window cannot be killed by the outer wait.
          isPaused: () => deps.sandbox.isJobClockPausedByRun(context.runId, context.planned.node.id, context.attempt),
        });

        if (reported === null) {
          // Nobody reported back in time. Kill the container so it cannot keep burning CPU
          // or hold a session after the run has given up on it.
          await step.run(`kill:${context.planned.node.id}:${context.attempt}`, async () => {
            await deps.sandbox.killJob(job.jobId);
            // The browser container is a separate runtime from the sandbox: killing the job
            // alone left it holding a concurrency slot and its memory until the idle reaper.
            await deps.browserGateway
              ?.releaseJobSession(
                deps.config.workspaceId,
                context.runId,
                context.planned.node.id,
                context.attempt,
                'node_timeout',
              )
              .catch(() => undefined);
            // The job is gone; drop its active marker in the same terminal step so it can
            // never be aborted/killed again.
            await clearActive();
          });
          return { status: 'timed_out', error: `node ${context.planned.node.id} timed out` };
        }
        if (reported.status !== 'succeeded') {
          // Any non-success reported result means the container is no longer live; close the
          // active marker in a terminal memoized step before returning.
          await clearActiveInStep();
          return {
            status: reported.status === 'aborted' ? 'aborted' : 'failed',
            error: reported.error ?? `sandbox reported ${reported.status}`,
          };
        }

        // The callback only records the row; the artifacts are read back from it so a
        // replayed step sees the same envelope rather than a fresh one.
        const collected = await step.run(
          `collect:${context.planned.node.id}:${context.attempt}`,
          async () =>
            loadSandboxResult(deps, context.runId, context.planned.node.id, context.attempt),
        );
        const artifact = collected.artifact;
        if (artifact === null) {
          await clearActiveInStep();
          return {
            status: 'failed',
            error: `sandbox reported success but recorded no artifact for ${context.planned.node.id}`,
          };
        }

        // A sandbox artifact is a first-class cache entry too. Without this row the next
        // run of an unchanged agentic node re-dispatches a container, so the "parallel
        // branch hits the cache 100%" criterion can only ever hold for fast steps.
        const stamped: ArtifactEnvelope = {
          ...artifact,
          nodeId: context.outputArtifact.id,
          attempt: context.attempt,
          inputHash: context.planned.inputHash,
        };
        await step.run(`record:${context.outputArtifact.id}:${context.attempt}`, async () => {
          await deps.recordArtifact(stamped);
          // Terminal marker cleanup belongs after the artifact row is durable, in the same
          // memoized step: a replay that executes this step recreates the success path
          // without ever re-probing the (now cleared) active job.
          await clearActive();
        });
        // The container's own measurement of the work: without it the card reports a
        // sandbox step as having cost nothing, because only the artifact was read back.
        return {
          status: 'succeeded',
          artifact: stamped,
          ...(collected.usage === undefined ? {} : { usage: collected.usage }),
        };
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
                // Match on all three keys: a run can have several checkpoints, and a
                // decision for one node or one attempt must never satisfy another's wait.
                if: `async.data.runId == "${params.runId}" && async.data.nodeId == "${params.nodeId}" && async.data.attempt == ${params.attempt}`,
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
            // Attach the manual row the operator saved while answering, so the interpreter
            // resumes downstream on the edit. The durable approval event deliberately carries
            // no artifact (it is a plain signal), and `loadApprovalDecision` reads the decision
            // back from the `approvals` row — so this is the one place both the fast path and
            // the reload/durable path converge. Enriching only at insert time would be lost
            // whenever the decision is recovered from the row. A still-unanswered checkpoint
            // returns `null` unchanged, so the wait is not short-circuited.
            loadApproval: async (targetRunId, nodeId, attempt) => {
              const decided = await loadApprovalDecision(deps, targetRunId, nodeId, attempt);
              if (decided === null) return null;
              return withApprovedManualArtifact(deps, targetRunId, nodeId, decided);
            },
          },
        );


      /**
       * Artifacts that already exist for this run: the entries the trigger wrote, and anything
       * an earlier execution of the same run produced.
       *
       * Read inline rather than through `step.run`. A step id is memoized per (run, id) and the
       * walk's shape depends on what is already filled, so committing this read as a step makes
       * a resumed run ask for steps the first execution never created — which fails the whole
       * run with "could not find step ... to run". The read is a pure query over durable rows,
       * so replaying it costs nothing and cannot diverge.
       */
      // A partial re-run also reads the run it replaces: the seeded step recomputes, but
      // everything upstream of it is *not* being redone, so its bytes have to come from the
      // base run. Reading only this run's rows made the seed dispatch with an empty upstream.
      const seedArtifacts = await loadExistingArtifacts(deps, runId, row.baseRunId);

      const result = await interpreter.run({
        runId,
        graph,
        blackboard: row.blackboard as BlackboardSnapshot,
        seedArtifacts,
        workspaceId: row.workspaceId,
        startSeq: highestSeq,
        alreadyEmitted,
        nextAttemptByNode: new Map(nextAttemptByNode),
        configDefaultsBySkill: await deps.skillConfigDefaults(),
        ...(row.startNodeIds === undefined ? {} : { startNodeIds: row.startNodeIds }),
        // `single` keeps the walk at the seeded nodes; their dependants come back as
        // `stale` skips, which is how the canvas knows to show them out of date without
        // this run having paid to recompute them.
        scope,
        ...(revisionInstruction !== undefined && seedStepId !== undefined
          ? { revisionInstructionsByNode: new Map([[seedStepId, [revisionInstruction]]]) }
          : {}),
        executeNode,
        requestApproval,
      });

      await step.run('finish', async () => {
        // Conditional update: if an operator aborted this run while the last step was
        // winding down, `aborted` must stay locked rather than being overwritten.
        await deps.db
          .update(runs)
          .set({
            status: result.status === 'succeeded' ? 'succeeded' : 'failed',
            updatedAt: new Date(),
          })
          .where(and(eq(runs.id, runId), ne(runs.status, 'aborted')));
      });

      return { runId, status: result.status, executed: result.executed.length };
    },
  );
}

/**
 * One sandbox wait iteration: read the durable result row, and only when it is absent ask
 * whether the node was aborted out from under the wait.
 *
 * The row check comes first and is decisive. A succeeded row means the container reported
 * successfully even if `runs.status` is already `aborted` or the active marker was cleared by
 * a later step on replay — treating that as an abort is what made every normal sandbox step
 * self-destruct on Inngest replay (Issue #25 P0 #1).
 */
export async function loadOrProbeSandboxResult(
  deps: Dependencies,
  runId: string,
  nodeId: string,
  attempt: number,
): Promise<RecordedSandboxResult | null> {
  const recorded = await loadRecordedSandboxResult(deps, runId, nodeId, attempt);
  if (recorded !== null) return recorded;
  if (await nodeWasAborted(deps, runId, nodeId, attempt)) {
    return { status: 'aborted', error: 'aborted before the node reported a result' };
  }
  return null;
}

/**
 * Whether a running node's job was aborted out from under `awaitSandboxResult`.
 *
 * A recorded result row always wins: if the container already reported, the node finished and
 * must never be relabelled `aborted` by a replay that runs after the active marker was cleared
 * (Issue #25 P0 #1). Only when no result row exists do the two abort signals apply: the run was
 * flipped to `aborted` (a global stop), or the active-job row disappeared (the abort route
 * clears it before killing the container, and `killJobById` never posts a callback). The row is
 * written at dispatch, so its absence before a result is an abort — not a normal finish, which
 * clears the row only after the result is read.
 */
export async function nodeWasAborted(
  deps: Dependencies,
  runId: string,
  nodeId: string,
  attempt = 1,
): Promise<boolean> {
  const recorded = await loadRecordedSandboxResult(deps, runId, nodeId, attempt);
  if (recorded !== null) return false;
  const runRows = await deps.db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  if (runRows[0]?.status === 'aborted') return true;
  const activeJobId = await deps.repository.getActiveJobId(runId, nodeId);
  return activeJobId === null;
}

/**
 * The once-only lifecycle events a run has already published, as `nodeId:attempt:kind`
 * keys. Fed to `interpreter.run` so a durable replay suppresses the `node_queued` and
 * `node_started` pairs the log already holds, rather than appending a duplicate of each.
 */
export function replayOnceOnlyKeys(events: readonly CanvasStreamEvent[]): Set<string> {
  const keys = new Set<string>();
  for (const event of events) {
    const key = onceOnlyEventKey(event.nodeId, event.attempt, event.kind);
    if (key !== undefined) keys.add(key);
  }
  return keys;
}

/**
 * Every artifact already recorded for this run, keyed by artifact-node id.
 *
 * An entry artifact carries its value in `sourceInput`, but that is a declaration on the node
 * rather than a stored artifact; the trigger materialises it before this function starts. A
 * step reading an entry needs the envelope here, or the whole downstream chain runs on an empty
 * input slot — the failure that surfaced as `{"error":"no topic"}`.
 */
export async function loadExistingArtifacts(
  deps: Dependencies,
  runId: string,
  baseRunId?: string,
): Promise<Map<string, ArtifactEnvelope>> {
  const rows = await deps.db
    .select()
    .from(artifactsTable)
    .where(
      baseRunId === undefined
        ? eq(artifactsTable.runId, runId)
        : inArray(artifactsTable.runId, [runId, baseRunId]),
    );

  // Group by node *and* by whether the row belongs to this run or the base run, then let the
  // shared rule pick. A node can carry both an AI row and a `manual` one, and a rerun must
  // seed the same version the canvas shows — the manual edit — or the downstream step
  // consumes the AI original while the card displays the edit.
  //
  // The current run always wins over the base run for a given node: the base run is only a
  // fallback for nodes this run has not produced (upstream of a partial re-run). Mixing both
  // runs into one candidate list let `originRank` pick the base run's `human_relay` (rank 1)
  // over this run's freshly written AI row (rank 0) on an Inngest replay, so the replay
  // silently reverted to the old relayed bytes (P0-A). Preferring the current run's rows
  // keeps a re-run's new AI output authoritative even after the upstream step wrote it once.
  const rowsByNode = new Map<
    string,
    { current: ArtifactEnvelope[]; base: ArtifactEnvelope[] }
  >();
  for (const row of rows) {
    const bucket = rowsByNode.get(row.nodeId) ?? { current: [], base: [] };
    if (row.runId === runId) bucket.current.push(toEnvelope(row));
    else bucket.base.push(toEnvelope(row));
    rowsByNode.set(row.nodeId, bucket);
  }

  const byNode = new Map<string, ArtifactEnvelope>();
  for (const [nodeId, { current, base }] of rowsByNode) {
    const chosen = pickArtifactRow(current.length > 0 ? current : base);
    if (chosen !== undefined) byNode.set(nodeId, chosen);
  }
  return byNode;
}

/** A stored artifact row as the envelope the interpreter seeds and reads. */
function toEnvelope(row: typeof artifactsTable.$inferSelect): ArtifactEnvelope {
  return {
    artifactId: row.id,
    runId: row.runId,
    nodeId: row.nodeId,
    attempt: row.attempt,
    inputHash: row.inputHash,
    type: row.type as ArtifactEnvelope['type'],
    summary: row.summary,
    storageUri: row.storageUri,
    sizeBytes: row.sizeBytes,
    ...(row.manifestUri === null ? {} : { manifestUri: row.manifestUri }),
    ...(row.previewMeta === null
      ? {}
      : { previewMeta: row.previewMeta as Record<string, unknown> }),
    origin: row.origin as ArtifactEnvelope['origin'],
  };
}
