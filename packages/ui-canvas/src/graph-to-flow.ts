import type { Edge, Node } from '@xyflow/react';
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
  RunView,
  SourceAttachment,
  StepNode,
  StepModelSource,
  TypeMatchState,
  FieldFocus,
} from '@secondloop/core';
import { deriveEdgeRuntimes } from './edge-runtime.js';
import type { EdgeRuntimeView } from './edge-runtime.js';
import { isSkillUnavailable } from './skill-variant.js';
import type { SkillAvailability } from './skill-variant.js';
import {
  entryArtifactIds,
  fieldFocusForDiagnostic,
  isArtifactNode,
  isStepNode,
  validateTypes,
  worstState,
} from '@secondloop/core';
import { compareEdgeTypes } from './edge-types.js';
import { deriveConcurrencyLanes } from './concurrency.js';
import type { ConcurrencyLane } from './concurrency.js';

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
  /** While dragging a connection off another card, how well this node receives it. */
  portHint?: TypeMatchState;
  /** The slot the port hint refers to, when known. */
  portHintSlot?: string;
  /**
   * The single-source field-gap notice for this node (Issue #83 §1).
   *
   * Only the side that actually still needs to sync carries it: a `step → artifact` field
   * warning focuses the artifact, an `artifact → step` warning focuses the downstream step,
   * so the other end never paints the same yellow. Absent for every other layer, so the card
   * keeps its old behaviour there.
   */
  fieldFocus?: FieldFocus;
  /**
   * The artifact's stored result was produced from an older definition (Issue #83 3A).
   *
   * Read-only: the card keeps the previous content for viewing/comparison and adds a gentle
   * 「定义已更新 · 结果待刷新」 mark instead of clearing it.
   */
  definitionStale?: boolean;
};

export type StepFlowData = {
  nodeType: 'step';
  label: string;
  typeState: TypeMatchState;
  kind: 'skill' | 'light' | 'mcp';
  executionTier: ExecutionTier;
  skillId?: string;
  skillVersion?: string;
  /** Set when the step runs a draft-private copy rather than the public skill. */
  variantBase?: string;
  variantId?: string;
  lightMode?: 'inline_prompt' | 'builtin_transform';
  transformOp?: LightTransformOp;
  /**
   * The deterministic MCP binding shown on the card (Issue #89). Present only for `kind: 'mcp'`
   * steps; the server id is the source of truth, the display name is resolved by the shell when
   * it has a catalogue (falls back to the id). No credential / URL ever rides here.
   */
  mcpServerId?: string;
  mcpServerName?: string;
  mcpToolName?: string;
  /**
   * Dynamic MCP servers mounted on a kind:'skill' step (Issue #93).
   *
   * Always absent for a legacy step and for a step whose `mcpServers` is empty. Names are
   * resolved through the shell's server-name map in `graphToFlow`, falling back to the id,
   * so the canvas never looks up a catalogue itself.
   */
  mcpServers?: readonly MountedMcpServer[];
  budget?: NodeBudget;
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
  /** The public skill this step references is absent from a fully loaded skill list. */
  skillUnavailable?: boolean;
  /** While dragging a connection off another card, how well this node receives it. */
  portHint?: TypeMatchState;
  /** The slot the port hint refers to, when known. */
  portHintSlot?: string;
  /**
   * The step's pinned model, printed as one truncated mono line under the title.
   *
   * Fed from the shell's model catalogue by `graphToFlow`, never looked up here: the canvas
   * package has no IO and must not learn the model-centre API.
   */
  modelBadge?: StepModelBadge;
  /**
   * The single-source field-gap notice for this step (Issue #83 §1).
   *
   * Only present when this step is the downstream target of an `artifact → step` field
   * warning; a step that merely *declares* the fields (the producer side) carries none, so
   * it is not painted the same yellow as the artifact it feeds.
   */
  fieldFocus?: FieldFocus;
};

/** One MCP server mounted on a skill step, with its resolved display name (Issue #93). */
export interface MountedMcpServer {
  serverId: string;
  name: string;
  allowedTools?: string[];
}

export type BranchTone = 'success' | 'danger' | 'neutral';

/**
 * The step's own model pin, as the card prints it in one truncated line (Issue #63, T2-C).
 *
 * `source` is the binding's origin, kept apart from `label` so the card can mark an
 * agent-chosen model differently from one the operator picked without re-deriving either
 * from the graph. The field is absent when every slot follows the workspace default, which
 * is what keeps an unbound card exactly as quiet as it was before the model centre.
 */
export interface StepModelBadge {
  /** `displayName` of the pinned model, already composed by the shell (e.g. `X · +生图`). */
  label: string;
  source: StepModelSource;
}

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
  /** Runtime state derived from the selected run; idle when no run is selected. */
  runtime?: EdgeRuntimeView;
  /** Diff preview state; a diff highlight outranks the runtime and hides its data pill. */
  diffHighlight?: 'added' | 'modified' | 'removed';
  /**
   * How a list edge fans into its consumer, carried straight from the saved edge so the
   * concurrency styling can tell an element fan-out from a whole-list convergence
   * (Issue #126 T0). Absent on every non-concurrency edge.
   */
  fanout?: 'element' | 'whole';
  /** Same-source lineage intent, carried so a same-source resume paints its own colour. */
  lineageInherit?: boolean;
  /**
   * The edge's role in a per-item concurrency flow (Issue #126 T0):
   * `fanout` opens a lane from a list artifact, `lane` is a concurrent step's own output
   * edge, `converge` folds a concurrent output back into a downstream whole-list step.
   * Absent on every non-concurrency edge.
   */
  concurrencyRole?: 'fanout' | 'lane' | 'converge';
  /** The derived lane this edge belongs to, for the hover link T1 will wire. */
  laneId?: string;
  /**
   * The kind of the lane this edge belongs to, so a `lane` (step -> artifact) edge inside a
   * same-source resume paints Indigo like its swimlane / fan-out edge instead of defaulting
   * to the independent Teal (Issue #126 P1-1). Carried directly from `lane.kind`.
   */
  laneKind?: 'same-source' | 'independent';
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

  const compared = compareEdgeTypes(artifact.dataType, port.dataType, edge.fanout);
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

type EdgeDiffHighlight = NonNullable<FlowEdgeData['diffHighlight']>;

/**
 * The operator-facing label of a static edge, in plain Chinese.
 *
 * `branch` keeps the author's condition/slot verbatim; the other kinds translate the
 * machine-ish English labels that used to leak onto the canvas.
 */
function staticEdgeLabel(edge: BipartiteEdge, state: TypeMatchState): string | undefined {
  switch (edge.kind) {
    case 'data':
      return state === 'valid'
        ? undefined
        : `${edge.slot} · ${state === 'incompatible' ? '格式不匹配' : '请检查字段'}`;
    case 'branch':
      return edge.condition ?? edge.slot;
    case 'loop':
      return edge.maxIterations === undefined ? '循环' : `最多循环 ${edge.maxIterations} 次`;
    case 'prune':
      return edge.condition ?? '未采用分支';
  }
}

/**
 * The class list that encodes the edge's visual priority.
 *
 * Ghost removal outranks a diff highlight, which outranks the run state, which outranks
 * the static type tri-state. `blocked` is an overlay that is always appended so a run-gate
 * refusal stays visible even on an otherwise healthy edge. The actual colours and dashes
 * live in `styles.css`, read from the semantic tokens.
 */
function edgeClassName(options: {
  state: TypeMatchState;
  kind: EdgeKind;
  blocked: boolean;
  runtime: EdgeRuntimeView | undefined;
  diffHighlight: EdgeDiffHighlight | undefined;
  ghost?: boolean;
}): string {
  const classes = ['slc-edge'];
  const ghost = options.ghost === true || options.diffHighlight === 'removed';
  if (ghost) {
    classes.push('slc-edge--ghost', 'slc-edge--removed');
  } else if (options.diffHighlight === 'added' || options.diffHighlight === 'modified') {
    classes.push(`slc-edge--${options.diffHighlight}`);
  } else {
    const runState = options.runtime?.state ?? 'idle';
    if (runState !== 'idle') classes.push(`slc-edge--run-${runState}`);
    else classes.push(`slc-edge--${options.state}`);
  }
  if (!ghost) classes.push(`slc-edge--kind-${options.kind}`);
  if (options.blocked) classes.push('slc-edge--blocked');
  return classes.join(' ');
}

/**
 * The concurrency role + lane of one edge (Issue #126 T0), derived from the saved edge bits
 * and the per-item lanes `deriveConcurrencyLanes` already finds. Non-concurrency edges get
 * no fields, so their rendering is unchanged.
 *
 * - `fanout`: an element edge from a list artifact into its per-item consumer step.
 * - `lane`: a concurrent step's own output edge (step -> artifact).
 * - `converge`: a concurrent output feeding a downstream whole-list step.
 */
function edgeConcurrencyOf(
  edge: BipartiteEdge,
  lanes: readonly ConcurrencyLane[],
): Pick<FlowEdgeData, 'concurrencyRole' | 'laneId' | 'laneKind'> {
  if (edge.fanout === 'element' && edge.direction === 'artifact_to_step') {
    const lane = lanes.find((candidate) => candidate.edgeId === edge.id);
    return {
      concurrencyRole: 'fanout',
      ...(lane === undefined ? {} : { laneId: lane.id, laneKind: lane.kind }),
    };
  }
  // Only a plain `data` edge is a per-item step's own output / a whole-list convergence;
  // a branch / loop / prune edge shares the direction but must never be painted as
  // concurrency (Issue #126 P2-2).
  if (edge.kind === 'data' && edge.direction === 'step_to_artifact') {
    const lane = lanes.find((candidate) => candidate.stepId === edge.source);
    if (lane !== undefined)
      return { concurrencyRole: 'lane', laneId: lane.id, laneKind: lane.kind };
  }
  if (edge.kind === 'data' && edge.fanout !== 'element' && edge.direction === 'artifact_to_step') {
    const lane = lanes.find((candidate) => candidate.outputArtifactIds.includes(edge.source));
    if (lane !== undefined)
      return { concurrencyRole: 'converge', laneId: lane.id, laneKind: lane.kind };
  }
  return {};
}

function edgePresentation(
  edge: BipartiteEdge,
  state: TypeMatchState,
  blocked: boolean,
  runtime: EdgeRuntimeView | undefined,
  diffHighlight: EdgeDiffHighlight | undefined,
): Partial<FlowEdge> {
  const label = staticEdgeLabel(edge, state);
  const className = edgeClassName({
    state,
    kind: edge.kind,
    blocked,
    runtime,
    diffHighlight,
  });
  return {
    className,
    ...(label === undefined ? {} : { label }),
  };
}

function ghostEdgePresentation(): Partial<FlowEdge> {
  return {
    className: 'slc-edge slc-edge--ghost slc-edge--removed',
    label: '将移除',
  };
}

function artifactData(
  node: ArtifactNode,
  typeState: TypeMatchState,
  entry: boolean,
  ghost: boolean,
  portHint?: TypeMatchState,
  fieldFocus?: FieldFocus,
  definitionStale?: boolean,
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
    ...(portHint === undefined ? {} : { portHint }),
    ...(fieldFocus === undefined ? {} : { fieldFocus }),
    ...(definitionStale === true ? { definitionStale: true } : {}),
    ghost,
  };
}

function stepData(
  node: StepNode,
  typeState: TypeMatchState,
  ghost: boolean,
  branchOutputs: readonly BranchOutput[] = [],
  portHint?: TypeMatchState,
  skillAvailability?: SkillAvailability,
  modelBadge?: StepModelBadge,
  fieldFocus?: FieldFocus,
  serverNames?: Readonly<Record<string, string>>,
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
    ...(node.mcp === undefined
      ? {}
      : {
          mcpServerId: node.mcp.serverId,
          ...(node.mcp.serverId === undefined
            ? {}
            : { mcpServerName: serverNames?.[node.mcp.serverId] ?? node.mcp.serverId }),
          mcpToolName: node.mcp.toolName,
        }),
    ...(node.kind === 'skill' && (node.mcpServers?.length ?? 0) > 0
      ? {
          mcpServers: node.mcpServers!.map((mount) => ({
            serverId: mount.serverId,
            name: serverNames?.[mount.serverId] ?? mount.serverId,
            ...(mount.allowedTools === undefined ? {} : { allowedTools: mount.allowedTools }),
          })),
        }
      : {}),
    ...(node.budget === undefined ? {} : { budget: node.budget }),
    inputPorts: node.inputs,
    outputPorts: node.outputs,
    branchOutputs,
    ...(portHint === undefined ? {} : { portHint }),
    ...(isSkillUnavailable(node, skillAvailability) ? { skillUnavailable: true } : {}),
    ...(modelBadge === undefined ? {} : { modelBadge }),
    ...(fieldFocus === undefined ? {} : { fieldFocus }),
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
  /** The selected run, used to derive per-edge runtime state; absent/null means idle. */
  run?: RunView | null;
  /**
   * Folded into the derived nodes rather than patched onto them afterwards.
   *
   * React Flow tracks selection in its own node state; setting it here keeps a single
   * source (the shell's selection) and avoids a second pass that would have to rebuild a
   * union of node shapes.
   */
  selectedNodeId?: string | null;
  /**
   * The full multi-selection id set (Issue #120 §5). When present every id in the set is
   * marked `selected`; `selectedNodeId` is still accepted for the single-node callers.
   */
  selectedNodeIds?: readonly string[];
  /**
   * Per-node type-match state to surface while a connection is being dragged.
   *
   * The drag gesture derives these with `deriveDragPortHints` and folds them into the node
   * data here, so each candidate card can show whether it would accept the connection
   * without a second pass over the graph.
   */
  portHints?: Readonly<Record<string, TypeMatchState>>;
  /** Which public skills currently exist, for flagging steps whose skill was deleted. */
  skillAvailability?: SkillAvailability;
  /**
   * Per-step model badges, keyed by step node id (Issue #63, T2-C).
   *
   * The shell derives them from the model catalogue it already holds; a step with no entry
   * here simply draws no badge, which is the "follows the default" case.
   */
  stepModelBadges?: Readonly<Record<string, StepModelBadge>>;
  /**
   * Display names for MCP servers by id (Issue #89). The shell resolves them from the settings
   * catalogue so a card can print the readable server name; absent, the card falls back to the
   * raw server id. Never carries credentials or a URL.
   */
  mcpServerNames?: Readonly<Record<string, string>>;
  /**
   * Artifact node ids whose stored result predates the current definition (Issue #83 3A).
   *
   * Derived read-only by the shell from the run's graph snapshot vs the current draft; the
   * canvas only renders the light mark and never clears the old content.
   */
  definitionStaleArtifactIds?: ReadonlySet<string>;
}

export function graphToFlow(
  graph: GraphIR,
  positions: CanvasPositions,
  options: GraphToFlowOptions = {},
): { nodes: FlowNode[]; edges: FlowEdge[] } {
  const entries = new Set(entryArtifactIds(graph));
  // Derive the diagnostics once (not per node) and fold the single-source field focus into
  // both the node's display state and its `fieldFocus`, so the producer side of a fields
  // warning stops being painted the same yellow as the side that still needs to sync.
  const diagnosticFocuses = validateTypes(graph).map((diagnostic) => ({
    diagnostic,
    focus: fieldFocusForDiagnostic(graph, diagnostic),
  }));
  const fieldFocusByNode = new Map<string, FieldFocus>();
  for (const { focus } of diagnosticFocuses) {
    if (focus !== null && !fieldFocusByNode.has(focus.focusNodeId)) {
      fieldFocusByNode.set(focus.focusNodeId, focus);
    }
  }
  const effectiveTypeState = (nodeId: string): TypeMatchState => {
    const states: TypeMatchState[] = [];
    for (const { diagnostic, focus } of diagnosticFocuses) {
      const touches =
        diagnostic.nodeId === nodeId ||
        graph.edges.some(
          (edge) =>
            edge.id === diagnostic.edgeId && (edge.source === nodeId || edge.target === nodeId),
        );
      if (!touches) continue;
      // A fields warning belongs to its single focus node only; every other layer keeps
      // painting both ends as before.
      if (focus !== null && focus.focusNodeId !== nodeId) continue;
      states.push(diagnostic.state);
    }
    return worstState(states);
  };
  const definitionStaleIds = options.definitionStaleArtifactIds;
  const highlight = options.highlight;
  const addedNodeIds = new Set((highlight?.addedNodes ?? []).map((node) => node.id));
  const modifiedNodes = new Set(highlight?.modifiedNodeIds ?? []);
  const addedEdgeIds = new Set((highlight?.addedEdges ?? []).map((edge) => edge.id));
  const modifiedEdges = new Set(highlight?.modifiedEdgeIds ?? []);
  const blockedEdges = new Set(options.blockedEdgeIds ?? []);
  const edgeRuntimes = deriveEdgeRuntimes(graph, options.run ?? null);
  // The per-item lanes are derived once so each edge can name its concurrency role and lane
  // (Issue #126 T0). The pure derivation lives in concurrency.ts and is never mutated here.
  const concurrencyLanes = deriveConcurrencyLanes(graph);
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

  const selectedIds = new Set<string>(options.selectedNodeIds ?? []);
  if (options.selectedNodeId !== undefined && options.selectedNodeId !== null) {
    selectedIds.add(options.selectedNodeId);
  }

  const nodes: FlowNode[] = graph.nodes.map((node, index) => {
    const position = positions[node.id] ?? fallbackPosition(index);
    const typeState = effectiveTypeState(node.id);
    const fieldFocus = fieldFocusByNode.get(node.id);
    const className = [
      addedNodeIds.has(node.id) ? 'slc-node--added' : '',
      modifiedNodes.has(node.id) ? 'slc-node--modified' : '',
    ]
      .filter((name) => name.length > 0)
      .join(' ');
    const selected = selectedIds.has(node.id);
    const portHint = options.portHints?.[node.id];

    if (isArtifactNode(node)) {
      const data = artifactData(
        node,
        typeState,
        entries.has(node.id),
        false,
        portHint,
        fieldFocus,
        definitionStaleIds?.has(node.id) === true,
      );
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

    const data = stepData(
      node,
      typeState,
      false,
      fork.outputs.get(node.id) ?? [],
      portHint,
      options.skillAvailability,
      options.stepModelBadges?.[node.id],
      fieldFocus,
      options.mcpServerNames,
    );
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
        selected: selectedIds.has(node.id),
        className: 'slc-node--added',
        draggable: false,
        connectable: false,
      });
    } else if (isStepNode(node)) {
      nodes.push({
        id: node.id,
        type: STEP_NODE_TYPE,
        position,
        data: stepData(
          node,
          typeState,
          false,
          fork.outputs.get(node.id) ?? [],
          undefined,
          options.skillAvailability,
          undefined,
          undefined,
          options.mcpServerNames,
        ),
        selected: selectedIds.has(node.id),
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
            data: stepData(node, 'valid', true, [], undefined, options.skillAvailability, undefined, undefined, options.mcpServerNames),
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
    const runtime = edgeRuntimes[edge.id] ?? { state: 'idle' };
    const conc = edgeConcurrencyOf(edge, concurrencyLanes);
    const diffHighlight: EdgeDiffHighlight | undefined = addedEdgeIds.has(edge.id)
      ? 'added'
      : modifiedEdges.has(edge.id)
        ? 'modified'
        : undefined;
    const data: FlowEdgeData = {
      kind: edge.kind,
      direction: edge.direction,
      slot: edge.slot,
      typeState: compared.state,
      ...(edge.condition === undefined ? {} : { condition: edge.condition }),
      ...(edge.maxIterations === undefined ? {} : { maxIterations: edge.maxIterations }),
      diagnostics: compared.diagnostics,
      ghost: false,
      runtime,
      ...(diffHighlight === undefined ? {} : { diffHighlight }),
      ...(edge.fanout === undefined ? {} : { fanout: edge.fanout }),
      ...(edge.lineageInherit === undefined ? {} : { lineageInherit: edge.lineageInherit }),
      ...conc,
    };
    const presentation = edgePresentation(
      edge,
      compared.state,
      blockedEdges.has(edge.id),
      runtime,
      diffHighlight,
    );
    const sourceHandle = fork.handles.get(edge.id);
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: 'slc',
      data,
      ...(sourceHandle === undefined ? {} : { sourceHandle }),
      ...presentation,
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
    const runtime = edgeRuntimes[edge.id] ?? { state: 'idle' };
    const presentation = edgePresentation(edge, compared.state, false, runtime, 'added');
    const sourceHandle = fork.handles.get(edge.id);
    edges.push({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: 'slc',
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
        runtime,
        diffHighlight: 'added',
      },
      selectable: false,
      focusable: false,
      ...presentation,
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
    const runtime = edgeRuntimes[edge.id];
    const ghostEdge = {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: 'slc',
      data: {
        kind: edge.kind,
        direction: edge.direction,
        slot: edge.slot,
        typeState: 'valid' as const,
        diagnostics: [],
        ghost: true,
        diffHighlight: 'removed' as const,
        ...(runtime === undefined ? {} : { runtime }),
      },
      selectable: false,
      focusable: false,
      ...ghostEdgePresentation(),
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
