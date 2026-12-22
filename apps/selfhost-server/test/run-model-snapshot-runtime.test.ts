import { describe, expect, it, vi } from 'vitest';
import {
  createEnvModelCatalog,
  createSelfhostLlmGateway,
  type SelfhostLlmGateway,
} from '@secondloop/adapters-selfhost';
import type {
  ModelCapabilities,
  ModelKind,
  ModelResolutionPort,
  ModelTarget,
  NodeExecutionContext,
  ProviderProtocol,
  RunModelSnapshotV1,
  StepNode,
} from '@secondloop/core';
import type { Dependencies } from '../src/deps.js';
import {
  executeFastStep,
  resetStepModelIndexCache,
  startSandboxStep,
} from '../src/executors.js';

/**
 * Issue #64 (Ticket 3): runtime resolution follows the frozen run snapshot and fails loudly
 * with `model_unavailable_at_runtime` instead of silently falling back to a current default or
 * the boot environment.
 */

const SIGNING_SECRET = 'test-signing-secret';

interface FixtureModel {
  id: string;
  modelKey: string;
  displayName: string;
  providerId: string;
  providerName: string;
  kind: ModelKind;
  protocol: ProviderProtocol;
  enabled: boolean;
  capabilities: ModelCapabilities;
}

function capabilities(kind: ModelKind = 'llm'): ModelCapabilities {
  return {
    vision: 'unknown',
    toolCall: kind === 'llm',
    reasoning: { supported: false, tiers: [] },
    inputModalities: ['text'],
    outputModalities: kind === 'image' ? ['image'] : ['text'],
  };
}

function fixtureModels(): FixtureModel[] {
  return [
    {
      id: 'model-a',
      modelKey: 'wire-a',
      displayName: '强力模型',
      providerId: 'provider-a',
      providerName: '渠道 A',
      kind: 'llm',
      protocol: 'openai',
      enabled: true,
      capabilities: capabilities('llm'),
    },
    {
      id: 'model-b',
      modelKey: 'wire-b',
      displayName: '默认模型',
      providerId: 'provider-b',
      providerName: '渠道 B',
      kind: 'llm',
      protocol: 'openai',
      enabled: true,
      capabilities: capabilities('llm'),
    },
    {
      id: 'model-image',
      modelKey: 'wire-image',
      displayName: '生图模型',
      providerId: 'provider-a',
      providerName: '渠道 A',
      kind: 'image',
      protocol: 'openai',
      enabled: true,
      capabilities: capabilities('image'),
    },
  ];
}

function targetOf(model: FixtureModel): ModelTarget {
  return {
    modelId: model.id,
    providerId: model.providerId,
    providerName: model.providerName,
    modelKey: model.modelKey,
    displayName: model.displayName,
    kind: model.kind,
    protocol: model.protocol,
    capabilities: model.capabilities,
    defaults: {},
    enabled: model.enabled,
  };
}

function createCatalog(
  models: FixtureModel[],
  options: { defaults?: { llm?: string; image?: string } } = {},
): ModelResolutionPort & {
  listModels(): Promise<Array<Record<string, unknown>>>;
  listProviders(): Promise<Array<Record<string, unknown>>>;
  resolveSecret(modelId: string): Promise<{ apiKey: string; baseUrl: string } | null>;
} {
  const defaultLlm = options.defaults?.llm ?? 'model-b';
  const defaultImage = options.defaults?.image ?? 'model-image';
  const byId = (id: string): FixtureModel | undefined =>
    models.find((model) => model.id === id && model.enabled);
  return {
    async resolve(ref) {
      const id =
        ref === 'default:llm' ? defaultLlm : ref === 'default:image' ? defaultImage : ref;
      const model = byId(id);
      return model === undefined ? null : targetOf(model);
    },
    async capabilities(modelId) {
      return byId(modelId)?.capabilities ?? null;
    },
    async ready(refs) {
      return refs.map((ref) => ({ ref, ok: true }));
    },
    async listModels() {
      return models.map((model) => ({
        id: model.id,
        providerId: model.providerId,
        providerName: model.providerName,
        modelKey: model.modelKey,
        displayName: model.displayName,
        kind: model.kind,
        protocol: model.protocol,
        protocolInherited: true,
        capabilities: model.capabilities,
        defaults: {},
        visionState: 'unknown',
        enabled: model.enabled,
        sortOrder: 0,
        source: 'db',
      }));
    },
    async listProviders() {
      const ids = [...new Set(models.map((model) => model.providerId))];
      return ids.map((id) => ({
        id,
        name: id,
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:9/v1',
        hasApiKey: true,
        enabled: true,
        sortOrder: 0,
        source: 'db',
        modelCounts: { llm: 0, image: 0, tts: 0, asr: 0, video: 0 },
        createdAt: '',
        updatedAt: '',
      }));
    },
    async resolveSecret(modelId) {
      return byId(modelId) === undefined
        ? null
        : { apiKey: 'sk-test', baseUrl: 'http://127.0.0.1:9/v1' };
    },
  };
}

function snapshotFor(
  stepId: string,
  overrides: { llmModelId?: string; imageModelId?: string; defaultLlm?: string } = {},
): RunModelSnapshotV1 {
  const llmId = overrides.llmModelId ?? 'model-a';
  return {
    version: 1,
    resolvedAt: '2026-06-01T08:00:00.000Z',
    defaults: { llm: overrides.defaultLlm ?? llmId, image: 'model-image' },
    steps: {
      [stepId]: {
        llm: {
          modelId: llmId,
          modelKey: llmId === 'model-a' ? 'wire-a' : 'wire-b',
          displayName: llmId === 'model-a' ? '强力模型' : '默认模型',
          providerId: llmId === 'model-a' ? 'provider-a' : 'provider-b',
          providerName: llmId === 'model-a' ? '渠道 A' : '渠道 B',
          protocol: 'openai',
          reasoningEffort: 'high',
          temperature: 0.2,
          capabilitiesFingerprint: 'fp-llm',
        },
        ...(overrides.imageModelId === undefined
          ? {}
          : {
              image: {
                modelId: overrides.imageModelId,
                modelKey: 'wire-image',
                displayName: '生图模型',
                providerId: 'provider-a',
                providerName: '渠道 A',
                protocol: 'openai' as const,
                temperature: null,
                capabilitiesFingerprint: 'fp-image',
              },
            }),
      },
    },
  };
}

function dbWithSnapshot(snapshot: RunModelSnapshotV1 | null): Dependencies['db'] {
  const selectChain = {
    from: () => ({
      where: () => ({
        limit: async () => [{ modelSnapshot: snapshot }],
      }),
    }),
  };
  return { select: () => selectChain } as unknown as Dependencies['db'];
}

function fastStep(): StepNode {
  return {
    id: 's-summarise',
    nodeType: 'step',
    label: '总结卖点',
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: '总结这些卖点' },
    inputs: [],
    outputs: [
      {
        slot: 'out',
        label: 'Out',
        required: true,
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    ],
    config: {},
    budget: {},
  };
}

function agenticStep(): StepNode {
  return {
    id: 's-browse',
    nodeType: 'step',
    label: '研究竞品',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'demo-skill', skillVersion: '1.0.0' },
    inputs: [],
    outputs: [
      {
        slot: 'out',
        label: 'Out',
        required: true,
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    ],
    config: {},
    budget: {},
  };
}

function context(node: StepNode, runId: string): NodeExecutionContext {
  return {
    runId,
    graph: { graphId: 'g', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 2 },
    blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
    attempt: 1,
    revisionInstructions: [],
    emit: async () => {},
    outputArtifact: {
      id: 'a-out',
      nodeType: 'artifact',
      label: 'Out',
      dataType: { media: 'markdown', cardinality: 'single' },
    },
    planned: {
      node,
      disposition: 'run',
      inputHash: 'hash-step',
      upstreamBySlot: new Map(),
      upstreamArtifacts: [],
      loopIteration: 0,
      effectiveConfig: {},
    },
  };
}

describe('executors resolve from the frozen run snapshot (Issue #64)', () => {
  it('fails a fast step explicitly when the frozen model was disabled mid-run', async () => {
    resetStepModelIndexCache();
    const models = fixtureModels();
    const strong = models.find((model) => model.id === 'model-a')!;
    strong.enabled = false;
    const invokeFastNode = vi.fn();
    const deps = {
      config: { actorId: 'operator', skillsRoot: '/nonexistent-skills' },
      db: dbWithSnapshot(snapshotFor('s-summarise')),
      catalog: createCatalog(models),
      llmGateway: { invokeFastNode },
      storage: { putObject: async () => 'sl://local/x' },
    } as unknown as Dependencies;

    const outcome = await executeFastStep(deps, context(fastStep(), 'run-frozen-fast-disabled'));

    expect(outcome.status).toBe('failed');
    const error = outcome.status === 'failed' ? outcome.error : '';
    expect(error).toContain('model_unavailable_at_runtime');
    expect(error).toContain('总结卖点');
    expect(error).toContain('渠道 A');
    expect(error).toContain('强力模型');
    expect(invokeFastNode).not.toHaveBeenCalled();
  });

  it('rejects a sandbox step with model_unavailable_at_runtime when its frozen model was deleted', async () => {
    resetStepModelIndexCache();
    const models = fixtureModels().filter((model) => model.id !== 'model-a');
    const issueSandboxProxyToken = vi.fn();
    const dispatchSkillJob = vi.fn();
    const deps = {
      config: { actorId: 'operator', workspaceId: 'ws-1', publicBaseUrl: 'http://127.0.0.1:9' },
      db: dbWithSnapshot(snapshotFor('s-browse')),
      catalog: createCatalog(models),
      llmGateway: { issueSandboxProxyToken },
      sandbox: { dispatchSkillJob },
      repository: { recordActiveJob: vi.fn(), clearActiveJob: vi.fn() },
    } as unknown as Dependencies;

    await expect(
      startSandboxStep(deps, context(agenticStep(), 'run-frozen-sandbox-deleted')),
    ).rejects.toMatchObject({
      code: 'model_unavailable_at_runtime',
      details: { modelId: 'model-a', stepId: 's-browse', slot: 'llm' },
    });
    expect(issueSandboxProxyToken).not.toHaveBeenCalled();
    expect(dispatchSkillJob).not.toHaveBeenCalled();
  });

  it('uses the frozen model and thinking params even after workspace defaults change', async () => {
    resetStepModelIndexCache();
    const invokeFastNode = vi.fn(async () => ({
      outputText: 'ok',
      usage: { promptTokens: 1, completionTokens: 1, modelCalls: 1 },
    }));
    const deps = {
      config: { actorId: 'operator', skillsRoot: '/nonexistent-skills' },
      db: dbWithSnapshot(snapshotFor('s-summarise', { defaultLlm: 'model-b' })),
      catalog: createCatalog(fixtureModels(), { defaults: { llm: 'model-b' } }),
      llmGateway: { invokeFastNode },
      storage: { putObject: async () => 'sl://local/x' },
    } as unknown as Dependencies;
    const step = fastStep();
    step.models = { llm: { modelId: 'model-a', source: 'user_selected' } };

    const outcome = await executeFastStep(deps, context(step, 'run-frozen-defaults-moved'));
    expect(outcome.status).toBe('succeeded');
    expect(invokeFastNode).toHaveBeenCalledWith(
      expect.objectContaining({
        modelRef: 'model-a',
        profile: 'agent',
        reasoningEffort: 'high',
        temperature: 0.2,
        modelInfo: expect.objectContaining({
          stepLabel: '总结卖点',
          providerName: '渠道 A',
          displayName: '强力模型',
        }),
      }),
    );
  });
});

function sseResponse(text: string): Response {
  const encoder = new TextEncoder();
  const body = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}`,
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })}`,
    'data: [DONE]',
    '',
  ].join('\n\n');
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function gatewayWith(
  catalog: ReturnType<typeof createCatalog>,
  fetchImpl: typeof fetch,
): SelfhostLlmGateway {
  return createSelfhostLlmGateway({
    llm: {
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'env-should-not-be-used',
      defaultModel: 'wire-env',
      imageModel: 'wire-image',
    },
    resolution: catalog,
    resolveSecret: (ref) => catalog.resolveSecret(ref),
    signingSecret: SIGNING_SECRET,
    proxyTokenTtlSec: 600,
    retryDelayMs: 0,
    fetchImpl,
  });
}

describe('llm gateway frozen model runtime errors (Issue #64)', () => {
  it('returns an explicit SSE model_unavailable_at_runtime frame for a deleted claimed model', async () => {
    const models = fixtureModels().filter((model) => model.id !== 'model-a');
    const catalog = createCatalog(models);
    const fetchImpl = vi.fn(async () => sseResponse('should not run'));
    const gateway = gatewayWith(catalog, fetchImpl as unknown as typeof fetch);
    const token = await gateway.issueSandboxProxyToken({
      actorId: 'operator',
      runId: 'run-gateway-missing',
      nodeId: 's-browse',
      attempt: 1,
      budget: {},
      modelId: 'model-a',
      stepLabel: '研究竞品',
      providerName: '渠道 A',
      displayName: '强力模型',
      protocol: 'openai',
    });

    const response = await gateway.handleProxyRequest(
      new Request('http://control/api/llm/proxy', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('model_unavailable_at_runtime');
    expect(body).toContain('研究竞品');
    expect(body).toContain('渠道 A');
    expect(body).toContain('强力模型');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('throws model_unavailable_at_runtime for an explicit fast-node reference instead of the env default', async () => {
    const catalog = createCatalog(fixtureModels());
    const fetchImpl = vi.fn(async () => sseResponse('should not run'));
    const gateway = gatewayWith(catalog, fetchImpl as unknown as typeof fetch);

    await expect(
      gateway.invokeFastNode({
        actorId: 'operator',
        modelRef: 'deleted-model-id',
        messages: [{ role: 'user', content: 'hi' }],
        budget: {},
        onDelta: async () => {},
        modelInfo: {
          stepId: 's-summarise',
          stepLabel: '总结卖点',
          providerName: '渠道 A',
          displayName: '强力模型',
        },
      }),
    ).rejects.toMatchObject({
      code: 'model_unavailable_at_runtime',
      details: { modelId: 'deleted-model-id', stepId: 's-summarise', slot: 'llm' },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fails an image call explicitly when its frozen image model was deleted mid-run', async () => {
    const models = fixtureModels().filter((model) => model.id !== 'model-image');
    const catalog = createCatalog(models);
    const fetchImpl = vi.fn(async () => sseResponse('should not run'));
    const gateway = gatewayWith(catalog, fetchImpl as unknown as typeof fetch);
    const token = await gateway.issueSandboxProxyToken({
      actorId: 'operator',
      runId: 'run-gateway-image-missing',
      nodeId: 's-browse',
      attempt: 1,
      budget: {},
      modelId: 'model-a',
      imageModelId: 'model-image',
      stepLabel: '生图步骤',
      imageProviderName: '渠道 A',
      imageDisplayName: '生图模型',
      imageProtocol: 'openai',
    });

    const response = await gateway.handleImageRequest(
      new Request('http://control/api/llm/images', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: '画一张海报' }),
      }),
    );
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error?: { message?: string } };
    expect(body.error?.message).toContain('model_unavailable_at_runtime');
    expect(body.error?.message).toContain('生图步骤');
    expect(body.error?.message).toContain('渠道 A');
    expect(body.error?.message).toContain('生图模型');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keeps the source=env catalogue fallback when the workspace has no DB model config', async () => {
    const envCatalog = createEnvModelCatalog({
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'env-key',
      model: 'env/llm-model',
      imageModel: 'env/image-model',
    });
    const fetchImpl = vi.fn(async () => sseResponse('from env'));
    const gateway = createSelfhostLlmGateway({
      llm: {
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: 'env-key',
        defaultModel: 'env/llm-model',
        imageModel: 'env/image-model',
      },
      resolution: envCatalog,
      resolveSecret: (ref) => envCatalog.resolveSecret(ref),
      signingSecret: SIGNING_SECRET,
      proxyTokenTtlSec: 600,
      retryDelayMs: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const result = await gateway.invokeFastNode({
      actorId: 'operator',
      modelRef: 'env:llm',
      messages: [{ role: 'user', content: 'hi' }],
      budget: {},
      onDelta: async () => {},
    });
    expect(result.outputText).toBe('from env');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
