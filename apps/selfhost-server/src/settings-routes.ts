import type { Hono } from 'hono';
import type {
  ProviderRole,
  ProviderSettingsView,
  SaveSettingsRequest,
  SettingsResponse,
  TestSettingsRequest,
  TestSettingsResponse,
} from '@secondloop/core';
import {
  createCredentialResolver,
  type CredentialResolver,
  type ResolvedModel,
} from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';

/**
 * The settings dialog's three routes.
 *
 * A thin projection of `CredentialResolver`, deliberately: the resolver is the one place
 * that knows precedence (database over environment), encryption at rest, and how
 * `inheritAgent` borrows the agent role's endpoint and key. Re-deriving any of that here
 * would give the dialog and the gateway two opinions about which key a run will actually
 * use, and the dialog would then be describing a configuration nobody runs with.
 */

const ROLES: readonly ProviderRole[] = ['agent', 'fast_text', 'image'];

function isRole(value: unknown): value is ProviderRole {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

/**
 * Keep only the sampling knobs the agent may legitimately tune.
 *
 * Stored `advancedParams` is later folded into an outbound model request, so a hand-edited
 * row must not be able to smuggle in `stream`, `tools` or `messages` keys. Filtering at the
 * write path keeps the bad data out of the database in the first place.
 */
function sanitizeAdvancedParams(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return {};
  const record = value as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  if (typeof record['temperature'] === 'number' && Number.isFinite(record['temperature'])) {
    safe['temperature'] = record['temperature'];
  }
  if (typeof record['reasoningEffort'] === 'string') {
    safe['reasoningEffort'] = record['reasoningEffort'];
  }
  return safe;
}

/** The resolver's view, narrowed to the wire contract. */
function toView(described: {
  protocol: ProviderSettingsView['protocol'];
  baseUrl: string;
  defaultModel: string;
  hasApiKey: boolean;
  source: ProviderSettingsView['source'];
  inheritAgent: boolean;
  advancedParams: Record<string, unknown>;
}): ProviderSettingsView {
  return {
    protocol: described.protocol,
    baseUrl: described.baseUrl,
    defaultModel: described.defaultModel,
    hasApiKey: described.hasApiKey,
    source: described.source,
    inheritAgent: described.inheritAgent,
    // The resolver stores whatever the dialog sent as an opaque JSON blob. Narrowing it
    // here rather than trusting it keeps a hand-edited row from smuggling extra fields
    // into the browser.
    advancedParams: {
      ...(typeof described.advancedParams.reasoningEffort === 'string'
        ? { reasoningEffort: described.advancedParams.reasoningEffort }
        : {}),
      ...(typeof described.advancedParams.temperature === 'number'
        ? { temperature: described.advancedParams.temperature }
        : {}),
    },
  };
}

async function readSettings(resolver: CredentialResolver): Promise<SettingsResponse> {
  const [agent, fastText, image, ready] = await Promise.all([
    resolver.describe('agent'),
    resolver.describe('fast_text'),
    resolver.describe('image'),
    resolver.ready(),
  ]);
  return {
    agent: toView(agent),
    fastText: toView(fastText),
    image: toView(image),
    ready,
  };
}

/**
 * Probe one role by making a real call.
 *
 * Only `openai` is implemented this cycle; the other two protocols save fine but answer
 * `ok: false` here. That is reported as a successful test with a negative result rather
 * than a 4xx, so the dialog can distinguish "your key is wrong" from "the server is
 * broken" — the two need different actions from the operator.
 */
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

type TestDraft = NonNullable<TestSettingsRequest['draft']>;

async function testRole(
  deps: Dependencies,
  resolver: CredentialResolver,
  role: ProviderRole,
  draft?: TestDraft,
): Promise<TestSettingsResponse> {
  const stored = await resolver.resolve(role);
  const resolved: ResolvedModel | null =
    draft === undefined
      ? stored
      : // A draft with no key of its own still needs one: reuse the stored key, which is
        // exactly what `PUT /api/settings` does when `apiKey` is omitted.
        draft.apiKey === undefined
        ? stored === null
          ? null
          : {
              protocol: draft.protocol,
              baseUrl: draft.baseUrl,
              model: draft.defaultModel,
              apiKey: stored.apiKey,
              advancedParams: { ...draft.advancedParams },
            }
        : {
            protocol: draft.protocol,
            baseUrl: draft.baseUrl,
            model: draft.defaultModel,
            apiKey: draft.apiKey,
            advancedParams: { ...draft.advancedParams },
          };

  if (resolved === null) {
    return { ok: false, message: '该角色尚未配置可用的 API Key 或 Base URL。' };
  }
  if (resolved.protocol !== 'openai') {
    return {
      ok: false,
      message: `协议 ${resolved.protocol} 本周期尚未实现，配置已保存但无法联通测试。`,
    };
  }

  try {
    // Called against the *resolved* endpoint and key, not through `deps.llmGateway`.
    //
    // The gateway is built once at boot from environment variables, so probing it would
    // test whatever the process started with — the dialog's own fields would be ignored
    // and a wrong key would come back "successful" as long as the env one still worked.
    // That is precisely the silent success this button exists to rule out.
    await probeOpenAiCompatible(resolved);
    return { ok: true, message: `联通成功，模型 ${resolved.model} 可用。` };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}


/**
 * One minimal chat completion against a specific endpoint and key.
 *
 * `max_tokens: 1` is the cheapest call that proves key, endpoint and model name are
 * accepted *together*; testing them separately would pass a combination that fails on the
 * first real run. A 401/403 here is the answer the operator needs, so the status and body
 * are surfaced rather than swallowed into a generic failure.
 */
async function probeOpenAiCompatible(resolved: ResolvedModel): Promise<void> {
  const base = resolved.baseUrl.replace(/\/+$/, '');
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${resolved.apiKey}`,
    },
    body: JSON.stringify({
      model: resolved.model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      ...resolved.advancedParams,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (response.ok) return;

  const detail = (await response.text().catch(() => '')).slice(0, 300);
  if (response.status === 401 || response.status === 403) {
    throw new Error(`鉴权失败（HTTP ${String(response.status)}）：API Key 无效或无权访问该模型。`);
  }
  if (response.status === 404) {
    throw new Error(
      `接口不存在（HTTP 404）：请确认 Base URL 指向 OpenAI 兼容端点，且模型名 ${resolved.model} 存在。`,
    );
  }
  throw new Error(`上游返回 HTTP ${String(response.status)}${detail === '' ? '' : `：${detail}`}`);
}

export function registerSettingsRoutes(api: Hono, deps: Dependencies): void {
  // Built once per app rather than per request: it holds no cache, but it does read the
  // workspace and signing secret, and those do not change while the process is up.
  const resolver = createCredentialResolver({
    db: deps.db,
    workspaceId: deps.config.workspaceId,
    signingSecret: deps.config.signingSecret,
    env: {
      baseUrl: deps.config.llm.baseUrl,
      apiKey: deps.config.llm.apiKey,
      model: deps.config.llm.defaultModel,
      imageModel: deps.config.imageModel,
    },
  });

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
    return c.json(await readSettings(resolver));
  });

  api.put('/settings', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json()) as Partial<SaveSettingsRequest>;
    if (!isRole(body.role)) return c.json({ error: 'unknown role' }, 400);
    if (typeof body.baseUrl !== 'string' || typeof body.defaultModel !== 'string') {
      return c.json({ error: 'baseUrl and defaultModel are required' }, 400);
    }
    if (body.protocol !== 'openai' && body.protocol !== 'anthropic' && body.protocol !== 'gemini') {
      return c.json({ error: 'unknown protocol' }, 400);
    }

    await resolver.save({
      role: body.role,
      protocol: body.protocol,
      baseUrl: body.baseUrl,
      defaultModel: body.defaultModel,
      // Omitted or empty keeps the stored ciphertext; the resolver owns that rule.
      ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
      ...(typeof body.inheritAgent === 'boolean' ? { inheritAgent: body.inheritAgent } : {}),
      ...(body.advancedParams === undefined
        ? {}
        : { advancedParams: sanitizeAdvancedParams(body.advancedParams) }),
    });

    return c.json({ settings: await readSettings(resolver) });
  });

  api.post('/settings/test', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json()) as {
      role?: unknown;
      draft?: unknown;
    };
    if (!isRole(body.role)) return c.json({ error: 'unknown role' }, 400);

    // A draft is what the dialog is holding, not what was saved. When one is present the
    // stored row is only consulted for the key the operator did not retype.
    const draft = parseTestDraft(body.draft);
    return c.json(await testRole(deps, resolver, body.role, draft));
  });
}
