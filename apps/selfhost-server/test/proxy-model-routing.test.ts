import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createSelfhostLlmGateway,
  type SelfhostLlmGateway,
} from '@secondloop/adapters-selfhost';
import type {
  BlackboardSnapshot,
  ModelCapabilities,
  ModelKind,
  ModelResolutionPort,
  ModelTarget,
  NodeExecutionContext,
  ProviderProtocol,
  ReasoningEffort,
  StepNode,
  VisionState,
} from '@secondloop/core';
import type { Dependencies } from '../src/deps.js';
import {
  executeFastStep,
  resetStepModelIndexCache,
  startSandboxStep,
} from '../src/executors.js';

/**
 * Issue #63 T2-A: a step's own model/thinking/temperature binding must reach the *upstream*, on
 * all three runtime paths (fast step, sandbox agentic step, step-internal image generation).
 *
 * Everything here is real except the provider: a loopback `node:http` server records the request
 * line and body the AI SDK actually sends, and the proxy token is minted and verified by the real
 * gateway. Asserting a function's return value would prove nothing — the bug this ticket fixes is
 * that the chosen model never left the control plane.
 */

const SIGNING_SECRET = 'test-signing-secret';
const FULL_TIERS: Exclude<ReasoningEffort, 'default'>[] = ['none', 'low', 'medium', 'high'];

interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
  authorization: string | undefined;
  apiKeyHeader: string | undefined;
  anthropicVersion: string | undefined;
}

interface MockReply {
  status?: number;
  sse?: unknown[];
  json?: unknown;
}

interface MockUpstream {
  root: string;
  requests: RecordedRequest[];
  reset(): void;
  close(): Promise<void>;
}

/** A real Anthropic stream: one thinking block, then one text block. */
function anthropicSse(): unknown[] {
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 9, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先想' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '答案' } },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 6 },
    },
    { type: 'message_stop' },
  ];
}

function openAiSse(): unknown[] {
  return [
    { choices: [{ delta: { content: 'Hello' } }] },
    { choices: [{ delta: { content: ' world' } }] },
    {
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 7 },
    },
    '[DONE]',
  ];
}

function replyFor(path: string): MockReply {
  if (path.endsWith('/chat/completions')) return { sse: openAiSse() };
  if (path === '/v1/messages') return { sse: anthropicSse() };
  if (path.endsWith('/images/generations')) return { json: { data: [{ b64_json: 'aW1n' }] } };
  return { status: 404, json: { error: { message: `unexpected path ${path}` } } };
}

async function startUpstream(): Promise<MockUpstream> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      if (raw !== '') {
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          body = {};
        }
      }
      const path = req.url ?? '';
      requests.push({
        method: req.method ?? '',
        path,
        body,
        authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        apiKeyHeader: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
        anthropicVersion:
          typeof req.headers['anthropic-version'] === 'string'
            ? req.headers['anthropic-version']
            : undefined,
      });
      const reply = replyFor(path);
      if (reply.sse !== undefined) {
        res.writeHead(reply.status ?? 200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        for (const frame of reply.sse) {
          res.write(`data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`);
        }
        res.end();
        return;
      }
      if (reply.json !== undefined) {
        res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.json));
        return;
      }
      res.writeHead(reply.status ?? 200, { 'content-type': 'text/plain' });
      res.end('');
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    root: `http://127.0.0.1:${String(address.port)}`,
    requests,
    reset: () => {
      requests.length = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

let upstream: MockUpstream;

beforeAll(async () => {
  upstream = await startUpstream();
});

afterAll(async () => {
  await upstream.close();
});

beforeEach(() => {
  upstream.reset();
  // The executor caches the model index for a few seconds; each case gets a clean cache so the
  // model fixtures below are what the step actually resolves against.
  resetStepModelIndexCache();
});

// --- the model centre double -----------------------------------------------------------------

interface FixtureModel {
  id: string;
  modelKey: string;
  kind: ModelKind;
  protocol: ProviderProtocol;
  /** The channel the model lives on; a channel may be switched off independently. */
  providerId: string;
  capabilities: ModelCapabilities;
  enabled: boolean;
  defaults: { reasoningEffort?: ReasoningEffort; temperature?: number };
}

function capabilities(options: {
  kind?: ModelKind;
  vision?: VisionState;
  reasoning?: boolean;
} = {}): ModelCapabilities {
  const kind = options.kind ?? 'llm';
  return {
    vision: options.vision ?? 'unknown',
    toolCall: kind === 'llm',
    reasoning:
      kind === 'llm' && (options.reasoning ?? true)
        ? { supported: true, tiers: FULL_TIERS }
        : { supported: false, tiers: [] },
    inputModalities: kind === 'llm' ? ['text', 'image'] : ['text'],
    outputModalities: kind === 'image' ? ['image'] : ['text'],
  };
}

function fixtureModel(overrides: Partial<FixtureModel> & Pick<FixtureModel, 'id' | 'modelKey'>): FixtureModel {
  const kind = overrides.kind ?? 'llm';
  const protocol = overrides.protocol ?? 'openai';
  return {
    id: overrides.id,
    modelKey: overrides.modelKey,
    kind,
    protocol,
    providerId: overrides.providerId ?? `provider-${kind}-${protocol}`,
    capabilities: overrides.capabilities ?? capabilities({ kind: kind === 'image' ? 'image' : 'llm' }),
    enabled: overrides.enabled ?? true,
    defaults: overrides.defaults ?? {},
  };
}

/** The catalogue every case starts from; a case may flip one model's or channel's `enabled` flag. */
function fixtureModels(): FixtureModel[] {
  return [
    fixtureModel({
      id: 'model-default-llm',
      modelKey: 'default-wire',
      providerId: 'provider-default',
      capabilities: capabilities({ vision: 'true' }),
    }),
    fixtureModel({
      id: 'model-strong',
      modelKey: 'strong-wire',
      providerId: 'provider-strong',
    }),
    fixtureModel({
      id: 'model-claude',
      modelKey: 'claude-sonnet-4-5',
      protocol: 'anthropic',
      providerId: 'provider-anthropic',
    }),
    fixtureModel({
      id: 'model-openai-agent',
      modelKey: 'gpt-agent-wire',
      providerId: 'provider-agent',
    }),
    fixtureModel({
      id: 'model-image-step',
      modelKey: 'gpt-image-step',
      kind: 'image',
      providerId: 'provider-image',
    }),
    fixtureModel({
      id: 'model-image-default',
      modelKey: 'default-image-wire',
      kind: 'image',
      providerId: 'provider-image-default',
    }),
  ];
}

function targetOf(model: FixtureModel): ModelTarget {
  return {
    modelId: model.id,
    providerId: model.providerId,
    providerName: `模拟${model.protocol}渠道`,
    modelKey: model.modelKey,
    displayName: model.modelKey,
    kind: model.kind,
    protocol: model.protocol,
    capabilities: model.capabilities,
    defaults: model.defaults,
    enabled: model.enabled,
  };
}

interface CatalogOptions {
  /** Which models `default:llm` / `default:image` resolve to. */
  defaults?: { llm?: string; image?: string };
  /** Channel id -> enabled. Absent channels are enabled; the map is live, so a test can flip it. */
  providers?: Record<string, boolean>;
}

function createCatalog(
  models: FixtureModel[],
  options: CatalogOptions = {},
): ModelResolutionPort & {
  listModels(filter?: { kind?: ModelKind }): Promise<Array<Record<string, unknown>>>;
  listProviders(): Promise<Array<Record<string, unknown>>>;
  resolveSecret(modelId: string): Promise<{ apiKey: string; baseUrl: string } | null>;
} {
  const providerEnabled = options.providers ?? {};
  const defaultLlm = options.defaults?.llm ?? 'model-default-llm';
  const defaultImage = options.defaults?.image ?? 'model-image-default';
  const channelOn = (providerId: string): boolean => providerEnabled[providerId] ?? true;
  const byId = (id: string): FixtureModel | undefined => {
    const model = models.find((candidate) => candidate.id === id && candidate.enabled);
    // `resolve` models what the real catalog does: a model on a switched-off channel is not
    // runnable either.
    if (model === undefined || !channelOn(model.providerId)) return undefined;
    return model;
  };
  return {
    async listModels(filter) {
      return models
        .filter((model) => filter?.kind === undefined || model.kind === filter.kind)
        .map((model) => ({
          id: model.id,
          providerId: model.providerId,
          providerName: `模拟${model.protocol}渠道`,
          modelKey: model.modelKey,
          displayName: model.modelKey,
          kind: model.kind,
          protocol: model.protocol,
          protocolInherited: true,
          capabilities: model.capabilities,
          defaults: model.defaults,
          visionState: model.capabilities.vision,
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
        baseUrl: `${upstream.root}/v1`,
        hasApiKey: true,
        enabled: channelOn(id),
        sortOrder: 0,
        source: 'db',
        modelCounts: { llm: 0, image: 0, tts: 0, asr: 0, video: 0 },
        createdAt: '',
        updatedAt: '',
      }));
    },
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
    async resolveSecret(modelId) {
      const model = byId(modelId);
      if (model === undefined) return null;
      return { apiKey: 'sk-test', baseUrl: `${upstream.root}/v1` };
    },
  };
}

function gatewayWith(catalog: ReturnType<typeof createCatalog>): SelfhostLlmGateway {
  return createSelfhostLlmGateway({
    llm: {
      baseUrl: `${upstream.root}/v1`,
      apiKey: 'sk-test',
      defaultModel: 'default-wire',
      imageModel: 'default-image-wire',
    },
    resolution: catalog,
    resolveSecret: (ref) => catalog.resolveSecret(ref),
    signingSecret: SIGNING_SECRET,
    proxyTokenTtlSec: 600,
    retryDelayMs: 0,
  });
}

// --- the executor's dependencies and context ------------------------------------------------

interface Harness {
  deps: Dependencies;
  dispatched: Array<Record<string, unknown>>;
}

function harness(catalog: ReturnType<typeof createCatalog>, gateway: SelfhostLlmGateway): Harness {
  const dispatched: Array<Record<string, unknown>> = [];
  const deps = {
    config: {
      actorId: 'operator',
      workspaceId: 'ws-1',
      publicBaseUrl: 'http://127.0.0.1:3099',
      controlBaseUrl: 'http://127.0.0.1:3099',
      signingSecret: SIGNING_SECRET,
      skillsRoot: '/nonexistent-skills',
    },
    sandbox: {
      dispatchSkillJob: async (params: Record<string, unknown>) => {
        dispatched.push(params);
        return { jobId: 'job-1' };
      },
    },
    repository: {
      recordActiveJob: async () => {},
      clearActiveJob: async () => {},
    },
    llmGateway: gateway,
    catalog,
    storage: {
      readObject: async () => new Uint8Array(),
      putObject: async () => 'sl://local/artifact',
    },
  } as unknown as Dependencies;
  return { deps, dispatched };
}

interface EventRecord {
  kind: string;
  payload: Record<string, unknown>;
}

function fastStep(overrides: Partial<StepNode> = {}): StepNode {
  return {
    id: 's-summarise',
    nodeType: 'step',
    label: '总结卖点',
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: '总结这些卖点' },
    inputs: [],
    outputs: [
      { slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
    ],
    config: {},
    budget: {},
    ...overrides,
  };
}

function agenticStep(overrides: Partial<StepNode> = {}): StepNode {
  return {
    id: 's-browse',
    nodeType: 'step',
    label: '抓竞品主页',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'demo-skill', skillVersion: '1.0.0' },
    inputs: [],
    outputs: [
      { slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
    ],
    config: {},
    budget: {},
    ...overrides,
  };
}

function context(options: {
  node: StepNode;
  events?: EventRecord[];
  runId?: string;
}): NodeExecutionContext {
  const events = options.events ?? [];
  const blackboard: BlackboardSnapshot = {
    version: 1,
    contentHash: 'hash',
    entries: {},
    assetUris: {},
  };
  return {
    runId: options.runId ?? 'run-step-model',
    graph: { graphId: 'g', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 2 },
    blackboard,
    attempt: 1,
    revisionInstructions: [],
    emit: async (kind, payload) => {
      events.push({ kind, payload });
    },
    outputArtifact: {
      id: 'a-out',
      nodeType: 'artifact',
      label: 'Out',
      dataType: { media: 'markdown', cardinality: 'single' },
    },
    planned: {
      node: options.node,
      disposition: 'run',
      inputHash: 'hash-step',
      upstreamBySlot: new Map(),
      upstreamArtifacts: [],
      loopIteration: 0,
      effectiveConfig: {},
    },
  };
}

function proxyRequest(token: string, body: Record<string, unknown>): Request {
  return new Request('http://control/api/llm/proxy', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function imageRequest(token: string, body: Record<string, unknown>): Request {
  return new Request('http://control/api/llm/images', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Mint a token exactly the way `startSandboxStep` does, for the direct-proxy cases. */
async function tokenFor(
  gateway: SelfhostLlmGateway,
  claims: { modelId?: string; reasoningEffort?: ReasoningEffort; imageModelId?: string },
): Promise<string> {
  return gateway.issueSandboxProxyToken({
    actorId: 'operator',
    runId: 'run-step-model',
    nodeId: 's-browse',
    attempt: 1,
    budget: {},
    ...claims,
  });
}

// --- fast path -------------------------------------------------------------------------------

describe('fast 步骤的单步模型绑定（Issue #63）', () => {
  it('绑定的模型与思考档位进了上游请求体（思考态省略 temperature）', async () => {
    const models = fixtureModels();
    const catalog = createCatalog(models);
    const gateway = gatewayWith(catalog);
    const { deps } = harness(catalog, gateway);
    const events: EventRecord[] = [];
    const outcome = await executeFastStep(
      deps,
      context({
        events,
        node: fastStep({
          models: {
            llm: {
              modelId: 'model-strong',
              source: 'user_selected',
              reasoningEffort: 'medium',
              temperature: 0.2,
            },
          },
        }),
      }),
    );

    expect(outcome.status).toBe('succeeded');
    expect(events.filter((event) => event.payload['status'] === 'warning')).toEqual([]);
    const request = upstream.requests[0];
    expect(request?.path).toBe('/v1/chat/completions');
    expect(request?.body['model']).toBe('strong-wire');
    expect(request?.body['reasoning_effort']).toBe('medium');
    // Issue #78: OpenAI reasoning models carry `omitsTemperature: when-thinking`, so a thinking
    // turn drops the sampling temperature even though the step binding carried one.
    expect(request?.body['temperature']).toBeUndefined();
  });

  it('没有显式模型时仍走轻量通道（主 Agent 默认模型的最底档、无温度）', async () => {
    const catalog = createCatalog(fixtureModels());
    const gateway = gatewayWith(catalog);
    const { deps } = harness(catalog, gateway);
    const outcome = await executeFastStep(deps, context({ node: fastStep() }));

    expect(outcome.status).toBe('succeeded');
    const request = upstream.requests[0];
    expect(request?.path).toBe('/v1/chat/completions');
    expect(request?.body['model']).toBe('default-wire');
    // Issue #78: a model that can disable thinking gets `none` as its lowest tier, and the wire
    // actually sends the thinking-off payload rather than omitting the field.
    expect(request?.body['reasoning_effort']).toBe('none');
    expect(request?.body['temperature']).toBeUndefined();
  });

  it('跟随默认但覆写了思考强度时，用默认模型 + 该强度执行（不退化成 4B 轻量）', async () => {
    const catalog = createCatalog(fixtureModels());
    const gateway = gatewayWith(catalog);
    const { deps } = harness(catalog, gateway);
    const outcome = await executeFastStep(
      deps,
      context({
        node: fastStep({
          // No `modelId`: 「跟随默认」 + 「思考强度：高」. Dropping the tier here is exactly the bug
          // this case pins down — the drawer promised `high` and the run must send `high`.
          models: { llm: { source: 'user_selected', reasoningEffort: 'high', temperature: 0.2 } },
        }),
      }),
    );

    expect(outcome.status).toBe('succeeded');
    const request = upstream.requests[0];
    expect(request?.path).toBe('/v1/chat/completions');
    // Resolved through `default:llm`, i.e. the same model the step would have used — but at the
    // strength the operator picked. `high` (not the light channel's `none`) proves the agent
    // channel was used; Issue #78's `when-thinking` policy omits temperature on the wire.
    expect(request?.body['model']).toBe('default-wire');
    expect(request?.body['reasoning_effort']).toBe('high');
    expect(request?.body['temperature']).toBeUndefined();
  });

  it('绑定的模型被停用 → 回落轻量通道并在步骤事件里留下中文 warning', async () => {
    const models = fixtureModels();
    const strong = models.find((model) => model.id === 'model-strong');
    if (strong === undefined) throw new Error('fixture missing');
    strong.enabled = false;
    const catalog = createCatalog(models);
    const gateway = gatewayWith(catalog);
    const { deps } = harness(catalog, gateway);
    const events: EventRecord[] = [];
    const outcome = await executeFastStep(
      deps,
      context({
        events,
        node: fastStep({
          models: { llm: { modelId: 'model-strong', source: 'user_selected' } },
        }),
      }),
    );

    expect(outcome.status).toBe('succeeded');
    expect(upstream.requests[0]?.body['model']).toBe('default-wire');
    const warning = events.find(
      (event) => event.kind === 'tool_update' && event.payload['toolName'] === 'model_binding',
    );
    expect(warning?.payload['status']).toBe('warning');
    expect(String(warning?.payload['message'])).toContain('已停用');
  });
});

// --- agentic path (signed claims) -------------------------------------------------------------

describe('沙盒智能体步骤的单步模型 claims（Issue #63）', () => {
  it('claims 指定 Anthropic 渠道模型 + high：POST /v1/messages，16384 thinking，24576 max_tokens，无温度', async () => {
    const catalog = createCatalog(fixtureModels());
    const gateway = gatewayWith(catalog);
    const { deps, dispatched } = harness(catalog, gateway);
    await startSandboxStep(
      deps,
      context({
        node: agenticStep({
          models: {
            llm: {
              modelId: 'model-claude',
              source: 'user_selected',
              reasoningEffort: 'high',
              temperature: 0.9,
            },
          },
        }),
      }),
    );

    const token = dispatched[0]?.['llmProxyToken'] as string;
    const claims = await gateway.verifySandboxProxyToken(token);
    expect(claims?.modelId).toBe('model-claude');
    expect(claims?.reasoningEffort).toBe('high');
    expect(claims?.temperature).toBe(0.9);

    const response = await gateway.handleProxyRequest(
      proxyRequest(token, {
        // The sandbox still sends its own hint; the signed claims are authoritative.
        modelRef: 'model-openai-agent',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    expect(response.status).toBe(200);
    await response.text();

    const request = upstream.requests[0];
    expect(request?.method).toBe('POST');
    expect(request?.path).toBe('/v1/messages');
    expect(request?.apiKeyHeader).toBe('sk-test');
    expect(request?.anthropicVersion).toBe('2023-06-01');
    expect(request?.body['model']).toBe('claude-sonnet-4-5');
    expect(request?.body['thinking']).toEqual({ type: 'enabled', budget_tokens: 16384 });
    expect(request?.body['max_tokens']).toBe(24576);
    // Thinking and temperature are mutually exclusive on this protocol.
    expect(request?.body['temperature']).toBeUndefined();
  });

  it('claims 指定 OpenAI 渠道模型：POST /v1/chat/completions 且 model 为该 wire 名', async () => {
    const catalog = createCatalog(fixtureModels());
    const gateway = gatewayWith(catalog);
    const { deps, dispatched } = harness(catalog, gateway);
    await startSandboxStep(
      deps,
      context({
        node: agenticStep({
          models: { llm: { modelId: 'model-openai-agent', source: 'agent_recommended' } },
        }),
      }),
    );

    const token = dispatched[0]?.['llmProxyToken'] as string;
    const response = await gateway.handleProxyRequest(
      proxyRequest(token, { messages: [{ role: 'user', content: 'hi' }] }),
    );
    expect(response.status).toBe(200);
    await response.text();

    const request = upstream.requests[0];
    expect(request?.path).toBe('/v1/chat/completions');
    expect(request?.body['model']).toBe('gpt-agent-wire');
  });

  it('没有单步绑定时 claims 不带模型字段，代理仍按全局默认模型执行', async () => {
    const catalog = createCatalog(fixtureModels());
    const gateway = gatewayWith(catalog);
    const { deps, dispatched } = harness(catalog, gateway);
    await startSandboxStep(deps, context({ node: agenticStep() }));

    const token = dispatched[0]?.['llmProxyToken'] as string;
    const claims = await gateway.verifySandboxProxyToken(token);
    expect(claims?.modelId).toBeUndefined();
    expect(claims?.reasoningEffort).toBeUndefined();
    expect(claims?.temperature).toBeUndefined();
    expect(claims?.imageModelId).toBeUndefined();

    const response = await gateway.handleProxyRequest(
      proxyRequest(token, { messages: [{ role: 'user', content: 'hi' }] }),
    );
    expect(response.status).toBe(200);
    await response.text();
    expect(upstream.requests[0]?.body['model']).toBe('default-wire');
  });

  it('跟随默认但覆写了思考强度：claims 不带 modelId，代理用 default:llm + 该档位（openai → reasoning_effort high）', async () => {
    const catalog = createCatalog(fixtureModels());
    const gateway = gatewayWith(catalog);
    const { deps, dispatched } = harness(catalog, gateway);
    await startSandboxStep(
      deps,
      context({
        node: agenticStep({
          models: { llm: { source: 'user_selected', reasoningEffort: 'high', temperature: 0.25 } },
        }),
      }),
    );

    const token = dispatched[0]?.['llmProxyToken'] as string;
    const claims = await gateway.verifySandboxProxyToken(token);
    expect(claims?.modelId).toBeUndefined();
    expect(claims?.reasoningEffort).toBe('high');
    expect(claims?.temperature).toBe(0.25);

    const response = await gateway.handleProxyRequest(
      proxyRequest(token, {
        // A stale hint from the sandbox must not become the target: the step follows the default.
        modelRef: 'model-openai-agent',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    expect(response.status).toBe(200);
    await response.text();

    const request = upstream.requests[0];
    expect(request?.path).toBe('/v1/chat/completions');
    expect(request?.body['model']).toBe('default-wire');
    expect(request?.body['reasoning_effort']).toBe('high');
    // The claims still carry the step's temperature, but an OpenAI thinking turn omits it on the
    // wire per the registry's `when-thinking` policy.
    expect(request?.body['temperature']).toBeUndefined();
  });

  it('跟随默认 + high，默认模型在 Anthropic 渠道：16384 thinking / 24576 max_tokens', async () => {
    const catalog = createCatalog(fixtureModels(), { defaults: { llm: 'model-claude' } });
    const gateway = gatewayWith(catalog);
    const { deps, dispatched } = harness(catalog, gateway);
    await startSandboxStep(
      deps,
      context({
        node: agenticStep({ models: { llm: { source: 'user_selected', reasoningEffort: 'high' } } }),
      }),
    );

    const token = dispatched[0]?.['llmProxyToken'] as string;
    const response = await gateway.handleProxyRequest(
      proxyRequest(token, { messages: [{ role: 'user', content: 'hi' }] }),
    );
    expect(response.status).toBe(200);
    await response.text();

    const request = upstream.requests[0];
    expect(request?.path).toBe('/v1/messages');
    expect(request?.body['model']).toBe('claude-sonnet-4-5');
    expect(request?.body['thinking']).toEqual({ type: 'enabled', budget_tokens: 16384 });
    expect(request?.body['max_tokens']).toBe(24576);
  });
});

// --- a switched-off channel, and settings changes taking effect immediately ---------------------

describe('渠道停用与索引新鲜度（Issue #63 R1 P1-2 / P2）', () => {
  it('绑定的模型渠道被停用：fast 步骤回落默认并留下说明渠道的 warning', async () => {
    const catalog = createCatalog(fixtureModels(), { providers: { 'provider-strong': false } });
    const gateway = gatewayWith(catalog);
    const { deps } = harness(catalog, gateway);
    const events: EventRecord[] = [];
    const outcome = await executeFastStep(
      deps,
      context({
        events,
        node: fastStep({ models: { llm: { modelId: 'model-strong', source: 'user_selected' } } }),
      }),
    );

    // The model row itself is enabled — only its channel is off — which used to look runnable and
    // fall back to the default in silence.
    expect(outcome.status).toBe('succeeded');
    expect(upstream.requests[0]?.body['model']).toBe('default-wire');
    const warning = events.find(
      (event) => event.kind === 'tool_update' && event.payload['toolName'] === 'model_binding',
    );
    expect(warning?.payload['status']).toBe('warning');
    expect(String(warning?.payload['message'])).toContain('渠道已停用');
  });

  it('渠道停用：agentic 步骤不写 modelId 的 claim，并从同一个 warning 通道告警', async () => {
    const catalog = createCatalog(fixtureModels(), { providers: { 'provider-strong': false } });
    const gateway = gatewayWith(catalog);
    const { deps, dispatched } = harness(catalog, gateway);
    const events: EventRecord[] = [];
    await startSandboxStep(
      deps,
      context({
        events,
        node: agenticStep({ models: { llm: { modelId: 'model-strong', source: 'user_selected' } } }),
      }),
    );

    const token = dispatched[0]?.['llmProxyToken'] as string;
    const claims = await gateway.verifySandboxProxyToken(token);
    expect(claims?.modelId).toBeUndefined();
    expect(claims?.reasoningEffort).toBeUndefined();
    const warning = events.find(
      (event) => event.kind === 'tool_update' && event.payload['toolName'] === 'model_binding',
    );
    expect(String(warning?.payload['message'])).toContain('渠道已停用');

    const response = await gateway.handleProxyRequest(
      proxyRequest(token, { messages: [{ role: 'user', content: 'hi' }] }),
    );
    expect(response.status).toBe(200);
    await response.text();
    expect(upstream.requests[0]?.body['model']).toBe('default-wire');
  });

  it('设置里重新启用渠道后，下一次运行立即用回该模型（索引按 run 重建，无过期窗口）', async () => {
    const providers: Record<string, boolean> = { 'provider-strong': false };
    const catalog = createCatalog(fixtureModels(), { providers });
    const gateway = gatewayWith(catalog);
    const { deps } = harness(catalog, gateway);
    const node = fastStep({
      models: { llm: { modelId: 'model-strong', source: 'user_selected' } },
    });

    // Run 1: the channel is off, so the step falls back to the default model.
    await executeFastStep(deps, context({ node, runId: 'run-before-fix' }));
    expect(upstream.requests[0]?.body['model']).toBe('default-wire');

    // The operator switches the channel back on; the very next run must pick the bound model up
    // with no time window in which the previous index keeps routing.
    providers['provider-strong'] = true;
    upstream.reset();
    await executeFastStep(deps, context({ node, runId: 'run-after-fix' }));
    expect(upstream.requests[0]?.body['model']).toBe('strong-wire');
  });
});

// --- image path ------------------------------------------------------------------------------

describe('生图步骤的单步模型绑定（Issue #63）', () => {
  it('claims 的 imageModelId 决定上游 /images/generations 的 model', async () => {
    const catalog = createCatalog(fixtureModels());
    const gateway = gatewayWith(catalog);
    const { deps, dispatched } = harness(catalog, gateway);
    await startSandboxStep(
      deps,
      context({
        node: agenticStep({
          models: {
            llm: { modelId: 'model-openai-agent', source: 'user_selected' },
            image: { modelId: 'model-image-step', source: 'user_selected' },
          },
        }),
      }),
    );

    const token = dispatched[0]?.['llmProxyToken'] as string;
    const claims = await gateway.verifySandboxProxyToken(token);
    expect(claims?.imageModelId).toBe('model-image-step');

    const response = await gateway.handleImageRequest(
      // The tool's own field names the global default; the step's claims must win.
      imageRequest(token, { model: 'default-image-wire', prompt: '画一张海报' }),
    );
    expect(response.status).toBe(200);
    await response.text();

    const request = upstream.requests[0];
    expect(request?.path).toBe('/v1/images/generations');
    expect(request?.body['model']).toBe('gpt-image-step');
  });

  it('无 claims 时请求体的 model（wire 名）也能解析并生效', async () => {
    const catalog = createCatalog(fixtureModels());
    const gateway = gatewayWith(catalog);
    const token = await tokenFor(gateway, {});

    const response = await gateway.handleImageRequest(
      imageRequest(token, { model: 'gpt-image-step', prompt: '画一张海报' }),
    );
    expect(response.status).toBe(200);
    await response.text();

    expect(upstream.requests[0]?.body['model']).toBe('gpt-image-step');
  });

  it('claims 与请求体都没有模型名时回退默认生图模型', async () => {
    const catalog = createCatalog(fixtureModels());
    const gateway = gatewayWith(catalog);
    const token = await tokenFor(gateway, {});

    const response = await gateway.handleImageRequest(
      imageRequest(token, { prompt: '画一张海报' }),
    );
    expect(response.status).toBe(200);
    await response.text();

    expect(upstream.requests[0]?.body['model']).toBe('default-image-wire');
  });

  it('请求体里的模型名已不存在时回退默认生图模型（不把步骤判死）', async () => {
    const catalog = createCatalog(fixtureModels());
    const gateway = gatewayWith(catalog);
    const token = await tokenFor(gateway, {});

    const response = await gateway.handleImageRequest(
      imageRequest(token, { model: 'retired-wire-name', prompt: '画一张海报' }),
    );
    expect(response.status).toBe(200);
    await response.text();

    expect(upstream.requests[0]?.body['model']).toBe('default-image-wire');
  });

  it('参考图仍返回 501 且文案不变', async () => {
    const catalog = createCatalog(fixtureModels());
    const gateway = gatewayWith(catalog);
    const token = await tokenFor(gateway, {});

    const response = await gateway.handleImageRequest(
      imageRequest(token, { prompt: '按参考图生成', referencePaths: ['/workspace/input/logo.png'] }),
    );
    expect(response.status).toBe(501);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain('不支持参考图');
    expect(upstream.requests).toEqual([]);
  });
});

// --- the claims must be unforgeable -----------------------------------------------------------

describe('claims 不可被沙盒伪造（Issue #63）', () => {
  it('改掉载荷段（重新 base64 编码）→ 401，且请求不落上游', async () => {
    const catalog = createCatalog(fixtureModels());
    const gateway = gatewayWith(catalog);
    const token = await tokenFor(gateway, { modelId: 'model-claude', reasoningEffort: 'high' });

    const [prefix, payload, signature] = token.split('.');
    const claims = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    const forgedPayload = Buffer.from(
      JSON.stringify({ ...claims, modelId: 'model-strong', reasoningEffort: 'none' }),
      'utf8',
    ).toString('base64url');
    expect(forgedPayload).not.toBe(payload);

    const forged = `${prefix ?? ''}.${forgedPayload}.${signature ?? ''}`;
    const proxy = await gateway.handleProxyRequest(
      proxyRequest(forged, { messages: [{ role: 'user', content: 'hi' }] }),
    );
    expect(proxy.status).toBe(401);
    const image = await gateway.handleImageRequest(
      imageRequest(forged, { model: 'gpt-image-step', prompt: '画一张海报' }),
    );
    expect(image.status).toBe(401);
    expect(upstream.requests).toEqual([]);
  });
});