import type {
  ApprovalPayload,
  ArtifactEnvelope,
  BlackboardSnapshot,
  CanvasStreamEvent,
  CanvasStreamEventKind,
  GraphIR,
  UsageReport,
} from '../contracts/graph.js';
import type {
  EventBusPort,
  RepositoryPort,
  SandboxPort,
} from '../ports/index.js';
import { computeBlackboardContentHash } from './input-hash.js';
import { planExecution, type ExecutionPlan, type PlannedNode } from './plan.js';

/**
 * The deterministic free-graph interpreter.
 *
 * Determinism here does not mean "single-threaded": nodes inside a wave run
 * concurrently, but the *decisions* — which nodes run, in what order waves are
 * visited, what each node's `inputHash` is — depend only on the frozen graph and
 * blackboard. Concurrency must never change the outcome.
 *
 * Every collaborator is injected. The interpreter holds no I/O of its own, which is
 * what lets it run unchanged on Node, in a Worker, and inside an Inngest step.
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
  planned: PlannedNode;
  /** Emit a canvas event; `seq` is assigned by the interpreter. */
  emit: (kind: CanvasStreamEventKind, payload: Record<string, unknown>) => Promise<void>;
  /** Soft-steer instructions accumulated for this node before it started. */
  revisionInstructions: readonly string[];
}

/**
 * Run one node. The host supplies this: the selfhost adapter dispatches to Docker,
 * the cloud adapter to E2B, and tests to an in-memory double.
 */
export type NodeExecutor = (context: NodeExecutionContext) => Promise<NodeOutcome>;

export interface ApprovalRequest {
  runId: string;
  nodeId: string;
  attempt: number;
  planned: PlannedNode;
}

/**
 * Ask a human to decide. Returning `null` means "no human is attached" — the
 * interpreter then treats the checkpoint as approved rather than hanging forever,
 * which is the only sane behaviour for an unattended self-hosted run.
 */
export type ApprovalRequester = (request: ApprovalRequest) => Promise<ApprovalPayload | null>;

export interface RunGraphParams {
  runId: string;
  graph: GraphIR;
  blackboard: BlackboardSnapshot;
  workspaceId: string;
  startNodeIds?: readonly string[];
  executeNode: NodeExecutor;
  requestApproval?: ApprovalRequester;
  /** Soft-steer instructions per node, already applied before the run starts. */
  revisionInstructionsByNode?: ReadonlyMap<string, readonly string[]>;
  /** Per-node loop iteration counters, resolved by the caller across attempts. */
  loopIterationsByNode?: ReadonlyMap<string, number>;
  /**
   * A `branch_select` taken before this invocation started (e.g. a decision the operator
   * made while the run was suspended across a restart). A decision taken *during* this
   * invocation supersedes it.
   */
  selectedBranchNodeId?: string;
  /**
   * Highest `seq` already published for this run. A resumed run must continue numbering:
   * `canvas_events` is keyed by (runId, seq), so reusing a value silently drops the new
   * event and the canvas never sees it.
   */
  startSeq?: number;
}

export interface RunGraphResult {
  runId: string;
  status: 'succeeded' | 'failed';
  artifactsByNode: Map<string, ArtifactEnvelope>;
  /** Nodes served from the cache instead of being executed. */
  cacheHits: string[];
  /** Nodes that actually ran, in completion order. */
  executed: string[];
  skipped: ExecutionPlan['skipped'];
  usage: UsageReport;
  errors: Array<{ nodeId: string; error: string }>;
}

export interface GraphInterpreterDeps {
  sandbox: SandboxPort;
  eventBus: EventBusPort;
  repository: RepositoryPort;
}

/** The plan's hard ceiling on quality-loop iterations, whatever an edge declares. */
const HARD_LOOP_CEILING = 20;

export class GraphInterpreter {
  private readonly deps: GraphInterpreterDeps;

  constructor(deps: GraphInterpreterDeps) {
    this.deps = deps;
  }

  /**
   * Execute a run to completion.
   *
   * Waves are visited in order; inside a wave every node starts together. A node
   * failure fails the run rather than continuing, because a downstream node would
   * otherwise run against a missing input and produce a plausible-looking artifact
   * built on nothing.
   */
  async run(params: RunGraphParams): Promise<RunGraphResult> {
    const { runId, graph, blackboard, executeNode } = params;

    // The frozen snapshot is authoritative. If a caller mutated `entries` without
    // refreshing `contentHash`, recompute so a changed blackboard cannot hit the
    // cache under a stale hash.
    const contentHash = computeBlackboardContentHash(blackboard.entries, blackboard.assetUris);

    const artifactsByNode = new Map<string, ArtifactEnvelope>();
    const cacheHits: string[] = [];
    const executed: string[] = [];
    const errors: Array<{ nodeId: string; error: string }> = [];
    const usage: UsageReport = {
      promptTokens: 0,
      completionTokens: 0,
      sandboxSeconds: 0,
      modelCalls: 0,
    };

    let seq = params.startSeq ?? 0;
    const emit = async (
      nodeId: string,
      attempt: number,
      kind: CanvasStreamEventKind,
      payload: Record<string, unknown>,
    ): Promise<void> => {
      seq += 1;
      const event: CanvasStreamEvent = {
        runId,
        nodeId,
        attempt,
        seq,
        ts: Date.now(),
        kind,
        payload,
      };
      await this.deps.eventBus.publish(runId, event);
    };

    // The plan is rebuilt before every wave, for two reasons that both come from the
    // same fact: a node's fan-in only exists once its predecessors have produced
    // artifacts. Rebuilding is cheap and safe — wave layering depends only on the graph,
    // and the artifact map grows monotonically, so a node that has not run yet always
    // resolves to the same `inputHash`.
    let selectedBranchNodeId = params.selectedBranchNodeId ?? null;
    const buildPlan = (selection: string | null): ExecutionPlan =>
      planExecution({
        graph,
        blackboardContentHash: contentHash,
        artifactsByNode,
        ...(params.startNodeIds ? { startNodeIds: params.startNodeIds } : {}),
        ...(selection === null ? {} : { selectedBranchNodeId: selection }),
        ...(params.revisionInstructionsByNode
          ? { revisionInstructionsByNode: params.revisionInstructionsByNode }
          : {}),
        ...(params.loopIterationsByNode
          ? { loopIterationsByNode: params.loopIterationsByNode }
          : {}),
      });

    /** Nodes already entered. A rebuild must never re-enter one. */
    const attempted = new Set<string>();

    const runOne = async (planned: PlannedNode, attempt: number): Promise<ApprovalPayload | null> => {
      const nodeId = planned.node.id;
      attempted.add(nodeId);

      // The cache check is async, so it cannot happen during planning. A hit still
      // registers its artifact for downstream fan-in but must not re-run — this is
      // the "unchanged input, 100% cache hit" rule from the acceptance criteria.
      const cached = await this.deps.repository.findCachedArtifactByInputHash(
        params.workspaceId,
        planned.inputHash,
      );
      if (cached) {
        artifactsByNode.set(nodeId, cached);
        cacheHits.push(nodeId);
        await emit(nodeId, cached.attempt, 'artifact_ready', {
          artifactId: cached.artifactId,
          fromCache: true,
        });
        return null;
      }

      await emit(nodeId, attempt, 'node_started', { inputHash: planned.inputHash });

      const outcome = await executeNode({
        runId,
        graph,
        blackboard,
        planned,
        emit: (kind, payload) => emit(nodeId, attempt, kind, payload),
        revisionInstructions: params.revisionInstructionsByNode?.get(nodeId) ?? [],
      });

      if (outcome.usage) accumulateUsage(usage, outcome.usage);

      if (outcome.status === 'succeeded') {
        artifactsByNode.set(nodeId, outcome.artifact);
        executed.push(nodeId);
        await emit(nodeId, attempt, 'artifact_ready', {
          artifactId: outcome.artifact.artifactId,
          fromCache: false,
        });

        if (!planned.node.checkpointAfter) return null;

        await emit(nodeId, attempt, 'checkpoint_waiting', {});
        const decision = await params.requestApproval?.({
          runId,
          nodeId,
          attempt,
          planned,
        });
        // `null` means nobody is attached; treat it as approval rather than hang.
        if (decision && decision.decision === 'reject') {
          errors.push({
            nodeId,
            error: `rejected by ${decision.actorId}: ${decision.revisionInstruction ?? 'no instruction'}`,
          });
          await emit(nodeId, attempt, 'node_failed', { reason: 'rejected' });
        }
        return decision ?? null;
      }

      errors.push({ nodeId, error: outcome.error });
      const kind: CanvasStreamEventKind =
        outcome.status === 'aborted' ? 'node_aborted' : 'node_failed';
      await emit(nodeId, attempt, kind, { error: outcome.error });
      return null;
    };

    const runWave = async (nodes: readonly PlannedNode[], attempt: number): Promise<void> => {
      await Promise.all(nodes.map((planned) => runOne(planned, attempt)));
    };

    let plan = buildPlan(selectedBranchNodeId);
    for (let waveIndex = 0; ; waveIndex += 1) {
      const wave = plan.waves[waveIndex];
      if (wave === undefined) break;

      const pending = wave.nodes.filter((planned) => !attempted.has(planned.node.id));
      if (pending.length === 0) continue;

      for (const planned of pending) {
        await emit(planned.node.id, 1, 'node_queued', { wave: wave.index });
      }

      // A checkpoint gates the rest of its own wave. Running the whole wave in parallel
      // would start the siblings before the human answered, and a `branch_select` could
      // then no longer stop work it was supposed to prune.
      const checkpoints = pending.filter((planned) => planned.node.checkpointAfter);
      const rest = pending.filter((planned) => !planned.node.checkpointAfter);

      for (const planned of checkpoints) {
        const decision = await runOne(planned, 1);
        if (isBranchSelection(decision)) selectedBranchNodeId = decision.selectedBranchNodeId;
      }

      if (checkpoints.length > 0) {
        // The decision may have cut part of this wave; `attempted` keeps the survivors
        // from running twice.
        plan = buildPlan(selectedBranchNodeId);
        const survivors = rest.filter((planned) => !attempted.has(planned.node.id));
        await runWave(survivors, 1);
        plan = buildPlan(selectedBranchNodeId);
        waveIndex -= 1;
        continue;
      }

      await runWave(rest, 1);
      plan = buildPlan(selectedBranchNodeId);
    }

    // Bounded quality loops run *after* the first pass so the terminating condition
    // can read a memoized artifact instead of depending on timing.
    await this.runLoops({ graph, plan, artifactsByNode, runWave, errors });

    for (const skipped of plan.skipped) {
      await emit(skipped.nodeId, 1, 'node_queued', { skipped: skipped.reason });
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
    };
  }

  /**
   * Re-run the body of every satisfiable `loop` edge, bounded by that edge's own
   * ceiling and by the plan's hard limit.
   *
   * A loop body is re-executed in wave order, one iteration at a time, so two
   * independent loops can never interleave their bodies into an inconsistent state.
   */
  private async runLoops(params: {
    graph: GraphIR;
    plan: ExecutionPlan;
    artifactsByNode: Map<string, ArtifactEnvelope>;
    runWave: (nodes: readonly PlannedNode[], attempt: number) => Promise<void>;
    errors: Array<{ nodeId: string; error: string }>;
  }): Promise<void> {
    const { graph, plan, artifactsByNode, runWave, errors } = params;

    // Planned nodes by id, plus the wave order they belong to, so a loop body can be
    // replayed in the same layering the first pass used.
    const plannedById = new Map<string, PlannedNode>();
    const waveIndexOf = new Map<string, number>();
    for (const wave of plan.waves) {
      for (const planned of wave.nodes) {
        plannedById.set(planned.node.id, planned);
        waveIndexOf.set(planned.node.id, wave.index);
      }
    }

    for (const edge of graph.edges) {
      if (edge.kind !== 'loop') continue;
      const ceiling = Math.min(edge.maxIterations ?? HARD_LOOP_CEILING, HARD_LOOP_CEILING);
      const body = collectSubtree(graph, edge.target)
        .map((nodeId) => plannedById.get(nodeId))
        .filter((planned): planned is PlannedNode => planned !== undefined)
        .sort(
          (left, right) =>
            (waveIndexOf.get(left.node.id) ?? 0) - (waveIndexOf.get(right.node.id) ?? 0),
        );

      if (body.length === 0) continue;

      for (let iteration = 1; iteration <= ceiling; iteration += 1) {
        // The source must have produced an artifact for the condition to be readable.
        const sourceArtifact = artifactsByNode.get(edge.source);
        if (sourceArtifact === undefined) break;
        if (!evaluateLoopCondition(edge.condition, sourceArtifact)) break;

        // Group the body back into its waves so parallel siblings stay parallel.
        let cursor = 0;
        while (cursor < body.length) {
          const waveIndex = waveIndexOf.get(body[cursor]?.node.id ?? '') ?? 0;
          const group: PlannedNode[] = [];
          while (
            cursor < body.length &&
            (waveIndexOf.get(body[cursor]?.node.id ?? '') ?? 0) === waveIndex
          ) {
            const planned = body[cursor];
            if (planned) group.push(planned);
            cursor += 1;
          }
          await runWave(group, iteration + 1);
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
 * The plan calls them "受限表达式键", so the interpreter resolves a small closed
 * set instead of running `eval` on graph content that a user authored.
 */
function evaluateLoopCondition(condition: string | undefined, artifact: ArtifactEnvelope): boolean {
  if (condition === undefined || condition === '') return false;
  const separator = condition.indexOf('=');
  if (separator < 0) return false;
  const key = condition.slice(0, separator).trim();
  const rawValue = condition.slice(separator + 1).trim();
  switch (key) {
    case 'artifact.type':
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
    typeof decision.selectedBranchNodeId === 'string'
  );
}
