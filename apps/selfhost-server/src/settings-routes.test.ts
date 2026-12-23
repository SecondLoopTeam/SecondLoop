import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelTarget,
  ModelView,
  ProviderProtocol,
  ProviderView,
} from '@secondloop/core';
import { createEnvModelCatalog, type SelfhostModelCatalog } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';

/**
 * The `/api/settings` transition shim (Issue #62, Ticket 1-C).
 *
 * Two behaviours matter and are pinned here:
 *  - `GET /settings` derives the old role views from the new catalogue, so the run-gate
 *    (`ready.agent`) and the legacy per-role shape describe the same configuration the model
 *    centre writes. `fast_text` is deliberately empty yet `ready.fast_text` is true.
 *  - `POST /settings/test` maps the old form through the transport, which is what fixes the
 *    `reasoningEffort`-in-camelCase bug: the upstream must receive `reasoning_effort`, not the
 *    raw `advancedParams` object the old code spread into the body.
 */

function provider(overrides: Partial<ProviderView> = {}): ProviderView {
  return {
    id: 'p1',
    name: 'OpenAI 官方',
    protocol: 'openai',
    baseUrl: 'https://api.example/v1',
    hasApiKey: true,
    enabled: true,
    sortOrder: 0,
    source: 'db',
    modelCounts: { llm: 1, image: 0, tts: 0, asr: 0, video: 0 },
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function model(overrides: Partial<ModelView> = {}): ModelView {
  return {
    id: 'm1',
    providerId: 'p1',
    providerName: 'OpenAI 官方',
    modelKey: 'gpt-4o',
    displayName: 'GPT-4o',
    kind: 'llm',
    protocol: 'openai',
    protocolInherited: true,
    capabilities: {
      vision: 'true',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
    },
    defaults: { reasoningEffort: 'high', temperature: 0.7 },
    visionState: 'true',
    enabled: true,
    sortOrder: 0,
    source: 'db',
    ...overrides,
  };
}

/** A target the fake catalogue hands back from `resolve`, matching the saved model. */
function target(overrides: Partial<ModelTarget> = {}): ModelTarget {
  return {
    modelId: 'm1',
    providerId: 'p1',
    providerName: 'OpenAI 官方',
    modelKey: 'gpt-4o',
    displayName: 'GPT-4o',
    kind: 'llm',
    protocol: 'openai',
    capabilities: {
      vision: 'true',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
    },
    defaults: { reasoningEffort: 'high' },
    enabled: true,
    ...overrides,
  };
}

interface CatalogStub {
  providers?: ProviderView[];
  models?: ModelView[];
  defaults?: { llmModelId?: string; imageModelId?: string };
  secrets?: { llm?: string; image?: string };
}

function fakeCatalog(
  stub: CatalogStub = {},
): SelfhostModelCatalog & { probeInputs: unknown[] } {
  const providers = stub.providers ?? [provider()];
  const models = stub.models ?? [model()];
  const defaults = stub.defaults ?? { llmModelId: 'm1' };
  const probeInputs: unknown[] = [];
  const resolve = async (ref: string): Promise<ModelTarget | null> => {
    if (ref === 'default:llm') {
      return defaults.llmModelId === undefined
        ? null
        : target({ modelId: defaults.llmModelId });
    }
    if (ref === 'default:image') {
      return defaults.imageModelId === undefined
        ? null
        : target({ modelId: defaults.imageModelId, kind: 'image' });
    }
    return null;
  };
  const resolveSecret = async (ref: string) => {
    if (ref === 'default:image') return { apiKey: stub.secrets?.image ?? 'image-key', baseUrl: 'https://api.example/v1' };
    return { apiKey: stub.secrets?.llm ?? 'stored-llm-key', baseUrl: 'https://api.example/v1' };
  };
  return {
    writable: true,
    listProviders: async () => providers,
    listModels: async () => models,
    readDefaults: async () => defaults,
    resolve,
    resolveSecret,
    // Unused by the settings shim.
    createProvider: async () => provider(),
    updateProvider: async () => provider(),
    deleteProvider: async () => ({ deleted: true }),
    createModel: async () => model(),
    updateModel: async () => model(),
    deleteModel: async () => ({ deleted: true }),
    probe: async (input: unknown) => {
      probeInputs.push(input);
      return { ok: true, message: 'ok' };
    },
    writeDefaults: async (patch: unknown) => patch,
    listForAgent: async () => [],
    capabilities: async () => null,
    ready: async () => [],
    probeInputs,
  } as unknown as SelfhostModelCatalog & { probeInputs: unknown[] };
}

function appWith(
  catalog: SelfhostModelCatalog & { probeInputs?: unknown[] },
): ReturnType<typeof createApiRoutes> {
  const deps = {
    config: {
      workspaceId: 'ws-test',
      signingSecret: 'secret',
      llm: { baseUrl: 'https://env.example/v1', apiKey: 'env-key', defaultModel: 'env-model' },
      imageModel: 'gpt-image-2',
    },
    db: {
      select: () => {
        const chain = {
          from: () => chain,
          where: () => chain,
          limit: async () => [],
          orderBy: () => chain,
          then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
        };
        return chain;
      },
    },
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
    workflows: { latest: async () => null, list: async () => [] },
    workbench: {},
    durableRunner: { runner: { sendHumanSignal: async () => {} } },
    sandbox: { abortJob: async () => {}, killJob: async () => {} },
    repository: { getActiveJobId: async () => null },
    catalog,
  } as unknown as Dependencies;
  return createApiRoutes(deps);
}

function get(path: string): Request {
  return new Request(`http://127.0.0.1${path}`, { headers: { authorization: 'Bearer test' } });
}

describe('GET /settings (shim over the catalogue)', () => {
  it('derives the agent view from the default llm model and channel', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(get('/settings'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      agent: {
        protocol: string;
        baseUrl: string;
        defaultModel: string;
        hasApiKey: boolean;
        supportsVision?: string;
        advancedParams: { reasoningEffort?: string; temperature?: number };
      };
      ready: { agent: boolean; fastText: boolean; image: boolean };
    };
    expect(body.agent.protocol).toBe('openai');
    expect(body.agent.baseUrl).toBe('https://api.example/v1');
    expect(body.agent.defaultModel).toBe('gpt-4o');
    expect(body.agent.hasApiKey).toBe(true);
    expect(body.agent.supportsVision).toBe('true');
    // `defaults` reverse-maps into the legacy `advancedParams`.
    expect(body.agent.advancedParams).toEqual({ reasoningEffort: 'high', temperature: 0.7 });
    expect(body.ready.agent).toBe(true);
  });

  it('keeps fast_text empty but ready when the default llm resolves (fast steps run on it)', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(get('/settings'));
    const body = (await response.json()) as {
      fastText: { defaultModel: string; baseUrl: string; hasApiKey: boolean };
      ready: { fastText: boolean };
    };
    expect(body.fastText.defaultModel).toBe('');
    expect(body.fastText.baseUrl).toBe('');
    expect(body.fastText.hasApiKey).toBe(false);
    // fast_text shares the agent condition: a resolved default llm makes both ready.
    expect(body.ready.fastText).toBe(true);
  });

  it('reports agent and fast_text both not ready when no default llm is set', async () => {
    const app = appWith(fakeCatalog({ defaults: {} }));
    const response = await app.request(get('/settings'));
    const body = (await response.json()) as { ready: { agent: boolean; fastText: boolean } };
    expect(body.ready.agent).toBe(false);
    // A workflow containing only light steps must not slip past the preflight gate (P1-5).
    expect(body.ready.fastText).toBe(false);
  });

  it('renders environment-only configuration as a read-only env source', async () => {
    const envCatalog = createEnvModelCatalog({
      baseUrl: 'https://env.example/v1',
      apiKey: 'env-key',
      model: 'env/llm-model',
      imageModel: 'env/image-model',
    });
    const app = appWith(envCatalog);
    const response = await app.request(get('/settings'));
    const body = (await response.json()) as {
      agent: { source: string; defaultModel: string; baseUrl: string };
      image: { source: string; defaultModel: string };
      ready: { agent: boolean; image: boolean };
    };
    expect(body.agent.source).toBe('env');
    expect(body.agent.defaultModel).toBe('env/llm-model');
    expect(body.agent.baseUrl).toBe('https://env.example/v1');
    expect(body.image.source).toBe('env');
    expect(body.ready.agent).toBe(true);
    expect(body.ready.image).toBe(true);
  });
});

describe('PUT /settings is retired', () => {
  it('answers 410 with a pointer to the new interface', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(
      new Request('http://127.0.0.1/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
        body: JSON.stringify({ role: 'agent' }),
      }),
    );
    expect(response.status).toBe(410);
    const body = (await response.json()) as { message: string };
    expect(body.message).toContain('新的模型与渠道接口');
  });
});

/* ------------------------------------------------------------------------- *
 * POST /settings/test
 * ------------------------------------------------------------------------- */

/** A valid OpenAI-compatible stream so the SDK's `streamText` sees text + finish. */
function chatSse(): Response {
  const payload =
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n` +
    `data: [DONE]\n\n`;
  return new Response(payload, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

interface RecordedCall {
  url: string;
  authorization: string;
  body: Record<string, unknown>;
}

function recordFetch(): RecordedCall[] {
  const calls: RecordedCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? init.body : '{}';
    calls.push({
      url: String(input),
      authorization: String((init?.headers as Record<string, string> | undefined)?.['authorization'] ?? ''),
      body: JSON.parse(raw) as Record<string, unknown>,
    });
    return chatSse();
  }) as typeof fetch;
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
});

function postTest(body: unknown): Request {
  return new Request('http://127.0.0.1/settings/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
    body: JSON.stringify(body),
  });
}

describe('POST /settings/test', () => {
  it('never leaks the raw camelCase advancedParams onto the probe body', async () => {
    const calls = recordFetch();
    const app = appWith(fakeCatalog());
    const response = await app.request(
      postTest({
        role: 'agent',
        draft: {
          protocol: 'openai',
          baseUrl: 'https://typed.example/v1',
          defaultModel: 'typed-model',
          apiKey: 'typed-key',
          advancedParams: { reasoningEffort: 'high', temperature: 0.3 },
        },
      }),
    );

    const body = (await response.json()) as { ok: boolean; message: string };
    expect(body.ok).toBe(true);
    const chat = calls.find((call) => call.url.includes('/chat/completions'));
    expect(chat).toBeDefined();
    expect(chat?.url).toBe('https://typed.example/v1/chat/completions');
    expect(chat?.authorization).toBe('Bearer typed-key');
    // The fix: the draft's plain sampling knobs reach the body under their wire names rather
    // than as the raw `advancedParams` object. A connectivity probe deliberately runs at the
    // model's lowest reasoning tier (P2-2): the unknown relay model gets the registry default
    // (`none`), sent snake_case; the draft's `high` is not exercised here.
    expect(chat?.body['temperature']).toBe(0.3);
    expect(chat?.body['reasoning_effort']).toBe('none');
    expect('reasoningEffort' in (chat?.body ?? {})).toBe(false);
    expect('advancedParams' in (chat?.body ?? {})).toBe(false);
  });

  it('normalises the legacy draft reasoningEffort off to none on the probe', async () => {
    const calls = recordFetch();
    const app = appWith(fakeCatalog());
    const response = await app.request(
      postTest({
        role: 'agent',
        draft: {
          protocol: 'openai',
          baseUrl: 'https://typed-off.example/v1',
          defaultModel: 'gpt-5.4',
          apiKey: 'typed-key',
          advancedParams: { reasoningEffort: 'off', temperature: 0.3 },
        },
      }),
    );
    expect(((await response.json()) as { ok: boolean }).ok).toBe(true);
    const chat = calls.find((call) => call.url.includes('/chat/completions'));
    expect(chat?.body['reasoning_effort']).toBe('none');
    expect(chat?.body).not.toHaveProperty('reasoningEffort');
    expect(chat?.body['temperature']).toBe(0.3);
  });

  it('accepts all eight reasoning states in a draft probe', async () => {
    const app = appWith(fakeCatalog());
    for (const effort of [
      'default',
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]) {
      const calls = recordFetch();
      const response = await app.request(
        postTest({
          role: 'agent',
          draft: {
            protocol: 'openai',
            baseUrl: `https://typed-${effort}.example/v1`,
            defaultModel: 'gpt-5.4',
            apiKey: 'typed-key',
            advancedParams: { reasoningEffort: effort },
          },
        }),
      );
      expect(((await response.json()) as { ok: boolean }).ok).toBe(true);
      const chat = calls.find((call) => call.url.includes('/chat/completions'));
      expect(chat?.body['reasoning_effort']).toBe('none');
      expect(chat?.body).not.toHaveProperty('reasoningEffort');
    }
  });

  it('omits the thinking field for a classic non-reasoning model even when a draft tier is set', async () => {
    const calls = recordFetch();
    const app = appWith(fakeCatalog());
    const response = await app.request(
      postTest({
        role: 'agent',
        draft: {
          protocol: 'openai',
          baseUrl: 'https://typed-classic.example/v1',
          defaultModel: 'gpt-4o',
          apiKey: 'typed-key',
          advancedParams: { reasoningEffort: 'high', temperature: 0.2 },
        },
      }),
    );
    expect(((await response.json()) as { ok: boolean }).ok).toBe(true);
    const chat = calls.find((call) => call.url.includes('/chat/completions'));
    expect(chat?.body).not.toHaveProperty('reasoning_effort');
    expect(chat?.body['temperature']).toBe(0.2);
  });

  it('uses the registry floor for a draft model that cannot disable thinking', async () => {
    const calls = recordFetch();
    const app = appWith(fakeCatalog());
    const response = await app.request(
      postTest({
        role: 'agent',
        draft: {
          protocol: 'openai',
          baseUrl: 'https://typed-floor.example/v1',
          defaultModel: 'gpt-6.3-astra',
          apiKey: 'typed-key',
          advancedParams: { reasoningEffort: 'off' },
        },
      }),
    );
    expect(((await response.json()) as { ok: boolean }).ok).toBe(true);
    const chat = calls.find((call) => call.url.includes('/chat/completions'));
    expect(chat?.body['reasoning_effort']).toBe('low');
  });

  it('reuses the stored key when the draft leaves the key blank', async () => {
    const calls = recordFetch();
    const app = appWith(fakeCatalog({ secrets: { llm: 'stored-llm-key' } }));
    await app.request(
      postTest({
        role: 'agent',
        draft: {
          protocol: 'openai',
          baseUrl: 'https://typed.example/v1',
          defaultModel: 'typed-model',
        },
      }),
    );
    const chat = calls.find((call) => call.url.includes('/chat/completions'));
    expect(chat?.authorization).toBe('Bearer stored-llm-key');
  });

  it('probes the saved default llm when no draft is sent', async () => {
    const calls = recordFetch();
    const app = appWith(fakeCatalog());
    const response = await app.request(postTest({ role: 'agent' }));
    const body = (await response.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
    const chat = calls.find((call) => call.url.includes('/chat/completions'));
    expect(chat?.url).toBe('https://api.example/v1/chat/completions');
    expect(chat?.body['model']).toBe('gpt-4o');
  });

  it('rejects an unknown role with 400', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(postTest({ role: 'nope' }));
    expect(response.status).toBe(400);
  });

  it('rejects a non-JSON body with a 400 Chinese message instead of throwing (P2-4)', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(
      new Request('http://127.0.0.1/settings/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
        body: 'this is not json',
      }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { code: string; message: string };
    expect(body.code).toBe('invalid_request');
    expect(body.message).toContain('请求体');
  });

  it('rejects a JSON null body with a 400 instead of reading properties of null (P2-4)', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(
      new Request('http://127.0.0.1/settings/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
        body: 'null',
      }),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code: string }).code).toBe('invalid_request');
  });

  it('probes a saved image role through the catalogue (real image probe, P2-12)', async () => {
    const catalog = fakeCatalog({ defaults: { llmModelId: 'm1', imageModelId: 'img1' } });
    const app = appWith(catalog);
    const response = await app.request(postTest({ role: 'image' }));
    expect(response.status).toBe(200);
    expect(catalog.probeInputs).toHaveLength(1);
    expect(catalog.probeInputs[0]).toMatchObject({ kind: 'model', modelId: 'img1' });
  });

  it('probes an unsaved image draft as an image model, not a chat call (P2-12)', async () => {
    const catalog = fakeCatalog();
    const app = appWith(catalog);
    const response = await app.request(
      postTest({
        role: 'image',
        draft: {
          protocol: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          defaultModel: 'imagen-3',
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(catalog.probeInputs[0]).toMatchObject({
      kind: 'model',
      draft: { protocol: 'gemini', modelKey: 'imagen-3', kind: 'image' },
    });
  });
});
