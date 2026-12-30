import { describe, expect, it } from 'vitest';
import type {
  BlackboardSnapshot,
  GraphIR,
  ModelView,
  ProviderView,
  RunModelCatalog,
  SecretVaultPort,
  WorkflowExportV2,
} from '@secondloop/core';
import { evaluateModelPreflight } from '@secondloop/core';
import type { WorkflowRow } from '@secondloop/db';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';

/**
 * T3-D: credential-free workflow export (formatVersion 2) and cross-environment import/remap.
 *
 * These drive the real HTTP routes against a scripted model catalogue and in-memory workflow /
 * draft stores. The catalogue mirrors the provider/model centre's `ModelView`/`ProviderView`
 * projections (which carry a `baseUrl` on the provider) so the zero-credential assertion runs
 * against a catalogue that actually *has* a private channel endpoint in memory.
 */

const DEMO_CREDENTIAL = ['demo','credential','42'].join('');

const CAPABILITIES = {
  vision: 'unknown' as const,
  toolCall: true,
  reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] as ('none' | 'low' | 'medium' | 'high')[] },
  inputModalities: ['text' as const],
  outputModalities: ['text' as const],
};

function providerView(overrides: Partial<ProviderView> = {}): ProviderView {
  return {
    id: 'p-custom',
    name: '中转站 A',
    protocol: 'openai',
    baseUrl: 'https://private-relay.example/v1',
    hasApiKey: true,
    enabled: true,
    sortOrder: 0,
    source: 'db',
    modelCounts: { llm: 1, image: 1, tts: 0, asr: 0, video: 0 },
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function modelView(overrides: Partial<ModelView> = {}): ModelView {
  return {
    id: 'model-custom',
    providerId: 'p-custom',
    providerName: '中转站 A',
    modelKey: 'claude-sonnet',
    displayName: 'Claude Sonnet',
    kind: 'llm',
    protocol: 'openai',
    protocolInherited: true,
    capabilities: {
      ...CAPABILITIES,
      vision: 'true',
      contextWindow: 200000,
      inputModalities: ['text', 'image'],
    },
    defaults: {},
    visionState: 'true',
    enabled: true,
    sortOrder: 0,
    source: 'db',
    ...overrides,
  };
}

function imageModel(overrides: Partial<ModelView> = {}): ModelView {
  return modelView({
    id: 'model-img',
    modelKey: 'dall-e-3',
    displayName: 'DALL·E 3',
    kind: 'image',
    capabilities: {
      vision: 'unknown',
      toolCall: false,
      reasoning: { supported: false, tiers: [] },
      inputModalities: ['text'],
      outputModalities: ['image'],
    },
    visionState: 'unknown',
    ...overrides,
  });
}

function blackboardFixture(): BlackboardSnapshot {
  return {
    version: 2,
    contentHash: '',
    entries: { topic: '冷萃咖啡' },
    assetUris: { cover: 'sl://local/uploads/private-cover.png' },
    params: [
      { key: 'topic', secret: false },
      { key: 'apiToken', secret: true },
    ],
    secretRefs: { apiToken: { vaultId: 'vault-secret-id', version: 3, filled: true } },
    assets: [],
  };
}

function sampleGraph(graphId = 'graph-source'): GraphIR {
  return {
    graphId,
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'brief',
        nodeType: 'artifact',
        label: '选题',
        dataType: { media: 'markdown', cardinality: 'single' },
        sourceInput: { value: '冷萃咖啡' },
      },
      {
        id: 'write',
        nodeType: 'step',
        label: '写文案',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: { mode: 'inline_prompt', prompt: '把简报写成文案' },
        inputs: [
          {
            slot: 'brief',
            label: 'Brief',
            required: true,
            dataType: { media: 'markdown', cardinality: 'single' },
          },
        ],
        outputs: [
          {
            slot: 'note',
            label: 'Note',
            required: true,
            dataType: { media: 'json', cardinality: 'single' },
          },
        ],
        config: {
          targetTopic: '冷萃咖啡',
          ['base' + 'Url']: 'https://private-relay.example/v1',
          ['api' + 'Key']: DEMO_CREDENTIAL,
        },
        models: {
          llm: { modelId: 'model-custom', source: 'user_selected', reasoningEffort: 'high' },
          image: { modelId: 'model-img', source: 'user_selected' },
        },
        budget: { maxTokens: 8192 },
      },
      {
        id: 'note',
        nodeType: 'artifact',
        label: '文案',
        dataType: { media: 'json', cardinality: 'single' },
      },
    ],
    edges: [
      {
        id: 'edge-brief-write',
        source: 'brief',
        target: 'write',
        direction: 'artifact_to_step',
        slot: 'brief',
        kind: 'data',
      },
      {
        id: 'edge-write-note',
        source: 'write',
        target: 'note',
        direction: 'step_to_artifact',
        slot: 'note',
        kind: 'data',
      },
    ],
  };
}

function row(graphId: string, name: string): WorkflowRow {
  const now = new Date('2026-01-01T00:00:00Z');
  return {
    workspaceId: 'ws-test',
    graphId,
    name,
    createdAt: now,
    updatedAt: now,
    nodeCount: 1,
  } as WorkflowRow;
}

interface HarnessInit {
  models?: ModelView[];
  providers?: ProviderView[];
  secretVault?: SecretVaultPort;
  workflows?: Array<{
    graphId: string;
    name: string;
    graph: GraphIR;
    blackboard?: BlackboardSnapshot;
    positions?: Record<string, { x: number; y: number }>;
  }>;
}

function harness(init: HarnessInit = {}) {
  const store: WorkflowRow[] = [];
  const drafts = new Map<
    string,
    {
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      positions: Record<string, { x: number; y: number }>;
      revision: number;
    }
  >();
  const saved: Array<{
    graphId: string;
    graph: GraphIR;
    blackboard: BlackboardSnapshot;
    positions: Record<string, { x: number; y: number }>;
  }> = [];

  for (const workflow of init.workflows ?? []) {
    store.push(row(workflow.graphId, workflow.name));
    drafts.set(workflow.graphId, {
      graph: workflow.graph,
      blackboard: workflow.blackboard ?? {
        version: 1,
        contentHash: '',
        entries: {},
        assetUris: {},
      },
      positions: workflow.positions ?? {},
      revision: 1,
    });
  }

  const deps = {
    config: {
      workspaceId: 'ws-test',
      signingSecret: 'secret',
      skillsRoot: '/tmp/no-skills',
      actorId: 'operator',
      llm: { baseUrl: '', apiKey: '', defaultModel: '' },
      imageModel: '',
    },
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
    catalog: {
      listModels: async () => init.models ?? [],
      listProviders: async () => init.providers ?? [],
    },
    workflows: {
      async list() {
        return store;
      },
      async latest() {
        return store[0] ?? null;
      },
      async get(_workspaceId: string, graphId: string) {
        return store.find((row) => row.graphId === graphId) ?? null;
      },
      async create(params: { graphId: string; name: string }) {
        store.unshift(row(params.graphId, params.name));
      },
      async rename(_workspaceId: string, graphId: string, name: string) {
        const existing = store.find((candidate) => candidate.graphId === graphId);
        if (existing !== undefined) existing.name = name;
      },
      async remove(_workspaceId: string, graphId: string) {
        const index = store.findIndex((candidate) => candidate.graphId === graphId);
        if (index >= 0) store.splice(index, 1);
      },
    },
    workbench: {
      async load(_workspaceId: string, graphId: string) {
        return drafts.get(graphId) ?? null;
      },
      async save(params: {
        graphId: string;
        graph: GraphIR;
        blackboard: BlackboardSnapshot;
        positions: Record<string, { x: number; y: number }>;
      }) {
        drafts.set(params.graphId, {
          graph: params.graph,
          blackboard: params.blackboard,
          positions: params.positions,
          revision: 1,
        });
        saved.push({
          graphId: params.graphId,
          graph: params.graph,
          blackboard: params.blackboard,
          positions: params.positions,
        });
        return { ok: true, revision: 1, canUndo: false, canRedo: false };
      },
    },
    db: {
      select: () => ({
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve([] as unknown[]), {
              limit: async () => [] as unknown[],
            }),
        }),
      }),
    },
    ...(init.secretVault === undefined ? {} : { secretVault: init.secretVault }),
    durableRunner: { runner: { sendHumanSignal: async () => {} } },
    sandbox: { abortJob: async () => {}, killJob: async () => {} },
    repository: { getActiveJobId: async () => null },
  } as unknown as Dependencies;

  return { app: createApiRoutes(deps), store, drafts, saved };
}

function call(method: string, path: string, body?: unknown): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function exportWorkflow(app: ReturnType<typeof harness>['app']): Promise<WorkflowExportV2> {
  const response = await app.request(call('GET', '/workflows/graph-source/export'));
  expect(response.status).toBe(200);
  return (await response.json()) as WorkflowExportV2;
}

function toCatalogEntries(models: readonly ModelView[]) {
  return models.map((model) => ({
    modelId: model.id,
    modelKey: model.modelKey,
    displayName: model.displayName,
    kind: model.kind,
    providerId: model.providerId,
    providerName: model.providerName,
    protocol: model.protocol,
    enabled: model.enabled,
    providerEnabled: true,
    capabilities: model.capabilities,
    visionState: model.visionState,
    defaults: model.defaults,
  }));
}

describe('GET /workflows/:graphId/export (formatVersion 2)', () => {
  it('exports model requirements only and leaks no apiKey/baseUrl/private endpoint', async () => {
    const { app } = harness({
      models: [modelView(), imageModel()],
      providers: [providerView()],
      workflows: [
        {
          graphId: 'graph-source',
          name: '自定义流程',
          graph: sampleGraph(),
          blackboard: blackboardFixture(),
          positions: { write: { x: 10, y: 20 } },
        },
      ],
    });

    const response = await app.request(call('GET', '/workflows/graph-source/export'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toContain('attachment');
    const document = (await response.json()) as WorkflowExportV2;
    const raw = JSON.stringify(document);

    expect(document.formatVersion).toBe(2);
    expect(document.name).toBe('自定义流程');
    // Zero credentials / private endpoints, both by key and by literal value.
    expect(raw).not.toContain('apiKey');
    expect(raw).not.toContain('baseUrl');
    expect(raw).not.toContain('https://private-relay.example/v1');
    expect(raw).not.toContain(DEMO_CREDENTIAL);
    expect(raw).not.toContain('apiToken');
    expect(raw).not.toContain('vault-secret-id');
    expect(raw).not.toContain('sl://local/uploads/private-cover.png');
    expect(raw).not.toContain('中转站 A');

    // The exported step carries no model ids/bindings; only the portable requirement remains.
    const step = document.graph.nodes.find((node) => node.id === 'write');
    expect(step).toBeDefined();
    expect('models' in (step as object)).toBe(false);
    expect((step as { config?: Record<string, unknown> }).config).toEqual({
      targetTopic: '冷萃咖啡',
    });

    const requirements = document.modelRequirements?.['write'];
    expect(requirements?.llm).toEqual({
      kind: 'llm',
      modelKey: 'claude-sonnet',
      displayName: 'Claude Sonnet',
      capabilities: {
        contextWindow: 200000,
        vision: 'true',
        inputModalities: ['text', 'image'],
      },
    });
    expect(requirements?.image).toEqual({
      kind: 'image',
      modelKey: 'dall-e-3',
      displayName: 'DALL·E 3',
      capabilities: { vision: 'unknown', inputModalities: ['text'] },
    });
    expect(Object.keys(requirements?.llm ?? {}).sort()).toEqual([
      'capabilities',
      'displayName',
      'kind',
      'modelKey',
    ]);

    // Shared settings survive without secret pointers or private asset addresses.
    expect(document.blackboard?.entries).toEqual({ topic: '冷萃咖啡' });
    expect(document.blackboard?.secretRefs).toEqual({});
    expect(document.blackboard?.assetUris).toEqual({});
  });
});

describe('POST /workflows/import (v2)', () => {
  it('round-trips a v2 export, auto-matching enabled local models by kind + modelKey', async () => {
    const source = harness({
      models: [modelView(), imageModel()],
      providers: [providerView()],
      workflows: [
        {
          graphId: 'graph-source',
          name: '自定义流程',
          graph: sampleGraph(),
          blackboard: blackboardFixture(),
          positions: { write: { x: 10, y: 20 } },
        },
      ],
    });
    const document = await exportWorkflow(source.app);

    const target = harness({
      models: [modelView(), imageModel()],
      providers: [providerView()],
    });
    const response = await target.app.request(
      call('POST', '/workflows/import', { export: document }),
    );
    expect(response.status).toBe(201);
    const result = (await response.json()) as {
      graphId: string;
      name: string;
      matched: Array<{ stepId: string; slot: string; kind: string; modelKey: string; modelId: string }>;
      unmapped: unknown[];
    };
    expect(result.name).toBe('自定义流程');
    expect(result.graphId).not.toBe('graph-source');
    expect(result.unmapped).toEqual([]);
    expect(result.matched).toEqual([
      {
        stepId: 'write',
        slot: 'llm',
        kind: 'llm',
        modelKey: 'claude-sonnet',
        modelId: 'model-custom',
        displayName: 'Claude Sonnet',
      },
      {
        stepId: 'write',
        slot: 'image',
        kind: 'image',
        modelKey: 'dall-e-3',
        modelId: 'model-img',
        displayName: 'DALL·E 3',
      },
    ]);

    const savedDraft = target.saved[0];
    expect(savedDraft?.graphId).toBe(result.graphId);
    expect(savedDraft?.graph.graphId).toBe(result.graphId);
    const importedStep = savedDraft?.graph.nodes.find((node) => node.id === 'write') as {
      models?: Record<string, { modelId: string; source: string }>;
    };
    expect(importedStep.models?.llm).toEqual({ modelId: 'model-custom', source: 'user_selected' });
    expect(importedStep.models?.image).toEqual({ modelId: 'model-img', source: 'user_selected' });
    expect(savedDraft?.blackboard.entries).toEqual({ topic: '冷萃咖啡' });
    expect(savedDraft?.positions).toEqual({ write: { x: 10, y: 20 } });

    // The imported draft passes the T3-B model readiness check unchanged.
    const catalog: RunModelCatalog = {
      models: toCatalogEntries([modelView(), imageModel()]),
      defaults: { llm: 'model-custom', image: 'model-img' },
    };
    const report = evaluateModelPreflight({
      graph: savedDraft!.graph,
      catalog,
      readySet: [
        { ref: 'model-custom', ok: true },
        { ref: 'model-img', ok: true },
      ],
    });
    expect(report.resolved.ok).toBe(true);
    expect(report.affectedSteps).toEqual([]);
    expect(report.blocks).toEqual([]);
  });

  it('reports missing models as unmapped and lets remap bind or fall back to the default', async () => {
    const source = harness({
      models: [modelView(), imageModel()],
      providers: [providerView()],
      workflows: [
        {
          graphId: 'graph-source',
          name: '自定义流程',
          graph: sampleGraph(),
          blackboard: blackboardFixture(),
        },
      ],
    });
    const document = await exportWorkflow(source.app);

    const localModels = [
      modelView({
        id: 'local-llm',
        providerId: 'p-local',
        providerName: '本地渠道',
        modelKey: 'local-chat',
        displayName: '本地语言模型',
        capabilities: CAPABILITIES,
        visionState: 'unknown',
      }),
      imageModel({
        id: 'local-img',
        providerId: 'p-local',
        providerName: '本地渠道',
        modelKey: 'local-paint',
        displayName: '本地生图模型',
      }),
    ];
    const localProvider = providerView({
      id: 'p-local',
      name: '本地渠道',
      baseUrl: 'https://local.example/v1',
    });

    const target = harness({ models: localModels, providers: [localProvider] });

    // First call is a dry run: both requirements are reported as unmapped, and nothing is
    // persisted — the old "first import still creates a broken workflow" behaviour is gone.
    const first = await target.app.request(
      call('POST', '/workflows/import', { export: document, dryRun: true }),
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      dryRun?: boolean;
      graphId: string;
      matched: unknown[];
      unmapped: Array<{
        stepId: string;
        slot: string;
        requirement: { kind: string; modelKey: string; displayName: string };
        reason: string;
      }>;
    };
    expect(firstBody.dryRun).toBe(true);
    expect(firstBody.matched).toEqual([]);
    expect(firstBody.unmapped).toHaveLength(2);
    expect(firstBody.unmapped[0]).toMatchObject({
      stepId: 'write',
      slot: 'llm',
      requirement: { kind: 'llm', modelKey: 'claude-sonnet', displayName: 'Claude Sonnet' },
    });
    expect(firstBody.unmapped[1]).toMatchObject({
      stepId: 'write',
      slot: 'image',
      requirement: { kind: 'image', modelKey: 'dall-e-3', displayName: 'DALL·E 3' },
    });
    expect(firstBody.unmapped[0]?.reason).toContain('claude-sonnet');
    // A dry run creates no workflow and writes no draft.
    expect(target.store).toHaveLength(0);
    expect(target.saved).toHaveLength(0);

    // Second call is the real import, remapping the missing llm to a local model and sending
    // the image slot back to the workspace default (`null`). It creates exactly one workflow.
    const second = await target.app.request(
      call('POST', '/workflows/import', {
        export: document,
        remap: {
          write: { slot: 'llm', modelId: 'local-llm' },
          'write:image': { slot: 'image', modelId: null },
        },
      }),
    );
    expect(second.status).toBe(201);
    expect(target.store).toHaveLength(1);
    const secondBody = (await second.json()) as {
      graphId: string;
      matched: Array<{
        stepId: string;
        slot: string;
        kind: string;
        modelKey: string;
        modelId: string;
        displayName?: string;
      }>;
      unmapped: unknown[];
    };
    expect(secondBody.unmapped).toEqual([]);
    expect(secondBody.matched).toEqual([
      {
        stepId: 'write',
        slot: 'llm',
        kind: 'llm',
        modelKey: 'claude-sonnet',
        modelId: 'local-llm',
        displayName: '本地语言模型',
      },
    ]);
    const secondDraft = target.saved[0];
    const secondStep = secondDraft?.graph.nodes.find((node) => node.id === 'write') as {
      models?: Record<string, { modelId: string; source: string }>;
    };
    expect(secondStep.models?.llm).toEqual({ modelId: 'local-llm', source: 'user_selected' });
    expect(secondStep.models?.image).toBeUndefined();

    // After remapping, the draft is ready under the T3-B check: llm bound locally and the
    // image slot resolved through the workspace default.
    const catalog: RunModelCatalog = {
      models: toCatalogEntries(localModels),
      defaults: { llm: 'local-llm', image: 'local-img' },
      imageStepIds: ['write'],
    };
    const report = evaluateModelPreflight({
      graph: secondDraft!.graph,
      catalog,
      readySet: [
        { ref: 'local-llm', ok: true },
        { ref: 'local-img', ok: true },
      ],
    });
    expect(report.resolved.ok).toBe(true);
    expect(report.affectedSteps).toEqual([]);
  });

  it('treats an explicit null remap as follow-default even when an auto-match exists', async () => {
    const source = harness({
      models: [modelView(), imageModel()],
      providers: [providerView()],
      workflows: [
        {
          graphId: 'graph-source',
          name: '自定义流程',
          graph: sampleGraph(),
        },
      ],
    });
    const document = await exportWorkflow(source.app);
    const target = harness({
      models: [modelView(), imageModel()],
      providers: [providerView()],
    });

    const response = await target.app.request(
      call('POST', '/workflows/import', {
        export: document,
        remap: { write: { slot: 'llm', modelId: null } },
      }),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { matched: unknown[]; unmapped: unknown[] };
    // image still auto-matches; llm follows the default.
    expect(body.matched).toHaveLength(1);
    expect(body.unmapped).toEqual([]);
    const step = target.saved[0]?.graph.nodes.find((node) => node.id === 'write') as {
      models?: Record<string, { modelId: string }>;
    };
    expect(step.models?.llm).toBeUndefined();
    expect(step.models?.image?.modelId).toBe('model-img');
  });

  it('dryRun creates nothing while a real import creates exactly one workflow', async () => {
    const source = harness({
      models: [modelView(), imageModel()],
      providers: [providerView()],
      workflows: [
        {
          graphId: 'graph-source',
          name: '自定义流程',
          graph: sampleGraph(),
        },
      ],
    });
    const document = await exportWorkflow(source.app);
    const target = harness({ models: [modelView(), imageModel()], providers: [providerView()] });

    const dry = await target.app.request(
      call('POST', '/workflows/import', { export: document, dryRun: true }),
    );
    expect(dry.status).toBe(200);
    const dryBody = (await dry.json()) as {
      dryRun?: boolean;
      matched: unknown[];
      unmapped: unknown[];
      graphId: string;
    };
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.matched).toHaveLength(2);
    expect(dryBody.unmapped).toEqual([]);
    expect(target.store).toHaveLength(0);
    expect(target.saved).toHaveLength(0);

    const real = await target.app.request(
      call('POST', '/workflows/import', { export: document }),
    );
    expect(real.status).toBe(201);
    expect(target.store).toHaveLength(1);
    expect(target.saved).toHaveLength(1);
  });

  it('rejects an import body over 4MB with a 413 and creates nothing', async () => {
    const target = harness();
    const huge = 'x'.repeat(4 * 1024 * 1024 + 1);
    const response = await target.app.request(
      call('POST', '/workflows/import', { export: huge }),
    );
    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('4MB');
    expect(target.store).toHaveLength(0);
    expect(target.saved).toHaveLength(0);
  });

  it('rejects an illegal remap (missing / kind mismatch / disabled) with 422 and creates nothing', async () => {
    const source = harness({
      models: [modelView(), imageModel()],
      providers: [providerView()],
      workflows: [
        {
          graphId: 'graph-source',
          name: '自定义流程',
          graph: sampleGraph(),
        },
      ],
    });
    const document = await exportWorkflow(source.app);

    const target = harness({
      models: [
        modelView(),
        imageModel(),
        modelView({
          id: 'disabled-llm',
          modelKey: 'old-llm',
          displayName: '停用模型',
          enabled: false,
        }),
      ],
      providers: [providerView()],
    });

    const cases = [
      { remap: { write: { slot: 'llm', modelId: 'ghost-model' } } },
      // image model bound to the llm slot -> kind mismatch.
      { remap: { write: { slot: 'llm', modelId: 'model-img' } } },
      { remap: { write: { slot: 'llm', modelId: 'disabled-llm' } } },
      // A dry run validates the remap identically: an illegal one is still 422.
      { remap: { write: { slot: 'llm', modelId: 'ghost-model' } }, dryRun: true },
    ];
    for (const entry of cases) {
      const response = await target.app.request(
        call('POST', '/workflows/import', {
          export: document,
          remap: entry.remap,
          ...('dryRun' in entry && entry.dryRun === true ? { dryRun: true } : {}),
        }),
      );
      expect(response.status).toBe(422);
      const body = (await response.json()) as { code: string; error: string };
      expect(body.code).toBe('invalid_remap');
      expect(body.error).not.toBe('');
    }
    expect(target.store).toHaveLength(0);
    expect(target.saved).toHaveLength(0);
  });
});

describe('POST /workflows/import (formatVersion 1 compatibility)', () => {
  it('imports a legacy v1 document unchanged with no model matching', async () => {
    const legacyGraph = sampleGraph('legacy-graph');
    const legacyStep = legacyGraph.nodes.find((node) => node.id === 'write') as unknown as Record<
      string,
      unknown
    >;
    delete legacyStep['models'];
    legacyStep['config'] = { targetTopic: '旧版内容' };
    const legacyDocument = {
      formatVersion: 1,
      name: '旧版流程',
      graph: legacyGraph,
      blackboard: {
        version: 1,
        contentHash: '',
        entries: { topic: '旧版内容' },
        assetUris: {},
      },
    };

    const target = harness({ models: [], providers: [] });
    const response = await target.app.request(
      call('POST', '/workflows/import', { export: legacyDocument }),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      graphId: string;
      name: string;
      matched: unknown[];
      unmapped: unknown[];
    };
    expect(body.name).toBe('旧版流程');
    expect(body.matched).toEqual([]);
    expect(body.unmapped).toEqual([]);
    expect(body.graphId).not.toBe('legacy-graph');

    const imported = target.saved[0]?.graph;
    expect(imported?.graphId).toBe(body.graphId);
    const importedStep = imported?.nodes.find((node) => node.id === 'write') as unknown as Record<
      string,
      unknown
    >;
    expect(importedStep['config']).toEqual({ targetTopic: '旧版内容' });
    expect(importedStep['models']).toBeUndefined();
    expect(imported?.nodes.map((node) => node.id)).toEqual(legacyGraph.nodes.map((node) => node.id));
    expect(imported?.edges).toEqual(legacyGraph.edges);
    expect(target.saved[0]?.blackboard.entries).toEqual({ topic: '旧版内容' });
  });

  it('rejects an unknown format version and an empty payload with 400', async () => {
    const target = harness();
    expect(
      (
        await target.app.request(
          call('POST', '/workflows/import', {
            export: { formatVersion: 3, name: 'x', graph: sampleGraph() },
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await target.app.request(call('POST', '/workflows/import', { export: null }))).status,
    ).toBe(400);
    expect(target.saved).toHaveLength(0);
  });
});


describe('workflow export/import round-trip preserves itemExecutionMode (Issue #157)', () => {
  it('keeps serial on the step through export and import', async () => {
    const graph = sampleGraph();
    graph.nodes = graph.nodes.map((node) =>
      node.nodeType === 'step' && node.id === 'write'
        ? { ...node, itemExecutionMode: 'serial' as const }
        : node,
    );
    const source = harness({
      models: [modelView(), imageModel()],
      providers: [providerView()],
      workflows: [
        {
          graphId: 'graph-source',
          name: '串行流程',
          graph,
          blackboard: blackboardFixture(),
        },
      ],
    });
    const document = await exportWorkflow(source.app);
    const exportedStep = document.graph.nodes.find((node) => node.id === 'write') as {
      itemExecutionMode?: string;
    };
    expect(exportedStep.itemExecutionMode).toBe('serial');

    const target = harness({ models: [modelView(), imageModel()], providers: [providerView()] });
    const response = await target.app.request(
      call('POST', '/workflows/import', { export: document }),
    );
    expect(response.status).toBe(201);
    const importedStep = target.saved[0]?.graph.nodes.find((node) => node.id === 'write') as {
      itemExecutionMode?: string;
    };
    expect(importedStep?.itemExecutionMode).toBe('serial');
  });
});


describe('POST /workflows/import safety gates parity (Issue #203)', () => {
  function cleanGraph(): GraphIR {
    const graph = sampleGraph('g-import');
    const step = graph.nodes.find((node) => node.id === 'write') as unknown as Record<
      string,
      unknown
    >;
    step['config'] = { targetTopic: '测试' };
    delete step['models'];
    return graph;
  }

  function importDoc(
    graph: GraphIR = cleanGraph(),
    blackboard: BlackboardSnapshot = {
      version: 2,
      contentHash: '',
      entries: {},
      assetUris: {},
      params: [],
      secretRefs: {},
      assets: [],
    },
  ): WorkflowExportV2 {
    return {
      formatVersion: 2,
      name: '迁移导入',
      graph,
      blackboard,
      positions: {},
    };
  }

  function writeStep(graph: GraphIR): Record<string, unknown> {
    return graph.nodes.find((node) => node.id === 'write') as unknown as Record<string, unknown>;
  }

  it('lets a legal v2 document dry-run with diagnostics and write nothing', async () => {
    const target = harness();
    const response = await target.app.request(
      call('POST', '/workflows/import', { export: importDoc(), dryRun: true }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { dryRun?: boolean; diagnostics?: unknown[] };
    expect(body.dryRun).toBe(true);
    expect(Array.isArray(body.diagnostics)).toBe(true);
    expect(target.store).toHaveLength(0);
    expect(target.saved).toHaveLength(0);
  });

  it('rejects an invalid graph before any write', async () => {
    const graph = cleanGraph();
    graph.edges.push({
      id: 'dangling',
      source: 'write',
      target: 'missing-node',
      direction: 'step_to_artifact',
      slot: 'note',
      kind: 'data',
    });
    const target = harness();
    const response = await target.app.request(call('POST', '/workflows/import', { export: importDoc(graph) }));
    expect(response.status).toBe(400);
    expect(target.store).toHaveLength(0);
    expect(target.saved).toHaveLength(0);
  });

  it('rejects a .sh variant script through the shared static gate', async () => {
    const graph = cleanGraph();
    const step = writeStep(graph);
    step['kind'] = 'skill';
    delete step['lightSpec'];
    step['skillRef'] = {
      skillId: 'write-skill',
      skillVersion: '1.0.0',
      variant: { skillMarkdown: '# Write', scripts: { 'run.sh': 'echo hi' } },
    };
    const target = harness();
    const response = await target.app.request(call('POST', '/workflows/import', { export: importDoc(graph) }));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('不合规脚本');
    expect(target.saved).toHaveLength(0);
  });

  it('rejects hardcoded credential literals in a script or config', async () => {
    const scriptGraph = cleanGraph();
    const scriptStep = writeStep(scriptGraph);
    scriptStep['kind'] = 'skill';
    delete scriptStep['lightSpec'];
    scriptStep['skillRef'] = {
      skillId: 'write-skill',
      skillVersion: '1.0.0',
      variant: {
        skillMarkdown: '# Write',
        scripts: { 'run.mjs': "const header = 'Bearer ABCDEFGHIJKLMNOPQRSTUVWX012345';" },
      },
    };
    const scriptTarget = harness();
    const scriptResponse = await scriptTarget.app.request(
      call('POST', '/workflows/import', { export: importDoc(scriptGraph) }),
    );
    expect(scriptResponse.status).toBe(400);
    expect(scriptTarget.saved).toHaveLength(0);

    const configGraph = cleanGraph();
    (writeStep(configGraph)['config'] as Record<string, unknown>)['apiKey'] = 'sk-hardcoded';
    const configTarget = harness();
    const configResponse = await configTarget.app.request(
      call('POST', '/workflows/import', { export: importDoc(configGraph) }),
    );
    expect(configResponse.status).toBe(400);
    expect(configTarget.saved).toHaveLength(0);
  });

  it.each([
    ['cookies', { cookies: 'sid=abc' }],
    ['loginState', { loginState: { token: 'x' } }],
    ['process.env', { 'process.env': { HOME: '/Users/x' } }],
  ])('rejects forbidden agent payload key %s', async (_label, extraConfig) => {
    const graph = cleanGraph();
    Object.assign(writeStep(graph)['config'] as Record<string, unknown>, extraConfig);
    const target = harness();
    const response = await target.app.request(call('POST', '/workflows/import', { export: importDoc(graph) }));
    expect(response.status).toBe(400);
    expect(target.saved).toHaveLength(0);
  });

  it('rejects device.* browser profile bindings unconditionally', async () => {
    const graph = cleanGraph();
    (writeStep(graph)['config'] as Record<string, unknown>)['browserProfileKey'] =
      'device.douyin.trust-state';
    const target = harness();
    const response = await target.app.request(call('POST', '/workflows/import', { export: importDoc(graph) }));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('device.');
    expect(target.saved).toHaveLength(0);
  });

  it('rejects malformed envBindings via the step config contract', async () => {
    const graph = cleanGraph();
    (writeStep(graph)['config'] as Record<string, unknown>)['envBindings'] = {
      API_KEY: { kind: 'not-a-kind', ref: '' },
    };
    const target = harness();
    const response = await target.app.request(call('POST', '/workflows/import', { export: importDoc(graph) }));
    expect(response.status).toBe(400);
    expect(target.saved).toHaveLength(0);
  });

  it('rejects arbitrary secretRefs not verified in the workspace vault, including dryRun', async () => {
    const target = harness();
    const graph = cleanGraph();
    const document = importDoc(graph, {
      version: 2,
      contentHash: '',
      entries: {},
      assetUris: {},
      params: [{ key: 'STOLEN_SECRET', secret: true }],
      secretRefs: {
        STOLEN_SECRET: { vaultId: 'vault-not-here', version: 1, filled: true },
      },
      assets: [],
    });
    for (const dryRun of [false, true]) {
      const response = await target.app.request(
        call('POST', '/workflows/import', { export: document, dryRun }),
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toContain('STOLEN_SECRET');
    }
    expect(target.store).toHaveLength(0);
    expect(target.drafts.size).toBe(0);
    expect(target.saved).toHaveLength(0);
  });
});


describe('POST /workflows/import graph shape and vault verification (Issue #203 review fixes)', () => {
  function baseGraph(): GraphIR {
    const graph = sampleGraph('g-shape');
    const step = graph.nodes.find((node) => node.id === 'write') as unknown as Record<
      string,
      unknown
    >;
    step['config'] = { targetTopic: '测试' };
    delete step['models'];
    return graph;
  }

  function documentFor(
    graph: GraphIR,
    blackboard: BlackboardSnapshot = {
      version: 2,
      contentHash: '',
      entries: {},
      assetUris: {},
      params: [],
      secretRefs: {},
      assets: [],
    },
  ): WorkflowExportV2 {
    return {
      formatVersion: 2,
      name: '迁移导入',
      graph,
      blackboard,
      positions: {},
    };
  }

  it.each([
    [
      'missing outputs',
      (graph: GraphIR) => {
        const step = graph.nodes.find((node) => node.id === 'write') as unknown as Record<
          string,
          unknown
        >;
        delete step['outputs'];
      },
    ],
    [
      'inputs not an array',
      (graph: GraphIR) => {
        const step = graph.nodes.find((node) => node.id === 'write') as unknown as Record<
          string,
          unknown
        >;
        step['inputs'] = 'not-an-array';
      },
    ],
    [
      'port is not an object',
      (graph: GraphIR) => {
        const step = graph.nodes.find((node) => node.id === 'write') as unknown as Record<
          string,
          unknown
        >;
        step['outputs'] = [null];
      },
    ],
    [
      'edge is not an object',
      (graph: GraphIR) => {
        (graph.edges as unknown[])[0] = 'not-an-edge';
      },
    ],
  ])('returns 400 (never 500) for malformed graph shape: %s, dryRun and write', async (_label, mutate) => {
    for (const dryRun of [true, false]) {
      const graph = baseGraph();
      mutate(graph);
      const target = harness();
      const response = await target.app.request(
        call('POST', '/workflows/import', { export: documentFor(graph), dryRun }),
      );
      expect(response.status).toBe(400);
      expect(target.store).toHaveLength(0);
      expect(target.drafts.size).toBe(0);
      expect(target.saved).toHaveLength(0);
    }
  });

  it('accepts a registered secretRef when vault.describe confirms it is filled', async () => {
    const describe = async (_workspaceId: string, vaultId: string) =>
      vaultId === 'vault-ok'
        ? { vaultId, version: 2, filled: true }
        : null;
    const target = harness({
      secretVault: { describe } as unknown as SecretVaultPort,
    });
    const document = documentFor(baseGraph(), {
      version: 2,
      contentHash: '',
      entries: {},
      assetUris: {},
      params: [{ key: 'REGISTERED_SECRET', secret: true }],
      secretRefs: {
        REGISTERED_SECRET: { vaultId: 'vault-ok', version: 2, filled: true },
      },
      assets: [],
    });
    const response = await target.app.request(
      call('POST', '/workflows/import', { export: document }),
    );
    expect(response.status).toBe(201);
    expect(target.store).toHaveLength(1);
    expect(target.saved[0]?.blackboard.secretRefs?.REGISTERED_SECRET).toMatchObject({
      vaultId: 'vault-ok',
      version: 2,
      filled: true,
    });
  });

  it('rejects a secretRef when vault.describe returns null, with zero writes', async () => {
    const describe = async () => null;
    const target = harness({
      secretVault: { describe } as unknown as SecretVaultPort,
    });
    const document = documentFor(baseGraph(), {
      version: 2,
      contentHash: '',
      entries: {},
      assetUris: {},
      params: [{ key: 'MISSING_SECRET', secret: true }],
      secretRefs: {
        MISSING_SECRET: { vaultId: 'vault-missing', version: 1, filled: true },
      },
      assets: [],
    });
    const response = await target.app.request(
      call('POST', '/workflows/import', { export: document }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('MISSING_SECRET');
    expect(target.store).toHaveLength(0);
    expect(target.saved).toHaveLength(0);
  });

  it('rejects a secretRef claiming filled:true when vault reports unfilled, with zero writes', async () => {
    const describe = async (_workspaceId: string, vaultId: string) => ({
      vaultId,
      version: 1,
      filled: false,
    });
    const target = harness({
      secretVault: { describe } as unknown as SecretVaultPort,
    });
    const document = documentFor(baseGraph(), {
      version: 2,
      contentHash: '',
      entries: {},
      assetUris: {},
      params: [{ key: 'UNFILLED_SECRET', secret: true }],
      secretRefs: {
        UNFILLED_SECRET: { vaultId: 'vault-unfilled', version: 1, filled: true },
      },
      assets: [],
    });
    const response = await target.app.request(
      call('POST', '/workflows/import', { export: document }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('UNFILLED_SECRET');
    expect(target.store).toHaveLength(0);
    expect(target.saved).toHaveLength(0);
  });
});
