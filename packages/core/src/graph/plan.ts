import type { ArtifactEnvelope, GraphIR, SkillNode } from '../contracts/graph.js';
import { computeInputHash, groupUpstreamByInputSlot } from './input-hash.js';
import { collectDownstream, collectDownstreamSkippingEdges, computeWaves } from './topology.js';

/**
 * Turning a graph into an executable plan.
 *
 * A plan is a value, not a side effect: the runner walks it, and the durable layer
 * turns each step into a memoized Inngest step. Keeping planning pure means the same
 * plan is reproducible on replay, which is what makes step IDs stable.
 */

export type NodeDisposition =
  /** Nothing changed since the cached artifact; reuse it without running. */
  | 'cached'
  /** Run because this node or something upstream of it changed. */
  | 'run'
  /** Reached by a `branch` edge that lost the human's `branch_select`. */
  | 'pruned';

export interface PlannedNode {
  node: SkillNode;
  disposition: NodeDisposition;
  /** Empty when `disposition === 'pruned'`. */
  inputHash: string;
  /** Upstream artifacts grouped by `edge.inputSlot`, as the workspace contract expects. */
  upstreamBySlot: Map<string, ArtifactEnvelope[]>;
  /** Upstream artifacts in a stable order, for `inputHash` and the callback envelope. */
  upstreamArtifacts: ArtifactEnvelope[];
  /** Which loop iteration this execution belongs to; 0 outside any loop. */
  loopIteration: number;
}

export interface ExecutionPlan {
  /** Waves in execution order; nodes inside a wave may run in parallel. */
  waves: Array<{ index: number; nodes: PlannedNode[] }>;
  /** Nodes excluded from this run, with the reason, for the canvas to explain itself. */
  skipped: Array<{ nodeId: string; reason: 'not_reachable' | 'pruned' | 'branch_not_selected' }>;
}

export interface PlanOptions {
  graph: GraphIR;
  blackboardContentHash: string;
  /** Artifacts already produced for this run, keyed by producing node id. */
  artifactsByNode: ReadonlyMap<string, ArtifactEnvelope>;
  /**
   * Cache lookup: given an `inputHash`, return the previously produced artifact or
   * null. Supplied by the caller so planning stays pure.
   */
  lookupCached?: (inputHash: string) => ArtifactEnvelope | null | undefined;
  /**
   * Nodes to execute. Omitted means every entry node. When given, only these nodes
   * and their downstream subtree run — this is the "single node re-run / downstream
   * re-run" switch from the plan.
   */
  startNodeIds?: readonly string[];
  /**
   * `branch_select` outcome: only the named branch survives, its siblings are pruned.
   * `null` means no branch decision has been made yet.
   */
  selectedBranchNodeId?: string | null;
  /** Soft-steer instructions per node, folded into that node's `inputHash`. */
  revisionInstructionsByNode?: ReadonlyMap<string, readonly string[]>;
  /** Per-node loop iteration counters, already resolved by the caller. */
  loopIterationsByNode?: ReadonlyMap<string, number>;
}

/**
 * Build the plan.
 *
 * Reachability is the first filter: a run seeded at `startNodeIds` must not touch
 * anything outside that subtree, or "re-run this node" would silently re-run the
 * whole graph. Branch pruning is the second filter, applied only when a human has
 * actually chosen.
 */
export function planExecution(options: PlanOptions): ExecutionPlan {
  const { graph } = options;
  const roots = options.startNodeIds && options.startNodeIds.length > 0
    ? options.startNodeIds
    : graph.entryNodeIds;

  const reachable = collectDownstream(graph, roots);
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));

  // Pruning is expressed as edges, not as a node blacklist, so that a shared fan-in
  // node survives on the winning side.
  //
  // A `branch` edge runs from the fork point to one candidate, so the losing
  // candidates are the `branch` edges' *targets* other than the selection. Cutting
  // their outgoing edges — and the `branch` edge that feeds them — leaves the fork
  // and everything downstream of it intact.
  const removedEdges = new Set<string>();
  if (options.selectedBranchNodeId) {
    for (const edge of graph.edges) {
      if (edge.kind !== 'branch') continue;
      if (edge.target === options.selectedBranchNodeId) continue;
      removedEdges.add(edge.id);
      for (const outgoing of graph.edges) {
        if (outgoing.source === edge.target) removedEdges.add(outgoing.id);
      }
    }
  }

  const pruned = new Set<string>();
  if (removedEdges.size > 0) {
    const stillReachable = collectDownstreamSkippingEdges(graph, roots, removedEdges);
    for (const node of graph.nodes) {
      // Roots are never pruned: the run was seeded at them.
      if (!stillReachable.has(node.id) && !roots.includes(node.id)) pruned.add(node.id);
    }
  }

  const waves = computeWaves(graph);
  const plannedWaves: ExecutionPlan['waves'] = [];
  const skipped: ExecutionPlan['skipped'] = [];

  for (const node of graph.nodes) {
    if (!reachable.has(node.id)) {
      skipped.push({ nodeId: node.id, reason: 'not_reachable' });
    } else if (pruned.has(node.id)) {
      skipped.push({ nodeId: node.id, reason: 'branch_not_selected' });
    }
  }
  const skippedIds = new Set(skipped.map((entry) => entry.nodeId));

  for (const wave of waves) {
    const planned: PlannedNode[] = [];
    for (const nodeId of wave.nodeIds) {
      if (skippedIds.has(nodeId)) continue;
      const node = nodeById.get(nodeId);
      if (node === undefined) continue;

      const upstreamBySlot = groupUpstreamByInputSlot(graph, nodeId, options.artifactsByNode);
      const upstreamArtifacts: ArtifactEnvelope[] = [];
      for (const slot of [...upstreamBySlot.keys()].sort()) {
        for (const artifact of upstreamBySlot.get(slot) ?? []) upstreamArtifacts.push(artifact);
      }

      const loopIteration = options.loopIterationsByNode?.get(nodeId) ?? 0;
      const inputHash = computeInputHash({
        upstreamArtifactHashes: upstreamArtifacts.map((artifact) => artifact.inputHash),
        skillId: node.skillId,
        skillVersion: node.skillVersion,
        nodeConfig: node.config,
        blackboardContentHash: options.blackboardContentHash,
        humanRevisionInstructions: options.revisionInstructionsByNode?.get(nodeId) ?? [],
        loopIteration,
      });

      const cached = options.lookupCached?.(inputHash);
      planned.push({
        node,
        disposition: cached ? 'cached' : 'run',
        inputHash,
        upstreamBySlot,
        upstreamArtifacts,
        loopIteration,
      });
    }
    if (planned.length > 0) plannedWaves.push({ index: wave.index, nodes: planned });
  }

  return { waves: plannedWaves, skipped };
}

/** Flatten a plan into execution order. Waves stay grouped for parallelism. */
export function planNodeIds(plan: ExecutionPlan): string[] {
  return plan.waves.flatMap((wave) => wave.nodes.map((planned) => planned.node.id));
}

/**
 * Nodes that must re-run when `changedNodeIds` change.
 *
 * The cache already handles "input unchanged → reuse", so this exists for the
 * canvas: it can grey out exactly the subtree that will be recomputed instead of
 * guessing, and the answer must match what the runner will actually do.
 */
export function affectedSubtree(graph: GraphIR, changedNodeIds: readonly string[]): Set<string> {
  return collectDownstream(graph, changedNodeIds);
}
