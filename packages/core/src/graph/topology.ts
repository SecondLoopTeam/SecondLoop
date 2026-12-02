import type { GraphIR, SkillNode } from '../contracts/graph.js';

/**
 * Graph validation and wave computation.
 *
 * Everything here is pure and deterministic: the same graph always yields the same
 * waves in the same order. That is the precondition for Inngest step IDs to be
 * stable across replays — a plan that re-ordered itself on replay would re-execute
 * work that was already memoized.
 */

export type GraphIssueCode =
  | 'duplicate_node_id'
  | 'duplicate_edge_id'
  | 'unknown_node_reference'
  | 'self_loop_edge'
  | 'unknown_entry_node'
  | 'missing_entry_nodes'
  | 'loop_edge_without_iteration_ceiling'
  | 'loop_iteration_ceiling_exceeded'
  | 'unbounded_cycle'
  | 'invalid_budget';

export interface GraphIssue {
  code: GraphIssueCode;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

/** The plan's hard ceiling on quality-loop iterations, whatever an edge declares. */
export const MAX_LOOP_ITERATIONS = 20;

/** Default applied when a `loop` edge omits `maxIterations`. */
export const DEFAULT_LOOP_ITERATIONS = 20;

export function validateGraph(graph: GraphIR): GraphIssue[] {
  const issues: GraphIssue[] = [];
  const nodeById = new Map<string, SkillNode>();

  for (const node of graph.nodes) {
    if (nodeById.has(node.id)) {
      issues.push({
        code: 'duplicate_node_id',
        message: `node id "${node.id}" is declared more than once`,
        nodeId: node.id,
      });
      continue;
    }
    nodeById.set(node.id, node);
  }

  const edgeIds = new Set<string>();
  for (const edge of graph.edges) {
    if (edgeIds.has(edge.id)) {
      issues.push({
        code: 'duplicate_edge_id',
        message: `edge id "${edge.id}" is declared more than once`,
        edgeId: edge.id,
      });
    }
    edgeIds.add(edge.id);

    if (!nodeById.has(edge.source)) {
      issues.push({
        code: 'unknown_node_reference',
        message: `edge "${edge.id}" sources missing node "${edge.source}"`,
        edgeId: edge.id,
      });
    }
    if (!nodeById.has(edge.target)) {
      issues.push({
        code: 'unknown_node_reference',
        message: `edge "${edge.id}" targets missing node "${edge.target}"`,
        edgeId: edge.id,
      });
    }
    if (edge.source === edge.target) {
      issues.push({
        code: 'self_loop_edge',
        message: `edge "${edge.id}" loops "${edge.source}" onto itself`,
        edgeId: edge.id,
      });
    }

    if (edge.kind === 'loop') {
      if (edge.maxIterations === undefined) {
        // The plan allows omitting it (default 20), but an explicit ceiling above
        // the hard limit is a graph-authoring bug, not a runtime condition.
        continue;
      }
      if (edge.maxIterations < 1) {
        issues.push({
          code: 'loop_edge_without_iteration_ceiling',
          message: `loop edge "${edge.id}" has maxIterations ${edge.maxIterations}; must be >= 1`,
          edgeId: edge.id,
        });
      } else if (edge.maxIterations > MAX_LOOP_ITERATIONS) {
        issues.push({
          code: 'loop_iteration_ceiling_exceeded',
          message: `loop edge "${edge.id}" declares maxIterations ${edge.maxIterations}; the hard ceiling is ${MAX_LOOP_ITERATIONS}`,
          edgeId: edge.id,
        });
      }
    }
  }

  if (graph.entryNodeIds.length === 0 && graph.nodes.length > 0) {
    issues.push({ code: 'missing_entry_nodes', message: 'graph has nodes but no entryNodeIds' });
  }
  for (const entryNodeId of graph.entryNodeIds) {
    if (!nodeById.has(entryNodeId)) {
      issues.push({
        code: 'unknown_entry_node',
        message: `entryNodeIds references missing node "${entryNodeId}"`,
        nodeId: entryNodeId,
      });
    }
  }

  for (const node of graph.nodes) {
    if (node.budget.maxSteps < 1 || node.budget.timeoutSec < 1 || node.budget.maxTokens < 0) {
      issues.push({
        code: 'invalid_budget',
        message: `node "${node.id}" has an invalid budget`,
        nodeId: node.id,
      });
    }
  }

  for (const cycle of findUnboundedCycles(graph)) {
    issues.push({
      code: 'unbounded_cycle',
      message: `nodes ${cycle.join(' -> ')} form a cycle with no loop edge, so it could never terminate`,
    });
  }

  return issues;
}

/** Throwing wrapper for callers that treat any issue as fatal. */
export function assertValidGraph(graph: GraphIR): void {
  const issues = validateGraph(graph);
  if (issues.length === 0) return;
  const detail = issues.map((issue) => `${issue.code}: ${issue.message}`).join('; ');
  throw new GraphValidationError(issues, `invalid graph: ${detail}`);
}

export class GraphValidationError extends Error {
  readonly issues: GraphIssue[];

  constructor(issues: GraphIssue[], message: string) {
    super(message);
    this.name = 'GraphValidationError';
    this.issues = issues;
  }
}

/**
 * Edges that express a *must-finish-before* dependency.
 *
 * `loop` is a bounded back-edge, so it never constrains forward order. `branch` is
 * the fork-to-candidate marker the human chooses between: candidates are alternatives
 * at the same depth, not successors of the fork point, so ordering by it would both
 * invert the layering and create false cycles.
 */
export function isSequencingEdge(edge: GraphIR['edges'][number]): boolean {
  return edge.kind === 'data' || edge.kind === 'prune';
}

export interface ExecutionWave {
  index: number;
  /** Sorted, so the wave order never depends on declaration order. */
  nodeIds: string[];
}

/**
 * Kahn layering over sequencing edges.
 *
 * Nodes in one wave have no dependency between them, so they may run in parallel.
 * A node only enters a wave once every sequencing predecessor has been placed,
 * which is what makes "parallel 2-branch fan-out then a fan-in node" behave as the
 * acceptance criteria describe.
 */
export function computeWaves(graph: GraphIR): ExecutionWave[] {
  const indegree = new Map<string, number>();
  const successors = new Map<string, string[]>();

  for (const node of graph.nodes) {
    indegree.set(node.id, 0);
    successors.set(node.id, []);
  }

  for (const edge of graph.edges) {
    if (!isSequencingEdge(edge)) continue;
    if (!indegree.has(edge.target) || !indegree.has(edge.source)) continue;
    // A duplicate edge between the same pair must not inflate the indegree, or the
    // target would never reach zero.
    const list = successors.get(edge.source);
    if (list === undefined || list.includes(edge.target)) continue;
    list.push(edge.target);
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
  }

  for (const list of successors.values()) list.sort();

  const waves: ExecutionWave[] = [];
  let frontier = [...indegree.entries()]
    .filter(([, degree]) => degree === 0)
    .map(([nodeId]) => nodeId)
    .sort();

  while (frontier.length > 0) {
    waves.push({ index: waves.length, nodeIds: frontier });
    const next: string[] = [];
    for (const nodeId of frontier) {
      for (const target of successors.get(nodeId) ?? []) {
        const remaining = (indegree.get(target) ?? 0) - 1;
        indegree.set(target, remaining);
        if (remaining === 0) next.push(target);
      }
    }
    frontier = next.sort();
  }

  return waves;
}

/** Every node reachable from `roots` by following edges forward. Includes the roots. */
export function collectDownstream(graph: GraphIR, roots: readonly string[]): Set<string> {
  return collectDownstreamSkippingEdges(graph, roots, new Set());
}

/**
 * Reachability with certain edges treated as absent.
 *
 * Branch pruning needs this: removing a branch's *edge* asks "what is still
 * reachable", which correctly keeps a fan-in node that the surviving branch still
 * feeds, while dropping nodes only the discarded branch could reach.
 */
export function collectDownstreamSkippingEdges(
  graph: GraphIR,
  roots: readonly string[],
  removedEdgeIds: ReadonlySet<string>,
): Set<string> {
  const outgoing = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (removedEdgeIds.has(edge.id)) continue;
    const list = outgoing.get(edge.source);
    if (list) list.push(edge.target);
    else outgoing.set(edge.source, [edge.target]);
  }

  const reached = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined || reached.has(current)) continue;
    reached.add(current);
    for (const target of outgoing.get(current) ?? []) {
      if (!reached.has(target)) queue.push(target);
    }
  }
  return reached;
}

/** Strongly connected components, used only to find cycles that no loop edge bounds. */
function findStronglyConnected(graph: GraphIR): string[][] {
  const outgoing = new Map<string, string[]>();
  for (const node of graph.nodes) outgoing.set(node.id, []);
  for (const edge of graph.edges) {
    if (!isSequencingEdge(edge)) continue;
    outgoing.get(edge.source)?.push(edge.target);
  }

  let counter = 0;
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];

  // Iterative Tarjan: a deep graph must not overflow the call stack on workerd.
  for (const root of [...outgoing.keys()].sort()) {
    if (index.has(root)) continue;
    const work: Array<{ nodeId: string; childIndex: number }> = [{ nodeId: root, childIndex: 0 }];

    while (work.length > 0) {
      const frame = work[work.length - 1];
      if (frame === undefined) break;

      if (frame.childIndex === 0) {
        index.set(frame.nodeId, counter);
        lowlink.set(frame.nodeId, counter);
        counter += 1;
        stack.push(frame.nodeId);
        onStack.add(frame.nodeId);
      }

      const children = outgoing.get(frame.nodeId) ?? [];
      if (frame.childIndex < children.length) {
        const child = children[frame.childIndex];
        frame.childIndex += 1;
        if (child === undefined) continue;
        if (!index.has(child)) {
          work.push({ nodeId: child, childIndex: 0 });
        } else if (onStack.has(child)) {
          lowlink.set(
            frame.nodeId,
            Math.min(lowlink.get(frame.nodeId) ?? 0, index.get(child) ?? 0),
          );
        }
        continue;
      }

      work.pop();
      const parent = work[work.length - 1];
      if (parent !== undefined) {
        lowlink.set(
          parent.nodeId,
          Math.min(lowlink.get(parent.nodeId) ?? 0, lowlink.get(frame.nodeId) ?? 0),
        );
      }

      if (lowlink.get(frame.nodeId) === index.get(frame.nodeId)) {
        const component: string[] = [];
        for (;;) {
          const popped = stack.pop();
          if (popped === undefined) break;
          onStack.delete(popped);
          component.push(popped);
          if (popped === frame.nodeId) break;
        }
        components.push(component.sort());
      }
    }
  }

  return components;
}

function findUnboundedCycles(graph: GraphIR): string[][] {
  return findStronglyConnected(graph).filter((component) => component.length > 1);
}
