import type {
  ApprovalPayload,
  ArtifactEnvelope,
  ArtifactNode,
  BlackboardSnapshot,
  CanvasStreamEvent,
  CanvasStreamEventKind,
  GraphIR,
  RerunScope,
  StepNode,
  UsageReport,
} from '../contracts/graph.js';
import type { EventBusPort, RepositoryPort, SandboxPort } from '../ports/index.js';
import { computeBlackboardContentHash } from './input-hash.js';
import { planExecution, type ExecutionPlan, type PlannedStep } from './plan.js';
import { isArtifactNode } from './topology.js';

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
}

/**
 * Ask a human to decide. Returning `null` means "no human is attached" — the interpreter
 * then treats the checkpoint as approved rather than hanging forever, which is the only
 * sane behaviour for an unattended self-hosted run.
 */
export type ApprovalRequester = (request: ApprovalRequest) => Promise<ApprovalPayload | null>;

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
  /** Highest attempt number used per artifact node, so a resume continues from there. */
  attemptsByNode: Map<string, number>;
}

export interface GraphInterpreterDeps {
  sandbox: SandboxPort;
  eventBus: EventBusPort;
  repository: RepositoryPort;
}

/** The plan's hard ceiling on quality-loop iterations, whatever an edge declares. */
const HARD_LOOP_CEILING = 20;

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
): string | undefined {
  if (kind === 'node_queued' || kind === 'node_started') {
    return `${nodeId}:${attempt}:${kind}`;
  }
  return undefined;
}

export class GraphInterpreter {
  private readonly deps: GraphInterpreterDeps;

  constructor(deps: GraphInterpreterDeps) {
    this.deps = deps;
  }

  /**
   * Execute a run to completion.
   *
   * Waves are visited in order; inside a wave every step starts together. A step failure
   * fails the run rather than continuing, because a downstream step would otherwise run
   * against a missing input and produce a plausible-looking artifact built on nothing.
   */
  async run(params: RunGraphParams): Promise<RunGraphResult> {
    const { runId, graph, blackboard, executeNode } = params;

    // The frozen snapshot is authoritative. If a caller mutated `entries` without
    // refreshing `contentHash`, recompute so a changed blackboard cannot hit the cache
    // under a stale hash.
    const contentHash = computeBlackboardContentHash(blackboard.entries, blackboard.assetUris);

    const artifactsByNode = new Map<string, ArtifactEnvelope>(params.seedArtifacts ?? []);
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
    ): Promise<void> => {
      // A replay must not re-open a pair the run already published. Skipping before the
      // seq increment keeps the numbering contiguous: the next real event takes the next
      // integer rather than leaving a hole where the suppressed one would have been.
      if (alreadyEmitted !== undefined) {
        const key = onceOnlyEventKey(nodeId, attempt, kind);
        if (key !== undefined && alreadyEmitted.has(key)) return;
      }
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

    // The plan is rebuilt before every wave, for two reasons that both come from the same
    // fact: a step's fan-in only exists once its predecessors have produced artifacts.
    // Rebuilding is cheap and safe — wave layering depends only on the graph, and the
    // artifact map grows monotonically, so a step that has not run yet always resolves to
    // the same `inputHash`.
    let selectedBranchNodeId = params.selectedBranchNodeId ?? null;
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
      });

    /** Steps already entered. A rebuild must never re-enter one. */
    const attempted = new Set<string>();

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
      const cached = await this.deps.repository.findCachedArtifactByInputHash(
        params.workspaceId,
        planned.inputHash,
      );
      if (cached !== null) {
        // A manual row outranks the cache hit. The cache key describes what the *AI* step
        // produced, so a hit here means "the model's draft is unchanged" — it says nothing
        // about a version the operator saved over it. Overwriting with `cached` put the AI
        // draft back into the map the downstream steps read from, and because this branch
        // returns before the checkpoint block, the swapped-in manual artifact was never
        // re-applied on the replay that follows an approval: the card showed the edit while
        // the next step consumed the original.
        const existing = artifactsByNode.get(outputArtifact.id);
        if (existing?.origin === 'manual') {
          cacheHits.push(outputArtifact.id);
          await emit(outputArtifact.id, cached.attempt, 'artifact_ready', {
            artifactId: existing.artifactId,
            fromCache: true,
          });
          return null;
        }
        artifactsByNode.set(outputArtifact.id, cached);
        cacheHits.push(outputArtifact.id);
        await emit(outputArtifact.id, cached.attempt, 'artifact_ready', {
          artifactId: cached.artifactId,
          fromCache: true,
        });
        return null;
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

        if (outputArtifact.requiresApproval !== true) return null;

        await emit(outputArtifact.id, attempt, 'checkpoint_waiting', {});
        const decision = await params.requestApproval?.({
          runId,
          nodeId: outputArtifact.id,
          attempt,
          planned,
          artifact: envelope,
        });
        // `null` means nobody is attached; treat it as approval rather than hang.
        if (decision && decision.decision === 'reject') {
          errors.push({
            nodeId: outputArtifact.id,
            error: `rejected by ${decision.actorId}: ${decision.revisionInstruction ?? 'no instruction'}`,
          });
          await emit(outputArtifact.id, attempt, 'node_failed', { reason: 'rejected' });
          return decision;
        }

        // "Save edits and release" approves with the manual row the save wrote. Swap the AI
        // draft the interpreter is holding for that row, or every downstream step keeps
        // consuming the AI original and the edit silently does nothing in a real run.
        if (decision?.artifact !== undefined) {
          artifactsByNode.set(outputArtifact.id, {
            ...decision.artifact,
            nodeId: outputArtifact.id,
            attempt,
          });
        }
        return decision ?? null;
      }

      errors.push({ nodeId: step.id, error: outcome.error });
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
      await Promise.all(
        steps.map((planned) => {
          const artifactId = outputArtifactOf(planned.node)?.id ?? planned.node.id;
          const attempt = (attemptsByNode.get(artifactId) ?? 0) + 1;
          return runOne(planned, attempt);
        }),
      );
    };

    let plan = buildPlan(selectedBranchNodeId);
    for (let waveIndex = 0; ; waveIndex += 1) {
      const wave = plan.waves[waveIndex];
      if (wave === undefined) break;

      const pending = wave.steps.filter((planned) => !attempted.has(planned.node.id));
      if (pending.length === 0) continue;

      for (const planned of pending) {
        await emit(planned.node.id, 1, 'node_queued', { wave: wave.index });
      }

      // A checkpoint gates the rest of its own wave. Running the whole wave in parallel
      // would start the siblings before the human answered, and a `branch_select` could
      // then no longer stop work it was supposed to prune.
      const checkpoints = pending.filter(
        (planned) => outputArtifactOf(planned.node)?.requiresApproval === true,
      );
      const rest = pending.filter(
        (planned) => outputArtifactOf(planned.node)?.requiresApproval !== true,
      );

      for (const planned of checkpoints) {
        const artifactId = outputArtifactOf(planned.node)?.id ?? planned.node.id;
        const attempt = (attemptsByNode.get(artifactId) ?? 0) + 1;
        const decision = await runOne(planned, attempt);
        if (isBranchSelection(decision)) selectedBranchNodeId = decision.selectedBranchNodeId;
        if (decision !== null && decision.decision === 'reject') {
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
   * Re-run the body of every satisfiable `loop` edge, bounded by that edge's own ceiling
   * and by the plan's hard limit.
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
      const ceiling = Math.min(edge.maxIterations ?? HARD_LOOP_CEILING, HARD_LOOP_CEILING);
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
    typeof decision.selectedBranchNodeId === 'string'
  );
}
