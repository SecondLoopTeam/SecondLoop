import type {
  ArtifactEnvelope,
  ArtifactItem,
  ArtifactNode,
  BlackboardSnapshot,
  GraphIR,
  RerunScope,
  StepNode,
  TrialScope,
} from '../contracts/graph.js';
import { projectLegacyBrowserConfig } from './config-compat.js';
import {
  actualVariantHash,
  computeInputHash,
  computeReferencedBlackboardHash,
  effectiveNodeConfig,
  groupUpstreamByInputSlot,
  stepSourceIdentity,
} from './input-hash.js';
import {
  applyItemSeed,
  applyTrialScope,
  deriveLineageId,
  elementSourceEdge,
  itemsOfArtifact,
  resolveElementSourceArtifact,
  sliceArtifactToItem,
  virtualNodeId,
} from './item-dimension.js';
import { collectInterpolationReferences } from './interpolate.js';
import {
  collectDownstream,
  collectDownstreamSkippingEdges,
  computeWaves,
  entryArtifactIds,
  isArtifactNode,
  isStepNode,
} from './topology.js';

/**
 * Turning a bipartite graph into an executable plan.
 *
 * A plan is a value, not a side effect: the runner walks it, and the durable layer turns
 * each step into a memoized Inngest step. Keeping planning pure means the same plan is
 * reproducible on replay, which is what makes step IDs stable.
 *
 * Artifact nodes appear in the plan too, but as *placeholders*: an entry artifact carries
 * its source value and needs no execution, while a produced artifact is filled by the step
 * that writes it. Modelling them explicitly is what lets the planner answer "what does
 * this step receive" without a second graph walk.
 */

export type NodeDisposition =
  /** Nothing changed since the cached artifact; reuse it without running. */
  | 'cached'
  /** Run because this node or something upstream of it changed. */
  | 'run'
  /** An entry artifact: the operator supplied the value, nothing executes. */
  | 'source'
  /** Reached by a `branch` edge that lost the human's `branch_select`. */
  | 'pruned';

export interface PlannedStep {
  node: StepNode;
  disposition: NodeDisposition;
  /** Empty when `disposition === 'pruned'`. */
  inputHash: string;
  /** Upstream artifacts grouped by `edge.slot`, as the workspace contract expects. */
  upstreamBySlot: Map<string, ArtifactEnvelope[]>;
  /** Upstream artifacts in a stable order, for `inputHash` and the callback envelope. */
  upstreamArtifacts: ArtifactEnvelope[];
  /** Which loop iteration this execution belongs to; 0 outside any loop. */
  loopIteration: number;
  /** The effective config the step runs with, defaults already merged. */
  effectiveConfig: Record<string, unknown>;
  /** Element item key (Issue #52 stage B); absent for a whole-step plan entry. */
  itemKey?: string;
  /** Runtime-derived lineage grouping; never stored on the graph or a draft. */
  lineageId?: string;
  /** Runtime-only virtual node id (`<nodeId>#<itemKey>`); never on the canvas. */
  virtualNodeId?: string;
  /** The source item this per-item execution consumes. */
  element?: ArtifactItem;
  /** True when this artifact covers only part of its source list (trial / partial failure). */
  partial?: boolean;
  /** Source elementIds injected for a `lineageInherit` main-line step (Issue #52 stage B). */
  sourceElementIds?: string[];
}

export interface PlannedArtifact {
  node: ArtifactNode;
  disposition: NodeDisposition;
  /** Present for an entry artifact with an inline value; absent for a produced one. */
  sourceInput?: ArtifactNode['sourceInput'];
}

/**
 * Why a node is not part of this run.
 *
 * `stale` is distinct from `not_reachable` on purpose. Both mean "this node did not run",
 * but only `stale` means "it did not run *because* its upstream is being recomputed, so
 * what it shows you is out of date". A `single`-scope re-run is entirely made of these, and
 * the canvas has to be able to say so rather than implying the node was pruned by a branch
 * decision or was never in scope.
 */
export type SkipReason = 'not_reachable' | 'pruned' | 'branch_not_selected' | 'stale' | 'relayed' | 'frozen';

export interface ExecutionPlan {
  /** Waves in execution order; nodes inside a wave may run in parallel. */
  waves: Array<{
    index: number;
    steps: PlannedStep[];
    artifacts: PlannedArtifact[];
  }>;
  /** Nodes excluded from this run, with the reason, for the canvas to explain itself. */
  skipped: Array<{ nodeId: string; reason: SkipReason }>;
  /**
   * In-scope steps whose required upstream is unavailable at plan time.
   *
   * The element-edge case (Issue #52 stage B R1) is what the interpreter fails a seeded start
   * node on so a single-node trial cannot "succeed" with zero items. Issue #68 adds the scalar
   * `required: true` port case through the same channel: `slot` is present only for that case
   * so the runtime can name the missing upstream product in the error.
   */
  missingUpstream: Array<{
    nodeId: string;
    sourceNodeId: string;
    /** Required scalar input slot with no upstream artifact (Issue #68 D1). */
    slot?: string;
  }>;
}

export interface PlanOptions {
  graph: GraphIR;
  blackboardContentHash: string;
  /**
   * The full blackboard snapshot, when available.
   *
   * When present, each step's blackboard hash is computed from it with
   * {@link computeReferencedBlackboardHash}: globally-injected non-secret params and assets
   * invalidate every step, while a sensitive secret's `version` invalidates only the steps that
   * explicitly reference that key. When absent, the precomputed `blackboardContentHash` is used
   * unchanged (the full-hash compatibility fallback).
   */
  blackboard?: BlackboardSnapshot;
  /** Artifacts already produced for this run, keyed by producing *artifact* node id. */
  artifactsByNode: ReadonlyMap<string, ArtifactEnvelope>;
  /**
   * Skill-declared config defaults, keyed by skill id. Supplied by the caller because
   * parsing `SKILL.md` is a Node-side concern that must not enter `packages/core`.
   */
  configDefaultsBySkill?: ReadonlyMap<string, Record<string, unknown>>;
  /**
   * Nodes to execute. Omitted means every entry artifact. When given, only these nodes
   * and their downstream subtree run — this is the "single node re-run / downstream
   * re-run" switch from the plan.
   */
  startNodeIds?: readonly string[];
  /**
   * How far past `startNodeIds` the plan reaches. Default `downstream`.
   *
   * Under `single` the reachable set is the seeds themselves, so their dependants fall
   * out of the plan and are reported as `not_reachable`: they are not stale because they
   * failed, they are stale because the step they read from is being recomputed. Re-running
   * them is a separate, separately-billed decision.
   */
  scope?: RerunScope;
  /**
   * `branch_select` outcome: only the named branch survives, its siblings are pruned.
   * `null` means no branch decision has been made yet.
   */
  selectedBranchNodeId?: string | null;
  /** Soft-steer instructions per node, folded into that node's `inputHash`. */
  revisionInstructionsByNode?: ReadonlyMap<string, readonly string[]>;
  /** Per-node loop iteration counters, already resolved by the caller. */
  loopIterationsByNode?: ReadonlyMap<string, number>;
  /** Trial slice applied when an element edge fans a list out (Issue #52 stage B). */
  trialScope?: TrialScope;
  /**
   * Retry seed: only these item keys execute; the rest are expected from the base run.
   *
   * Scoped to the nodes named by {@link startNodeIds} (review P1-3). A retry starts at the step
   * whose items failed; its *downstream* element steps must run every item — the successful ones
   * are served from the base run's cache — or a downstream step that the failed item blocked has
   * no artifacts at all and its aggregate fails for lack of input.
   */
  itemSeedKeys?: readonly string[];
  /** Frozen intermediate lists, keyed by the artifact node they replace. */
  frozenLists?: ReadonlyMap<string, ArtifactEnvelope>;
  /** Steps forced to execute (Issue #68 D1); their input hash folds {@link forcedRerunToken}. */
  forceExecuteNodeIds?: ReadonlySet<string>;
  /** Per-run cache namespace token for forced steps; omitted keeps existing hashes unchanged. */
  forcedRerunToken?: string;
}

/**
 * Record a required scalar input port that has no upstream artifact to read.
 *
 * The producer step (or the entry artifact when nothing produces it) is named so the runtime's
 * failure can tell the operator which upstream product is missing instead of handing the
 * container an empty `/workspace/input` (Issue #68 D1).
 */
function recordMissingRequiredPorts(
  graph: GraphIR,
  node: StepNode,
  upstreamBySlot: ReadonlyMap<string, ArtifactEnvelope[]>,
  missingUpstream: ExecutionPlan['missingUpstream'],
  excludeSlot?: string,
): void {
  for (const port of node.inputs) {
    if (port.required !== true) continue;
    if (excludeSlot !== undefined && port.slot === excludeSlot) continue;
    if ((upstreamBySlot.get(port.slot)?.length ?? 0) > 0) continue;
    const inbound = graph.edges.find(
      (edge) =>
        edge.target === node.id &&
        edge.direction === 'artifact_to_step' &&
        edge.slot === port.slot,
    );
    let sourceNodeId = node.id;
    if (inbound !== undefined) {
      const producer = graph.edges.find(
        (edge) =>
          edge.target === inbound.source &&
          edge.direction === 'step_to_artifact' &&
          edge.kind === 'data',
      )?.source;
      sourceNodeId = producer ?? inbound.source;
    }
    missingUpstream.push({ nodeId: node.id, sourceNodeId, slot: port.slot });
  }
}

function frozenMcpBinding(node: StepNode): unknown {
  // Issue #89: the server config version + referenced tool schema hash frozen onto the run's
  // graph snapshot (sourced from `runs.mcp_snapshot`) ride on this private node annotation. It
  // is absent on a draft, so passing it through only changes MCP graphs' hashes.
  return (node as StepNode & { mcpBinding?: unknown }).mcpBinding;
}

function collectStepBlackboardReferences(
  node: StepNode,
  effectiveConfig: Record<string, unknown>,
): { params: string[]; assets: string[] } {
  const params = new Set<string>();
  const assets = new Set<string>();
  const ingest = (text: string | undefined): void => {
    if (text === undefined) return;
    const refs = collectInterpolationReferences(text);
    for (const key of refs.params) params.add(key);
    for (const name of refs.assets) assets.add(name);
  };
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      ingest(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value as Record<string, unknown>)) walk(item);
    }
  };
  // Scan the *merged* effective config (skill-declared defaults folded in), matching what the
  // runtime actually interpolates. The old version scanned only `node.config`, so a secret
  // referenced solely by a skill default never invalidated this step's cache (Issue #33 P1-4).
  if (node.lightSpec !== undefined) {
    ingest(node.lightSpec.prompt);
    walk(node.lightSpec.transformConfig);
  }
  walk(effectiveConfig);
  if (node.skillRef?.variant?.skillMarkdown !== undefined) {
    ingest(node.skillRef.variant.skillMarkdown);
  }
  // Companion scripts are interpolated with the same `{{param}}` / `{{asset}}` tokens as the
  // body, so a secret they reference must invalidate this step's cache the same way (Issue #42).
  const variantScripts = node.skillRef?.variant?.scripts;
  if (variantScripts !== undefined) {
    for (const source of Object.values(variantScripts)) ingest(source);
  }
  return { params: [...params], assets: [...assets] };
}

/**
 * Build the plan.
 *
 * Reachability is the first filter: a run seeded at `startNodeIds` must not touch anything
 * outside that subtree, or "re-run this node" would silently re-run the whole graph.
 * Branch pruning is the second filter, applied only when a human has actually chosen.
 */
export function planExecution(options: PlanOptions): ExecutionPlan {
  const { graph } = options;
  const roots =
    options.startNodeIds && options.startNodeIds.length > 0
      ? options.startNodeIds
      : entryArtifactIds(graph);

  // `single` stops at the seeds. Their dependants are deliberately left out rather than
  // planned-and-cached: a step whose upstream is being recomputed must not be allowed to
  // report a cache hit against the input it no longer has. They are labelled `stale`
  // rather than `not_reachable` so the canvas can say "out of date" instead of "pruned".
  const downstream = collectDownstream(graph, roots);
  const reachable =
    options.scope === 'single'
      ? new Set(roots.filter((nodeId) => graph.nodes.some((node) => node.id === nodeId)))
      : downstream;
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));

  // Pruning is a node set, derived from the decision, for one reason: a `branch` edge runs
  // from the checkpoint to each candidate, so "everything reachable from the winner" would
  // walk straight back out along the loser's own branch edge and consider the loser shared.
  // Branch edges are therefore excluded from every reachability used here.
  //
  // A decision cuts what the losing candidate *leads to* that the winner does not: the
  // loser itself already ran — the human picked between two artifacts that both had to
  // exist first — so it stays planned, while its exclusive refinement subtree does not.
  const pruned = new Set<string>();
  /**
   * Candidates a decision rejected.
   *
   * They are excluded from every downstream step's *inputs* as well as from their exclusive
   * subtree. A rejected candidate still exists as an artifact — the human chose between two
   * that both had to be produced — but handing it to the join as if it were still in play is
   * exactly what `branch_select` was supposed to prevent.
   */
  const rejectedCandidateIds = new Set<string>();
  /**
   * Steps that come *after* a checkpoint owning a branch decision.
   *
   * The decision only governs what runs downstream of it. The checkpoint step itself
   * necessarily consumed every candidate — that is how the human had something to choose
   * between — so filtering its inputs would change its `inputHash` between the run that
   * asked and the resumed run that was told, and the picker would re-execute for no reason.
   */
  const downstreamOfCheckpoint = new Set<string>();
  if (options.selectedBranchNodeId) {
    const winner = options.selectedBranchNodeId;
    const winnerDownstream = collectDataDownstream(graph, [winner]);
    const checkpointIds = new Set<string>();
    for (const edge of graph.edges) {
      if (edge.kind !== 'branch') continue;
      checkpointIds.add(edge.source);
      if (edge.target === winner) continue;
      rejectedCandidateIds.add(edge.target);
      const loserDownstream = collectDataDownstream(graph, [edge.target]);
      for (const nodeId of loserDownstream) {
        if (nodeId === edge.target) continue;
        if (winnerDownstream.has(nodeId)) continue;
        pruned.add(nodeId);
      }
    }
    for (const checkpointId of checkpointIds) {
      for (const nodeId of collectDataDownstream(graph, [checkpointId])) {
        if (nodeId !== checkpointId) downstreamOfCheckpoint.add(nodeId);
      }
    }
  }

  // Frozen intermediate lists (Issue #52 stage B): a frozen artifact is seeded as if the
  // producer had already run, and the producing step is skipped so its upstream work is not
  // paid for again when a downstream trial reuses the frozen list.
  const artifactsByNode = new Map<string, ArtifactEnvelope>(options.artifactsByNode);
  const frozenProducerSteps = new Set<string>();
  for (const [key, artifact] of options.frozenLists ?? []) {
    let artifactNodeId = key;
    const addressed = byId.get(key);
    if (addressed !== undefined && isStepNode(addressed)) {
      const producedEdge = graph.edges.find(
        (edge) =>
          edge.source === key &&
          edge.direction === 'step_to_artifact' &&
          edge.kind === 'data',
      );
      if (producedEdge !== undefined) artifactNodeId = producedEdge.target;
    }
    artifactsByNode.set(artifactNodeId, { ...artifact, nodeId: artifactNodeId });
    const producerEdge = graph.edges.find(
      (edge) =>
        edge.target === artifactNodeId &&
        edge.direction === 'step_to_artifact' &&
        edge.kind === 'data',
    );
    if (producerEdge !== undefined) frozenProducerSteps.add(producerEdge.source);
  }

  const waves = computeWaves(graph);
  const plannedWaves: ExecutionPlan['waves'] = [];
  const skipped: ExecutionPlan['skipped'] = [];
  const missingUpstream: ExecutionPlan['missingUpstream'] = [];
  const forcedToken = (nodeId: string): string | undefined =>
    options.forceExecuteNodeIds?.has(nodeId) === true ? options.forcedRerunToken : undefined;

  for (const node of graph.nodes) {
    if (!reachable.has(node.id)) {
      // Reachable from the seeds but deliberately not run: `single` scope.
      skipped.push({
        nodeId: node.id,
        reason: downstream.has(node.id) ? 'stale' : 'not_reachable',
      });
    } else if (pruned.has(node.id)) {
      skipped.push({ nodeId: node.id, reason: 'branch_not_selected' });
    } else if (frozenProducerSteps.has(node.id)) {
      skipped.push({ nodeId: node.id, reason: 'frozen' });
    }
  }
  const skippedIds = new Set(skipped.map((entry) => entry.nodeId));

  for (const wave of waves) {
    const steps: PlannedStep[] = [];
    const artifacts: PlannedArtifact[] = [];

    for (const nodeId of wave.nodeIds) {
      if (skippedIds.has(nodeId)) continue;
      const node = byId.get(nodeId);
      if (node === undefined) continue;

      if (isArtifactNode(node)) {
        const fed = graph.edges.some(
          (edge) => edge.target === node.id && edge.direction === 'step_to_artifact',
        );
        artifacts.push({
          node,
          disposition: fed ? 'run' : 'source',
          ...(node.sourceInput === undefined ? {} : { sourceInput: node.sourceInput }),
        });
        continue;
      }

      const loopIteration = options.loopIterationsByNode?.get(nodeId) ?? 0;
      // A private variant's config defaults come from the skill it was derived from, since
      // that is the declaration the operator started editing.
      const skillId = node.skillRef?.variant?.baseSkillId ?? node.skillRef?.skillId;
      const defaults =
        (skillId === undefined ? undefined : options.configDefaultsBySkill?.get(skillId)) ?? {};
      const effectiveConfig = projectLegacyBrowserConfig(effectiveNodeConfig(node, defaults));

      // The per-step blackboard contribution: referenced-secret-scoped when the full snapshot
      // is available, otherwise the precomputed full hash (compatibility fallback).
      const blackboardContributionHash =
        options.blackboard === undefined
          ? options.blackboardContentHash
          : computeReferencedBlackboardHash(
              options.blackboard,
              collectStepBlackboardReferences(node, effectiveConfig),
            );

      const dropRejected = downstreamOfCheckpoint.has(nodeId);
      const elementEdge = elementSourceEdge(graph, nodeId);
      if (elementEdge !== undefined) {
        const resolved = resolveElementSourceArtifact(graph, elementEdge.source, artifactsByNode);
        // The source list may be produced later in this same run (a whole step upstream);
        // the interpreter rebuilds the plan once it lands, so emitting nothing now is right.
        // Record the unresolved source so a seeded start node can fail explicitly instead of
        // silently producing a zero-item run.
        if (resolved === undefined) {
          missingUpstream.push({ nodeId, sourceNodeId: elementEdge.source });
          continue;
        }
        const sourceItems = itemsOfArtifact(resolved.artifact);
        const scoped = applyTrialScope(sourceItems, options.trialScope);
        // The retry seed only narrows the step it was addressed at; see `itemSeedKeys`.
        const seededHere =
          options.itemSeedKeys !== undefined &&
          options.itemSeedKeys.length > 0 &&
          (options.startNodeIds === undefined ||
            options.startNodeIds.length === 0 ||
            options.startNodeIds.includes(nodeId));
        const selected = applyItemSeed(
          scoped.items,
          seededHere ? options.itemSeedKeys : undefined,
        );
        const truncated = scoped.truncated;
        const lineageId = deriveLineageId(graph, elementEdge.source);
        const variantHash = actualVariantHash(node);
        const sourceElementIds = sourceItems.map((item) => item.elementId);
        const rawBySlot = groupUpstreamByInputSlot(graph, nodeId, artifactsByNode);
        recordMissingRequiredPorts(graph, node, rawBySlot, missingUpstream, elementEdge.slot);
        for (const item of selected) {
          const upstreamBySlot = new Map<string, ArtifactEnvelope[]>();
          for (const [slot, slotArtifacts] of rawBySlot) {
            const kept = dropRejected
              ? slotArtifacts.filter((artifact) => !rejectedCandidateIds.has(artifact.nodeId))
              : slotArtifacts;
            if (kept.length > 0) upstreamBySlot.set(slot, kept);
          }
          upstreamBySlot.set(elementEdge.slot, [
            sliceArtifactToItem(resolved.artifact, item),
          ]);
          const upstreamArtifacts: ArtifactEnvelope[] = [];
          for (const slot of [...upstreamBySlot.keys()].sort()) {
            for (const artifact of upstreamBySlot.get(slot) ?? []) upstreamArtifacts.push(artifact);
          }
          const inputHash = computeInputHash({
            upstreamArtifactHashes: upstreamArtifacts.map((artifact) => artifact.inputHash),
            sourceIdentity: stepSourceIdentity(node),
            nodeConfig: effectiveConfig,
            blackboardContentHash: blackboardContributionHash,
            humanRevisionInstructions: options.revisionInstructionsByNode?.get(nodeId) ?? [],
            loopIteration,
            lineageId,
            itemKey: item.elementId,
            actualVariantHash: variantHash,
            forcedRerunToken: forcedToken(nodeId),
            modelBinding: node.models,
            mcpBinding: frozenMcpBinding(node),
          });
          const partial =
            truncated || upstreamArtifacts.some((artifact) => artifact.partial === true);
          steps.push({
            node,
            disposition: 'run',
            inputHash,
            upstreamBySlot,
            upstreamArtifacts,
            loopIteration,
            effectiveConfig,
            itemKey: item.elementId,
            lineageId,
            virtualNodeId: virtualNodeId(nodeId, item.elementId),
            element: item,
            ...(partial ? { partial: true } : {}),
            ...(graph.edges.some((edge) => edge.target === nodeId && edge.lineageInherit === true)
              ? { sourceElementIds }
              : {}),
          });
        }
        continue;
      }

      const rawBySlot = groupUpstreamByInputSlot(graph, nodeId, artifactsByNode);
      const upstreamBySlot = new Map<string, ArtifactEnvelope[]>();
      for (const [slot, slotArtifacts] of rawBySlot) {
        const kept = dropRejected
          ? slotArtifacts.filter((artifact) => !rejectedCandidateIds.has(artifact.nodeId))
          : slotArtifacts;
        // A slot that only ever received a rejected candidate is not "empty input": the
        // step must not run against a hole, so the whole slot disappears and the required-
        // port check upstream is what reports it.
        if (kept.length > 0) upstreamBySlot.set(slot, kept);
      }
      const upstreamArtifacts: ArtifactEnvelope[] = [];
      for (const slot of [...upstreamBySlot.keys()].sort()) {
        for (const artifact of upstreamBySlot.get(slot) ?? []) upstreamArtifacts.push(artifact);
      }
      recordMissingRequiredPorts(graph, node, upstreamBySlot, missingUpstream);

      const inputHash = computeInputHash({
        upstreamArtifactHashes: upstreamArtifacts.map((artifact) => artifact.inputHash),
        sourceIdentity: stepSourceIdentity(node),
        nodeConfig: effectiveConfig,
        blackboardContentHash: blackboardContributionHash,
        humanRevisionInstructions: options.revisionInstructionsByNode?.get(nodeId) ?? [],
        loopIteration,
        forcedRerunToken: forcedToken(nodeId),
        modelBinding: node.models,
        mcpBinding: frozenMcpBinding(node),
      });

      const partial = upstreamArtifacts.some((artifact) => artifact.partial === true);
      const lineageEdge = graph.edges.find(
        (edge) => edge.target === nodeId && edge.lineageInherit === true,
      );
      const lineageSource =
        lineageEdge === undefined
          ? undefined
          : resolveElementSourceArtifact(graph, lineageEdge.source, artifactsByNode);
      const sourceElementIds =
        lineageSource === undefined
          ? undefined
          : itemsOfArtifact(lineageSource.artifact).map((item) => item.elementId);
      steps.push({
        node,
        disposition: 'run',
        inputHash,
        upstreamBySlot,
        upstreamArtifacts,
        loopIteration,
        effectiveConfig,
        ...(partial ? { partial: true } : {}),
        ...(sourceElementIds === undefined ? {} : { sourceElementIds }),
      });
    }

    if (steps.length > 0 || artifacts.length > 0) {
      plannedWaves.push({ index: wave.index, steps, artifacts });
    }
  }

  return { waves: plannedWaves, skipped, missingUpstream };
}

/** Flatten a plan into execution order. Waves stay grouped for parallelism. */
export function planNodeIds(plan: ExecutionPlan): string[] {
  return plan.waves.flatMap((wave) => wave.steps.map((planned) => planned.node.id));
}

/** Every planned step, flattened, for callers that only need the executable half. */
export function plannedSteps(plan: ExecutionPlan): PlannedStep[] {
  return plan.waves.flatMap((wave) => wave.steps);
}

/**
 * Forward reachability over data edges only.
 *
 * `branch` edges are excluded because they run from a checkpoint back to the candidates it
 * chooses between: including them would make every candidate "downstream" of the winner and
 * defeat the whole point of a branch decision.
 */
export function collectDataDownstream(graph: GraphIR, roots: readonly string[]): Set<string> {
  const outgoing = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.kind !== 'data') continue;
    const list = outgoing.get(edge.source);
    if (list) list.push(edge.target);
    else outgoing.set(edge.source, [edge.target]);
  }
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    for (const target of outgoing.get(current) ?? []) {
      if (!seen.has(target)) queue.push(target);
    }
  }
  return seen;
}

/**
 * Nodes that must re-run when `changedNodeIds` change.
 *
 * The cache already handles "input unchanged → reuse", so this exists for the canvas: it
 * can grey out exactly the subtree that will be recomputed instead of guessing, and the
 * answer must match what the runner will actually do.
 */
export function affectedSubtree(graph: GraphIR, changedNodeIds: readonly string[]): Set<string> {
  return collectDownstream(graph, changedNodeIds);
}

/**
 * The step that must run in order to fill one artifact node.
 *
 * Used by "re-run this artifact": the operator points at the card they are unhappy with,
 * and the work to redo is the step that wrote it.
 */
export function producerStepOf(graph: GraphIR, artifactId: string): StepNode | undefined {
  const edge = graph.edges.find(
    (candidate) => candidate.target === artifactId && candidate.direction === 'step_to_artifact',
  );
  if (edge === undefined) return undefined;
  const node = graph.nodes.find((candidate) => candidate.id === edge.source);
  return node !== undefined && isStepNode(node) ? node : undefined;
}
