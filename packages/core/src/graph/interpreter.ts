import type {
  ApprovalPayload,
  ArtifactEnvelope,
  ArtifactItem,
  ArtifactNode,
  BlackboardSnapshot,
  CanvasStreamEvent,
  CanvasStreamEventKind,
  GraphIR,
  PartialFailurePolicy,
  RerunScope,
  RunItemState,
  RuntimeVariantOverride,
  StepNode,
  TrialScope,
  UsageReport,
} from '../contracts/graph.js';
import type {
  EventBusPort,
  RecordRunItemParams,
  RepositoryPort,
  RunItemRecord,
  SandboxPort,
} from '../ports/index.js';
import {
  actualVariantHash,
  computeBlackboardContentHash,
  computeInputHash,
  effectiveNodeConfig,
  stepSourceIdentity,
} from './input-hash.js';
import {
  applyItemSeed,
  applyTrialScope,
  deriveLineageId,
  elementSourceEdge,
  itemArtifactKey,
  itemsOfArtifact,
  lineageMetaOf,
  lineageRootArtifactNode,
  resolveElementSourceArtifact,
  sliceArtifactToItem,
  splitVirtualNodeId,
  virtualNodeId,
} from './item-dimension.js';
import { validateLineageOutput } from './lineage.js';
import { planExecution, type ExecutionPlan, type PlannedStep } from './plan.js';
import { nodeWithRuntimeVariant, rehashPlannedStepForVariant } from './runtime-variant.js';
import { entryArtifactIds, isArtifactNode } from './topology.js';

/**
 * The deterministic bipartite-graph interpreter.
 *
 * Determinism here does not mean "single-threaded": steps inside a wave run concurrently,
 * but the *decisions* — which steps run, in what order waves are visited, what each step's
 * `inputHash` is — depend only on the frozen graph and the blackboard. Concurrency must
 * never change the outcome.
 *
 * Every collaborator is injected. The interpreter holds no I/O of its own, which is what
 * lets it run unchanged on Node, in a Worker, and inside an Inngest step.
 */

export type NodeOutcome =
  | { status: 'succeeded'; artifact: ArtifactEnvelope; usage?: UsageReport }
  | { status: 'failed'; error: string; usage?: UsageReport }
  | { status: 'timed_out'; error: string; usage?: UsageReport }
  | { status: 'aborted'; error: string; usage?: UsageReport };

export interface NodeExecutionContext {
  runId: string;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  planned: PlannedStep;
  /** The artifact node this step is asked to fill. */
  outputArtifact: ArtifactNode;
  /** Emit a canvas event; `seq` is assigned by the interpreter. */
  emit: (kind: CanvasStreamEventKind, payload: Record<string, unknown>) => Promise<void>;
  /** Soft-steer instructions accumulated for this step before it started. */
  revisionInstructions: readonly string[];
  /** 1-based attempt number; a rejection re-runs the step as the next attempt. */
  attempt: number;
  /** Element item identity (Issue #52 stage B); absent for a whole-step execution. */
  itemKey?: string;
  /** Runtime-derived lineage grouping for an element item. */
  lineageId?: string;
  /** Runtime-only virtual node id (`<nodeId>#<itemKey>`). Never on the canvas. */
  virtualNodeId?: string;
  /** The source item this per-item execution consumes. */
  element?: ArtifactItem;
  /** True when the artifact covers only part of its source list (trial / partial failure). */
  partial?: boolean;
  /** Source elementIds injected for a `lineageInherit` main-line step. */
  sourceElementIds?: string[];
}

/**
 * Run one step. The host supplies this: the selfhost adapter dispatches to Docker or to the
 * in-process fast tier, and tests to an in-memory double.
 */
export type NodeExecutor = (context: NodeExecutionContext) => Promise<NodeOutcome>;

export interface ApprovalRequest {
  runId: string;
  /** The artifact node that parked, not the step that produced it. */
  nodeId: string;
  attempt: number;
  planned: PlannedStep;
  artifact: ArtifactEnvelope;
  /** Per-item checkpoint identity (Issue #52 stage B), when the artifact is one item. */
  itemKey?: string;
  lineageId?: string;
}

/**
 * Ask a human to decide. Returning `null` means "no human is attached" — the interpreter
 * then treats the checkpoint as approved rather than hanging forever, which is the only
 * sane behaviour for an unattended self-hosted run.
 */
export type ApprovalRequester = (request: ApprovalRequest) => Promise<ApprovalPayload | null>;

/**
 * One rejection correction already folded into an item's retry hash, tagged with the attempt
 * that produced it (review 复审 #3).
 *
 * A durable replay seeds the corrections from the `approvals` log *and* re-enters the parked
 * item's approval wait, which recovers the very same row. Without the attempt tag the two paths
 * fold one correction twice — `['shorter', 'shorter']` — and the retried hash drifts from the
 * hash a later pass computes from the log alone, so the attempt's cache key changes between
 * passes. The attempt makes folding idempotent.
 */
export interface ItemRevisionFold {
  attempt: number;
  instruction: string;
}

export interface RunGraphParams {
  runId: string;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  workspaceId: string;
  startNodeIds?: readonly string[];
  /**
   * How far past `startNodeIds` to walk. Default `downstream`.
   *
   * `single` exists so an operator can recompute one card without paying for everything
   * that reads it; the dependants are reported as skipped, which is what marks them stale.
   */
  scope?: RerunScope;
  executeNode: NodeExecutor;
  requestApproval?: ApprovalRequester;
  /** Soft-steer instructions per step, already applied before the run starts. */
  revisionInstructionsByNode?: ReadonlyMap<string, readonly string[]>;
  /**
   * Rejection corrections per element item, keyed `<stepId>#<itemKey>` (the interpreter's task
   * key), read back from the `approvals` rows a durable replay is re-entering with.
   *
   * A replay rebuilds `itemRevisionInstructions` from scratch, so without this seed the retried
   * item would recompute the *pre-correction* input hash, hit attempt 1's cache entry and be
   * released as "succeeded" carrying the very bytes the operator rejected (review P0-1).
   */
  itemRevisionInstructionsByItem?: ReadonlyMap<string, readonly ItemRevisionFold[]>;
  /** Per-step loop iteration counters, resolved by the caller across attempts. */
  loopIterationsByNode?: ReadonlyMap<string, number>;
  /** Skill-declared config defaults, keyed by skill id. */
  configDefaultsBySkill?: ReadonlyMap<string, Record<string, unknown>>;
  /**
   * Attempt numbers already used per artifact node. A rejection re-runs the producer as
   * attempt N+1, and reusing an attempt would collide with the `approvals` and
   * `sandbox_results` primary keys.
   */
  nextAttemptByNode?: ReadonlyMap<string, number>;
  /**
   * A `branch_select` taken before this invocation started (e.g. a decision the operator
   * made while the run was suspended across a restart). A decision taken *during* this
   * invocation supersedes it.
   */
  selectedBranchNodeId?: string;
  /**
   * Artifact node ids that have been produced but not yet approved for this run, derived by the
   * host from `graph.requiresApproval` plus the `approvals` log (Issue #191 [P0] N01/F03).
   *
   * A cache hit for one of these is NOT a released artifact: the interpreter re-enters the
   * approval checkpoint (same-run crash window) and `artifactStatus` reports it `waiting` so a
   * downstream element fan-out cannot consume bytes the operator has not approved yet. A
   * cross-run hit that the host did not filter out (because the source run explicitly approved
   * it) is deliberately absent here, so it stays a免审 reuse.
   */
  pendingApprovalArtifactIds?: ReadonlySet<string>;
  /**
   * Production approval semantics (Issue #191 [P0] S6). When a *real* `requestApproval` is
   * configured, a `null` can mean the 7-day durable wait elapsed with no decision on disk — not
   * "nobody is attached". Setting this true makes the interpreter treat such a `null` as a
   * fail-closed checkpoint (keep gated, fail the step) instead of releasing downstream. Test /
   * unattended hosts that pass `requestApproval: async () => null` leave it false, preserving
   * the existing "null = unattended approval" behaviour.
   */
  approvalTimeoutFailsClosed?: boolean;
  /**
   * Issue #191 [P0] S5: resolve a cross-run, already-approved `branch_select`'s chosen branch for
   * a reused artifact, so the losing branch is pruned BEFORE the join is planned. The interpreter
   * knows the cached row's source run/attempt; the host resolves the exact source decision. Returns
   * undefined when the source did not select a branch (then it must not be免审-reused upstream).
   */
  resolveCrossRunBranchSelection?: (
    sourceRunId: string,
    nodeId: string,
    attempt: number,
  ) => Promise<string | undefined>;
  /**
   * Highest `seq` already published for this run. A resumed run must continue numbering:
   * `canvas_events` is keyed by (runId, seq), so reusing a value silently drops the new
   * event and the canvas never sees it.
   */
  startSeq?: number;
  /**
   * Artifacts that already exist before the walk starts, keyed by artifact-node id.
   *
   * An entry artifact carries its value in `sourceInput`, but that is a *declaration* on the
   * node, not a stored artifact. Unless the caller turns it into a real envelope first, a
   * step reading the entry finds nothing and the whole downstream chain runs on empty input.
   * Seeding them here keeps the interpreter's `artifactsByNode` the single source of "what a
   * step can read", whichever way the artifact came into being.
   */
  seedArtifacts?: ReadonlyMap<string, ArtifactEnvelope>;
  /**
   * Once-only lifecycle events a previous execution of this run already published, as
   * `nodeId:attempt:kind` keys (see `onceOnlyEventKey`).
   *
   * A durable replay re-runs this method's body, and `emit` re-publishes each step's
   * `node_queued`/`node_started` with a fresh seq on every replay. Each replay reads a higher
   * `startSeq`, so the `(runId, seq)` key never collides and the canvas shows a new
   * "排队→开始" group per slice. When a key is present the emit is skipped *without*
   * consuming a seq, so a replay neither duplicates the pair nor opens a gap in the log.
   * Non-lifecycle kinds are untouched: a delta or a terminal result is not a once-only
   * transition and must still flow.
   */
  alreadyEmitted?: ReadonlySet<string>;
  /** Trial slice applied when an element edge fans a list out (Issue #52 stage B). */
  trialScope?: TrialScope;
  /** Retry seed: only these item keys execute fresh (the rest come from the base run). */
  itemSeedKeys?: readonly string[];
  /** Frozen intermediate lists, keyed by artifact node id (or producer step id). */
  frozenLists?: ReadonlyMap<string, ArtifactEnvelope>;
  /**
   * Steps whose own result cache must be bypassed for this run (Issue #68 D1).
   *
   * Scoped per step id: an unrelated step still hits its cache. A forced step's input hash
   * also folds {@link forcedRerunToken}, so its fresh artifact is written as a new row rather
   * than overwriting the cached one; downstream steps therefore miss naturally.
   */
  forceExecuteNodeIds?: ReadonlySet<string>;
  /**
   * Cache namespace token folded into forced steps' input hashes. Defaults to `runId`, which is
   * already a fresh uuid per run and stays stable across durable replays of the same run.
   */
  forcedRerunToken?: string;
  /** Light-step concurrency for item pipelining; defaults to `SECONDLOOP_ITEM_CONCURRENCY`. */
  itemConcurrency?: number;
  /** Steps whose items release without a per-item checkpoint (persisted auto-release). */
  autoReleaseNodes?: ReadonlySet<string>;
  /**
   * The runtime-effective variant for one `(runId, nodeId)`, read at the moment a task starts
   * (Issue #52 stage B, strategy B). A queued item inherits the newest applied variant; a task
   * that already started is never re-read, so an in-flight session is never replaced.
   *
   * The host supplies this because the record lives in Postgres and has to be validated
   * against the current draft; the interpreter stays I/O-free. Absent means "always the
   * frozen snapshot's variant", which is exactly the pre-stage-B behaviour.
   */
  resolveVariantOverride?: (
    runId: string,
    nodeId: string,
  ) => Promise<RuntimeVariantOverride | null>;
}

export interface RunGraphResult {
  runId: string;
  status: 'succeeded' | 'failed';
  /** Filled artifact nodes, including entries and cache hits. */
  artifactsByNode: Map<string, ArtifactEnvelope>;
  /** Artifact nodes served from the cache instead of being recomputed. */
  cacheHits: string[];
  /** Steps that actually ran, in completion order. */
  executed: string[];
  skipped: ExecutionPlan['skipped'];
  usage: UsageReport;
  errors: Array<{ nodeId: string; error: string }>;
  /** Highest attempt number used per artifact node (and per item), so a resume continues. */
  attemptsByNode: Map<string, number>;
  /** Persisted item-dimension rows observed during the run (Issue #52 stage B). */
  runItems?: RunItemRecord[];
  /** Per-item artifact envelopes, keyed by `<artifactNodeId>#<itemKey>`. */
  itemArtifacts?: Map<string, ArtifactEnvelope>;
}

export interface GraphInterpreterDeps {
  sandbox: SandboxPort;
  eventBus: EventBusPort;
  repository: RepositoryPort;
  /**
   * Persist an interpreter-synthesised artifact (the fan-in aggregate list of an element
   * step). Optional so in-memory tests that only inspect the returned maps keep working.
   */
  recordArtifact?: (artifact: ArtifactEnvelope) => Promise<void>;
  /**
   * Optional host-supplied backfill for a list artifact whose stored row has no `items` yet
   * (a row written before the item dimension was wired, or a cross-run cache hit that predates
   * it). Core owns no storage, so the host reads the artifact body and materialises `items`;
   * it must be a no-op when the artifact already carries items or is not a whole-step list.
   * Without it a re-used `videos` blob stays "list-shaped but empty" and its fan-out starves.
   */
  hydrateListArtifact?: (
    node: ArtifactNode,
    artifact: ArtifactEnvelope,
  ) => Promise<ArtifactEnvelope>;
}

/**
 * The key a once-only lifecycle event is deduplicated by, or `undefined` for kinds that
 * may legitimately repeat within a run.
 *
 * `node_queued` and `node_started` describe a single transition per attempt. A durable
 * replay re-runs the interpreter body and would otherwise publish a second queued→started
 * pair for the same attempt; keying on `nodeId:attempt:kind` lets the caller hand back what
 * was already published and have the interpreter skip it. Every other kind is a stream
 * (deltas, tool calls) or a terminal result that must not be swallowed, so it returns
 * `undefined` and is left alone.
 */
export function onceOnlyEventKey(
  nodeId: string,
  attempt: number,
  kind: CanvasStreamEventKind,
  itemKey?: string,
): string | undefined {
  if (
    kind === 'node_queued' ||
    kind === 'node_started' ||
    // Issue #191 [P0] N01: a same-run replay that re-enters a checkpoint must not re-publish
    // `checkpoint_waiting` on every slice. Keyed per attempt (and per item) so a genuine
    // attempt+1 / item still emits its own waiting event.
    kind === 'checkpoint_waiting' ||
    // Issue #191 [P0] S10: `artifact_ready` is a terminal result per (node, item, attempt).
    // Keying it lets a replay that re-enters a parked/partial item re-publish a *missing*
    // `artifact_ready` idempotently (the S10 crash window) without duplicating one already in
    // the durable log. Loop iterations and retries use a fresh attempt, so they still emit.
    kind === 'artifact_ready'
  ) {
    return itemKey === undefined || itemKey === ''
      ? `${nodeId}:${attempt}:${kind}`
      : `${nodeId}#${itemKey}:${attempt}:${kind}`;
  }
  return undefined;
}

export class GraphInterpreter {
  private readonly deps: GraphInterpreterDeps;

  constructor(deps: GraphInterpreterDeps) {
    this.deps = deps;
  }

  /**
   * Backfill a list artifact's `items` from its stored body when the host wired a hydrator.
   *
   * Applied only where an artifact enters the map from a *cached* row; freshly produced
   * artifacts are hydrated by the host before they are recorded and returned.
   */
  private async hydrateCachedArtifact(
    node: ArtifactNode | undefined,
    artifact: ArtifactEnvelope,
  ): Promise<ArtifactEnvelope> {
    const hydrate = this.deps.hydrateListArtifact;
    if (hydrate === undefined || node === undefined) return artifact;
    return hydrate(node, artifact);
  }

  /**
   * Execute a run to completion.
   *
   * Waves are visited in order; inside a wave every step starts together. A step failure
   * fails the run rather than continuing, because a downstream step would otherwise run
   * against a missing input and produce a plausible-looking artifact built on nothing.
   */
  async run(params: RunGraphParams): Promise<RunGraphResult> {
    const { graph } = params;
    const itemAware =
      graph.edges.some((edge) => edge.fanout === 'element') ||
      graph.edges.some((edge) => edge.lineageInherit === true) ||
      params.trialScope !== undefined ||
      (params.itemSeedKeys?.length ?? 0) > 0 ||
      (params.frozenLists?.size ?? 0) > 0;
    if (!itemAware) return this.runWaveBased(params);
    return this.runItemPipeline(params);
  }

  private async runWaveBased(params: RunGraphParams): Promise<RunGraphResult> {
    const { runId, graph, blackboard, executeNode } = params;
    const forcedRerunToken = params.forcedRerunToken ?? runId;
    const forcedStep = (stepId: string): boolean =>
      params.forceExecuteNodeIds?.has(stepId) === true;

    // The frozen snapshot is authoritative. If a caller mutated `entries` without
    // refreshing `contentHash`, recompute so a changed blackboard cannot hit the cache
    // under a stale hash.
    const contentHash = computeBlackboardContentHash(blackboard.entries, blackboard.assetUris);

    const artifactsByNode = new Map<string, ArtifactEnvelope>(params.seedArtifacts ?? []);
    for (const [key, artifact] of params.frozenLists ?? []) {
      artifactsByNode.set(key, artifact);
    }
    const cacheHits: string[] = [];
    const executed: string[] = [];
    const errors: Array<{ nodeId: string; error: string }> = [];
    const usage: UsageReport = {
      promptTokens: 0,
      completionTokens: 0,
      sandboxSeconds: 0,
      modelCalls: 0,
    };
    const attemptsByNode = new Map<string, number>(params.nextAttemptByNode ?? []);
    const revisionInstructions = new Map(params.revisionInstructionsByNode ?? []);
    const loopIterations = new Map(params.loopIterationsByNode ?? []);

    let seq = params.startSeq ?? 0;
    const alreadyEmitted = params.alreadyEmitted;
    const emit = async (
      nodeId: string,
      attempt: number,
      kind: CanvasStreamEventKind,
      payload: Record<string, unknown>,
      itemKey?: string,
    ): Promise<void> => {
      // A replay must not re-open a pair the run already published. Skipping before the
      // seq increment keeps the numbering contiguous: the next real event takes the next
      // integer rather than leaving a hole where the suppressed one would have been.
      if (alreadyEmitted !== undefined) {
        const key = onceOnlyEventKey(nodeId, attempt, kind, itemKey);
        if (key !== undefined && alreadyEmitted.has(key)) return;
      }
      seq += 1;
      const event: CanvasStreamEvent = {
        runId,
        nodeId,
        attempt,
        ...(itemKey === undefined || itemKey === '' ? {} : { itemKey }),
        seq,
        ts: Date.now(),
        kind,
        payload: itemKey === undefined || itemKey === '' ? payload : { ...payload, itemKey },
      };
      await this.deps.eventBus.publish(runId, event);
    };

    // The plan is rebuilt before every wave, for two reasons that both come from the same
    // fact: a step's fan-in only exists once its predecessors have produced artifacts.
    // Rebuilding is cheap and safe — wave layering depends only on the graph, and the
    // artifact map grows monotonically, so a step that has not run yet always resolves to
    // the same `inputHash`.
    let selectedBranchNodeId = params.selectedBranchNodeId ?? null;
    // Issue #191 [P0] N01/F03: a mutable copy so an approval resolved *during* this pass
    // releases the artifact's downstream gate immediately (the host's snapshot is static).
    const pendingApproval = new Set<string>(params.pendingApprovalArtifactIds ?? []);
    const buildPlan = (selection: string | null): ExecutionPlan =>
      planExecution({
        graph,
        blackboardContentHash: contentHash,
        artifactsByNode,
        ...(params.startNodeIds ? { startNodeIds: params.startNodeIds } : {}),
        ...(params.scope === undefined ? {} : { scope: params.scope }),
        ...(selection === null ? {} : { selectedBranchNodeId: selection }),
        ...(params.configDefaultsBySkill
          ? { configDefaultsBySkill: params.configDefaultsBySkill }
          : {}),
        ...(revisionInstructions.size > 0
          ? { revisionInstructionsByNode: revisionInstructions }
          : {}),
        ...(loopIterations.size > 0 ? { loopIterationsByNode: loopIterations } : {}),
        ...(params.trialScope === undefined ? {} : { trialScope: params.trialScope }),
        ...(params.itemSeedKeys === undefined ? {} : { itemSeedKeys: params.itemSeedKeys }),
        ...(params.frozenLists === undefined ? {} : { frozenLists: params.frozenLists }),
        ...(params.forceExecuteNodeIds === undefined
          ? {}
          : { forceExecuteNodeIds: params.forceExecuteNodeIds }),
        forcedRerunToken,
      });

    /** Steps already entered. A rebuild must never re-enter one. */
    const attempted = new Set<string>();
    /**
     * Steps whose outcome was failed/aborted, and steps blocked because an upstream one failed.
     *
     * The wave walk used to keep running later waves after a failure; a downstream step then
     * ran against an empty input slot and produced a plausible-looking artifact built on
     * nothing (the ba9abf0b `likes-table` garbage artifact). Blocking mirrors the item
     * pipeline: the step is skipped with `upstream_failed` and never executed.
     */
    const failedSteps = new Set<string>();
    const blockedSteps = new Set<string>();
    const producerStepOfArtifact = (artifactId: string): string | undefined =>
      graph.edges.find(
        (edge) =>
          edge.target === artifactId &&
          edge.direction === 'step_to_artifact' &&
          edge.kind === 'data',
      )?.source;
    const upstreamFailed = (stepId: string): boolean => {
      const upstreamEdges = graph.edges.filter(
        (edge) =>
          edge.target === stepId &&
          edge.direction === 'artifact_to_step' &&
          (edge.kind === 'data' || edge.kind === 'branch'),
      );
      return upstreamEdges.some((edge) => {
        const producer = producerStepOfArtifact(edge.source);
        return (
          producer !== undefined &&
          (failedSteps.has(producer) || blockedSteps.has(producer))
        );
      });
    };
    const markBlocked = async (stepId: string): Promise<void> => {
      attempted.add(stepId);
      if (blockedSteps.has(stepId)) return;
      blockedSteps.add(stepId);
      await emit(stepId, 1, 'node_skipped', { reason: 'upstream_failed' });
    };

    /** The artifact node a step writes. Every step has exactly one output port. */
    const outputArtifactOf = (step: StepNode): ArtifactNode | undefined => {
      const edge = graph.edges.find(
        (candidate) => candidate.source === step.id && candidate.direction === 'step_to_artifact',
      );
      if (edge === undefined) return undefined;
      const node = graph.nodes.find((candidate) => candidate.id === edge.target);
      return node !== undefined && isArtifactNode(node) ? node : undefined;
    };

    /**
     * Every artifact node a step is wired to produce.
     *
     * `outputArtifactOf` still names the single artifact the executor fills, but a relay has
     * to look at *all* of them: a multi-output step can relay its second product while the
     * first is untouched, and scanning only the first edge would miss that and re-execute
     * the very step the relay exists to skip (P0-3).
     */
    const outputArtifactsOf = (step: StepNode): ArtifactNode[] =>
      graph.edges
        .filter(
          (candidate) =>
            candidate.source === step.id && candidate.direction === 'step_to_artifact',
        )
        .map((edge) => graph.nodes.find((candidate) => candidate.id === edge.target))
        .filter((node): node is ArtifactNode => node !== undefined && isArtifactNode(node));

    /**
     * True when this run already carries a human relay substitute for one of the step's
     * outputs. Such a step is skipped by the relay guard even if its upstream is missing
     * (P0-3), so the missing-upstream preflight must not fail it first.
     */
    const relayedInThisRun = (stepId: string): boolean =>
      graph.edges.some((edge) => {
        if (edge.source !== stepId || edge.direction !== 'step_to_artifact') return false;
        const seeded = artifactsByNode.get(edge.target);
        return seeded?.origin === 'human_relay' && seeded.runId === runId;
      });

    const settleWholeApproval = (
      outputArtifact: ArtifactNode,
      stepId: string,
      attempt: number,
      planned: PlannedStep,
      envelope: ArtifactEnvelope,
    ) =>
      runApprovalCheckpoint({
        requestApproval: params.requestApproval,
        approvalTimeoutFailsClosed: params.approvalTimeoutFailsClosed,
        emit,
        runId,
        artifactsByNode,
        pendingApproval,
        errors,
        failedSteps,
        setSelectedBranch: (id) => {
          selectedBranchNodeId = id;
        },
        outputArtifact,
        stepId,
        attempt,
        planned,
        envelope,
      });

    const runOne = async (
      planned: PlannedStep,
      attempt: number,
    ): Promise<ApprovalPayload | null> => {
      const step = planned.node;
      attempted.add(step.id);

      const outputArtifact = outputArtifactOf(step);
      if (outputArtifact === undefined) {
        // A step with no output cannot be planned into a run; `validateGraph` reports it as
        // an unknown slot, and reaching here means the graph changed mid-run.
        errors.push({ nodeId: step.id, error: 'step has no output artifact to fill' });
        failedSteps.add(step.id);
        await emit(step.id, attempt, 'node_failed', { error: 'step has no output artifact' });
        return null;
      }

      // A human relay replaces a step's output with an artifact the operator supplied, so
      // the step itself must not run: re-executing it would overwrite the substitute and
      // waste the very cost the relay exists to avoid. The seeded relay artifact is already
      // in `artifactsByNode`, so downstream fan-in reads it; this branch only has to stop
      // this step and let the canvas show it as a deliberate skip rather than a failure.
      // Checked before the cache lookup: a relay row carries a private `relay:` inputHash
      // that can never be a cache key anyway, and skipping first keeps the intent explicit.
      //
      // Guard against cross-run hijack (P0-1): a relay only suppresses the step when the row
      // was written by *this* run. `loadExistingArtifacts` also seeds the base run's relay
      // rows, and without the `runId` check an upstream/downstream re-run that re-enters
      // this step would be wrongly skipped, letting the old relay stand in for fresh work.
      // Scanning all produced artifacts (not just the first) covers a multi-output step whose
      // relayed product is the second one (P0-3).
      for (const produced of outputArtifactsOf(step)) {
        const seeded = artifactsByNode.get(produced.id);
        if (seeded?.origin === 'human_relay' && seeded.runId === runId) {
          await emit(produced.id, seeded.attempt, 'artifact_ready', {
            artifactId: seeded.artifactId,
            fromCache: false,
          });
          await emit(step.id, attempt, 'node_skipped', { reason: 'relayed' });
          return null;
        }
      }

      // The cache check is async, so it cannot happen during planning. A hit still
      // registers its artifact for downstream fan-in but must not re-run — this is the
      // "unchanged input, 100% cache hit" rule from the acceptance criteria.
      //
      // The lookup always uses the planned input hash (which already carries the forced
      // token for a forced step). Only a cross-run row is rejected for a forced step: a row
      // from THIS run is a durable-replay hit and must not re-execute the step (P0-4).
      const cachedRow = await this.deps.repository.findCachedArtifactByInputHash(
        params.workspaceId,
        planned.inputHash,
      );
      const cached =
        cachedRow !== null && forcedStep(step.id) && cachedRow.runId !== runId
          ? null
          : cachedRow;
      // F07-B: a cache row for a *different* artifact node is cross-talk; never reuse it.
      if (cached !== null && cached.nodeId === outputArtifact.id) {
        // A manual row outranks the cache hit (its key describes what the *AI* produced, not a
        // version the operator saved over it). Issue #191 [P0] S4: the manual version is chosen
        // as the display/consumption version, but it is STILL gated below when the node requires
        // approval — a saved edit is not an approval, and skipping the checkpoint left a stalled
        // `pending` with no thaw.
        const existing = artifactsByNode.get(outputArtifact.id);
        // A historical list row may predate the item-dimension wiring and carry no `items`;
        // backfill them from the stored body so a re-used list can still fan out.
        const hydrated = await this.hydrateCachedArtifact(outputArtifact, cached);
        const chosen = existing?.origin === 'manual' ? existing : hydrated;
        const sameRunReplay = chosen.runId === runId;
        const requires =
          outputArtifact.requiresApproval === true &&
          params.autoReleaseNodes?.has(step.id) !== true;
        // Re-enter the checkpoint for a produced-but-unapproved artifact this run owns, OR a
        // manual version that still needs sign-off. A cross-run hit the host left here was
        // verified approved upstream, so it stays a免审 reuse (absent from `pendingApproval`).
        const needsApproval =
          requires &&
          (sameRunReplay || chosen.origin === 'manual' || pendingApproval.has(outputArtifact.id));
        // S3: gate synchronously BEFORE the map is exposed or any `await emit` yields, so a
        // sibling completing mid-publish cannot let downstream consume unreviewed bytes.
        if (needsApproval) {
          pendingApproval.add(outputArtifact.id);
          attemptsByNode.set(
            outputArtifact.id,
            Math.max(attemptsByNode.get(outputArtifact.id) ?? 0, chosen.attempt),
          );
        }
        if (chosen.origin !== 'manual' && !sameRunReplay) cacheHits.push(outputArtifact.id);
        if (!needsApproval) {
          // S5: resolve the source run's branch selection BEFORE exposing the artifact to the
          // map / awaiting any emit, so a concurrent sibling cannot plan the join with both
          // branches before the selection is applied.
          if (chosen.runId !== runId && outputArtifact.requiresApproval === true) {
            const branchId = await params.resolveCrossRunBranchSelection?.(
              chosen.runId,
              outputArtifact.id,
              chosen.attempt,
            );
            if (branchId !== undefined) selectedBranchNodeId = branchId;
          }
        }
        artifactsByNode.set(outputArtifact.id, { ...chosen, nodeId: outputArtifact.id });
        await emit(outputArtifact.id, chosen.attempt, 'artifact_ready', {
          artifactId: chosen.artifactId,
          fromCache: chosen.origin !== 'manual' && !sameRunReplay,
          ...(chosen.origin === 'manual' || sameRunReplay ? {} : { sourceRunId: chosen.runId }),
        });
        if (!needsApproval) return null;
        const { decision } = await settleWholeApproval(
          outputArtifact,
          step.id,
          chosen.attempt,
          planned,
          { ...chosen, nodeId: outputArtifact.id },
        );
        return decision;
      }

      await emit(step.id, attempt, 'node_started', { inputHash: planned.inputHash });

      const outcome = await executeNode({
        runId,
        graph,
        blackboard,
        planned,
        outputArtifact,
        emit: (kind, payload) => emit(step.id, attempt, kind, payload),
        revisionInstructions: revisionInstructions.get(step.id) ?? [],
        attempt,
      });

      if (outcome.usage) accumulateUsage(usage, outcome.usage);

      if (outcome.status === 'succeeded') {
        // The artifact is keyed by the node it fills, not by the step that produced it, so
        // a downstream fan-in lookup and a canvas card agree on the identity.
        const envelope: ArtifactEnvelope = {
          ...outcome.artifact,
          nodeId: outputArtifact.id,
          attempt,
        };
        const requires =
          outputArtifact.requiresApproval === true &&
          params.autoReleaseNodes?.has(step.id) !== true;
        // S3: gate synchronously BEFORE the map is exposed or any `await emit` yields, so a
        // parallel sibling completing mid-publish cannot let downstream fan-out run early.
        if (requires) pendingApproval.add(outputArtifact.id);
        artifactsByNode.set(outputArtifact.id, envelope);
        attemptsByNode.set(outputArtifact.id, attempt);
        executed.push(step.id);
        await emit(outputArtifact.id, attempt, 'artifact_ready', {
          artifactId: envelope.artifactId,
          fromCache: false,
          // The step's own cost travels with the event that says it finished: the client's
          // live buffer is gone after a refresh, and the event log is what remains to
          // rebuild the card's duration and token line from.
          ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
        });

        // A run-scoped auto-release node (sample trial / operator override) skips the checkpoint.
        if (!requires) return null;

        // Issue #191 [P0] E3: the fresh and cached paths share exactly one approval block.
        const { decision } = await settleWholeApproval(
          outputArtifact,
          step.id,
          attempt,
          planned,
          envelope,
        );
        return decision;
      }

      // An aborted or failed attempt produced no usable artifact; drop any it left behind so a
      // downstream step cannot consume the bytes of a run that was stopped (review 复审 #4).
      artifactsByNode.delete(outputArtifact.id);
      errors.push({ nodeId: step.id, error: outcome.error });
      failedSteps.add(step.id);
      const kind: CanvasStreamEventKind =
        outcome.status === 'aborted' ? 'node_aborted' : 'node_failed';
      // A failed step still burned tokens and sandbox time; dropping its usage would make a
      // retried-then-failed node look free in the run's total.
      await emit(step.id, attempt, kind, {
        error: outcome.error,
        ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
      });
      return null;
    };

    /**
     * Run a wave's steps.
     *
     * The attempt number is derived per step from `attemptsByNode`, so a step re-entered
     * after a rejection uses the next number instead of colliding with the row the previous
     * attempt already wrote.
     */
    const runWave = async (steps: readonly PlannedStep[]): Promise<void> => {
      const runnable: PlannedStep[] = [];
      for (const planned of steps) {
        if (upstreamFailed(planned.node.id)) {
          await markBlocked(planned.node.id);
          continue;
        }
        runnable.push(planned);
      }
      await Promise.all(
        runnable.map((planned) => {
          const artifactId = outputArtifactOf(planned.node)?.id ?? planned.node.id;
          const attempt = (attemptsByNode.get(artifactId) ?? 0) + 1;
          return runOne(planned, attempt);
        }),
      );
    };

    let plan = buildPlan(selectedBranchNodeId);
    // Required scalar port with no upstream artifact: fail the seeded step explicitly before
    // the walk starts (Issue #68 D1). Only start seeds are checked — a downstream step's
    // upstream may simply not have run yet in this pass, and gets replanned once it lands.
    if (params.startNodeIds !== undefined && params.startNodeIds.length > 0) {
      const startSeeds = new Set(params.startNodeIds);
      const reported = new Set<string>();
      for (const missing of plan.missingUpstream) {
        if (missing.slot === undefined) continue;
        if (!startSeeds.has(missing.nodeId) || reported.has(missing.nodeId)) continue;
        // A relay row written by this run substitutes the step's output; let `runOne`'s
        // relay guard skip it instead of failing on the missing upstream (P0-3).
        if (relayedInThisRun(missing.nodeId)) continue;
        reported.add(missing.nodeId);
        const sourceLabel =
          graph.nodes.find((node) => node.id === missing.sourceNodeId)?.label ??
          missing.sourceNodeId;
        const message = `上游步骤「${sourceLabel}」的产物「${missing.slot}」未产出，无法执行本步骤；请先重跑上游步骤或补齐入口参数。`;
        errors.push({ nodeId: missing.nodeId, error: message });
        failedSteps.add(missing.nodeId);
        attempted.add(missing.nodeId);
        await emit(missing.nodeId, 1, 'node_failed', { error: message });
      }
    }
    for (let waveIndex = 0; ; waveIndex += 1) {
      const wave = plan.waves[waveIndex];
      if (wave === undefined) break;

      const pending = wave.steps.filter((planned) => !attempted.has(planned.node.id));
      if (pending.length === 0) continue;

      // Blocked downstream nodes are skipped before queuing, so the canvas never sees them
      // "running" and no executor is asked to run them against a missing upstream.
      const runnable: PlannedStep[] = [];
      for (const planned of pending) {
        if (upstreamFailed(planned.node.id)) {
          await markBlocked(planned.node.id);
          continue;
        }
        runnable.push(planned);
      }
      if (runnable.length === 0) continue;

      for (const planned of runnable) {
        await emit(planned.node.id, 1, 'node_queued', { wave: wave.index });
      }

      // A checkpoint gates the rest of its own wave. Running the whole wave in parallel
      // would start the siblings before the human answered, and a `branch_select` could
      // then no longer stop work it was supposed to prune.
      const checkpoints = runnable.filter(
        (planned) => outputArtifactOf(planned.node)?.requiresApproval === true,
      );
      const rest = runnable.filter(
        (planned) => outputArtifactOf(planned.node)?.requiresApproval !== true,
      );

      for (const planned of checkpoints) {
        const artifactId = outputArtifactOf(planned.node)?.id ?? planned.node.id;
        const attempt = (attemptsByNode.get(artifactId) ?? 0) + 1;
        const decision = await runOne(planned, attempt);
        // Branch selection / corrupt-branch fail-closed are applied inside the shared
        // checkpoint (`runApprovalCheckpoint`); here we only handle the retry bookkeeping.
        if (decision != null && decision.decision === 'reject') {
          // A rejection means "redo this step with the instruction". The instruction is
          // folded into the input hash so the retry misses the cache, and the step is
          // re-entered as the next attempt.
          if (decision.revisionInstruction !== undefined) {
            revisionInstructions.set(planned.node.id, [
              ...(revisionInstructions.get(planned.node.id) ?? []),
              decision.revisionInstruction,
            ]);
          }
          attempted.delete(planned.node.id);
        }
      }

      if (checkpoints.length > 0) {
        // The decision may have cut part of this wave; `attempted` keeps the survivors
        // from running twice.
        plan = buildPlan(selectedBranchNodeId);
        const survivors = rest.filter((planned) => !attempted.has(planned.node.id));
        await runWave(survivors);
        plan = buildPlan(selectedBranchNodeId);
        waveIndex -= 1;
        continue;
      }

      await runWave(rest);
      plan = buildPlan(selectedBranchNodeId);
    }

    // Bounded quality loops run *after* the first pass so the terminating condition can
    // read a memoized artifact instead of depending on timing.
    await this.runLoops({ graph, plan, artifactsByNode, runWave, errors });

    for (const skipped of plan.skipped) {
      await emit(skipped.nodeId, 1, 'node_skipped', { reason: skipped.reason });
    }

    return {
      runId,
      status: errors.length === 0 ? 'succeeded' : 'failed',
      artifactsByNode,
      cacheHits,
      executed,
      skipped: plan.skipped,
      usage,
      errors,
      attemptsByNode,
    };
  }

  /**
   * The item-dimension pipeline scheduler (Issue #52 stage B).
   *
   * Unlike the wave walk, this does not barrier a whole layer: every element item is an
   * independent task, so item #1 can enter step B as soon as it finishes step A while item #2
   * is still running A. Tasks are driven by a bounded in-process pool (no per-layer
   * `Promise.all` expansion and no parallel `waitForEvent`), with `run_items` persisted as the
   * durable per-item state. Whole steps and fan-in aggregates are tasks too, so one scheduler
   * handles both shapes without changing the pre-stage-B wave walk for plain graphs.
   */
  private async runItemPipeline(params: RunGraphParams): Promise<RunGraphResult> {
    const { runId, graph, blackboard, executeNode } = params;
    const forcedRerunToken = params.forcedRerunToken ?? runId;
    const forcedStep = (stepId: string): boolean =>
      params.forceExecuteNodeIds?.has(stepId) === true;
    const workspaceId = params.workspaceId;
    const repository = this.deps.repository;
    const contentHash = computeBlackboardContentHash(blackboard.entries, blackboard.assetUris);

    /** Fold the per-run forced token into a re-hashed planned step for a forced node. */
    const withForcedRerunToken = (
      planned: PlannedStep,
      node: StepNode,
      revisionForItem: readonly string[],
      attempt?: number,
    ): PlannedStep => {
      if (!forcedStep(node.id)) return { ...planned, node };
      return {
        ...planned,
        node,
        inputHash: computeInputHash({
          upstreamArtifactHashes: planned.upstreamArtifacts.map((artifact) => artifact.inputHash),
          sourceIdentity: stepSourceIdentity(node),
          nodeConfig: planned.effectiveConfig,
          blackboardContentHash: contentHash,
          humanRevisionInstructions: revisionForItem,
          loopIteration: planned.loopIteration,
          ...(planned.lineageId === undefined ? {} : { lineageId: planned.lineageId }),
          ...(planned.itemKey === undefined ? {} : { itemKey: planned.itemKey }),
          ...(attempt === undefined ? {} : { attempt }),
          actualVariantHash: actualVariantHash(node),
          forcedRerunToken,
        }),
      };
    };

    const artifactsByNode = new Map<string, ArtifactEnvelope>();
    const itemArtifacts = new Map<string, ArtifactEnvelope>();
    for (const [key, artifact] of params.seedArtifacts ?? []) {
      if (key.includes('#')) itemArtifacts.set(key, artifact);
      else artifactsByNode.set(key, artifact);
    }
    for (const [key, artifact] of params.frozenLists ?? []) {
      const addressed = graph.nodes.find((candidate) => candidate.id === key);
      if (addressed !== undefined && addressed.nodeType === 'step') {
        const produced = graph.edges.find(
          (edge) =>
            edge.source === key &&
            edge.direction === 'step_to_artifact' &&
            edge.kind === 'data',
        );
        const target = produced?.target ?? key;
        artifactsByNode.set(target, { ...artifact, nodeId: target });
      } else {
        artifactsByNode.set(key, { ...artifact, nodeId: key });
      }
    }

    // Seed artifacts also feed the planner directly (retry-failed-items, a from-node rerun, a
    // frozen list, or an entry list used as an element source), not through the cache lookup,
    // so a pre-wiring row with `items = NULL` must be backfilled here too or the fan-out
    // plans zero items. The host hydrator is a no-op for non-list nodes, per-item rows and
    // artifacts that already carry items.
    if (this.deps.hydrateListArtifact !== undefined) {
      for (const [key, artifact] of [...artifactsByNode.entries()]) {
        const node = graph.nodes.find((candidate) => candidate.id === key);
        if (node === undefined || node.nodeType !== 'artifact') continue;
        artifactsByNode.set(key, await this.deps.hydrateListArtifact(node, artifact));
      }
    }

    // Issue #157 P1: remember each element step's original source scope (after trial scope)
    // before any upstream `skip_failed` aggregate can shrink the list on a later replan.
    const originalItemIdsByStep = new Map<string, string[]>();
    const captureOriginalItemScope = (stepId: string): void => {
      if (originalItemIdsByStep.has(stepId)) return;
      const edge = elementSourceEdge(graph, stepId);
      if (edge === undefined) return;
      const resolved = resolveElementSourceArtifact(graph, edge.source, artifactsByNode);
      if (resolved === undefined) return;
      const scoped = applyTrialScope(itemsOfArtifact(resolved.artifact), params.trialScope);
      if (scoped.items.length === 0) return;
      originalItemIdsByStep.set(
        stepId,
        scoped.items.map((item) => item.elementId),
      );
    };
    for (const node of graph.nodes) {
      if (node.nodeType === 'step' && elementSourceEdge(graph, node.id) !== undefined) {
        captureOriginalItemScope(node.id);
      }
    }

    const cacheHits: string[] = [];
    const executed: string[] = [];
    const errors: Array<{ nodeId: string; error: string }> = [];
    const usage: UsageReport = {
      promptTokens: 0,
      completionTokens: 0,
      sandboxSeconds: 0,
      modelCalls: 0,
    };
    const attemptsByNode = new Map<string, number>(params.nextAttemptByNode ?? []);
    const revisionInstructions = new Map(params.revisionInstructionsByNode ?? []);
    const loopIterations = new Map(params.loopIterationsByNode ?? []);
    const runItems = new Map<string, RunItemRecord>();
    // Seed from what this run already persisted (Issue #52 stage B). A durable replay
    // re-enters this method with an empty in-memory map; without this an item that was
    // `awaiting_approval` or already `approved` would be recomputed or released as if the
    // human had never answered. `recordRunItem` is an upsert on (run,node,item,attempt), so
    // the live path simply overwrites these entries as it advances.
    for (const persisted of (await this.deps.repository.listRunItems?.(runId)) ?? []) {
      const key = `${persisted.nodeId}#${persisted.itemKey}`;
      const previous = runItems.get(key);
      if (previous === undefined || persisted.attempt >= previous.attempt) {
        runItems.set(key, persisted);
      }
    }

    const recordItem = async (entry: RecordRunItemParams): Promise<void> => {
      runItems.set(`${entry.nodeId}#${entry.itemKey}`, {
        runId: entry.runId,
        nodeId: entry.nodeId,
        itemKey: entry.itemKey,
        lineageId: entry.lineageId ?? null,
        attempt: entry.attempt,
        state: entry.state,
        variantHash: entry.variantHash ?? null,
        inputHash: entry.inputHash ?? null,
        error: entry.error ?? null,
      });
      await this.deps.repository.recordRunItem?.(entry);
    };

    let seq = params.startSeq ?? 0;
    const alreadyEmitted = params.alreadyEmitted;
    const emit = async (
      nodeId: string,
      attempt: number,
      kind: CanvasStreamEventKind,
      payload: Record<string, unknown>,
      itemKey?: string,
    ): Promise<void> => {
      if (alreadyEmitted !== undefined) {
        const key = onceOnlyEventKey(nodeId, attempt, kind, itemKey);
        if (key !== undefined && alreadyEmitted.has(key)) return;
      }
      seq += 1;
      const event: CanvasStreamEvent = {
        runId,
        nodeId,
        attempt,
        ...(itemKey === undefined || itemKey === '' ? {} : { itemKey }),
        seq,
        ts: Date.now(),
        kind,
        payload: itemKey === undefined || itemKey === '' ? payload : { ...payload, itemKey },
      };
      await this.deps.eventBus.publish(runId, event);
    };

    let selectedBranchNodeId = params.selectedBranchNodeId ?? null;
    // Issue #191 [P0] N01/F03: a mutable copy so an approval resolved *during* this pass
    // releases the artifact's downstream gate immediately (the host's snapshot is static).
    const pendingApproval = new Set<string>(params.pendingApprovalArtifactIds ?? []);
    const buildPlan = (selection: string | null): ExecutionPlan =>
      planExecution({
        graph,
        blackboardContentHash: contentHash,
        artifactsByNode,
        ...(params.startNodeIds ? { startNodeIds: params.startNodeIds } : {}),
        ...(params.scope === undefined ? {} : { scope: params.scope }),
        ...(selection === null ? {} : { selectedBranchNodeId: selection }),
        ...(params.configDefaultsBySkill
          ? { configDefaultsBySkill: params.configDefaultsBySkill }
          : {}),
        ...(revisionInstructions.size > 0
          ? { revisionInstructionsByNode: revisionInstructions }
          : {}),
        ...(loopIterations.size > 0 ? { loopIterationsByNode: loopIterations } : {}),
        ...(params.trialScope === undefined ? {} : { trialScope: params.trialScope }),
        ...(params.itemSeedKeys === undefined ? {} : { itemSeedKeys: params.itemSeedKeys }),
        ...(params.frozenLists === undefined ? {} : { frozenLists: params.frozenLists }),
        ...(params.forceExecuteNodeIds === undefined
          ? {}
          : { forceExecuteNodeIds: params.forceExecuteNodeIds }),
        forcedRerunToken,
      });

    const outputArtifactOf = (step: StepNode): ArtifactNode | undefined => {
      const edge = graph.edges.find(
        (candidate) => candidate.source === step.id && candidate.direction === 'step_to_artifact',
      );
      if (edge === undefined) return undefined;
      const node = graph.nodes.find((candidate) => candidate.id === edge.target);
      return node !== undefined && isArtifactNode(node) ? node : undefined;
    };

    /** True when this run already carries a human relay substitute for a step output (P0-3). */
    const relayedInThisRun = (stepId: string): boolean =>
      graph.edges.some((edge) => {
        if (edge.source !== stepId || edge.direction !== 'step_to_artifact') return false;
        const seeded = artifactsByNode.get(edge.target);
        return seeded?.origin === 'human_relay' && seeded.runId === runId;
      });

    const producerStepOfArtifactNode = (artifactId: string): string | undefined =>
      graph.edges.find(
        (edge) =>
          edge.target === artifactId &&
          edge.direction === 'step_to_artifact' &&
          edge.kind === 'data',
      )?.source;

    const entryIds = new Set(entryArtifactIds(graph));
    const attempted = new Set<string>();
    const aggregated = new Set<string>();
    const failedSteps = new Set<string>();
    const blockedWhole = new Set<string>();
    // Explicit preflight for seeded single-node runs (sample trial / retry): a start element
    // step with no resolvable upstream list, or a trial/item seed that selects zero items,
    // must fail with a named error instead of succeeding with zero run_items.
    const startSeeds = new Set(params.startNodeIds ?? []);
    if (startSeeds.size > 0) {
      const preflight = buildPlan(selectedBranchNodeId);
      const reported = new Set<string>();
      const failSeed = async (
        nodeId: string,
        sourceNodeId: string,
        message: string,
      ): Promise<void> => {
        if (reported.has(nodeId)) return;
        reported.add(nodeId);
        errors.push({ nodeId, error: message });
        failedSteps.add(nodeId);
        // Mirror `runWaveBased`: the main loop must not schedule a step whose seed failed,
        // otherwise it emits `node_failed` and then runs it with a missing input (P0-2).
        blockedWhole.add(nodeId);
        const itemKey = params.itemSeedKeys?.[0] ?? '';
        if (itemKey !== '') {
          const lineageId = deriveLineageId(graph, sourceNodeId);
          await recordItem({
            runId,
            nodeId,
            itemKey,
            lineageId,
            attempt: 1,
            state: 'failed',
            error: message,
          });
        }
        await emit(nodeId, 1, 'node_failed', { error: message }, itemKey);
      };
      for (const missing of preflight.missingUpstream) {
        if (!startSeeds.has(missing.nodeId)) continue;
        // A relay row written by this run substitutes the step's output; let the
        // `runWholeTask` relay guard skip it instead of failing (P0-3).
        if (relayedInThisRun(missing.nodeId)) continue;
        const sourceLabel =
          graph.nodes.find((node) => node.id === missing.sourceNodeId)?.label ??
          missing.sourceNodeId;
        const message =
          missing.slot === undefined
            ? `upstream list ${missing.sourceNodeId} is unavailable for ${missing.nodeId}`
            : `上游步骤「${sourceLabel}」的产物「${missing.slot}」未产出，无法执行本步骤；请先重跑上游步骤或补齐入口参数。`;
        await failSeed(missing.nodeId, missing.sourceNodeId, message);
      }
      for (const nodeId of startSeeds) {
        if (reported.has(nodeId)) continue;
        const edge = elementSourceEdge(graph, nodeId);
        if (edge === undefined) continue;
        const resolved = resolveElementSourceArtifact(graph, edge.source, artifactsByNode);
        if (resolved === undefined) continue;
        const sourceItems = itemsOfArtifact(resolved.artifact);
        const scoped = applyTrialScope(sourceItems, params.trialScope);
        const seeded =
          params.itemSeedKeys !== undefined && params.itemSeedKeys.length > 0
            ? applyItemSeed(scoped.items, params.itemSeedKeys)
            : scoped.items;
        const trialTargeted =
          params.trialScope !== undefined || (params.itemSeedKeys?.length ?? 0) > 0;
        if (trialTargeted && seeded.length === 0) {
          const requested = params.itemSeedKeys?.join(',') ?? '';
          const message =
            sourceItems.length === 0
              ? `upstream list ${edge.source} has no items for ${nodeId}`
              : `item ${requested} is not present in upstream list ${edge.source}`;
          await failSeed(nodeId, edge.source, message);
        }
      }
    }
    const queuedKeys = new Set<string>();
    const running = new Map<Promise<void>, { stepId: string; itemKey?: string }>();
    // Issue #157: count the item tasks currently running per step so a `serial` step admits
    // only one at a time. Approval waits are tracked in `approvalTasks`, not here, so a parked
    // item never blocks the next sibling.
    const runningByStep = new Map<string, number>();
    /**
     * Issue #157: unified admission queue for every item execution (first run, live reject
     * retry, persisted rejected replay). A queued task occupies neither a global concurrency
     * slot nor its serial step until admitted: `running.size < concurrency`, and for a serial
     * step no item of that step is currently executing. Waiters never pre-hold a global slot.
     */
    interface QueuedItemTask {
      stepId: string;
      itemKey: string;
      serial: boolean;
      order: number;
      start: () => void;
    }
    const queuedItemTasks: QueuedItemTask[] = [];
    let admittingItemTasks = false;
    const admitQueuedItemTasks = (): void => {
      if (admittingItemTasks) return;
      admittingItemTasks = true;
      try {
        while (running.size < concurrency) {
          let chosen = -1;
          for (let index = 0; index < queuedItemTasks.length; index += 1) {
            const entry = queuedItemTasks[index]!;
            if (entry.serial && (runningByStep.get(entry.stepId) ?? 0) > 0) continue;
            if (chosen === -1) {
              chosen = index;
              continue;
            }
            const current = queuedItemTasks[chosen]!;
            if (
              entry.serial &&
              current.serial &&
              entry.stepId === current.stepId &&
              entry.order < current.order
            ) {
              chosen = index;
            }
          }
          if (chosen === -1) break;
          const [entry] = queuedItemTasks.splice(chosen, 1);
          entry!.start();
        }
      } finally {
        admittingItemTasks = false;
      }
    };
    const sourceOrderOfItem = (planned: PlannedStep): number => {
      const itemKey = planned.itemKey ?? '';
      const edge = elementSourceEdge(graph, planned.node.id);
      if (edge === undefined) return Number.MAX_SAFE_INTEGER;
      const resolved = resolveElementSourceArtifact(graph, edge.source, artifactsByNode);
      const items = itemsOfArtifact(resolved?.artifact ?? artifactsByNode.get(edge.source));
      const index = items.findIndex((item) => item.elementId === itemKey);
      return index === -1 ? Number.MAX_SAFE_INTEGER : index;
    };
    /**
     * Enqueue and track one item execution. First runs, live retries and persisted rejected
     * replays all pass through the same admission queue; only actually executing tasks enter
     * `running` and increment `runningByStep` (Issue #157 P0-1/P1-3).
     */
    const trackItemTask = (
      stepId: string,
      itemKey: string,
      run: () => Promise<void>,
      serial: boolean,
      order: number,
    ): Promise<void> => {
      let resolveCompletion!: () => void;
      let rejectCompletion!: (error: unknown) => void;
      const completion = new Promise<void>((resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
      });
      // Scheduler callers don't await this promise; mark it handled while keeping rejection
      // observable to retry callers that do await it.
      void completion.catch(() => {});
      let tracked: Promise<void> | undefined;
      const startExecution = (): void => {
        runningByStep.set(stepId, (runningByStep.get(stepId) ?? 0) + 1);
        let execution: Promise<void>;
        try {
          execution = run();
        } catch (error) {
          execution = Promise.reject(error);
        }
        tracked = execution.then(
          () => {
            if (tracked !== undefined) running.delete(tracked);
            const next = (runningByStep.get(stepId) ?? 1) - 1;
            if (next <= 0) runningByStep.delete(stepId);
            else runningByStep.set(stepId, next);
            resolveCompletion();
            admitQueuedItemTasks();
          },
          (error) => {
            if (tracked !== undefined) running.delete(tracked);
            const next = (runningByStep.get(stepId) ?? 1) - 1;
            if (next <= 0) runningByStep.delete(stepId);
            else runningByStep.set(stepId, next);
            rejectCompletion(error);
            admitQueuedItemTasks();
            throw error;
          },
        );
        running.set(tracked, { stepId, itemKey });
      };
      queuedItemTasks.push({ stepId, itemKey, serial, order, start: startExecution });
      admitQueuedItemTasks();
      return completion;
    };
    // Detached per-item approval waits. Keeping them out of `running` is what stops a pending
    // checkpoint from occupying a compute slot, so every item of a node can register its
    // `awaiting_approval` state concurrently instead of degrading to the pool's serial order.
    const approvalTasks = new Map<string, Promise<void>>();
    // Per-item revision instructions a rejection folded in; scoped to one itemKey so a re-run
    // of one rejected item never changes a sibling's input hash. Seeded from the approvals log
    // on a durable replay (review P0-1).
    const itemRevisionInstructions = new Map<string, readonly string[]>();
    // `(taskKey, attempt)` pairs whose correction is already folded in, so re-entering the same
    // parked approval on a replay never folds one correction twice (review 复审 #3).
    const foldedRejections = new Set<string>();
    const foldId = (taskKey: string, attempt: number): string => `${taskKey}\u0000${String(attempt)}`;
    for (const [key, folds] of params.itemRevisionInstructionsByItem ?? []) {
      itemRevisionInstructions.set(
        key,
        folds.map((fold) => fold.instruction),
      );
      for (const fold of folds) foldedRejections.add(foldId(key, fold.attempt));
    }
    const foldRejection = (taskKey: string, attempt: number, instruction: string): void => {
      const id = foldId(taskKey, attempt);
      if (foldedRejections.has(id)) return;
      foldedRejections.add(id);
      itemRevisionInstructions.set(taskKey, [
        ...(itemRevisionInstructions.get(taskKey) ?? []),
        instruction,
      ]);
    };
    const concurrency = Math.max(1, Math.min(64, params.itemConcurrency ?? 6));
    const autoReleaseNodes = params.autoReleaseNodes;
    const autoReleases = (stepId: string): boolean => autoReleaseNodes?.has(stepId) === true;
    const failedItemStates = new Set<RunItemState>(['failed', 'aborted', 'excluded']);
    const releasedItemStates = new Set<RunItemState>(['succeeded', 'approved']);
    const itemState = (stepId: string, itemKey: string): RunItemState | undefined =>
      runItems.get(`${stepId}#${itemKey}`)?.state;
    const itemReleased = (stepId: string, itemKey: string): boolean => {
      const state = itemState(stepId, itemKey);
      return state !== undefined && releasedItemStates.has(state);
    };
    /**
     * Why an upstream item blocks its downstream (Issue #157): an execution failure and a
     * manual operator exclusion are both terminal, but only the former is `upstream_failed`.
     * The distinction is carried through `run_items.error` without widening `RunItemState`.
     */
    const itemBlockReason = (
      stepId: string,
      itemKey: string,
    ): 'upstream_failed' | 'excluded' | undefined => {
      const record = runItems.get(`${stepId}#${itemKey}`);
      if (record === undefined) return undefined;
      // `rejected` is a pending retry, not a terminal failure: a downstream item must wait for
      // attempt+1 to settle instead of being written off as upstream_failed (Issue #157 P1).
      if (record.state === 'failed' || record.state === 'aborted') {
        return 'upstream_failed';
      }
      if (record.state === 'excluded') {
        return record.error === 'upstream_failed' ? 'upstream_failed' : 'excluded';
      }
      return undefined;
    };

    const lineageEdgeOf = (stepId: string) =>
      graph.edges.find((edge) => edge.target === stepId && edge.lineageInherit === true);

    const validateLineage = (
      stepId: string,
      artifact: ArtifactEnvelope,
      sourceIds: readonly string[],
      forceSubset: boolean,
    ): string | undefined => {
      const meta = lineageMetaOf(artifact);
      const mode = forceSubset ? 'subset' : meta.mode;
      const validation = validateLineageOutput({
        sourceIds,
        outputItems: artifact.items ?? [],
        mode,
        ...(meta.filteredCount === undefined ? {} : { filteredCount: meta.filteredCount }),
        ...(meta.totalCount === undefined ? {} : { totalCount: meta.totalCount }),
      });
      if (validation.ok) return undefined;
      return `lineage validation failed for ${stepId}: ${validation.errors
        .map((error) => error.code)
        .join(',')}`;
    };

    /**
     * Read the newest applied variant for a step at the instant its task starts (Issue #52
     * stage B, strategy B).
     *
     * Called after the replay/approval guards and before the first hash computation, so the
     * variant is locked the moment the task leaves the queue and is never re-read while it
     * runs. A resolver failure degrades to the frozen snapshot's variant — an inherited
     * version is an optimisation, never a precondition for the run to proceed.
     */
    const runtimeVariantFor = async (
      target: PlannedStep,
      revisionForItem: readonly string[],
      attempt?: number,
    ): Promise<PlannedStep> => {
      const resolver = params.resolveVariantOverride;
      const node = target.node;
      if (resolver === undefined || node.kind !== 'skill' || node.skillRef === undefined) {
        return target;
      }
      let override: RuntimeVariantOverride | null;
      try {
        override = await resolver(runId, node.id);
      } catch (error) {
        console.error(
          `[run] variant override lookup failed for ${runId}/${node.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return target;
      }
      if (override === null) return target;
      const overridden = nodeWithRuntimeVariant(node, override);
      const rehashed = rehashPlannedStepForVariant(
        target,
        overridden,
        {
          blackboardContentHash: contentHash,
          revisionInstructions: revisionForItem,
          ...(attempt === undefined ? {} : { attempt }),
        },
      );
      return withForcedRerunToken(rehashed, overridden, revisionForItem, attempt);
    };

    async function runItemTask(plannedIn: PlannedStep, attempt: number, liveRetry = false): Promise<void> {
      let planned = plannedIn;
      const itemKey = planned.itemKey ?? '';
      const taskKey = `${planned.node.id}#${itemKey}`;
      const outputArtifact = outputArtifactOf(planned.node);
      if (outputArtifact === undefined) {
        errors.push({ nodeId: planned.node.id, error: 'step has no output artifact to fill' });
        await emit(
          planned.node.id,
          attempt,
          'node_failed',
          { error: 'step has no output artifact' },
          itemKey,
        );
        return;
      }
      const lineageId = planned.lineageId ?? null;
      const cacheKey = itemArtifactKey(outputArtifact.id, itemKey);

      // Replay guard (Issue #52 stage B): an item this run already settled is not recomputed.
      // `succeeded`/`approved` are released; `failed`/`rejected`/`aborted`/`excluded` are
      // terminal. `awaiting_approval` re-enters the wait against the artifact the run already
      // parked on instead of re-running the step. Without this a durable replay recomputed an
      // item the operator had just answered.
      const persisted = runItems.get(taskKey);
      if (persisted !== undefined) {
        if (releasedItemStates.has(persisted.state)) return;
        // `rejected` is deliberately not terminal (review P0-1): the row is a request to redo the
        // item as attempt+1, and treating it as terminal made a durable replay give up here, so
        // the aggregate recorded a failure and the retry the operator asked for never ran. This
        // call is either the retry itself (attempt N+1), which must fall through and run, or a
        // replay still standing on the rejected attempt, which re-enters as N+1.
        if (persisted.state === 'rejected') {
          if (attempt <= persisted.attempt) {
            await runItemTask(planned, persisted.attempt + 1);
            return;
          }
        } else if (failedItemStates.has(persisted.state)) {
          return;
        }
        if (persisted.state === 'awaiting_approval') {
          const parked = itemArtifacts.get(cacheKey);
          if (parked !== undefined) {
            // Issue #191 [P0] S10: heal both crash windows idempotently. Both emits are keyed
            // per (node,item,attempt) via `onceOnlyEventKey`, so a crash between artifact-write
            // and the first `artifact_ready`, or between `awaiting_approval` and
            // `checkpoint_waiting`, publishes only the missing event — never a duplicate — and
            // uses THIS run's attempt (`persisted.attempt`), not a source row's.
            await emit(
              outputArtifact.id,
              persisted.attempt,
              'artifact_ready',
              { artifactId: parked.artifactId, fromCache: false },
              itemKey,
            );
            await emit(
              outputArtifact.id,
              persisted.attempt,
              'checkpoint_waiting',
              { artifactId: parked.artifactId },
              itemKey,
            );
            startItemApproval(planned, persisted.attempt, parked, cacheKey, outputArtifact);
            return;
          }
        }
      }

      const revisionForItem = [
        ...(revisionInstructions.get(planned.node.id) ?? []),
        ...(itemRevisionInstructions.get(taskKey) ?? []),
      ];

      // Hot inheritance happens here, exactly once per item start: this is the boundary
      // between "queued" and "running", so an item that already started keeps its variant
      // and one still queued picks up the newest applied version.
      planned = await runtimeVariantFor(planned, revisionForItem, attempt);
      const step = planned.node;
      const variantHash = actualVariantHash(step) ?? null;

      // Pipeline correctness: when this item's upstream is another element step, use that
      // item's concrete artifact (not the root list slice the planner could see before the
      // upstream aggregate existed) so the hash/cache key tracks the real upstream bytes.
      const elementEdge = elementSourceEdge(graph, step.id);
      if (elementEdge !== undefined) {
        const upstreamItem = itemArtifacts.get(itemArtifactKey(elementEdge.source, itemKey));
        if (upstreamItem !== undefined) {
          const upstreamBySlot = new Map(planned.upstreamBySlot);
          upstreamBySlot.set(elementEdge.slot, [upstreamItem]);
          const upstreamArtifacts: ArtifactEnvelope[] = [];
          for (const slot of [...upstreamBySlot.keys()].sort()) {
            for (const artifact of upstreamBySlot.get(slot) ?? []) upstreamArtifacts.push(artifact);
          }
          const inputHash = computeInputHash({
            upstreamArtifactHashes: upstreamArtifacts.map((artifact) => artifact.inputHash),
            sourceIdentity: stepSourceIdentity(step),
            nodeConfig: planned.effectiveConfig,
            blackboardContentHash: contentHash,
            humanRevisionInstructions: revisionForItem,
            loopIteration: planned.loopIteration,
            ...(planned.lineageId === undefined ? {} : { lineageId: planned.lineageId }),
            itemKey,
            attempt,
            actualVariantHash: actualVariantHash(step),
            forcedRerunToken: forcedStep(step.id) ? forcedRerunToken : undefined,
            modelBinding: step.models,
          });
          planned = {
            ...planned,
            inputHash,
            upstreamBySlot,
            upstreamArtifacts,
            partial:
              planned.partial === true ||
              upstreamArtifacts.some((artifact) => artifact.partial === true),
          };
        }
      }

      // A rejection re-runs this one item with a correction; fold it into the item's input
      // hash so the retry misses the cache and the executor picks up the instruction. This is
      // item-scoped (not the step's shared instruction list), so a sibling never re-hashes.
      //
      // `attempt > 1` re-hashes unconditionally (review P0-1): a rejection with no correction
      // produces byte-identical inputs, and without the attempt in the hash the retry would be
      // served attempt 1's cached artifact and recorded as "succeeded".
      if (attempt > 1 || (itemRevisionInstructions.get(taskKey)?.length ?? 0) > 0) {
        const inputHash = computeInputHash({
          upstreamArtifactHashes: planned.upstreamArtifacts.map((artifact) => artifact.inputHash),
          sourceIdentity: stepSourceIdentity(step),
          nodeConfig: planned.effectiveConfig,
          blackboardContentHash: contentHash,
          humanRevisionInstructions: revisionForItem,
          loopIteration: planned.loopIteration,
          ...(planned.lineageId === undefined ? {} : { lineageId: planned.lineageId }),
          itemKey,
          attempt,
          actualVariantHash: actualVariantHash(step),
          forcedRerunToken: forcedStep(step.id) ? forcedRerunToken : undefined,
          modelBinding: step.models,
        });
        planned = { ...planned, inputHash };
      }

      // Always query with the planned hash (forced token included); only a cross-run row is a
      // miss for a forced step, while this run's own row is a replay hit (P0-4).
      const cachedRow = await repository.findCachedArtifactByInputHash(
        workspaceId,
        planned.inputHash,
      );
      const cached =
        cachedRow !== null && forcedStep(step.id) && cachedRow.runId !== runId
          ? null
          : cachedRow;
      // Strict node identity check: an item cache hit for another artifact node is cross-talk.
      if (
        cached !== null &&
        cached.nodeId === outputArtifact.id &&
        (cached.itemKey === undefined || cached.itemKey === '' || cached.itemKey === itemKey)
      ) {
        // A manual row outranks the AI cache hit (review P2-4), the same rule `runWholeTask`
        // already applies: the cache key describes what the *AI* produced, so a hit says
        // nothing about the version an operator saved over this item, and swapping it in would
        // silently resume downstream on the unedited original.
        const existing = itemArtifacts.get(cacheKey);
        const chosen = existing?.origin === 'manual' ? existing : cached;
        // Same-run replay of the AI row is not a cache hit from an earlier run. A manual version
        // is likewise re-reviewed below (S4), not treated as released.
        const sameRunReplay = chosen.runId === runId;
        // Issue #191 [P0] F02/N01/S8: a requiresApproval item hit this run produced but has not
        // approved re-enters the per-item checkpoint (never a bare `succeeded`). The per-item
        // gate is the item's own `runItems`/`itemArtifacts` state — it must NOT consult or write
        // the whole-step `pendingApproval` set (S8: that poisoned downstream whole-step tasks).
        // A cross-run hit the host left here was verified approved upstream → a免审 reuse. INV-3:
        // the record attempt is this run's, never the cache row's, and never below what this run
        // already persisted.
        const reuseAttempt = Math.max(attempt, persisted?.attempt ?? 0, attemptsByNode.get(cacheKey) ?? 0);
        const needsApproval =
          outputArtifact.requiresApproval === true &&
          !autoReleases(step.id) &&
          (sameRunReplay || chosen.origin === 'manual');
        if (needsApproval) {
          const envelope: ArtifactEnvelope = { ...chosen, nodeId: outputArtifact.id, itemKey };
          itemArtifacts.set(cacheKey, envelope);
          attemptsByNode.set(cacheKey, reuseAttempt);
          // S10: re-publish a possibly-missing `artifact_ready` idempotently (keyed per
          // node/item/attempt) using THIS run's attempt, before parking on the checkpoint.
          await emit(
            outputArtifact.id,
            reuseAttempt,
            'artifact_ready',
            { artifactId: chosen.artifactId, fromCache: false },
            itemKey,
          );
          await recordItem({
            runId,
            nodeId: step.id,
            itemKey,
            lineageId,
            attempt: reuseAttempt,
            state: 'awaiting_approval',
            variantHash,
            inputHash: planned.inputHash,
          });
          await emit(
            outputArtifact.id,
            reuseAttempt,
            'checkpoint_waiting',
            { artifactId: envelope.artifactId },
            itemKey,
          );
          startItemApproval(planned, reuseAttempt, envelope, cacheKey, outputArtifact);
          return;
        }
        itemArtifacts.set(cacheKey, { ...chosen, nodeId: outputArtifact.id, itemKey });
        attemptsByNode.set(cacheKey, reuseAttempt);
        await recordItem({
          runId,
          nodeId: step.id,
          itemKey,
          lineageId,
          attempt: reuseAttempt,
          state: 'succeeded',
          variantHash,
          inputHash: planned.inputHash,
        });
        if (!sameRunReplay) cacheHits.push(cacheKey);
        // S10: the release `artifact_ready` uses THIS run's attempt (not the cache row's), so a
        // lower-attempt source row never mislabels the emitted event identity.
        await emit(
          outputArtifact.id,
          reuseAttempt,
          'artifact_ready',
          {
            artifactId: chosen.artifactId,
            fromCache: !sameRunReplay,
            ...(sameRunReplay ? {} : { sourceRunId: chosen.runId }),
          },
          itemKey,
        );
        return;
      }

      await recordItem({
        runId,
        nodeId: step.id,
        itemKey,
        lineageId,
        attempt,
        state: 'running',
        variantHash,
        inputHash: planned.inputHash,
      });
      await emit(step.id, attempt, 'node_started', { inputHash: planned.inputHash }, itemKey);

      let outcome: NodeOutcome;
      try {
        outcome = await executeNode({
          runId,
          graph,
          blackboard,
          planned,
          outputArtifact,
          emit: (kind, payload) => emit(step.id, attempt, kind, payload, itemKey),
          revisionInstructions: revisionForItem,
          attempt,
          itemKey,
          ...(planned.lineageId === undefined ? {} : { lineageId: planned.lineageId }),
          virtualNodeId: planned.virtualNodeId ?? virtualNodeId(step.id, itemKey),
          ...(planned.element === undefined ? {} : { element: planned.element }),
          ...(planned.partial === undefined ? {} : { partial: planned.partial }),
          ...(planned.sourceElementIds === undefined
            ? {}
            : { sourceElementIds: planned.sourceElementIds }),
        });
      } catch (error) {
        // Ordinary executions must propagate durable wait signals to the replay driver.
        // Only a live or persisted rejection retry settles a thrown error on its new attempt.
        if (!liveRetry && persisted?.state !== 'rejected') throw error;
        const message = error instanceof Error ? error.message : String(error);
        try {
          await recordItem({
            runId,
            nodeId: step.id,
            itemKey,
            lineageId,
            attempt,
            state: 'failed',
            variantHash,
            inputHash: planned.inputHash,
            error: message,
          });
          await emit(step.id, attempt, 'node_failed', { error: message }, itemKey);
        } catch (settleError) {
          errors.push({
            nodeId: step.id,
            error:
              settleError instanceof Error ? settleError.message : String(settleError),
          });
        }
        return;
      }
      if (outcome.usage) accumulateUsage(usage, outcome.usage);

      if (outcome.status === 'succeeded') {
        const envelope: ArtifactEnvelope = {
          ...outcome.artifact,
          nodeId: outputArtifact.id,
          attempt,
          inputHash: planned.inputHash,
          itemKey,
          ...(planned.partial ? { partial: true } : {}),
        };
        itemArtifacts.set(cacheKey, envelope);
        attemptsByNode.set(cacheKey, attempt);
        executed.push(taskKey);
        await emit(
          outputArtifact.id,
          attempt,
          'artifact_ready',
          {
            artifactId: envelope.artifactId,
            fromCache: false,
            ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
          },
          itemKey,
        );
        // A checkpoint parks this item and releases the compute slot immediately: the wait is
        // tracked separately so the other items of the node can register their pending state
        // concurrently instead of waiting behind this one in the pool. Issue #191 [P0] S8: the
        // per-item gate lives in `runItems`/`itemArtifacts`, NEVER in the whole-step
        // `pendingApproval` set (writing the bare node id there gated unrelated whole-step tasks
        // and let downstream report success without running).
        if (outputArtifact.requiresApproval === true && !autoReleases(step.id)) {
          await recordItem({
            runId,
            nodeId: step.id,
            itemKey,
            lineageId,
            attempt,
            state: 'awaiting_approval',
            variantHash,
            inputHash: planned.inputHash,
          });
          await emit(
            outputArtifact.id,
            attempt,
            'checkpoint_waiting',
            { artifactId: envelope.artifactId },
            itemKey,
          );
          startItemApproval(planned, attempt, envelope, cacheKey, outputArtifact);
          return;
        }
        await recordItem({
          runId,
          nodeId: step.id,
          itemKey,
          lineageId,
          attempt,
          state: 'succeeded',
          variantHash,
          inputHash: planned.inputHash,
        });
        return;
      }

      await recordItem({
        runId,
        nodeId: step.id,
        itemKey,
        lineageId,
        attempt,
        state: outcome.status === 'aborted' ? 'aborted' : 'failed',
        variantHash,
        inputHash: planned.inputHash,
        error: outcome.error,
      });
      await emit(
        step.id,
        attempt,
        outcome.status === 'aborted' ? 'node_aborted' : 'node_failed',
        {
          error: outcome.error,
          ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
        },
        itemKey,
      );
    }

    /**
     * Re-run one rejected item. It uses the same tracked serial turn as the scheduler's first
     * runs, so multiple simultaneous rejections cannot overlap each other or a first-run
     * sibling on a `serial` step (Issue #157 P0-1).
     */
    async function runRejectedItemRetry(planned: PlannedStep, attempt: number): Promise<void> {
      const stepId = planned.node.id;
      const itemKey = planned.itemKey ?? '';
      const serial = planned.node.itemExecutionMode === 'serial';
      // Live reject and persisted rejected replay share runItemTask's attempt-scoped failure
      // settlement and the same admission queue (Issue #157 P1-2/P1-3).
      await trackItemTask(
        stepId,
        itemKey,
        () => runItemTask(planned, attempt, true),
        serial,
        serial ? sourceOrderOfItem(planned) : 0,
      );
    }

    /**
     * Park one item on its checkpoint without holding a compute slot.
     *
     * The returned promise is tracked in `approvalTasks` so the scheduler can race it and, when
     * one item is released, schedule only that item's downstream. Its whole body is guarded so
     * a thrown callback becomes the item's failure rather than an unhandled rejection that
     * would abort the whole run.
     */
    function startItemApproval(
      planned: PlannedStep,
      attempt: number,
      envelope: ArtifactEnvelope,
      cacheKey: string,
      outputArtifact: ArtifactNode,
    ): void {
      const step = planned.node;
      const itemKey = planned.itemKey ?? '';
      const taskKey = `${step.id}#${itemKey}`;
      const variantHash = actualVariantHash(step) ?? null;
      const lineageId = planned.lineageId ?? null;
      const promise = (async () => {
        try {
          const decision =
            (await params.requestApproval?.({
              runId,
              nodeId: outputArtifact.id,
              attempt,
              planned,
              artifact: envelope,
              itemKey,
              ...(planned.lineageId === undefined ? {} : { lineageId: planned.lineageId }),
            })) ?? null;

          // An aborted wait is terminal, never "approved": the item's bytes were never
          // reviewed, so it must not fan into the aggregate or start its downstream.
          if (decision !== null && decision.aborted === true) {
            itemArtifacts.delete(cacheKey);
            await recordItem({
              runId,
              nodeId: step.id,
              itemKey,
              lineageId,
              attempt,
              state: 'aborted',
              variantHash,
              inputHash: planned.inputHash,
              error: 'aborted while awaiting approval',
            });
            await emit(
              outputArtifact.id,
              attempt,
              'node_aborted',
              { error: 'aborted while awaiting approval' },
              itemKey,
            );
            return;
          }

          // No handler attached: treat as approved so an unattended self-hosted run proceeds.
          if (decision === null) {
            await recordItem({
              runId,
              nodeId: step.id,
              itemKey,
              lineageId,
              attempt,
              state: 'succeeded',
              variantHash,
              inputHash: planned.inputHash,
            });
            return;
          }

          if (decision.decision === 'reject') {
            itemArtifacts.delete(cacheKey);
            await recordItem({
              runId,
              nodeId: step.id,
              itemKey,
              lineageId,
              attempt,
              state: 'rejected',
              variantHash,
              inputHash: planned.inputHash,
              error: `rejected by ${decision.actorId}`,
            });
            await emit(outputArtifact.id, attempt, 'node_failed', { reason: 'rejected' }, itemKey);
            if (decision.revisionInstruction !== undefined) {
              foldRejection(taskKey, attempt, decision.revisionInstruction);
            }
            // Only this item re-runs, as its own next attempt, with the correction folded in.
            runItems.delete(taskKey);
            await runRejectedItemRetry(planned, attempt + 1);
            return;
          }

          if (decision.decision === 'exclude') {
            itemArtifacts.delete(cacheKey);
            await recordItem({
              runId,
              nodeId: step.id,
              itemKey,
              lineageId,
              attempt,
              state: 'excluded',
              variantHash,
              inputHash: planned.inputHash,
            });
            await emit(
              outputArtifact.id,
              attempt,
              'checkpoint_resolved',
              { resolution: 'excluded' },
              itemKey,
            );
            return;
          }

          // approve / adjust / branch_select: adopt the manual row when one is attached.
          if (decision.artifact !== undefined) {
            itemArtifacts.set(cacheKey, {
              ...decision.artifact,
              nodeId: outputArtifact.id,
              attempt,
              // Keep the manual row's own hash: overwriting it with `planned.inputHash` made a
              // saved edit hash like the AI draft it replaced, so a later cache lookup read the
              // wrong identity (review P2).
              inputHash: decision.artifact.inputHash ?? planned.inputHash,
              itemKey,
            });
          }
          await recordItem({
            runId,
            nodeId: step.id,
            itemKey,
            lineageId,
            attempt,
            state: 'approved',
            variantHash,
            inputHash: planned.inputHash,
          });
          await emit(
            outputArtifact.id,
            attempt,
            'checkpoint_resolved',
            { resolution: 'approved' },
            itemKey,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          errors.push({ nodeId: step.id, error: message });
          await recordItem({
            runId,
            nodeId: step.id,
            itemKey,
            lineageId,
            attempt,
            state: 'failed',
            variantHash,
            inputHash: planned.inputHash,
            error: message,
          });
        }
      })();
      approvalTasks.set(taskKey, promise);
      void promise.finally(() => {
        // Do not delete a newer wait for the same item (a rejection re-run registers one).
        if (approvalTasks.get(taskKey) === promise) approvalTasks.delete(taskKey);
      });
    }

    const settleWholeApproval = (
      outputArtifact: ArtifactNode,
      stepId: string,
      attempt: number,
      planned: PlannedStep,
      envelope: ArtifactEnvelope,
    ) =>
      runApprovalCheckpoint({
        requestApproval: params.requestApproval,
        approvalTimeoutFailsClosed: params.approvalTimeoutFailsClosed,
        emit,
        runId,
        artifactsByNode,
        pendingApproval,
        errors,
        failedSteps,
        setSelectedBranch: (id) => {
          selectedBranchNodeId = id;
        },
        outputArtifact,
        stepId,
        attempt,
        planned,
        envelope,
      });

    const runWholeTask = async (plannedIn: PlannedStep, attempt: number): Promise<void> => {
      const wholeRevisionInstructions = revisionInstructions.get(plannedIn.node.id) ?? [];
      // A whole step is a task too: it inherits the newest applied variant at its own start
      // and then keeps it for the rest of the execution, exactly like one element item.
      const inherited = await runtimeVariantFor(plannedIn, wholeRevisionInstructions, attempt);
      // A rejection with no correction instruction would otherwise re-plan to the very same
      // input hash and serve attempt 1's artifact as attempt 2's result (review P0-1).
      const planned =
        attempt > 1
          ? withForcedRerunToken(
              rehashPlannedStepForVariant(inherited, inherited.node, {
                blackboardContentHash: contentHash,
                revisionInstructions: wholeRevisionInstructions,
                attempt,
              }),
              inherited.node,
              wholeRevisionInstructions,
              attempt,
            )
          : inherited;
      const step = planned.node;
      const outputArtifact = outputArtifactOf(step);
      if (outputArtifact === undefined) {
        errors.push({ nodeId: step.id, error: 'step has no output artifact to fill' });
        await emit(step.id, attempt, 'node_failed', { error: 'step has no output artifact' });
        return;
      }
      // Human relay (same rule as the wave walk): a relay row written by this run skips the
      // step and lets downstream consume the substitute.
      const seeded = artifactsByNode.get(outputArtifact.id);
      if (seeded?.origin === 'human_relay' && seeded.runId === runId) {
        await emit(outputArtifact.id, seeded.attempt, 'artifact_ready', {
          artifactId: seeded.artifactId,
          fromCache: false,
        });
        await emit(step.id, attempt, 'node_skipped', { reason: 'relayed' });
        return;
      }

      const cachedRow = await this.deps.repository.findCachedArtifactByInputHash(
        workspaceId,
        planned.inputHash,
      );
      const cached =
        cachedRow !== null && forcedStep(step.id) && cachedRow.runId !== runId
          ? null
          : cachedRow;
      if (cached !== null && cached.nodeId === outputArtifact.id) {
        // S4: choose the manual version when present (manual precedence) but still gate it; a
        // saved edit is not an approval.
        const existing = artifactsByNode.get(outputArtifact.id);
        // Backfill a historical list row's `items` from its body before it fans out.
        const hydrated = await this.hydrateCachedArtifact(outputArtifact, cached);
        const chosen = existing?.origin === 'manual' ? existing : hydrated;
        const sameRunReplay = chosen.runId === runId;
        const requires = outputArtifact.requiresApproval === true && !autoReleases(step.id);
        const needsApproval =
          requires &&
          (sameRunReplay || chosen.origin === 'manual' || pendingApproval.has(outputArtifact.id));
        // S3: gate synchronously before exposing the map / awaiting any emit.
        if (needsApproval) {
          pendingApproval.add(outputArtifact.id);
          attemptsByNode.set(
            outputArtifact.id,
            Math.max(attemptsByNode.get(outputArtifact.id) ?? 0, chosen.attempt),
          );
        }
        if (chosen.origin !== 'manual' && !sameRunReplay) cacheHits.push(outputArtifact.id);
        if (!needsApproval) {
          // S5/S9: resolve the source run's branch selection BEFORE exposing the artifact to the
          // map / awaiting any emit, so a concurrent sibling cannot plan the join with both
          // branches before the selection is applied.
          if (chosen.runId !== runId && outputArtifact.requiresApproval === true) {
            const branchId = await params.resolveCrossRunBranchSelection?.(
              chosen.runId,
              outputArtifact.id,
              chosen.attempt,
            );
            if (branchId !== undefined) selectedBranchNodeId = branchId;
          }
        }
        artifactsByNode.set(outputArtifact.id, { ...chosen, nodeId: outputArtifact.id });
        await emit(outputArtifact.id, chosen.attempt, 'artifact_ready', {
          artifactId: chosen.artifactId,
          fromCache: chosen.origin !== 'manual' && !sameRunReplay,
          ...(chosen.origin === 'manual' || sameRunReplay ? {} : { sourceRunId: chosen.runId }),
        });
        if (!needsApproval) return;
        const { decision: cachedDecision } = await settleWholeApproval(
          outputArtifact,
          step.id,
          chosen.attempt,
          planned,
          { ...chosen, nodeId: outputArtifact.id },
        );
        // Retry bookkeeping for a rejection (the shared checkpoint already dropped the bytes /
        // emitted node_failed); fold the correction and re-open the step.
        if (cachedDecision != null && cachedDecision.decision === 'reject') {
          if (cachedDecision.revisionInstruction !== undefined) {
            revisionInstructions.set(step.id, [
              ...(revisionInstructions.get(step.id) ?? []),
              cachedDecision.revisionInstruction,
            ]);
          }
          attempted.delete(step.id);
        }
        return;
      }

      await emit(step.id, attempt, 'node_started', { inputHash: planned.inputHash });
      const outcome = await executeNode({
        runId,
        graph,
        blackboard,
        planned,
        outputArtifact,
        emit: (kind, payload) => emit(step.id, attempt, kind, payload),
        revisionInstructions: wholeRevisionInstructions,
        attempt,
        ...(planned.partial === undefined ? {} : { partial: planned.partial }),
        ...(planned.sourceElementIds === undefined
          ? {}
          : { sourceElementIds: planned.sourceElementIds }),
      });
      if (outcome.usage) accumulateUsage(usage, outcome.usage);

      if (outcome.status === 'succeeded') {
        const lineageEdge = lineageEdgeOf(step.id);
        if (lineageEdge !== undefined) {
          const sourceArtifact = artifactsByNode.get(lineageEdge.source);
          const sourceIds = itemsOfArtifact(sourceArtifact).map((item) => item.elementId);
          const problem = validateLineage(
            step.id,
            outcome.artifact,
            sourceIds,
            params.trialScope !== undefined || (params.itemSeedKeys?.length ?? 0) > 0,
          );
          if (problem !== undefined) {
            errors.push({ nodeId: step.id, error: problem });
            failedSteps.add(step.id);
            await emit(step.id, attempt, 'node_failed', { error: problem });
            return;
          }
        }
        const envelope: ArtifactEnvelope = {
          ...outcome.artifact,
          nodeId: outputArtifact.id,
          attempt,
          ...(planned.partial ? { partial: true } : {}),
        };
        const requires = outputArtifact.requiresApproval === true && !autoReleases(step.id);
        // S3: gate synchronously before exposing the map or awaiting any emit.
        if (requires) pendingApproval.add(outputArtifact.id);
        artifactsByNode.set(outputArtifact.id, envelope);
        attemptsByNode.set(outputArtifact.id, attempt);
        executed.push(step.id);
        await emit(outputArtifact.id, attempt, 'artifact_ready', {
          artifactId: envelope.artifactId,
          fromCache: false,
          ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
        });
        if (!requires) return;
        // Issue #191 [P0] E3: fresh and cached paths share exactly one approval block.
        const { decision } = await settleWholeApproval(
          outputArtifact,
          step.id,
          attempt,
          planned,
          envelope,
        );
        // Retry bookkeeping for a rejection (the shared checkpoint already dropped the bytes and
        // emitted `node_failed`): fold the correction and re-open the step.
        if (decision != null && decision.decision === 'reject') {
          if (decision.revisionInstruction !== undefined) {
            revisionInstructions.set(step.id, [
              ...(revisionInstructions.get(step.id) ?? []),
              decision.revisionInstruction,
            ]);
          }
          attempted.delete(step.id);
        }
        return;
      }

      errors.push({ nodeId: step.id, error: outcome.error });
      failedSteps.add(step.id);
      await emit(
        step.id,
        attempt,
        outcome.status === 'aborted' ? 'node_aborted' : 'node_failed',
        {
          error: outcome.error,
          ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
        },
      );
    };

    const aggregateElementStep = async (
      step: StepNode,
      plannedItems: readonly PlannedStep[],
    ): Promise<boolean> => {
      const outputArtifact = outputArtifactOf(step);
      if (outputArtifact === undefined) return false;
      const elementEdge = elementSourceEdge(graph, step.id);
      if (elementEdge === undefined) return false;
      const sourceArtifact = artifactsByNode.get(elementEdge.source);
      const resolved = resolveElementSourceArtifact(
        graph,
        elementEdge.source,
        artifactsByNode,
      );
      const sourceItems = itemsOfArtifact(resolved?.artifact ?? sourceArtifact);
      const trialScoped =
        params.trialScope === undefined
          ? { items: sourceItems, truncated: false }
          : applyTrialScope(sourceItems, params.trialScope);
      const trialTruncated = trialScoped.truncated;
      // Issue #157 P1: use the preserved original item scope carried by this run's plan, not
      // the upstream `skip_failed` reduced source list. That keeps every failed original item
      // in the fan-in and in lineage validation even when upstream failed it last.
      const plannedElementIds = plannedItems
        .map((planned) => planned.itemKey)
        .filter((itemKey): itemKey is string => itemKey !== undefined);
      const originalElementIds = originalItemIdsByStep.get(step.id);
      const expectedElementIds =
        originalElementIds !== undefined && originalElementIds.length > 0
          ? originalElementIds
          : plannedElementIds.length > 0
            ? plannedElementIds
            : trialScoped.items.map((item) => item.elementId);
      const expectedItems: ArtifactItem[] = expectedElementIds.map((elementId) => {
        const sourceItem = sourceItems.find((item) => item.elementId === elementId);
        return sourceItem ?? { elementId };
      });
      const expectedIds = new Set(expectedItems.map((item) => item.elementId));
      for (const record of runItems.values()) {
        if (record.nodeId !== step.id) continue;
        if (record.state !== 'excluded' || record.error !== 'upstream_failed') continue;
        if (expectedIds.has(record.itemKey)) continue;
        expectedIds.add(record.itemKey);
        expectedItems.push({ elementId: record.itemKey });
      }
      // Restore upstream source order for merged failures when the root list is available, so
      // `keep_null` still lays out e1/e2/e3 rather than appending a recovered e2 at the end.
      const rootItems = itemsOfArtifact(
        artifactsByNode.get(lineageRootArtifactNode(graph, elementEdge.source)),
      );
      if (rootItems.length > 0) {
        const rootIndex = new Map(rootItems.map((item, index) => [item.elementId, index]));
        expectedItems.sort((left, right) => {
          const leftIndex = rootIndex.get(left.elementId) ?? Number.MAX_SAFE_INTEGER;
          const rightIndex = rootIndex.get(right.elementId) ?? Number.MAX_SAFE_INTEGER;
          return leftIndex - rightIndex;
        });
      }

      // Excluded items are the operator's deliberate removal: they leave the fan-in silently
      // (not a failure) and make the aggregate a subset. Genuine execution failures AND items
      // skipped because an upstream failed both drive the failure policy; the latter is
      // persisted as state `excluded` with the machine-readable error `upstream_failed`
      // (Issue #157), so it must never be mistaken for a deliberate operator exclusion.
      const isFailureState = (state: RunItemState | undefined): boolean =>
        state === 'failed' || state === 'rejected' || state === 'aborted';
      const isUpstreamFailure = (record: RunItemRecord | undefined): boolean =>
        record?.state === 'excluded' && record.error === 'upstream_failed';

      const failedKeys: string[] = [];
      const upstreamFailedKeys: string[] = [];
      const excludedKeys: string[] = [];
      for (const item of expectedItems) {
        const stateRecord = runItems.get(`${step.id}#${item.elementId}`);
        if (isFailureState(stateRecord?.state)) failedKeys.push(item.elementId);
        else if (isUpstreamFailure(stateRecord)) upstreamFailedKeys.push(item.elementId);
        else if (stateRecord?.state === 'excluded') excludedKeys.push(item.elementId);
      }
      const excludedAny = excludedKeys.length > 0;
      const failureKeys = [...failedKeys, ...upstreamFailedKeys];
      const policy: PartialFailurePolicy | undefined = step.partialFailurePolicy;
      if (failureKeys.length > 0) {
        if (policy === undefined || policy === 'pause_for_retry') {
          const details: string[] = [];
          if (failedKeys.length > 0) details.push(`element items failed: ${failedKeys.join(',')}`);
          if (upstreamFailedKeys.length > 0) {
            details.push(`upstream_failed: ${upstreamFailedKeys.join(',')}`);
          }
          const error =
            policy === 'pause_for_retry'
              ? `partial_failure_pause_for_retry: ${failureKeys.join(',')}${
                  upstreamFailedKeys.length > 0 ? ' (upstream_failed)' : ''
                }`
              : details.join('; ');
          errors.push({ nodeId: step.id, error });
          await emit(step.id, 1, 'node_failed', { error });
          return false;
        }
      }

      const outputItems: ArtifactItem[] = [];
      // The items this aggregate actually kept (review P1-2). Hashing every expected item made
      // an exclusion invisible to the cache: the excluded item's parked artifact still
      // contributed its hash and size, so the subset aggregate looked byte-identical to the
      // full one and a cache hit re-published the item the operator had just removed.
      const retainedKeys: string[] = [];
      const partialFailure = failureKeys.length > 0;
      for (const item of expectedItems) {
        const stateRecord = runItems.get(`${step.id}#${item.elementId}`);
        const upstreamFailed = isUpstreamFailure(stateRecord);
        // Operator exclusion: not fanned in and never a failure. An upstream failure shares the
        // `excluded` state (closed enum) but is NOT a deliberate removal — let the policy handle it.
        if (stateRecord?.state === 'excluded' && !upstreamFailed) continue;
        const key = itemArtifactKey(outputArtifact.id, item.elementId);
        const artifact = itemArtifacts.get(key);
        const failed =
          isFailureState(stateRecord?.state) || upstreamFailed || artifact === undefined;
        if (!failed && artifact !== undefined) {
          retainedKeys.push(item.elementId);
          if (artifact.items !== undefined && artifact.items.length > 0) {
            outputItems.push(...artifact.items);
          } else {
            const inline = (artifact.previewMeta as Record<string, unknown> | undefined)?.[
              'inline'
            ];
            outputItems.push({
              elementId: item.elementId,
              ...(artifact.summary === '' ? {} : { title: artifact.summary }),
              payloadRef: artifact.storageUri,
              ...(inline === undefined ? {} : { inline }),
            });
          }
          continue;
        }
        if (policy === 'keep_null') {
          outputItems.push({ elementId: item.elementId, inline: null });
        } else if (policy === 'skip_failed') {
          // dropped from the output list
        } else {
          // default fail-closed / pause handled above when failedKeys non-empty; a missing
          // artifact with no recorded failure is also a failure.
          if (failedKeys.length === 0) {
            const error = `element item ${item.elementId} produced no artifact`;
            errors.push({ nodeId: step.id, error });
            await emit(step.id, 1, 'node_failed', { error });
            return false;
          }
        }
      }

      const lineageEdge = lineageEdgeOf(step.id);
      if (lineageEdge !== undefined) {
        // P1-1: validate against the preserved original scope, not the reduced source list.
        const sourceIds = expectedItems.map((item) => item.elementId);
        const lastArtifact = [...itemArtifacts.entries()]
          .filter(([key]) => key.startsWith(`${outputArtifact.id}#`))
          .map(([, artifact]) => artifact)
          .at(-1);
        const meta = lineageMetaOf(lastArtifact);
        const validation = validateLineageOutput({
          sourceIds,
          outputItems,
          mode: trialTruncated || partialFailure || excludedAny ? 'subset' : meta.mode,
          ...(meta.filteredCount === undefined ? {} : { filteredCount: meta.filteredCount }),
          ...(meta.totalCount === undefined ? {} : { totalCount: meta.totalCount }),
        });
        if (!validation.ok) {
          const error = `lineage validation failed for ${step.id}: ${validation.errors
            .map((entry) => entry.code)
            .join(',')}`;
          errors.push({ nodeId: step.id, error });
          await emit(step.id, 1, 'node_failed', { error });
          return false;
        }
      }

      const itemHashes = retainedKeys
        .map(
          (elementId) =>
            itemArtifacts.get(itemArtifactKey(outputArtifact.id, elementId))?.inputHash ?? '',
        )
        .filter((hash) => hash !== '');
      const skillId = step.skillRef?.variant?.baseSkillId ?? step.skillRef?.skillId;
      const defaults =
        (skillId === undefined ? undefined : params.configDefaultsBySkill?.get(skillId)) ?? {};
      const effectiveConfig = effectiveNodeConfig(step, defaults);
      const aggregateHash = computeInputHash({
        upstreamArtifactHashes: itemHashes,
        sourceIdentity: stepSourceIdentity(step),
        nodeConfig: effectiveConfig,
        blackboardContentHash: contentHash,
        humanRevisionInstructions: revisionInstructions.get(step.id) ?? [],
        loopIteration: loopIterations.get(step.id) ?? 0,
        lineageId: deriveLineageId(graph, elementEdge.source),
        ...(trialTruncated
          ? { trialNamespace: 'trial' }
          : partialFailure || excludedAny
            ? { partialNamespace: 'subset' }
            : {}),
        actualVariantHash: actualVariantHash(step),
        forcedRerunToken: forcedStep(step.id) ? forcedRerunToken : undefined,
        modelBinding: step.models,
      });
      const cachedAggregateRow = await this.deps.repository.findCachedArtifactByInputHash(
        workspaceId,
        aggregateHash,
      );
      const cachedAggregate =
        cachedAggregateRow !== null &&
        forcedStep(step.id) &&
        cachedAggregateRow.runId !== runId
          ? null
          : cachedAggregateRow;
      let aggregate: ArtifactEnvelope;
      if (cachedAggregate !== null && cachedAggregate.nodeId === outputArtifact.id) {
        aggregate = cachedAggregate;
        if (cachedAggregate.runId !== runId) cacheHits.push(outputArtifact.id);
      } else {
        const itemArtifactList = retainedKeys
          .map((elementId) =>
            itemArtifacts.get(itemArtifactKey(outputArtifact.id, elementId)),
          )
          .filter((artifact): artifact is ArtifactEnvelope => artifact !== undefined);
        const sizeBytes = itemArtifactList.reduce((sum, artifact) => sum + artifact.sizeBytes, 0);
        const attempt = expectedItems.reduce((max, item) => {
          const value =
            attemptsByNode.get(itemArtifactKey(outputArtifact.id, item.elementId)) ?? 0;
          return Math.max(max, value);
        }, 1);
        const partial =
          trialTruncated || partialFailure || excludedAny || plannedItems.some((p) => p.partial === true);
        aggregate = {
          artifactId: `aggregate:${runId}:${outputArtifact.id}:${aggregateHash.slice(0, 8)}`,
          runId,
          nodeId: outputArtifact.id,
          attempt,
          inputHash: aggregateHash,
          type: outputArtifact.dataType.media,
          summary: `${outputItems.length}/${expectedItems.length} items`,
          storageUri: itemArtifactList[0]?.storageUri ?? `artifact://aggregate/${runId}/${outputArtifact.id}`,
          sizeBytes,
          items: outputItems,
          origin: 'run',
          ...(partial ? { partial: true } : {}),
        };
        await this.deps.recordArtifact?.(aggregate);
      }
      artifactsByNode.set(outputArtifact.id, aggregate);
      attemptsByNode.set(outputArtifact.id, aggregate.attempt);
      const aggregateSameRunReplay =
        cachedAggregate !== null && cachedAggregate.runId === runId;
      const aggregateFromCache = cachedAggregate !== null && !aggregateSameRunReplay;
      await emit(outputArtifact.id, aggregate.attempt, 'artifact_ready', {
        artifactId: aggregate.artifactId,
        fromCache: aggregateFromCache,
        ...(aggregateFromCache && cachedAggregate !== null
          ? { sourceRunId: cachedAggregate.runId }
          : {}),
        ...(aggregate.items === undefined ? {} : { itemCount: aggregate.items.length }),
        ...(aggregate.partial ? { partial: true } : {}),
      });
      return true;
    };

    // Issue #157 P1: preserve each element step's original item scope before an upstream
    // `skip_failed` aggregate can shrink the source list and replanning drops failed items.
    const originalPlannedByStep = new Map<string, PlannedStep[]>();
    for (;;) {
      const plan = buildPlan(selectedBranchNodeId);
      const allPlanned = plan.waves.flatMap((wave) => wave.steps);
      const plannedByStep = new Map<string, PlannedStep[]>();
      for (const planned of allPlanned) {
        const list = plannedByStep.get(planned.node.id) ?? [];
        list.push(planned);
        plannedByStep.set(planned.node.id, list);
      }
      for (const [stepId, items] of plannedByStep) {
        captureOriginalItemScope(stepId);
        if (originalPlannedByStep.has(stepId)) continue;
        if (items.length > 0 && items.every((item) => item.itemKey !== undefined)) {
          originalPlannedByStep.set(stepId, items);
        }
      }
      const skippedStepIds = new Set(plan.skipped.map((entry) => entry.nodeId));
      const effectivePlannedByStep = new Map<string, PlannedStep[]>();
      const effectiveStepIds = new Set([
        ...plannedByStep.keys(),
        ...originalPlannedByStep.keys(),
      ]);
      for (const stepId of effectiveStepIds) {
        const currentItems = plannedByStep.get(stepId) ?? [];
        const original = originalPlannedByStep.get(stepId);
        if (original === undefined) {
          effectivePlannedByStep.set(stepId, currentItems);
          continue;
        }
        // A branch-pruned / out-of-scope / frozen step is intentionally absent; never
        // resurrect it just because it had an original plan. A step whose source list
        // shrank to [] because upstream failed is not skipped and MUST stay in scope.
        if (currentItems.length === 0 && skippedStepIds.has(stepId)) {
          effectivePlannedByStep.set(stepId, currentItems);
          continue;
        }
        const currentByKey = new Map(currentItems.map((item) => [item.itemKey, item]));
        const originalKeys = new Set(original.map((item) => item.itemKey));
        const merged = original.map((item) => currentByKey.get(item.itemKey) ?? item);
        for (const item of currentItems) {
          if (!originalKeys.has(item.itemKey)) merged.push(item);
        }
        effectivePlannedByStep.set(stepId, merged);
      }

      // Issue #167: the authoritative deduped planned count for a step, stamped onto each
      // per-item `node_queued` payload so the items API never has to guess a denominator from
      // the rows it happens to have built. Deduped by itemKey because `effectivePlannedByStep`
      // merges the original scope back in after a `skip_failed` replan; the merge can repeat a
      // key and the planned total must stay stable across replays.
      const dedupedPlannedTotalOf = (stepId: string): number | undefined => {
        const plannedItems = effectivePlannedByStep.get(stepId);
        if (plannedItems === undefined) return undefined;
        const keys = new Set<string>();
        for (const planned of plannedItems) {
          if (planned.itemKey !== undefined) keys.add(planned.itemKey);
        }
        return keys.size > 0 ? keys.size : undefined;
      };

      // Aggregate an element step once every one of its planned items has been attempted and
      // none of them is still in flight.
      let progressed = false;
      for (const [stepId, plannedItems] of effectivePlannedByStep) {
        if (aggregated.has(stepId)) continue;
        if (plannedItems.length === 0 || plannedItems.some((p) => p.itemKey === undefined)) {
          continue;
        }
        const keys = plannedItems.map((p) => `${stepId}#${p.itemKey ?? ''}`);
        if (!keys.every((key) => attempted.has(key))) continue;
        // Aggregate only once every item reached a terminal, settled state — never while one is
        // still computing or parked on a checkpoint. Otherwise a released sibling would fan in
        // before the operator finished reviewing this node.
        const notSettled = plannedItems.some((p) => {
          const state = runItems.get(`${stepId}#${p.itemKey ?? ''}`)?.state;
          return (
            state === undefined ||
            state === 'queued' ||
            state === 'running' ||
            state === 'awaiting_approval' ||
            state === 'rejected'
          );
        });
        if (notSettled) continue;
        if ([...approvalTasks.keys()].some((key) => key.startsWith(`${stepId}#`))) continue;
        if ([...running.values()].some((task) => task.stepId === stepId)) continue;
        aggregated.add(stepId);
        const ok = await aggregateElementStep(plannedItems[0]!.node, plannedItems);
        if (!ok) failedSteps.add(stepId);
        progressed = true;
      }
      if (progressed) continue;

      const pending: Array<{ planned: PlannedStep; key: string; itemKey?: string; stepId: string }> = [];
      const pendingKeys = new Set<string>();
      const addPending = (planned: PlannedStep): void => {
        const stepId = planned.node.id;
        const key = planned.itemKey === undefined ? stepId : `${stepId}#${planned.itemKey}`;
        if (pendingKeys.has(key)) return;
        if (attempted.has(key)) return;
        if (blockedWhole.has(stepId)) return;
        pendingKeys.add(key);
        pending.push({
          planned,
          key,
          stepId,
          ...(planned.itemKey === undefined ? {} : { itemKey: planned.itemKey }),
        });
      };
      for (const planned of allPlanned) addPending(planned);
      // Re-include original item tasks that vanished from the reduced plan; taskStatus marks
      // the ones whose upstream failed as `excluded` + `upstream_failed` (P1-1).
      for (const plannedItems of effectivePlannedByStep.values()) {
        for (const planned of plannedItems) addPending(planned);
      }

      type GateStatus = 'ready' | 'waiting' | 'blocked_upstream_failed' | 'blocked_excluded';
      const artifactStatus = (artifactId: string, itemKey?: string): GateStatus => {
        // Issue #191 [P0] F03: an artifact that is produced but still awaiting approval is not
        // `ready` — a downstream element fan-out must not consume bytes the operator has not
        // approved. Checked before the `has` branch because the seeded row is already present.
        if (pendingApproval.has(artifactId)) return 'waiting';
        if (artifactsByNode.has(artifactId)) return 'ready';
        if (entryIds.has(artifactId)) return 'ready';
        const producer = producerStepOfArtifactNode(artifactId);
        if (producer === undefined) return 'ready';
        if (failedSteps.has(producer)) return 'blocked_upstream_failed';
        if (itemKey !== undefined) {
          const reason = itemBlockReason(producer, itemKey);
          if (reason !== undefined) {
            return reason === 'excluded' ? 'blocked_excluded' : 'blocked_upstream_failed';
          }
          if (itemReleased(producer, itemKey)) return 'ready';
        }
        return 'waiting';
      };

      const taskStatus = (
        task: { planned: PlannedStep; itemKey?: string; stepId: string },
      ): GateStatus => {
        const stepId = task.stepId;
        const upstreamEdges = graph.edges.filter(
          (edge) =>
            edge.target === stepId &&
            edge.direction === 'artifact_to_step' &&
            (edge.kind === 'data' || edge.kind === 'branch'),
        );
        const elementEdge = elementSourceEdge(graph, stepId);
        let status: GateStatus = 'ready';
        for (const edge of upstreamEdges) {
          if (elementEdge !== undefined && edge.id === elementEdge.id) {
            if (task.itemKey === undefined) continue;
            const producer = producerStepOfArtifactNode(edge.source);
            if (producer !== undefined && elementSourceEdge(graph, producer) !== undefined) {
              // Gate on the item being RELEASED, not merely produced: a pending checkpoint
              // must not let downstream consume bytes the operator has not approved yet.
              if (itemReleased(producer, task.itemKey)) continue;
              const reason = itemBlockReason(producer, task.itemKey);
              if (reason !== undefined) {
                return reason === 'excluded' ? 'blocked_excluded' : 'blocked_upstream_failed';
              }
              const aggregate = artifactsByNode.get(edge.source);
              if (aggregate !== undefined) {
                const hasItem =
                  aggregate.items === undefined ||
                  aggregate.items.some((item) => item.elementId === task.itemKey);
                if (hasItem) continue;
                return 'blocked_upstream_failed';
              }
              status = 'waiting';
              continue;
            }
          }
          const current = artifactStatus(edge.source, task.itemKey);
          if (current === 'blocked_upstream_failed' || current === 'blocked_excluded') {
            return current;
          }
          if (current === 'waiting') status = 'waiting';
        }
        return status;
      };

      const ready: typeof pending = [];
      for (const task of pending) {
        const status = taskStatus(task);
        if (status === 'blocked_upstream_failed' || status === 'blocked_excluded') {
          const manualExclusion = status === 'blocked_excluded';
          attempted.add(task.key);
          if (task.itemKey !== undefined) {
            await recordItem({
              runId,
              nodeId: task.stepId,
              itemKey: task.itemKey,
              lineageId: task.planned.lineageId ?? null,
              attempt: 1,
              state: 'excluded',
              // Issue #157: machine-readable marker so the downstream aggregate can tell an
              // upstream execution failure apart from a deliberate operator exclusion.
              error: manualExclusion ? null : 'upstream_failed',
              variantHash: actualVariantHash(task.planned.node) ?? null,
              inputHash: task.planned.inputHash,
            });
            await emit(
              task.stepId,
              1,
              'node_skipped',
              { reason: manualExclusion ? 'excluded' : 'upstream_failed' },
              task.itemKey,
            );
          } else if (!blockedWhole.has(task.stepId)) {
            blockedWhole.add(task.stepId);
            errors.push({ nodeId: task.stepId, error: 'upstream step failed' });
            await emit(task.stepId, 1, 'node_skipped', { reason: 'upstream_failed' });
          }
          progressed = true;
        } else if (status === 'ready') {
          ready.push(task);
        }
      }
      if (progressed) continue;

      for (const task of ready) {
        // Issue #157: item tasks (first run + every retry) all go through the unified
        // admission queue below, which enforces the global slot limit and serial-per-step
        // limit. Only whole-step tasks bypass the item queue and check the pool directly.
        if (task.itemKey === undefined && running.size >= concurrency) continue;
        if (
          task.itemKey !== undefined &&
          task.planned.node.itemExecutionMode === 'serial'
        ) {
          // P0-2: start in upstream source order even when an earlier item's upstream has not
          // settled yet. An awaiting-approval predecessor releases the next item; a terminal
          // predecessor (succeeded/approved/excluded/failed/aborted) releases it too. A
          // running/queued/undefined/rejected predecessor blocks it so e3 can never overtake
          // e1/e2 and no deadlock is introduced.
          const stepItems = effectivePlannedByStep.get(task.stepId) ?? [];
          const position = stepItems.findIndex(
            (candidate) => candidate.itemKey === task.itemKey,
          );
          let blockedByPredecessor = false;
          for (let index = 0; index < position; index += 1) {
            const predecessorKey = stepItems[index]?.itemKey;
            if (predecessorKey === undefined) continue;
            const predecessorState = runItems.get(
              `${task.stepId}#${predecessorKey}`,
            )?.state;
            if (
              predecessorState === undefined ||
              predecessorState === 'queued' ||
              predecessorState === 'running' ||
              predecessorState === 'rejected'
            ) {
              blockedByPredecessor = true;
              break;
            }
          }
          if (blockedByPredecessor) continue;
        }
        attempted.add(task.key);
        if (!queuedKeys.has(task.key)) {
          queuedKeys.add(task.key);
          const plannedTotal = dedupedPlannedTotalOf(task.stepId);
          await emit(
            task.stepId,
            1,
            'node_queued',
            plannedTotal === undefined ? {} : { plannedTotal },
            task.itemKey,
          );
        }
        const outputArtifact = outputArtifactOf(task.planned.node);
        const artifactId = outputArtifact?.id ?? task.stepId;
        const attemptKey =
          task.itemKey === undefined ? artifactId : itemArtifactKey(artifactId, task.itemKey);
        /**
         * Which attempt this task runs as.
         *
         * For an item the durable `run_items` row wins over the count of settled attempts
         * (review P0-1): a replay that re-enters an item mid-flight must reuse the attempt it
         * was on — `dispatch:N:item:attempt` is a memoized Inngest step id, and jumping to
         * attempt+1 would start a second container for work that is already done — while a
         * `rejected` row is the one case that advances to the next attempt.
         */
        const persistedItem =
          task.itemKey === undefined ? undefined : runItems.get(task.key);
        const attempt =
          persistedItem === undefined
            ? (attemptsByNode.get(attemptKey) ?? 0) + 1
            : persistedItem.state === 'rejected'
              ? persistedItem.attempt + 1
              : Math.max(persistedItem.attempt, attemptsByNode.get(attemptKey) ?? 0);
        if (task.itemKey !== undefined) {
          const serial = task.planned.node.itemExecutionMode === 'serial';
          trackItemTask(
            task.stepId,
            task.itemKey,
            () => runItemTask(task.planned, attempt),
            serial,
            serial ? sourceOrderOfItem(task.planned) : 0,
          );
          continue;
        }
        if (running.size >= concurrency) {
          attempted.delete(task.key);
          continue;
        }
        const promise = runWholeTask(task.planned, attempt);
        let tracked: Promise<void>;
        tracked = promise.finally(() => {
          running.delete(tracked);
          admitQueuedItemTasks();
        });
        running.set(tracked, { stepId: task.stepId });
      }

      if (
        running.size > 0 ||
        approvalTasks.size > 0 ||
        queuedItemTasks.length > 0
      ) {
        admitQueuedItemTasks();
        if (running.size > 0 || approvalTasks.size > 0) {
          await Promise.race([...running.keys(), ...approvalTasks.values()]);
        }
        continue;
      }
      // Nothing is running and nothing more is ready: if tasks remain, their upstream failed
      // or is out of scope, so stop rather than spin.
      if (pending.length === 0) break;
      break;
    }

    const finalPlan = buildPlan(selectedBranchNodeId);
    for (const skipped of finalPlan.skipped) {
      await emit(skipped.nodeId, 1, 'node_skipped', { reason: skipped.reason });
    }

    // A trial (or item-scoped) run whose source list is genuinely empty plans zero items for
    // the fan-out step, so the scheduler above has nothing to do and would return `succeeded`
    // with no `run_items` — the "it never ran but says success" bug. Surface a readable error
    // instead. Seeded runs already fail in the preflight above (`blockedWhole`), and steps the
    // plan skipped (out of scope / stale) are not trial targets, so both are excluded here.
    const trialTargeted =
      params.trialScope !== undefined || (params.itemSeedKeys?.length ?? 0) > 0;
    if (trialTargeted) {
      const skippedIds = new Set(finalPlan.skipped.map((entry) => entry.nodeId));
      const reported = new Set<string>();
      for (const node of graph.nodes) {
        if (node.nodeType !== 'step') continue;
        if (blockedWhole.has(node.id) || skippedIds.has(node.id) || reported.has(node.id)) continue;
        if (errors.some((entry) => entry.nodeId === node.id)) continue;
        const edge = elementSourceEdge(graph, node.id);
        if (edge === undefined) continue;
        const resolved = resolveElementSourceArtifact(graph, edge.source, artifactsByNode);
        if (resolved === undefined) continue;
        const sourceItems = itemsOfArtifact(resolved.artifact);
        const scoped = applyTrialScope(sourceItems, params.trialScope);
        const chosen =
          params.itemSeedKeys !== undefined && params.itemSeedKeys.length > 0
            ? applyItemSeed(scoped.items, params.itemSeedKeys)
            : scoped.items;
        if (chosen.length > 0) continue;
        const sourceLabel =
          graph.nodes.find((candidate) => candidate.id === edge.source)?.label ?? edge.source;
        const message =
          sourceItems.length === 0
            ? `上游列表「${sourceLabel}」暂无可执行条目，无法试跑。`
            : `试跑所选条目在列表「${sourceLabel}」中不存在，无法试跑。`;
        reported.add(node.id);
        errors.push({ nodeId: node.id, error: message });
        failedSteps.add(node.id);
        await emit(node.id, 1, 'node_failed', { error: message });
      }
    }

    return {
      runId,
      status: errors.length === 0 ? 'succeeded' : 'failed',
      artifactsByNode,
      cacheHits,
      executed,
      skipped: finalPlan.skipped,
      usage,
      errors,
      attemptsByNode,
      runItems: [...runItems.values()],
      itemArtifacts,
    };
  }

  /**
   * Re-run the body of every satisfiable `loop` edge, bounded only by the edge's own
   * optional `maxIterations`; when omitted the loop runs until its condition stops holding
   * (Issue #30 removed the hard ceiling and default injection).
   *
   * A loop body is re-executed in wave order, one iteration at a time, so two independent
   * loops can never interleave their bodies into an inconsistent state.
   */
  private async runLoops(params: {
    graph: GraphIR;
    plan: ExecutionPlan;
    artifactsByNode: Map<string, ArtifactEnvelope>;
    runWave: (steps: readonly PlannedStep[]) => Promise<void>;
    errors: Array<{ nodeId: string; error: string }>;
  }): Promise<void> {
    const { graph, plan, artifactsByNode, runWave, errors } = params;

    // Planned steps by id, plus the wave order they belong to, so a loop body can be
    // replayed in the same layering the first pass used.
    const plannedById = new Map<string, PlannedStep>();
    const waveIndexOf = new Map<string, number>();
    for (const wave of plan.waves) {
      for (const planned of wave.steps) {
        plannedById.set(planned.node.id, planned);
        waveIndexOf.set(planned.node.id, wave.index);
      }
    }

    for (const edge of graph.edges) {
      if (edge.kind !== 'loop') continue;
      const ceiling = edge.maxIterations ?? Number.POSITIVE_INFINITY;
      // A loop edge points from the checking step back at the artifact it wants redone, so
      // the body is everything downstream of that artifact.
      const body = [...collectSubtree(graph, edge.target)]
        .map((nodeId) => plannedById.get(nodeId))
        .filter((planned): planned is PlannedStep => planned !== undefined)
        .sort(
          (left, right) =>
            (waveIndexOf.get(left.node.id) ?? 0) - (waveIndexOf.get(right.node.id) ?? 0),
        );

      if (body.length === 0) continue;

      for (let iteration = 1; iteration <= ceiling; iteration += 1) {
        // A loop edge points from the checking step back at the artifact it wants redone,
        // so the condition reads that artifact: it is what the previous iteration left
        // behind, and it is the only thing the check can have judged.
        const sourceArtifact = artifactsByNode.get(edge.target);
        if (sourceArtifact === undefined) break;
        if (!evaluateLoopCondition(edge.condition, sourceArtifact)) break;

        // Group the body back into its waves so parallel siblings stay parallel.
        let cursor = 0;
        while (cursor < body.length) {
          const waveIndex = waveIndexOf.get(body[cursor]?.node.id ?? '') ?? 0;
          const group: PlannedStep[] = [];
          while (
            cursor < body.length &&
            (waveIndexOf.get(body[cursor]?.node.id ?? '') ?? 0) === waveIndex
          ) {
            const planned = body[cursor];
            if (planned) group.push(planned);
            cursor += 1;
          }
          await runWave(group);
        }

        if (errors.length > 0) return;
      }
    }
  }
}

function accumulateUsage(target: UsageReport, delta: UsageReport): void {
  target.promptTokens += delta.promptTokens;
  target.completionTokens += delta.completionTokens;
  target.sandboxSeconds += delta.sandboxSeconds;
  target.modelCalls += delta.modelCalls;
  if (delta.estimatedCostUsdMicros !== undefined) {
    target.estimatedCostUsdMicros =
      (target.estimatedCostUsdMicros ?? 0) + delta.estimatedCostUsdMicros;
  }
}

/**
 * Loop conditions are restricted expression keys, never evaluated as code.
 *
 * The plan calls them "受限表达式键", so the interpreter resolves a small closed set
 * instead of running `eval` on graph content that a user authored.
 */
function evaluateLoopCondition(condition: string | undefined, artifact: ArtifactEnvelope): boolean {
  if (condition === undefined || condition === '') return false;
  const separator = condition.indexOf('=');
  if (separator < 0) return false;
  const key = condition.slice(0, separator).trim();
  const rawValue = condition.slice(separator + 1).trim();
  switch (key) {
    case 'artifact.media':
      return artifact.type === rawValue;
    case 'artifact.summary.contains':
      return artifact.summary.includes(rawValue);
    case 'artifact.sizeBytes.gte':
      return artifact.sizeBytes >= Number(rawValue);
    case 'always':
      return rawValue === 'true';
    default:
      return false;
  }
}

function collectSubtree(graph: GraphIR, root: string): string[] {
  const outgoing = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const list = outgoing.get(edge.source);
    if (list) list.push(edge.target);
    else outgoing.set(edge.source, [edge.target]);
  }
  const seen = new Set<string>();
  const queue = [root];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    for (const target of outgoing.get(current) ?? []) queue.push(target);
  }
  return [...seen];
}

function isBranchSelection(
  decision: ApprovalPayload | null,
): decision is ApprovalPayload & { selectedBranchNodeId: string } {
  return (
    decision !== null &&
    decision.decision === 'branch_select' &&
    typeof decision.selectedBranchNodeId === 'string' &&
    decision.selectedBranchNodeId !== ''
  );
}

/** A `branch_select` whose chosen branch id is absent/empty — a corrupt historical decision. */
function branchSelectionMissing(decision: ApprovalPayload | null | undefined): boolean {
  return (
    decision != null &&
    decision.decision === 'branch_select' &&
    (typeof decision.selectedBranchNodeId !== 'string' || decision.selectedBranchNodeId === '')
  );
}

export type CheckpointSettled = 'resolved' | 'rejected' | 'aborted' | 'timedout' | 'reselect';

export interface ApprovalCheckpointDeps {
  requestApproval?: ApprovalRequester;
  approvalTimeoutFailsClosed?: boolean;
  emit: (
    nodeId: string,
    attempt: number,
    kind: CanvasStreamEventKind,
    payload: Record<string, unknown>,
    itemKey?: string,
  ) => Promise<void>;
  runId: string;
  artifactsByNode: Map<string, ArtifactEnvelope>;
  pendingApproval: Set<string>;
  errors: Array<{ nodeId: string; error: string }>;
  failedSteps: Set<string>;
  setSelectedBranch: (branchId: string) => void;
  outputArtifact: ArtifactNode;
  stepId: string;
  attempt: number;
  planned: PlannedStep;
  envelope: ArtifactEnvelope;
}

/**
 * The single whole-step approval checkpoint shared by a cache hit and a fresh execution
 * (Issue #191 [P0] E3): resolve one human decision and apply every consequence in one place,
 * so the two paths can never diverge (S9's one-fails-one-succeeds came from exactly that
 * duplication). The caller has already added the artifact to `pendingApproval` *before* exposing
 * it (S3) and emitted its `artifact_ready`.
 */
export async function runApprovalCheckpoint(
  deps: ApprovalCheckpointDeps,
): Promise<{ decision: ApprovalPayload | null; settled: CheckpointSettled }> {
  const { outputArtifact, stepId, attempt, planned, envelope } = deps;
  await deps.emit(outputArtifact.id, attempt, 'checkpoint_waiting', {
    artifactId: envelope.artifactId,
  });
  const decision =
    (await deps.requestApproval?.({
      runId: deps.runId,
      nodeId: outputArtifact.id,
      attempt,
      planned,
      artifact: { ...envelope, nodeId: outputArtifact.id },
    })) ?? null;

  if (decision != null && decision.aborted === true) {
    deps.errors.push({ nodeId: outputArtifact.id, error: 'aborted while awaiting approval' });
    deps.failedSteps.add(stepId);
    await deps.emit(outputArtifact.id, attempt, 'node_aborted', {
      error: 'aborted while awaiting approval',
    });
    return { decision, settled: 'aborted' };
  }

  if (decision && decision.decision === 'reject') {
    // A rejection is a request to redo, not a terminal failure: drop the rejected bytes so a
    // fan-in/cache lookup cannot consume them, and let the caller re-open the step.
    deps.artifactsByNode.delete(outputArtifact.id);
    await deps.emit(outputArtifact.id, attempt, 'node_failed', { reason: 'rejected' });
    return { decision, settled: 'rejected' };
  }

  // S6: a configured *real* requester timing out (`null` with no decision on disk) must never be
  // read as "nobody attached". Keep the artifact gated and fail the step closed.
  if (decision == null && deps.approvalTimeoutFailsClosed === true) {
    deps.errors.push({
      nodeId: outputArtifact.id,
      error: 'approval timed out and was not decided',
    });
    deps.failedSteps.add(stepId);
    await deps.emit(outputArtifact.id, attempt, 'node_failed', { reason: 'approval_timeout' });
    return { decision: null, settled: 'timedout' };
  }

  if (decision?.artifact !== undefined) {
    deps.artifactsByNode.set(outputArtifact.id, {
      ...decision.artifact,
      nodeId: outputArtifact.id,
      attempt,
    });
  }
  if (isBranchSelection(decision)) deps.setSelectedBranch(decision.selectedBranchNodeId);

  // S9: a `branch_select` with no chosen branch is corrupt. Keep the artifact produced but
  // gated, and fail closed loudly — never release downstream and never silently succeed.
  if (branchSelectionMissing(decision)) {
    deps.errors.push({
      nodeId: outputArtifact.id,
      error:
        'branch_select decision is missing selectedBranchNodeId; refusing to keep both branches',
    });
    deps.failedSteps.add(stepId);
    await deps.emit(outputArtifact.id, attempt, 'node_failed', {
      reason: 'branch_reselect_required',
    });
    return { decision, settled: 'reselect' };
  }

  deps.pendingApproval.delete(outputArtifact.id);
  return { decision: decision ?? null, settled: 'resolved' };
}
