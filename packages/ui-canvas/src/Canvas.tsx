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
import type { CanvasPositions, CanvasStreamEvent, GraphIR, RunView } from '@secondloop/core';
import { ARTIFACT_NODE_TYPE, flowNodesToPositions, graphToFlow } from './graph-to-flow.js';
import type { FlowEdge, FlowNode } from './graph-to-flow.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasActions } from './canvas-context.js';
import { ArtifactCard } from './ArtifactCard.js';
import { lodForZoom } from './lod.js';
import { deriveNodeStreams, runtimesFromRunView } from './run-state.js';
import type { NodeRuntime } from './run-state.js';

/**
 * The canvas.
 *
 * It owns the node and edge lists React Flow mutates while you drag, and nothing else.
 * Run state, stream buffers and the LOD tier are derived from props and viewport, so a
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
  /** Called when the user draws a connection between two cards. */
  onConnectEdge(source: string, target: string): void;
  onError?(error: Error): void;
}

const NODE_TYPES = { [ARTIFACT_NODE_TYPE]: ArtifactCard };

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
    onRerun,
    onAbort,
    onSteer,
    onDecision,
    onOpenTrace,
  } = props;

  const derived = useMemo(() => graphToFlow(graph, positions), [graph, positions]);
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

  const handleConnect = useCallback(
    (connection: Connection) => {
      if (connection.source === connection.target) return;
      onConnectEdge(connection.source, connection.target);
    },
    [onConnectEdge],
  );

  const runtimeValue = useMemo(() => {
    const actions: CanvasActions = { onRerun, onAbort, onSteer, onDecision, onOpenTrace };
    return { ...actions, runId: run?.runId ?? null, lod, runtimes, streams };
  }, [onRerun, onAbort, onSteer, onDecision, onOpenTrace, run, lod, runtimes, streams]);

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
        onConnect={handleConnect}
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
        <MiniMap pannable zoomable />
      </ReactFlow>
    </CanvasRuntimeContext.Provider>
  );
}

export function Canvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasSurface {...props} />
    </ReactFlowProvider>
  );
}
