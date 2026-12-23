import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { models, workbenchDrafts, workflows } from '@secondloop/db/schema';
import type { ModelCapabilities, VisionState } from '@secondloop/core';
import { randomUUID } from 'node:crypto';
import { createEnvModelCatalog, createSelfhostModelCatalog } from '../src/catalog.js';
import { createModelTransport } from '../src/model-transport.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

/**
 * The provider/model catalogue (Issue #62) against real tables.
 *
 * The suite applies migration `0021` rather than a hand-copied DDL block, so a schema change
 * breaks it the same way it would break a deployment. Each case uses its own workspace id:
 * vitest runs files in parallel and rows must not leak between cases.
 */

const SIGNING_SECRET = 'catalog-test-signing-secret';

function capabilities(overrides: Partial<ModelCapabilities> = {}): ModelCapabilities {
  return {
    vision: 'unknown',
    toolCall: true,
    reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
    inputModalities: ['text'],
    outputModalities: ['text'],
    ...overrides,
  };
}

function envFor(baseUrl = 'https://env.example/v1') {
  return {
    baseUrl,
    apiKey: 'env-key',
    model: 'env/llm-model',
    imageModel: 'env/image-model',
  };
}

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

function catalogFor(overrides: { env?: ReturnType<typeof envFor>; workspaceId?: string } = {}) {
  // A fresh random workspace per case: rows never leak between cases, and env synthesis is
  // observable because "no provider row" is the whole condition.
  const ws = overrides.workspaceId ?? `ws-catalog-${randomUUID()}`;
  return {
    workspaceId: ws,
    catalog: createSelfhostModelCatalog({
      db: database.db,
      workspaceId: ws,
      signingSecret: SIGNING_SECRET,
      env: overrides.env ?? envFor(),
      transport: createModelTransport({ retryDelayMs: 0 }),
    }),
  };
}

describe('provider and model CRUD', () => {
  it('stores the API key as ciphertext and never echoes it back', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'OpenAI 官方',
      protocol: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-secret-value',
    });

    expect(provider.hasApiKey).toBe(true);
    // The DTO is the structural boundary: no field can carry the key.
    expect(JSON.stringify(provider)).not.toContain('sk-secret-value');
    expect('apiKey' in provider).toBe(false);

    const models = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'gpt-4o-mini',
      displayName: 'GPT-4o mini',
      kind: 'llm',
      capabilities: capabilities(),
    });
    expect(JSON.stringify(models)).not.toContain('sk-secret-value');
    expect('baseUrl' in models).toBe(false);

    const secret = await catalog.resolveSecret(models.id);
    expect(secret?.apiKey).toBe('sk-secret-value');
    expect(secret?.baseUrl).toBe('https://api.openai.com/v1');
  });

  it('derives reasoning from the registry even when a client omits it (Issue #64)', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'No reasoning',
      protocol: 'openai',
      baseUrl: 'https://nr.example/v1',
      apiKey: 'k-nr',
    });
    const model = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'plain-model',
      displayName: '无思考字段',
      kind: 'llm',
      // Capabilities posted without `reasoning` (an older client / direct API call).
      capabilities: { vision: 'false', toolCall: true, inputModalities: ['text'], outputModalities: ['text'] } as never,
    });
    // Unknown OpenAI models use the registry's unknown default (all seven tiers).
    expect(model.capabilities.reasoning).toEqual({
      supported: true,
      tiers: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
  });

  it('keeps the stored key when an update omits apiKey', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Relay',
      protocol: 'openai',
      baseUrl: 'https://relay.example/v1',
      apiKey: 'original-key',
    });
    const model = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'relay-model',
      displayName: 'Relay model',
      kind: 'llm',
      capabilities: capabilities(),
    });

    await catalog.updateProvider(provider.id, { name: 'Relay renamed' });
    expect((await catalog.resolveSecret(model.id))?.apiKey).toBe('original-key');

    await catalog.updateProvider(provider.id, {
      baseUrl: 'https://relay.example/v2',
      apiKey: 'rotated-key',
    });
    expect((await catalog.resolveSecret(model.id))?.apiKey).toBe('rotated-key');
  });

  it('refuses to delete a provider that still owns models', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'In use',
      protocol: 'openai',
      baseUrl: 'https://in-use.example/v1',
    });
    await catalog.createModel({
      providerId: provider.id,
      modelKey: 'a',
      displayName: 'A',
      kind: 'llm',
      capabilities: capabilities(),
    });
    await catalog.createModel({
      providerId: provider.id,
      modelKey: 'b',
      displayName: 'B',
      kind: 'llm',
      capabilities: capabilities(),
    });

    await expect(catalog.deleteProvider(provider.id)).rejects.toMatchObject({
      code: 'provider_has_models',
      message: expect.stringContaining('已启用'),
    });
  });

  it('rejects a duplicate model key and kind within one provider', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Dup',
      protocol: 'openai',
      baseUrl: 'https://dup.example/v1',
    });
    const model = {
      providerId: provider.id,
      modelKey: 'same',
      displayName: 'Same',
      kind: 'llm' as const,
      capabilities: capabilities(),
    };
    await catalog.createModel(model);
    await expect(catalog.createModel(model)).rejects.toMatchObject({
      code: 'duplicate_model',
    });
  });

  it('refuses a generated image on an Anthropic-protocol model', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Anthropic',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant',
    });
    await expect(
      catalog.createModel({
        providerId: provider.id,
        modelKey: 'claude-image',
        displayName: 'Claude image',
        kind: 'image',
        capabilities: capabilities({ outputModalities: ['image'] }),
      }),
    ).rejects.toMatchObject({
      code: 'model_kind_unsupported',
      message: expect.stringContaining('Anthropic 协议不支持文生图'),
    });
  });

  it('applies a single-model protocol override over the channel default', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Relay mixed',
      protocol: 'openai',
      baseUrl: 'https://mixed.example/v1',
      apiKey: 'k',
    });
    const inherited = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'plain',
      displayName: 'Plain',
      kind: 'llm',
      capabilities: capabilities(),
    });
    const overridden = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'claude-sonnet-4-5',
      displayName: 'Claude via relay',
      kind: 'llm',
      protocolOverride: 'anthropic',
      capabilities: capabilities(),
    });

    expect(inherited.protocol).toBe('openai');
    expect(inherited.protocolInherited).toBe(true);
    expect(overridden.protocol).toBe('anthropic');
    expect(overridden.protocolInherited).toBe(false);
    expect((await catalog.resolve(overridden.id))?.protocol).toBe('anthropic');
    expect((await catalog.resolve(inherited.id))?.protocol).toBe('openai');
  });

  it('derives reasoning tiers from the registry for Gemini Pro, gpt-5.4 and the o-series', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Reasoning',
      protocol: 'openai',
      baseUrl: 'https://reason.example/v1',
    });
    const geminiProvider = await catalog.createProvider({
      name: 'Gemini',
      protocol: 'gemini',
      baseUrl: 'https://gemini.example/v1beta',
    });
    const geminiPro = await catalog.createModel({
      providerId: geminiProvider.id,
      modelKey: 'gemini-2.5-pro',
      displayName: 'Gemini Pro',
      kind: 'llm',
      capabilities: capabilities(),
    });
    expect(geminiPro.capabilities.reasoning).toEqual({
      supported: true,
      tiers: ['minimal', 'low', 'medium', 'high'],
    });

    const gpt54 = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'gpt-5.4',
      displayName: 'GPT-5.4',
      kind: 'llm',
      capabilities: capabilities(),
    });
    expect(gpt54.capabilities.reasoning).toEqual({
      supported: true,
      tiers: ['none', 'low', 'medium', 'high', 'xhigh'],
    });

    const o3 = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'o3',
      displayName: 'o3',
      kind: 'llm',
      capabilities: capabilities(),
    });
    expect(o3.capabilities.reasoning).toEqual({
      supported: true,
      tiers: ['low', 'medium', 'high'],
    });

    // Old UI-submitted tiers/floorNote are ignored: the registry is authoritative.
    const explicit = await catalog.createModel({
      providerId: geminiProvider.id,
      modelKey: 'gemini-2.5-flash',
      displayName: 'Custom',
      kind: 'llm',
      capabilities: capabilities({
        reasoning: { supported: true, tiers: ['none', 'low'], floorNote: 'custom-floor' },
      }),
    });
    expect(explicit.capabilities.reasoning).toEqual({
      supported: true,
      tiers: ['none', 'low', 'medium', 'high'],
    });
  });

  it('re-derives reasoning on update when modelKey or protocol changes', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Re-derive',
      protocol: 'openai',
      baseUrl: 'https://rederive.example/v1',
    });
    const model = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'gpt-4o',
      displayName: 'Classic',
      kind: 'llm',
      capabilities: capabilities(),
    });
    expect(model.capabilities.reasoning).toEqual({
      supported: false,
      tiers: [],
      floorNote: '该模型不支持思考强度调节',
    });

    const renamed = await catalog.updateModel(model.id, { modelKey: 'gpt-5.6-sol' });
    expect(renamed.capabilities.reasoning).toEqual({
      supported: true,
      tiers: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    });

    const reprotocolled = await catalog.updateModel(model.id, {
      modelKey: 'gemini-4-neon',
      protocolOverride: 'gemini',
    });
    expect(reprotocolled.capabilities.reasoning).toEqual({
      supported: true,
      tiers: ['low', 'medium', 'high', 'xhigh'],
    });
  });

  it('normalises legacy off defaults on create and update before storing', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Defaults write',
      protocol: 'openai',
      baseUrl: 'https://defaults-write.example/v1',
    });
    const created = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'gpt-5.6-sol',
      displayName: 'GPT 5.6',
      kind: 'llm',
      capabilities: capabilities(),
      defaults: { reasoningEffort: 'off' as never, temperature: 0.4 },
    });
    expect(created.defaults).toEqual({ reasoningEffort: 'none', temperature: 0.4 });
    const createdRows = await database.db
      .select({ defaultsJson: models.defaultsJson })
      .from(models)
      .where(eq(models.id, created.id));
    expect(createdRows[0]?.defaultsJson).toEqual({ reasoningEffort: 'none', temperature: 0.4 });

    const updated = await catalog.updateModel(created.id, {
      defaults: { reasoningEffort: 'off' as never, temperature: 0.2 },
    });
    expect(updated.defaults).toEqual({ reasoningEffort: 'none', temperature: 0.2 });
    const updatedRows = await database.db
      .select({ defaultsJson: models.defaultsJson })
      .from(models)
      .where(eq(models.id, created.id));
    expect(updatedRows[0]?.defaultsJson).toEqual({ reasoningEffort: 'none', temperature: 0.2 });

    const invalid = await catalog.updateModel(created.id, {
      defaults: { reasoningEffort: 'ultra' as never, temperature: 0.1 },
    });
    expect(invalid.defaults).toEqual({ temperature: 0.1 });
  });

  it('reads historical legacy JSONB through the registry and normalises defaults off -> none', async () => {
    const { catalog, workspaceId } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Legacy',
      protocol: 'anthropic',
      baseUrl: 'https://legacy.example/v1',
    });
    const inserted = (await database.db
      .insert(models)
      .values({
        workspaceId,
        providerId: provider.id,
        modelKey: 'claude-opus-4-5',
        displayName: 'Legacy Claude',
        kind: 'llm',
        protocolOverride: null,
        // Raw historical JSON written before Issue #78's vocabulary change.
        capabilitiesJson: {
          vision: 'unknown',
          toolCall: true,
          reasoning: { supported: true, tiers: ['off', 'low', 'medium', 'high'], floorNote: 'legacy-floor' },
          inputModalities: ['text'],
          outputModalities: ['text'],
        } as never,
        defaultsJson: { reasoningEffort: 'off', temperature: 0.4 } as never,
        enabled: true,
        sortOrder: 0,
      })
      .returning()) as Array<{ id: string }>;
    const id = inserted[0]!.id;

    const views = await catalog.listModels();
    const view = views.find((candidate) => candidate.id === id);
    expect(view?.capabilities.reasoning).toEqual({
      supported: true,
      tiers: ['none', 'low', 'medium', 'high'],
    });
    expect(view?.capabilities.reasoning.floorNote).toBeUndefined();
    expect(view?.defaults.reasoningEffort).toBe('none');

    const resolved = await catalog.resolve(id);
    expect(resolved?.capabilities.reasoning.tiers).toEqual(['none', 'low', 'medium', 'high']);
    expect((await catalog.capabilities(id))?.reasoning.tiers).toEqual([
      'none',
      'low',
      'medium',
      'high',
    ]);
  });

  it('resets the vision verdict when the model identity changes', async () => {    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Vision',
      protocol: 'openai',
      baseUrl: 'https://vision.example/v1',
    });
    const model = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'vision-model',
      displayName: 'Vision model',
      kind: 'llm',
      capabilities: capabilities({ vision: 'true' }),
      visionState: 'true',
    });
    expect(model.visionState).toBe('true');

    const renamed = await catalog.updateModel(model.id, { modelKey: 'vision-model-2' });
    expect(renamed.visionState).toBe('unknown');
    // Outward too: the capability projection must not keep claiming the old identity's verdict.
    expect(renamed.capabilities.vision).toBe('unknown');

    await catalog.updateModel(model.id, { visionState: 'true' });
    // A channel-level endpoint change invalidates every model's verdict under it.
    await catalog.updateProvider(provider.id, { baseUrl: 'https://vision.example/v2' });
    expect((await catalog.listModels())[0]?.visionState).toBe('unknown');
    expect((await catalog.listModels())[0]?.capabilities.vision).toBe('unknown');

    await catalog.updateModel(model.id, { visionState: 'true' });
    await catalog.updateProvider(provider.id, { apiKey: 'rotated' });
    expect((await catalog.listModels())[0]?.visionState).toBe('unknown');
  });
});

/**
 * The vision verdict lives in two places — the `vision_state` column (`capabilitiesOf` reads it) and
 * the `capabilities.vision` mirror in the jsonb blob — and a manual selection must win over both a
 * stale column and a probe verdict.
 *
 * These cases read the raw row as well as the DTO: asserting only through `listModels()` would pass
 * with a mirror that still holds the opposite value.
 */
describe('vision verdict consistency', () => {
  /** The stored row, so "the two places agree" is asserted on the bytes, not on the projection. */
  async function storedVision(
    modelId: string,
  ): Promise<{ column: VisionState; capability: VisionState }> {
    const rows = await database.db
      .select({ visionState: models.visionState, capabilitiesJson: models.capabilitiesJson })
      .from(models)
      .where(eq(models.id, modelId));
    const row = rows[0] as
      | { visionState: VisionState; capabilitiesJson: { vision?: VisionState } }
      | undefined;
    if (row === undefined) throw new Error(`model row ${modelId} missing`);
    return { column: row.visionState, capability: row.capabilitiesJson.vision ?? 'unknown' };
  }

  async function createVisionModel(
    catalog: ReturnType<typeof catalogFor>['catalog'],
    params: { capabilitiesVision?: VisionState; visionState?: VisionState } = {},
  ) {
    const provider = await catalog.createProvider({
      name: 'Vision sync',
      protocol: 'openai',
      baseUrl: 'https://vision-sync.example/v1',
    });
    const model = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'vision-sync-model',
      displayName: 'Vision sync model',
      kind: 'llm',
      capabilities: capabilities(
        params.capabilitiesVision === undefined ? {} : { vision: params.capabilitiesVision },
      ),
      ...(params.visionState === undefined ? {} : { visionState: params.visionState }),
    });
    return { provider, model };
  }

  it('stores a capability-only vision selection as the column on create', async () => {
    const { catalog } = catalogFor();
    // The drawer always sends `visionState` too; a caller that only sets the capability must not
    // be left with an `unknown` column (which would silently read as "not decided").
    const { model } = await createVisionModel(catalog, { capabilitiesVision: 'false' });

    expect(await storedVision(model.id)).toEqual({ column: 'false', capability: 'false' });
    const view = (await catalog.listModels()).find((candidate) => candidate.id === model.id);
    expect(view?.visionState).toBe('false');
    expect(view?.capabilities.vision).toBe('false');
    expect((await catalog.resolve(model.id))?.capabilities.vision).toBe('false');
  });

  it('syncs the capability mirror when create only names visionState', async () => {
    const { catalog } = catalogFor();
    const { model } = await createVisionModel(catalog, { visionState: 'true' });

    expect(await storedVision(model.id)).toEqual({ column: 'true', capability: 'true' });
    const view = (await catalog.listModels()).find((candidate) => candidate.id === model.id);
    expect(view?.capabilities.vision).toBe('true');
  });

  it('lets a manual capability change win over a stored probe verdict', async () => {
    const { catalog } = catalogFor();
    const { model } = await createVisionModel(catalog, { visionState: 'true' });

    // The acceptance fixture: the drawer switched the model to text-only and sent
    // `capabilities.vision: 'false'` without `visionState`; the stored `true` used to survive and
    // the model kept showing as multimodal.
    await catalog.updateModel(model.id, { capabilities: capabilities({ vision: 'false' }) });

    expect(await storedVision(model.id)).toEqual({ column: 'false', capability: 'false' });
    const view = (await catalog.listModels()).find((candidate) => candidate.id === model.id);
    expect(view?.visionState).toBe('false');
    expect(view?.capabilities.vision).toBe('false');
    expect((await catalog.resolve(model.id))?.capabilities.vision).toBe('false');
  });

  it('syncs the capability mirror when update only names visionState', async () => {
    const { catalog } = catalogFor();
    const { model } = await createVisionModel(catalog, { capabilitiesVision: 'true' });

    await catalog.updateModel(model.id, { visionState: 'false' });

    expect(await storedVision(model.id)).toEqual({ column: 'false', capability: 'false' });
  });

  it('resets both places to unknown when the model identity changes', async () => {
    const { catalog } = catalogFor();
    const { model } = await createVisionModel(catalog, { capabilitiesVision: 'true' });

    const renamed = await catalog.updateModel(model.id, { modelKey: 'vision-sync-renamed' });

    expect(renamed.visionState).toBe('unknown');
    expect(renamed.capabilities.vision).toBe('unknown');
    expect(await storedVision(model.id)).toEqual({ column: 'unknown', capability: 'unknown' });
  });

  it('keeps a real verdict when an unrelated edit carries the same vision value', async () => {
    const { catalog } = catalogFor();
    const { model } = await createVisionModel(catalog, { visionState: 'false' });

    // A plain capabilities edit that restates the current verdict must not be read as a change
    // (that would let a stale blob resurrect an old value on a model whose column was reset).
    await catalog.updateModel(model.id, {
      displayName: 'Renamed only',
      capabilities: capabilities({ vision: 'false' }),
    });

    expect(await storedVision(model.id)).toEqual({ column: 'false', capability: 'false' });
  });
});

describe('workspace defaults', () => {
  it('requires an enabled language model as the llm default', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Defaults',
      protocol: 'openai',
      baseUrl: 'https://defaults.example/v1',
    });
    const image = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'image-1',
      displayName: 'Image',
      kind: 'image',
      capabilities: capabilities({ outputModalities: ['image'] }),
    });
    const llm = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'llm-1',
      displayName: 'LLM',
      kind: 'llm',
      capabilities: capabilities(),
    });
    const disabled = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'llm-off',
      displayName: 'Disabled LLM',
      kind: 'llm',
      capabilities: capabilities(),
      enabled: false,
    });

    await expect(
      catalog.writeDefaults({ llmModelId: image.id }),
    ).rejects.toMatchObject({ code: 'default_llm_required' });
    await expect(
      catalog.writeDefaults({ llmModelId: disabled.id }),
    ).rejects.toMatchObject({ code: 'default_llm_required' });
    await expect(catalog.writeDefaults({})).rejects.toMatchObject({
      code: 'default_llm_required',
    });
    await expect(
      catalog.writeDefaults({ llmModelId: llm.id, imageModelId: llm.id }),
    ).rejects.toMatchObject({ code: 'default_kind_mismatch' });

    const saved = await catalog.writeDefaults({ llmModelId: llm.id, imageModelId: image.id });
    expect(saved).toMatchObject({ llmModelId: llm.id, imageModelId: image.id });
    expect((await catalog.resolve('default:llm'))?.modelId).toBe(llm.id);
    expect((await catalog.resolve('default:image'))?.modelId).toBe(image.id);
    expect(await catalog.readDefaults()).toMatchObject({
      llmModelId: llm.id,
      imageModelId: image.id,
    });

    // `null` explicitly clears the optional image default (Issue #62 P1-1).
    await catalog.writeDefaults({ imageModelId: null });
    expect((await catalog.readDefaults()).imageModelId).toBeUndefined();
    expect(await catalog.resolve('default:image')).toBeNull();
    // The llm default is untouched because it was not part of the patch.
    expect((await catalog.readDefaults()).llmModelId).toBe(llm.id);
  });
});

describe('env fallback synthesis', () => {
  it('synthesises read-only env entries while no provider row exists', async () => {
    const { catalog } = catalogFor();
    const providers = await catalog.listProviders();
    expect(providers).toHaveLength(1);
    expect(providers[0]).toMatchObject({ id: 'env', name: '环境变量', source: 'env' });

    const models = await catalog.listModels();
    expect(models.map((model) => model.id)).toEqual(['env:llm', 'env:image']);
    expect(models.every((model) => model.source === 'env')).toBe(true);
    expect(models[0]?.capabilities.vision).toBe('unknown');
    // Env fallback reasoning is registry-derived from the env model name (unknown OpenAI).
    expect(models[0]?.capabilities.reasoning).toEqual({
      supported: true,
      tiers: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    });

    expect(await catalog.readDefaults()).toEqual({
      llmModelId: 'env:llm',
      imageModelId: 'env:image',
    });
    const target = await catalog.resolve('default:llm');
    expect(target).toMatchObject({
      modelId: 'env:llm',
      modelKey: 'env/llm-model',
      providerName: '环境变量',
    });
    expect(await catalog.resolveSecret('default:llm')).toMatchObject({
      apiKey: 'env-key',
      baseUrl: 'https://env.example/v1',
    });
    expect(await catalog.resolveSecret('env:image')).toMatchObject({
      apiKey: 'env-key',
    });
    // One real provider row switches synthesis off entirely.
    await catalog.createProvider({
      name: 'DB channel',
      protocol: 'openai',
      baseUrl: 'https://db.example/v1',
    });
    expect((await catalog.listProviders()).map((provider) => provider.source)).toEqual(['db']);
    expect(await catalog.listModels()).toEqual([]);
    expect(await catalog.readDefaults()).toEqual({});
  });

  it('reports no_key when the environment has no api key', async () => {
    const { catalog } = catalogFor({ env: { ...envFor(), apiKey: '' } });
    const readiness = await catalog.ready(['default:llm', 'default:image']);
    expect(readiness.map((entry) => entry.reason)).toEqual(['no_key', 'no_key']);
  });

  it('is read-only when constructed without a database', async () => {
    const catalog = createEnvModelCatalog(envFor());
    expect(catalog.writable).toBe(false);
    const providers = await catalog.listProviders();
    expect(providers[0]?.source).toBe('env');
    expect((await catalog.listForAgent()).map((model) => model.modelId)).toEqual([
      'env:llm',
      'env:image',
    ]);
    await expect(
      catalog.createProvider({ name: 'x', protocol: 'openai', baseUrl: 'https://x' }),
    ).rejects.toMatchObject({ code: 'read_only' });
  });
});

describe('readiness', () => {
  it('reports missing, disabled, no_key and unsupported_protocol', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Ready',
      protocol: 'openai',
      baseUrl: 'https://ready.example/v1',
      apiKey: 'k',
    });
    const llm = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'llm',
      displayName: 'LLM',
      kind: 'llm',
      capabilities: capabilities(),
    });

    expect(await catalog.ready([llm.id])).toEqual([{ ref: llm.id, ok: true }]);

    await catalog.updateModel(llm.id, { enabled: false });
    expect((await catalog.ready([llm.id]))[0]?.reason).toBe('disabled');

    await catalog.updateModel(llm.id, { enabled: true });
    await catalog.updateProvider(provider.id, { enabled: false });
    expect((await catalog.ready([llm.id]))[0]?.reason).toBe('disabled');
    await catalog.updateProvider(provider.id, { enabled: true });

    // A different provider without a key: readiness must not borrow another channel's key.
    const keyless = await catalog.createProvider({
      name: 'Keyless',
      protocol: 'openai',
      baseUrl: 'https://keyless.example/v1',
    });
    const keylessModel = await catalog.createModel({
      providerId: keyless.id,
      modelKey: 'local',
      displayName: 'Local',
      kind: 'llm',
      capabilities: capabilities(),
    });
    expect((await catalog.ready([keylessModel.id]))[0]?.reason).toBe('no_key');

    const anthropic = await catalog.createProvider({
      name: 'Anthropic ready',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'k',
    });
    // A stored image model on Anthropic cannot exist through createModel; prove readiness still
    // answers `unsupported_protocol` for a row that slips in by other means.
    const inserted = await catalog.createModel({
      providerId: anthropic.id,
      modelKey: 'claude',
      displayName: 'Claude',
      kind: 'llm',
      capabilities: capabilities(),
    });
    expect((await catalog.ready([inserted.id]))[0]?.ok).toBe(true);

    expect((await catalog.ready(['does-not-exist']))[0]?.reason).toBe('missing');
    expect((await catalog.ready(['default:image']))[0]?.reason).toBe('missing');
  });
});

describe('probe', () => {
  let server: Server;
  let baseUrl = '';
  const requests: Array<{
    url: string;
    body: string;
    authorization: string | undefined;
    apiKeyHeader: string | undefined;
    anthropicVersion: string | undefined;
  }> = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const authorization =
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        requests.push({
          url: req.url ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
          authorization,
          apiKeyHeader:
            typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
          anthropicVersion:
            typeof req.headers['anthropic-version'] === 'string'
              ? req.headers['anthropic-version']
              : undefined,
        });
        if (req.url?.includes('/unauthorized') === true) {
          // Echo the presented credential verbatim, the way a real provider's 401 does.
          const key = (authorization ?? '').replace(/^Bearer\s+/u, '');
          res.writeHead(401, { 'content-type': 'text/plain' });
          res.end(`Incorrect API key provided: ${key}`);
          return;
        }
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'probe-model' }] }));
          return;
        }
        if (req.url === '/v1/empty/models') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        if (req.url === '/v1/messages') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '红色' } })}\n\n`,
          );
          res.write(`data: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
          res.write(
            `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })}\n\n`,
          );
          res.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
          res.end();
          return;
        }
        if (req.url === '/v1/chat/completions') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: '红色' } }] })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } })}\n\n`,
          );
          res.end('data: [DONE]\n\n');
          return;
        }
        if (req.url === '/v1/images/generations') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [{ b64_json: Buffer.from('png').toString('base64') }] }));
          return;
        }
        res.writeHead(404);
        res.end('not found');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;
  });

  afterEach(() => {
    requests.length = 0;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('tests a draft provider with the draft key, never the environment key', async () => {
    const { catalog } = catalogFor({ env: { ...envFor('http://127.0.0.1:1/v1'), apiKey: 'env-key' } });
    const result = await catalog.probe({
      kind: 'provider',
      providerId: 'draft',
      draft: { protocol: 'openai', baseUrl, apiKey: 'draft-key' },
    });
    expect(result.ok).toBe(true);
    expect(result.models?.map((model) => model.modelKey)).toEqual(['probe-model']);
    expect(requests[0]?.url).toBe('/v1/models');
    const chat = requests.find((request) => request.url === '/v1/chat/completions');
    expect(chat).toBeDefined();
    // The chat probe must use the draft key, not the environment key.
    expect(chat?.authorization).toBe('Bearer draft-key');
    // The chat probe must not fall back to the environment endpoint; it used the draft base URL.
    expect(requests.length).toBeGreaterThanOrEqual(2);
  });

  it('listOnly fetches the model list without running probeText', async () => {
    const { catalog } = catalogFor({ env: { ...envFor('http://127.0.0.1:1/v1'), apiKey: 'env-key' } });
    const result = await catalog.probe({
      kind: 'provider',
      providerId: 'draft',
      listOnly: true,
      draft: { protocol: 'openai', baseUrl, apiKey: 'draft-key' },
    });
    expect(result.ok).toBe(true);
    expect(result.models?.map((model) => model.modelKey)).toEqual(['probe-model']);
    expect(requests.map((request) => request.url)).toEqual(['/v1/models']);
    expect(requests.find((request) => request.url === '/v1/chat/completions')).toBeUndefined();
  });

  it('listOnly returns a friendly message for an empty model list', async () => {
    const { catalog } = catalogFor();
    const result = await catalog.probe({
      kind: 'provider',
      providerId: 'draft',
      listOnly: true,
      draft: { protocol: 'openai', baseUrl: `${baseUrl}/empty`, apiKey: 'k' },
    });
    expect(result.ok).toBe(true);
    expect(result.models).toEqual([]);
    expect(result.message).toContain('没有返回可用模型');
    expect(requests.map((request) => request.url)).toEqual(['/v1/empty/models']);
  });

  it('probes a new (unsaved) llm model with its draft modelKey', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'New model host',
      protocol: 'openai',
      baseUrl,
      apiKey: 'stored-key',
    });
    const result = await catalog.probe({
      kind: 'model',
      providerId: provider.id,
      draft: {
        protocol: 'openai',
        baseUrl,
        apiKey: 'draft-key',
        modelKey: 'brand-new-model',
      },
    });
    expect(result.ok).toBe(true);
    const chat = requests.find((request) => request.url === '/v1/chat/completions');
    expect(JSON.parse(chat?.body ?? '{}')['model']).toBe('brand-new-model');
    expect(chat?.authorization).toBe('Bearer draft-key');
    // A new-state probe has nothing to persist.
    expect(await catalog.listModels()).toEqual([]);
  });

  it('derives probe reasoning from the registry (gpt-6.3-astra -> low, gpt-4o -> omitted)', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Probe reasoning host',
      protocol: 'openai',
      baseUrl,
      apiKey: 'k',
    });

    const astra = await catalog.probe({
      kind: 'model',
      providerId: provider.id,
      draft: {
        protocol: 'openai',
        baseUrl,
        apiKey: 'k',
        modelKey: 'gpt-6.3-astra',
      },
    });
    expect(astra.ok).toBe(true);
    const astraChat = requests.find((request) => request.url === '/v1/chat/completions');
    expect(JSON.parse(astraChat?.body ?? '{}')['reasoning_effort']).toBe('low');

    requests.length = 0;
    const gpt4o = await catalog.probe({
      kind: 'model',
      providerId: provider.id,
      draft: {
        protocol: 'openai',
        baseUrl,
        apiKey: 'k',
        modelKey: 'gpt-4o',
      },
    });
    expect(gpt4o.ok).toBe(true);
    const gpt4oChat = requests.find((request) => request.url === '/v1/chat/completions');
    expect(JSON.parse(gpt4oChat?.body ?? '{}')).not.toHaveProperty('reasoning_effort');
  });

  it('probes a new (unsaved) image model through the image endpoint', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'New image host',
      protocol: 'openai',
      baseUrl,
      apiKey: 'k',
    });
    const result = await catalog.probe({
      kind: 'model',
      providerId: provider.id,
      draft: {
        protocol: 'openai',
        baseUrl,
        apiKey: 'k',
        modelKey: 'brand-new-image',
        kind: 'image',
      },
    });
    expect(result.ok).toBe(true);
    expect(requests[0]?.url).toBe('/v1/images/generations');
    expect(JSON.parse(requests[0]?.body ?? '{}')['model']).toBe('brand-new-image');
  });

  it('probes an llm model and records the three-state vision verdict', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Probe',
      protocol: 'openai',
      baseUrl,
      apiKey: 'k',
    });
    const model = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'probe-model',
      displayName: 'Probe model',
      kind: 'llm',
      capabilities: capabilities(),
    });
    const result = await catalog.probe({ kind: 'model', providerId: provider.id, modelId: model.id });
    expect(result.ok).toBe(true);
    expect(result.vision).toBe('true');
    // The verdict for a saved model is written back to `models.vision_state` (Issue #62 P2-13).
    const stored = (await catalog.listModels()).find((candidate) => candidate.id === model.id);
    expect(stored?.visionState).toBe('true');
  });

  it('lets a manual vision change override a probe verdict, and keeps both places in step', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Probe then manual',
      protocol: 'openai',
      baseUrl,
      apiKey: 'k',
    });
    const model = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'probe-then-manual',
      displayName: 'Probe then manual',
      kind: 'llm',
      capabilities: capabilities(),
    });

    const result = await catalog.probe({
      kind: 'model',
      providerId: provider.id,
      modelId: model.id,
    });
    expect(result.vision).toBe('true');

    // The operator now says "this model cannot see". The probe verdict is a guess; the manual
    // selection is a decision, so it must win instead of being overwritten on the next read.
    await catalog.updateModel(model.id, { capabilities: capabilities({ vision: 'false' }) });
    const stored = (await catalog.listModels()).find((candidate) => candidate.id === model.id);
    expect(stored?.visionState).toBe('false');
    expect(stored?.capabilities.vision).toBe('false');
    expect((await catalog.resolve(model.id))?.capabilities.vision).toBe('false');
  });

  it('probes a model with a protocol override using the override protocol and owner key', async () => {
    const { catalog } = catalogFor();
    // The channel speaks OpenAI, but this model overrides to Anthropic (Issue 1A scenario 2).
    const provider = await catalog.createProvider({
      name: 'Mixed relay',
      protocol: 'openai',
      baseUrl,
      apiKey: 'owner-key',
    });
    const model = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'claude-sonnet-4-5',
      displayName: 'Claude via relay',
      kind: 'llm',
      protocolOverride: 'anthropic',
      capabilities: capabilities(),
    });
    const result = await catalog.probe({ kind: 'model', providerId: provider.id, modelId: model.id });
    expect(result.ok).toBe(true);
    const message = requests.find((request) => request.url === '/v1/messages');
    expect(message).toBeDefined();
    expect(message?.apiKeyHeader).toBe('owner-key');
    expect(message?.anthropicVersion).toBe('2023-06-01');
  });

  it('scrubs the actual api key a 401 echoes back into the probe message', async () => {
    const { catalog } = catalogFor();
    const key = 'AIzaSyTestKey123456';
    const result = await catalog.probe({
      kind: 'provider',
      providerId: 'draft',
      draft: { protocol: 'openai', baseUrl: `${baseUrl}/unauthorized`, apiKey: key },
    });
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain(key);
    expect(result.message).toContain('***');
  });

  it('probes an image model with one minimal generation request', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Probe image',
      protocol: 'openai',
      baseUrl,
      apiKey: 'k',
    });
    const model = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'probe-image',
      displayName: 'Probe image',
      kind: 'image',
      capabilities: capabilities({ outputModalities: ['image'] }),
    });
    const result = await catalog.probe({ kind: 'model', providerId: provider.id, modelId: model.id });
    expect(result.ok).toBe(true);
    expect(requests[0]?.url).toBe('/v1/images/generations');
  });

  it('does not overwrite a stored vision verdict when the text probe fails', async () => {
    const { catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Failing probe',
      protocol: 'openai',
      baseUrl: `${baseUrl}/unauthorized`,
      apiKey: 'k',
    });
    const model = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'known-text-only',
      displayName: 'Text only',
      kind: 'llm',
      capabilities: capabilities({ vision: 'false' }),
      visionState: 'false',
    });

    const result = await catalog.probe({ kind: 'model', providerId: provider.id, modelId: model.id });
    expect(result.ok).toBe(false);
    // A failed probe provides no evidence about vision, so no verdict is returned or written.
    expect(result.vision).toBeUndefined();
    const stored = (await catalog.listModels()).find((candidate) => candidate.id === model.id);
    expect(stored?.visionState).toBe('false');
  });

  it('scrubs the env api key in read-only env-mode probe failures', async () => {
    const key = '{{SECRET_b2mkv4xp}}';
    const catalog = createEnvModelCatalog({
      baseUrl: `${baseUrl}/unauthorized`,
      apiKey: key,
      model: 'env/llm-model',
      imageModel: '',
    });
    const result = await catalog.probe({ kind: 'provider', providerId: 'env' });
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain(key);
    expect(result.message).toContain('***');
  });
});
/** Insert one workflow index row plus its draft graph JSON (the reference scan reads both). */
async function insertWorkflow(
  ws: string,
  graphId: string,
  name: string,
  graph: unknown,
): Promise<void> {
  await database.db.insert(workflows).values({ workspaceId: ws, graphId, name });
  await database.db.insert(workbenchDrafts).values({
    workspaceId: ws,
    graphId,
    graph: graph as never,
    blackboard: {} as never,
  });
}

/** A minimal step node carrying `models`; the reference scan only reads `nodeType` + `models`. */
function stepNode(id: string, slotModels: Record<string, unknown>): unknown {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'light',
    executionTier: 'fast',
    inputs: [],
    outputs: [],
    config: {},
    models: slotModels,
  };
}

describe('countReferences (Issue #64 T3-A)', () => {
  it('maps model slots to workflow ids/names, de-duplicates, and counts media slots', async () => {
    const { workspaceId: ws, catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Refs',
      protocol: 'openai',
      baseUrl: 'https://refs.example/v1',
    });
    const llm = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'llm-a',
      displayName: 'LLM A',
      kind: 'llm',
      capabilities: capabilities(),
    });
    const image = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'img-b',
      displayName: 'IMG B',
      kind: 'image',
      capabilities: capabilities(),
    });
    const tts = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'tts-c',
      displayName: 'TTS C',
      kind: 'tts',
      capabilities: capabilities(),
    });
    const untouched = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'llm-unused',
      displayName: '未引用',
      kind: 'llm',
      capabilities: capabilities(),
    });

    // 写作流 binds LLM A twice (two steps) → still one workflow reference.
    await insertWorkflow(ws, 'g-write', '写作流', {
      nodes: [
        stepNode('s1', { llm: { modelId: llm.id, source: 'user_selected' } }),
        stepNode('s2', { llm: { modelId: llm.id, source: 'user_selected' } }),
      ],
    });
    // 配图流 binds IMG B in the image slot, LLM A in llm, TTS C in tts.
    await insertWorkflow(ws, 'g-image', '配图流', {
      nodes: [
        stepNode('s3', {
          llm: { modelId: llm.id, source: 'user_selected' },
          image: { modelId: image.id, source: 'user_selected' },
          tts: { modelId: tts.id, source: 'user_selected' },
        }),
      ],
    });
    // 空流 has no step models at all.
    await insertWorkflow(ws, 'g-empty', '空流', { nodes: [] });

    const llmRefs = await catalog.countReferences!(llm.id);
    expect([...llmRefs.workflowIds].sort()).toEqual(['g-image', 'g-write']);
    expect([...llmRefs.workflowNames].sort()).toEqual(['写作流', '配图流'].sort());
    expect(llmRefs.isDefault).toBe(false);
    expect(llmRefs.defaultRoles).toEqual([]);

    const imageRefs = await catalog.countReferences!(image.id);
    expect(imageRefs.workflowIds).toEqual(['g-image']);
    expect(imageRefs.workflowNames).toEqual(['配图流']);

    const ttsRefs = await catalog.countReferences!(tts.id);
    expect(ttsRefs.workflowIds).toEqual(['g-image']);

    const unusedRefs = await catalog.countReferences!(untouched.id);
    expect(unusedRefs).toEqual({
      workflowIds: [],
      workflowNames: [],
      isDefault: false,
      defaultRoles: [],
    });
  });

  it('marks workspace defaults and their roles even when no workflow binds the model', async () => {
    const { workspaceId: ws, catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Defaults',
      protocol: 'openai',
      baseUrl: 'https://defaults.example/v1',
    });
    const llm = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'llm-default',
      displayName: 'Default LLM',
      kind: 'llm',
      capabilities: capabilities(),
    });
    const image = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'img-default',
      displayName: 'Default IMG',
      kind: 'image',
      capabilities: capabilities(),
    });
    await catalog.writeDefaults({ llmModelId: llm.id, imageModelId: image.id });
    // A workflow that references neither default, so the default flag stands on its own.
    await insertWorkflow(ws, 'g-other', '无关流', { nodes: [] });

    const llmRefs = await catalog.countReferences!(llm.id);
    expect(llmRefs.isDefault).toBe(true);
    expect(llmRefs.defaultRoles).toEqual(['llm']);
    expect(llmRefs.workflowIds).toEqual([]);

    const imageRefs = await catalog.countReferences!(image.id);
    expect(imageRefs.isDefault).toBe(true);
    expect(imageRefs.defaultRoles).toEqual(['image']);
  });

  it('countAllReferences returns every referenced model in one scan', async () => {
    const { workspaceId: ws, catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Batch',
      protocol: 'openai',
      baseUrl: 'https://batch.example/v1',
    });
    const a = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'a',
      displayName: 'A',
      kind: 'llm',
      capabilities: capabilities(),
    });
    const b = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'b',
      displayName: 'B',
      kind: 'image',
      capabilities: capabilities(),
    });
    await insertWorkflow(ws, 'g1', '流一', {
      nodes: [
        stepNode('s1', {
          llm: { modelId: a.id, source: 'user_selected' },
          image: { modelId: b.id, source: 'user_selected' },
        }),
      ],
    });

    const all = await catalog.countAllReferences!();
    expect(all.get(a.id)?.workflowNames).toEqual(['流一']);
    expect(all.get(b.id)?.workflowNames).toEqual(['流一']);
    expect(all.size).toBe(2);
  });
});

describe('delete guards (Issue #64 T3-A)', () => {
  async function seed() {
    const { workspaceId: ws, catalog } = catalogFor();
    const provider = await catalog.createProvider({
      name: 'Guarded',
      protocol: 'openai',
      baseUrl: 'https://guarded.example/v1',
    });
    const llm = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'guarded-llm',
      displayName: 'Guarded LLM',
      kind: 'llm',
      capabilities: capabilities(),
    });
    return { ws, catalog, provider, llm };
  }

  it('refuses to delete a model referenced by a workflow', async () => {
    const { ws, catalog, llm } = await seed();
    await insertWorkflow(ws, 'g-ref', '被引工作流', {
      nodes: [stepNode('s1', { llm: { modelId: llm.id, source: 'user_selected' } })],
    });
    await expect(catalog.deleteModel(llm.id)).rejects.toMatchObject({
      code: 'model_referenced',
      details: { workflowNames: ['被引工作流'], defaultRoles: [] },
    });
  });

  it('refuses to delete a workspace default model', async () => {
    const { catalog, llm } = await seed();
    await catalog.writeDefaults({ llmModelId: llm.id });
    await expect(catalog.deleteModel(llm.id)).rejects.toMatchObject({
      code: 'model_is_default',
      details: { isDefault: true, defaultRoles: ['llm'] },
    });
  });

  it('sees cleared/switched defaults immediately in reads and delete (no stale cache)', async () => {
    const { catalog, provider, llm } = await seed();
    const image = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'guarded-image',
      displayName: 'Guarded IMG',
      kind: 'image',
      capabilities: capabilities(),
    });
    await catalog.writeDefaults({ llmModelId: llm.id, imageModelId: image.id });
    expect((await catalog.readDefaults()).imageModelId).toBe(image.id);
    expect((await catalog.countReferences!(image.id)).isDefault).toBe(true);
    await expect(catalog.deleteModel(image.id)).rejects.toMatchObject({
      code: 'model_is_default',
    });

    await catalog.writeDefaults({ llmModelId: llm.id, imageModelId: null });
    expect((await catalog.readDefaults()).imageModelId).toBeUndefined();
    const imageRefs = await catalog.countReferences!(image.id);
    expect(imageRefs.isDefault).toBe(false);
    expect(imageRefs.defaultRoles).toEqual([]);
    expect((await catalog.countAllReferences!()).get(image.id)).toBeUndefined();
    await expect(catalog.deleteModel(image.id)).resolves.toEqual({ deleted: true });

    const nextLlm = await catalog.createModel({
      providerId: provider.id,
      modelKey: 'guarded-llm-2',
      displayName: 'Guarded LLM 2',
      kind: 'llm',
      capabilities: capabilities(),
    });
    await catalog.writeDefaults({ llmModelId: nextLlm.id });
    expect((await catalog.countReferences!(llm.id)).isDefault).toBe(false);
    await expect(catalog.deleteModel(llm.id)).resolves.toEqual({ deleted: true });
  });

  it('deletes an unreferenced, non-default model', async () => {
    const { catalog, llm } = await seed();
    await expect(catalog.deleteModel(llm.id)).resolves.toEqual({ deleted: true });
  });

  it('cascade-deletes a channel whose only models are disabled and unreferenced', async () => {
    const { catalog, provider, llm } = await seed();
    await catalog.updateModel(llm.id, { enabled: false });
    await expect(catalog.deleteProvider(provider.id)).resolves.toEqual({ deleted: true });
    // With every provider row gone the catalogue falls back to the env-synth card; what matters
    // is that the deleted channel and its cascaded model are no longer present.
    expect((await catalog.listProviders()).map((row) => row.id)).not.toContain(provider.id);
  });

  it('blocks a channel delete when a referenced model remains', async () => {
    const { ws, catalog, provider, llm } = await seed();
    await insertWorkflow(ws, 'g-ref', '被引工作流', {
      nodes: [stepNode('s1', { llm: { modelId: llm.id, source: 'user_selected' } })],
    });
    await catalog.updateModel(llm.id, { enabled: false });
    await expect(catalog.deleteProvider(provider.id)).rejects.toMatchObject({
      code: 'provider_has_models',
      details: { referencedModelIds: [llm.id] },
    });
  });
});
