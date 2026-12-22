import type { Hono } from 'hono';
import {
  normalizeReasoningCapabilities,
  type AdvancedParams,
  type ModelTarget,
  type ModelView,
  type ProviderProtocol,
  type ProviderRole,
  type ProviderSettingsView,
  type ProviderView,
  type ReasoningEffort,
  type SettingsResponse,
  type TestSettingsRequest,
  type TestSettingsResponse,
} from '@secondloop/core';
import {
  createModelTransport,
  type ModelTransport,
  type SelfhostModelCatalog,
} from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';

/**
 * The legacy `/api/settings` compatibility shim (Issue #62, Ticket 1-C).
 *
 * The settings centre now writes through the provider/model routes; this module keeps the two
 * legacy reads the old workbench flow still makes: `GET /settings` (a legacy readiness view the
 * old workbench paints; the run gate no longer consults it — `POST /api/runs` uses
 * `loadRunModelCatalog` + `resolveRunModels`) and `POST /settings/test` (the dialog's "test
 * connection" button). Both are derived from the new {@link SelfhostModelCatalog} rather than the
 * retired three-role resolver, so the old views and the new catalogue always describe the same
 * configuration.
 *
 * `PUT /settings` is gone: the new panel never saves through it. It answers `410` rather than
 * `404` so an old tab that still posts a save gets a readable "use the new interface" instead of
 * a mystery missing route.
 */

const ROLES: readonly ProviderRole[] = ['agent', 'fast_text', 'image'];

function isRole(value: unknown): value is ProviderRole {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/** An unconfigured slot. The old dialog renders no model and no key from this. */
function emptyView(): ProviderSettingsView {
  return {
    protocol: 'openai',
    baseUrl: '',
    defaultModel: '',
    hasApiKey: false,
    source: 'ui',
    inheritAgent: false,
    advancedParams: {},
  };
}

/** Project one model + its owner channel into the legacy per-role view. */
function roleView(params: {
  role: ProviderRole;
  model: ModelView;
  provider: ProviderView;
}): ProviderSettingsView {
  const { role, model, provider } = params;
  const advancedParams: AdvancedParams = {
    ...(model.defaults.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: model.defaults.reasoningEffort }),
    ...(model.defaults.temperature === undefined
      ? {}
      : { temperature: model.defaults.temperature }),
  };
  return {
    protocol: model.protocol,
    baseUrl: provider.baseUrl,
    defaultModel: model.modelKey,
    hasApiKey: provider.hasApiKey,
    // The DB stores `source: 'db'`; the legacy contract calls an operator-saved row `ui`.
    source: model.source === 'env' ? 'env' : 'ui',
    // Inheritance is a legacy concept the catalogue models explicitly by storing the image
    // provider directly, so a configured slot never inherits the agent's endpoint.
    inheritAgent: false,
    // Only the agent role's vision verdict is meaningful; the other roles never probe.
    ...(role === 'agent' ? { supportsVision: model.visionState } : {}),
    advancedParams,
  };
}

interface FoundRole {
  model: ModelView;
  provider: ProviderView;
}

function findRole(params: {
  providers: ProviderView[];
  models: ModelView[];
  modelId: string | null | undefined;
}): FoundRole | null {
  const { providers, models, modelId } = params;
  if (modelId === undefined || modelId === null) return null;
  const model = models.find((candidate) => candidate.id === modelId);
  if (model === undefined) return null;
  const provider = providers.find((candidate) => candidate.id === model.providerId);
  return provider === undefined ? null : { model, provider };
}

async function readSettings(catalog: SelfhostModelCatalog | undefined): Promise<SettingsResponse> {
  if (catalog === undefined) {
    return {
      agent: emptyView(),
      fastText: emptyView(),
      image: emptyView(),
      // No catalogue wired is a hand-built test seam, not a deployment state; report the run
      // gate as closed rather than inventing a ready agent.
      ready: { agent: false, fastText: false, image: false },
    };
  }

  const [providers, models, defaults, llmTarget, imageTarget] = await Promise.all([
    catalog.listProviders(),
    catalog.listModels(),
    catalog.readDefaults(),
    catalog.resolve('default:llm'),
    catalog.resolve('default:image'),
  ]);

  const agent = findRole({ providers, models, modelId: defaults.llmModelId });
  const image = findRole({ providers, models, modelId: defaults.imageModelId });

  const agentView = agent === null ? emptyView() : roleView({ role: 'agent', ...agent });
  const imageView = image === null ? emptyView() : roleView({ role: 'image', ...image });

  // `fast_text` is intentionally empty: the 4B light channel was cancelled, so there is no
  // separate model to show. It is NOT forced ready, though: fast steps run on the main Agent
  // default model, so a workflow with only light steps still needs that default. `ready.fastText`
  // therefore shares the agent condition — otherwise the preflight gate would let a zero-model
  // workspace run and fail at the first step (see P1-5).
  const fastTextView = emptyView();

  const agentReady = defaults.llmModelId !== undefined && llmTarget !== null;

  return {
    agent: agentView,
    fastText: fastTextView,
    image: imageView,
    ready: {
      agent: agentReady,
      fastText: agentReady,
      image: defaults.imageModelId !== undefined && imageTarget !== null,
    },
  };
}

/* ------------------------------------------------------------------------- *
 * POST /settings/test — map the legacy form onto a real transport probe.
 * ------------------------------------------------------------------------- */

type TestDraft = NonNullable<TestSettingsRequest['draft']>;

const REASONING_TIERS: readonly ReasoningEffort[] = ['off', 'low', 'medium', 'high', 'default'];

function coerceReasoning(value: string | undefined): ReasoningEffort | undefined {
  return typeof value === 'string' && (REASONING_TIERS as readonly string[]).includes(value)
    ? (value as ReasoningEffort)
    : undefined;
}

/**
 * The unsaved form values a "test connection" click carries, if any.
 *
 * Validated here rather than trusted: this is the one place a caller can hand the server an
 * arbitrary endpoint and have it called with the deployment's own key. A malformed draft is
 * treated as "no draft" so a broken client cannot turn the probe into a request forger.
 */
function parseTestDraft(value: unknown): TestDraft | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const protocol = record['protocol'];
  const baseUrl = record['baseUrl'];
  const defaultModel = record['defaultModel'];
  if (protocol !== 'openai' && protocol !== 'anthropic' && protocol !== 'gemini') return undefined;
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return undefined;
  if (typeof defaultModel !== 'string' || defaultModel.trim() === '') return undefined;
  const apiKey = record['apiKey'];
  const advancedParams = record['advancedParams'];
  return {
    protocol,
    baseUrl: baseUrl.trim(),
    defaultModel: defaultModel.trim(),
    ...(typeof apiKey === 'string' && apiKey !== '' ? { apiKey } : {}),
    ...(typeof advancedParams === 'object' && advancedParams !== null
      ? { advancedParams: advancedParams as TestDraft['advancedParams'] }
      : {}),
  };
}

/**
 * A synthetic target for a draft probe.
 *
 * The draft's `advancedParams` become the target's own defaults, so the transport folds them
 * into the wire request exactly as a real call would — this is the fix for the old bug where
 * `advancedParams` was spread straight into the JSON body (`reasoningEffort` went out in
 * camelCase and was ignored). When a reasoning tier is present the model is treated as
 * reasoning-capable so the parameter is actually exercised; otherwise no reasoning is sent.
 */
function probeTarget(draft: TestDraft): ModelTarget {
  const advanced = draft.advancedParams ?? {};
  const reasoningEffort = coerceReasoning(advanced.reasoningEffort);
  const temperature =
    typeof advanced.temperature === 'number' && Number.isFinite(advanced.temperature)
      ? advanced.temperature
      : undefined;
  const reasoning =
    reasoningEffort !== undefined && reasoningEffort !== 'default'
      ? normalizeReasoningCapabilities({ supported: true })
      : { supported: false, tiers: [] as Exclude<ReasoningEffort, 'default'>[] };
  return {
    modelId: `settings-test:${draft.defaultModel}`,
    providerId: 'settings-test',
    providerName: '设置测试',
    modelKey: draft.defaultModel,
    displayName: draft.defaultModel,
    kind: 'llm',
    protocol: draft.protocol,
    capabilities: {
      vision: 'unknown',
      toolCall: false,
      reasoning,
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
    defaults: {
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(temperature === undefined ? {} : { temperature }),
    },
    enabled: true,
  };
}

/** The stored key for a role, reused when the draft leaves the key field blank. */
async function storedApiKey(
  catalog: SelfhostModelCatalog | undefined,
  role: ProviderRole,
): Promise<string> {
  if (catalog === undefined) return '';
  const ref: 'default:image' | 'default:llm' = role === 'image' ? 'default:image' : 'default:llm';
  const secret = await catalog.resolveSecret(ref);
  return secret?.apiKey ?? '';
}

async function testRole(
  catalog: SelfhostModelCatalog | undefined,
  transport: ModelTransport,
  role: ProviderRole,
  draft: TestDraft | undefined,
): Promise<TestSettingsResponse> {
  if (draft !== undefined) {
    // A draft with no key of its own still needs one: reuse the stored key, mirroring the save
    // rule the old dialog relied on.
    const apiKey =
      draft.apiKey === undefined ? await storedApiKey(catalog, role) : draft.apiKey;
    if (role === 'image' && catalog !== undefined) {
      // An image draft cannot answer chat/completions either; probe it as a real image model
      // before it is saved (P2-12).
      const probe = await catalog.probe({
        kind: 'model',
        providerId: 'settings-test',
        draft: {
          protocol: draft.protocol,
          baseUrl: draft.baseUrl,
          modelKey: draft.defaultModel,
          kind: 'image',
          ...(apiKey === '' ? {} : { apiKey }),
        },
      });
      return { ok: probe.ok, message: probe.message };
    }
    const probe = await transport.probeText(probeTarget(draft), {
      apiKey,
      baseUrl: draft.baseUrl,
    });
    return { ok: probe.ok, message: probe.message };
  }

  // No draft: probe the saved configuration. `fast_text` has no model any more, so it can never
  // resolve — report it plainly instead of silently probing the agent model.
  if (catalog === undefined || role === 'fast_text') {
    return { ok: false, message: '该角色尚未配置可用的模型或 API Key。' };
  }
  const ref: 'default:image' | 'default:llm' = role === 'image' ? 'default:image' : 'default:llm';
  const target = await catalog.resolve(ref);
  const secret = await catalog.resolveSecret(ref);
  if (target === null || secret === null) {
    return { ok: false, message: '该角色尚未配置可用的模型或 API Key。' };
  }
  if (role === 'image') {
    // An image model cannot answer a chat/completions call; probe it the way the catalogue does,
    // by asking it to actually generate a tiny image (P2-12).
    const probe = await catalog.probe({
      kind: 'model',
      providerId: target.providerId,
      modelId: target.modelId,
    });
    return { ok: probe.ok, message: probe.message };
  }
  const probe = await transport.probeText(target, secret);
  return { ok: probe.ok, message: probe.message };
}

export function registerSettingsRoutes(api: Hono, deps: Dependencies): void {
  // One transport for every test probe; it holds no per-request state and reads the injected
  // (or global) fetch, which is what the tests point at a loopback upstream.
  const transport = createModelTransport();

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

  api.get('/settings', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    return c.json(await readSettings(deps.catalog));
  });

  // The old save route is retired. The new panel writes through /providers and /models; a tab
  // that still posts here is told so explicitly rather than 404-ing into a mystery failure.
  api.put('/settings', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    return c.json({ code: 'gone', message: '请使用新的模型与渠道接口' }, 410);
  });

  api.post('/settings/test', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const parsedBody = (await c.req.json().catch(() => null)) as unknown;
    if (parsedBody === null || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      return c.json({ code: 'invalid_request', message: '请求体格式不正确。' }, 400);
    }
    const body = parsedBody as { role?: unknown; draft?: unknown };
    if (!isRole(body.role)) return c.json({ code: 'invalid_request', message: '未知的角色。' }, 400);

    const draft = parseTestDraft(body.draft);
    return c.json(await testRole(deps.catalog, transport, body.role, draft));
  });
}
