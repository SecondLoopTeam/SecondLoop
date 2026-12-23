import { Hono } from 'hono';
import {
  CatalogError,
  type SelfhostModelCatalog,
} from '@secondloop/adapters-selfhost';
import type {
  CreateModelParams,
  CreateProviderParams,
  ModelDefaultsView,
  ModelKind,
  ModelReferenceSummary,
  ProviderProtocol,
  UpdateModelParams,
  UpdateProviderParams,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';

/**
 * The provider/model centre HTTP surface (Issue #62, Ticket 1-C).
 *
 * A thin translation layer over {@link SelfhostModelCatalog}: it parses and validates the wire
 * body, calls the frozen port, and turns a {@link CatalogError} into the stable
 * `{ code, message }` shape the settings UI switches on. No rule lives here — "a channel still
 * holds models" or "Anthropic cannot generate images" are catalog rules, and duplicating them
 * here would give the UI and the runtime two opinions about what is allowed.
 *
 * The one thing this layer *does* own is input validation for malformed bodies: the port is
 * typed, not a runtime guard, so an invalid `kind` or an empty `modelKey` must be a 400 here
 * rather than a 500 from a failed DB insert or a mis-coded `not_found`.
 */

const PROTOCOLS: readonly ProviderProtocol[] = ['openai', 'anthropic', 'gemini'];
const KINDS: readonly ModelKind[] = ['llm', 'image', 'tts', 'asr', 'video'];

function isProtocol(value: unknown): value is ProviderProtocol {
  return typeof value === 'string' && (PROTOCOLS as readonly string[]).includes(value);
}

function isKind(value: unknown): value is ModelKind {
  return typeof value === 'string' && (KINDS as readonly string[]).includes(value);
}

/** The per-model reference summary `GET /api/models` attaches (Issue #64 T3-A). */
export interface ModelReferencesView {
  count: number;
  workflowNames: string[];
  isDefault: boolean;
  defaultRoles: ('llm' | 'image')[];
}

function referenceView(summary: ModelReferenceSummary | undefined): ModelReferencesView {
  return {
    count: summary?.workflowIds.length ?? 0,
    workflowNames: summary?.workflowNames ?? [],
    isDefault: summary?.isDefault ?? false,
    defaultRoles: summary?.defaultRoles ?? [],
  };
}

/** The deduped workflows and default roles a whole channel's models still feed. */
async function channelAffected(
  catalog: SelfhostModelCatalog,
  providerId: string,
): Promise<{ affectedWorkflows: { id: string; name: string }[]; defaultRoles: ('llm' | 'image')[] }> {
  const models = await catalog.listModels({ providerId });
  const all = catalog.countAllReferences ? await catalog.countAllReferences() : undefined;
  const seen = new Map<string, string>();
  const roles = new Set<'llm' | 'image'>();
  for (const model of models) {
    const summary =
      all?.get(model.id) ??
      (catalog.countReferences ? await catalog.countReferences(model.id) : undefined);
    if (summary === undefined) continue;
    summary.workflowIds.forEach((id, index) => {
      seen.set(id, summary.workflowNames[index] ?? '');
    });
    for (const role of summary.defaultRoles) roles.add(role);
  }
  return {
    affectedWorkflows: [...seen].map(([id, name]) => ({ id, name })),
    defaultRoles: [...roles],
  };
}

/** A parsed body that failed validation carries the Chinese line to show the operator. */
type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

/** The HTTP status and stable code one catalog rule violation maps to. */
export function mapCatalogError(error: CatalogError): { status: 403 | 404 | 409; code: string } {
  switch (error.code) {
    case 'provider_in_use':
      return { status: 409, code: 'provider_in_use' };
    case 'provider_has_models':
      return { status: 409, code: 'provider_has_models' };
    case 'model_referenced':
      return { status: 409, code: 'model_referenced' };
    case 'model_is_default':
      return { status: 409, code: 'model_is_default' };
    case 'duplicate_provider':
      // The wire contract calls a name clash `duplicate_name`; the port keeps `duplicate_provider`
      // because it also covers the DB unique index, which is the same rule.
      return { status: 409, code: 'duplicate_name' };
    case 'duplicate_model':
      return { status: 409, code: 'duplicate_model' };
    case 'model_kind_unsupported':
      return { status: 409, code: 'model_kind_unsupported' };
    case 'default_llm_required':
      return { status: 409, code: 'default_llm_required' };
    case 'default_kind_mismatch':
      // A wrong-kind image default is its own code, not a missing llm — the UI can then tell the
      // operator which slot is wrong instead of pointing at the language model.
      return { status: 409, code: 'default_kind_mismatch' };
    case 'not_found':
      return { status: 404, code: 'not_found' };
    case 'read_only':
      return { status: 403, code: 'read_only' };
    default:
      return { status: 409, code: 'conflict' };
  }
}

export function createModelRoutes(deps: Dependencies): Hono {
  const api = new Hono();

  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    return { identity, response: null };
  };

  // The catalog is always injected by `createDependencies`; hand-built test deps that never
  // register a model route can omit it, and a route reached without it is a server bug.
  const requireCatalog = (): SelfhostModelCatalog => {
    if (deps.catalog === undefined) {
      throw new CatalogUnavailableError();
    }
    return deps.catalog;
  };

  /** Turn any thrown value into the `{ code, message }` body, never a bare 500 stack. */
  const errorResponse = (
    c: { json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response },
    error: unknown,
  ): Response => {
    if (error instanceof CatalogError) {
      const { status, code } = mapCatalogError(error);
      return c.json(
        {
          code,
          message: error.message,
          // Issue #64 T3-A: the delete/disable guards attach the affected workflows/default roles
          // (or the channel's still-blocking models) so the UI can show them without a second call.
          ...(error.details === undefined ? {} : { details: error.details }),
        },
        status,
      );
    }
    if (error instanceof CatalogUnavailableError) {
      return c.json({ code: 'internal_error', message: error.message }, 500);
    }
    console.error(
      '[model-routes] unexpected error',
      error instanceof Error ? error.message : String(error),
    );
    return c.json({ code: 'internal_error', message: '服务器内部错误，请稍后重试。' }, 500);
  };

  const badRequest = (
    c: { json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response },
    message: string,
  ): Response => c.json({ code: 'invalid_request', message }, 400);

  /* ----------------------------------------------------------------------- *
   * Providers
   * ----------------------------------------------------------------------- */

  api.get('/providers', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const catalog = requireCatalog();
      const providers = await catalog.listProviders();
      return c.json({ providers, writable: catalog.writable });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.post('/providers', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const body = asRecord(await c.req.json().catch(() => null));
    if (body === null) return badRequest(c, '请求体格式不正确。');
    const parsed = parseCreateProvider(body);
    if (!parsed.ok) return badRequest(c, parsed.message);
    try {
      const view = await requireCatalog().createProvider(parsed.value);
      return c.json({ id: view.id }, 201);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.patch('/providers/:id', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const body = asRecord(await c.req.json().catch(() => null));
    if (body === null) return badRequest(c, '请求体格式不正确。');
    const parsed = parseUpdateProvider(body);
    if (!parsed.ok) return badRequest(c, parsed.message);
    try {
      const catalog = requireCatalog();
      const view = await catalog.updateProvider(c.req.param('id'), parsed.value);
      // Issue #64 T3-A: disabling a channel is allowed outright, but the operator is shown which
      // workflows its models still feed (a hint, not the model-delete 409 semantics).
      if (parsed.value.enabled === false) {
        return c.json({ id: view.id, ...(await channelAffected(catalog, view.id)) });
      }
      return c.json({ id: view.id });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.delete('/providers/:id', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const result = await requireCatalog().deleteProvider(c.req.param('id'));
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  /* ----------------------------------------------------------------------- *
   * Models
   * ----------------------------------------------------------------------- */

  api.get('/models', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const rawKind = c.req.query('kind');
    if (rawKind !== undefined && rawKind !== '' && !isKind(rawKind)) {
      return badRequest(
        c,
        '模型类型不合法，必须是 llm、image、tts、asr、video 之一。',
      );
    }
    const rawProviderId = c.req.query('providerId');
    const filter = {
      ...(rawKind === undefined || rawKind === '' ? {} : { kind: rawKind as ModelKind }),
      ...(rawProviderId === undefined || rawProviderId === ''
        ? {}
        : { providerId: rawProviderId }),
    };
    try {
      const catalog = requireCatalog();
      const models = await catalog.listModels(filter);
      // One scan for every model when the catalogue supports it; otherwise fall back to a
      // per-model lookup for the env-only catalogue (which has at most two models). Each model
      // gets its reference summary so the settings list can show an accurate badge.
      const allReferences = catalog.countAllReferences
        ? await catalog.countAllReferences()
        : undefined;
      const readiness = await catalog.ready(models.map((model) => model.id));
      const readinessById = new Map(readiness.map((entry) => [entry.ref, entry]));
      const withReferences = await Promise.all(
        models.map(async (model) => {
          const summary =
            allReferences?.get(model.id) ??
            (catalog.countReferences ? await catalog.countReferences(model.id) : undefined);
          return {
            ...model,
            references: referenceView(summary),
            readiness: readinessById.get(model.id),
          };
        }),
      );
      return c.json({ models: withReferences });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.post('/models', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const body = asRecord(await c.req.json().catch(() => null));
    if (body === null) return badRequest(c, '请求体格式不正确。');
    const parsed = parseCreateModel(body);
    if (!parsed.ok) return badRequest(c, parsed.message);
    try {
      const view = await requireCatalog().createModel(parsed.value);
      return c.json({ id: view.id }, 201);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.patch('/models/:id', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const body = asRecord(await c.req.json().catch(() => null));
    if (body === null) return badRequest(c, '请求体格式不正确。');
    const parsed = parseUpdateModel(body);
    if (!parsed.ok) return badRequest(c, parsed.message);
    try {
      const view = await requireCatalog().updateModel(c.req.param('id'), parsed.value);
      // Issue #64 T3-A: disabling is allowed, but the operator is shown which workflows it will
      // affect. Only a disable asks for it; other patches keep the minimal `{ id }` response.
      if (parsed.value.enabled === false) {
        const catalog = requireCatalog();
        const summary = catalog.countReferences
          ? await catalog.countReferences(view.id)
          : undefined;
        return c.json({
          id: view.id,
          ...(summary === undefined
            ? {}
            : {
                affectedWorkflows: summary.workflowIds.map((id, index) => ({
                  id,
                  name: summary.workflowNames[index] ?? '',
                })),
                isDefault: summary.isDefault,
                defaultRoles: summary.defaultRoles,
              }),
        });
      }
      return c.json({ id: view.id });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.delete('/models/:id', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const result = await requireCatalog().deleteModel(c.req.param('id'));
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  /* ----------------------------------------------------------------------- *
   * Probes — a failed probe is `ProbeResult.ok === false` on HTTP 200, not a 4xx.
   * ----------------------------------------------------------------------- */

  const probeHandler = (scope: 'provider' | 'model') => async (c: any) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const body = asRecord(await c.req.json().catch(() => null));
    if (body === null) return badRequest(c, '请求体格式不正确。');
    const providerId = body['providerId'];
    if (typeof providerId !== 'string' || providerId.trim() === '') {
      return badRequest(c, '缺少渠道 ID。');
    }
    if (body['scope'] !== undefined && body['scope'] !== scope) {
      return badRequest(c, '探活范围与接口不匹配。');
    }
    const draft = parseProbeDraft(body['draft']);
    if (draft === null && body['draft'] !== undefined) {
      return badRequest(c, '草稿配置不合法，请检查接口格式与地址。');
    }
    const modelId = body['modelId'];
    if (modelId !== undefined && typeof modelId !== 'string') {
      return badRequest(c, '模型 ID 类型不正确。');
    }
    const listOnly = body['listOnly'];
    if (listOnly !== undefined && typeof listOnly !== 'boolean') {
      return badRequest(c, 'listOnly 必须是布尔值。');
    }
    try {
      const result = await requireCatalog().probe({
        kind: scope,
        providerId,
        ...(modelId === undefined || modelId === '' ? {} : { modelId }),
        ...(draft === null ? {} : { draft }),
        ...(listOnly === true ? { listOnly: true } : {}),
      });
      // A probe result never carries the credential or endpoint it used; the DTO shape is the
      // guarantee. Returning it as-is is what keeps `draft.apiKey` from ever being echoed.
      return c.json(result);
    } catch (error) {
      return errorResponse(c, error);
    }
  };

  api.post('/providers/probe', probeHandler('provider'));
  api.post('/models/probe', probeHandler('model'));

  /* ----------------------------------------------------------------------- *
   * Workspace default models
   * ----------------------------------------------------------------------- */

  api.get('/models/defaults', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    try {
      const defaults = await requireCatalog().readDefaults();
      return c.json({ defaults });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  api.put('/models/defaults', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const body = asRecord(await c.req.json().catch(() => null));
    if (body === null) return badRequest(c, '请求体格式不正确。');
    try {
      const defaults = await requireCatalog().writeDefaults(body as ModelDefaultsView);
      return c.json({ defaults });
    } catch (error) {
      return errorResponse(c, error);
    }
  });

  return api;
}

/** Thrown when a model route is reached before `createDependencies` wired the catalogue. */
class CatalogUnavailableError extends Error {
  constructor() {
    super('模型目录尚未初始化，请检查服务配置。');
    this.name = 'CatalogUnavailableError';
  }
}

function parseCreateProvider(body: Record<string, unknown>): Parsed<CreateProviderParams> {
  const name = body['name'];
  if (typeof name !== 'string' || name.trim() === '') {
    return { ok: false, message: '渠道名称不能为空。' };
  }
  const protocol = body['protocol'];
  if (!isProtocol(protocol)) {
    return { ok: false, message: '接口格式不合法，必须是 openai、anthropic 或 gemini。' };
  }
  const baseUrl = body['baseUrl'];
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    return { ok: false, message: '接口地址不能为空。' };
  }
  const apiKey = body['apiKey'];
  const enabled = body['enabled'];
  const sortOrder = body['sortOrder'];
  return {
    ok: true,
    value: {
      name: name.trim(),
      protocol,
      baseUrl: baseUrl.trim(),
      ...(typeof apiKey === 'string' ? { apiKey } : {}),
      ...(typeof enabled === 'boolean' ? { enabled } : {}),
      ...(typeof sortOrder === 'number' ? { sortOrder } : {}),
    },
  };
}

function parseUpdateProvider(body: Record<string, unknown>): Parsed<UpdateProviderParams> {
  const patch: UpdateProviderParams = {};
  const name = body['name'];
  if (name !== undefined) {
    if (typeof name !== 'string' || name.trim() === '') {
      return { ok: false, message: '渠道名称不能为空。' };
    }
    patch.name = name.trim();
  }
  const protocol = body['protocol'];
  if (protocol !== undefined) {
    if (!isProtocol(protocol)) {
      return { ok: false, message: '接口格式不合法，必须是 openai、anthropic 或 gemini。' };
    }
    patch.protocol = protocol;
  }
  const baseUrl = body['baseUrl'];
  if (baseUrl !== undefined) {
    if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
      return { ok: false, message: '接口地址不能为空。' };
    }
    patch.baseUrl = baseUrl.trim();
  }
  const apiKey = body['apiKey'];
  if (typeof apiKey === 'string') patch.apiKey = apiKey;
  const enabled = body['enabled'];
  if (typeof enabled === 'boolean') patch.enabled = enabled;
  const sortOrder = body['sortOrder'];
  if (typeof sortOrder === 'number') patch.sortOrder = sortOrder;
  return { ok: true, value: patch };
}

function parseCreateModel(body: Record<string, unknown>): Parsed<CreateModelParams> {
  const providerId = body['providerId'];
  if (typeof providerId !== 'string' || providerId.trim() === '') {
    return { ok: false, message: '请选择所属渠道。' };
  }
  const modelKey = body['modelKey'];
  if (typeof modelKey !== 'string' || modelKey.trim() === '') {
    return { ok: false, message: '模型 ID 不能为空。' };
  }
  const kind = body['kind'];
  if (!isKind(kind)) {
    return { ok: false, message: '模型类型不合法，必须是 llm、image、tts、asr、video 之一。' };
  }
  const protocolOverride = body['protocolOverride'];
  if (protocolOverride !== undefined && protocolOverride !== null && !isProtocol(protocolOverride)) {
    return { ok: false, message: '接口格式不合法，必须是 openai、anthropic 或 gemini。' };
  }
  const capabilities = body['capabilities'];
  if (asRecord(capabilities) === null) {
    return { ok: false, message: '模型能力描述缺失或格式不正确。' };
  }
  const displayName = body['displayName'];
  if (displayName !== undefined && typeof displayName !== 'string') {
    return { ok: false, message: '显示名称必须是文本。' };
  }
  const purposeNote = body['purposeNote'];
  const visionState = body['visionState'];
  const enabled = body['enabled'];
  const sortOrder = body['sortOrder'];
  const defaults = body['defaults'];
  return {
    ok: true,
    value: {
      providerId: providerId.trim(),
      modelKey: modelKey.trim(),
      displayName:
        typeof displayName === 'string' && displayName.trim() !== ''
          ? displayName.trim()
          : modelKey.trim(),
      kind,
      ...(protocolOverride === undefined ? {} : { protocolOverride }),
      capabilities: capabilities as CreateModelParams['capabilities'],
      ...(asRecord(defaults) === null ? {} : { defaults: defaults as CreateModelParams['defaults'] }),
      ...(typeof purposeNote === 'string' ? { purposeNote } : {}),
      ...(visionState === 'true' || visionState === 'false' || visionState === 'unknown'
        ? { visionState }
        : {}),
      ...(typeof enabled === 'boolean' ? { enabled } : {}),
      ...(typeof sortOrder === 'number' ? { sortOrder } : {}),
    },
  };
}

function parseUpdateModel(body: Record<string, unknown>): Parsed<UpdateModelParams> {
  const patch: UpdateModelParams = {};
  const providerId = body['providerId'];
  if (providerId !== undefined) {
    if (typeof providerId !== 'string' || providerId.trim() === '') {
      return { ok: false, message: '请选择所属渠道。' };
    }
    patch.providerId = providerId.trim();
  }
  const modelKey = body['modelKey'];
  if (modelKey !== undefined) {
    if (typeof modelKey !== 'string' || modelKey.trim() === '') {
      return { ok: false, message: '模型 ID 不能为空。' };
    }
    patch.modelKey = modelKey.trim();
  }
  const kind = body['kind'];
  if (kind !== undefined) {
    if (!isKind(kind)) {
      return { ok: false, message: '模型类型不合法，必须是 llm、image、tts、asr、video 之一。' };
    }
    patch.kind = kind;
  }
  const protocolOverride = body['protocolOverride'];
  if (protocolOverride !== undefined) {
    if (protocolOverride !== null && !isProtocol(protocolOverride)) {
      return { ok: false, message: '接口格式不合法，必须是 openai、anthropic 或 gemini。' };
    }
    patch.protocolOverride = protocolOverride as ProviderProtocol | null;
  }
  const capabilities = body['capabilities'];
  if (capabilities !== undefined) {
    if (asRecord(capabilities) === null) {
      return { ok: false, message: '模型能力描述格式不正确。' };
    }
    patch.capabilities = capabilities as UpdateModelParams['capabilities'];
  }
  const displayName = body['displayName'];
  if (displayName !== undefined) {
    if (typeof displayName !== 'string') {
      return { ok: false, message: '显示名称必须是文本。' };
    }
    patch.displayName = displayName;
  }
  const defaults = body['defaults'];
  if (defaults !== undefined) {
    if (asRecord(defaults) === null) {
      return { ok: false, message: '默认参数格式不正确。' };
    }
    patch.defaults = defaults as UpdateModelParams['defaults'];
  }
  if ('purposeNote' in body) {
    const purposeNote = body['purposeNote'];
    if (purposeNote !== null && typeof purposeNote !== 'string') {
      return { ok: false, message: '用途说明必须是文本。' };
    }
    patch.purposeNote = purposeNote as string | null;
  }
  const visionState = body['visionState'];
  if (
    visionState === 'true' ||
    visionState === 'false' ||
    visionState === 'unknown'
  ) {
    patch.visionState = visionState;
  }
  const enabled = body['enabled'];
  if (typeof enabled === 'boolean') patch.enabled = enabled;
  const sortOrder = body['sortOrder'];
  if (typeof sortOrder === 'number') patch.sortOrder = sortOrder;
  return { ok: true, value: patch };
}

function parseProbeDraft(
  value: unknown,
): {
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  modelKey?: string;
  kind?: ModelKind;
} | null {
  if (value === undefined) return null;
  const record = asRecord(value);
  if (record === null) return null;
  const protocol = record['protocol'];
  const baseUrl = record['baseUrl'];
  if (!isProtocol(protocol)) return null;
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return null;
  const apiKey = record['apiKey'];
  const rawModelKey = record['modelKey'];
  if (rawModelKey !== undefined && typeof rawModelKey !== 'string') return null;
  const modelKey = typeof rawModelKey === 'string' ? rawModelKey.trim() : '';
  const rawKind = record['kind'];
  if (rawKind !== undefined && !isKind(rawKind)) return null;
  return {
    protocol,
    baseUrl: baseUrl.trim(),
    ...(typeof apiKey === 'string' && apiKey !== '' ? { apiKey } : {}),
    ...(modelKey === '' ? {} : { modelKey }),
    ...(rawKind === undefined ? {} : { kind: rawKind }),
  };
}
