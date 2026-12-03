/// <reference path="./css.d.ts" />
import '@xyflow/react/dist/style.css';
import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useViewport,
} from '@xyflow/react';
import type { Connection } from '@xyflow/react';
import { useCallback, useEffect, useMemo } from 'react';
import type {
  ArtifactPreviewResponse,
  CanvasPositions,
  CanvasStreamEvent,
  GraphIR,
  RunView,
  TypeDiagnostic,
} from '@secondloop/core';
import {
  ARTIFACT_NODE_TYPE,
  STEP_NODE_TYPE,
  emptyHighlight,
  flowNodesToPositions,
  graphToFlow,
} from './graph-to-flow.js';
import type { FlowEdge, FlowHighlight, FlowNode } from './graph-to-flow.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasActions } from './canvas-context.js';
import { ArtifactCard } from './ArtifactCard.js';
import { StepCard } from './StepCard.js';
import { checkConnection } from './edge-check.js';
import { lodForZoom } from './lod.js';
import { deriveNodeStreams, runtimesFromRunView } from './run-state.js';
import type { NodeRuntime } from './run-state.js';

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
  events: readonly CanvasStreamEvent[];
  /** Called on drag stop with the full position map. */
  onPositionsChange(positions: CanvasPositions): void;
  /**
   * Called when a connection is dropped *and* the local pre-check accepted it. The shell
   * still sends it as a `connect` mutation, which the server re-validates.
   */
  onConnectEdge(source: string, target: string, slot: string): void;
  onError?(error: Error): void;
  /** Fetched artifact bodies, keyed by artifact node id. */
  previews: Readonly<Record<string, ArtifactPreviewResponse>>;
  previewErrors: Readonly<Record<string, string>>;
  selectedNodeId: string | null;
  highlight?: FlowHighlight;
  diagnostics?: readonly TypeDiagnostic[];
  /** Edges that are blocking a run; the canvas marks them as blocked. */
  blockedEdgeIds?: readonly string[];
}

const NODE_TYPES = { [ARTIFACT_NODE_TYPE]: ArtifactCard, [STEP_NODE_TYPE]: StepCard };

/**
 * Grid snap plus a wide connection radius is the magnetic behaviour: a connection
 * dropped near a handle is captured by it instead of requiring a pixel-perfect hit.
 */
const SNAP_GRID: [number, number] = [16, 16];
const CONNECTION_RADIUS = 48;

function CanvasSurface(props: CanvasProps) {
  const {
    graph,
    positions,
    run,
    events,
    onPositionsChange,
    onConnectEdge,
    onError,
    previews,
    previewErrors,
    selectedNodeId,
    highlight,
    diagnostics,
    blockedEdgeIds,
    onRerun,
    onAbort,
    onSteer,
    onDecision,
    onOpenTrace,
    onOpenConfig,
    onOpenAgent,
    onSelectNode,
    onEditArtifactType,
    onLoadPreview,
  } = props;

  const derived = useMemo(
    () =>
      graphToFlow(graph, positions, {
        highlight: highlight ?? emptyHighlight(),
        selectedNodeId,
        ...(blockedEdgeIds === undefined ? {} : { blockedEdgeIds }),
      }),
    [graph, positions, highlight, selectedNodeId, blockedEdgeIds],
  );
  const [nodes, setNodes, onNodesChange] = useNodesState<FlowNode>(derived.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<FlowEdge>(derived.edges);

  const { zoom } = useViewport();
  const lod = lodForZoom(zoom);

  // The saved draft is the source of truth for the graph and its positions. This runs
  // when either is replaced — including after a tidy-up — and never on a stream frame,
  // because those do not change either prop's identity.
  useEffect(() => {
    setNodes(derived.nodes);
    setEdges(derived.edges);
  }, [derived, setNodes, setEdges]);

  const runtimes = useMemo<Record<string, NodeRuntime>>(
    () => (run === null ? {} : runtimesFromRunView(run)),
    [run],
  );
  const streams = useMemo(() => deriveNodeStreams(events), [events]);

  // The full node list, not just the dragged ones: `onPositionsChange` replaces the
  // position map, so reporting a partial map would erase every other card's position.
  const handleDragStop = useCallback(() => {
    onPositionsChange(flowNodesToPositions(nodes));
  }, [nodes, onPositionsChange]);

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
      const check = checkConnection(graph, {
        source: connection.source,
        target: connection.target,
      });
      // A refused connection never reaches the server: the whole point of the local check
      // is that an incompatible drop does not land and then have to be undone.
      if (!check.accepted || check.slot === null) return;
      onConnectEdge(connection.source, connection.target, check.slot);
    },
    [graph, onConnectEdge],
  );

  const runtimeValue = useMemo(
    () => ({
      onRerun,
      onAbort,
      onSteer,
      onDecision,
      onOpenTrace,
      onOpenConfig,
      onOpenAgent,
      onSelectNode,
      onEditArtifactType,
      onLoadPreview,
      runId: run?.runId ?? null,
      lod,
      runtimes,
      streams,
      previews,
      previewErrors,
      selectedNodeId,
      highlight: highlight ?? emptyHighlight(),
      diagnostics: diagnostics ?? [],
    }),
    [
      onRerun,
      onAbort,
      onSteer,
      onDecision,
      onOpenTrace,
      onOpenConfig,
      onOpenAgent,
      onSelectNode,
      onEditArtifactType,
      onLoadPreview,
      run,
      lod,
      runtimes,
      streams,
      previews,
      previewErrors,
      selectedNodeId,
      highlight,
      diagnostics,
    ],
  );

  return (
    <CanvasRuntimeContext.Provider value={runtimeValue}>
      <ReactFlow
        className="slc-flow"
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeDragStop={handleDragStop}
        onNodeClick={(_event, node) => onSelectNode(node.id)}
        onPaneClick={() => onSelectNode(null)}
        onConnect={handleConnect}
        isValidConnection={isValidConnection}
        snapToGrid
        snapGrid={SNAP_GRID}
        connectionRadius={CONNECTION_RADIUS}
        minZoom={0.1}
        maxZoom={2.5}
        fitView
        onError={(code, message) => onError?.(new Error(`${code}: ${message}`))}
      >
        <Background gap={16} size={1} />
        <Controls showInteractive={false} />
        <MiniMap pannable zoomable nodeColor={miniMapColor} />
      </ReactFlow>
    </CanvasRuntimeContext.Provider>
  );
}

/** The minimap is the only place a card's type state is read without its body. */
function miniMapColor(node: { data?: { typeState?: string } }): string {
  switch (node.data?.typeState) {
    case 'incompatible':
      return '#f87171';
    case 'warning':
      return '#fbbf24';
    default:
      return '#253352';
  }
}

export function Canvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasSurface {...props} />
    </ReactFlowProvider>
  );
}
