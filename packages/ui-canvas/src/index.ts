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
  branchCountByStep,
  branchHandleId,
  edgeTypeState,
  emptyHighlight,
  flowNodesToPositions,
  graphToFlow,
  highlightFromDiff,
} from './graph-to-flow.js';
export type {
  ArtifactFlowData,
  ArtifactFlowNode,
  BranchOutput,
  BranchTone,
  FlowEdge,
  FlowEdgeData,
  FlowHighlight,
  FlowNode,
  FlowNodeData,
  GraphToFlowOptions,
  StepFlowData,
  StepFlowNode,
  StepModelBadge,
} from './graph-to-flow.js';

export { checkConnection, connectionMutation, describeConnectionCheck, portDataType } from './edge-check.js';
export type { ConnectionCheck, ConnectionRequest } from './edge-check.js';
export { compareEdgeTypes, elementFanoutFor } from './edge-types.js';
export type { EffectiveFanout } from './edge-types.js';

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
  ARTIFACT_NODE_SIZE,
  MEDIA_LABEL,
  MEDIA_OPTIONS,
  STEP_NODE_SIZE,
  buildArtifactFromStep,
  buildStepFromSkill,
  directionFromSourceNodeType,
  dropNodePosition,
  filterSkills,
  rankSkillsForArtifact,
} from './node-creation.js';
export type {
  NodeCreationChoice,
  NodeCreationDirection,
  RankedSkill,
} from './node-creation.js';

export {
  buildApprovalToggleMutations,
  buildCopyMutations,
  buildDeleteMutations,
  buildDisconnectMutations,
  buildRenameMutations,
} from './node-actions.js';
export type { NodeAction, NodeMenuNode } from './node-actions-types.js';

export {
  SOURCE_BADGE,
  SOURCE_LABEL,
  canPublish,
  configFields,
  parseConfigValue,
  planPublish,
  planStepEdit,
  portsChanged,
  isSkillUnavailable,
  sourceOf,
  stepSource,
} from './skill-variant.js';
export type {
  ConfigField,
  ConfigSchemaEntry,
  SkillAvailability,
  SkillOption,
  StepEditDraft,
  StepEditPlan,
  StepSource,
} from './skill-variant.js';

export {
  artifactPreviewView,
  formatBytes,
  isManualArtifact,
  jsonFields,
  previewKindFor,
  textHead,
} from './artifact-preview.js';
export type {
  ArtifactPreviewView,
  JsonField,
  PreviewDensity,
  PreviewKind,
} from './artifact-preview.js';

export { ArtifactPreview } from './ArtifactPreview.js';
export type { ArtifactPreviewProps } from './ArtifactPreview.js';
export { FileRow } from './FileRow.js';
export type { FileRowProps } from './FileRow.js';
export { JsonSummary } from './JsonSummary.js';
export type { JsonSummaryProps } from './JsonSummary.js';
export { ARRAY_PAGE_SIZE, JsonTreeView } from './JsonTreeView.js';
export type { JsonTreeViewProps } from './JsonTreeView.js';
export { MarkdownProse } from './MarkdownProse.js';
export type { MarkdownProseProps } from './MarkdownProse.js';
export { MediaFrame } from './MediaFrame.js';
export type { MediaFrameProps } from './MediaFrame.js';

export {
  OBJECT_ARRAY_MAX_COLUMNS,
  describeNode,
  isObjectArray,
  listBadge,
  objectArrayCell,
  objectArrayColumns,
  objectBadge,
  prettyJson,
  setAtPath,
  summarizeScalar,
  validateJson,
} from './json-shape.js';
export type {
  ArrayShape,
  JsonNodeKind,
  JsonShape,
  JsonValidation,
  ObjectShape,
  ScalarSummary,
  ScalarTag,
  ScalarType,
} from './json-shape.js';

export { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH, layoutGraph } from './layout.js';
export type { LayoutGraphOptions } from './layout.js';

export { layoutIncremental, resolveAddedOverlaps, shouldFullLayout } from './incremental-layout.js';
export type { IncrementalLayoutInput } from './incremental-layout.js';
export { layoutSelection } from './selection-layout.js';
export type { SelectionLayoutInput } from './selection-layout.js';
export {
  discardPositions,
  initPreviewLayout,
  positionsForApply,
  tidyPreviewLayout,
} from './preview-layout.js';
export type {
  DiscardPreviewResult,
  InitPreviewLayoutInput,
  PreviewLayout,
  PreviewViewport,
  TidyPreviewLayoutInput,
} from './preview-layout.js';

export {
  FOLDED_ARTIFACT_SIZE,
  estimateNodeSize,
  resolveNodeSize,
  resolveNodeSizes,
} from './node-size.js';
export type { NodeSize, NodeSizeMap, NodeSizeRuntime } from './node-size.js';

export { hasOverlappingCards, relaxOverlaps } from './physics.js';
export type { RelaxOverlapOptions } from './physics.js';

export { CardIcon, CARD_GLYPHS } from './icons.js';
export type { CardGlyph, CardIconName, CardIconProps } from './icons.js';

export { DETAIL_MIN_ZOOM, MAX_CANVAS_ZOOM, MIN_CANVAS_ZOOM, OVERVIEW_MAX_ZOOM, lodForZoom, safeZoom, zoomReadout } from './lod.js';
export type { LodTier, ZoomReadout } from './lod.js';

export { checkpointScope, useDecisionKeys } from './approval-key.js';
export type { DecisionKeyFor } from './approval-key.js';

export {
  browserWindowStateForSession,
  deriveNodeStreams,
  formatCost,
  formatDuration,
  describeSkipReason,
  formatRunLabel,
  readBrowserWindowState,
  readUsage,
  runtimesFromRunView,
  stepDurationMs,
  totalRunDurationMs,
  totalRunTokens,
  cacheHitCount,
  toolActionSummary,
} from './run-state.js';
export type {
  NodeRuntime,
  NodeStream,
  NodeUsage,
  ProjectedBrowserWindowState,
  ToolActivity,
  ToolActivityStatus,
} from './run-state.js';

export { useRunStream } from './useRunStream.js';
export type { RunStreamOptions, RunStreamState } from './useRunStream.js';

export { useBuildJobStream } from './useBuildJobStream.js';
export type { BuildStreamOptions, BuildStreamState } from './useBuildJobStream.js';

export {
  initBuildProgress,
  projectBuildEvent,
} from './build-progress.js';
export type {
  BuildJobUiStatus,
  BuildProgressState,
  BuildSettledSummary,
  BuildStage,
  BuildStageKey,
  BuildStageStatus,
} from './build-progress.js';

export { ApiRequestError } from './http-error.js';
export { describeRunError, errorLooksLikeModelConfig } from './error-text.js';

export { deriveEdgeRuntimes } from './edge-runtime.js';
export type { EdgeRunState, EdgeRuntimeView } from './edge-runtime.js';

export { describeDiffDetail } from './diff-detail.js';
export type {
  DiffDetail,
  DiffDetailCounts,
  DiffDetailDiagnostic,
  DiffDetailItem,
  DiffDetailTone,
} from './diff-detail.js';


export { ArtifactCard } from './ArtifactCard.js';
export { BranchCompareModal } from './BranchCompareModal.js';
export type {
  BranchCompareCandidate,
  BranchCompareModalProps,
} from './BranchCompareModal.js';
export { ArtifactDiffView } from './ArtifactDiffView.js';
export type {
  ArtifactDiffViewProps,
  JsonDiffField,
  TextDiffSegment,
} from './ArtifactDiffView.js';
export { StepCard } from './StepCard.js';
export {
  ITEM_STATUS_LABEL,
  STACK_LAYERS,
  aggregateItemProgress,
  canonicalItemStatus,
  canonicalItemStatusLabel,
  deriveConcurrencyLanes,
  isAwaitingApprovalState,
  isRuntimeCount,
  mergeItemProgress,
  isWholeListEdge,
  itemCountBadge,
  laneBadgeLabel,
  laneConvergenceLabel,
  laneCounts,
  laneFanoutLabel,
  laneForStep,
  lineageFamilyKey,
  lineageFamilyLaneIds,
  lineageFamilySourceIds,
  lineageIdsOfItems,
  lineageRootOfSource,
  normalizeItemState,
  progressSegments,
  progressSummary,
} from './concurrency.js';
export type {
  BrowserQueueItemState,
  BrowserQueueStreamSnapshot,
  CanonicalItemStatus,
  ConcurrencyLane,
  ConcurrencyLaneKind,
  ItemProgress,
  ItemUiState,
  LineageIdMap,
  MergedItemProgress,
} from './concurrency.js';
export {
  ARTIFACT_CARD_RADIUS,
  ConcurrencyBadge,
  ConcurrencyBadgeContext,
  ConcurrencyHoverContext,
  ConcurrencyOverlay,
  STEP_CARD_RADIUS,
  deriveNodeConcurrencyBadges,
  useNodeConcurrencyBadge,
} from './ConcurrencyOverlay.js';
export type {
  ConcurrencyBadgeContextValue,
  ConcurrencyCardBadge,
  ConcurrencyHoverValue,
  ConcurrencyOverlayProps,
  FlowBox,
  ViewportLike,
} from './ConcurrencyOverlay.js';

export { Canvas } from './Canvas.js';
export type { CanvasHandle, CanvasProps } from './Canvas.js';






export { linkingMutation } from './linking.js';
export type { ApprovalSubmission } from './approval-key.js';

export { autoGrowTextarea, isImeComposing, shouldSendOnEnter } from './chat-input.js';
export type { ComposerKeyEvent } from './chat-input.js';
export { ChatTextarea } from './ChatTextarea.js';
export type { ChatTextareaProps } from './ChatTextarea.js';

export { StreamProgress } from './StreamProgress.js';
export type { StreamProgressProps } from './StreamProgress.js';

export { useWorkbench } from './useWorkbench.js';
export type { WorkbenchApi, WorkbenchDraftState } from './useWorkbench.js';

export { CanvasRuntimeContext } from './canvas-context.js';
export { AiEditBadgeChip, aiEditBadgeClass, aiEditBadgeLabel } from './ai-edit-badge.js';
export { ReactFlowProvider } from '@xyflow/react';
export type {
  AiEditBadge,
  AiEditBadgeState,
  CanvasActions,
  CanvasRuntimeValue,
  DecisionOptions,
  RerunScope,
} from './canvas-context.js';
