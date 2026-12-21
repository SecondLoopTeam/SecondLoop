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

export type { ApplyResult, LenientApplyResult, SkippedMutation } from './mutations.js';
export {
  MutationError,
  applyMutations,
  applyMutationsLenient,
  defaultEdgeId,
  isEmptyDiff,
  mergeSourceInput,
  newArtifactNode,
  newLightStep,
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

export { shouldEvolve } from './skill-evolve-trigger.js';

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
