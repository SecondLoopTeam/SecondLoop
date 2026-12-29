import { and, eq, inArray, ne } from 'drizzle-orm';
import {
  approvals,
  artifacts as artifactsTable,
  frozenLists,
  runItems as runItemsTable,
  runNodeAutoRelease,
  runs,
  sandboxResults,
} from '@secondloop/db/schema';
import {
  APPROVAL_SUBMITTED_EVENT,
  RUN_ABORTED_EVENT,
  RUN_REQUESTED_EVENT,
  SANDBOX_RESULT_EVENT,
  awaitApproval,
  clearRunSecrets,
  isModelUnavailableAtRuntimeError,
  scrubRunText,
  trackWorkflowWork,
  type ApprovalSubmittedData,
  type RunRequestedData,
  type SandboxResultData,
} from '@secondloop/adapters-selfhost';
import {
  DEFAULT_EVOLUTION_POLICY,
  GraphInterpreter,
  SKILL_EVOLVE_REQUESTED_EVENT,
  decideEvolution,
  onceOnlyEventKey,
  pickArtifactRow,
  type ApprovalRequester,
  type ArtifactEnvelope,
  type ApprovalPayload,
  type BlackboardSnapshot,
  type CanvasStreamEvent,
  type GraphIR,
  type ItemRevisionFold,
  type NodeExecutionContext,
  type NodeOutcome,
  type RecordRunItemParams,
  type TrialScope,
  type UsageReport,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  executeBuiltinTransform,
  executeFastStep,
  startSandboxStep,
  stepPath,
} from './executors.js';
import { executeMcpStep } from './mcp-step.js';
import { hydrateListArtifactItems } from './artifact-items.js';
import { loadApprovalDecision } from './approvals.js';
import { withApprovedManualArtifact } from './artifact-routes.js';
import { loadRecordedSandboxResult, loadSandboxResult } from './sandbox-results.js';
import type { RecordedSandboxResult } from './sandbox-results.js';
import {
  loadVersionStats,
  recordSkillRunInsightsAtNodeEnd,
  resolveLatestVariantScriptCount,
  skillEvolveEventId,
  skillEvolveNodeKey,
} from './skill-run-insights.js';
import { loadNodeFrozenState } from './skill-evolve-runtime.js';
import { defineDepsWorkflowFunction, depsWorkflowSender } from './factories/scheduler.js';
import {
  autoRollback,
  resolveEvolutionBaseline,
} from './skill-degradation-monitor.js';

/**
 * Scrub an artifact's `summary` (its only free-text field) against the run's known secrets,
 * then record it. The stored bytes are scrubbed by the executor that produced them; the
 * summary is what the run view, history and downstream prompts read, so it must be clean too.
 */
async function recordScrubbedArtifact(
  deps: Dependencies,
  runId: string,
  artifact: ArtifactEnvelope,
): Promise<void> {
  await deps.recordArtifact({ ...artifact, summary: scrubRunText(runId, artifact.summary) });
}

/**
 * Wait for a sandbox step's result (Issue #30: no active wall-clock or pause ceiling).
 *
 * The container reports over a signed callback that lands as a durable event *and* a row. The
 * wait polls in bounded slices (a bounded `waitForEvent` plus a row read) because a single
 * long wait drops events sent before it registers and holds a losing race in parallel waves.
 *
 * There is deliberately no total time limit: a step runs until it reports a result, the run
 * is aborted, or the operator stops it. `probeAbort` is what ends a wait whose container was
 * killed without a callback (Issue #25 Cap5).
 *
 * Steps are keyed on `iteration`, not on elapsed seconds, because a paused slice does not
 * advance anything the loop keys on and would otherwise reuse — and memoize — the same id.
 */
export async function awaitSandboxResult(params: {
  stepIdPrefix: string;
  sliceSec?: number;
  loadRecorded: (iteration: number) => Promise<RecordedSandboxResult | null>;
  waitForSlice: (stepId: string, seconds: number) => Promise<RecordedSandboxResult | null>;
  /**
   * Whether the node was aborted/killed out from under the wait (Issue #25 Cap5). Checked
   * before every slice so a stopped run returns `aborted` within one slice instead of
   * spinning forever. A `null` row is the primary signal; this catches the kill-without-a-row
   * case (the container was destroyed, so it can never report).
   */
  probeAbort?: () => Promise<boolean>;
}): Promise<RecordedSandboxResult> {
  const sliceSec = params.sliceSec ?? 15;
  let iteration = 0;
  for (;;) {
    const fromRow = await params.loadRecorded(iteration);
    if (fromRow !== null) return fromRow;
    if (params.probeAbort !== undefined && (await params.probeAbort())) {
      return { status: 'aborted', error: 'aborted before the node reported a result' };
    }
    const delivered = await params.waitForSlice(`${params.stepIdPrefix}:${iteration}`, sliceSec);
    if (delivered !== null) return delivered;
    iteration += 1;
  }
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
  return defineDepsWorkflowFunction(
    deps,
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
      const tracked = <T>(work: () => Promise<T>): Promise<T> => trackWorkflowWork(step, work);
      // Read off the event rather than the run row: `scope` describes this one delivery,
      // and Inngest replays the same payload on every step, so it is as stable as a frozen
      // column would be without a migration for a value that never changes after trigger.
      const scope = data.scope ?? 'downstream';
      // A steered retry: the instruction is folded into the seeded step's input hash by the
      // planner, so the retry misses the cache and the executor injects it as an operator
      // correction. It is not written to the draft template, matching the API contract.
      const revisionInstruction = data.revisionInstruction;
      // Issue #68 D1: steps that must re-execute even when their cache key exists. Carried only
      // on the event payload (like `scope`), so no run column is required.
      const forceExecuteNodeIds =
        data.forceExecuteNodeIds === undefined
          ? undefined
          : new Set(data.forceExecuteNodeIds);

      let runSettled = false;
      try {
      const row = await step.run('load-run', async () => {
        const found = await deps.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
        const run = found[0];
        if (run === undefined) throw new Error(`run ${runId} disappeared`);
        const frozenMap = (run.frozenLists ?? {}) as Record<string, string>;
        const frozenIds = [...new Set(Object.values(frozenMap))];
        const frozenRows =
          frozenIds.length === 0
            ? []
            : await deps.db
                .select()
                .from(frozenLists)
                .where(
                  and(
                    eq(frozenLists.workspaceId, run.workspaceId),
                    inArray(frozenLists.id, frozenIds),
                  ),
                );
        const frozenByRow = new Map(frozenRows.map((frozen) => [frozen.id, frozen]));
        const frozenArtifacts: Record<string, ArtifactEnvelope> = {};
        for (const [nodeId, frozenId] of Object.entries(frozenMap)) {
          const frozen = frozenByRow.get(frozenId);
          if (frozen !== undefined) {
            frozenArtifacts[nodeId] = frozen.artifact as ArtifactEnvelope;
          }
        }
        return {
          graph: run.graphSnapshot,
          blackboard: run.blackboardSnapshot,
          workspaceId: run.workspaceId,
          // The frozen row is authoritative: a re-run started from the canvas records its
          // start set on the run, and reading it from the event would lose it on replay.
          startNodeIds: run.startNodeIds ?? data.startNodeIds,
          baseRunId: run.baseRunId ?? data.baseRunId ?? undefined,
          trialScope: (run.trialScope ?? undefined) as TrialScope | undefined,
          retryItemKeys: (run.retryItemKeys ?? undefined) as string[] | undefined,
          frozenArtifacts,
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
      const priorEvents = await tracked(() => deps.eventBus.replayAfterSeq(runId, 0));
      const highestSeq = priorEvents.reduce((max, item) => Math.max(max, item.seq), 0);
      // What this run already published, as once-only lifecycle keys. A replay re-runs this
      // body and `interpreter.run` re-emits every step's `node_queued`/`node_started` under a
      // fresh seq; handing it this set lets it suppress the pairs already in the log instead
      // of stacking another "排队→开始" group on every durable slice.
      const alreadyEmitted = replayOnceOnlyKeys(priorEvents);

      const graph = row.graph as GraphIR;

      // Issue #89: an MCP step with `noCache` must re-execute and write a fresh artifact every
      // run (live external data). Reusing the #68 D1 forced-execution mechanism — union the
      // no-cache MCP node ids into `forceExecuteNodeIds` — folds a fresh per-run token into its
      // input hash and bypasses any cross-run cache row, without a new interpreter branch.
      const mcpNoCacheNodeIds = graph.nodes
        .filter((node) => node.nodeType === 'step' && node.kind === 'mcp' && node.mcp?.noCache === true)
        .map((node) => node.id);
      // Issue #93 1A: a Skill step that mounts external MCP servers also re-executes live by
      // default (`allowCache` omitted/false). Only an explicit `allowCache: true` lets it reuse
      // a cross-run cache row when its input hash is unchanged.
      const liveMcpSkillNodeIds = graph.nodes
        .filter(
          (node) =>
            node.nodeType === 'step' &&
            node.kind === 'skill' &&
            (node.mcpServers?.length ?? 0) > 0 &&
            node.allowCache !== true,
        )
        .map((node) => node.id);
      const forcedLiveNodeIds = [...new Set([...mcpNoCacheNodeIds, ...liveMcpSkillNodeIds])];
      const effectiveForceExecuteNodeIds =
        forcedLiveNodeIds.length === 0 && forceExecuteNodeIds === undefined
          ? undefined
          : new Set<string>([
              ...(forceExecuteNodeIds === undefined ? [] : [...forceExecuteNodeIds]),
              ...forcedLiveNodeIds,
            ]);

      // Everything a durable replay needs to re-enter the item pipeline without losing the
      // attempt or the rejection correction (review P0-1). Read inline, never in a step: these
      // are rows this same run keeps writing.
      const approvalRows = await tracked(() =>
        deps.db.select().from(approvals).where(eq(approvals.runId, runId)),
      );
      const resultRows = await tracked(() =>
        deps.db.select().from(sandboxResults).where(eq(sandboxResults.runId, runId)),
      );
      const runItemRows = await tracked(() =>
        deps.db.select().from(runItemsTable).where(eq(runItemsTable.runId, runId)),
      );
      const replayState = replayAttemptState({
        graph,
        approvalRows,
        sandboxResultRows: resultRows,
        runItemRows,
      });
      const nextAttemptByNode = replayState.nextAttemptByNode;
      const itemRevisionInstructionsByItem = replayState.itemRevisionInstructionsByItem;
      // The step a partial re-run was seeded at. A revision instruction belongs to the node
      // being re-run, which is the first (and, for a rerun, only) start node.
      const seedStepId = (row.startNodeIds ?? data.startNodeIds ?? [])[0];
      // Wave-based graphs read rejection corrections from `revisionInstructionsByNode`; the
      // item pipeline reads them per item. Passing the wave map on an item-aware graph would
      // fold each correction twice for item tasks, so it is only built for wave-based runs.
      const itemAware =
        graph.edges.some((edge) => edge.fanout === 'element') ||
        graph.edges.some((edge) => edge.lineageInherit === true) ||
        row.trialScope !== null && row.trialScope !== undefined ||
        (row.retryItemKeys !== null &&
          row.retryItemKeys !== undefined &&
          row.retryItemKeys.length > 0) ||
        Object.keys(row.frozenArtifacts).length > 0;
      const waveRevisionInstructions = new Map<string, string[]>();
      // A partial re-run's seeded instruction applies to every graph shape. Only the extra
      // fold of historical approval rows is wave-specific; the item pipeline already seeds
      // those per item and would otherwise fold the same correction twice.
      if (revisionInstruction !== undefined && seedStepId !== undefined) {
        waveRevisionInstructions.set(seedStepId, [revisionInstruction]);
      }
      if (!itemAware) {
        for (const [key, folds] of itemRevisionInstructionsByItem) {
          const isStepNode = graph.nodes.some(
            (node) => node.id === key && node.nodeType === 'step',
          );
          if (!isStepNode) continue;
          const existing = waveRevisionInstructions.get(key) ?? [];
          waveRevisionInstructions.set(key, [
            ...existing,
            ...folds.map((fold) => fold.instruction),
          ]);
        }
      }

      // A rejected whole-step artifact must never be served from the cache merely because
      // the operator left the revision instruction empty or omitted it (F01). The wrapper
      // only hides the rejected row; the replacement attempt's own row remains cacheable.
      const rejectedApprovals = approvalRows.filter(
        (row) => row.decision === 'reject',
      );

      // ----- Issue #191 [P0] approval-gate derivation (N01 / F01 / F03 / F04) -----
      // Decisions that mean "a human approved this artifact": a cross-run hit may only be
      // reused免审 when the source run recorded one of these (裁决 2, INV-2).
      const APPROVING_DECISIONS = new Set(['approve', 'branch_select', 'exclude', 'adopt']);
      // Artifact-node ids whose graph node requires approval (the whole-step list producer or a
      // per-item output). Used to decide whether a cross-run hit needs a source approval.
      const requiresApprovalArtifactIds = new Set<string>();
      for (const node of graph.nodes) {
        if (node.nodeType === 'artifact' && node.requiresApproval === true) {
          requiresApprovalArtifactIds.add(node.id);
        }
      }
      // Source-run approval rows, memoized by exact (run,node,item,attempt). A cross-run hit is
      // only免审 when the source explicitly approved; a `branch_select` additionally requires a
      // non-empty chosen branch (S5: an empty/id-less source selection is NOT a valid approval).
      const sourceApprovalMemo = new Map<
        string,
        Array<{ decision: string; selectedBranchNodeId: string | null }>
      >();
      const sourceApprovalRows = async (
        sourceRunId: string,
        nodeId: string,
        sourceItemKey: string,
        sourceAttempt: number,
      ): Promise<Array<{ decision: string; selectedBranchNodeId: string | null }>> => {
        const memoKey = `${sourceRunId}\u0000${nodeId}\u0000${sourceItemKey}\u0000${String(sourceAttempt)}`;
        const hit = sourceApprovalMemo.get(memoKey);
        if (hit !== undefined) return hit;
        const rows = await tracked(() =>
          deps.db
            .select({
              decision: approvals.decision,
              selectedBranchNodeId: approvals.selectedBranchNodeId,
            })
            .from(approvals)
            .where(
              and(
                eq(approvals.runId, sourceRunId),
                eq(approvals.nodeId, nodeId),
                eq(approvals.itemKey, sourceItemKey),
                eq(approvals.attempt, sourceAttempt),
              ),
            ),
        );
        sourceApprovalMemo.set(memoKey, rows);
        return rows;
      };
      // A source decision authorises免审 reuse only if it is an approving decision, and a
      // `branch_select` must name a branch (S5). `missing`/`reject`/`branch_select(null)` never do.
      const sourceDecisionAuthorisesReuse = (
        rows: Array<{ decision: string; selectedBranchNodeId: string | null }>,
      ): boolean =>
        rows.some(
          (r) =>
            r.decision === 'approve' ||
            r.decision === 'exclude' ||
            r.decision === 'adopt' ||
            (r.decision === 'branch_select' &&
              typeof r.selectedBranchNodeId === 'string' &&
              r.selectedBranchNodeId !== ''),
        );
      const sourceApprovalMemoBool = new Map<string, boolean>();
      const sourceHasApprovingDecision = async (
        sourceRunId: string,
        nodeId: string,
        sourceItemKey: string,
        sourceAttempt: number,
      ): Promise<boolean> => {
        const memoKey = `${sourceRunId}\u0000${nodeId}\u0000${sourceItemKey}\u0000${String(sourceAttempt)}`;
        const hit = sourceApprovalMemoBool.get(memoKey);
        if (hit !== undefined) return hit;
        const rows = await sourceApprovalRows(sourceRunId, nodeId, sourceItemKey, sourceAttempt);
        const value = sourceDecisionAuthorisesReuse(rows);
        sourceApprovalMemoBool.set(memoKey, value);
        return value;
      };
      // S5: the chosen branch of a source `branch_select`, for pruning the loser cross-run.
      const resolveSourceBranchSelection = async (
        sourceRunId: string,
        nodeId: string,
        sourceAttempt: number,
      ): Promise<string | undefined> => {
        const rows = await sourceApprovalRows(sourceRunId, nodeId, '', sourceAttempt);
        const branch = rows.find(
          (r) =>
            r.decision === 'branch_select' &&
            typeof r.selectedBranchNodeId === 'string' &&
            r.selectedBranchNodeId !== '',
        );
        return branch?.selectedBranchNodeId ?? undefined;
      };
      const repositoryForRun = {
        ...deps.repository,
        async findCachedArtifactByInputHash(workspaceId: string, inputHash: string) {
          const cached = await tracked(() =>
            deps.repository.findCachedArtifactByInputHash(workspaceId, inputHash),
          );
          if (cached === null) return cached;
          const itemKey = cached.itemKey ?? '';
          if (cached.runId === runId) {
            // Same-run durable replay: hide rows this run already rejected (the invalidation
            // flag is the durable belt; this is the in-memory Braces for a same-slice replay).
            const rejected = rejectedApprovals.some(
              (row) =>
                row.nodeId === cached.nodeId &&
                row.attempt === cached.attempt &&
                (row.itemKey ?? '') === itemKey,
            );
            return rejected ? null : cached;
          }
          // Cross-run hit (裁决 2 / INV-2): a requiresApproval artifact may be reused免审 ONLY
          // when its source run recorded an explicit approving decision. `missing` or `reject`
          // must not be免审-reused — return null so the step re-executes and re-enters approval.
          if (!requiresApprovalArtifactIds.has(cached.nodeId)) return cached;
          const approved = await sourceHasApprovingDecision(
            cached.runId,
            cached.nodeId,
            itemKey,
            cached.attempt,
          );
          return approved ? cached : null;
        },
        ...(deps.repository.listRunItems === undefined
          ? {}
          : {
              listRunItems: (targetRunId: string, nodeId?: string) =>
                tracked(() => deps.repository.listRunItems!(targetRunId, nodeId)),
            }),
        ...(deps.repository.recordRunItem === undefined
          ? {}
          : {
              recordRunItem: (params: RecordRunItemParams) =>
                tracked(() => deps.repository.recordRunItem!(params)),
            }),
      };
      const eventBusForRun = {
        ...deps.eventBus,
        publish: (targetRunId: string, event: CanvasStreamEvent) =>
          tracked(() => deps.eventBus.publish(targetRunId, event)),
      };

      const interpreter = new GraphInterpreter({
        sandbox: deps.sandbox,
        eventBus: eventBusForRun,
        repository: repositoryForRun,
        recordArtifact: (artifact) => tracked(() => deps.recordArtifact(artifact)),
        // A cached list artifact from before the item dimension was wired (or an old DB row
        // with `items = NULL`) is backfilled from its stored body so a cache-hit trial can
        // still fan out one item without forcing the operator to clear the cache.
        hydrateListArtifact: (node, artifact) => hydrateListArtifactItems(deps, node, artifact),
      });

      const executeNodeCore = async (context: NodeExecutionContext): Promise<NodeOutcome> => {
        const path = stepPath(context.planned.node);
        const itemKey = context.itemKey;
        // Only the sandbox wait's slice ids are built from this string; every other id goes
        // through `stepId` so the item+attempt identity has one definition.
        const itemPart = itemKey === undefined || itemKey === '' ? '' : `:${itemKey}`;
        const recordId = (artifactNodeId: string, attempt?: number): string =>
          stepId('record', artifactNodeId, itemKey, attempt);

        const stampedForRecord = (artifact: ArtifactEnvelope): ArtifactEnvelope => ({
          ...artifact,
          nodeId: context.outputArtifact.id,
          attempt: context.attempt,
          inputHash: context.planned.inputHash,
          ...(context.itemKey === undefined || context.itemKey === ''
            ? {}
            : { itemKey: context.itemKey }),
        });

        if (path === 'builtin_transform') {
          const outcome = await tracked(() => executeBuiltinTransform(deps, context));
          if (outcome.status === 'succeeded') {
            // The attempt is part of the step id (review P0-1): a rejection re-runs this node as
            // attempt 2, and without it the retry replayed attempt 1's memoized step — returning
            // its old artifact instead of recording the retried one.
            const artifact = await hydrateListArtifactItems(
              deps,
              context.outputArtifact,
              stampedForRecord(outcome.artifact),
            );
            await step.run(recordId(context.outputArtifact.id, context.attempt), async () => {
              await recordScrubbedArtifact(deps, context.runId, artifact);
            });
            return { ...outcome, artifact };
          }
          return outcome;
        }

        if (path === 'mcp') {
          // A deterministic MCP step runs in-process (zero model tokens, no container). The
          // external call and its artifact row are ONE memoized step: if a sibling branch
          // suspends while this call is in flight, the drain waits for this step and the row
          // is already persisted before suspension, so a replay never calls the tool twice.
          const computeId = stepId('compute', context.outputArtifact.id, itemKey, context.attempt);
          const outcome = await step.run(computeId, async (): Promise<NodeOutcome> => {
            const result = await executeMcpStep(deps, context);
            if (result.status !== 'succeeded') return result;
            const artifact = await hydrateListArtifactItems(
              deps,
              context.outputArtifact,
              stampedForRecord(result.artifact),
            );
            await recordScrubbedArtifact(deps, context.runId, artifact);
            return { ...result, artifact };
          });
          return outcome;
        }

        if (path === 'fast') {
          const computeId = stepId('compute', context.outputArtifact.id, itemKey, context.attempt);
          const outcome = await step.run(computeId, async (): Promise<NodeOutcome> => {
            const result = await executeFastStep(deps, context);
            if (result.status !== 'succeeded') return result;
            const artifact = await hydrateListArtifactItems(
              deps,
              context.outputArtifact,
              stampedForRecord(result.artifact),
            );
            await recordScrubbedArtifact(deps, context.runId, artifact);
            return { ...result, artifact };
          });
          return outcome;
        }

        // Dispatch is the expensive, non-idempotent unit, so it is memoized on
        // (run, node, item, attempt): a replay after a crash reuses the same job instead of
        // starting a second container. The attempt is part of the id because a rejection
        // legitimately starts a new job for the same node, and the item key keeps items of
        // the same node from colliding in the step memo table.
        const dispatchId = stepId(
          'dispatch',
          context.planned.node.id,
          itemKey,
          context.attempt,
        );
        const dispatched = await step.run(dispatchId, async () => {
          try {
            return { ok: true as const, result: await startSandboxStep(deps, context) };
          } catch (error) {
            // Issue #64: a frozen model deleted/disabled mid-run is a step failure with the
            // explicit `model_unavailable_at_runtime` message, not an infrastructure retry.
            if (isModelUnavailableAtRuntimeError(error)) {
              return { ok: false as const, error: error.message };
            }
            throw error;
          }
        });
        if (!dispatched.ok) {
          return { status: 'failed', error: dispatched.error };
        }

        // The container reports over the signed callback, which records the row and emits
        // `secondloop/sandbox.result`.
        //
        // Two Inngest behaviours make a single long `waitForEvent` unsafe here, both stated
        // in its docs: a wait only sees events sent after it registers (so an event that
        // lands first is dropped), and in a parallel race a *losing* wait stays active until
        // its timeout, holding the run in `running`. Two sandbox steps in one wave hit both
        // at once — the containers finish in ~45s, long after a single pre-read, and each
        // step's wait would otherwise hold the wave for a long fixed timeout.
        //
        // So: poll in bounded slices, reading the row before each wait. The row is the
        // source of truth, so a missed event costs one short slice, not the whole budget.
        // There is no node wall-clock any more (Issue #30): the wait ends on a result or an
        // abort probe.
        // Dropping the active marker is a terminal side effect. It runs inside a memoized
        // step (and, on success, after `record` inside the record step) so a replay that
        // re-enters this node to execute a later step cannot observe a half-finished node.
        const clearActive = async (): Promise<void> => {
          try {
            await deps.repository.clearActiveJob?.(
              context.runId,
              context.planned.node.id,
              context.itemKey,
            );
          } catch {
            // Best effort: a stale marker must never fail the node's outcome.
          }
        };
        const clearActiveInStep = async (): Promise<void> => {
          await step.run(
            stepId('clear-active', context.planned.node.id, itemKey, context.attempt),
            clearActive,
          );
        };
        // CEL string literals are escaped with JSON.stringify (review P0-5): a node or item id
        // containing a quote or a backslash would otherwise break the expression's syntax.
        const sandboxWaitIf =
          `async.data.runId == ${JSON.stringify(context.runId)} && async.data.nodeId == ${JSON.stringify(context.planned.node.id)} && async.data.attempt == ${String(context.attempt)}` +
          (itemPart === ''
            ? ''
            : ` && async.data.itemKey == ${JSON.stringify(itemKey ?? '')}`);
        // The wait slice ids stay work-unit shaped: they only have to be unique per item and
        // attempt, and `awaitSandboxResult` appends the slice number.
        const reported = await awaitSandboxResult({
          stepIdPrefix: `${context.planned.node.id}${itemPart}:${context.attempt}`,
          // The row read *and* the abort probe share one memoized step. When Inngest replays
          // the function body to execute a later step (e.g. `record`), this step returns its
          // recorded value instead of re-probing live state — the probe can no longer see an
          // already-cleared `active_jobs` row and turn a succeeded step into `aborted`.
          loadRecorded: (iteration) =>
            step.run(
              stepId(
                'sandbox-replay',
                context.planned.node.id,
                itemKey,
                context.attempt,
                String(iteration),
              ),
              () =>
                loadOrProbeSandboxResult(
                  deps,
                  context.runId,
                  context.planned.node.id,
                  context.attempt,
                  context.itemKey,
                ),
            ),
          waitForSlice: async (stepId, seconds) => {
            const delivered = await step.waitForEvent(stepId, {
              event: SANDBOX_RESULT_EVENT,
              timeout: `${seconds}s`,
              if: sandboxWaitIf,
            });
            return delivered === null ? null : (delivered.data as RecordedSandboxResult);
          },
        });

        if (reported.status !== 'succeeded') {
          // Any non-success reported result means the container is no longer live; close the
          // active marker in a terminal memoized step before returning.
          await clearActiveInStep();
          return outcomeForUnsuccessfulSandboxResult(
            deps,
            context.runId,
            context.planned.node.id,
            context.attempt,
            reported,
            context.itemKey,
          );
        }

        // The callback only records the row; the artifacts are read back from it so a
        // replayed step sees the same envelope rather than a fresh one.
        const collected = await step.run(
          stepId('collect', context.planned.node.id, itemKey, context.attempt),
          async () =>
            loadSandboxResult(
              deps,
              context.runId,
              context.planned.node.id,
              context.attempt,
              context.itemKey,
            ),
        );
        const artifact = collected.artifact;
        if (artifact === null) {
          await clearActiveInStep();
          return outcomeForMissingSandboxArtifact(context.planned.node.id, collected.usage);
        }

        // A sandbox artifact is a first-class cache entry too. Without this row the next
        // run of an unchanged agentic node re-dispatches a container, so the "parallel
        // branch hits the cache 100%" criterion can only ever hold for fast steps.
        // A list output arrives with no `items` (the container knows nothing of the item
        // dimension); materialise them here so the envelope that fans out and the row that
        // is cached both carry them.
        const hydratedArtifact = await hydrateListArtifactItems(
          deps,
          context.outputArtifact,
          artifact,
        );
        const stamped: ArtifactEnvelope = {
          ...hydratedArtifact,
          nodeId: context.outputArtifact.id,
          attempt: context.attempt,
          inputHash: context.planned.inputHash,
          ...(itemPart === '' ? {} : { itemKey }),
        };
        await step.run(recordId(context.outputArtifact.id, context.attempt), async () => {
          await recordScrubbedArtifact(deps, runId, stamped);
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

      /**
       * Issue #42 WP4: at every Skill node's end (success, failure, timeout, abort or after a
       * stall/takeover was resumed), aggregate its desensitised process evidence, persist
       * `skill_run_insights`, and — only when `shouldEvolve` selects the attempt — request
       * evolution. Runs in its own memoized step and swallows all errors so evidence can
       * never fail the main run or its downstream.
       */
      const recordSkillInsights = async (
        context: NodeExecutionContext,
        outcome: NodeOutcome,
      ): Promise<void> => {
        const stepNode = context.planned.node;
        if (
          stepNode.nodeType !== 'step' ||
          stepNode.kind !== 'skill' ||
          stepNode.skillRef === undefined
        ) {
          return;
        }
        const skillRef = stepNode.skillRef;
        try {
          await step.run(
            stepId('insights', stepNode.id, context.itemKey, context.attempt),
            async () => {
            try {
              const scriptCounts = await resolveLatestVariantScriptCount(deps, {
                workspaceId: row.workspaceId,
                graphId: graph.graphId,
                nodeId: stepNode.id,
                ...(skillRef.variant === undefined ? {} : { snapshotVariant: skillRef.variant }),
              });
              const insights = await recordSkillRunInsightsAtNodeEnd(deps.db, {
                runId: context.runId,
                workspaceId: row.workspaceId,
                nodeId: stepNode.id,
                attempt: context.attempt,
                ...(context.itemKey === undefined || context.itemKey === ''
                  ? {}
                  : { itemKey: context.itemKey }),
                skillId: skillRef.skillId,
                skillVersion: skillRef.skillVersion,
                variantId: skillRef.variant?.variantId ?? null,
                existingScriptCount: scriptCounts.existingScriptCount,
                snapshotScriptCount: scriptCounts.snapshotScriptCount,
                nodeOutcome: outcome,
              });
              if (insights !== null) {
                // Issue #108 L1: the long-term sample was just written; read the rolling stats,
                // freeze state and — when the draft matches the deployed version — the stable
                // baseline. Only `propose` dispatches evolution; `rollback` suppresses the
                // event so the async degradation monitor can restore + freeze without racing
                // an already-dispatched evolution job. `shouldEvolve` still shapes
                // `triggerReason` but no longer decides dispatch on its own.
                const graphId = insights.graphId ?? graph.graphId;
                const frozenState = await loadNodeFrozenState(deps.db, {
                  workspaceId: row.workspaceId,
                  graphId,
                  nodeId: stepNode.id,
                });
                const baselineResolution = await resolveEvolutionBaseline(deps, {
                  workspaceId: row.workspaceId,
                  graphId,
                  nodeId: stepNode.id,
                  pointer: frozenState.pointer,
                  policy: DEFAULT_EVOLUTION_POLICY,
                });
                const stats = await loadVersionStats(deps.db, {
                  workspaceId: row.workspaceId,
                  graphId,
                  nodeId: stepNode.id,
                  ...(baselineResolution !== null
                    ? { versionId: baselineResolution.context.currentVersionId }
                    : insights.versionId === undefined
                      ? {}
                      : { versionId: insights.versionId }),
                  windowN: DEFAULT_EVOLUTION_POLICY.windowN,
                });
                const decision = decideEvolution({
                  currentSignals: insights.signals,
                  outcome: insights.outcome,
                  stats,
                  ...(baselineResolution === null
                    ? {}
                    : { baseline: baselineResolution.baseline }),
                  frozen: frozenState.frozen,
                  policy: DEFAULT_EVOLUTION_POLICY,
                });
                if (decision.action === 'propose' && insights.triggerReason !== null) {
                  await requestSkillEvolutionForAttempt(depsWorkflowSender(deps), {
                    runId: context.runId,
                    nodeId: stepNode.id,
                    attempt: context.attempt,
                    ...(context.itemKey === undefined || context.itemKey === ''
                      ? {}
                      : { itemKey: context.itemKey }),
                  });
                  return insights.triggerReason;
                }
                return null;
              }
              return null;
            } catch (error) {
              console.error(
                `[skill-evolve] node insights failed for ${context.runId}/${stepNode.id}#${context.attempt}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
              return null;
            }
          },
          );
        } catch (error) {
          // Even a step-memoization failure must not break the run itself.
          console.error(
            `[skill-evolve] insights step failed for ${context.runId}/${stepNode.id}#${context.attempt}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      };

      const executeNode = async (context: NodeExecutionContext): Promise<NodeOutcome> => {
        const outcome = await executeNodeCore(context);
        await recordSkillInsights(context, outcome);
        const stepNode = context.planned.node;
        if (
          stepNode.nodeType === 'step' &&
          stepNode.kind === 'skill' &&
          stepNode.skillRef !== undefined
        ) {
          // Issue #108 L5: async best-effort degradation monitor — never blocks or fails the run.
          void tracked(() =>
            autoRollback(deps, {
              workspaceId: row.workspaceId,
              graphId: graph.graphId,
              nodeId: stepNode.id,
            }),
          ).catch((error: unknown) => {
            console.error(
              `[skill-evolve] degradation monitor failed for ${context.runId}/${stepNode.id}#${context.attempt}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          });
        }
        return outcome;
      };

      // Resolve the manual artifact a save-and-release wrote for ONE item, scoped to its
      // itemKey so a sibling item's edit can never leak onto this one.
      const loadItemManualArtifact = async (
        targetRunId: string,
        nodeId: string,
        itemKey: string,
      ): Promise<ArtifactEnvelope | undefined> => {
        return await tracked(async () => {
          const rows = await deps.db
            .select()
            .from(artifactsTable)
            .where(
              and(
                eq(artifactsTable.runId, targetRunId),
                eq(artifactsTable.nodeId, nodeId),
                eq(artifactsTable.itemKey, itemKey),
                // Issue #191 [P0] R2-P1-1 (S4): a rejected manual edit must never override a
                // newer attempt's valid AI artifact when the operator approves.
                eq(artifactsTable.invalidated, false),
              ),
            );
          return pickArtifactRow(
            rows.map((row) => toEnvelope(row)).filter((row) => row.origin === 'manual'),
          );
        });
      };

      // Per-item approvals (Issue #52 stage B review P0-5). One run-level waiter serves every
      // parked item; see `ItemApprovalPump`.
      const approvalPump = new ItemApprovalPump({ step, runId });

      const requestApproval: ApprovalRequester = async (request) => {
        const itemKey = request.itemKey;

        // Whole-step checkpoint: a single long durable wait, as before. There is exactly one
        // per node, so no parallel-wait starvation is possible.
        if (itemKey === undefined || itemKey === '') {
          return awaitApproval(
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
                  if: `async.data.runId == ${JSON.stringify(params.runId)} && async.data.nodeId == ${JSON.stringify(params.nodeId)} && async.data.attempt == ${String(params.attempt)}`,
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
              loadApproval: async (targetRunId, nodeId, attempt, key) => {
                const decided = await tracked(() =>
                  loadApprovalDecision(deps, targetRunId, nodeId, attempt, key),
                );
                if (decided === null) return null;
                return await tracked(() =>
                  withApprovedManualArtifact(deps, targetRunId, nodeId, decided),
                );
              },
            },
          );
        }

        // Per-item checkpoint (Issue #52 stage B). Items register here concurrently and are
        // woken by ONE run-level wait (review P0-5).
        //
        // The previous shape gave every parked item its own 20s `waitForEvent` slice plus a
        // 20s abort probe: ten parked items burned ~60 Inngest steps a minute, so roughly
        // sixteen minutes of review hit the 1000-step ceiling and killed the run, and a single
        // item could not survive a night. The pump below waits on any approval of this run with a
        // long timeout and then re-reads `approvals` for every parked item, so the number of
        // steps is bounded by the number of decisions — not by however long the operator takes.
        const key = `${request.nodeId}#${itemKey}:${request.attempt}`;
        const load = async (): Promise<ApprovalPayload | null> => {
          const decided = await tracked(() =>
            loadApprovalDecision(deps, runId, request.nodeId, request.attempt, itemKey),
          );
          if (decided === null) return null;
          if (decided.decision !== 'approve') return decided;
          const manual = await loadItemManualArtifact(runId, request.nodeId, itemKey);
          return manual === undefined ? decided : { ...decided, artifact: manual };
        };
        // A decision that landed before this item registered is recovered from its row.
        const replayed = await load();
        if (replayed !== null) return replayed;
        return await approvalPump.register(key, load);
      };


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
      // A partial re-run also reads the run it replaces and its ancestors: the seeded step
      // recomputes, but everything upstream of it is *not* being redone, so its bytes have to
      // come from the ancestor chain (Issue #68 D1). Reading only this run's rows made the seed
      // dispatch with an empty upstream.
      const baseRunIds = await tracked(() => resolveBaseRunChain(deps, runId));
      const seedArtifacts = await tracked(() =>
        loadExistingArtifacts(deps, runId, baseRunIds),
      );
      const itemConcurrency = parseItemConcurrency(process.env['SECONDLOOP_ITEM_CONCURRENCY']);

      // Persisted per-node auto-release (Issue #52 stage B, WP-B3): a toggled node releases its
      // items without a checkpoint. Read inline (not a step) so a toggle that lands mid-run is
      // honoured on the next replay; a step memo would freeze the value from the first pass.
      const autoReleaseNodes = await tracked(() => loadAutoReleaseNodes(deps, runId, graph));

      // Issue #191 [P0] F04/INV-4: re-inject the operator's branch_select across a restart. A
      // real selection prunes the losing branch before planning; a corrupt historical row with
      // no chosen branch is left unselected and its artifact kept gated (fail-closed below).
      // S9: per node, ONLY the newest decision row is authoritative — an older valid row must
      // never shadow a newer corrupt one, and an older corrupt row must never poison a newer
      // repaired one.
      const branchDecision = selectBranchDecisions(
        approvalRows.filter((entry) => entry.decision === 'branch_select'),
      );
      const selectedBranchNodeId = branchDecision.selectedBranchNodeId;
      const pendingApprovalArtifactIds = new Set<string>();
      // Issue #191 [P0] S3: only an artifact THIS run already produced (same-run recovery / the
      // N01 crash window) and has not approved AT THAT EXACT ATTEMPT is pending. Matching by
      // (node, '', attempt) — never a bare node — so another attempt's approval or a sibling
      // item's release cannot leave a fresh version ungated. A cross-run artifact borrowed from
      // an approved source is absent here (it belongs to another run) so it stays免审.
      for (const artifactId of requiresApprovalArtifactIds) {
        const seeded = seedArtifacts.get(artifactId);
        if (seeded === undefined || seeded.runId !== runId) continue;
        const producer = graph.edges.find(
          (edge) =>
            edge.target === artifactId &&
            edge.direction === 'step_to_artifact' &&
            edge.kind === 'data',
        )?.source;
        if (producer !== undefined && autoReleaseNodes.has(producer)) continue;
        // Issue #191 [P0] R2-P0-1 (S8): a per-item element producer's aggregate artifact is
        // gated by `run_items` (逐条审批), never by the whole-step pending set. Adding it here
        // locks the aggregate forever on a persistent replay (no whole-step path clears it).
        if (
          producer !== undefined &&
          graph.edges.some(
            (edge) =>
              edge.target === producer &&
              edge.direction === 'artifact_to_step' &&
              edge.fanout === 'element',
          )
        ) {
          continue;
        }
        const approvedThisAttempt = approvalRows.some(
          (row) =>
            row.nodeId === artifactId &&
            (row.itemKey ?? '') === '' &&
            row.attempt === seeded.attempt &&
            APPROVING_DECISIONS.has(row.decision),
        );
        if (approvedThisAttempt) continue;
        pendingApprovalArtifactIds.add(artifactId);
      }
      // A corrupt (latest) branch_select row with no chosen branch must fail closed: its
      // artifact stays gated so downstream never silently runs against both branches (S9).
      for (const corruptNodeId of branchDecision.corruptNodeIds) {
        pendingApprovalArtifactIds.add(corruptNodeId);
      }

      const result = await interpreter.run({
        runId,
        graph,
        blackboard: row.blackboard as BlackboardSnapshot,
        seedArtifacts,
        workspaceId: row.workspaceId,
        startSeq: highestSeq,
        alreadyEmitted,
        nextAttemptByNode: new Map(nextAttemptByNode),
        ...(selectedBranchNodeId === undefined ? {} : { selectedBranchNodeId }),
        // S6: in production a configured requester that times out (`null`) is not approval.
        approvalTimeoutFailsClosed: true,
        // S5: prune a cross-run branch_select's losing branch before planning the join.
        resolveCrossRunBranchSelection: resolveSourceBranchSelection,
        ...(pendingApprovalArtifactIds.size === 0
          ? {}
          : { pendingApprovalArtifactIds }),
        ...(itemRevisionInstructionsByItem.length === 0
          ? {}
          : { itemRevisionInstructionsByItem: new Map(itemRevisionInstructionsByItem) }),
        configDefaultsBySkill: await tracked(() => deps.skillConfigDefaults()),
        ...(row.trialScope === null || row.trialScope === undefined
          ? {}
          : { trialScope: row.trialScope as TrialScope }),
        ...(row.retryItemKeys === null || row.retryItemKeys === undefined
          ? {}
          : { itemSeedKeys: row.retryItemKeys as string[] }),
        ...(Object.keys(row.frozenArtifacts).length === 0
          ? {}
          : { frozenLists: new Map(Object.entries(row.frozenArtifacts)) }),
        ...(itemConcurrency === undefined ? {} : { itemConcurrency }),
        ...(autoReleaseNodes.size === 0 ? {} : { autoReleaseNodes }),
        // Hot inheritance (Issue #52 stage B, strategy B): read once per item start, so an
        // evolution that landed while this run was going reaches the items still queued and
        // never touches the ones already running.
        ...(deps.resolveRunNodeVariantOverride === undefined
          ? {}
          : {
              resolveVariantOverride: (targetRunId: string, nodeId: string) =>
                tracked(() => deps.resolveRunNodeVariantOverride!(targetRunId, nodeId)),
            }),
        ...(row.startNodeIds === undefined ? {} : { startNodeIds: row.startNodeIds }),
        ...(effectiveForceExecuteNodeIds === undefined
          ? {}
          : { forceExecuteNodeIds: effectiveForceExecuteNodeIds }),
        // `single` keeps the walk at the seeded nodes; their dependants come back as
        // `stale` skips, which is how the canvas knows to show them out of date without
        // this run having paid to recompute them.
        scope,
        ...(waveRevisionInstructions.size > 0
          ? { revisionInstructionsByNode: waveRevisionInstructions }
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

      runSettled = true;
      return { runId, status: result.status, executed: result.executed.length };
      } finally {
        // Issue #93 P0-5: a settled run releases any stdio children still owned by it (never
        // remote HTTP/SSE connections). Suspended replays keep them for the live containers.
        if (runSettled) {
          await deps.mcpExecution?.closeStdioForRun?.(runId).catch(() => undefined);
          // Issue #33 WP5: only a settled business finish clears secrets here. A suspended
          // replay must keep them for later callbacks, and a thrown attempt keeps them until
          // the runtime has scrubbed `last_error` and its terminal cleanup hook runs.
          clearRunSecrets(runId);
        }
      }
    },
  );
}

/** The one durable wait the per-item approval pump owns, and the only step it consumes. */
export interface ApprovalPumpStep {
  waitForEvent(
    id: string,
    params: { event: string; timeout: string; if: string },
  ): Promise<{ data: unknown } | null>;
}

interface ParkedApproval {
  load: () => Promise<ApprovalPayload | null>;
  settle: (decision: ApprovalPayload) => void;
  fail: (error: unknown) => void;
}

/**
 * The per-item approval pump (Issue #52 stage B review P0-5).
 *
 * Every parked item's checkpoint registers a `load` closure, and ONE run-level
 * `waitForEvent` serves all of them: it matches on `runId` only, with a week's timeout so a
 * cross-day review cannot expire. Each wake-up re-reads `approvals` (the durable source of
 * truth) and resolves every parked item that has a decision, so the pump never trusts the
 * event payload to say *which* item was answered — a replay that consumes the recorded waits
 * in a different order still converges on the same decisions.
 *
 * The alternative it replaces — one bounded `waitForEvent` slice per item every 20s, plus an
 * abort probe — cost two Inngest steps per item per slice, i.e. ~60/min for ten parked items and
 * the 1000-step ceiling in about sixteen minutes of review. This shape costs one step per
 * decision, however long the operator takes.
 *
 * On timeout the parked items are resolved as explicitly aborted rather than `null`: `null`
 * means "no human is attached" and the interpreter would approve them and start their downstream
 * with unreviewed bytes.
 */
export class ItemApprovalPump {
  private readonly parked = new Map<string, ParkedApproval>();
  private active = false;
  private waitsStarted = 0;

  constructor(
    private readonly params: {
      step: ApprovalPumpStep;
      runId: string;
      /** The event the wait matches on; a seam for tests, never production config. */
      event?: string;
    },
  ) {}

  /** Number of durable waits started (one per answered approval, never one per item). */
  get waits(): number {
    return this.waitsStarted;
  }

  /** Items still parked, for tests and status. */
  get pendingKeys(): string[] {
    return [...this.parked.keys()];
  }

  /**
   * Park one item until its decision is readable.
   *
   * The returned promise resolves with the decision (or with an explicit `aborted` on timeout)
   * and rejects only if the wait itself fails — a read failure of that item's row leaves it
   * parked for the next wake-up instead of failing the step.
   */
  register(key: string, load: () => Promise<ApprovalPayload | null>): Promise<ApprovalPayload> {
    const promise = new Promise<ApprovalPayload>((resolve, reject) => {
      this.parked.set(key, { load, settle: resolve, fail: reject });
    });
    void this.run();
    return promise;
  }

  private async settle(entries: Array<[string, ParkedApproval]>, mode: 'sync' | 'timeout'): Promise<void> {
    for (const [key, parked] of entries) {
      if (!this.parked.has(key)) continue;
      if (mode === 'timeout') {
        this.parked.delete(key);
        parked.settle({
          decision: 'approve',
          aborted: true,
          actorId: 'system',
          idempotencyKey: `approval-timeout:${key}`,
        });
        continue;
      }
      let decided: ApprovalPayload | null = null;
      try {
        decided = await parked.load();
      } catch (error) {
        console.error(
          `[run] failed to read the approval decision for ${this.params.runId}/${key}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        continue;
      }
      if (decided === null) continue;
      this.parked.delete(key);
      parked.settle(decided);
    }
  }

  private async run(): Promise<void> {
    if (this.active) return;
    this.active = true;
    try {
      while (this.parked.size > 0) {
        this.waitsStarted += 1;
        const received = await this.params.step.waitForEvent(
          `item-approval:${String(this.waitsStarted)}`,
          {
            event: this.params.event ?? APPROVAL_SUBMITTED_EVENT,
            timeout: '7d',
            if: `async.data.runId == ${JSON.stringify(this.params.runId)}`,
          },
        );
        await this.settle([...this.parked.entries()], received === null ? 'timeout' : 'sync');
        if (received === null) return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      for (const parked of this.parked.values()) parked.fail(error);
      this.parked.clear();
      console.error(`[run] per-item approval pump failed for ${this.params.runId}: ${message}`);
    } finally {
      this.active = false;
      // An item that registered while the loop was unwinding still needs a waiter.
      if (this.parked.size > 0) void this.run();
    }
  }
}

/**
 * The Inngest step id of one unit of work (`record:`, `dispatch:`, `collect:`, …).
 *
 * The id is the memoization key: it must be unique per `(work, item, attempt)` and stable across
 * a durable replay. Two items of one element step both run attempt 1, so without the item a
 * retried sibling replayed the other's memoized result; without the attempt a rejection re-ran
 * the produced step against attempt 1's recorded outcome (Issue #52 stage B review P0-1).
 * A whole-step unit (no item) keeps the pre-stage-B bytes: `<prefix>:<nodeId>[:<attempt>]`.
 */
export function stepId(
  prefix: string,
  nodeId: string,
  itemKey?: string,
  attempt?: number,
  suffix?: string,
): string {
  const itemPart = itemKey === undefined || itemKey === '' ? '' : `:${itemKey}`;
  const attemptPart = attempt === undefined ? '' : `:${String(attempt)}`;
  const suffixPart = suffix === undefined ? '' : `:${suffix}`;
  return `${prefix}:${nodeId}${itemPart}${attemptPart}${suffixPart}`;
}

/** The row fields replay-attempt recovery reads; both `run_items` and `sandbox_results` fit. */
export interface ReplayItemRowLike {
  nodeId: string;
  itemKey?: string | null;
  attempt: number;
  state?: string;
}

export interface ReplayApprovalRowLike extends ReplayItemRowLike {
  decision: string;
  revisionInstruction?: string | null;
}

export interface ReplayAttemptState {
  /** Artifact-node key (`<artifactId>` or `<artifactId>#<itemKey>`) → highest attempt written. */
  nextAttemptByNode: Array<[string, number]>;
  /**
   * Artifact-node key → rejection corrections for that item, in decision order, each tagged with
   * the attempt that produced it.
   *
   * The attempt travels with the correction so the interpreter can fold idempotently: a replay
   * that both seeds from these rows *and* re-enters the parked approval would otherwise append
   * the same correction twice and drift the retried hash (review 复审 #3).
   */
  itemRevisionInstructionsByItem: Array<[string, ItemRevisionFold[]]>;
}

/**
 * The artifact-node and step-node keys of one row.
 *
 * `approvals` stores the artifact node in `node_id`, while `sandbox_results` and `run_items`
 * store the step node, and the interpreter asks by artifact id. Publishing both spellings is
 * what makes a lookup hit whichever table a replay read the row from; the opposite direction is
 * resolved too (an artifact id maps back to its producing step).
 */
function replayAttemptKeys(graph: GraphIR, nodeId: string, itemKey?: string | null): string[] {
  const withItem = (artifactId: string): string =>
    itemKey === undefined || itemKey === null || itemKey === ''
      ? artifactId
      : `${artifactId}#${itemKey}`;
  const keys = new Set<string>([withItem(nodeId)]);
  const artifactId = graph.edges.find(
    (edge) =>
      edge.source === nodeId && edge.direction === 'step_to_artifact' && edge.kind === 'data',
  )?.target;
  if (artifactId !== undefined) keys.add(withItem(artifactId));
  const stepId = graph.edges.find(
    (edge) =>
      edge.target === nodeId && edge.direction === 'step_to_artifact' && edge.kind === 'data',
  )?.source;
  if (stepId !== undefined) keys.add(withItem(stepId));
  return [...keys];
}

/**
 * The attempt counters and rejection corrections a durable replay re-enters with (review P0-1).
 *
 * Two identities have to be reconciled here:
 * - The dimension: an element step runs one task per item, all at attempt 1, so the counter and
 *   the corrections are keyed per item and never per node.
 * - The id space: `approvals.node_id` is the *artifact* while `sandbox_results.node_id` and
 *   `run_items.node_id` are the *step*. The interpreter asks by artifact id, so both spellings
 *   are published and either lookup hits.
 *
 * Only settled `run_items` rows contribute. A `running` row names the attempt a replay is
 * resuming; feeding it back would make the scheduler ask for attempt N+1 and dispatch a second
 * container for work already in flight.
 *
 * A `sandbox_results` row is a *result for attempt N*, not a rejection of it: on a durable
 * replay the interpreter must re-enter the very same attempt N and walk its memoized steps to
 * the result branch (collect/record on success, `node_failed` on failure). Seeding N here made
 * the scheduler compute N+1 and dispatch a brand-new container for work that had already
 * finished (the ba9abf0b replay regression). Publishing N-1 keeps the next computed attempt at
 * N while still letting an explicit rejection (approval row at attempt N) advance to N+1.
 */
export function replayAttemptState(params: {
  graph: GraphIR;
  approvalRows: readonly ReplayApprovalRowLike[];
  sandboxResultRows: readonly ReplayItemRowLike[];
  runItemRows: readonly ReplayItemRowLike[];
}): ReplayAttemptState {
  const highest = new Map<string, number>();
  const bump = (nodeId: string, itemKey: string | null | undefined, attempt: number): void => {
    if (attempt <= 0) return;
    for (const key of replayAttemptKeys(params.graph, nodeId, itemKey)) {
      highest.set(key, Math.max(highest.get(key) ?? 0, attempt));
    }
  };
  // Only an explicit rejection advances the attempt: it is the operator asking for a redo.
  // Approve / branch_select / exclude are decisions about the existing attempt N and replay
  // re-enters N to observe them, not N+1.
  for (const entry of params.approvalRows) {
    if (entry.decision !== 'reject') continue;
    bump(entry.nodeId, entry.itemKey, entry.attempt);
  }
  for (const entry of params.sandboxResultRows) {
    bump(entry.nodeId, entry.itemKey, entry.attempt - 1);
  }
  const settled = new Set(['succeeded', 'approved', 'rejected', 'failed', 'aborted', 'excluded']);
  for (const entry of params.runItemRows) {
    if (entry.state !== undefined && !settled.has(entry.state)) continue;
    bump(entry.nodeId, entry.itemKey, entry.attempt);
  }

  const byItem = new Map<string, ItemRevisionFold[]>();
  for (const entry of [...params.approvalRows].sort((left, right) => left.attempt - right.attempt)) {
    if (entry.decision !== 'reject') continue;
    const instruction = entry.revisionInstruction;
    if (instruction === null || instruction === undefined || instruction === '') continue;
    for (const key of replayAttemptKeys(params.graph, entry.nodeId, entry.itemKey)) {
      byItem.set(key, [
        ...(byItem.get(key) ?? []),
        { attempt: entry.attempt, instruction },
      ]);
    }
  }

  return {
    nextAttemptByNode: [...highest.entries()],
    itemRevisionInstructionsByItem: [...byItem.entries()],
  };
}

/**
 * Ask the evolution engine to inspect one finished attempt (Issue #42 WP4).
 *
 * The event id is deterministic on `(runId, nodeId, attempt)`, so an Inngest replay or a
 * retried step cannot enqueue a second evolution request for the same attempt. Sending is
 * best effort: a transport failure is logged and must never fail the run or its downstream.
 */
export async function requestSkillEvolutionForAttempt(
  sender: { send(event: { id?: string; name: string; data: Record<string, unknown> }): Promise<unknown> },
  params: { runId: string; nodeId: string; attempt: number; itemKey?: string },
): Promise<boolean> {
  try {
    await sender.send({
      id: skillEvolveEventId(params.runId, params.nodeId, params.attempt, params.itemKey),
      name: SKILL_EVOLVE_REQUESTED_EVENT,
      // `nodeKey` is the Inngest concurrency key: evolution is serialized per `(run, node)`, so
      // two items of one node cannot write at the same time while other nodes still can
      // (Issue #52 stage B, strategy B).
      data: {
        runId: params.runId,
        nodeId: params.nodeId,
        attempt: params.attempt,
        ...(params.itemKey === undefined || params.itemKey === ''
          ? {}
          : { itemKey: params.itemKey }),
        nodeKey: skillEvolveNodeKey(params.runId, params.nodeId),
      },
    });
    return true;
  } catch (error) {
    console.error(
      `[skill-evolve] failed to request evolution for ${params.runId}/${params.nodeId}#${params.attempt}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

/**
 * The failed outcome for a row that claims success but recorded no artifact.
 *
 * The row may still carry real usage (tokens were spent before the manifest came back empty),
 * so the failure must show that cost instead of a zero.
 */
export function outcomeForMissingSandboxArtifact(
  nodeId: string,
  usage: UsageReport | undefined,
): NodeOutcome {
  return {
    status: 'failed',
    error: `sandbox reported success but recorded no artifact for ${nodeId}`,
    ...(usage === undefined ? {} : { usage }),
  };
}

/**
 * Turn a non-success sandbox result into a step outcome that still carries its measured cost.
 *
 * A failed or aborted step burned real tokens and container time. The status alone used to be
 * returned, so the interpreter emitted `node_failed`/`node_aborted` without `usage` and the
 * run view showed zero even though `sandbox_results` held the real numbers. If the reported
 * result came from an event without usage, read the (possibly abort-written) row once more.
 */
export async function outcomeForUnsuccessfulSandboxResult(
  deps: Dependencies,
  runId: string,
  nodeId: string,
  attempt: number,
  reported: RecordedSandboxResult,
  itemKey?: string,
): Promise<NodeOutcome> {
  const usage: UsageReport | undefined =
    reported.usage ?? (await loadSandboxResult(deps, runId, nodeId, attempt, itemKey)).usage;
  return {
    status: reported.status === 'aborted' ? 'aborted' : 'failed',
    error: reported.error ?? `sandbox reported ${reported.status}`,
    ...(usage === undefined ? {} : { usage }),
  };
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
  itemKey?: string,
): Promise<RecordedSandboxResult | null> {
  const recorded = await loadRecordedSandboxResult(deps, runId, nodeId, attempt, itemKey);
  if (recorded !== null) return recorded;
  if (await nodeWasAborted(deps, runId, nodeId, attempt, itemKey)) {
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
  itemKey?: string,
): Promise<boolean> {
  const recorded = await loadRecordedSandboxResult(deps, runId, nodeId, attempt, itemKey);
  if (recorded !== null) return false;
  const runRows = await deps.db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  if (runRows[0]?.status === 'aborted') return true;
  const activeJobId = await deps.repository.getActiveJobId(runId, nodeId, itemKey);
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
    // The item key is the fourth identity component (review P2-1): without it a per-item replay
    // looked like a duplicate of a sibling item's `node_queued`/`node_started` pair.
    const key = onceOnlyEventKey(event.nodeId, event.attempt, event.kind, event.itemKey);
    if (key !== undefined) keys.add(key);
  }
  return keys;
}

/** Maximum number of `base_run_id` hops followed when seeding a partial re-run. */
export const MAX_BASE_RUN_DEPTH = 8;

/**
 * The run itself followed by its ancestor chain (`runs.base_run_id`), nearest first.
 *
 * The chain is walked with a `visited` set and a depth ceiling: a corrupt cycle or an
 * accidentally long chain stops at the last valid run (logged) instead of looping forever or
 * fanning the artifact query out without bound (Issue #68 D1).
 */
export async function resolveBaseRunChain(
  deps: Dependencies,
  runId: string,
  maxDepth = MAX_BASE_RUN_DEPTH,
): Promise<string[]> {
  const chain: string[] = [runId];
  const visited = new Set<string>([runId]);
  let current = runId;
  for (let depth = 1; ; depth += 1) {
    const rows = await deps.db
      .select({ baseRunId: runs.baseRunId })
      .from(runs)
      .where(eq(runs.id, current))
      .limit(1);
    const parent = rows[0]?.baseRunId ?? null;
    if (parent === null || parent === '') break;
    if (visited.has(parent)) {
      console.warn(
        `[run] base run chain for ${runId} has a cycle at ${current} -> ${parent}; stopping at ${chain.length} run(s)`,
      );
      break;
    }
    if (depth > maxDepth) {
      console.warn(
        `[run] base run chain for ${runId} exceeded max depth ${String(maxDepth)}; stopping at ${chain.length} run(s)`,
      );
      break;
    }
    visited.add(parent);
    chain.push(parent);
    current = parent;
  }
  return chain;
}

export interface BranchSelectRowLike {
  nodeId: string;
  attempt: number;
  selectedBranchNodeId: string | null;
}

/**
 * Issue #191 [P0] S9: decide the branch selection from the CURRENT decision row per node.
 *
 * For each node ONLY its newest `branch_select` attempt is authoritative: an older valid row
 * must never shadow a newer corrupt one, and an older corrupt row must never poison a newer
 * repaired one. Returns the newest valid branch id (if any) and the nodes whose newest row is
 * corrupt (missing/empty `selectedBranchNodeId`), which the caller keeps gated fail-closed.
 */
export function selectBranchDecisions(rows: readonly BranchSelectRowLike[]): {
  selectedBranchNodeId: string | undefined;
  corruptNodeIds: string[];
} {
  const latest = new Map<string, BranchSelectRowLike>();
  for (const row of rows) {
    const prev = latest.get(row.nodeId);
    if (prev === undefined || row.attempt > prev.attempt) latest.set(row.nodeId, row);
  }
  const ordered = [...latest.values()].sort((a, b) => b.attempt - a.attempt);
  const valid = ordered.find(
    (row) => typeof row.selectedBranchNodeId === 'string' && row.selectedBranchNodeId !== '',
  );
  const corruptNodeIds = ordered
    .filter(
      (row) => typeof row.selectedBranchNodeId !== 'string' || row.selectedBranchNodeId === '',
    )
    .map((row) => row.nodeId);
  return { selectedBranchNodeId: valid?.selectedBranchNodeId ?? undefined, corruptNodeIds };
}

/**
 * Every artifact already recorded for this run and its ancestor chain, keyed by artifact-node id.
 *
 * An entry artifact carries its value in `sourceInput`, but that is a declaration on the node
 * rather than a stored artifact; the trigger materialises it before this function starts. A
 * step reading an entry needs the envelope here, or the whole downstream chain runs on an empty
 * input slot — the failure that surfaced as `{"error":"no topic"}`.
 *
 * `baseRunIds` is ordered nearest-first (`[self, parent, grandparent, ...]`): a node's nearest
 * distance bucket with any rows is adjudicated by `pickArtifactRow`, so this run always beats
 * its parent, and the parent beats the grandparent. Mixing the whole chain into one candidate
 * list let `originRank` pick an older `human_relay` over this run's fresh AI row (P0-A).
 */
export async function loadExistingArtifacts(
  deps: Dependencies,
  runId: string,
  baseRunIds?: readonly string[] | string,
): Promise<Map<string, ArtifactEnvelope>> {
  const requested =
    baseRunIds === undefined ? [] : typeof baseRunIds === 'string' ? [baseRunIds] : [...baseRunIds];
  const chain = [runId];
  for (const candidate of requested) {
    if (!chain.includes(candidate)) chain.push(candidate);
  }
  const rows = await deps.db
    .select()
    .from(artifactsTable)
    .where(
      and(
        chain.length === 1
          ? eq(artifactsTable.runId, runId)
          : inArray(artifactsTable.runId, chain),
        // Issue #191 [P0] S4: a rejected (invalidated) row must never seed an execution replay —
        // otherwise an old rejected manual shadows the fresh AI. Historical preview/download read
        // the full table (by id) and stay visible; only execution dispatch excludes it.
        eq(artifactsTable.invalidated, false),
      ),
    );

  // Group by node *and* chain distance, then let the shared rule pick inside the nearest
  // distance bucket that has rows. Item-dimension rows are keyed per (node, itemKey) so one
  // element step can seed N independent items; the aggregate row keeps the plain node id.
  const rowsByNode = new Map<string, Map<number, ArtifactEnvelope[]>>();
  for (const row of rows) {
    const key =
      row.itemKey === undefined || row.itemKey === ''
        ? row.nodeId
        : `${row.nodeId}#${row.itemKey}`;
    const distance = chain.indexOf(row.runId);
    if (distance === -1) continue;
    const buckets = rowsByNode.get(key) ?? new Map<number, ArtifactEnvelope[]>();
    const bucket = buckets.get(distance) ?? [];
    bucket.push(toEnvelope(row));
    buckets.set(distance, bucket);
    rowsByNode.set(key, buckets);
  }

  const byNode = new Map<string, ArtifactEnvelope>();
  for (const [key, buckets] of rowsByNode) {
    for (const distance of [...buckets.keys()].sort((left, right) => left - right)) {
      const bucket = buckets.get(distance);
      if (bucket === undefined || bucket.length === 0) continue;
      const chosen = pickArtifactRow(bucket);
      if (chosen !== undefined) byNode.set(key, chosen);
      break;
    }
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
    ...(row.itemKey === undefined || row.itemKey === '' ? {} : { itemKey: row.itemKey }),
    ...(row.items === null || row.items === undefined ? {} : { items: row.items }),
    ...(row.partial ? { partial: true } : {}),
  };
}

/** Parse `SECONDLOOP_ITEM_CONCURRENCY`; undefined when unset or invalid so the core default wins. */
function parseItemConcurrency(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= 64 ? value : undefined;
}

/**
 * Nodes whose items release without a per-item checkpoint for this run (Issue #52 stage B).
 *
 * Two sources, unioned: the operator's persisted `run_node_auto_release` toggle and any step
 * whose graph config already opted in (`config.autoRelease === true`). Keyed by step id, which
 * is what the interpreter's items carry as their owner.
 */
export async function loadAutoReleaseNodes(
  deps: Dependencies,
  runId: string,
  graph: GraphIR,
): Promise<Set<string>> {
  const set = new Set<string>();
  for (const node of graph.nodes) {
    if (node.nodeType !== 'step') continue;
    const config = (node as { config?: Record<string, unknown> }).config;
    if (config?.['autoRelease'] === true) set.add(node.id);
  }
  const rows = await deps.db
    .select()
    .from(runNodeAutoRelease)
    .where(eq(runNodeAutoRelease.runId, runId));
  for (const row of rows) {
    if (row.enabled) set.add(row.nodeId);
    else set.delete(row.nodeId);
  }
  return set;
}
