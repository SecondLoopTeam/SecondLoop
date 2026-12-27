/// <reference path="./css.d.ts" />
import '@xyflow/react/dist/style.css';
import {
  Background,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  ViewportPortal,
  useEdgesState,
  useNodesState,
  useReactFlow,
  useViewport,
} from '@xyflow/react';
import type {
  Connection,
  FinalConnectionState,
  OnConnectStartParams,
  OnSelectionChangeParams,
} from '@xyflow/react';
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { MouseEvent as ReactMouseEvent, Ref } from 'react';
import type {
  ArtifactPreviewResponse,
  CanvasPositions,
  CanvasStreamEvent,
  DataTypeSpec,
  GraphIR,
  MediaKind,
  RunView,
  SkillEvolutionNodeState,
  TypeDiagnostic,
} from '@secondloop/core';
import {
  ARTIFACT_NODE_TYPE,
  STEP_NODE_TYPE,
  emptyHighlight,
  flowNodesToPositions,
  graphToFlow,
} from './graph-to-flow.js';
import type { FlowEdge, FlowHighlight, FlowNode, StepModelBadge } from './graph-to-flow.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasActions } from './canvas-context.js';
import type { AiEditBadge } from './canvas-context.js';
import { ArtifactCard } from './ArtifactCard.js';
import {
  ARTIFACT_CARD_RADIUS,
  ConcurrencyBadgeContext,
  ConcurrencyHoverContext,
  ConcurrencyOverlay,
  STEP_CARD_RADIUS,
  deriveNodeConcurrencyBadges,
} from './ConcurrencyOverlay.js';
import type { FlowBox } from './ConcurrencyOverlay.js';
import { lineageFamilyLaneIds, lineageIdsOfItems } from './concurrency.js';
import { StepCard } from './StepCard.js';
import { checkConnection, describeConnectionCheck } from './edge-check.js';
import { deriveDragPortHints } from './drag-hints.js';
import { MAX_CANVAS_ZOOM, MIN_CANVAS_ZOOM, lodForZoom } from './lod.js';
import { isUsableViewportSize, unionViewportBoxes, viewportBoxForNode } from './viewport-fit.js';
import { deriveNodeStreams, runtimesFromRunView } from './run-state.js';
import type { NodeRuntime } from './run-state.js';
import { NodeCreatorPopover } from './NodeCreatorPopover.js';
import { NodeContextMenu } from './NodeContextMenu.js';
import { NodeRenameEditor } from './NodeRenameEditor.js';
import { RuntimeEdge, EdgeDisconnectContext, EdgeWarningContext } from './RuntimeEdge.js';
import type { NodeAction, NodeMenuNode } from './node-actions-types.js';
import { ARTIFACT_NODE_SIZE, STEP_NODE_SIZE, dropNodePosition, directionFromSourceNodeType } from './node-creation.js';
import type { NodeCreationChoice, NodeCreationDirection } from './node-creation.js';
import type { NodeSize, NodeSizeMap } from './node-size.js';import { hasOverlappingCards, relaxOverlaps } from './physics.js';
import type { SkillAvailability, SkillOption } from './skill-variant.js';

/**
 * The canvas.
 *
 * It owns the node and edge lists React Flow mutates while you drag, and nothing else.
 * Run state, stream buffers, previews and the LOD tier are derived from props, so a
 * refetch can never leave a stale copy of the run on screen.
 *
 * Tidy-up is not here: layout is a graph-level command, so the shell triggers it and
 * hands the resulting positions back through `positions`.
 */

export interface CanvasProps extends CanvasActions {
  graph: GraphIR;
  positions: CanvasPositions;
  run: RunView | null;
  /**
   * Replay a frozen historical graph without allowing edits (Issue #52 §3). Cards are still
   * selectable so the operator can inspect a run, but dragging, connecting and the create
   * popover are disabled.
   */
  readOnly?: boolean;
  events: readonly CanvasStreamEvent[];
  /** Called on drag stop with the full position map. */
  onPositionsChange(positions: CanvasPositions): void;
  /**
   * Called when a connection is dropped *and* the local pre-check accepted it. The shell
   * still sends it as a `connect` mutation, which the server re-validates.
   */
  onConnectEdge(source: string, target: string, slot: string, fanout: 'element' | 'whole'): void;
  /**
   * Called when a drag off a card is released on empty canvas instead of on a handle.
   *
   * The canvas picks the node kind from the source card — an artifact can only be followed
   * by a step and a step only by an artifact — so the shell receives the operator's *choice*
   * of skill or media, not a node kind, and turns it into the add + connect pair.
   */
  onCreateNode(
    sourceNodeId: string,
    direction: NodeCreationDirection,
    dropPosition: { x: number; y: number },
    choice: NodeCreationChoice,
  ): void;
  /** The skills the node-creator picker offers; empty until the palette has loaded. */
  skills: readonly SkillOption[];
  /** Which public skills currently exist, for flagging deleted-skill steps. */
  skillAvailability?: SkillAvailability;
  onError?(error: Error): void;
  /** Fetched artifact bodies, keyed by artifact node id. */
  previews: Readonly<Record<string, ArtifactPreviewResponse>>;
  previewErrors: Readonly<Record<string, string>>;
  selectedNodeId: string | null;
  /**
   * The full multi-selection id set (Issue #120 §5). When omitted the canvas falls back to
   * the single `selectedNodeId`, so existing callers keep working unchanged.
   */
  selectedNodeIds?: readonly string[];
  /** Reports the selected node ids after a click, modifier-click or Shift box-select. */
  onNodeSelectionChange?(nodeIds: string[]): void;
  highlight?: FlowHighlight;
  diagnostics?: readonly TypeDiagnostic[];
  /** Edges that are blocking a run; the canvas marks them as blocked. */
  blockedEdgeIds?: readonly string[];
  /** Per-node Skill evolution state, shown as a quiet badge on the step card. */
  evolution?: Readonly<Record<string, SkillEvolutionNodeState>>;
  /**
   * A one-shot request to bring a node or the endpoints of some edges into view.
   *
   * Keyed by `nonce` so a polling re-render with the same request cannot keep moving the
   * viewport: the effect runs once per nonce, after two animation frames so React Flow has
   * measured the cards.
   */
  focusRequest?: { nodeId?: string; edgeIds?: readonly string[]; nonce: number };
  /**
   * A one-shot request to frame an explicit flow-space box (Issue #120: focus the changed
   * area after applying an agent batch). Keyed by `nonce` so polling/re-renders never re-fit.
   */
  focusBounds?: {
    bounds: { x: number; y: number; width: number; height: number };
    padding?: number;
    duration?: number;
    nonce: number;
  };
  /**
   * Bumped by the shell when the graph should be re-framed (first load, Tidy Up, undo of a
   * layout change). React Flow's own `fitView` prop only runs on mount, so a re-layout
   * otherwise leaves cards outside the viewport.
   */
  fitViewKey?: number;
  /**
   * Bumped by the shell whenever a programmatic layout change (tidy/undo/auto-layout) lands
   * so the canvas can briefly enable the node transform transition (Issue #120 §5).
   */
  layoutAnimationKey?: number;
  /**
   * Suppress the one-shot overlap fix-up while a pending preview/hold owns the layout
   * (Issue #120 §2): a preview-triggered relax must neither persist coordinates nor mark the
   * formal graph as already relaxed.
   */
  suppressAutoRelax?: boolean;
  /**
   * The rendered size of every card, measured or estimated.
   *
   * The layout and overlap passes run in the shell (they are graph-level commands), but
   * only React Flow knows how tall a card actually drew. Reporting the map up lets Tidy Up
   * and a batch apply use the real boxes instead of a fixed 260×160 guess.
   */
  onNodeSizesChange?(sizes: NodeSizeMap): void;
  /**
   * Called when a connection gesture is refused locally, with a ready-to-show Chinese reason.
   *
   * Optional: when the shell does not surface a toast, a refused drop is simply silent — the
   * edge snaps back and no mutation is sent, which is the behaviour before this prop existed.
   */
  onRejectConnection?(message: string): void;
  /**
   * Called when the operator picks an item from a node's context menu or confirms a rename.
   * The shell turns the intent into the frozen `node-actions` mutation builders. Optional so
   * the canvas still renders (and the menu still opens) while the write path is unwired.
   */
  onNodeAction?(action: NodeAction): void;
  /** Called when the operator clicks a selected edge's 断开连线 button. Optional. */
  onDisconnectEdge?(edgeId: string): void;
  /**
   * Called whenever the edge selection changes (an edge is clicked, or cleared by a pane or
   * node click). Lets the shell mirror the selection so a global ⌫ can break the connection
   * through the same undoable mutation instead of React Flow's local delete (F2).
   */
  onEdgeSelectionChange?(edgeId: string | null): void;
  /**
   * A one-shot request to open the in-place rename editor on a node, keyed by `nonce` so a
   * repeated poll with the same request cannot keep re-opening it.
   */
  renameRequest?: { nodeId: string; nonce: number };
  /**
   * Reports the real viewport zoom whenever it changes (fit, wheel, pinch, the zoom cluster).
   * The shell uses it as the single source of truth for the displayed percentage and for
   * enabling/disabling the zoom buttons at the canvas range limits.
   */
  onViewportChange?(zoom: number): void;
  /**
   * Per-node item lists for the per-item concurrency lanes (Issue #52 stage B), keyed by
   * the concurrent step's node id. The overlay derives `×N` / aggregate progress from it;
   * absent keeps the design-mode `×N` badge.
   */
  nodeItems?: Readonly<Record<string, readonly { state: string; lineageId?: string }[]>>;
  /**
   * Authoritative planned item count per step node id (Issue #167). When present, the `×N`
   * badge, aggregate progress and waiting count use it instead of the built row count.
   */
  plannedTotalsByNode?: Readonly<Record<string, number>>;
  /** True while the selected run was started with a trial scope; artifacts get the badge. */
  trialRun?: boolean;
  /** Opens the full-screen batch review console for a concurrent step. */
  onOpenConcurrency?(nodeId: string): void;
  /**
   * Freezes a list artifact's produced items as immutable test data (Issue #52 stage B).
   * Offered from the artifact card itself, because the top bar is not where an operator
   * looks for a list they have just watched being produced.
   */
  onFreezeList?(nodeId: string): void;
  /** Frozen list ids by artifact node id, so a card can mark itself as reusable test data. */
  frozenListIds?: Readonly<Record<string, string>>;
  /**
   * Per-step model badges, keyed by step node id (Issue #63, T2-C).
   *
   * The card only draws the one-line badge; which model a step is pinned to — and whether it
   * is pinned at all — is the shell's answer, derived from the model catalogue. Omitted keeps
   * every card badge-free, which is the state before the model centre existed.
   */
  stepModelBadges?: Readonly<Record<string, StepModelBadge>>;
  /**
   * Per-step AI single-step edit badges (Issue #82 WP2B), keyed by step node id. The shell
   * derives them from `GET /step-edit-tasks?graphId=` so a refresh restores the badge without
   * the drawer open. Omitted keeps every card badge-free.
   */
  aiEditByNode?: Readonly<Record<string, AiEditBadge>>;
  /**
   * Artifact node ids whose stored result predates the current definition (Issue #83 3A).
   * Derived read-only by the shell from the run snapshot vs the current draft; the canvas only
   * renders the light mark and never clears the old content.
   */
  definitionStaleArtifactIds?: ReadonlySet<string>;
  /**
   * Display names for MCP servers by id (Issue #89). The shell resolves them from the settings
   * catalogue so an MCP card prints the readable name; absent, the card falls back to the id.
   */
  mcpServerNames?: Readonly<Record<string, string>>;
}

interface CanvasSurfaceProps extends CanvasProps {
  /** Forwarded from the `Canvas` wrapper so the shell can drive the zoom buttons. */
  canvasHandleRef?: Ref<CanvasHandle>;
}

const NODE_TYPES = { [ARTIFACT_NODE_TYPE]: ArtifactCard, [STEP_NODE_TYPE]: StepCard };
const EDGE_TYPES = { slc: RuntimeEdge };

/**
 * Grid snap plus a wide connection radius is the magnetic behaviour: a connection
 * dropped near a handle is captured by it instead of requiring a pixel-perfect hit.
 */
const SNAP_GRID: [number, number] = [16, 16];
const CONNECTION_RADIUS = 48;

/**
 * How long the imperative zoom buttons animate for. Short enough to feel immediate, long
 * enough to read as a transition rather than a jump.
 */
const ZOOM_STEP_DURATION = 160;

/** How long the programmatic-layout transition stays enabled before auto-clearing. */
const LAYOUT_ANIMATION_MS = 260;

/** Keys that extend a node selection by click: Shift, Cmd and Ctrl (Issue #120 §5). */
const MULTI_SELECTION_KEYS = ['Shift', 'Meta', 'Control'];

/**
 * The imperative handle the shell drives the canvas zoom with.
 *
 * The zoom cluster lives outside the canvas row, so it cannot reach React Flow's instance
 * directly. Both directions still go through this one handle, which calls React Flow's own
 * `zoomIn`/`zoomOut` — those anchor on the viewport centre and clamp to the canvas zoom range.
 */
export interface CanvasHandle {
  /** Zoom in about the viewport centre, animated. */
  zoomIn(): void;
  /** Zoom out about the viewport centre, animated. */
  zoomOut(): void;
  /** Current React Flow viewport, so the shell can snapshot it before a preview opens. */
  getViewport(): { x: number; y: number; zoom: number };
  /** Restore a saved viewport, used when discarding a preview (no network write). */
  setViewport(viewport: { x: number; y: number; zoom: number }): void;
}

/**
 * How far a press must travel before it counts as dragging off a handle rather than a click.
 *
 * A handle click is a real interaction (it selects, and on some cards opens the inspector), so
 * it must not be mistaken for "drag to create"; a few pixels of jitter is not intent.
 */
const DRAG_THRESHOLD = 6;

/**
 * How many animation frames a focus/fit will wait for the target node and the canvas
 * container to be measured. Half a second is far longer than a layout pass, but short
 * enough that a genuinely missing node gives up instead of retrying forever.
 */
const FIT_RETRY_FRAMES = 30;

function CanvasSurface(props: CanvasSurfaceProps) {
  const {
    graph,
    positions,
    run,
    readOnly,
    events,
    onPositionsChange,
    onConnectEdge,
    onCreateNode,
    skills,
    skillAvailability,
    onError,
    previews,
    previewErrors,
    selectedNodeId,
    selectedNodeIds,
    onNodeSelectionChange,
    highlight,
    diagnostics,
    blockedEdgeIds,
    evolution,
    onRerun,
    onAbort,
    onSteer,
    onRuntimeSteer,
    onDecision,
    onOpenTrace,
    onOpenAgent,
    onDiagnoseFailure,
    onOpenAlignment,
    onOpenReview,
    onOpenLogin,
    onOpenLiveWatch,
    onOpenStalled,
    onOpenInterruption,
    onOpenSettings,
    onOpenEvolution,
    onOpenEvolutionRecord,
    onRestoreEvolution,
    onSelectNode,
    onEditArtifactType,
    onEditSourceInput,
    onUploadSourceAsset,
    onLoadPreview,
    onOpenEdgeWarning,
    onCopyArtifactText,
    onOpenCompareOriginal,
    onRestoreOriginal,
    onOpenBranchCompare,
    onReplaceArtifact,
    onNodeSizesChange,
    onRejectConnection,
    onNodeAction,
    onDisconnectEdge,
    onEdgeSelectionChange,
    renameRequest,
    focusBounds,
    layoutAnimationKey,
    suppressAutoRelax,
    onViewportChange,
    canvasHandleRef,
    nodeItems,
    plannedTotalsByNode,
    trialRun,
    onOpenConcurrency,
    onFreezeList,
    frozenListIds,
    stepModelBadges,
    aiEditByNode,
    definitionStaleArtifactIds,
    mcpServerNames,
  } = props;

  // The node an in-flight connection was dragged from, so every candidate card can report
  // whether it would accept the drop. Null when no connection is being dragged.
  const [dragSourceId, setDragSourceId] = useState<string | null>(null);

  /**
   * The connection the operator picked, as an id rather than a flag on the edge.
   *
   * The selected edge must survive a `derived` rebuild: selecting an edge drops the node
   * selection in the shell, and that prop change re-runs `graphToFlow`, whose edges carry no
   * selection. Keeping the id here and folding it into every derived edge list is what makes
   * the 断开连线 button stay put instead of vanishing under the operator's pointer.
   */
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const flowWrapRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const layoutAnimationTimerRef = useRef<number | null>(null);

  const clearLayoutAnimation = useCallback(() => {
    if (layoutAnimationTimerRef.current !== null) {
      window.clearTimeout(layoutAnimationTimerRef.current);
      layoutAnimationTimerRef.current = null;
    }
    flowWrapRef.current?.classList.remove('slc-canvas--animating');
  }, []);

  const derived = useMemo(
    () =>
      graphToFlow(graph, positions, {
        highlight: highlight ?? emptyHighlight(),
        selectedNodeId,
        ...(selectedNodeIds === undefined ? {} : { selectedNodeIds }),
        run,
        ...(blockedEdgeIds === undefined ? {} : { blockedEdgeIds }),
        ...(skillAvailability === undefined ? {} : { skillAvailability }),
        ...(stepModelBadges === undefined ? {} : { stepModelBadges }),
        ...(definitionStaleArtifactIds === undefined ? {} : { definitionStaleArtifactIds }),
        ...(mcpServerNames === undefined ? {} : { mcpServerNames }),
        ...(dragSourceId === null
          ? {}
          : { portHints: deriveDragPortHints(graph, dragSourceId) }),
      }),
    [
      graph,
      positions,
      highlight,
      selectedNodeId,
      selectedNodeIds,
      blockedEdgeIds,
      run,
      dragSourceId,
      skillAvailability,
      stepModelBadges,
      definitionStaleArtifactIds,
      mcpServerNames,
    ],
  );
  // The rendered edge list: the derived lines plus the one selection, recomputed from the id
  // so no other pass (a poll, a re-selected node, a diff apply) can quietly clear it.
  const derivedEdges = useMemo(
    () => applyEdgeSelection(derived.edges, selectedEdgeId),
    [derived, selectedEdgeId],
  );
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>(derived.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<FlowEdge>(derivedEdges);

  const viewport = useViewport();
  const { zoom } = viewport;
  const lod = lodForZoom(zoom);
  const [hoveredLaneId, setHoveredLaneId] = useState<string | null>(null);

  // Report the real viewport zoom up so the shell's percentage indicator and the zoom
  // buttons' disabled state are driven by what the canvas is actually showing. Non-finite
  // zoom (React Flow's transient NaN during a zero-size fit) is skipped rather than shown.
  useEffect(() => {
    if (Number.isFinite(zoom)) onViewportChange?.(zoom);
  }, [zoom, onViewportChange]);

  // The saved draft is the source of truth for the graph and its positions. This runs
  // when either is replaced — including after a tidy-up — and never on a stream frame,
  // because those do not change either prop's identity.
  useEffect(() => {
    setNodes(derived.nodes);
    setEdges(derivedEdges);
  }, [derived, derivedEdges, setNodes, setEdges]);


  const runtimes = useMemo<Record<string, NodeRuntime>>(
    () => (run === null ? {} : runtimesFromRunView(run)),
    [run],
  );
  const streams = useMemo(() => deriveNodeStreams(events, graph), [events, graph]);

  /**
   * A fingerprint of every card React Flow has measured.
   *
   * Sizes, not positions: a drag changes the node list on every frame while every box stays
   * the same, so this string is what lets the two effects below skip that work. The graph id
   * is part of it because a graph switch replaces every node and must re-report even when the
   * new cards happen to measure the same.
   */
  const measuredSignature = useMemo(
    () => `${graph.graphId}|${measuredSignatureOf(nodes)}`,
    [graph.graphId, nodes],
  );
  const measuredCount = useMemo(() => countMeasured(nodes), [nodes]);
  const dragging = useMemo(() => nodes.some((node) => node.dragging === true), [nodes]);
  // Flow-coordinate boxes for the concurrency overlay. Measured sizes when React Flow has
  // them, otherwise the real card fallback dimensions (276/232) so swimlanes never jump
  // narrower-then-wider on the first frame. Diff ghost nodes are tagged so swimlanes skip them.
  const flowBoxes = useMemo<Record<string, FlowBox>>(() => {
    const boxes: Record<string, FlowBox> = {};
    for (const node of nodes) {
      const isArtifact = node.type === ARTIFACT_NODE_TYPE;
      const fallback = isArtifact ? ARTIFACT_NODE_SIZE : STEP_NODE_SIZE;
      const measured = node.measured;
      const width =
        measured?.width !== undefined && measured.width > 0 ? measured.width : fallback.width;
      const height =
        measured?.height !== undefined && measured.height > 0 ? measured.height : fallback.height;
      const ghost =
        node.data.ghost === true ||
        (typeof node.className === 'string' && node.className.includes('slc-node--removed'));
      boxes[node.id] = {
        id: node.id,
        x: node.position.x,
        y: node.position.y,
        width,
        height,
        radius: isArtifact ? ARTIFACT_CARD_RADIUS : STEP_CARD_RADIUS,
        ...(ghost ? { ghost: true } : {}),
      };
    }
    return boxes;
  }, [nodes]);

  const ghostNodeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const node of highlight?.removedNodes ?? []) ids.add(node.id);
    return ids;
  }, [highlight]);

  const concurrencyBadgeValue = useMemo(
    () => ({
      badgesByNode: deriveNodeConcurrencyBadges(graph, nodeItems, ghostNodeIds, plannedTotalsByNode),
      onHoverLane: setHoveredLaneId,
      ...(onOpenConcurrency === undefined ? {} : { onOpenConcurrency }),
      readOnly: readOnly === true,
    }),
    [graph, nodeItems, ghostNodeIds, plannedTotalsByNode, onOpenConcurrency, readOnly],
  );

  const lineageIds = useMemo(() => lineageIdsOfItems(nodeItems), [nodeItems]);
  const litLaneIds = useMemo(
    () => lineageFamilyLaneIds(graph, hoveredLaneId, lineageIds),
    [graph, hoveredLaneId, lineageIds],
  );
  const concurrencyHoverValue = useMemo(
    () => ({ hoveredLaneId, litLaneIds }),
    [hoveredLaneId, litLaneIds],
  );

  /** The rendered node list, for the effects that must read it without depending on it. */
  const nodesRef = useRef(nodes);
  useEffect(() => {
    nodesRef.current = nodes;
  }, [nodes]);

  /**
   * Programmatic layout animation window (Issue #120 §5).
   *
   * The shell bumps `layoutAnimationKey` in the same render that adopts new coordinates, so
   * the class is applied before paint and the transform transition actually runs. It is
   * cleared after a short window, on unmount, and immediately when a drag begins.
   */
  const handledLayoutAnimationRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (layoutAnimationKey === undefined) return;
    if (handledLayoutAnimationRef.current === layoutAnimationKey) return;
    handledLayoutAnimationRef.current = layoutAnimationKey;
    if (layoutAnimationKey <= 0) return;
    if (draggingRef.current || nodesRef.current.some((node) => node.dragging === true)) return;
    const wrapper = flowWrapRef.current;
    if (wrapper === null) return;
    if (layoutAnimationTimerRef.current !== null) {
      window.clearTimeout(layoutAnimationTimerRef.current);
    }
    wrapper.classList.add('slc-canvas--animating');
    layoutAnimationTimerRef.current = window.setTimeout(() => {
      layoutAnimationTimerRef.current = null;
      wrapper.classList.remove('slc-canvas--animating');
    }, LAYOUT_ANIMATION_MS);
  }, [layoutAnimationKey]);
  useEffect(() => () => clearLayoutAnimation(), [clearLayoutAnimation]);

  /**
   * The boxes React Flow has actually measured, rebuilt only when one of them changed.
   *
   * The shell receives measurements and nothing else: an estimate mixed in here would be
   * indistinguishable from a measurement downstream, and Tidy Up would then be positioning
   * cards from numbers nobody ever drew.
   */
  const measuredSizesRef = useRef<{ signature: string; sizes: NodeSizeMap }>({
    signature: '',
    sizes: new Map(),
  });
  useEffect(() => {
    if (measuredSizesRef.current.signature === measuredSignature) return;
    const sizes = new Map<string, NodeSize>();
    for (const node of nodes) {
      const size = measuredSizeOf(node);
      if (size !== null) sizes.set(node.id, size);
    }
    measuredSizesRef.current = { signature: measuredSignature, sizes };
    onNodeSizesChange?.(sizes);
  }, [nodes, measuredSignature, onNodeSizesChange]);

  /**
   * One gentle overlap fix-up per graph, once the cards have been measured.
   *
   * ELK and the estimate lay out a graph before any card exists, so a card that draws taller
   * than its estimate can land on its neighbour. This is the correction, and it is
   * deliberately narrow: it runs at most once per graph identity, never while a card is
   * being dragged, and only when the measured boxes actually overlap — so it cannot undo a
   * hand-placed layout or fight a drag.
   */
  const autoRelaxedForRef = useRef<GraphIR | null>(null);
  useEffect(() => {
    if (suppressAutoRelax === true) return;
    if (autoRelaxedForRef.current === graph) return;
    if (nodes.length === 0 || measuredCount < nodes.length) return;
    if (dragging) return;
    const frame = requestAnimationFrame(() => {
      if (autoRelaxedForRef.current === graph) return;
      autoRelaxedForRef.current = graph;
      const sizes = measuredSizesRef.current.sizes;
      // The positions the cards are *drawn* at, not the persisted map: right after a batch
      // apply the saved positions can still be empty while every card is already on screen,
      // and relaxing an empty map would decide there is nothing to do.
      const current = flowNodesToPositions(nodesRef.current);
      if (!hasOverlappingCards(current, { nodeSizes: sizes })) return;
      onPositionsChange(relaxOverlaps(current, { nodeSizes: sizes }));
    });
    return () => cancelAnimationFrame(frame);
  }, [graph, measuredSignature, measuredCount, dragging, onPositionsChange, suppressAutoRelax]);

  // Dragging must feel zero-latency: remove the programmatic transition the instant a drag
  // starts, and keep it off for the whole gesture (Issue #120 §5).
  const handleDragStart = useCallback(() => {
    draggingRef.current = true;
    clearLayoutAnimation();
  }, [clearLayoutAnimation]);

  // The full node list, not just the dragged ones: `onPositionsChange` replaces the
  // position map, so reporting a partial map would erase every other card's position.
  const handleDragStop = useCallback(() => {
    draggingRef.current = false;
    clearLayoutAnimation();
    // The operator just placed these cards by hand, so the automatic fix-up has had its
    // chance for this graph: re-running it here would slide the cards out from under the
    // pointer that moved them. A drag inside a preview/hold must not mark the formal graph
    // as relaxed, because discard restores its original layout.
    if (suppressAutoRelax !== true) autoRelaxedForRef.current = graph;
    onPositionsChange(flowNodesToPositions(nodes));
  }, [clearLayoutAnimation, graph, nodes, onPositionsChange, suppressAutoRelax]);

  /**
   * The local pre-check.
   *
   * `isValidConnection` runs while the pointer moves, so a red refusal is visible before
   * the drop instead of after it. It is the same pure function the drop handler uses, so
   * the preview and the outcome cannot disagree.
   */
  const isValidConnection = useCallback(
    (connection: Connection | FlowEdge) =>
      checkConnection(graph, { source: connection.source, target: connection.target }).accepted,
    [graph],
  );

  const handleConnect = useCallback(
    (connection: Connection) => {
      setDragSourceId(null);
      const check = checkConnection(graph, {
        source: connection.source,
        target: connection.target,
      });
      // A refused connection never reaches the server: the whole point of the local check
      // is that an incompatible drop does not land and then have to be undone.
      if (!check.accepted || check.slot === null) {
        onRejectConnection?.(
          describeConnectionCheck(graph, { source: connection.source, target: connection.target }),
        );
        return;
      }
      onConnectEdge(connection.source, connection.target, check.slot, check.fanout);
    },
    [graph, onConnectEdge, onRejectConnection],
  );

  /**
   * A drag that starts on a source handle and ends on empty canvas builds the opposite card.
   *
   * React Flow has no concept of "connect to empty space": `onConnect` only fires when a
   * connection lands on a handle, so a drop on the pane is otherwise just a cancelled drag.
   * The start is captured here and the end decides — if `toNode` is null the operator let go
   * over the background, which is the signal to open the picker rather than give up.
   */
  const {
    screenToFlowPosition,
    flowToScreenPosition,
    fitView,
    fitBounds,
    zoomIn,
    zoomOut,
    getViewport: readViewport,
    setViewport: applyViewport,
  } = useReactFlow();
  // The shell's zoom cluster drives the real viewport through this handle — React Flow owns
  // the anchor (viewport centre) and the min/max clamp, so the buttons cannot drift out of
  // sync with wheel/pinch/fit zoom.
  useImperativeHandle(
    canvasHandleRef,
    () => ({
      zoomIn: () => {
        void zoomIn({ duration: ZOOM_STEP_DURATION });
      },
      zoomOut: () => {
        void zoomOut({ duration: ZOOM_STEP_DURATION });
      },
      getViewport: () => readViewport(),
      setViewport: (next) => {
        void applyViewport(next);
      },
    }),
    [zoomIn, zoomOut, readViewport, applyViewport],
  );
  // The ReactFlow root, measured by a ResizeObserver so a fit can be re-run once the
  // docked agent panel finishes collapsing/expanding the canvas width.
  const fitPendingRef = useRef(false);
  const currentViewportSize = useCallback((): { width: number; height: number } | null => {
    const element = flowWrapRef.current;
    if (element === null) return null;
    const width = element.clientWidth;
    const height = element.clientHeight;
    return isUsableViewportSize(width, height) ? { width, height } : null;
  }, []);
  // Re-frame the whole graph when the shell asks for it. Deferred by two animation frames
  // so both the new node positions *and* the container width (which changes when the
  // right-hand panel opens/closes) are settled before React Flow measures them — fitting a
  // frame too early used the stale, wider width and clipped the right-hand nodes under the
  // panel.
  useEffect(() => {
    if (props.fitViewKey === undefined) return;
    fitPendingRef.current = true;
    let first = 0;
    let second = 0;
    let retry = 0;
    let attempts = 0;
    const run = (): void => {
      if (!fitPendingRef.current) return;
      // A hidden/zero-width canvas makes React Flow divide by zero while fitting; wait for a
      // drawable viewport instead of writing a NaN zoom into the store.
      if (currentViewportSize() === null) {
        attempts += 1;
        if (attempts < FIT_RETRY_FRAMES) retry = requestAnimationFrame(run);
        else fitPendingRef.current = false;
        return;
      }
      // A fixed pixel padding, not a percentage: @xyflow/system turns '15%' into
      // 0.15 × viewport on *each* side, which on a 1280-wide canvas strips ~30% of the
      // usable area and drags a typical multi-branch failure graph's fit zoom below
      // OVERVIEW_MAX_ZOOM (0.4) — hiding the card recovery buttons until the operator
      // zooms in. 48px keeps the comfortable gutter without over-compressing mid-size
      // canvases, and is negligible relative to a very large graph, so its whole-graph
      // fit stays intact. Same value on all three fit paths below and fitViewOptions.
      void fitView({ padding: '48px', duration: 200 });
    };
    first = requestAnimationFrame(() => {
      second = requestAnimationFrame(run);
    });
    // Stop honouring late resize events shortly after; otherwise a later window resize
    // would keep snapping the view back to the whole graph.
    const settle = window.setTimeout(() => {
      fitPendingRef.current = false;
    }, 400);
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
      cancelAnimationFrame(retry);
      window.clearTimeout(settle);
    };
  }, [props.fitViewKey, fitView, currentViewportSize]);

  /**
   * One-shot viewport focus for a node or a set of edges.
   *
   * The `nonce` is the identity of the request: polling can hand us a fresh object with the
   * same nonce on every tick, and re-framing the canvas on each tick would fight the
   * operator's pan. Marking the nonce inside the second frame keeps a re-render from
   * cancelling a pending focus before it runs.
   */
  const handledFocusNonce = useRef<number | null>(null);
  useEffect(() => {
    const request = props.focusRequest;
    if (request === undefined) return;
    const nonce = request.nonce;
    if (handledFocusNonce.current === nonce) return;
    let frame = 0;
    let cancelled = false;
    let attempts = 0;

    const finish = (): void => {
      handledFocusNonce.current = nonce;
    };

    /**
     * Resolve the requested nodes into finite boxes, then fit only once both the canvas and
     * the card have a real size. A just-opened drawer can collapse the canvas for a frame,
     * and a freshly loaded run can render its cards a frame later; fitting during that gap
     * was what produced the `zoom = NaN` white screen.
     */
    const run = (): void => {
      if (cancelled || handledFocusNonce.current === nonce) return;
      if (currentViewportSize() === null) {
        attempts += 1;
        if (attempts < FIT_RETRY_FRAMES) frame = requestAnimationFrame(run);
        else finish();
        return;
      }

      const currentNodes = nodesRef.current;
      const edgeNodeIds = new Set<string>();
      for (const edgeId of request.edgeIds ?? []) {
        const edge = graph.edges.find((candidate) => candidate.id === edgeId);
        if (edge === undefined) continue;
        edgeNodeIds.add(edge.source);
        edgeNodeIds.add(edge.target);
      }

      let box: ReturnType<typeof unionViewportBoxes> = null;
      if (edgeNodeIds.size === 0) {
        const nodeId = request.nodeId;
        if (nodeId === undefined || !graph.nodes.some((node) => node.id === nodeId)) {
          finish();
          return;
        }
        const flowNode = currentNodes.find((candidate) => candidate.id === nodeId);
        const fallback = flowNode?.type === ARTIFACT_NODE_TYPE ? ARTIFACT_NODE_SIZE : STEP_NODE_SIZE;
        box = viewportBoxForNode(flowNode, fallback);
      } else {
        if (request.nodeId !== undefined) edgeNodeIds.add(request.nodeId);
        const boxes = [...edgeNodeIds].map((nodeId) => {
          const flowNode = currentNodes.find((candidate) => candidate.id === nodeId);
          if (flowNode === undefined) return null;
          const fallback =
            flowNode.type === ARTIFACT_NODE_TYPE ? ARTIFACT_NODE_SIZE : STEP_NODE_SIZE;
          return viewportBoxForNode(flowNode, fallback);
        });
        box = unionViewportBoxes(boxes);
      }

      if (box === null) {
        attempts += 1;
        if (attempts < FIT_RETRY_FRAMES) frame = requestAnimationFrame(run);
        else finish();
        return;
      }
      finish();
      void fitBounds(box, { padding: 0.35, duration: 250 });
    };

    frame = requestAnimationFrame(run);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [props.focusRequest, graph, fitView, fitBounds, currentViewportSize]);

  /**
   * One-shot explicit box focus (Issue #120): fit the changed area after an agent batch lands.
   * Waits for a drawable viewport just like focusRequest, and ignores a replayed nonce.
   */
  const handledFocusBoundsNonce = useRef<number | null>(null);
  useEffect(() => {
    if (focusBounds === undefined) return;
    const nonce = focusBounds.nonce;
    if (handledFocusBoundsNonce.current === nonce) return;
    let frame = 0;
    let cancelled = false;
    let attempts = 0;
    const run = (): void => {
      if (cancelled || handledFocusBoundsNonce.current === nonce) return;
      if (currentViewportSize() === null) {
        attempts += 1;
        if (attempts < FIT_RETRY_FRAMES) frame = requestAnimationFrame(run);
        else handledFocusBoundsNonce.current = nonce;
        return;
      }
      handledFocusBoundsNonce.current = nonce;
      void fitBounds(focusBounds.bounds, {
        padding: focusBounds.padding ?? 0.35,
        duration: focusBounds.duration ?? 250,
      });
    };
    frame = requestAnimationFrame(run);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [focusBounds, fitBounds, currentViewportSize]);

  // While a fit is pending, refit whenever the canvas width changes (panel open/close), so
  // the frame is computed against the width the nodes are actually drawn into.
  useEffect(() => {
    const element = flowWrapRef.current;
    if (element === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!fitPendingRef.current) return;
      requestAnimationFrame(() => {
        if (fitPendingRef.current && currentViewportSize() !== null) {
          void fitView({ padding: '48px', duration: 0 });
        }
      });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [fitView, currentViewportSize]);
  const dragOrigin = useRef<{
    nodeId: string;
    direction: NodeCreationDirection;
    start: { x: number; y: number };
  } | null>(null);
  const [pendingCreate, setPendingCreate] = useState<{
    nodeId: string;
    direction: NodeCreationDirection;
    anchor: { x: number; y: number };
    flow: { x: number; y: number };
    upstream: DataTypeSpec | null;
    /** The source step's output media, to recommend when building the artifact. */
    stepOutputMedia: MediaKind | null;
  } | null>(null);

  const handleConnectStart = useCallback(
    (event: MouseEvent | TouchEvent, params: OnConnectStartParams) => {
      dragOrigin.current = null;
      setDragSourceId(null);
      if (params.nodeId === null || params.handleType !== 'source') return;
      const source = graph.nodes.find((node) => node.id === params.nodeId);
      if (source === undefined) return;
      // Only a source handle builds a card, and the kind it builds is its own opposite.
      const direction = directionFromSourceNodeType(source.nodeType);
      if (direction === null) return;
      dragOrigin.current = { nodeId: params.nodeId, direction, start: eventPoint(event) };
      // Light up every candidate card while the connection is in flight.
      setDragSourceId(params.nodeId);
    },
    [graph],
  );

  const handleConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, connectionState: FinalConnectionState) => {
      const origin = dragOrigin.current;
      dragOrigin.current = null;
      setDragSourceId(null);
      // A connection that reached a node is handled by `onConnect` when compatible. When it
      // reached an incompatible node `onConnect` never fires; tell the operator why, then stop
      // (a card is only created for a drop on empty canvas).
      if (connectionState.toNode !== null) {
        if (origin !== null) {
          const targetId = connectionState.toNode.id;
          const check = checkConnection(graph, {
            source: origin.nodeId,
            target: targetId,
          });
          if (!check.accepted) {
            onRejectConnection?.(
              describeConnectionCheck(graph, { source: origin.nodeId, target: targetId }),
            );
          }
        }
        return;
      }
      if (origin === null) return;

      const point = eventPoint(event);
      // A click that never left the handle also ends with no target; without this the picker
      // would pop open every time the operator merely tapped a handle to inspect it.
      if (Math.hypot(point.x - origin.start.x, point.y - origin.start.y) < DRAG_THRESHOLD) return;

      const upstream =
        origin.direction === 'artifact_to_step'
          ? artifactTypeOf(graph, origin.nodeId)
          : null;
      const stepOutputMedia =
        origin.direction === 'step_to_artifact' ? stepOutputMediaOf(graph, origin.nodeId) : null;
      setPendingCreate({
        nodeId: origin.nodeId,
        direction: origin.direction,
        anchor: point,
        flow: screenToFlowPosition(point),
        upstream,
        stepOutputMedia,
      });
    },
    [graph, screenToFlowPosition, onRejectConnection],
  );

  const chooseFromPopover = useCallback(
    (choice: NodeCreationChoice) => {
      const pending = pendingCreate;
      if (pending === null) return;
      setPendingCreate(null);
      // Centre the new card on the drop point; the card's size is fixed per kind.
      const size = pending.direction === 'artifact_to_step' ? STEP_NODE_SIZE : ARTIFACT_NODE_SIZE;
      onCreateNode(pending.nodeId, pending.direction, dropNodePosition(pending.flow, size), choice);
    },
    [pendingCreate, onCreateNode],
  );

  /*
   * Edge selection and the node context menu.
   *
   * Both are view-local: they decide what the canvas draws, never what the graph is. A
   * selected edge shows its 断开连线 button; a right-clicked node shows its menu. Neither
   * mutates on its own — the menu's clicks leave as `onNodeAction`, the disconnect button
   * as `onDisconnectEdge`.
   */
  const [contextMenu, setContextMenu] = useState<{
    nodeId: string;
    x: number;
    y: number;
  } | null>(null);
  const [renameEditor, setRenameEditor] = useState<{
    nodeId: string;
    anchor: { x: number; y: number };
  } | null>(null);

  const handleEdgeClick = useCallback(
    (_event: ReactMouseEvent, edge: FlowEdge) => {
      setContextMenu(null);
      // Only a plain data edge can be cut from the line itself: a branch/loop/prune edge and
      // a diff ghost are structural edits, so clicking one must not arm 断开连线.
      const deletable = edge.data?.kind === 'data' && edge.data?.ghost !== true;
      const nextId = deletable ? edge.id : null;
      setSelectedEdgeId(nextId);
      onEdgeSelectionChange?.(nextId);
      // React Flow also marks the clicked edge selected on its own; for a non-deletable edge
      // that highlight has to be taken back, or it outlives the selection it belongs to.
      setEdges((current) => applyEdgeSelection(current, nextId));
    },
    [setEdges, onEdgeSelectionChange],
  );

  // A connection that is no longer in the graph cannot stay selected: the shell clears its
  // own mirror when it cuts one, but the cut may arrive from a shortcut or an undo, and a
  // stale id here would re-arm 断开连线 the moment an undo put the line back.
  useEffect(() => {
    if (selectedEdgeId === null) return;
    if (derived.edges.some((edge) => edge.id === selectedEdgeId)) return;
    setSelectedEdgeId(null);
    onEdgeSelectionChange?.(null);
  }, [derived, selectedEdgeId, onEdgeSelectionChange]);

  const handlePaneClick = useCallback(() => {
    onSelectNode(null);
    setSelectedEdgeId(null);
    onEdgeSelectionChange?.(null);
    setContextMenu(null);
    setEdges((current) => applyEdgeSelection(current, null));
  }, [onSelectNode, setEdges, onEdgeSelectionChange]);

  const handleNodeClick = useCallback(
    (event: ReactMouseEvent, node: FlowNode) => {
      const multiSelect = event.shiftKey || event.metaKey || event.ctrlKey;
      // A plain click keeps the existing single-node drawer semantics. A modifier click lets
      // React Flow toggle the node in its selection set and reports the result through
      // `onSelectionChange`, so the shell decides whether the drawer stays open.
      if (!multiSelect) onSelectNode(node.id);
      // Selecting a node drops any edge selection: React Flow still draws the edge as
      // selected otherwise, and Delete would have two candidate targets.
      setSelectedEdgeId(null);
      onEdgeSelectionChange?.(null);
      setEdges((current) => applyEdgeSelection(current, null));
    },
    [onSelectNode, setEdges, onEdgeSelectionChange],
  );

  // React Flow re-runs its SelectionListener effect whenever `onSelectionChange`'s identity
  // changes, and our handler's identity used to change with every shell selection update. That
  // turned a programmatic clear (closing the drawer / Esc) into a feedback loop: the external
  // clear changed the callback identity while React Flow's own node lookup still reported the
  // old selected node, so the effect echoed that stale node back and the shell re-selected it.
  // Keep the handler identity stable and read the latest ids from a ref so the dedupe guard
  // still compares against the current shell state.
  const selectedIdsRef = useRef<readonly string[]>(
    selectedNodeIds ?? (selectedNodeId === null ? [] : [selectedNodeId]),
  );
  selectedIdsRef.current = selectedNodeIds ?? (selectedNodeId === null ? [] : [selectedNodeId]);
  const handleSelectionChange = useCallback(
    (params: OnSelectionChangeParams<FlowNode, FlowEdge>) => {
      if (onNodeSelectionChange === undefined) return;
      const ids: string[] = [];
      for (const node of params.nodes) {
        if (node.selectable === false || node.data.ghost === true) continue;
        ids.push(node.id);
      }
      const currentIds = selectedIdsRef.current;
      if (ids.length === currentIds.length && ids.every((id) => currentIds.includes(id))) {
        return;
      }
      onNodeSelectionChange(ids);
    },
    [onNodeSelectionChange],
  );

  const handleNodeContextMenu = useCallback(
    (event: ReactMouseEvent, node: FlowNode) => {
      // Replace the browser menu with ours, positioned at the pointer.
      event.preventDefault();
      setContextMenu({ nodeId: node.id, x: event.clientX, y: event.clientY });
    },
    [],
  );

  const handlePaneContextMenu = useCallback((event: ReactMouseEvent | MouseEvent) => {
    event.preventDefault();
    setContextMenu(null);
  }, []);

  // A one-shot rename request from the shell opens the in-place editor, keyed by nonce so a
  // repeated poll cannot keep re-opening it.
  const handledRenameNonce = useRef<number | null>(null);
  useEffect(() => {
    if (renameRequest === undefined) return;
    if (handledRenameNonce.current === renameRequest.nonce) return;
    handledRenameNonce.current = renameRequest.nonce;
    const node = graph.nodes.find((candidate) => candidate.id === renameRequest.nodeId);
    if (node === undefined) return;
    const point = positions[renameRequest.nodeId] ?? { x: 0, y: 0 };
    const screen = flowToScreenPosition(point);
    setRenameEditor({ nodeId: renameRequest.nodeId, anchor: { x: screen.x, y: screen.y } });
  }, [renameRequest, graph, positions, flowToScreenPosition]);

  const menuNode = contextMenu === null ? null : menuNodeOf(graph, contextMenu.nodeId);
  const renameNode =
    renameEditor === null
      ? null
      : (graph.nodes.find((candidate) => candidate.id === renameEditor.nodeId) ?? null);

  const runtimeValue = useMemo(
    () => ({
      onRerun,
      onDiagnoseFailure,
      onAbort,
      onSteer,
      onRuntimeSteer,
      onDecision,
      onOpenTrace,
      onOpenAgent,
      onOpenReview,
      onOpenLogin,
      onOpenLiveWatch,
      onOpenStalled,
      onOpenInterruption,
      onOpenSettings,
      onOpenEvolution,
      onOpenEvolutionRecord,
      onRestoreEvolution,
      onSelectNode,
      onEditArtifactType,
      onEditSourceInput,
      onUploadSourceAsset,
      onLoadPreview,
      onOpenEdgeWarning,
      onCopyArtifactText,
      onOpenCompareOriginal,
      onRestoreOriginal,
      onOpenBranchCompare,
      onReplaceArtifact,
      onOpenAlignment,
      onFreezeList,
      graph,
      // The in-card concurrency progress panel reads the same per-item lists the overlay
      // badges do, so a step card and its ×N badge can never disagree.
      ...(nodeItems === undefined ? {} : { nodeItems }),
      ...(plannedTotalsByNode === undefined ? {} : { plannedTotalsByNode }),
      ...(frozenListIds === undefined ? {} : { frozenListIds }),
      ...(aiEditByNode === undefined ? {} : { aiEditByNode }),
      runId: run?.runId ?? null,
      runStatus: run?.status,
      lod,
      runtimes,
      streams,
      evolution,
      previews,
      previewErrors,
      selectedNodeId,
      readOnly: readOnly === true,
      trialRun: trialRun === true,
      highlight: highlight ?? emptyHighlight(),
      diagnostics: diagnostics ?? [],
    }),
    [
      onRerun,
      onDiagnoseFailure,
      onAbort,
      onSteer,
      onRuntimeSteer,
      onDecision,
      onOpenTrace,
      onOpenAgent,
      onOpenReview,
      onOpenLogin,
      onOpenLiveWatch,
      onOpenStalled,
      onOpenInterruption,
      onOpenSettings,
      onOpenEvolution,
      onOpenEvolutionRecord,
      onRestoreEvolution,
      onSelectNode,
      onEditArtifactType,
      onEditSourceInput,
      onUploadSourceAsset,
      onLoadPreview,
      onOpenEdgeWarning,
      onCopyArtifactText,
      onOpenCompareOriginal,
      onRestoreOriginal,
      onOpenBranchCompare,
      onReplaceArtifact,
      graph,
      run,
      lod,
      runtimes,
      streams,
      evolution,
      previews,
      previewErrors,
      selectedNodeId,
      readOnly,
      trialRun,
      highlight,
      diagnostics,
      nodeItems,
      plannedTotalsByNode,
      frozenListIds,
      onFreezeList,
      onOpenAlignment,
      aiEditByNode,
      onRuntimeSteer,
    ],
  );

  return (
    <CanvasRuntimeContext.Provider value={runtimeValue}>
      <div ref={flowWrapRef} className="slc-canvas relative h-full w-full">
      <div className="relative z-10 h-full w-full">
      <EdgeDisconnectContext.Provider value={readOnly === true ? null : (onDisconnectEdge ?? null)}>
      <EdgeWarningContext.Provider
        value={
          readOnly === true
            ? null
            : {
                ...(onOpenAlignment === undefined ? {} : { onOpenAlignment }),
                ...(onOpenEdgeWarning === undefined ? {} : { onOpenEdgeWarning }),
              }
        }
      >
      <ConcurrencyBadgeContext.Provider value={concurrencyBadgeValue}>
      <ConcurrencyHoverContext.Provider value={concurrencyHoverValue}>
      <ReactFlow
        className="slc-flow"
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeDragStart={readOnly === true ? undefined : handleDragStart}
        onNodeDragStop={readOnly === true ? undefined : handleDragStop}
        onNodeClick={handleNodeClick}
        onSelectionChange={handleSelectionChange}
        onPaneClick={handlePaneClick}
        onEdgeClick={handleEdgeClick}
        onNodeContextMenu={readOnly === true ? undefined : handleNodeContextMenu}
        onPaneContextMenu={readOnly === true ? undefined : handlePaneContextMenu}
        onConnect={readOnly === true ? undefined : handleConnect}
        onConnectStart={readOnly === true ? undefined : handleConnectStart}
        onConnectEnd={readOnly === true ? undefined : handleConnectEnd}
        isValidConnection={isValidConnection}
        nodesDraggable={readOnly !== true}
        nodesConnectable={readOnly !== true}
        // Deletion always goes through the global shortcut → server mutation, so it stays
        // undoable. React Flow's own Backspace-driven local delete would bypass that (F2).
        deleteKeyCode={null}
        // Issue #120 §5: blank left-drag keeps panning the canvas; Shift+drag draws the
        // selection box and Shift/Cmd/Ctrl click extends the selection.
        panOnDrag
        selectionKeyCode="Shift"
        multiSelectionKeyCode={MULTI_SELECTION_KEYS}
        snapToGrid
        snapGrid={SNAP_GRID}
        connectionRadius={CONNECTION_RADIUS}
        minZoom={MIN_CANVAS_ZOOM}
        maxZoom={MAX_CANVAS_ZOOM}
        fitView
        fitViewOptions={{ padding: '48px' }}
        proOptions={{ hideAttribution: true }}
        onError={(code, message) => onError?.(new Error(`${code}: ${message}`))}
      >
        <Background gap={16} size={1} color="var(--sl-canvas-dot)" />
        {/*
         * The concurrency swimlanes live *inside* the viewport: above the dot grid the
         * library paints, below the node cards, and in flow coordinates so React Flow's own
         * pan/zoom transform moves them with the cards. Outside the viewport the lane band
         * was painted under React Flow's opaque canvas colour, which is why the audit saw
         * plain canvas background where the lane should have been.
         */}
        <ViewportPortal>
          <ConcurrencyOverlay
            layer="background"
            space="flow"
            graph={graph}
            boxes={flowBoxes}
            viewport={viewport}
            nodeItems={nodeItems}
            hoveredLaneId={hoveredLaneId}
            onHoverLane={setHoveredLaneId}
            readOnly={readOnly === true}
          />
        </ViewportPortal>
        {/*
         * No `<Controls>`: the app's own `ZoomCluster` already offers zoom out, the current
         * percentage, zoom in and fit. Two sets of the same four actions is the duplicate
         * control the plan forbids, and React Flow's default styling is a fixed dark button
         * that ignores the theme — it stayed near-black on a light canvas.
         */}
        <MiniMap pannable zoomable nodeColor={miniMapColor} className="hidden md:block" />
      </ReactFlow>
      </ConcurrencyHoverContext.Provider>
      </ConcurrencyBadgeContext.Provider>
      </EdgeWarningContext.Provider>
      </EdgeDisconnectContext.Provider>
      </div>
      <ConcurrencyOverlay
        layer="foreground"
        graph={graph}
        boxes={flowBoxes}
        viewport={viewport}
        nodeItems={nodeItems}
        hoveredLaneId={hoveredLaneId}
        onHoverLane={setHoveredLaneId}
        onOpenConcurrency={onOpenConcurrency}
        readOnly={readOnly === true}
      />
      {pendingCreate === null ? null : (
        <NodeCreatorPopover
          direction={pendingCreate.direction}
          anchor={pendingCreate.anchor}
          upstream={pendingCreate.upstream}
          stepOutputMedia={pendingCreate.stepOutputMedia}
          skills={skills}
          onChooseSkill={(skill) => chooseFromPopover({ kind: 'skill', skill })}
          onChooseMedia={(media) => chooseFromPopover({ kind: 'artifact', media })}
          onCancel={() => setPendingCreate(null)}
        />
      )}
      {contextMenu === null || menuNode === null ? null : (
        <NodeContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          node={menuNode}
          onAction={(action) => {
            onNodeAction?.(action);
            setContextMenu(null);
          }}
          onRequestRename={(nodeId) => {
            const anchor =
              contextMenu === null ? { x: 8, y: 8 } : { x: contextMenu.x, y: contextMenu.y };
            setRenameEditor({ nodeId, anchor });
            setContextMenu(null);
          }}
          onClose={() => setContextMenu(null)}
        />
      )}
      {readOnly === true || renameEditor === null || renameNode === null ? null : (
        <NodeRenameEditor
          nodeId={renameNode.id}
          initialLabel={renameNode.label}
          anchor={renameEditor.anchor}
          onCommit={(label) => {
            onNodeAction?.({ kind: 'rename', nodeId: renameNode.id, label });
            setRenameEditor(null);
          }}
          onCancel={() => setRenameEditor(null)}
        />
      )}
      </div>
    </CanvasRuntimeContext.Provider>
  );
}

/**
 * The rendered edge list for one selection.
 *
 * Selection is a function of `selectedEdgeId` and never of the previous list, so a rebuild of
 * the derived edges cannot strand a stale flag: the same id yields the same answer no matter
 * what happened in between. A non-selectable edge (a diff ghost, a preview line) is never
 * selected, even when its id still matches a connection the operator picked before it became
 * one — a line that cannot be cut must not offer to cut itself.
 */
export function applyEdgeSelection(
  edges: readonly FlowEdge[],
  selectedEdgeId: string | null,
): FlowEdge[] {
  let changed = false;
  const next = edges.map((edge) => {
    const selected = edge.id === selectedEdgeId && edge.selectable !== false;
    if ((edge.selected === true) === selected) return edge;
    changed = true;
    return { ...edge, selected };
  });
  // Returning the input itself when nothing moved keeps the sync effect from re-setting the
  // state on every render of an unselected canvas.
  return changed ? next : (edges as FlowEdge[]);
}

/**
 * The box React Flow measured for a card, or `null` while it has not measured one.
 *
 * A zero dimension is React Flow's "not measured yet", not a collapsed card, so it is
 * reported as absent rather than handed to the shell as a real size.
 */
function measuredSizeOf(node: FlowNode): NodeSize | null {
  const measured = node.measured;
  if (
    measured?.width === undefined ||
    measured.width <= 0 ||
    measured.height === undefined ||
    measured.height <= 0
  ) {
    return null;
  }
  return { width: measured.width, height: measured.height };
}

/**
 * A fingerprint of the current measurements, order-independent.
 *
 * Comparing this string is what keeps a drag cheap: the node list is rebuilt on every frame
 * of a drag, but the boxes are not, so the size map is rebuilt only when a box changed.
 */
function measuredSignatureOf(nodes: readonly FlowNode[]): string {
  const parts: string[] = [];
  for (const node of nodes) {
    const size = measuredSizeOf(node);
    if (size === null) continue;
    parts.push(`${node.id}:${String(size.width)}x${String(size.height)}`);
  }
  parts.sort();
  return parts.join('|');
}

function countMeasured(nodes: readonly FlowNode[]): number {
  let count = 0;
  for (const node of nodes) {
    if (measuredSizeOf(node) !== null) count += 1;
  }
  return count;
}

/** Client coordinates of a release, whether the gesture was a mouse or a touch. */
function eventPoint(event: MouseEvent | TouchEvent): { x: number; y: number } {
  if ('changedTouches' in event) {
    const touch = event.changedTouches[0] ?? event.touches[0];
    return { x: touch?.clientX ?? 0, y: touch?.clientY ?? 0 };
  }
  return { x: event.clientX, y: event.clientY };
}

/** The upstream artifact's type, so the picker can rank skills by whether they can read it. */
function artifactTypeOf(graph: GraphIR, nodeId: string): DataTypeSpec | null {
  const node = graph.nodes.find((candidate) => candidate.id === nodeId);
  return node !== undefined && node.nodeType === 'artifact' ? node.dataType : null;
}

/** The source step's first output media, so the artifact picker can recommend it. */
function stepOutputMediaOf(graph: GraphIR, nodeId: string): MediaKind | null {
  const node = graph.nodes.find((candidate) => candidate.id === nodeId);
  if (node === undefined || node.nodeType !== 'step') return null;
  return node.outputs[0]?.dataType.media ?? null;
}

/**
 * The menu-shaped slice of a graph node.
 *
 * An artifact is an entry when nothing feeds it; its `producerStepId` is the source of the
 * single edge that targets it. This is the only place the canvas decides which menu items a
 * node gets, so the menu itself never has to read the graph.
 */
function menuNodeOf(graph: GraphIR, nodeId: string): NodeMenuNode | null {
  const node = graph.nodes.find((candidate) => candidate.id === nodeId);
  if (node === undefined) return null;
  if (node.nodeType === 'step') {
    return { id: node.id, nodeType: 'step', label: node.label };
  }
  const incoming = graph.edges.find((edge) => edge.target === node.id);
  const producerStepId = incoming?.source;
  return {
    id: node.id,
    nodeType: 'artifact',
    label: node.label,
    requiresApproval: node.requiresApproval === true,
    deliverable: node.deliverable === true,
    producerStepId,
    isEntry: producerStepId === undefined,
  };
}

/** The minimap is the only place a card's type state is read without its body. */
function miniMapColor(node: { data?: { typeState?: string } }): string {
  switch (node.data?.typeState) {
    case 'incompatible':
      return 'var(--sl-danger)';
    case 'warning':
      return 'var(--sl-warning)';
    default:
      return 'var(--sl-border)';
  }
}

export const Canvas = forwardRef<CanvasHandle, CanvasProps>(function Canvas(props, ref) {
  return (
    <ReactFlowProvider>
      <CanvasSurface {...props} canvasHandleRef={ref} />
    </ReactFlowProvider>
  );
});
