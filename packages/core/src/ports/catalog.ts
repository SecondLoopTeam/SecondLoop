/**
 * The provider/model centre contracts (Issue #62, Ticket 1A).
 *
 * Two ports replace the old three-role `CredentialPort` responsibilities without introducing a
 * redundant `ProviderRegistryPort`:
 *
 * - {@link ModelCatalogPort} is the management surface: list/create/update/delete providers and
 *   models, probe connectivity, read/write workspace defaults, and project an allow-list for the
 *   agent. It is what the settings centre drives.
 * - {@link ModelResolutionPort} is the runtime surface: turn a reference into a fully resolved
 *   {@link ModelTarget} the gateway can call, and answer "is this runnable right now".
 *
 * Both are frozen for the commercial-cloud M2 adapter: `ModelCatalogPort.writable === false`
 * makes the cloud deployment read-only, and no DTO here ever carries an API key.
 */
import type {
  ModelCapabilities,
  ModelDescriptor,
  ModelKind,
  ModelTarget,
  ProviderProtocol,
  ReasoningEffort,
  VisionState,
} from '../models/types.js';
import type { ModelReferenceSummary } from '../contracts/model-lifecycle.js';

/** Per-model-count summary shown on a provider card. */
export interface ProviderModelCounts {
  llm: number;
  image: number;
  tts: number;
  asr: number;
  video: number;
}

/**
 * A provider (channel) as the management UI sees it.
 *
 * `baseUrl` is included — it is the operator's own endpoint and the edit form needs it back.
 * `apiKey` never is: only {@link hasApiKey} is exposed, so the ciphertext never leaves the
 * control plane.
 */
export interface ProviderView {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  enabled: boolean;
  sortOrder: number;
  source: 'db' | 'env';
  modelCounts: ProviderModelCounts;
  createdAt: string;
  updatedAt: string;
}

/** Per-model defaults carried by a {@link ModelView}. */
export interface ModelDefaults {
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
}

/**
 * A model as the management UI sees it.
 *
 * No `apiKey` and no `baseUrl`: a model belongs to a provider and inherits that endpoint, so
 * echoing either here would be a credential leak for no benefit.
 */
export interface ModelView {
  id: string;
  providerId: string;
  providerName: string;
  modelKey: string;
  displayName: string;
  kind: ModelKind;
  protocol: ProviderProtocol;
  /** True when the model inherits its provider's protocol; false when it has an override. */
  protocolInherited: boolean;
  capabilities: ModelCapabilities;
  defaults: ModelDefaults;
  purposeNote?: string;
  visionState: VisionState;
  enabled: boolean;
  sortOrder: number;
  source: 'db' | 'env';
}

/** The workspace's chosen default model for each kind. All optional; only `llm` is required. */
export interface ModelDefaultsView {
  llmModelId?: string;
  /**
   * `null` explicitly clears the default; `undefined` leaves it unchanged. A non-llm kind has
   * no "must be set" rule, so an operator must be able to unset it after choosing one.
   */
  imageModelId?: string | null;
  ttsModelId?: string | null;
  asrModelId?: string | null;
  videoModelId?: string | null;
}

/** The outcome of a connectivity probe (test connection / pull model list / vision probe). */
export interface ProbeResult {
  ok: boolean;
  /** Human-readable Chinese message, safe to show directly. */
  message: string;
  latencyMs?: number;
  /** For an `llm` model probe: the three-state vision verdict. */
  vision?: VisionState;
  /** For "pull model list": the models the channel advertised. */
  models?: {
    modelKey: string;
    displayName?: string;
    inputTokenLimit?: number;
    outputTokenLimit?: number;
  }[];
  errorCode?: 'auth' | 'network' | 'unsupported' | 'rate_limited' | 'unknown';
}

/** Parameters for {@link ModelCatalogPort.createProvider}. */
export interface CreateProviderParams {
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  /** Omitted/empty means "no key yet" (valid for a local endpoint). */
  apiKey?: string;
  enabled?: boolean;
  sortOrder?: number;
}

/** Parameters for {@link ModelCatalogPort.updateProvider}. Omitted fields are left unchanged. */
export interface UpdateProviderParams {
  name?: string;
  protocol?: ProviderProtocol;
  baseUrl?: string;
  /** Omitted/empty means "keep the stored key". */
  apiKey?: string;
  enabled?: boolean;
  sortOrder?: number;
}

/** Parameters for {@link ModelCatalogPort.createModel}. */
export interface CreateModelParams {
  providerId: string;
  modelKey: string;
  displayName: string;
  kind: ModelKind;
  /** `undefined`/`null` = inherit the provider's protocol; a value is a single-model override. */
  protocolOverride?: ProviderProtocol | null;
  capabilities: ModelCapabilities;
  defaults?: ModelDefaults;
  purposeNote?: string;
  visionState?: VisionState;
  enabled?: boolean;
  sortOrder?: number;
}

/** Parameters for {@link ModelCatalogPort.updateModel}. Omitted fields are left unchanged. */
export interface UpdateModelParams {
  providerId?: string;
  modelKey?: string;
  displayName?: string;
  kind?: ModelKind;
  protocolOverride?: ProviderProtocol | null;
  capabilities?: ModelCapabilities;
  defaults?: ModelDefaults;
  purposeNote?: string | null;
  visionState?: VisionState;
  enabled?: boolean;
  sortOrder?: number;
}

/** Input for {@link ModelCatalogPort.probe}. */
export interface ProbeInput {
  kind: 'provider' | 'model';
  providerId: string;
  modelId?: string;
  /**
   * Provider-scope only: fetch the channel's model list without the follow-up text probe.
   * "拉取模型" uses this lightweight path so a slow chat endpoint cannot hold the dialog for
   * the full probe timeout; "测试连通" keeps the full probe by omitting it.
   */
  listOnly?: boolean;
  /**
   * Probe the unsaved form instead of the stored provider ("does what I typed work"). For a
   * new (unpersisted) model, `modelKey` names the wire model to probe.
   */
  draft?: {
    protocol: ProviderProtocol;
    baseUrl: string;
    apiKey?: string;
    modelKey?: string;
    /** New-model kind; `llm` when omitted. Lets an image model be probed before it is saved. */
    kind?: ModelKind;
  };
}

/**
 * The management seam for the provider/model centre.
 *
 * `writable: false` is how the commercial cloud hides channel/key configuration while still
 * letting the UI read what the operator's tenant is allowed to use.
 */
export interface ModelCatalogPort {
  readonly writable: boolean;
  listProviders(): Promise<ProviderView[]>;
  createProvider(p: CreateProviderParams): Promise<ProviderView>;
  updateProvider(id: string, patch: UpdateProviderParams): Promise<ProviderView>;
  deleteProvider(id: string): Promise<{ deleted: boolean }>;
  listModels(filter?: { kind?: ModelKind; providerId?: string }): Promise<ModelView[]>;
  createModel(m: CreateModelParams): Promise<ModelView>;
  updateModel(id: string, patch: UpdateModelParams): Promise<ModelView>;
  deleteModel(id: string): Promise<{ deleted: boolean }>;
  probe(input: ProbeInput): Promise<ProbeResult>;
  readDefaults(): Promise<ModelDefaultsView>;
  writeDefaults(patch: ModelDefaultsView): Promise<ModelDefaultsView>;
  listForAgent(): Promise<ModelDescriptor[]>;
  /**
   * Issue #64 delete/disable guards (T3-A implements): count the workflows whose step model
   * bindings and the workspace defaults still reference `modelId`.
   *
   * Optional during the Ticket 3 contract-lock step so every existing adapter keeps compiling;
   * absent means the catalogue cannot answer the guard question yet.
   */
  countReferences?(modelId: string): Promise<ModelReferenceSummary>;
}

/** One requirement's readiness result. */
export interface ModelReadiness {
  ref: string;
  ok: boolean;
  reason?: 'missing' | 'disabled' | 'no_key' | 'unsupported_protocol';
  message?: string;
}

/**
 * The runtime seam: resolve a reference to a callable target and answer readiness questions.
 *
 * The resolved {@link ModelTarget} is credential-free; the adapter that owns the ciphertext keys
 * it by `modelId` when it builds the actual request.
 */
export interface ModelResolutionPort {
  resolve(ref: string | 'default:llm' | 'default:image'): Promise<ModelTarget | null>;
  capabilities(modelId: string): Promise<ModelCapabilities | null>;
  ready(
    refs: (string | 'default:llm' | 'default:image')[],
  ): Promise<ModelReadiness[]>;
}
