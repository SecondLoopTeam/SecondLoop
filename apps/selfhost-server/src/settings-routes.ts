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

/** The three-state vision verdict (Issue #25 Cap1), matching the wire contract. */
type VisionVerdict = 'true' | 'false' | 'unknown';

/**
 * A 32×32 solid-colour PNG as a data URI, used as the multimodal probe's image.
 *
 * Deliberately larger than 1×1: several OpenAI-compatible gateways reject a 1×1 image as
 * malformed before the model ever sees it, which would look like "no vision" when it is
 * really "bad input". 32×32 is accepted by every gateway seen so far and still costs
 * nothing (one `max_tokens: 1` call).
 */
const VISION_PROBE_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJklEQVR42u3NMQ0AAAwDoEqv9KrYsQQMkB6LQCAQCAQCgUAg+BIMLd4AWwUPN68AAAAASUVORK5CYII=';

/**
 * Does this error body say the model cannot read images?
 *
 * Deliberately narrow, and kept in lockstep with `isVisionUnsupportedErrorText` in
 * `@secondloop/skill-runner`'s proxy-stream: every pattern names an explicit capability
 * rejection. An image that was merely too large, malformed or unreadable (`Invalid image:
 * exceeds 5MB`, `Invalid image format/data`, a download error) is bad input, not "no
 * vision", and must never lock a multimodal model into plain-text mode.
 */
function visionUnsupportedBody(detail: string): boolean {
  const lower = detail.toLowerCase();
  const mentionsVision = /(?:image|vision|multimodal|modality|图片|图像|视觉|看图)/u.test(lower);
  const textOnly = /text[\s_-]?only/u.test(lower);
  if (!mentionsVision && !textOnly) return false;
  const unsupported =
    /(?:unsupported|not\s+support(?:s|ed)?|doesn't\s+support|invalid[^\n]{0,25}content[\s_-]*type|unknown\s+variant[^\n]{0,80}image|only[^\n]{0,20}text|不支持(?:图片|图像|视觉|多模态)|无法识别(?:图片|图像))/u.test(
      lower,
    );
  return unsupported || textOnly;
}

/**
 * Classify a vision probe by its HTTP outcome (Issue #25 Cap1).
 *
 * - `2xx` → the model accepted an image, so it has vision.
 * - `400`/`422` whose body names an image/vision unsupported error → no vision.
 * - Everything else (an image-unrelated 400, 401/403/429/5xx, a timeout) → `unknown`,
 *   never a false negative. Network failures are handled by the caller and also map here.
 */
export function classifyVisionProbe(status: number, detail: string): VisionVerdict {
  if (status >= 200 && status < 300) return 'true';
  if (status === 400 || status === 422) {
    return visionUnsupportedBody(detail) ? 'false' : 'unknown';
  }
  return 'unknown';
}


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
  supportsVision: VisionVerdict;
  advancedParams: Record<string, unknown>;
}): ProviderSettingsView {
  return {
    protocol: described.protocol,
    baseUrl: described.baseUrl,
    defaultModel: described.defaultModel,
    hasApiKey: described.hasApiKey,
    source: described.source,
    inheritAgent: described.inheritAgent,
    supportsVision: described.supportsVision,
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
              supportsVision: 'unknown',
            }
        : {
            protocol: draft.protocol,
            baseUrl: draft.baseUrl,
            model: draft.defaultModel,
            apiKey: draft.apiKey,
            advancedParams: { ...draft.advancedParams },
            supportsVision: 'unknown',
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
    // Only the agent role is ever probed (it is the model the agentic steps actually run);
    // the optional roles keep `unknown`. The probe never blocks a successful text test — a
    // network hiccup on the image call yields `unknown`, not a failure.
    const supportsVision: VisionVerdict | undefined =
      role === 'agent' ? await probeVision(resolved) : undefined;
    return {
      ok: true,
      message: `联通成功，模型 ${resolved.model} 可用。`,
      ...(supportsVision === undefined ? {} : { supportsVision }),
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * One lightweight image probe against the same endpoint and key (Issue #25 Cap1).
 *
 * Sent only after the plain-text ping already succeeded, so a network/key failure is
 * reported by the text test rather than misread as "no vision". A timeout or transport
 * error here is `unknown`, never `false`.
 */
async function probeVision(resolved: ResolvedModel): Promise<VisionVerdict> {
  const base = resolved.baseUrl.replace(/\/+$/, '');
  let response: Response;
  try {
    response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${resolved.apiKey}`,
      },
      body: JSON.stringify({
        model: resolved.model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'ping' },
              { type: 'image_url', image_url: { url: VISION_PROBE_PNG_DATA_URI } },
            ],
          },
        ],
        max_tokens: 1,
        ...resolved.advancedParams,
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    // Timeout or transport error: unknown, never a false negative.
    return 'unknown';
  }

  if (response.ok) return 'true';
  const detail = (await response.text().catch(() => '')).slice(0, 500);
  return classifyVisionProbe(response.status, detail);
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

    const saved = await resolver.save({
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

    // Cap1 (Issue #25 PM addendum 1): saving a changed agent config must not leave the badge
    // stuck on "待确认". Probe now when the config actually changed (the resolver just reset
    // the stale verdict) or when it was never probed. If the config is unchanged and a
    // verdict already exists, reuse it instead of spending another image call on every save.
    // A probe failure is swallowed: it can never block the save.
    if (body.role === 'agent' && body.protocol === 'openai') {
      const current = await resolver.describe('agent');
      const reusedVerdict = !saved.configChanged && current.supportsVision !== 'unknown';
      if (!reusedVerdict) {
        try {
          const resolved = await resolver.resolve('agent');
          if (resolved !== null) {
            let verdict: VisionVerdict = 'unknown';
            try {
              // Plain-text connectivity must succeed first: a wrong key or unreachable
              // endpoint rejects both probes, and that must never be recorded as `false`.
              await probeOpenAiCompatible(resolved);
              verdict = await probeVision(resolved);
            } catch {
              // Plain-text probe failed: keep the verdict `unknown` rather than `false`.
              verdict = 'unknown';
            }
            await resolver.setSupportsVision('agent', verdict);
          }
        } catch {
          // Probing is best-effort; a save must still succeed.
        }
      }
    }

    const settings = await readSettings(resolver);
    // Issue #26: keep the gateway-level vision fallback in step with a saved agent verdict.
    // Per-step browser tokens carry the freshly resolved value anyway; this covers tokens
    // minted without a per-step verdict and keeps the two opinions consistent.
    deps.browserGateway?.setSupportsVision?.(settings.agent.supportsVision ?? 'unknown');
    return c.json({ settings });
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
