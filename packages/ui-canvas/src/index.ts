/**
 * The workbench canvas package.
 *
 * Pure graph/layout/LOD functions are exported alongside the React surface so the
 * shell can reason about the canvas without mounting it, and so they stay testable
 * without a DOM.
 */

export { ARTIFACT_NODE_TYPE, flowNodesToPositions, graphToFlow } from './graph-to-flow.js';
export type { FlowEdge, FlowEdgeData, FlowNode, FlowNodeData } from './graph-to-flow.js';

export { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH, layoutGraph } from './layout.js';
export type { LayoutGraphOptions } from './layout.js';

export { relaxOverlaps } from './physics.js';

export { DETAIL_MIN_ZOOM, OVERVIEW_MAX_ZOOM, lodForZoom } from './lod.js';
export type { LodTier } from './lod.js';

export { checkpointScope, useDecisionKeys } from './approval-key.js';
export type { DecisionKeyFor } from './approval-key.js';

export { deriveNodeStreams, runtimesFromRunView } from './run-state.js';
export type { NodeRuntime, NodeStream, ToolActivity, ToolActivityStatus } from './run-state.js';

export { ApiRequestError } from './http-error.js';

export { ArtifactCard } from './ArtifactCard.js';
export { Canvas } from './Canvas.js';
export type { CanvasProps } from './Canvas.js';
export { BlackboardPanel } from './BlackboardPanel.js';
export type { BlackboardPanelProps } from './BlackboardPanel.js';
export { ApprovalPanel } from './ApprovalPanel.js';
export type { ApprovalPanelProps, ApprovalSubmission } from './ApprovalPanel.js';
export { StreamProgress } from './StreamProgress.js';
export type { StreamProgressProps } from './StreamProgress.js';
export { MetaAgentComposer } from './MetaAgentComposer.js';
export type { MetaAgentComposerProps } from './MetaAgentComposer.js';
/** The `slc-*` names the shell's stylesheet must define for the composer. */
export { META_AGENT_CLASSES } from './meta-agent-composer.js';
export type { MetaAgentMessage, MetaAgentRole } from './meta-agent-composer.js';

export { useRunStream } from './useRunStream.js';
export type { RunStreamOptions, RunStreamState } from './useRunStream.js';
export { useWorkbench } from './useWorkbench.js';
export type { WorkbenchApi, WorkbenchDraft, WorkbenchDraftState } from './useWorkbench.js';

export type { CanvasActions, CanvasRuntimeValue, DecisionOptions } from './canvas-context.js';
