import type {
  ArtifactNode,
  BipartiteEdge,
  DataTypeSpec,
  GraphIR,
  GraphNode,
  NodeBudget,
  PortSpec,
  StepNode,
} from '../contracts/graph.js';
import type { TypeDiagnostic, TypeMatchState } from '../contracts/mutation.js';
import { compareDataTypes, elementTypeOf, worstState } from './data-type.js';

/**
 * Structural validation of the bipartite graph, plus the two derived facts the canvas and
 * the planner both need: which artifacts are entry materials, and how the steps layer.
 *
 * Everything here is pure and deterministic. Waves in particular must be stable across
 * replays, because Inngest step ids are derived from execution order: a plan that
 * re-ordered itself on replay would re-execute work that was already memoized.
 */

export type GraphIssueCode =
  | 'duplicate_node_id'
  | 'duplicate_edge_id'
  | 'unknown_node_reference'
  | 'self_loop_edge'
  | 'non_bipartite_edge'
  | 'unknown_slot'
  | 'direction_mismatch'
  | 'missing_entry_artifacts'
  | 'orphan_step'
  | 'duplicate_port_slot'
  | 'invalid_port_slot'
  | 'loop_edge_without_iteration_ceiling'
  | 'unbounded_cycle'
  | 'invalid_budget'
  | 'light_step_without_spec'
  | 'skill_step_without_ref'
  | 'mcp_step_without_binding'
  | 'mcp_step_invalid_arguments'
  | 'mcp_step_invalid_no_cache'
  | 'mcp_step_config_duplicate'
  | 'step_without_output_contract'
  | 'element_fanout_requires_list_source'
  | 'mixed_lineage_element_inputs';

export interface GraphIssue {
  code: GraphIssueCode;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

/** Default per-step budget: no artificial limits; the underlying model/harness decides. */
export const DEFAULT_STEP_BUDGET: NodeBudget = {};

export function isArtifactNode(node: GraphNode): node is ArtifactNode {
  return node.nodeType === 'artifact';
}

export function isStepNode(node: GraphNode): node is StepNode {
  return node.nodeType === 'step';
}

export function nodeById(graph: GraphIR, nodeId: string): GraphNode | undefined {
  return graph.nodes.find((node) => node.id === nodeId);
}

/** Ports a step declares on the side the edge is bound to. */
export function portsOf(step: StepNode, side: 'inputs' | 'outputs'): PortSpec[] {
  return side === 'inputs' ? step.inputs : step.outputs;
}

/**
 * Entry artifacts: the ones with no incoming edge.
 *
 * Derived rather than stored. A stored `entryNodeIds` could disagree with the edges it
 * claims to describe, and the disagreement would only show up as a run that silently
 * skipped an input.
 */
export function entryArtifactIds(graph: GraphIR): string[] {
  const fed = new Set(graph.edges.map((edge) => edge.target));
  return graph.nodes
    .filter((node): node is ArtifactNode => isArtifactNode(node) && !fed.has(node.id))
    .map((node) => node.id)
    .sort();
}

/** Every artifact node that is explicitly marked as a deliverable. */
export function deliverableIds(graph: GraphIR): string[] {
  return graph.nodes
    .filter((node): node is ArtifactNode => isArtifactNode(node) && node.deliverable === true)
    .map((node) => node.id)
    .sort();
}

/**
 * Structural validation: the invariants that make a graph *well formed*, independent of
 * whether its types line up. Type mismatches are reported separately by
 * `validateTypes`, because they carry a three-state severity the canvas renders
 * differently from a broken reference.
 */
export function validateGraph(graph: GraphIR): GraphIssue[] {
  const issues: GraphIssue[] = [];
  const byId = new Map<string, GraphNode>();

  for (const node of graph.nodes) {
    if (byId.has(node.id)) {
      issues.push({
        code: 'duplicate_node_id',
        message: `node id "${node.id}" is declared more than once`,
        nodeId: node.id,
      });
      continue;
    }
    byId.set(node.id, node);
  }

  for (const node of graph.nodes) {
    if (isStepNode(node)) issues.push(...validateStepNode(node));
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

    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    if (source === undefined) {
      issues.push({
        code: 'unknown_node_reference',
        message: `edge "${edge.id}" sources missing node "${edge.source}"`,
        edgeId: edge.id,
      });
    }
    if (target === undefined) {
      issues.push({
        code: 'unknown_node_reference',
        message: `edge "${edge.id}" targets missing node "${edge.target}"`,
        edgeId: edge.id,
      });
    }
    if (source === undefined || target === undefined) continue;

    if (edge.source === edge.target) {
      issues.push({
        code: 'self_loop_edge',
        message: `edge "${edge.id}" loops "${edge.source}" onto itself`,
        edgeId: edge.id,
      });
      continue;
    }

    issues.push(...validateEdgeBipartite(edge, source, target));
    issues.push(...validateElementFanout(edge, source));

    if (edge.kind === 'loop' && edge.maxIterations !== undefined) {
      if (edge.maxIterations < 1) {
        issues.push({
          code: 'loop_edge_without_iteration_ceiling',
          message: `loop edge "${edge.id}" has maxIterations ${edge.maxIterations}; must be >= 1`,
          edgeId: edge.id,
        });
      }
    }
  }

  issues.push(...validateMixedLineageElementInputs(graph, byId));

  if (graph.nodes.length > 0 && entryArtifactIds(graph).length === 0) {
    issues.push({
      code: 'missing_entry_artifacts',
      message: '图中没有任何带上游输入的产物节点，因此无法开始运行',
    });
  }

  // A step with no inputs at all can never be fed; it is a graph-authoring mistake rather
  // than an exotic-but-valid shape, and it would otherwise fail at run time with an empty
  // workspace.
  for (const node of graph.nodes) {
    if (!isStepNode(node) || node.inputs.length > 0) continue;
    const fed = graph.edges.some((edge) => edge.target === node.id);
    if (!fed) {
      issues.push({
        code: 'orphan_step',
        message: `步骤「${node.id}」既没有输入端口，也没有入边`,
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

function validateStepNode(node: StepNode): GraphIssue[] {
  const issues: GraphIssue[] = [];

  for (const side of ['inputs', 'outputs'] as const) {
    const seen = new Set<string>();
    for (const port of portsOf(node, side)) {
      if (!isSafeSlot(port.slot)) {
        issues.push({
          code: 'invalid_port_slot',
          message: `step "${node.id}" declares ${side} slot ${JSON.stringify(port.slot)}; a slot must be a single path-safe segment`,
          nodeId: node.id,
        });
      }
      if (seen.has(port.slot)) {
        issues.push({
          code: 'duplicate_port_slot',
          message: `step "${node.id}" declares ${side} slot "${port.slot}" more than once`,
          nodeId: node.id,
        });
      }
      seen.add(port.slot);
    }
  }

  if (node.kind === 'light' && node.lightSpec === undefined) {
    issues.push({
      code: 'light_step_without_spec',
      message: `light step "${node.id}" has no lightSpec, so there is nothing to execute`,
      nodeId: node.id,
    });
  }
  if (node.kind === 'skill' && node.skillRef === undefined) {
    issues.push({
      code: 'skill_step_without_ref',
      message: `step "${node.id}" has kind "skill" but no skillRef`,
      nodeId: node.id,
    });
  }
  if (node.kind === 'mcp') {
    const binding = node.mcp;
    if (
      binding === undefined ||
      typeof binding.serverId !== 'string' ||
      binding.serverId.trim() === '' ||
      typeof binding.toolName !== 'string' ||
      binding.toolName.trim() === ''
    ) {
      issues.push({
        code: 'mcp_step_without_binding',
        message: `MCP 步骤「${node.label || node.id}」缺少目标服务器或工具，请重新选择 MCP 工具`,
        nodeId: node.id,
      });
    } else {
      if (
        binding.arguments === null ||
        typeof binding.arguments !== 'object' ||
        Array.isArray(binding.arguments)
      ) {
        issues.push({
          code: 'mcp_step_invalid_arguments',
          message: `MCP 步骤「${node.label || node.id}」的参数必须是一个对象（键值映射）`,
          nodeId: node.id,
        });
      }
      if (binding.noCache !== undefined && typeof binding.noCache !== 'boolean') {
        issues.push({
          code: 'mcp_step_invalid_no_cache',
          message: `MCP 步骤「${node.label || node.id}」的「跳过缓存」开关取值必须是布尔值`,
          nodeId: node.id,
        });
      }
    }
  }
  // The single canonical home is `StepNode.mcp`; a `config.mcp` double-write would be a second,
  // silently ignored source of truth (and could leak a server URL into a prompt).
  if (
    typeof node.config === 'object' &&
    node.config !== null &&
    Object.prototype.hasOwnProperty.call(node.config, 'mcp')
  ) {
    issues.push({
      code: 'mcp_step_config_duplicate',
      message: `step "${node.id}" must not write mcp into config; use the top-level mcp field`,
      nodeId: node.id,
    });
  }
  // A step is a skill, and a skill must declare what it produces. Without an output port the
  // node can never fill an artifact, so the graph has nothing to wire it to and the run
  // either prunes it or fails at the checkpoint — both long after the edit looked valid.
  if (node.outputs.length === 0) {
    issues.push({
      code: 'step_without_output_contract',
      message: `step "${node.id}" declares no output port, so it produces no artifact`,
      nodeId: node.id,
    });
  }
  if (
    node.budget?.maxTokens !== undefined &&
    (!Number.isFinite(node.budget.maxTokens) || node.budget.maxTokens < 0)
  ) {
    issues.push({
      code: 'invalid_budget',
      message: `step "${node.id}" has an invalid budget`,
      nodeId: node.id,
    });
  }

  return issues;
}

/**
 * The strict bipartite rule, plus the direction/slot agreement that makes `slot` mean one
 * unambiguous thing.
 *
 * `loop` edges point from the checking step back at the artifact to regenerate, so they
 * are `step_to_artifact` like any other step output. `prune` and `branch` are structural
 * markers that always accompany data flow, so they follow the same rule as `data`.
 */
function validateEdgeBipartite(
  edge: BipartiteEdge,
  source: GraphNode,
  target: GraphNode,
): GraphIssue[] {
  const issues: GraphIssue[] = [];

  const sourceIsArtifact = isArtifactNode(source);
  const targetIsArtifact = isArtifactNode(target);
  if (sourceIsArtifact === targetIsArtifact) {
    issues.push({
      code: 'non_bipartite_edge',
      message: `edge "${edge.id}" connects ${source.nodeType} to ${target.nodeType}; edges must run between an artifact and a step`,
      edgeId: edge.id,
    });
    return issues;
  }

  const expected: BipartiteEdge['direction'] = sourceIsArtifact
    ? 'artifact_to_step'
    : 'step_to_artifact';
  if (edge.direction !== expected) {
    issues.push({
      code: 'direction_mismatch',
      message: `edge "${edge.id}" declares direction "${edge.direction}" but runs ${source.nodeType} -> ${target.nodeType}`,
      edgeId: edge.id,
    });
  }

  // The slot must name a port on the *receiving* step: the target for an
  // artifact_to_step edge, the source for a step_to_artifact one. Checking the wrong side
  // would accept an edge into a slot that never receives anything.
  const step = sourceIsArtifact ? (target as StepNode) : (source as StepNode);
  const ports = sourceIsArtifact ? step.inputs : step.outputs;
  if (!ports.some((port) => port.slot === edge.slot)) {
    issues.push({
      code: 'unknown_slot',
      message: `edge "${edge.id}" binds slot "${edge.slot}", which step "${step.id}" does not declare as an ${sourceIsArtifact ? 'input' : 'output'}`,
      edgeId: edge.id,
    });
  }

  return issues;
}

function isSafeSlot(slot: string): boolean {
  if (slot === '' || slot === '.' || slot === '..') return false;
  return !/[/\\]/.test(slot) && !slot.includes('\0');
}

/**
 * An `element`-fanout edge must originate at a *list* artifact (Issue #52 stage B): the
 * whole point is to feed each element of a list to a per-item consumer. A `whole` edge (or
 * an omitted `fanout`) is the old semantics and is never checked here.
 */
function validateElementFanout(edge: BipartiteEdge, source: GraphNode): GraphIssue[] {
  if (edge.fanout !== 'element') return [];
  if (isArtifactNode(source) && source.dataType.cardinality === 'list') return [];
  return [
    {
      code: 'element_fanout_requires_list_source',
      message: `edge "${edge.id}" 声明 fanout=element，但源产物「${source.id}」不是列表（按元素展开要求源 cardinality=list）`,
      edgeId: edge.id,
    },
  ];
}

/**
 * A step must not be fed per-element from two different sources (Issue #52 stage B).
 *
 * The runtime keeps one current item per lineage; two element inputs from different source
 * artifacts have no shared iteration to align on, so the pairing would be ambiguous. "Same
 * source artifact, multiple slots" is fine — that is still one lineage. The actual
 * `lineageId` is derived at runtime and never stored on the graph, so the source artifact id
 * is the pure, canvas-safe proxy for a lineage here.
 */
function validateMixedLineageElementInputs(
  graph: GraphIR,
  byId: ReadonlyMap<string, GraphNode>,
): GraphIssue[] {
  const sourcesByStep = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    if (edge.fanout !== 'element') continue;
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    if (source === undefined || target === undefined) continue;
    if (!isArtifactNode(source) || !isStepNode(target)) continue;
    let sources = sourcesByStep.get(target.id);
    if (sources === undefined) {
      sources = new Set<string>();
      sourcesByStep.set(target.id, sources);
    }
    sources.add(source.id);
  }

  const issues: GraphIssue[] = [];
  for (const [stepId, sources] of [...sourcesByStep.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (sources.size <= 1) continue;
    issues.push({
      code: 'mixed_lineage_element_inputs',
      message: `step "${stepId}" 有多个按元素展开的输入来自不同来源产物（${[...sources].sort().join('、')}），无法确定同源逐项对应关系`,
      nodeId: stepId,
    });
  }
  return issues;
}

/**
 * Type validation over every edge, with the three-state severity.
 *
 * A single artifact node feeding several steps is checked once per edge: two consumers
 * may declare different required fields, and only one of them may be unsatisfied.
 */
export function validateTypes(graph: GraphIR): TypeDiagnostic[] {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const diagnostics: TypeDiagnostic[] = [];

  for (const edge of graph.edges) {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    if (source === undefined || target === undefined) continue;
    if (isArtifactNode(source) === isArtifactNode(target)) continue;

    const artifact = (isArtifactNode(source) ? source : target) as ArtifactNode;
    const step = (isArtifactNode(source) ? target : source) as StepNode;
    const ports = isArtifactNode(source) ? step.inputs : step.outputs;
    const port = ports.find((candidate) => candidate.slot === edge.slot);
    if (port === undefined) {
      // A missing slot is a structural problem already reported by `validateGraph`;
      // repeating it here as a type diagnostic would double-count it in the canvas.
      continue;
    }

    const compared =
      edge.fanout === 'element'
        ? compareDataTypes(elementTypeOf(artifact.dataType), elementTypeOf(port.dataType))
        : compareDataTypes(artifact.dataType, port.dataType);
    for (const diagnostic of compared.diagnostics) {
      diagnostics.push({
        ...diagnostic,
        edgeId: edge.id,
        ...(isArtifactNode(source) ? {} : { nodeId: step.id }),
      });
    }
  }

  return diagnostics;
}

/** The worst type state among the edges touching one node. */
export function nodeTypeState(graph: GraphIR, nodeId: string): TypeMatchState {
  const diagnostics = validateTypes(graph).filter(
    (diagnostic) =>
      diagnostic.nodeId === nodeId ||
      graph.edges.some(
        (edge) => edge.id === diagnostic.edgeId && (edge.source === nodeId || edge.target === nodeId),
      ),
  );
  return worstState(diagnostics.map((diagnostic) => diagnostic.state));
}

/**
 * Whether a run may start.
 *
 * Only `incompatible` blocks. A `warning` is the operator's call: the plan says a yellow
 * connection may be forced after acknowledging the risk, so treating it as fatal would
 * make that path unreachable.
 */
export function canRun(graph: GraphIR): { ok: boolean; reasons: string[] } {
  // An empty graph is a legitimate draft, so `validateGraph` says nothing about it — but it
  // is not a runnable graph. Without this the run gate opened, the run finished instantly
  // with zero nodes, and the top bar reported 已完成, which reads as "it worked".
  //
  // The same holds for a graph that has an entry artifact but no step: there is nothing to
  // execute, so the run would finish with zero deliverables while claiming success.
  const reasons =
    graph.nodes.length === 0
      ? ['这张工作流还没有节点，先添加一个入口节点再运行']
      : [
          ...(graph.nodes.some((node) => isStepNode(node))
            ? []
            : ['这张工作流还没有可执行的步骤，先添加一个处理步骤再运行']),
          ...validateGraph(graph).map((issue) => issue.message),
        ];
  for (const diagnostic of validateTypes(graph)) {
    if (diagnostic.state === 'incompatible') reasons.push(diagnostic.message);
  }
  return { ok: reasons.length === 0, reasons };
}

/** Throwing wrapper for callers that treat any structural issue as fatal. */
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
 * Edges that express a *must-finish-before* dependency between a step and an artifact.
 *
 * `loop` is a bounded back-edge, so it never constrains forward order. `branch` marks a
 * candidate a human may choose between: the candidates are alternatives at the same
 * depth, not successors of the fork point, so ordering by it would both invert the
 * layering and manufacture a cycle.
 */
export function isSequencingEdge(edge: BipartiteEdge): boolean {
  return edge.kind === 'data' || edge.kind === 'prune';
}

export interface ExecutionWave {
  index: number;
  /** Sorted, so the wave order never depends on declaration order. */
  nodeIds: string[];
}

/**
 * Kahn layering over sequencing edges, artifact and step nodes interleaved.
 *
 * Nodes in one wave have no dependency between them, so they may run in parallel. Because
 * every sequencing edge crosses the bipartite boundary, a wave alternates in practice:
 * wave 0 is the entry artifacts, wave 1 the steps that read them, wave 2 the artifacts
 * those steps produce, and so on. That alternation is what makes "two parallel branches
 * then a join" fall out of the graph shape instead of needing a special case.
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
    // A duplicate edge between the same pair must not inflate the indegree, or the target
    // would never reach zero.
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
 * Branch pruning needs this: removing a branch's *edge* asks "what is still reachable",
 * which correctly keeps a fan-in artifact that the surviving branch still feeds while
 * dropping nodes only the discarded branch could reach.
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

/**
 * A default `DataTypeSpec` for a bare media kind, used where a caller only knows the
 * carrier (a new node, a promoted artifact) and has no structured contract to state.
 */
export function defaultDataType(media: DataTypeSpec['media']): DataTypeSpec {
  return { media, cardinality: 'single' };
}
