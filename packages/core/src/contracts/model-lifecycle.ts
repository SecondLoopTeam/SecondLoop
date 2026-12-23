/**
 * Issue #64 (Ticket 3) lifecycle contracts: run model snapshots, model preflight findings,
 * delete/disable guard error codes, reference counting and the sanitised export/import v2
 * document.
 *
 * These are wire and persistence types only — no IO and no credentials. Every model snapshot
 * and export requirement is deliberately narrower than the adapter's `ModelView`/`ModelTarget`:
 * no `apiKey` and no `baseUrl` may ever appear on any type in this module.
 */
import type { BlackboardSnapshot, GraphIR } from './graph.js';
import type {
  ModelCapabilities,
  ModelKind,
  ProviderProtocol,
  ReasoningEffort,
  VisionState,
} from '../models/types.js';

/** The five model slots a step may bind; only `llm`/`image` are live this cycle. */
export type WorkflowModelSlot = 'llm' | 'image' | 'tts' | 'asr' | 'video';

/** Per-run model replacement for one step; never writes back to the workflow draft. */
export interface StepModelOverride {
  llmModelId?: string;
  imageModelId?: string;
}

/**
 * `StartRunRequest.modelOverrides` — keyed by step node id. Each populated slot overrides the
 * step's bound model for this run only (the frozen snapshot and preflight see the replacement;
 * the saved draft stays unchanged).
 */
export type StartRunModelOverrides = Record<string, StepModelOverride>;

/** Frozen identity of one model slot actually used by a step at run start. */
export interface StepModelSnapshot {
  /** `models.id`. */
  modelId: string;
  modelKey: string;
  displayName: string;
  providerId: string;
  providerName: string;
  protocol: ProviderProtocol;
  /** Effective reasoning tier (step override or model default), when one applies. */
  reasoningEffort?: ReasoningEffort;
  /** Effective temperature, or `null` when none is sent. */
  temperature?: number | null;
  /** Deterministic fingerprint of the model's capabilities at freeze time. */
  capabilitiesFingerprint: string;
}

/** Every slot frozen for one step; media keys beyond `llm`/`image` are reserved. */
export interface RunStepModelSnapshot {
  llm?: StepModelSnapshot;
  image?: StepModelSnapshot;
  tts?: StepModelSnapshot;
  asr?: StepModelSnapshot;
  video?: StepModelSnapshot;
}

/** Frozen defaults at run start (model ids only, never credentials). */
export interface RunModelSnapshotDefaults {
  llm?: string;
  image?: string;
}

/**
 * The immutable per-run model binding snapshot persisted on `runs.model_snapshot`.
 *
 * Deliberately carries no `apiKey` and no `baseUrl`: the credential remains owned by the
 * channel adapter keyed by `modelId`, so rotating a key still applies to an in-flight run.
 */
export interface RunModelSnapshotV1 {
  version: 1;
  /** ISO-8601 timestamp the snapshot was frozen at. */
  resolvedAt: string;
  defaults: RunModelSnapshotDefaults;
  steps: Record<string, RunStepModelSnapshot>;
}

/** Stable machine codes for the Issue #64 model lifecycle rules. */
export type ModelLifecycleErrorCode =
  | 'model_referenced'
  | 'model_is_default'
  | 'provider_has_models'
  | 'model_unavailable_at_runtime'
  | 'model_preflight_failed';

/**
 * The `{ code, message, details? }` error body the control plane returns for lifecycle
 * rejections. `message` is always operator-facing Chinese; `details` is machine-readable.
 */
export interface ModelLifecycleErrorPayload<D = unknown> {
  code: ModelLifecycleErrorCode;
  message: string;
  details?: D;
}

/** `ModelCatalogPort.countReferences(modelId)` result. */
export interface ModelReferenceSummary {
  workflowIds: string[];
  workflowNames: string[];
  isDefault: boolean;
  defaultRoles: ('llm' | 'image')[];
}

export type ModelReferencedErrorDetails = ModelReferenceSummary;

export interface ModelIsDefaultErrorDetails {
  defaultRoles: ('llm' | 'image')[];
}

export interface ProviderHasModelsErrorDetails {
  /** All models still living under the channel. */
  modelIds?: string[];
  /** Models referenced by workflows or workspace defaults (the strongest blocker). */
  referencedModelIds?: string[];
}

export interface ModelUnavailableErrorDetails {
  modelId: string;
  stepId?: string;
  slot?: WorkflowModelSlot;
  reason?: string;
}

/** Why a step's effective model cannot run right now. `ready` is the only runnable value. */
export type RunModelStatus =
  | 'ready'
  | 'missing'
  | 'disabled'
  | 'provider_disabled'
  | 'provider_incomplete'
  | 'kind_mismatch';

/** One same-kind ready replacement offered by the preflight dialog. */
export interface ModelAlternative {
  modelId: string;
  modelKey: string;
  displayName: string;
  providerId: string;
  providerName: string;
  protocol: ProviderProtocol;
  kind: ModelKind;
}

/** One affected step/slot in a model preflight block or server 409 details. */
export interface ModelPreflightAffectedStep {
  stepId: string;
  stepLabel: string;
  slot: 'llm' | 'image';
  modelId?: string;
  modelKey?: string;
  displayName?: string;
  status: Exclude<RunModelStatus, 'ready'>;
  reason: string;
  alternatives: ModelAlternative[];
}

export interface ModelPreflightErrorDetails {
  steps: ModelPreflightAffectedStep[];
}

/** The `model_preflight_failed` 409 body (also carries the affected steps in `details`). */
export interface ModelPreflightFailedErrorPayload
  extends ModelLifecycleErrorPayload<ModelPreflightErrorDetails> {
  code: 'model_preflight_failed';
}

/* ------------------------------------------------------------------------- *
 * Workflow export v2 / import remapping (Issue #64, T3-D)
 * ------------------------------------------------------------------------- */

/** Public capability summary exported for a model requirement — no credentials or endpoint. */
export interface WorkflowExportModelCapabilities {
  contextWindow?: number;
  vision?: VisionState;
  inputModalities?: ModelCapabilities['inputModalities'];
}

/**
 * One step's sanitised model requirement: enough to auto-match a local model by
 * `kind + modelKey`, never an API key or endpoint.
 */
export interface WorkflowExportModelRequirement {
  kind: ModelKind;
  modelKey: string;
  displayName: string;
  capabilities: WorkflowExportModelCapabilities;
}

export type WorkflowExportStepModelRequirements = Partial<
  Record<WorkflowModelSlot, WorkflowExportModelRequirement>
>;

/** Legacy v1 export document: no model requirements, imported unchanged. */
export interface WorkflowExportV1 {
  formatVersion: 1;
  name?: string;
  graph: GraphIR;
  blackboard?: BlackboardSnapshot;
  positions?: Record<string, { x: number; y: number }>;
}

/**
 * Sanitised workflow export v2. Any credential or private endpoint must be stripped before
 * serialising; `modelRequirements` replaces per-step model ids with public identities only.
 */
export interface WorkflowExportV2 {
  formatVersion: 2;
  exportedAt?: string;
  name: string;
  graph: GraphIR;
  blackboard?: BlackboardSnapshot;
  positions?: Record<string, { x: number; y: number }>;
  modelRequirements?: Record<string, WorkflowExportStepModelRequirements>;
}

/** One exported model requirement matched automatically to a local enabled model. */
export interface WorkflowImportMatched {
  stepId: string;
  slot: WorkflowModelSlot;
  kind: ModelKind;
  modelKey: string;
  modelId: string;
  displayName?: string;
}

/** One exported model requirement with no local match; the operator may remap it. */
export interface WorkflowImportUnmapped {
  stepId: string;
  slot: WorkflowModelSlot;
  requirement: WorkflowExportModelRequirement;
  reason: string;
}

/** A manual remap choice: bind a local `modelId`, or `null` to follow the system default. */
export interface WorkflowImportRemapEntry {
  slot: WorkflowModelSlot;
  modelId: string | null;
}

/**
 * `ImportWorkflowRequest.remap` — keyed by step node id (or `${stepId}:${slot}` when a step
 * has more than one unmatched slot).
 */
export type WorkflowImportRemap = Record<string, WorkflowImportRemapEntry>;

export interface ImportWorkflowRequest {
  /** Raw v1/v2 export document (v1 has no `modelRequirements` and imports unchanged). */
  export: WorkflowExportV2 | WorkflowExportV1 | Record<string, unknown>;
  remap?: WorkflowImportRemap;
  /**
   * Validate and plan only: run every check and compute `matched`/`unmapped`, but create no
   * workflow and write no draft. The response mirrors a real import and adds `dryRun: true`, so
   * the wizard can preview the unmapped slots before asking the operator to confirm.
   */
  dryRun?: boolean;
}

export interface ImportWorkflowResult {
  /** The new workflow's id; on a dry-run response this is a throwaway, nothing was persisted. */
  graphId: string;
  name: string;
  matched: WorkflowImportMatched[];
  unmapped: WorkflowImportUnmapped[];
  /** Present and `true` only on a dry-run response; no workflow or draft was written. */
  dryRun?: true;
}
