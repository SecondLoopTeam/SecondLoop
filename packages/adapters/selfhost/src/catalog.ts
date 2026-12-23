import { and, asc, eq } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import {
  deriveReasoningCapabilities,
  normalizeReasoningCapabilities,
  scrubKnownSecrets,
  type CreateModelParams,
  type CreateProviderParams,
  type ModelCapabilities,
  type ModelDefaults,
  type ModelDefaultsView,
  type ModelDescriptor,
  type ModelKind,
  type ModelReadiness,
  type ModelReferenceSummary,
  type ModelResolutionPort,
  type ModelTarget,
  type ModelView,
  type ModelCatalogPort,
  type ProbeInput,
  type ProbeResult,
  type ProviderModelCounts,
  type ProviderProtocol,
  type ProviderView,
  type UpdateModelParams,
  type UpdateProviderParams,
  type VisionState,
} from '@secondloop/core';
import { models, providers, workbenchDrafts, workflows, workspaceModelDefaults } from '@secondloop/db/schema';
import { decryptSecret, encryptSecret } from './credential-crypto.js';
import {
  createModelTransport,
  ModelTransportError,
  type ModelTransport,
  type TransportSecret,
} from './model-transport.js';
import { scrubAnyRunText } from './secret-registry.js';
import { probeVision, VISION_PROBE_TIMEOUT_MS } from './vision-probe.js';

/**
 * The self-hosted provider/model catalogue (Issue #62, Ticket 1A).
 *
 * Implements both frozen ports over the `providers` / `models` / `workspace_model_defaults`
 * tables, and adds one internal seam the ports deliberately do not have: `resolveSecret`. The
 * frozen `ModelTarget` carries no credential and no endpoint (structurally, not by convention),
 * so the gateway asks this adapter for the key by model id instead.
 *
 * Environment fallback: a database with no provider row at all synthesises read-only
 * `source: 'env'` entries from `SECONDLOOP_LLM_*`, which is what keeps a zero-configuration
 * deployment runnable. One real provider row switches that synthesis off entirely, so a
 * half-migrated database cannot silently keep using the env model.
 */

export type CatalogErrorCode =
  | 'provider_in_use'
  | 'provider_has_models'
  | 'model_referenced'
  | 'model_is_default'
  | 'default_llm_required'
  | 'default_kind_mismatch'
  | 'model_kind_unsupported'
  | 'duplicate_model'
  | 'duplicate_provider'
  | 'not_found'
  | 'read_only';

/**
 * A catalogue rule violation with a stable code.
 *
 * The route layer maps `code` to an HTTP status; nothing here guesses at one, because the same
 * rule can be a 409 on create and an inline validation message in the UI.
 */
export class CatalogError extends Error {
  readonly code: CatalogErrorCode;
  /**
   * Machine-readable details for the lifecycle rejections (Issue #64 T3-A): the affected
   * workflows/default roles for a model delete, or the model ids still under a channel. Never
   * carries credentials — only ids and public names.
   */
  readonly details?: unknown;

  constructor(code: CatalogErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'CatalogError';
    this.code = code;
    this.details = details;
  }
}

/** The environment-derived provider's synthetic id; its models are `env:llm` / `env:image`. */
export const ENV_PROVIDER_ID = 'env';
export const ENV_LLM_MODEL_ID = 'env:llm';
export const ENV_IMAGE_MODEL_ID = 'env:image';

const MODEL_KINDS: ModelKind[] = ['llm', 'image', 'tts', 'asr', 'video'];
const PROTOCOLS: ProviderProtocol[] = ['openai', 'anthropic', 'gemini'];
/** Kinds the execution path can actually run this cycle (2A). */
const RUNNABLE_KINDS: ModelKind[] = ['llm', 'image'];

/** The step model slots a workflow graph can bind; every one counts as a reference. */
const REFERENCE_SLOTS = ['llm', 'image', 'tts', 'asr', 'video'] as const;

/** One workflow's graph, as the reference scan needs it. `graph` is the stored draft JSON. */
interface ReferenceWorkflowRow {
  id: string;
  name: string;
  graph: unknown;
}

function emptyReferenceSummary(): ModelReferenceSummary {
  return { workflowIds: [], workflowNames: [], isDefault: false, defaultRoles: [] };
}

function defaultRoleLabel(role: 'llm' | 'image'): string {
  return role === 'llm' ? '主 Agent 默认模型' : '默认生图模型';
}

/** "该模型正作为主 Agent 默认模型使用" (both roles joined when a model serves two). */
function defaultRoleSentence(roles: readonly ('llm' | 'image')[]): string {
  if (roles.length === 0) return '该模型正作为系统默认模型使用';
  return `该模型正作为${roles.map(defaultRoleLabel).join('和')}使用`;
}

/** Append the referenced-workflow list to a default-delete message, when there is one. */
function referencedSuffix(summary: ModelReferenceSummary): string {
  if (summary.workflowIds.length === 0) return '';
  return `此外它仍被 ${String(summary.workflowIds.length)} 个工作流引用（${summary.workflowNames.join('、')}）。`;
}

/**
 * Count which workflows and workspace defaults still reference a model (Issue #64 T3-A).
 *
 * Pure over the already-loaded rows: the adapter runs one query for the workflow/draft graph
 * pairs and one for the defaults, then folds them here. The graph's steps bind models as
 * `node.models[slot].modelId`, so a model is referenced when any step slot names it. Workflow
 * ids/names are de-duplicated (a workflow binding one model in two steps counts once), and a
 * workspace default marks the model even when no workflow binds it.
 */
function collectReferences(
  rows: readonly ReferenceWorkflowRow[],
  defaults: { llmModelId?: string | null; imageModelId?: string | null } | null,
): Map<string, ModelReferenceSummary> {
  const map = new Map<string, ModelReferenceSummary>();
  const ensure = (id: string): ModelReferenceSummary => {
    let summary = map.get(id);
    if (summary === undefined) {
      summary = emptyReferenceSummary();
      map.set(id, summary);
    }
    return summary;
  };

  for (const row of rows) {
    const graph = row.graph as { nodes?: unknown } | null;
    const nodes = Array.isArray(graph?.nodes) ? (graph.nodes as unknown[]) : [];
    for (const node of nodes) {
      if (typeof node !== 'object' || node === null) continue;
      const step = node as { nodeType?: unknown; models?: unknown };
      if (step.nodeType !== 'step') continue;
      const models = step.models;
      if (typeof models !== 'object' || models === null) continue;
      for (const slot of REFERENCE_SLOTS) {
        const binding = (models as Record<string, unknown>)[slot];
        if (typeof binding !== 'object' || binding === null) continue;
        const modelId = (binding as { modelId?: unknown }).modelId;
        if (typeof modelId !== 'string' || modelId.trim() === '') continue;
        const summary = ensure(modelId.trim());
        if (!summary.workflowIds.includes(row.id)) {
          summary.workflowIds.push(row.id);
          summary.workflowNames.push(row.name);
        }
      }
    }
  }

  if (defaults !== null) {
    const roles: ('llm' | 'image')[] = ['llm', 'image'];
    for (const role of roles) {
      const id = role === 'llm' ? defaults.llmModelId : defaults.imageModelId;
      if (typeof id !== 'string' || id === '') continue;
      const summary = ensure(id);
      summary.isDefault = true;
      if (!summary.defaultRoles.includes(role)) summary.defaultRoles.push(role);
    }
  }

  return map;
}

/** The environment-derived fallback values a zero-configuration deployment runs on. */
export interface CatalogEnv {
  baseUrl: string;
  apiKey: string;
  model: string;
  imageModel: string;
}

/** The catalogue surface the gateway needs: both frozen ports plus the credential seam. */
export interface SelfhostModelCatalog extends ModelCatalogPort, ModelResolutionPort {
  /**
   * Decrypt the credential for `ref`, together with the endpoint it belongs to.
   *
   * Internal: never part of a frozen port and never passed to a DTO. Returns `{apiKey: ''}` for
   * a keyless local endpoint rather than null, because "no key configured" is a valid state.
   */
  resolveSecret(ref: string | 'default:llm' | 'default:image'): Promise<TransportSecret | null>;
  /**
   * Issue #64 T3-A: one scan of the workspace's workflow graphs and defaults, keyed by model id.
   * Lets `GET /api/models` attach a reference count for every model in a single pass instead of
   * asking {@link ModelCatalogPort.countReferences} once per model (N+1). Optional so the
   * env-only and hand-built test catalogues need not implement it.
   */
  countAllReferences?(): Promise<Map<string, ModelReferenceSummary>>;
}

export interface SelfhostModelCatalogOptions {
  db: PgDatabase<any>;
  workspaceId: string;
  signingSecret: string;
  env: CatalogEnv;
  /** Injected so probes go through the same transport as the runtime paths. */
  transport?: ModelTransport;
  fetchImpl?: typeof fetch;
}

type ProviderRow = typeof providers.$inferSelect;
type ModelRow = typeof models.$inferSelect;
type DefaultsRow = typeof workspaceModelDefaults.$inferSelect;

interface ResolvedModel {
  model: ModelRow | null;
  provider: ProviderRow | null;
  /** The synthetic env entry, when the database has no provider row at all. */
  env: EnvEntry | null;
}

interface EnvEntry {
  modelId: string;
  kind: 'llm' | 'image';
  modelKey: string;
  displayName: string;
  apiKey: string;
  baseUrl: string;
}

function emptyCounts(): ProviderModelCounts {
  return { llm: 0, image: 0, tts: 0, asr: 0, video: 0 };
}

function iso(value: Date | null | undefined): string {
  return (value ?? new Date(0)).toISOString();
}

function envEntries(env: CatalogEnv): EnvEntry[] {
  const entries: EnvEntry[] = [];
  if (env.model.trim() !== '') {
    entries.push({
      modelId: ENV_LLM_MODEL_ID,
      kind: 'llm',
      modelKey: env.model,
      displayName: env.model,
      apiKey: env.apiKey,
      baseUrl: env.baseUrl,
    });
  }
  if (env.imageModel.trim() !== '') {
    entries.push({
      modelId: ENV_IMAGE_MODEL_ID,
      kind: 'image',
      modelKey: env.imageModel,
      displayName: env.imageModel,
      apiKey: env.apiKey,
      baseUrl: env.baseUrl,
    });
  }
  return entries;
}

/** The env provider card, present only while the database has no provider at all. */
function envProviderView(env: CatalogEnv): ProviderView {
  const entries = envEntries(env);
  const counts = emptyCounts();
  for (const entry of entries) counts[entry.kind] += 1;
  return {
    id: ENV_PROVIDER_ID,
    name: '环境变量',
    protocol: 'openai',
    baseUrl: env.baseUrl,
    hasApiKey: env.apiKey !== '',
    enabled: true,
    sortOrder: -1,
    source: 'env',
    modelCounts: counts,
    createdAt: iso(null),
    updatedAt: iso(null),
  };
}

function envCapabilities(entry: EnvEntry): ModelCapabilities {
  return {
    vision: 'unknown',
    toolCall: entry.kind === 'llm',
    reasoning: { supported: false, tiers: [] },
    inputModalities: ['text'],
    outputModalities: entry.kind === 'image' ? ['image'] : ['text'],
  };
}

function envModelView(entry: EnvEntry): ModelView {
  const protocol: ProviderProtocol = 'openai';
  return {
    id: entry.modelId,
    providerId: ENV_PROVIDER_ID,
    providerName: '环境变量',
    modelKey: entry.modelKey,
    displayName: entry.displayName,
    kind: entry.kind,
    protocol,
    protocolInherited: true,
    capabilities: envCapabilities(entry),
    defaults: {},
    visionState: 'unknown',
    enabled: true,
    sortOrder: entry.kind === 'llm' ? 0 : 1,
    source: 'env',
  };
}

/**
 * Fill in a stored capability blob.
 *
 * Rows written before a field existed (or by hand) must not crash the runtime, so a missing
 * block is defaulted rather than trusted. `vision` always comes from `vision_state`, which is the
 * probe's authoritative verdict and the only field that gets reset on a credential change.
 */
export function capabilitiesOf(model: ModelRow): ModelCapabilities {
  const raw =
    typeof model.capabilitiesJson === 'object' && model.capabilitiesJson !== null
      ? (model.capabilitiesJson as Partial<ModelCapabilities>)
      : {};
  const reasoningRaw = raw.reasoning;
  const reasoning =
    typeof reasoningRaw === 'object' &&
    reasoningRaw !== null &&
    typeof reasoningRaw.supported === 'boolean' &&
    Array.isArray(reasoningRaw.tiers)
      ? {
          supported: reasoningRaw.supported,
          tiers: reasoningRaw.tiers.filter(
            (tier): tier is 'off' | 'low' | 'medium' | 'high' =>
              tier === 'off' || tier === 'low' || tier === 'medium' || tier === 'high',
          ),
          ...(typeof reasoningRaw.floorNote === 'string'
            ? { floorNote: reasoningRaw.floorNote }
            : {}),
        }
      : normalizeReasoningCapabilities({
          supported: typeof reasoningRaw?.supported === 'boolean' ? reasoningRaw.supported : false,
        });
  const modalities = (value: unknown): ('text' | 'image' | 'audio' | 'video')[] =>
    Array.isArray(value)
      ? value.filter(
          (item): item is 'text' | 'image' | 'audio' | 'video' =>
            item === 'text' || item === 'image' || item === 'audio' || item === 'video',
        )
      : [];
  const inputModalities = modalities(raw.inputModalities);
  const outputModalities = modalities(raw.outputModalities);
  return {
    vision: model.visionState,
    toolCall: raw.toolCall === true,
    reasoning,
    ...(typeof raw.contextWindow === 'number' ? { contextWindow: raw.contextWindow } : {}),
    ...(typeof raw.maxOutput === 'number' ? { maxOutput: raw.maxOutput } : {}),
    inputModalities: inputModalities.length === 0 ? ['text'] : inputModalities,
    outputModalities: outputModalities.length === 0 ? ['text'] : outputModalities,
    ...(typeof raw.pricing === 'object' && raw.pricing !== null ? { pricing: raw.pricing } : {}),
  };
}

function defaultsOf(model: ModelRow): ModelDefaults {
  const raw =
    typeof model.defaultsJson === 'object' && model.defaultsJson !== null
      ? model.defaultsJson
      : {};
  const out: ModelDefaults = {};
  const effort = (raw as { reasoningEffort?: unknown }).reasoningEffort;
  if (
    effort === 'off' ||
    effort === 'low' ||
    effort === 'medium' ||
    effort === 'high' ||
    effort === 'default'
  ) {
    out.reasoningEffort = effort;
  }
  const temperature = (raw as { temperature?: unknown }).temperature;
  if (typeof temperature === 'number' && Number.isFinite(temperature)) {
    out.temperature = temperature;
  }
  return out;
}

function protocolOf(model: ModelRow, provider: ProviderRow): ProviderProtocol {
  return model.protocolOverride ?? provider.protocol;
}

function providerView(
  provider: ProviderRow,
  rows: ModelRow[],
): ProviderView {
  const counts = emptyCounts();
  for (const row of rows) {
    if (row.providerId === provider.id) counts[row.kind] += 1;
  }
  return {
    id: provider.id,
    name: provider.name,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    hasApiKey: provider.apiKeyCiphertext !== '',
    enabled: provider.enabled,
    sortOrder: provider.sortOrder,
    source: 'db',
    modelCounts: counts,
    createdAt: iso(provider.createdAt),
    updatedAt: iso(provider.updatedAt),
  };
}

function modelView(model: ModelRow, provider: ProviderRow): ModelView {
  return {
    id: model.id,
    providerId: model.providerId,
    providerName: provider.name,
    modelKey: model.modelKey,
    displayName: model.displayName,
    kind: model.kind,
    protocol: protocolOf(model, provider),
    protocolInherited: model.protocolOverride === null,
    capabilities: capabilitiesOf(model),
    defaults: defaultsOf(model),
    ...(model.purposeNote === null ? {} : { purposeNote: model.purposeNote }),
    visionState: model.visionState,
    enabled: model.enabled,
    sortOrder: model.sortOrder,
    source: 'db',
  };
}

function descriptorOf(view: ModelView, defaults: ModelDefaultsView): ModelDescriptor {
  return {
    modelId: view.id,
    displayName: view.displayName,
    modelKey: view.modelKey,
    kind: view.kind,
    providerName: view.providerName,
    protocol: view.protocol,
    ...(view.purposeNote === undefined ? {} : { purposeNote: view.purposeNote }),
    capabilities: view.capabilities,
    ...(view.kind === 'llm' && defaults.llmModelId === view.id ? { isDefaultLlm: true } : {}),
    ...(view.kind === 'image' && defaults.imageModelId === view.id
      ? { isDefaultImage: true }
      : {}),
    source: view.source,
  };
}

function targetOf(
  model: ModelRow,
  provider: ProviderRow,
): ModelTarget {
  return {
    modelId: model.id,
    providerId: provider.id,
    providerName: provider.name,
    modelKey: model.modelKey,
    displayName: model.displayName,
    kind: model.kind,
    protocol: protocolOf(model, provider),
    capabilities: capabilitiesOf(model),
    defaults: defaultsOf(model),
    enabled: model.enabled && provider.enabled,
  };
}

function targetOfEnv(entry: EnvEntry): ModelTarget {
  return {
    modelId: entry.modelId,
    providerId: ENV_PROVIDER_ID,
    providerName: '环境变量',
    modelKey: entry.modelKey,
    displayName: entry.displayName,
    kind: entry.kind,
    protocol: 'openai',
    capabilities: envCapabilities(entry),
    defaults: {},
    enabled: true,
  };
}

function isUniqueViolation(error: unknown): boolean {
  // drizzle wraps driver errors in a `DrizzleQueryError`; the PostgreSQL code lives on the cause.
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    if ((current as { code?: unknown }).code === '23505') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function defaultRefKind(ref: string): 'llm' | 'image' | null {
  if (ref === 'default:llm') return 'llm';
  if (ref === 'default:image') return 'image';
  return null;
}

/** A probe target needs the same shape the runtime resolves, without a stored row. */
function syntheticTarget(params: {
  protocol: ProviderProtocol;
  modelKey: string;
  providerId: string;
  providerName: string;
  kind: ModelKind;
  capabilities?: ModelCapabilities;
}): ModelTarget {
  return {
    modelId: `probe:${params.modelKey}`,
    providerId: params.providerId,
    providerName: params.providerName,
    modelKey: params.modelKey,
    displayName: params.modelKey,
    kind: params.kind,
    protocol: params.protocol,
    capabilities:
      params.capabilities ?? {
        vision: 'unknown',
        toolCall: params.kind === 'llm',
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: params.kind === 'image' ? ['image'] : ['text'],
      },
    defaults: {},
    enabled: true,
  };
}

/**
 * Fold the product-path reasoning knowledge (Gemini Pro floor, gpt-5 minimal, o-series
 * no-off) into a submitted capability blob.
 *
 * An explicit `floorNote` from the UI is the operator's own statement about this model and is
 * never overwritten; everything else is left exactly as submitted except for the models
 * {@link deriveReasoningCapabilities} recognises.
 */
function withDerivedReasoning(
  protocol: ProviderProtocol,
  modelKey: string,
  capabilities: ModelCapabilities,
): ModelCapabilities {
  const incoming = capabilities.reasoning;
  if (incoming !== undefined && incoming !== null && typeof incoming.floorNote === 'string' && incoming.floorNote !== '') {
    return { ...capabilities, reasoning: incoming };
  }
  return {
    ...capabilities,
    reasoning: deriveReasoningCapabilities({ protocol, modelKey, requestedDefault: incoming }),
  };
}

export function createSelfhostModelCatalog(
  options: SelfhostModelCatalogOptions,
): SelfhostModelCatalog {  const { db, workspaceId, signingSecret, env } = options;
  const transport = options.transport ?? createModelTransport({ ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }) });

  async function loadProviders(): Promise<ProviderRow[]> {
    return (await db
      .select()
      .from(providers)
      .where(eq(providers.workspaceId, workspaceId))
      .orderBy(asc(providers.sortOrder), asc(providers.createdAt))) as ProviderRow[];
  }

  async function loadModels(): Promise<ModelRow[]> {
    return (await db
      .select()
      .from(models)
      .where(eq(models.workspaceId, workspaceId))
      .orderBy(asc(models.sortOrder), asc(models.createdAt))) as ModelRow[];
  }

  async function loadDefaults(): Promise<DefaultsRow | null> {
    const rows = (await db
      .select()
      .from(workspaceModelDefaults)
      .where(eq(workspaceModelDefaults.workspaceId, workspaceId))
      .limit(1)) as DefaultsRow[];
    return rows[0] ?? null;
  }

  /**
   * One query for every workflow's graph and one for the defaults; no per-model scan.
   *
   * The graph lives on `workbench_drafts`, not `workflows`, so the two are joined by
   * `(workspace_id, graph_id)`. A workflow with no draft (never opened in the canvas) has a
   * null graph and is skipped. Self-host scale is small, so scanning the JSON in memory is
   * simpler and far easier to read/test than a multi-slot jsonb path expression.
   */
  async function loadReferenceRows(): Promise<ReferenceWorkflowRow[]> {
    return (await db
      .select({ id: workflows.graphId, name: workflows.name, graph: workbenchDrafts.graph })
      .from(workflows)
      .leftJoin(
        workbenchDrafts,
        and(
          eq(workbenchDrafts.workspaceId, workflows.workspaceId),
          eq(workbenchDrafts.graphId, workflows.graphId),
        ),
      )
      .where(eq(workflows.workspaceId, workspaceId))) as ReferenceWorkflowRow[];
  }

  async function allReferenceSummaries(): Promise<Map<string, ModelReferenceSummary>> {
    const [rows, defaults] = await Promise.all([loadReferenceRows(), loadDefaults()]);
    return collectReferences(rows, defaults);
  }

  function envMode(providerRows: ProviderRow[]): boolean {
    return providerRows.length === 0;
  }

  function defaultsView(row: DefaultsRow | null, providerRows: ProviderRow[]): ModelDefaultsView {
    if (envMode(providerRows)) {
      const entries = envEntries(env);
      const llm = entries.find((entry) => entry.kind === 'llm');
      const image = entries.find((entry) => entry.kind === 'image');
      return {
        ...(llm === undefined ? {} : { llmModelId: llm.modelId }),
        ...(image === undefined ? {} : { imageModelId: image.modelId }),
      };
    }
    if (row === null) return {};
    return {
      ...(row.llmModelId === null ? {} : { llmModelId: row.llmModelId }),
      ...(row.imageModelId === null ? {} : { imageModelId: row.imageModelId }),
      ...(row.ttsModelId === null ? {} : { ttsModelId: row.ttsModelId }),
      ...(row.asrModelId === null ? {} : { asrModelId: row.asrModelId }),
      ...(row.videoModelId === null ? {} : { videoModelId: row.videoModelId }),
    };
  }

  async function resolveModel(ref: string): Promise<ResolvedModel> {
    const providerRows = await loadProviders();
    if (envMode(providerRows)) {
      const kind = defaultRefKind(ref);
      const entries = envEntries(env);
      if (ref === ENV_LLM_MODEL_ID || ref === ENV_IMAGE_MODEL_ID || kind !== null) {
        const wantedKind = kind ?? (ref === ENV_LLM_MODEL_ID ? 'llm' : 'image');
        const entry = entries.find((candidate) => candidate.kind === wantedKind);
        return { model: null, provider: null, env: entry ?? null };
      }
      return { model: null, provider: null, env: null };
    }

    const modelRows = await loadModels();
    let modelId = ref;
    if (ref === 'default:llm' || ref === 'default:image') {
      const defaults = defaultsView(await loadDefaults(), providerRows);
      const id = ref === 'default:llm' ? defaults.llmModelId : defaults.imageModelId;
      if (id === undefined || id === null) return { model: null, provider: null, env: null };
      modelId = id;
    }
    const model = modelRows.find((row) => row.id === modelId) ?? null;
    if (model === null) return { model: null, provider: null, env: null };
    const provider = providerRows.find((row) => row.id === model.providerId) ?? null;
    if (provider === null) return { model: null, provider: null, env: null };
    return { model, provider, env: null };
  }

  async function secretFor(resolved: ResolvedModel): Promise<TransportSecret | null> {
    if (resolved.env !== null) {
      return { apiKey: resolved.env.apiKey, baseUrl: resolved.env.baseUrl };
    }
    if (resolved.model === null || resolved.provider === null) return null;
    if (!resolved.model.enabled || !resolved.provider.enabled) return null;
    let apiKey = '';
    if (resolved.provider.apiKeyCiphertext !== '') {
      try {
        apiKey = decryptSecret(signingSecret, resolved.provider.apiKeyCiphertext);
      } catch {
        // A corrupt ciphertext is reported as "no key" rather than as a crash; the settings page
        // then shows the operator that a key must be re-entered.
        apiKey = '';
      }
    }
    return { apiKey, baseUrl: resolved.provider.baseUrl };
  }

  async function resolveTarget(
    ref: string,
  ): Promise<{ target: ModelTarget; secret: TransportSecret | null; disabled: boolean } | null> {
    const resolved = await resolveModel(ref);
    if (resolved.env !== null) {
      return {
        target: targetOfEnv(resolved.env),
        secret: { apiKey: resolved.env.apiKey, baseUrl: resolved.env.baseUrl },
        disabled: false,
      };
    }
    if (resolved.model === null || resolved.provider === null) return null;
    return {
      target: targetOf(resolved.model, resolved.provider),
      secret: await secretFor(resolved),
      disabled: !resolved.model.enabled || !resolved.provider.enabled,
    };
  }

  const catalog: SelfhostModelCatalog = {
    writable: true,

    async listProviders(): Promise<ProviderView[]> {
      const providerRows = await loadProviders();
      if (envMode(providerRows)) return [envProviderView(env)];
      const rows = await loadModels();
      return providerRows.map((provider) => providerView(provider, rows));
    },

    async createProvider(p: CreateProviderParams): Promise<ProviderView> {
      if (!PROTOCOLS.includes(p.protocol)) {
        throw new CatalogError('not_found', `不支持的接口格式：${String(p.protocol)}`);
      }
      if (p.name.trim() === '') {
        throw new CatalogError('not_found', '渠道名称不能为空。');
      }
      try {
        const inserted = (await db
          .insert(providers)
          .values({
            workspaceId,
            name: p.name.trim(),
            protocol: p.protocol,
            baseUrl: p.baseUrl.trim(),
            apiKeyCiphertext: p.apiKey === undefined || p.apiKey === '' ? '' : encryptSecret(signingSecret, p.apiKey),
            enabled: p.enabled ?? true,
            sortOrder: p.sortOrder ?? 0,
          })
          .returning()) as ProviderRow[];
        const row = inserted[0];
        if (row === undefined) throw new CatalogError('not_found', '渠道创建失败。');
        return providerView(row, []);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new CatalogError('duplicate_provider', `渠道名称「${p.name}」已存在，请换一个名称。`);
        }
        throw error;
      }
    },

    async updateProvider(id: string, patch: UpdateProviderParams): Promise<ProviderView> {
      const existing = (await loadProviders()).find((row) => row.id === id);
      if (existing === undefined) throw new CatalogError('not_found', '渠道不存在。');
      const values: Partial<ProviderRow> = {};
      if (patch.name !== undefined && patch.name.trim() !== '') values.name = patch.name.trim();
      if (patch.protocol !== undefined) {
        if (!PROTOCOLS.includes(patch.protocol)) {
          throw new CatalogError('not_found', `不支持的接口格式：${String(patch.protocol)}`);
        }
        values.protocol = patch.protocol;
      }
      if (patch.baseUrl !== undefined) values.baseUrl = patch.baseUrl.trim();
      if (patch.enabled !== undefined) values.enabled = patch.enabled;
      if (patch.sortOrder !== undefined) values.sortOrder = patch.sortOrder;
      // An empty/omitted key means "keep the stored ciphertext": the edit form never echoes it.
      if (patch.apiKey !== undefined && patch.apiKey !== '') {
        values.apiKeyCiphertext = encryptSecret(signingSecret, patch.apiKey);
      }
      values.updatedAt = new Date();

      // Any change to the identity of the upstream invalidates a vision verdict: the old answer
      // was about a different endpoint, protocol, model or key.
      const identityChanged =
        (values.protocol !== undefined && values.protocol !== existing.protocol) ||
        (values.baseUrl !== undefined && values.baseUrl !== existing.baseUrl) ||
        values.apiKeyCiphertext !== undefined;

      try {
        const updated = (await db
          .update(providers)
          .set(values)
          .where(and(eq(providers.id, id), eq(providers.workspaceId, workspaceId)))
          .returning()) as ProviderRow[];
        const row = updated[0];
        if (row === undefined) throw new CatalogError('not_found', '渠道不存在。');
        if (identityChanged) {
          await db
            .update(models)
            .set({ visionState: 'unknown', updatedAt: new Date() })
            .where(and(eq(models.workspaceId, workspaceId), eq(models.providerId, id)));
        }
        return providerView(row, await loadModels());
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new CatalogError('duplicate_provider', '渠道名称已存在，请换一个名称。');
        }
        throw error;
      }
    },

    async deleteProvider(id: string): Promise<{ deleted: boolean }> {
      const providerRows = await loadProviders();
      const existing = providerRows.find((row) => row.id === id);
      if (existing === undefined) throw new CatalogError('not_found', '渠道不存在。');
      const owned = (await loadModels()).filter((row) => row.providerId === id);
      if (owned.length > 0) {
        // Issue #64 T3-A: only an *enabled* or *referenced* model blocks a channel delete. A
        // channel whose remaining models are all disabled and unbound may be removed, cascading
        // those dead rows (the `models` FK is `on delete restrict`, so they must go first).
        const refs = await allReferenceSummaries();
        const referenced = owned.filter((row) => {
          const summary = refs.get(row.id);
          return summary !== undefined && (summary.workflowIds.length > 0 || summary.isDefault);
        });
        const enabled = owned.filter((row) => row.enabled);
        if (enabled.length > 0 || referenced.length > 0) {
          throw new CatalogError(
            'provider_has_models',
            `该渠道下仍有 ${String(enabled.length)} 个已启用模型、${String(referenced.length)} 个被工作流或默认设置引用的模型，请先停用并解除引用、或迁移后再删除渠道。`,
            { modelIds: owned.map((row) => row.id), referencedModelIds: referenced.map((row) => row.id) },
          );
        }
        await db
          .delete(models)
          .where(and(eq(models.workspaceId, workspaceId), eq(models.providerId, id)));
      }
      await db
        .delete(providers)
        .where(and(eq(providers.id, id), eq(providers.workspaceId, workspaceId)));
      return { deleted: true };
    },

    async listModels(filter?: { kind?: ModelKind; providerId?: string }): Promise<ModelView[]> {
      const providerRows = await loadProviders();
      if (envMode(providerRows)) {
        return envEntries(env)
          .map(envModelView)
          .filter((view) => filter?.kind === undefined || view.kind === filter.kind)
          .filter(
            (view) => filter?.providerId === undefined || view.providerId === filter.providerId,
          );
      }
      const rows = await loadModels();
      return rows
        .filter((row) => filter?.kind === undefined || row.kind === filter.kind)
        .filter(
          (row) => filter?.providerId === undefined || row.providerId === filter.providerId,
        )
        .map((row) => {
          const provider = providerRows.find((candidate) => candidate.id === row.providerId);
          return provider === undefined ? null : modelView(row, provider);
        })
        .filter((view): view is ModelView => view !== null);
    },

    async createModel(m: CreateModelParams): Promise<ModelView> {
      if (!MODEL_KINDS.includes(m.kind)) {
        throw new CatalogError('not_found', `不支持的模型类型：${String(m.kind)}`);
      }
      if (m.protocolOverride !== undefined && m.protocolOverride !== null) {
        if (!PROTOCOLS.includes(m.protocolOverride)) {
          throw new CatalogError('not_found', `不支持的接口格式：${String(m.protocolOverride)}`);
        }
      }
      const providerRows = await loadProviders();
      const provider = providerRows.find((row) => row.id === m.providerId);
      if (provider === undefined) throw new CatalogError('not_found', '所属渠道不存在。');
      const protocol = m.protocolOverride ?? provider.protocol;
      if (protocol === 'anthropic' && m.kind === 'image') {
        throw new CatalogError(
          'model_kind_unsupported',
          'Anthropic 协议不支持文生图，请改用 OpenAI 兼容或 Gemini 渠道。',
        );
      }
      try {
        // A fresh row stores one verdict in both places: an explicit `visionState` wins, otherwise
        // the capability the caller sent decides (a manual selection must not be dropped into
        // `unknown`), and `unknown` is only the fallback for "nothing said".
        const visionState = nextVisionState('unknown', {
          ...(m.visionState === undefined ? {} : { visionState: m.visionState }),
          capabilitiesVision: m.capabilities.vision,
        }) ?? 'unknown';
        const inserted = (await db
          .insert(models)
          .values({
            workspaceId,
            providerId: m.providerId,
            modelKey: m.modelKey.trim(),
            displayName: m.displayName.trim() === '' ? m.modelKey.trim() : m.displayName.trim(),
            kind: m.kind,
            protocolOverride: m.protocolOverride ?? null,
            capabilitiesJson: withVision(
              withDerivedReasoning(protocol, m.modelKey.trim(), m.capabilities),
              visionState,
            ),
            defaultsJson: m.defaults ?? {},
            purposeNote: m.purposeNote ?? null,
            visionState,
            enabled: m.enabled ?? true,
            sortOrder: m.sortOrder ?? 0,
          })
          .returning()) as ModelRow[];
        const row = inserted[0];
        if (row === undefined) throw new CatalogError('not_found', '模型创建失败。');
        return modelView(row, provider);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new CatalogError(
            'duplicate_model',
            `该渠道下已存在模型「${m.modelKey}」（${m.kind}），请勿重复添加。`,
          );
        }
        throw error;
      }
    },

    async updateModel(id: string, patch: UpdateModelParams): Promise<ModelView> {
      const providerRows = await loadProviders();
      const row = (await loadModels()).find((candidate) => candidate.id === id);
      if (row === undefined) throw new CatalogError('not_found', '模型不存在。');
      const nextProviderId = patch.providerId ?? row.providerId;
      const provider = providerRows.find((candidate) => candidate.id === nextProviderId);
      if (provider === undefined) throw new CatalogError('not_found', '所属渠道不存在。');
      const nextKind = patch.kind ?? row.kind;
      if (!MODEL_KINDS.includes(nextKind)) {
        throw new CatalogError('not_found', `不支持的模型类型：${String(nextKind)}`);
      }
      const nextOverride =
        patch.protocolOverride === undefined ? row.protocolOverride : patch.protocolOverride;
      if (nextOverride !== null && nextOverride !== undefined && !PROTOCOLS.includes(nextOverride)) {
        throw new CatalogError('not_found', `不支持的接口格式：${String(nextOverride)}`);
      }
      if ((nextOverride ?? provider.protocol) === 'anthropic' && nextKind === 'image') {
        throw new CatalogError(
          'model_kind_unsupported',
          'Anthropic 协议不支持文生图，请改用 OpenAI 兼容或 Gemini 渠道。',
        );
      }

      const values: Partial<ModelRow> = { updatedAt: new Date() };
      if (patch.providerId !== undefined) values.providerId = patch.providerId;
      if (patch.modelKey !== undefined && patch.modelKey.trim() !== '') {
        values.modelKey = patch.modelKey.trim();
      }
      if (patch.displayName !== undefined && patch.displayName.trim() !== '') {
        values.displayName = patch.displayName.trim();
      }
      if (patch.kind !== undefined) values.kind = patch.kind;
      if (patch.protocolOverride !== undefined) values.protocolOverride = patch.protocolOverride;

      // The verdict belongs to the exact (channel, protocol, model, key) combination it was measured
      // on; any of those moving makes it a statement about something else. It also outranks a
      // `capabilities.vision` carried in the same patch: that value described the old identity.
      const identityChanged =
        (patch.providerId !== undefined && patch.providerId !== row.providerId) ||
        (patch.modelKey !== undefined && patch.modelKey.trim() !== row.modelKey) ||
        (patch.protocolOverride !== undefined && patch.protocolOverride !== row.protocolOverride);
      const visionState =
        identityChanged && patch.visionState === undefined
          ? 'unknown'
          : nextVisionState(row.visionState, {
              ...(patch.visionState === undefined ? {} : { visionState: patch.visionState }),
              ...(patch.capabilities === undefined
                ? {}
                : { capabilitiesVision: patch.capabilities.vision }),
            });
      if (visionState !== undefined) values.visionState = visionState;

      if (patch.capabilities !== undefined) {
        const nextModelKey =
          patch.modelKey !== undefined && patch.modelKey.trim() !== ''
            ? patch.modelKey.trim()
            : row.modelKey;
        values.capabilitiesJson = withVision(
          withDerivedReasoning(
            nextOverride ?? provider.protocol,
            nextModelKey,
            patch.capabilities,
          ),
          // The blob mirrors the column, so the two can never disagree on read.
          visionState ?? row.visionState,
        );
      } else if (visionState !== undefined) {
        // Only the verdict moved this time: keep every other capability as stored, but make the
        // mirror agree with the column instead of leaving the previous value behind.
        values.capabilitiesJson = withVision(capabilitiesOf(row), visionState);
      }
      if (patch.defaults !== undefined) values.defaultsJson = patch.defaults;
      if (patch.purposeNote !== undefined) values.purposeNote = patch.purposeNote;
      if (patch.enabled !== undefined) values.enabled = patch.enabled;
      if (patch.sortOrder !== undefined) values.sortOrder = patch.sortOrder;

      try {
        const updated = (await db
          .update(models)
          .set(values)
          .where(and(eq(models.id, id), eq(models.workspaceId, workspaceId)))
          .returning()) as ModelRow[];
        const saved = updated[0];
        if (saved === undefined) throw new CatalogError('not_found', '模型不存在。');
        return modelView(saved, provider);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new CatalogError('duplicate_model', '该渠道下已存在同名同类型的模型。');
        }
        throw error;
      }
    },

    async deleteModel(id: string): Promise<{ deleted: boolean }> {
      const row = (await loadModels()).find((candidate) => candidate.id === id);
      if (row === undefined) throw new CatalogError('not_found', '模型不存在。');
      // Issue #64 T3-A: a model that is a workspace default or still bound by a workflow cannot
      // be hard-deleted. Disabling stays allowed; only the irreversible delete is guarded.
      const summary = (await allReferenceSummaries()).get(id) ?? emptyReferenceSummary();
      if (summary.isDefault) {
        throw new CatalogError(
          'model_is_default',
          `${defaultRoleSentence(summary.defaultRoles)}，请先切换默认模型后再删除。${referencedSuffix(summary)}`,
          summary,
        );
      }
      if (summary.workflowIds.length > 0) {
        throw new CatalogError(
          'model_referenced',
          `该模型仍被 ${String(summary.workflowIds.length)} 个工作流引用（${summary.workflowNames.join('、')}），请先解除绑定或停用后再删除。`,
          summary,
        );
      }
      await db
        .delete(models)
        .where(and(eq(models.id, id), eq(models.workspaceId, workspaceId)));
      return { deleted: true };
    },

    async countReferences(modelId: string): Promise<ModelReferenceSummary> {
      return (await allReferenceSummaries()).get(modelId) ?? emptyReferenceSummary();
    },

    async countAllReferences(): Promise<Map<string, ModelReferenceSummary>> {
      return allReferenceSummaries();
    },

    async probe(input: ProbeInput): Promise<ProbeResult> {
      const providerRows = await loadProviders();
      // A draft probe may name a provider id that does not exist yet (a fresh form); the stored
      // row is then only a source of "keep the saved key" and of the default protocol.
      const provider = providerRows.find((row) => row.id === input.providerId);
      if (input.draft === undefined && provider === undefined) {
        return { ok: false, message: '渠道不存在。', errorCode: 'unsupported' };
      }
      const draft = input.draft;

      /** A probe message is shown to the operator; scrub patterns and the exact key/URL used. */
      const redact = (text: string, secret: TransportSecret): string =>
        scrubKnownSecrets(scrubAnyRunText(text), [secret.apiKey, secret.baseUrl ?? '']);

      if (input.kind === 'provider') {
        // A draft probe tests what the operator typed. It must never borrow the environment key:
        // that would report "connected" for a form that has no working credential.
        const protocol = draft?.protocol ?? provider?.protocol ?? 'openai';
        const baseUrl = draft?.baseUrl ?? provider?.baseUrl ?? '';
        let apiKey = draft?.apiKey;
        if ((apiKey === undefined || apiKey === '') && provider !== undefined) {
          apiKey = await storedKey(provider);
        }
        const secret: TransportSecret = { apiKey: apiKey ?? '', baseUrl };

        let models: ProbeResult['models'];
        try {
          models = await transport.listModels({ protocol }, secret, baseUrl);
        } catch (error) {
          const status = error instanceof ModelTransportError ? error.status : undefined;
          const local = modelsForFromError(error);
          return {
            ok: false,
            message: redact(
              error instanceof ModelTransportError
                ? error.message
                : '模型列表请求失败，请检查接口地址与密钥。',
              secret,
            ),
            errorCode: local ?? statusToErrorCode(status),
          };
        }
        if (input.listOnly === true) {
          // "拉取模型" only needs the advertised list. Skipping the chat probe keeps the worst
          // case at the 10s model-list ceiling instead of adding up to 30s of text probing.
          const list = models ?? [];
          return {
            ok: true,
            message:
              list.length === 0
                ? '连接正常，但该渠道没有返回可用模型。'
                : `已拉取 ${String(list.length)} 个模型。`,
            models: list,
          };
        }
        const firstModel = models?.[0]?.modelKey ?? '';
        if (firstModel === '') {
          return {
            ok: true,
            message: '连接正常，但该渠道没有返回可用模型。',
            models,
          };
        }
        const probe = await transport.probeText(
          syntheticTarget({
            protocol,
            modelKey: firstModel,
            providerId: input.providerId,
            providerName: provider?.name ?? '草稿渠道',
            kind: 'llm',
          }),
          secret,
        );
        return {
          ok: probe.ok,
          message: redact(probe.message, secret),
          ...(probe.latencyMs === undefined ? {} : { latencyMs: probe.latencyMs }),
          models,
        };
      }

      // Model probe. With a stored `modelId` the target comes from its own row (protocol
      // override included) and the owner channel's key/endpoint; a draft only *overrides* those
      // fields. Without a `modelId` (the unsaved "new model" drawer) a synthetic target is built
      // from the draft so "test connection" asks about what the operator typed, not a saved row.
      let target: ModelTarget;
      let secret: TransportSecret;
      let storedModelId: string | undefined;
      if (input.modelId !== undefined) {
        const row = (await loadModels()).find((candidate) => candidate.id === input.modelId);
        if (row === undefined) {
          return { ok: false, message: '模型不存在。', errorCode: 'unsupported' };
        }
        const owner = providerRows.find((candidate) => candidate.id === row.providerId);
        if (owner === undefined) {
          return { ok: false, message: '模型不存在。', errorCode: 'unsupported' };
        }
        const base = targetOf(row, owner);
        target = draft === undefined ? base : { ...base, protocol: draft.protocol };
        let apiKey = draft?.apiKey;
        if ((apiKey === undefined || apiKey === '') && owner !== undefined) {
          apiKey = await storedKey(owner);
        }
        secret = {
          apiKey: apiKey ?? '',
          baseUrl: draft?.baseUrl ?? owner.baseUrl,
        };
        storedModelId = row.id;
      } else {
        const modelKey = draft?.modelKey?.trim() ?? '';
        if (draft === undefined || modelKey === '') {
          return { ok: false, message: '模型不存在。', errorCode: 'unsupported' };
        }
        target = syntheticTarget({
          protocol: draft.protocol,
          modelKey,
          providerId: input.providerId,
          providerName: provider?.name ?? '草稿渠道',
          kind: draft.kind ?? 'llm',
        });
        let apiKey = draft.apiKey;
        if ((apiKey === undefined || apiKey === '') && provider !== undefined) {
          apiKey = await storedKey(provider);
        }
        secret = { apiKey: apiKey ?? '', baseUrl: draft.baseUrl };
        storedModelId = undefined;
      }

      if (target.kind === 'image') {
        if (target.protocol === 'anthropic') {
          return {
            ok: false,
            message: 'Anthropic 协议不支持文生图。',
            errorCode: 'unsupported',
          };
        }
        const startedAt = Date.now();
        try {
          const image = await transport.generateImage(target, secret, {
            prompt: '生成一张纯红色小圆点的图片',
            timeoutMs: VISION_PROBE_TIMEOUT_MS,
          });
          return {
            ok: image.b64 !== '',
            message: image.b64 === '' ? '生图接口没有返回图片。' : '生图连通正常',
            latencyMs: Date.now() - startedAt,
          };
        } catch (error) {
          return {
            ok: false,
            message: redact(
              error instanceof Error ? error.message : '生图请求失败。',
              secret,
            ),
            errorCode: statusToErrorCode(
              error instanceof ModelTransportError ? error.status : undefined,
            ),
            latencyMs: Date.now() - startedAt,
          };
        }
      }

      const probe = await transport.probeText(target, secret);
      // Only a successful text probe provides evidence for a vision verdict. A 401/429/timeout/
      // network failure says nothing about vision, and writing `unknown` over a stored `true` or
      // `false` would make the runtime re-attach images to a model known to be text-only (or
      // strip them from one that can see). So skip both the vision probe and the write-back
      // when the text probe failed.
      if (!probe.ok) {
        return {
          ok: false,
          message: redact(probe.message, secret),
          ...(probe.latencyMs === undefined ? {} : { latencyMs: probe.latencyMs }),
        };
      }
      const vision = await probeVision(transport, target, secret);
      // A probe of an already-saved model records the verdict; a draft has nothing to write to.
      if (storedModelId !== undefined) {
        await db
          .update(models)
          .set({ visionState: vision.state, updatedAt: new Date() })
          .where(and(eq(models.id, storedModelId), eq(models.workspaceId, workspaceId)));
      }
      return {
        ok: true,
        message: redact(`${probe.message}（看图：${vision.message}）`, secret),
        ...(probe.latencyMs === undefined ? {} : { latencyMs: probe.latencyMs }),
        vision: vision.state,
      };
    },

    async readDefaults(): Promise<ModelDefaultsView> {
      return defaultsView(await loadDefaults(), await loadProviders());
    },

    async writeDefaults(patch: ModelDefaultsView): Promise<ModelDefaultsView> {
      const providerRows = await loadProviders();
      const current = defaultsView(await loadDefaults(), providerRows);
      // `undefined` = leave the current value alone; `null` = explicitly clear the default. The
      // non-llm kinds are optional, so clearing one must be expressible instead of being
      // mistaken for "not provided" (Issue #62 P1-1).
      const next: ModelDefaultsView = { ...current };
      if (patch.llmModelId !== undefined) next.llmModelId = patch.llmModelId;
      if (patch.imageModelId !== undefined) next.imageModelId = patch.imageModelId;
      if (patch.ttsModelId !== undefined) next.ttsModelId = patch.ttsModelId;
      if (patch.asrModelId !== undefined) next.asrModelId = patch.asrModelId;
      if (patch.videoModelId !== undefined) next.videoModelId = patch.videoModelId;
      if (next.llmModelId === undefined || next.llmModelId === null) {
        throw new CatalogError('default_llm_required', '请先选择一个已启用的语言模型作为主 Agent 默认模型。');
      }
      const rows = await loadModels();
      const llm = rows.find((row) => row.id === next.llmModelId);
      if (llm === undefined || llm.kind !== 'llm' || !llm.enabled) {
        throw new CatalogError(
          'default_llm_required',
          '主 Agent 默认模型必须是已启用的语言模型。',
        );
      }
      if (typeof next.imageModelId === 'string') {
        const image = rows.find((row) => row.id === next.imageModelId);
        if (image === undefined || image.kind !== 'image' || !image.enabled) {
          throw new CatalogError('default_kind_mismatch', '默认生图模型必须是已启用的生图模型。');
        }
      }
      const values = {
        workspaceId,
        llmModelId: next.llmModelId ?? null,
        imageModelId: next.imageModelId ?? null,
        ttsModelId: next.ttsModelId ?? null,
        asrModelId: next.asrModelId ?? null,
        videoModelId: next.videoModelId ?? null,
        updatedAt: new Date(),
      };
      await db
        .insert(workspaceModelDefaults)
        .values(values)
        .onConflictDoUpdate({ target: workspaceModelDefaults.workspaceId, set: values });
      return next;
    },

    async listForAgent(): Promise<ModelDescriptor[]> {
      const providerRows = await loadProviders();
      if (envMode(providerRows)) {
        const defaults = defaultsView(await loadDefaults(), providerRows);
        return envEntries(env)
          .map(envModelView)
          .map((view) => descriptorOf(view, defaults));
      }
      const defaults = defaultsView(await loadDefaults(), providerRows);
      const rows = await loadModels();
      const descriptors: ModelDescriptor[] = [];
      for (const row of rows) {
        if (!row.enabled) continue;
        const provider = providerRows.find((candidate) => candidate.id === row.providerId);
        if (provider === undefined || !provider.enabled) continue;
        descriptors.push(descriptorOf(modelView(row, provider), defaults));
      }
      return descriptors;
    },

    async resolve(ref: string | 'default:llm' | 'default:image'): Promise<ModelTarget | null> {
      const resolved = await resolveTarget(ref);
      if (resolved === null || resolved.disabled) return null;
      return resolved.target;
    },

    async capabilities(modelId: string): Promise<ModelCapabilities | null> {
      const resolved = await resolveModel(modelId);
      if (resolved.env !== null) return envCapabilities(resolved.env);
      if (resolved.model === null) return null;
      return capabilitiesOf(resolved.model);
    },

    async ready(
      refs: (string | 'default:llm' | 'default:image')[],
    ): Promise<ModelReadiness[]> {
      const results: ModelReadiness[] = [];
      for (const ref of refs) {
        const resolved = await resolveTarget(ref);
        if (resolved === null) {
          results.push({ ref, ok: false, reason: 'missing', message: '模型不存在或未设置默认模型。' });
          continue;
        }
        if (resolved.disabled) {
          results.push({ ref, ok: false, reason: 'disabled', message: '模型或渠道已停用。' });
          continue;
        }
        if (!RUNNABLE_KINDS.includes(resolved.target.kind)) {
          results.push({
            ref,
            ok: false,
            reason: 'unsupported_protocol',
            message: '该类型模型本期尚不支持执行。',
          });
          continue;
        }
        if (resolved.target.kind === 'image' && resolved.target.protocol === 'anthropic') {
          results.push({
            ref,
            ok: false,
            reason: 'unsupported_protocol',
            message: 'Anthropic 协议不支持文生图。',
          });
          continue;
        }
        if (resolved.secret === null || resolved.secret.apiKey === '') {
          results.push({ ref, ok: false, reason: 'no_key', message: '该渠道还没有配置 API Key。' });
          continue;
        }
        results.push({ ref, ok: true });
      }
      return results;
    },

    async resolveSecret(
      ref: string | 'default:llm' | 'default:image',
    ): Promise<TransportSecret | null> {
      const resolved = await resolveTarget(ref);
      if (resolved === null || resolved.disabled) return null;
      return resolved.secret;
    },
  };

  async function storedKey(provider: ProviderRow): Promise<string> {
    if (provider.apiKeyCiphertext === '') return '';
    try {
      return decryptSecret(signingSecret, provider.apiKeyCiphertext);
    } catch {
      return '';
    }
  }

  return catalog;
}

/** Keep the stored capability blob's vision field in step with the authoritative column. */
function withVision(
  capabilities: ModelCapabilities,
  vision: VisionState,
): ModelCapabilities {
  return { ...capabilities, vision };
}

/**
 * The vision verdict a write must store, given the verdict already stored.
 *
 * The verdict lives in two places: the `vision_state` **column** (which {@link capabilitiesOf} reads
 * and a probe writes back) and the `capabilities.vision` mirror inside the jsonb blob. They used to
 * be written independently, so a caller that only set `capabilities.vision` — a manual selection
 * arriving on its own, or an older UI path — left the previous column in charge. That column can be
 * a stale probe verdict, and the model then kept showing (and running) as multimodal after the
 * operator had switched vision off.
 *
 * Precedence, in order:
 *
 * - an explicit `visionState` wins — the drawer sends it beside `capabilities.vision`, and it is the
 *   field a probe writes;
 * - otherwise a `capabilities.vision` that **differs** from the stored verdict and is not `unknown`
 *   is a manual change and becomes the column. `unknown` means "not decided", so it must never
 *   overwrite a real verdict;
 * - otherwise `undefined`: the stored verdict stays, which is what keeps a probe verdict alive
 *   across an unrelated edit of the same model.
 */
function nextVisionState(
  stored: VisionState,
  params: { visionState?: VisionState; capabilitiesVision?: VisionState },
): VisionState | undefined {
  if (params.visionState !== undefined) return params.visionState;
  const vision = params.capabilitiesVision;
  if (vision !== undefined && vision !== 'unknown' && vision !== stored) return vision;
  return undefined;
}

function statusToErrorCode(status: number | undefined): ProbeResult['errorCode'] {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'unsupported';
  if (status === 429) return 'rate_limited';
  if (status === undefined) return 'network';
  return 'unknown';
}

/** A transport error can already name a network failure; keep that reason when it does. */
function modelsForFromError(error: unknown): ProbeResult['errorCode'] | undefined {
  if (!(error instanceof ModelTransportError)) return undefined;
  if (error.status !== undefined) return undefined;
  return /网络|fetch|ECONN|ENOTFOUND|socket/iu.test(error.message) ? 'network' : 'unknown';
}

/**
 * An environment-only catalogue: the zero-configuration fallback and the unit-test seam.
 *
 * It mirrors {@link createSelfhostModelCatalog}'s env synthesis exactly, but has no database, so
 * every management method reports the catalogue as read-only instead of pretending to persist.
 */
export function createEnvModelCatalog(env: CatalogEnv): SelfhostModelCatalog {
  const entries = envEntries(env);
  const providerView = envProviderView(env);
  const views = entries.map(envModelView);
  const readOnly = (): never => {
    throw new CatalogError('read_only', '当前使用环境变量配置，无法在此写入模型配置。');
  };
  const resolveEnv = (ref: string): EnvEntry | null => {
    const kind = defaultRefKind(ref);
    const wanted = kind ?? (ref === ENV_LLM_MODEL_ID ? 'llm' : ref === ENV_IMAGE_MODEL_ID ? 'image' : null);
    if (wanted === null) return null;
    return entries.find((entry) => entry.kind === wanted) ?? null;
  };
  return {
    writable: false,
    async listProviders() {
      return [providerView];
    },
    async createProvider() {
      return readOnly();
    },
    async updateProvider() {
      return readOnly();
    },
    async deleteProvider() {
      return readOnly();
    },
    async listModels() {
      return [...views];
    },
    async createModel() {
      return readOnly();
    },
    async updateModel() {
      return readOnly();
    },
    async deleteModel() {
      return readOnly();
    },
    async probe(input) {
      const transport = createModelTransport();
      const secret: TransportSecret = { apiKey: env.apiKey, baseUrl: env.baseUrl };
      if (input.kind === 'provider' && input.listOnly === true) {
        try {
          const models = await transport.listModels({ protocol: 'openai' }, secret, env.baseUrl);
          const list = models ?? [];
          return {
            ok: true,
            message:
              list.length === 0
                ? '连接正常，但该渠道没有返回可用模型。'
                : `已拉取 ${String(list.length)} 个模型。`,
            models: list,
          };
        } catch (error) {
          const status = error instanceof ModelTransportError ? error.status : undefined;
          return {
            ok: false,
            message: scrubKnownSecrets(
              scrubAnyRunText(
                error instanceof ModelTransportError
                  ? error.message
                  : '模型列表请求失败，请检查接口地址与密钥。',
              ),
              [secret.apiKey, secret.baseUrl ?? ''],
            ),
            errorCode: modelsForFromError(error) ?? statusToErrorCode(status),
          };
        }
      }
      const entry =
        input.kind === 'model' && input.modelId !== undefined
          ? (entries.find((candidate) => candidate.modelId === input.modelId) ?? null)
          : (entries.find((candidate) => candidate.kind === 'llm') ?? null);
      if (entry === null) {
        return { ok: false, message: '模型不存在。', errorCode: 'unsupported' };
      }
      const probe = await transport.probeText(targetOfEnv(entry), secret);
      return {
        ok: probe.ok,
        // The env key is in hand here just like the DB path; scrub it so an upstream body that
        // echoes the credential never reaches `ProbeResult.message`.
        message: scrubKnownSecrets(scrubAnyRunText(probe.message), [
          secret.apiKey,
          secret.baseUrl ?? '',
        ]),
        ...(probe.latencyMs === undefined ? {} : { latencyMs: probe.latencyMs }),
      };
    },
    async readDefaults() {
      const llm = entries.find((entry) => entry.kind === 'llm');
      const image = entries.find((entry) => entry.kind === 'image');
      return {
        ...(llm === undefined ? {} : { llmModelId: llm.modelId }),
        ...(image === undefined ? {} : { imageModelId: image.modelId }),
      };
    },
    async writeDefaults() {
      return readOnly();
    },
    async listForAgent() {
      const defaults = { llmModelId: ENV_LLM_MODEL_ID, imageModelId: ENV_IMAGE_MODEL_ID };
      return views.map((view) => descriptorOf(view, defaults));
    },
    async resolve(ref) {
      const entry = resolveEnv(ref);
      return entry === null ? null : targetOfEnv(entry);
    },
    async capabilities(modelId) {
      const entry = entries.find((candidate) => candidate.modelId === modelId);
      return entry === undefined ? null : envCapabilities(entry);
    },
    async ready(refs) {
      return refs.map((ref) => {
        const entry = resolveEnv(ref);
        if (entry === null) {
          return { ref, ok: false, reason: 'missing' as const, message: '模型不存在。' };
        }
        if (entry.kind === 'image' && entry.modelId === '') {
          return { ref, ok: false, reason: 'missing' as const, message: '模型不存在。' };
        }
        if (entry.apiKey === '') {
          return {
            ref,
            ok: false,
            reason: 'no_key' as const,
            message: '环境变量中还没有配置 API Key。',
          };
        }
        return { ref, ok: true };
      });
    },
    async resolveSecret(ref) {
      const entry = resolveEnv(ref);
      if (entry === null) return null;
      return { apiKey: entry.apiKey, baseUrl: entry.baseUrl };
    },
  };
}