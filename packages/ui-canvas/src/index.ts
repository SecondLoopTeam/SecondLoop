/**
 * The workbench canvas package.
 *
 * Pure graph/layout/LOD functions are exported alongside the React surface so the
 * shell can reason about the canvas without mounting it, and so they stay testable
 * without a DOM.
 */

export {
  ARTIFACT_NODE_TYPE,
  STEP_NODE_TYPE,
  edgeTypeState,
  emptyHighlight,
  flowNodesToPositions,
  graphToFlow,
  highlightFromDiff,
} from './graph-to-flow.js';
export type {
  ArtifactFlowData,
  ArtifactFlowNode,
  FlowEdge,
  FlowEdgeData,
  FlowHighlight,
  FlowNode,
  FlowNodeData,
  GraphToFlowOptions,
  StepFlowData,
  StepFlowNode,
} from './graph-to-flow.js';

export { checkConnection, connectionMutation, portDataType } from './edge-check.js';
export type { ConnectionCheck, ConnectionRequest } from './edge-check.js';

export { AGENT_MODE_COPY, GRAPH_MODE_COPY, isApplicableReply, resolveAgentScope } from './agent-scope.js';
export type { AgentMode, AgentTarget, AgentTargetKind, ScopeResolution } from './agent-scope.js';

export {
  canApply,
  initialPreviewState,
  previewIsCurrent,
  previewReducer,
} from './preview-state.js';
export type { PendingPreview, PreviewAction, PreviewState } from './preview-state.js';

export { analyzeLinking, capabilityGap } from './linking.js';
export type {
  BrokenLink,
  CapabilityGap,
  LinkingAction,
  LinkingActionKind,
  LinkingReport,
} from './linking.js';

export {
  SOURCE_LABEL,
  canPublish,
  configFields,
  parseConfigValue,
  planPublish,
  planStepEdit,
  portsChanged,
  sourceOf,
  stepSource,
} from './skill-variant.js';
export type {
  ConfigField,
  ConfigSchemaEntry,
  SkillOption,
  StepEditDraft,
  StepEditPlan,
  StepSource,
} from './skill-variant.js';

export {
  artifactPreviewView,
  cameFromCache,
  fileMetaOf,
  formatBytes,
  isManualArtifact,
  jsonFields,
  previewKindFor,
  textHead,
  typeBadgeLabel,
} from './artifact-preview.js';
export type { ArtifactPreviewView, FileMeta, JsonField, PreviewKind } from './artifact-preview.js';

export { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH, layoutGraph } from './layout.js';
export type { LayoutGraphOptions } from './layout.js';

export { relaxOverlaps } from './physics.js';

export { DETAIL_MIN_ZOOM, OVERVIEW_MAX_ZOOM, lodForZoom } from './lod.js';
export type { LodTier } from './lod.js';

export { checkpointScope, useDecisionKeys } from './approval-key.js';
export type { DecisionKeyFor } from './approval-key.js';

export {
  deriveNodeStreams,
  formatCost,
  formatDuration,
  readUsage,
  runtimesFromRunView,
} from './run-state.js';
export type { NodeRuntime, NodeStream, NodeUsage, ToolActivity, ToolActivityStatus } from './run-state.js';

export { useRunStream } from './useRunStream.js';
export type { RunStreamOptions, RunStreamState } from './useRunStream.js';

export { ApiRequestError } from './http-error.js';

export { ApprovalPanel } from './ApprovalPanel.js';
export type { ApprovalPanelProps, ApprovalSubmission } from './ApprovalPanel.js';

export { ArtifactCard } from './ArtifactCard.js';
export { StepCard } from './StepCard.js';
export { Canvas } from './Canvas.js';
export type { CanvasProps } from './Canvas.js';

export { ConfigDrawer } from './ConfigDrawer.js';
export type { ConfigDrawerProps, DrawerMode } from './ConfigDrawer.js';

export { BlackboardPanel } from './BlackboardPanel.js';
export type { BlackboardPanelProps } from './BlackboardPanel.js';

export { LinkingPanel, linkingMutation } from './LinkingPanel.js';
export type { LinkingPanelProps } from './LinkingPanel.js';

export { SkillVariantPanel } from './SkillVariantPanel.js';
export type { SkillVariantPanelProps } from './SkillVariantPanel.js';

export { AgentPanel, DiffPreview, diffRows } from './AgentPanel.js';
export type { AgentPanelProps, DiffNodeRow, DiffPreviewProps } from './AgentPanel.js';

export { MetaAgentComposer } from './MetaAgentComposer.js';
export type { MetaAgentComposerProps } from './MetaAgentComposer.js';
export {
  INITIAL_COMPOSER_STATE,
  META_AGENT_CLASSES,
  appendMessage,
  collapsedHint,
  composerPanelReducer,
  keyIntent,
  sendableText,
} from './meta-agent-composer.js';
export type {
  ComposerPanelState,
  ComposerPanelState as ComposerState,
  MetaAgentMessage,
  MetaAgentRole,
} from './meta-agent-composer.js';

export { StreamProgress } from './StreamProgress.js';
export type { StreamProgressProps } from './StreamProgress.js';

export { useWorkbench } from './useWorkbench.js';
export type { WorkbenchApi, WorkbenchDraftState } from './useWorkbench.js';

export type { CanvasActions, CanvasRuntimeValue, DecisionOptions } from './canvas-context.js';
