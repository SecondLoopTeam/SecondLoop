export type { InputHashComponents, BlackboardHashExtras, BlackboardReferenceSet } from './input-hash.js';
export { LEGACY_BROWSER_CONFIG_KEYS, projectLegacyBrowserConfig } from './config-compat.js';
export {
  artifactNodes,
  computeBlackboardContentHash,
  computeInputHash,
  computeReferencedBlackboardHash,
  consumersOf,
  effectiveNodeConfig,
  groupUpstreamByInputSlot,
  producerOf,
  skillVariantHash,
  stepInputMedia,
  stepNodes,
  stepOutputMedia,
  stepSourceIdentity,
  stepSupportsOutput,
} from './input-hash.js';

export {
  SECRET_MASK,
  SECRET_MASK_LABEL,
  isSecretKey,
  maskSensitive,
  normalizeBlackboard,
  secretParamKeys,
} from './blackboard.js';

export type {
  InterpolateResult,
  InterpolateResolver,
  InterpolateWarning,
  InterpolationReferences,
} from './interpolate.js';
export { collectInterpolationReferences, interpolate } from './interpolate.js';

export type {
  BuildSharedContextOptions,
  SharedAgentContext,
  SharedAssetView,
  SharedParamView,
  SharedSettingsPatch,
} from './shared-settings.js';
export {
  buildSharedContextForAgent,
  describeSecretRefs,
  maskedSecretKeys,
  mergeSharedSettings,
  secretMask,
} from './shared-settings.js';

export { SCRUB_PLACEHOLDER, scrubKnownSecrets, scrubPatterns } from './scrub.js';

export {
  matchSharedAssetByFileName,
  secretFileName,
  secretParamEnvName,
  sharedAssetFileName,
  shortHash,
} from './shared-path.js';

export { cardinalityMatches, compareDataTypes, elementTypeOf, mediaMatches, worstState } from './data-type.js';

export type { FieldFocus } from './field-focus.js';
export { fieldFocusForDiagnostic } from './field-focus.js';

export type { AlignmentItem } from './alignment.js';
export { buildAlignmentItems } from './alignment.js';

export type {
  ExecutionWave,
  GraphIssue,
  GraphIssueCode,
} from './topology.js';
export {
  DEFAULT_STEP_BUDGET,
  GraphValidationError,
  assertValidGraph,
  canRun,
  collectDownstream,
  computeWaves,
  defaultDataType,
  deliverableIds,
  entryArtifactIds,
  isArtifactNode,
  isSequencingEdge,
  isStepNode,
  nodeById,
  nodeTypeState,
  portsOf,
  validateGraph,
  validateTypes,
} from './topology.js';

export { manualInputHash, pickArtifactRow, relayInputHash } from './artifact-selection.js';

export type {
  LineageOutputError,
  LineageOutputErrorCode,
  LineageOutputItem,
  LineageOutputMode,
  LineageOutputValidation,
  ValidateLineageOutputParams,
} from './lineage.js';
export { validateLineageOutput } from './lineage.js';

export {
  WHOLE_ITEM_KEY,
  applyItemSeed,
  applyTrialScope,
  deriveLineageId,
  elementSourceEdge,
  isElementStep,
  isVirtualNodeId,
  itemArtifactKey,
  itemKeyOf,
  itemsOfArtifact,
  lineageMetaOf,
  lineageRootArtifactNode,
  materializeListItems,
  resolveElementSourceArtifact,
  sliceArtifactToItem,
  splitVirtualNodeId,
  virtualNodeId,
} from './item-dimension.js';

export type {
  ExecutionPlan,
  NodeDisposition,
  PlanOptions,
  PlannedArtifact,
  PlannedStep,
  SkipReason,
} from './plan.js';
export {
  affectedSubtree,
  collectDataDownstream,
  planExecution,
  planNodeIds,
  plannedSteps,
  producerStepOf,
} from './plan.js';

export {
  nodeWithRuntimeVariant,
  rehashPlannedStepForVariant,
} from './runtime-variant.js';

export type {
  ApprovalRequest,
  ApprovalRequester,
  GraphInterpreterDeps,
  ItemRevisionFold,
  NodeExecutionContext,
  NodeExecutor,
  NodeOutcome,
  RunGraphParams,
  RunGraphResult,
} from './interpreter.js';
export { GraphInterpreter, onceOnlyEventKey } from './interpreter.js';

export type { ApplyResult, ApplyMutationsOptions, GraphMutationOrigin, LenientApplyResult, SkippedMutation } from './mutations.js';
export {
  MutationError,
  applyMutations,
  applyMutationsLenient,
  defaultEdgeId,
  isEmptyDiff,
  mergeSourceInput,
  newArtifactNode,
  newLightStep,
  newMcpStep,
  newStepNode,
} from './mutations.js';

export type { TransformContext, TransformInput, TransformResult } from './transforms.js';
export { TRANSFORM_CONFIG_KEYS, TransformError, runBuiltinTransform } from './transforms.js';

export {
  MEDIA_LABEL_ZH,
  describeGraphIssue,
  describeTypeDiagnostic,
  formatLabel,
  graphIssueCategoryLabel,
} from './humanize.js';

export { evaluatePreflight, requiredRolesForGraph } from './preflight.js';
export type { EvaluatePreflightInput } from './preflight.js';

export {
  classifyMcpDrift,
  evaluateAgenticMcpAvailability,
  evaluateMcpPreflight,
  mcpToolListHash,
  mcpToolSchemaSignature,
} from './mcp-preflight.js';
export type {
  McpAgenticPreflightInput,
  McpDriftClassification,
  McpPreflightInput,
  McpPreflightServerMount,
  McpPreflightServerState,
  McpPreflightSnapshotTool,
  McpPreflightStep,
  McpPreflightToolState,
} from './mcp-preflight.js';

export { shouldEvolve } from './skill-evolve-trigger.js';
export {
  CONSECUTIVE_FAILURES,
  DEFAULT_EVOLUTION_POLICY,
  DURATION_REGRESSION_RATIO,
  MIN_SAMPLES,
  REPEATED_MECHANICAL_MIN_OCCURRENCES,
  SUCCESS_RATE_ABS_FLOOR,
  SUCCESS_RATE_REL_DROP,
  TOKEN_REGRESSION_RATIO,
  WINDOW_N,
  decideEvolution,
  durationRegressed,
  successRateRegressed,
  tokenRegressed,
} from './skill-evolve-stats-gate.js';
export type {
  DecideEvolutionInput,
  EvolutionAction,
  EvolutionBaseline,
  EvolutionDecision,
  EvolutionPolicy,
  RollingStatsInput,
  VersionRollingStats,
} from './skill-evolve-stats-gate.js';
export type { StepFailureClass, StepFailureEvidence } from './step-failure-class.js';
export { classifyStepFailure } from './step-failure-class.js';

// The step-level binding shape lives on `StepNode` in `contracts/graph.ts`; it is re-exported
// here so `@secondloop/core` hands the runtime, the agent and the drawer one import path for it
// together with the resolver that reads it.
export type {
  StepLlmSlotBinding,
  StepMediaSlotBinding,
  StepModelBinding,
  StepModelSource,
} from '../contracts/graph.js';

export type {
  ApplyStepModelPatchParams,
  ApplyStepModelPatchResult,
  ResolveStepModelsResult,
  ResolvedLlmSlot,
  ResolvedMediaSlot,
  ResolvedStepModels,
  StepModelIndex,
  StepModelIndexEntry,
  StepModelIssue,
  StepModelIssueCode,
  StepModelIssueSlot,
  StepModelMutationOrigin,
  StepModelPatchError,
  StepModelPatchErrorCode,
  StepModelSlot,
} from './step-models.js';
export {
  STEP_MODEL_SLOTS,
  STEP_MODEL_SLOT_KIND,
  STEP_MODEL_SLOT_LABEL,
  applyStepModelPatch,
  resolveStepModels,
} from './step-models.js';

export type {
  FieldChange,
  StepFieldDiffContext,
  StepFieldDiffInput,
  StepFieldDiffKind,
  StepFieldDiffScope,
} from './step-field-diff.js';
export { projectStepFieldDiff } from './step-field-diff.js';

export type {
  ModelPreflightBlockItem,
  ModelPreflightInput,
  ModelPreflightReport,
  ModelPreflightSuggestItem,
  ModelReadySet,
  ResolvedRunStepModels,
  ResolveRunModelsResult,
  RunModelCatalog,
  RunModelCatalogDefaults,
  RunModelCatalogEntry,
  RunModelResolution,
} from './model-preflight.js';
export {
  applyModelOverridesToSteps,
  buildModelSnapshotV1,
  evaluateModelPreflight,
  modelCapabilitiesFingerprint,
  resolveRunModels,
} from './model-preflight.js';

export { resolveEnvironmentRef } from './env-resolution.js';
export type {
  EnvironmentRefCandidate,
  EnvironmentResolutionSource,
  EnvironmentStepConfig,
  ResolveEnvironmentRefParams,
  ResolveEnvironmentRefResult,
} from './env-resolution.js';

export {
  EnvironmentForbiddenError,
  assertAgentMayNotDeleteExisting,
  assertAgentMayNotOverwriteSecret,
  assertAgentMayNotReadSecret,
  assertAgentMayNotWriteLoginState,
  assertAgentMayNotWriteSecretValue,
  assertBusinessEnvKey,
  assertNoProcessEnvPassthrough,
  assertProfileKeyImmutable,
  assertUserOnlyReveal,
} from './environment-guards.js';
export type { EnvironmentGuardActor } from './environment-guards.js';
