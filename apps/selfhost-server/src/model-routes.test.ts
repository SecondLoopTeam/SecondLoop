import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type {
  ModelReferenceSummary,
  ModelView,
  ProbeInput,
  ProviderView,
  UpdateModelParams,
} from '@secondloop/core';
import { CatalogError, type SelfhostModelCatalog } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { createModelRoutes, mapCatalogError } from './model-routes.js';

/**
 * The provider/model centre routes (Issue #62, Ticket 1-C).
 *
 * These exercise the HTTP layer against a scripted catalogue: the point under test is the
 * translation — request validation, the `CatalogError` → `{ code, message }` mapping, and the
 * rule that a draft probe neither persists nor echoes the credential it used. The catalogue's
 * own rules (duplicate names, Anthropic-image refusal, required default llm) live in
 * `packages/adapters/selfhost`'s suite; here we drive the route with the exact `CatalogError`
 * those rules raise and confirm the status/code the UI will see.
 */

function providerView(overrides: Partial<ProviderView> = {}): ProviderView {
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

function modelView(overrides: Partial<ModelView> = {}): ModelView {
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
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
    defaults: {},
    visionState: 'unknown',
    enabled: true,
    sortOrder: 0,
    source: 'db',
    ...overrides,
  };
}

const capabilities = {
  vision: 'unknown' as const,
  toolCall: true,
  reasoning: { supported: false, tiers: [] as ('none' | 'low' | 'medium' | 'high')[] },
  inputModalities: ['text' as const],
  outputModalities: ['text' as const],
};

interface FakeOptions {
  writable?: boolean;
  listProviders?: () => Promise<ProviderView[]>;
  listModels?: (filter?: { kind?: ModelView['kind']; providerId?: string }) => Promise<ModelView[]>;
  createProvider?: () => Promise<ProviderView>;
  updateProvider?: () => Promise<ProviderView>;
  deleteProvider?: () => Promise<{ deleted: boolean }>;
  createModel?: () => Promise<ModelView>;
  updateModel?: (id: string, patch: UpdateModelParams) => Promise<ModelView>;
  deleteModel?: () => Promise<{ deleted: boolean }>;
  probe?: (input: ProbeInput) => Promise<unknown>;
  readDefaults?: () => Promise<{ llmModelId?: string; imageModelId?: string }>;
  writeDefaults?: (patch: Record<string, unknown>) => Promise<Record<string, unknown>>;
  countReferences?: (modelId: string) => Promise<ModelReferenceSummary>;
  countAllReferences?: () => Promise<Map<string, ModelReferenceSummary>>;
}

interface FakeCatalog extends SelfhostModelCatalog {
  /** Every mutation the routes performed; a draft probe must leave this empty. */
  writes: string[];
  /** Every probe input the routes forwarded. */
  probes: ProbeInput[];
}

function fakeCatalog(options: FakeOptions = {}): FakeCatalog {
  const writes: string[] = [];
  const probes: ProbeInput[] = [];
  const catalog = {
    writable: options.writable ?? true,
    writes,
    probes,
    listProviders: options.listProviders ?? (async () => [providerView()]),
    listModels: options.listModels ?? (async () => [modelView()]),
    createProvider:
      options.createProvider ??
      (async () => {
        writes.push('createProvider');
        return providerView();
      }),
    updateProvider:
      options.updateProvider ??
      (async () => {
        writes.push('updateProvider');
        return providerView();
      }),
    deleteProvider:
      options.deleteProvider ??
      (async () => {
        writes.push('deleteProvider');
        return { deleted: true };
      }),
    createModel:
      options.createModel ??
      (async () => {
        writes.push('createModel');
        return modelView();
      }),
    updateModel:
      options.updateModel ??
      (async () => {
        writes.push('updateModel');
        return modelView();
      }),
    deleteModel:
      options.deleteModel ??
      (async () => {
        writes.push('deleteModel');
        return { deleted: true };
      }),
    probe:
      options.probe ??
      (async (input: ProbeInput) => {
        probes.push(input);
        return { ok: true, message: '连通正常' };
      }),
    readDefaults: options.readDefaults ?? (async () => ({ llmModelId: 'm1' })),
    writeDefaults:
      options.writeDefaults ??
      (async () => {
        writes.push('writeDefaults');
        return { llmModelId: 'm1' };
      }),
    listForAgent: async () => [],
    capabilities: async () => null,
    ready: async () => [],
    resolve: async () => null,
    resolveSecret: async () => null,
    ...(options.countReferences === undefined
      ? {}
      : { countReferences: options.countReferences }),
    ...(options.countAllReferences === undefined
      ? {}
      : { countAllReferences: options.countAllReferences }),
  } as unknown as FakeCatalog;
  return catalog;
}

function appWith(catalog: SelfhostModelCatalog): Hono {
  const deps = {
    auth: {
      verifyRequest: async (request: Request) =>
        request.headers.get('authorization') === null ? null : { actorId: 'operator' },
    },
    catalog,
  } as unknown as Dependencies;
  return createModelRoutes(deps);
}

interface CallOptions {
  method?: string;
  body?: unknown;
  token?: string | null;
}

function req(path: string, options: CallOptions = {}): Request {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? 'test' : options.token;
  if (token !== null) headers['authorization'] = `Bearer ${token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

describe('authentication', () => {
  it('rejects an unauthenticated request with 401', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(req('/providers', { token: null }));
    expect(response.status).toBe(401);
  });
});

describe('GET /providers', () => {
  it('returns the channels and writable flag', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(req('/providers'));
    expect(response.status).toBe(200);
    const body = await json(response);
    expect((body['providers'] as unknown[]).length).toBe(1);
    expect(body['writable']).toBe(true);
  });

  it('passes writable:false through for a read-only cloud deployment', async () => {
    const app = appWith(fakeCatalog({ writable: false }));
    const body = await json(await app.request(req('/providers')));
    expect(body['writable']).toBe(false);
  });
});

describe('POST /providers', () => {
  it('creates a channel and returns its id', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(
      req('/providers', {
        method: 'POST',
        body: { name: '新渠道', protocol: 'openai', baseUrl: 'https://x/v1' },
      }),
    );
    expect(response.status).toBe(201);
    expect((await json(response))['id']).toBe('p1');
  });

  it.each([
    ['missing name', { protocol: 'openai', baseUrl: 'https://x/v1' }],
    ['blank name', { name: '   ', protocol: 'openai', baseUrl: 'https://x/v1' }],
    ['bad protocol', { name: 'x', protocol: 'grpc', baseUrl: 'https://x/v1' }],
    ['blank baseUrl', { name: 'x', protocol: 'openai', baseUrl: '  ' }],
  ])('rejects %s with 400', async (_label, body) => {
    const app = appWith(fakeCatalog());
    const response = await app.request(req('/providers', { method: 'POST', body }));
    expect(response.status).toBe(400);
    expect((await json(response))['code']).toBe('invalid_request');
  });

  it('maps a duplicate name to 409 duplicate_name', async () => {
    const app = appWith(
      fakeCatalog({
        createProvider: async () => {
          throw new CatalogError('duplicate_provider', '渠道名称「A」已存在，请换一个名称。');
        },
      }),
    );
    const response = await app.request(
      req('/providers', {
        method: 'POST',
        body: { name: 'A', protocol: 'openai', baseUrl: 'https://x/v1' },
      }),
    );
    expect(response.status).toBe(409);
    const body = await json(response);
    expect(body['code']).toBe('duplicate_name');
    expect(String(body['message'])).toContain('已存在');
  });
});

describe('PATCH /providers/:id', () => {
  it('updates and returns the id', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(
      req('/providers/p1', { method: 'PATCH', body: { name: '改名' } }),
    );
    expect(response.status).toBe(200);
    expect((await json(response))['id']).toBe('p1');
  });

  it('rejects a bad protocol with 400', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(
      req('/providers/p1', { method: 'PATCH', body: { protocol: 'grpc' } }),
    );
    expect(response.status).toBe(400);
  });

  it('maps not_found to 404', async () => {
    const app = appWith(
      fakeCatalog({
        updateProvider: async () => {
          throw new CatalogError('not_found', '渠道不存在。');
        },
      }),
    );
    const response = await app.request(
      req('/providers/missing', { method: 'PATCH', body: { name: 'x' } }),
    );
    expect(response.status).toBe(404);
    expect((await json(response))['code']).toBe('not_found');
  });
});

describe('DELETE /providers/:id', () => {
  it('deletes a channel', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(req('/providers/p1', { method: 'DELETE' }));
    expect(response.status).toBe(200);
    expect((await json(response))['deleted']).toBe(true);
  });

  it('maps provider_in_use to 409', async () => {
    const app = appWith(
      fakeCatalog({
        deleteProvider: async () => {
          throw new CatalogError('provider_in_use', '该渠道下仍有 2 个模型，请先删除或迁移。');
        },
      }),
    );
    const response = await app.request(req('/providers/p1', { method: 'DELETE' }));
    expect(response.status).toBe(409);
    const body = await json(response);
    expect(body['code']).toBe('provider_in_use');
    expect(String(body['message'])).toContain('模型');
  });
});

describe('GET /models', () => {
  it('lists models and validates the kind filter', async () => {
    const app = appWith(fakeCatalog());
    const ok = await app.request(req('/models?kind=llm'));
    expect(ok.status).toBe(200);
    expect(((await json(ok))['models'] as unknown[]).length).toBe(1);

    const bad = await app.request(req('/models?kind=audio'));
    expect(bad.status).toBe(400);
  });

  it('forwards the providerId query parameter to the catalogue (P2-8)', async () => {
    let seen: { kind?: string; providerId?: string } | undefined;
    const app = appWith(
      fakeCatalog({
        listModels: async (filter) => {
          seen = filter;
          return [modelView()];
        },
      }),
    );
    const response = await app.request(req('/models?providerId=p1'));
    expect(response.status).toBe(200);
    expect(seen?.providerId).toBe('p1');
  });
});

describe('POST /models', () => {
  it('creates a model and returns its id', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(
      req('/models', {
        method: 'POST',
        body: {
          providerId: 'p1',
          modelKey: 'gpt-4o',
          displayName: 'GPT-4o',
          kind: 'llm',
          capabilities,
        },
      }),
    );
    expect(response.status).toBe(201);
    expect((await json(response))['id']).toBe('m1');
  });

  it.each([
    ['empty modelKey', { providerId: 'p1', modelKey: '  ', displayName: 'x', kind: 'llm', capabilities }],
    ['bad kind', { providerId: 'p1', modelKey: 'm', displayName: 'x', kind: 'audio', capabilities }],
    ['missing capabilities', { providerId: 'p1', modelKey: 'm', displayName: 'x', kind: 'llm' }],
    ['missing providerId', { modelKey: 'm', displayName: 'x', kind: 'llm', capabilities }],
    ['bad protocolOverride', { providerId: 'p1', modelKey: 'm', displayName: 'x', kind: 'llm', protocolOverride: 'grpc', capabilities }],
  ])('rejects %s with 400', async (_label, body) => {
    const app = appWith(fakeCatalog());
    const response = await app.request(req('/models', { method: 'POST', body }));
    expect(response.status).toBe(400);
  });

  it('maps an Anthropic image rejection to 409 model_kind_unsupported', async () => {
    const app = appWith(
      fakeCatalog({
        createModel: async () => {
          throw new CatalogError(
            'model_kind_unsupported',
            'Anthropic 协议不支持文生图，请改用 OpenAI 兼容或 Gemini 渠道。',
          );
        },
      }),
    );
    const response = await app.request(
      req('/models', {
        method: 'POST',
        body: {
          providerId: 'p1',
          modelKey: 'img',
          displayName: 'img',
          kind: 'image',
          protocolOverride: 'anthropic',
          capabilities,
        },
      }),
    );
    expect(response.status).toBe(409);
    const body = await json(response);
    expect(body['code']).toBe('model_kind_unsupported');
    expect(String(body['message'])).toContain('Anthropic');
  });
});

describe('PATCH /models/:id', () => {
  it('updates and validates', async () => {
    const app = appWith(fakeCatalog());
    const ok = await app.request(
      req('/models/m1', { method: 'PATCH', body: { displayName: '新名' } }),
    );
    expect(ok.status).toBe(200);

    const bad = await app.request(
      req('/models/m1', { method: 'PATCH', body: { kind: 'audio' } }),
    );
    expect(bad.status).toBe(400);
  });

  it('forwards the manual vision fields verbatim so the catalogue can keep them in step', async () => {
    // The drawer sends `capabilities.vision` *and* `visionState`; the route must not normalise
    // either one away — which of them is authoritative is a catalogue rule, not a HTTP one.
    const patches: UpdateModelParams[] = [];
    const app = appWith(
      fakeCatalog({
        updateModel: async (_id, patch) => {
          patches.push(patch);
          return modelView({ visionState: 'false' });
        },
      }),
    );
    const visionOff = { ...capabilities, vision: 'false' as const };
    const both = await app.request(
      req('/models/m1', {
        method: 'PATCH',
        body: { capabilities: visionOff, visionState: 'false' },
      }),
    );
    expect(both.status).toBe(200);
    await app.request(req('/models/m1', { method: 'PATCH', body: { capabilities: visionOff } }));

    expect(patches[0]).toEqual({ capabilities: visionOff, visionState: 'false' });
    // Sent on its own, the capability survives untouched and no `visionState` is invented.
    expect(patches[1]).toEqual({ capabilities: visionOff });
  });

  it('maps not_found to 404', async () => {
    const app = appWith(
      fakeCatalog({
        updateModel: async () => {
          throw new CatalogError('not_found', '模型不存在。');
        },
      }),
    );
    const response = await app.request(
      req('/models/missing', { method: 'PATCH', body: { displayName: 'x' } }),
    );
    expect(response.status).toBe(404);
  });
});

describe('DELETE /models/:id', () => {
  it('deletes a model', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(req('/models/m1', { method: 'DELETE' }));
    expect(response.status).toBe(200);
    expect((await json(response))['deleted']).toBe(true);
  });
});

describe('probes', () => {
  it('returns a failed probe as HTTP 200 (not a 4xx) and never persists the draft', async () => {
    const catalog = fakeCatalog({
      probe: async (input: ProbeInput) => {
        catalog.probes.push(input);
        return { ok: false, message: '鉴权失败（API Key 无效）', errorCode: 'auth' };
      },
    });
    const app = appWith(catalog);
    const response = await app.request(
      req('/providers/probe', {
        method: 'POST',
        body: {
          scope: 'provider',
          providerId: 'p1',
          draft: { protocol: 'openai', baseUrl: 'https://secret.example/v1', apiKey: 'sk-secret-value' },
        },
      }),
    );
    expect(response.status).toBe(200);
    const body = await json(response);
    expect(body['ok']).toBe(false);
    expect(body['message']).toContain('鉴权失败');
    // The draft was forwarded to the catalogue, but nothing was written...
    expect(catalog.probes).toHaveLength(1);
    expect(catalog.probes[0]?.draft?.apiKey).toBe('sk-secret-value');
    expect(catalog.writes).toHaveLength(0);
    // ...and the response carries neither the endpoint nor the key it used.
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('sk-secret-value');
    expect(serialized).not.toContain('secret.example');
  });

  it('forwards listOnly for the lightweight pull path and keeps the default full probe', async () => {
    const catalog = fakeCatalog();
    const app = appWith(catalog);
    const listOnly = await app.request(
      req('/providers/probe', {
        method: 'POST',
        body: { scope: 'provider', providerId: 'p1', listOnly: true },
      }),
    );
    expect(listOnly.status).toBe(200);
    expect(catalog.probes[0]?.listOnly).toBe(true);

    const full = await app.request(
      req('/providers/probe', {
        method: 'POST',
        body: { scope: 'provider', providerId: 'p1' },
      }),
    );
    expect(full.status).toBe(200);
    expect(catalog.probes[1]?.listOnly).toBeUndefined();
  });

  it('rejects a non-boolean listOnly with 400', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(
      req('/providers/probe', {
        method: 'POST',
        body: { scope: 'provider', providerId: 'p1', listOnly: 'yes' },
      }),
    );
    expect(response.status).toBe(400);
  });

  it('rejects a probe with no providerId', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(
      req('/providers/probe', { method: 'POST', body: { scope: 'provider' } }),
    );
    expect(response.status).toBe(400);
  });

  it('routes the model probe through /models/probe', async () => {
    const catalog = fakeCatalog();
    const app = appWith(catalog);
    const response = await app.request(
      req('/models/probe', {
        method: 'POST',
        body: { scope: 'model', providerId: 'p1', modelId: 'm1' },
      }),
    );
    expect(response.status).toBe(200);
    expect(catalog.probes[0]?.kind).toBe('model');
    expect(catalog.probes[0]?.modelId).toBe('m1');
  });

  it('forwards draft.modelKey for an unsaved model without persisting it (P0-2)', async () => {
    const catalog = fakeCatalog();
    const app = appWith(catalog);
    const response = await app.request(
      req('/models/probe', {
        method: 'POST',
        body: {
          scope: 'model',
          providerId: 'p1',
          draft: {
            protocol: 'openai',
            baseUrl: 'https://new.example/v1',
            apiKey: 'draft-key',
            modelKey: 'gpt-5-mini',
          },
        },
      }),
    );
    expect(response.status).toBe(200);
    expect((catalog.probes[0]?.draft as { modelKey?: string } | undefined)?.modelKey).toBe('gpt-5-mini');
    // A draft probe is a read: nothing was created.
    expect(catalog.writes).toHaveLength(0);
  });

  it('forwards draft.kind=image so an unsaved image model probes down the image path', async () => {
    const catalog = fakeCatalog();
    const app = appWith(catalog);
    const response = await app.request(
      req('/models/probe', {
        method: 'POST',
        body: {
          scope: 'model',
          providerId: 'p1',
          draft: {
            protocol: 'gemini',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            modelKey: 'imagen-3',
            kind: 'image',
          },
        },
      }),
    );
    expect(response.status).toBe(200);
    expect((catalog.probes[0]?.draft as { kind?: string } | undefined)?.kind).toBe('image');
    expect(catalog.writes).toHaveLength(0);
  });

  it('rejects an unknown draft.kind with 400', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(
      req('/models/probe', {
        method: 'POST',
        body: {
          scope: 'model',
          providerId: 'p1',
          draft: { protocol: 'openai', baseUrl: 'https://x/v1', modelKey: 'm', kind: 'audio' },
        },
      }),
    );
    expect(response.status).toBe(400);
  });

  it('rejects a non-string draft.modelKey with 400', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(
      req('/models/probe', {
        method: 'POST',
        body: {
          scope: 'model',
          providerId: 'p1',
          draft: { protocol: 'openai', baseUrl: 'https://x/v1', modelKey: 42 },
        },
      }),
    );
    expect(response.status).toBe(400);
  });
});

describe('default models', () => {
  it('reads the defaults', async () => {
    const app = appWith(fakeCatalog());
    const body = await json(await app.request(req('/models/defaults')));
    expect((body['defaults'] as Record<string, unknown>)['llmModelId']).toBe('m1');
  });

  it('saves the defaults', async () => {
    const app = appWith(fakeCatalog());
    const response = await app.request(
      req('/models/defaults', { method: 'PUT', body: { llmModelId: 'm1' } }),
    );
    expect(response.status).toBe(200);
    expect(((await json(response))['defaults'] as Record<string, unknown>)['llmModelId']).toBe('m1');
  });

  it('passes an explicit null imageModelId through and clears it (P1-1)', async () => {
    let received: Record<string, unknown> | undefined;
    let stored: Record<string, unknown> = { llmModelId: 'm1', imageModelId: 'img1' };
    const app = appWith(
      fakeCatalog({
        writeDefaults: async (patch) => {
          received = patch;
          // The real catalogue treats null as "clear"; simulate that so GET reflects it.
          stored = Object.fromEntries(
            Object.entries({ ...stored, ...patch }).filter(([, value]) => value !== null && value !== undefined),
          );
          return stored;
        },
        readDefaults: async () => stored as { llmModelId?: string; imageModelId?: string },
      }),
    );
    const put = await app.request(
      req('/models/defaults', {
        method: 'PUT',
        body: { llmModelId: 'm1', imageModelId: null },
      }),
    );
    expect(put.status).toBe(200);
    expect(received).toEqual({ llmModelId: 'm1', imageModelId: null });
    const got = (await json(await app.request(req('/models/defaults'))))['defaults'] as Record<
      string,
      unknown
    >;
    expect(got['llmModelId']).toBe('m1');
    expect('imageModelId' in got).toBe(false);
  });

  it('maps a missing default llm to 409 default_llm_required', async () => {
    const app = appWith(
      fakeCatalog({
        writeDefaults: async () => {
          throw new CatalogError('default_llm_required', '请先选择一个已启用的语言模型作为主 Agent 默认模型。');
        },
      }),
    );
    const response = await app.request(
      req('/models/defaults', { method: 'PUT', body: { llmModelId: '' } }),
    );
    expect(response.status).toBe(409);
    const body = await json(response);
    expect(body['code']).toBe('default_llm_required');
    expect(String(body['message'])).toContain('主 Agent');
  });
});

describe('error mapping', () => {
  it('turns an unknown error into a 500 with a Chinese fallback', async () => {
    const app = appWith(
      fakeCatalog({
        listProviders: async () => {
          throw new Error('boom');
        },
      }),
    );
    const response = await app.request(req('/providers'));
    expect(response.status).toBe(500);
    const body = await json(response);
    expect(body['code']).toBe('internal_error');
    expect(String(body['message'])).toContain('服务器');
  });

  it('maps every catalog code to the documented status', () => {
    expect(mapCatalogError(new CatalogError('provider_in_use', ''))).toEqual({
      status: 409,
      code: 'provider_in_use',
    });
    expect(mapCatalogError(new CatalogError('duplicate_provider', ''))).toEqual({
      status: 409,
      code: 'duplicate_name',
    });
    expect(mapCatalogError(new CatalogError('duplicate_model', ''))).toEqual({
      status: 409,
      code: 'duplicate_model',
    });
    expect(mapCatalogError(new CatalogError('model_kind_unsupported', ''))).toEqual({
      status: 409,
      code: 'model_kind_unsupported',
    });
    expect(mapCatalogError(new CatalogError('default_llm_required', ''))).toEqual({
      status: 409,
      code: 'default_llm_required',
    });
    expect(mapCatalogError(new CatalogError('default_kind_mismatch', ''))).toEqual({
      status: 409,
      code: 'default_kind_mismatch',
    });
    expect(mapCatalogError(new CatalogError('not_found', ''))).toEqual({
      status: 404,
      code: 'not_found',
    });
    expect(mapCatalogError(new CatalogError('read_only', ''))).toEqual({
      status: 403,
      code: 'read_only',
    });
  });
});

function referenceSummary(overrides: Partial<ModelReferenceSummary> = {}): ModelReferenceSummary {
  return { workflowIds: [], workflowNames: [], isDefault: false, defaultRoles: [], ...overrides };
}

describe('model reference info (Issue #64 T3-A)', () => {
  it('attaches a reference summary to every model in one scan', async () => {
    const app = appWith(
      fakeCatalog({
        listModels: async () => [modelView({ id: 'm1' }), modelView({ id: 'm2' })],
        countAllReferences: async () =>
          new Map([
            [
              'm1',
              referenceSummary({
                workflowIds: ['g1', 'g2'],
                workflowNames: ['流一', '流二'],
                isDefault: true,
                defaultRoles: ['llm'],
              }),
            ],
          ]),
      }),
    );
    const body = await json(await app.request(req('/models')));
    const models = body['models'] as { references: Record<string, unknown> }[];
    expect(models[0]?.references).toEqual({
      count: 2,
      workflowNames: ['流一', '流二'],
      isDefault: true,
      defaultRoles: ['llm'],
    });
    expect(models[1]?.references).toEqual({
      count: 0,
      workflowNames: [],
      isDefault: false,
      defaultRoles: [],
    });
  });

  it('returns affected workflows when disabling a model', async () => {
    const app = appWith(
      fakeCatalog({
        countReferences: async () =>
          referenceSummary({ workflowIds: ['g1'], workflowNames: ['写作流'] }),
      }),
    );
    const body = await json(
      await app.request(req('/models/m1', { method: 'PATCH', body: { enabled: false } })),
    );
    expect(body['affectedWorkflows']).toEqual([{ id: 'g1', name: '写作流' }]);
  });
});

describe('delete guards at the route (Issue #64 T3-A)', () => {
  it('maps model_referenced to 409 with the affected workflows', async () => {
    const app = appWith(
      fakeCatalog({
        deleteModel: async () => {
          throw new CatalogError(
            'model_referenced',
            '该模型仍被 1 个工作流引用（写作流），请先解除绑定或停用后再删除。',
            referenceSummary({ workflowIds: ['g1'], workflowNames: ['写作流'] }),
          );
        },
      }),
    );
    const response = await app.request(req('/models/m1', { method: 'DELETE' }));
    expect(response.status).toBe(409);
    const body = await json(response);
    expect(body['code']).toBe('model_referenced');
    expect((body['details'] as { workflowNames: string[] }).workflowNames).toEqual(['写作流']);
  });

  it('maps model_is_default to 409 with the default roles', async () => {
    const app = appWith(
      fakeCatalog({
        deleteModel: async () => {
          throw new CatalogError(
            'model_is_default',
            '该模型正作为主 Agent 默认模型使用，请先切换默认模型后再删除。',
            referenceSummary({ isDefault: true, defaultRoles: ['llm'] }),
          );
        },
      }),
    );
    const response = await app.request(req('/models/m1', { method: 'DELETE' }));
    expect(response.status).toBe(409);
    const body = await json(response);
    expect(body['code']).toBe('model_is_default');
    expect((body['details'] as { defaultRoles: string[] }).defaultRoles).toEqual(['llm']);
  });

  it('deletes a model with no references', async () => {
    const app = appWith(fakeCatalog({ countReferences: async () => referenceSummary() }));
    const response = await app.request(req('/models/m1', { method: 'DELETE' }));
    expect(response.status).toBe(200);
    expect((await json(response))['deleted']).toBe(true);
  });

  it('maps provider_has_models to 409 with the blocking model ids', async () => {
    const app = appWith(
      fakeCatalog({
        deleteProvider: async () => {
          throw new CatalogError(
            'provider_has_models',
            '该渠道下仍有 1 个已启用模型、1 个被引用的模型，请先停用并解除引用或迁移后再删除渠道。',
            { modelIds: ['m1'], referencedModelIds: ['m1'] },
          );
        },
      }),
    );
    const response = await app.request(req('/providers/p1', { method: 'DELETE' }));
    expect(response.status).toBe(409);
    const body = await json(response);
    expect(body['code']).toBe('provider_has_models');
    expect((body['details'] as { referencedModelIds: string[] }).referencedModelIds).toEqual([
      'm1',
    ]);
  });

  it('maps the new lifecycle codes to 409', () => {
    for (const code of ['model_referenced', 'model_is_default', 'provider_has_models'] as const) {
      expect(mapCatalogError(new CatalogError(code, ''))).toEqual({ status: 409, code });
    }
  });
});

describe('channel disable hint (Issue #64 T3-A)', () => {
  it('returns the affected workflows of every model under the channel', async () => {
    const app = appWith(
      fakeCatalog({
        listModels: async () => [modelView({ id: 'm1' }), modelView({ id: 'm2' })],
        countAllReferences: async () =>
          new Map([
            ['m1', referenceSummary({ workflowIds: ['g1'], workflowNames: ['写作流'] })],
            ['m2', referenceSummary({ workflowIds: ['g1', 'g2'], workflowNames: ['写作流', '配图流'], defaultRoles: ['image'] })],
          ]),
      }),
    );
    const body = await json(
      await app.request(req('/providers/p1', { method: 'PATCH', body: { enabled: false } })),
    );
    expect(body['affectedWorkflows']).toEqual([
      { id: 'g1', name: '写作流' },
      { id: 'g2', name: '配图流' },
    ]);
    expect(body['defaultRoles']).toEqual(['image']);
  });
});

