import type { Edge, Node } from '@xyflow/react';
import type { CSSProperties } from 'react';
import type {
  ArtifactNode,
  BipartiteEdge,
  CanvasPositions,
  Cardinality,
  EdgeDirection,
  EdgeKind,
  ExecutionTier,
  FieldKind,
  GraphDiff,
  GraphIR,
  GraphNode,
  LightTransformOp,
  MediaKind,
  NodeBudget,
  PortSpec,
  SourceAttachment,
  StepNode,
  TypeMatchState,
} from '@secondloop/core';
import {
  compareDataTypes,
  entryArtifactIds,
  isArtifactNode,
  isStepNode,
  nodeTypeState,
  worstState,
} from '@secondloop/core';

/**
 * `GraphIR` is the orchestration contract; React Flow wants its own node and edge shapes.
 * This module is the only place the two meet, so the canvas never invents graph semantics
 * of its own.
 *
 * Two things carry the M1.5 semantics: a node's `typeState` (the worst state among the
 * edges that touch it) and an edge's `typeState` (the two-layer comparison of exactly
 * that connection). An `incompatible` edge is the run-blocking state, so it is drawn
 * thicker and dashed as well as red: colour alone is not enough on a dark canvas where
 * several edges cross.
 */

export const ARTIFACT_NODE_TYPE = 'artifact';
export const STEP_NODE_TYPE = 'step';

export type ArtifactFlowData = {
  nodeType: 'artifact';
  label: string;
  typeState: TypeMatchState;
  media: MediaKind;
  cardinality: Cardinality;
  semanticTag?: string;
  requiredFields?: Record<string, FieldKind>;
  aspectRatio?: string;
  deliverable: boolean;
  requiresApproval: boolean;
  /** An artifact with no incoming edge is where a run may start. */
  entry: boolean;
  /**
   * The value an entry starts a run with.
   *
   * Only entries carry one. The card needs it to show what the operator typed and to seed
   * its editor; without it the input looked empty on every reload even though the run was
   * using the stored value.
   */
  sourceInput?: { value?: unknown; assetUri?: string; attachments?: SourceAttachment[] };
  /** Rendered only to show what a pending diff would delete. */
  ghost: boolean;
};

export type StepFlowData = {
  nodeType: 'step';
  label: string;
  typeState: TypeMatchState;
  kind: 'skill' | 'light';
  executionTier: ExecutionTier;
  skillId?: string;
  skillVersion?: string;
  /** Set when the step runs a draft-private copy rather than the public skill. */
  variantBase?: string;
  variantId?: string;
  lightMode?: 'inline_prompt' | 'builtin_transform';
  transformOp?: LightTransformOp;
  budget: NodeBudget;
  inputPorts: readonly PortSpec[];
  outputPorts: readonly PortSpec[];
  /**
   * The step's named forks, one per `branch` out-edge, when it has more than one.
   *
   * Empty for a step with a single (or no) branch out-edge: one branch is not a fork, so it
   * keeps the plain right-hand handle and looks like any other connection. A fork draws one
   * pill per outcome instead, and each pill carries the handle its edge binds to.
   */
  branchOutputs: readonly BranchOutput[];
  ghost: boolean;
};

export type BranchTone = 'success' | 'danger' | 'neutral';

/** One named fork handle, as the step card draws it. */
export interface BranchOutput {
  /** The `sourceHandle` id the branch edge binds to. */
  handleId: string;
  /** The outcome name: the edge's condition, or its port slot when it has none. */
  label: string;
  tone: BranchTone;
}

export type FlowNodeData = ArtifactFlowData | StepFlowData;

export type ArtifactFlowNode = Node<ArtifactFlowData, typeof ARTIFACT_NODE_TYPE>;
export type StepFlowNode = Node<StepFlowData, typeof STEP_NODE_TYPE>;
export type FlowNode = ArtifactFlowNode | StepFlowNode;

export type FlowEdgeData = {
  kind: EdgeKind;
  direction: EdgeDirection;
  /** The port this edge binds on the receiving step. */
  slot: string;
  typeState: TypeMatchState;
  condition?: string;
  maxIterations?: number;
  /** Operator-facing explanations, one line per failed layer. */
  diagnostics: readonly string[];
  ghost: boolean;
};

export type FlowEdge = Edge<FlowEdgeData>;

/**
 * Nodes and edges a pending (or just-applied) diff touches, for the canvas highlight.
 *
 * It carries the *nodes*, not just their ids, in both directions. A preview is drawn
 * against the draft as it still is, so a node the batch would add is absent from that draft
 * and a node it would delete is still in it — and the canvas has to draw both for a preview
 * to be a preview rather than a list of names.
 */
export interface FlowHighlight {
  addedNodes: readonly GraphNode[];
  modifiedNodeIds: readonly string[];
  removedNodes: readonly GraphNode[];
  addedEdges: readonly BipartiteEdge[];
  modifiedEdgeIds: readonly string[];
  removedEdges: readonly BipartiteEdge[];
}

export function highlightFromDiff(diff: GraphDiff, current: GraphIR): FlowHighlight {
  const removedNodeIds = new Set(diff.removedNodeIds);
  const removedEdgeIds = new Set(diff.removedEdgeIds);
  return {
    addedNodes: diff.addedNodes,
    modifiedNodeIds: diff.modifiedNodes.map((entry) => entry.nodeId),
    // The diff keeps only the ids of what it removed, so the objects come from the draft
    // that still holds them.
    removedNodes: current.nodes.filter((node) => removedNodeIds.has(node.id)),
    addedEdges: diff.addedEdges,
    modifiedEdgeIds: diff.modifiedEdges.map((entry) => entry.edgeId),
    removedEdges: current.edges.filter((edge) => removedEdgeIds.has(edge.id)),
  };
}

export function emptyHighlight(): FlowHighlight {
  return {
    addedNodes: [],
    modifiedNodeIds: [],
    removedNodes: [],
    addedEdges: [],
    modifiedEdgeIds: [],
    removedEdges: [],
  };
}

/** A node with no stored position lands on a deterministic grid, never stacked at 0,0. */
const FALLBACK_COLUMNS = 4;
const FALLBACK_COLUMN_WIDTH = 320;
const FALLBACK_ROW_HEIGHT = 220;

/**
 * Edge colour per type state, read from the semantic tokens.
 *
 * The values live in the stylesheet's `:root` / `.dark` blocks and nowhere else, so an
 * edge follows the theme without this module knowing which theme is on — and a single
 * definition of "warning" covers the edge, the badge and the card border.
 */
const TYPE_STROKE: Record<TypeMatchState, string> = {
  valid: 'var(--sl-success)',
  warning: 'var(--sl-warning)',
  incompatible: 'var(--sl-danger)',
};

/** Line style per edge kind; `undefined` means solid. */
const KIND_DASH: Record<EdgeKind, string | undefined> = {
  data: undefined,
  branch: '7 4',
  loop: '3 5',
  prune: '4 4',
};

/** An `incompatible` edge always reads as dashed, even when its kind is solid. */
const INCOMPATIBLE_DASH = '6 3';

const GHOST_STROKE = 'var(--sl-text-muted)';

function fallbackPosition(index: number): { x: number; y: number } {
  return {
    x: (index % FALLBACK_COLUMNS) * FALLBACK_COLUMN_WIDTH,
    y: Math.floor(index / FALLBACK_COLUMNS) * FALLBACK_ROW_HEIGHT,
  };
}

/**
 * The two-layer comparison of one edge.
 *
 * `nodes` is a parameter rather than always `graph.nodes` because a pending batch wires
 * nodes that are not in the saved graph yet: previewing an edge whose endpoints the draft
 * cannot resolve would report every added connection as broken. Passing the node list keeps
 * one implementation of the rule for both the live canvas and the preview.
 */
export function edgeTypeState(
  graph: GraphIR,
  edge: BipartiteEdge,
  nodes: readonly GraphNode[] = graph.nodes,
): { state: TypeMatchState; diagnostics: string[] } {
  const source = nodes.find((node) => node.id === edge.source);
  const target = nodes.find((node) => node.id === edge.target);
  if (source === undefined || target === undefined) {
    return { state: 'incompatible', diagnostics: ['this edge references a node that no longer exists'] };
  }

  let artifact: ArtifactNode;
  let step: StepNode;
  if (isArtifactNode(source) && isStepNode(target)) {
    artifact = source;
    step = target;
  } else if (isStepNode(source) && isArtifactNode(target)) {
    artifact = target;
    step = source;
  } else {
    return { state: 'incompatible', diagnostics: ['edges must run between an artifact and a step'] };
  }

  const ports = isArtifactNode(source) ? step.inputs : step.outputs;
  const port = ports.find((candidate) => candidate.slot === edge.slot);
  if (port === undefined) {
    return {
      state: 'incompatible',
      diagnostics: [`step "${step.id}" no longer declares the port "${edge.slot}" this edge binds`],
    };
  }

  const compared = compareDataTypes(artifact.dataType, port.dataType);
  return {
    state: compared.state,
    diagnostics: compared.diagnostics.map((diagnostic) => diagnostic.message),
  };
}

/**
 * The worst type state over the edges a pending batch would add to one node.
 *
 * A node the batch introduces has no saved edges yet, so this is the only signal available
 * about whether it will land valid or broken. A node with no preview edge is reported
 * `valid`: an unconnected new node has nothing to disagree with.
 */
function previewTypeState(
  node: GraphNode,
  graph: GraphIR,
  previewEdges: readonly BipartiteEdge[],
  addedNodes: readonly GraphNode[],
): TypeMatchState {
  const nodes = [...graph.nodes, ...addedNodes];
  const states: TypeMatchState[] = [];
  for (const edge of previewEdges) {
    if (edge.source !== node.id && edge.target !== node.id) continue;
    states.push(edgeTypeState(graph, edge, nodes).state);
  }
  return worstState(states);
}

/** Whether a node the batch would add lands as an entry, i.e. nothing feeds it. */
function isPreviewEntry(
  nodeId: string,
  graph: GraphIR,
  previewEdges: readonly BipartiteEdge[],
): boolean {
  if (graph.edges.some((edge) => edge.target === nodeId)) return false;
  return !previewEdges.some((edge) => edge.target === nodeId);
}

function edgePresentation(
  edge: BipartiteEdge,
  state: TypeMatchState,
  blocked: boolean,
): Partial<FlowEdge> {
  const stroke = TYPE_STROKE[state];
  const style: CSSProperties = { stroke, strokeWidth: state === 'incompatible' ? 3 : 1.5 };
  const dash =
    state === 'incompatible' ? (KIND_DASH[edge.kind] ?? INCOMPATIBLE_DASH) : KIND_DASH[edge.kind];
  if (dash !== undefined) style.strokeDasharray = dash;
  if (edge.kind === 'prune') style.opacity = 0.55;

  const arrow = { type: 'arrowclosed' as const, color: stroke, width: 18, height: 18 };
  const labelBgStyle = { fill: 'var(--sl-surface)', fillOpacity: 0.9 };
  const labelStyle = { fill: stroke, fontSize: 11, fontWeight: 600 };

  const className = ['slc-edge', `slc-edge--${state}`, blocked ? 'slc-edge--blocked' : '']
    .filter((name) => name.length > 0)
    .join(' ');

  switch (edge.kind) {
    case 'data':
      return {
        style,
        className,
        markerEnd: arrow,
        ...(state === 'valid'
          ? {}
          : {
              label: `${edge.slot} · ${state === 'incompatible' ? 'type mismatch' : 'check fields'}`,
              labelShowBg: true,
              labelStyle,
              labelBgStyle,
            }),
      };

    case 'branch':
      return {
        style,
        className,
        markerEnd: arrow,
        label: edge.condition ?? edge.slot,
        labelShowBg: true,
        labelStyle,
        labelBgStyle,
      };

    case 'loop':
      // A bounded back-edge carries data backwards, so the arrowhead sits at its source.
      return {
        style,
        className,
        markerStart: arrow,
        label: edge.maxIterations === undefined ? 'loop' : `loop <= ${edge.maxIterations}`,
        labelShowBg: true,
        labelStyle,
        labelBgStyle,
      };

    case 'prune':
      return {
        style,
        className,
        markerEnd: arrow,
        label: edge.condition ?? 'prune',
        labelShowBg: true,
        labelStyle,
        labelBgStyle,
      };
  }
}

function ghostEdgePresentation(edge: BipartiteEdge): Partial<FlowEdge> {
  const style: CSSProperties = {
    stroke: GHOST_STROKE,
    strokeWidth: 1.5,
    strokeDasharray: '2 6',
    opacity: 0.7,
  };
  return {
    style,
    className: 'slc-edge slc-edge--ghost',
    label: 'removed',
    labelShowBg: true,
    labelStyle: { fill: GHOST_STROKE, fontSize: 10 },
    labelBgStyle: { fill: 'var(--sl-surface)', fillOpacity: 0.9 },
  };
}

function artifactData(
  node: ArtifactNode,
  typeState: TypeMatchState,
  entry: boolean,
  ghost: boolean,
): ArtifactFlowData {
  return {
    nodeType: 'artifact',
    label: node.label,
    typeState,
    media: node.dataType.media,
    cardinality: node.dataType.cardinality,
    ...(node.dataType.semanticTag === undefined ? {} : { semanticTag: node.dataType.semanticTag }),
    ...(node.dataType.requiredFields === undefined
      ? {}
      : { requiredFields: node.dataType.requiredFields }),
    ...(node.dataType.mediaConstraints?.aspectRatio === undefined
      ? {}
      : { aspectRatio: node.dataType.mediaConstraints.aspectRatio }),
    deliverable: node.deliverable === true,
    requiresApproval: node.requiresApproval === true,
    entry,
    ...(node.sourceInput === undefined ? {} : { sourceInput: node.sourceInput }),
    ghost,
  };
}

function stepData(
  node: StepNode,
  typeState: TypeMatchState,
  ghost: boolean,
  branchOutputs: readonly BranchOutput[] = [],
): StepFlowData {
  return {
    nodeType: 'step',
    label: node.label,
    typeState,
    kind: node.kind,
    executionTier: node.executionTier,
    ...(node.skillRef === undefined ? {} : { skillId: node.skillRef.skillId }),
    ...(node.skillRef === undefined ? {} : { skillVersion: node.skillRef.skillVersion }),
    ...(node.skillRef?.variant === undefined
      ? {}
      : { variantBase: node.skillRef.variant.baseSkillId, variantId: node.skillRef.variant.variantId }),
    ...(node.lightSpec === undefined ? {} : { lightMode: node.lightSpec.mode }),
    ...(node.lightSpec?.transformOp === undefined
      ? {}
      : { transformOp: node.lightSpec.transformOp }),
    budget: node.budget,
    inputPorts: node.inputs,
    outputPorts: node.outputs,
    branchOutputs,
    ghost,
  };
}

/**
 * The source handle a branch edge binds to.
 *
 * Derived from the edge id rather than from its position in the fork: an edge that is
 * re-ordered by an edit must keep the same handle, or the line jumps to another pill for no
 * reason the operator can see.
 */
export function branchHandleId(edgeId: string): string {
  return `branch:${edgeId}`;
}

/**
 * The fork's tones, in the order the design draws them: the first outcome reads as the good
 * one, the second as the refusing one, and anything beyond that has no meaning left to
 * colour — a third branch is simply another outcome, so it takes the neutral tone.
 */
const BRANCH_TONES: readonly BranchTone[] = ['success', 'danger', 'neutral'];

/**
 * Named handles per step, and the handle each branch edge binds to.
 *
 * A step with one branch out-edge is not a fork and is left out entirely: giving it a
 * `sourceHandle` would move a plain connection off the card's single right-hand handle for
 * no gain.
 */
function branchEdgesBySource(edges: readonly BipartiteEdge[]): Map<string, BipartiteEdge[]> {
  const bySource = new Map<string, BipartiteEdge[]>();
  for (const edge of edges) {
    if (edge.kind !== 'branch') continue;
    const list = bySource.get(edge.source);
    if (list === undefined) bySource.set(edge.source, [edge]);
    else list.push(edge);
  }
  return bySource;
}

/**
 * How many named fork handles each step draws, for the callers that only need the count.
 *
 * The layout uses it to reserve the extra rows a fork takes: a step with two or more branch
 * out-edges is taller than its head, and sizing it as if it were not is how a fork's pills
 * ended up under the card below it. Same rule as `branchFork`, so the two cannot disagree.
 */
export function branchCountByStep(graph: GraphIR): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [source, list] of branchEdgesBySource(graph.edges)) {
    if (list.length >= 2) counts.set(source, list.length);
  }
  return counts;
}

function branchFork(edges: readonly BipartiteEdge[]): {
  outputs: Map<string, BranchOutput[]>;
  handles: Map<string, string>;
} {
  const bySource = branchEdgesBySource(edges);

  const outputs = new Map<string, BranchOutput[]>();
  const handles = new Map<string, string>();
  for (const [source, list] of bySource) {
    if (list.length < 2) continue;
    outputs.set(
      source,
      list.map((edge, index) => ({
        handleId: branchHandleId(edge.id),
        label: edge.condition ?? edge.slot,
        tone: BRANCH_TONES[Math.min(index, BRANCH_TONES.length - 1)] ?? 'neutral',
      })),
    );
    for (const edge of list) handles.set(edge.id, branchHandleId(edge.id));
  }
  return { outputs, handles };
}

export interface GraphToFlowOptions {
  highlight?: FlowHighlight;
  /** Edges the run gate refuses to start on, so the canvas can pulse them. */
  blockedEdgeIds?: readonly string[];
  /**
   * Folded into the derived nodes rather than patched onto them afterwards.
   *
   * React Flow tracks selection in its own node state; setting it here keeps a single
   * source (the shell's selection) and avoids a second pass that would have to rebuild a
   * union of node shapes.
   */
  selectedNodeId?: string | null;
}

export function graphToFlow(
  graph: GraphIR,
  positions: CanvasPositions,
  options: GraphToFlowOptions = {},
): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const entries = new Set(entryArtifactIds(graph));
  const highlight = options.highlight;
  const addedNodeIds = new Set((highlight?.addedNodes ?? []).map((node) => node.id));
  const modifiedNodes = new Set(highlight?.modifiedNodeIds ?? []);
  const addedEdgeIds = new Set((highlight?.addedEdges ?? []).map((edge) => edge.id));
  const modifiedEdges = new Set(highlight?.modifiedEdgeIds ?? []);
  const blockedEdges = new Set(options.blockedEdgeIds ?? []);
  const previewEdges = highlight?.addedEdges ?? [];
  const removedEdgeIds = new Set((highlight?.removedEdges ?? []).map((edge) => edge.id));
  // The fork is computed over the saved edges *and* the ones a pending batch would add, so
  // a preview draws the same pills the applied graph will. Edges the batch would *remove*
  // are dropped first: a pending diff that deletes one arm of a fork must not keep the
  // fork's handle for it, or the card would draw a pill whose edge is on its way out and
  // the remaining edge would still bind to a handle the applied graph will not have.
  const fork = branchFork(
    [
      ...graph.edges,
      ...previewEdges.filter(
        (edge) => !graph.edges.some((existing) => existing.id === edge.id),
      ),
    ].filter((edge) => !removedEdgeIds.has(edge.id)),
  );

  const nodes: FlowNode[] = graph.nodes.map((node, index) => {
    const position = positions[node.id] ?? fallbackPosition(index);
    const typeState = nodeTypeState(graph, node.id);
    const className = [
      addedNodeIds.has(node.id) ? 'slc-node--added' : '',
      modifiedNodes.has(node.id) ? 'slc-node--modified' : '',
    ]
      .filter((name) => name.length > 0)
      .join(' ');
    const selected = options.selectedNodeId === node.id;

    if (isArtifactNode(node)) {
      const data = artifactData(node, typeState, entries.has(node.id), false);
      const flow: ArtifactFlowNode = {
        id: node.id,
        type: ARTIFACT_NODE_TYPE,
        position,
        data,
        selected,
        ...(className.length === 0 ? {} : { className }),
      };
      return flow;
    }

    const data = stepData(node, typeState, false, fork.outputs.get(node.id) ?? []);
    const flow: StepFlowNode = {
      id: node.id,
      type: STEP_NODE_TYPE,
      position,
      data,
      selected,
      ...(className.length === 0 ? {} : { className }),
    };
    return flow;
  });

  /**
   * A node the batch would add is not in the draft, so it is drawn from the diff itself.
   *
   * Its type state cannot come from `nodeTypeState`: that reads the saved graph, which by
   * definition knows nothing about a node that is not in it yet, so every added card would
   * render green regardless of what the batch would wire it to.
   */
  const previewNodes = highlight?.addedNodes ?? [];
  for (const node of previewNodes) {
    // After an apply the diff is kept as the highlight, so the node it added is now in the
    // draft and was already rendered above — with the `added` class. Pushing it again would
    // hand React Flow two nodes sharing one id.
    if (graph.nodes.some((candidate) => candidate.id === node.id)) continue;
    const position = positions[node.id] ?? fallbackPosition(nodes.length);
    const typeState = previewTypeState(node, graph, previewEdges, previewNodes);
    if (isArtifactNode(node)) {
      nodes.push({
        id: node.id,
        type: ARTIFACT_NODE_TYPE,
        position,
        data: artifactData(node, typeState, isPreviewEntry(node.id, graph, previewEdges), false),
        className: 'slc-node--added',
        draggable: false,
        connectable: false,
      });
    } else if (isStepNode(node)) {
      nodes.push({
        id: node.id,
        type: STEP_NODE_TYPE,
        position,
        data: stepData(node, typeState, false, fork.outputs.get(node.id) ?? []),
        className: 'slc-node--added',
        draggable: false,
        connectable: false,
      });
    }
  }

  // Ghosts come last so the fallback grid never pushes a real card aside for one that is
  // only on screen to show what a pending diff would delete.
  //
  // A removed node is usually still in `graph` during a *pending* diff preview, so the loop
  // above already pushed a live card for it. Appending a second node with the same id left
  // two React Flow nodes sharing one id — the live one shadowed the ghost, and React Flow
  // keys by id. Replacing in place is what makes the preview read as "this will disappear".
  for (const node of highlight?.removedNodes ?? []) {
    const existing = nodes.findIndex((candidate) => candidate.id === node.id);
    const index = existing === -1 ? nodes.length : existing;
    const position = positions[node.id] ?? fallbackPosition(index);
    const ghost: FlowNode | undefined = isArtifactNode(node)
      ? {
          id: node.id,
          type: ARTIFACT_NODE_TYPE,
          position,
          data: artifactData(node, 'valid', false, true),
          className: 'slc-node--removed',
          draggable: false,
          selectable: false,
          connectable: false,
          focusable: false,
        }
      : isStepNode(node)
        ? {
            id: node.id,
            type: STEP_NODE_TYPE,
            position,
            data: stepData(node, 'valid', true),
            className: 'slc-node--removed',
            draggable: false,
            selectable: false,
            connectable: false,
            focusable: false,
          }
        : undefined;
    if (ghost === undefined) continue;
    if (existing === -1) nodes.push(ghost);
    else nodes[existing] = ghost;
  }

  const renderedNodeIds = new Set(nodes.map((node) => node.id));

  const edges: FlowEdge[] = graph.edges.map((edge) => {
    const compared = edgeTypeState(graph, edge);
    const data: FlowEdgeData = {
      kind: edge.kind,
      direction: edge.direction,
      slot: edge.slot,
      typeState: compared.state,
      ...(edge.condition === undefined ? {} : { condition: edge.condition }),
      ...(edge.maxIterations === undefined ? {} : { maxIterations: edge.maxIterations }),
      diagnostics: compared.diagnostics,
      ghost: false,
    };
    // Edge highlight classes, not the node ones: a diff-touched edge painted with
    // `slc-node--added` styles as if it were a card, and a CSS rule scoped to edges never
    // matches it.
    const className = [
      addedEdgeIds.has(edge.id) ? 'slc-edge--added' : '',
      modifiedEdges.has(edge.id) ? 'slc-edge--modified' : '',
    ]
      .filter((name) => name.length > 0)
      .join(' ');

    // `edgePresentation` carries the presentation class (`slc-edge--valid` and friends), so
    // the diff classes have to be merged into it rather than spread over it — the latter
    // silently dropped the highlight and left the edge looking untouched.
    const presentation = edgePresentation(edge, compared.state, blockedEdges.has(edge.id));
    const sourceHandle = fork.handles.get(edge.id);
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: 'default',
      data,
      ...(sourceHandle === undefined ? {} : { sourceHandle }),
      ...presentation,
      ...(className.length === 0
        ? {}
        : { className: [presentation.className, className].filter(Boolean).join(' ') }),
    } satisfies FlowEdge;
  });

  /**
   * Edges the batch would add, drawn from the diff.
   *
   * Their type state is computed against the node objects the batch supplies, not against
   * `graph`: one or both endpoints may be nodes this same batch introduces, and
   * `edgeTypeState` looks its endpoints up in the saved graph.
   */
  for (const edge of highlight?.addedEdges ?? []) {
    if (!renderedNodeIds.has(edge.source) || !renderedNodeIds.has(edge.target)) continue;
    if (graph.edges.some((existing) => existing.id === edge.id)) continue;
    const compared = edgeTypeState(graph, edge, highlight?.addedNodes ?? []);
    const presentation = edgePresentation(edge, compared.state, false);
    const sourceHandle = fork.handles.get(edge.id);
    edges.push({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: 'default',
      ...(sourceHandle === undefined ? {} : { sourceHandle }),
      data: {
        kind: edge.kind,
        direction: edge.direction,
        slot: edge.slot,
        typeState: compared.state,
        ...(edge.condition === undefined ? {} : { condition: edge.condition }),
        ...(edge.maxIterations === undefined ? {} : { maxIterations: edge.maxIterations }),
        diagnostics: compared.diagnostics,
        ghost: false,
      },
      selectable: false,
      focusable: false,
      ...presentation,
      className: [presentation.className, 'slc-edge--added'].filter(Boolean).join(' '),
    } satisfies FlowEdge);
  }

  for (const edge of highlight?.removedEdges ?? []) {
    // An edge whose endpoints are both gone has nothing to attach to; the diff panel
    // still lists it, so dropping it here loses no information.
    if (!renderedNodeIds.has(edge.source) || !renderedNodeIds.has(edge.target)) continue;
    // Same reason as for nodes: during a pending preview the edge is usually still in
    // `graph`, so the loop above already rendered it as a live line. Pushing a second edge
    // with the same id left the live one in place and the ghost invisible.
    const existingEdge = edges.findIndex((candidate) => candidate.id === edge.id);
    const ghostEdge = {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: 'default',
      data: {
        kind: edge.kind,
        direction: edge.direction,
        slot: edge.slot,
        typeState: 'valid' as const,
        diagnostics: [],
        ghost: true,
      },
      selectable: false,
      focusable: false,
      ...ghostEdgePresentation(edge),
    } satisfies FlowEdge;
    if (existingEdge === -1) edges.push(ghostEdge);
    else edges[existingEdge] = ghostEdge;
  }

  return { nodes, edges };
}

/** Dragging is the only thing that moves a card, so this is the write-back shape. */
export function flowNodesToPositions(nodes: readonly FlowNode[]): CanvasPositions {
  const positions: CanvasPositions = {};
  for (const node of nodes) {
    // A ghost has no stored position of its own; writing one back would resurrect the
    // coordinates of a node the operator just deleted.
    if (node.data.ghost) continue;
    positions[node.id] = { x: node.position.x, y: node.position.y };
  }
  return positions;
}
