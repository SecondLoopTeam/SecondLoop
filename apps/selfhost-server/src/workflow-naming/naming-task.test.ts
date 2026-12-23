import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deriveReasoningCapabilities,
  type ModelTarget,
  type ProviderProtocol,
  type SourceAttachment,
} from '@secondloop/core';
import { clearModelTransportLatches } from '@secondloop/adapters-selfhost';
import { runNamingTask, namingReasoningFor, type NamingTaskDeps } from './naming-task.js';

/**
 * Issue #41 WP1 / Issue #62 4B / Issue #78: the async naming call.
 *
 * These pin the wire the naming request puts on the network (which reasoning effort, no token
 * cap, what is NOT inherited) and the failure containment that keeps naming from ever hurting a
 * build: a relay that rejects the reasoning parameter is retried once without it and then
 * latched, and an abort / empty answer / non-2xx simply yields no name. Naming goes through the
 * shared transport, so the assertions observe the provider's actual request bytes.
 *
 * The reasoning tier now comes only from the model's registry-derived capabilities; the old
 * family-heuristic table (`reasoning.ts`) is gone.
 */

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/**
 * A model the catalogue would resolve. Unless a test overrides `reasoning`, the capabilities
 * are derived from the registry exactly as the catalogue does on save/read.
 */
function modelTarget(overrides: {
  modelKey?: string;
  protocol?: ProviderProtocol;
  reasoning?: ModelTarget['capabilities']['reasoning'];
  defaults?: ModelTarget['defaults'];
} = {}): ModelTarget {
  const protocol = overrides.protocol ?? 'openai';
  const modelKey = overrides.modelKey ?? 'gpt-4o';
  return {
    modelId: 'naming-model',
    providerId: 'naming-provider',
    providerName: 'Naming channel',
    modelKey,
    displayName: 'Naming model',
    kind: 'llm',
    protocol,
    capabilities: {
      vision: 'unknown',
      toolCall: false,
      reasoning: overrides.reasoning ?? deriveReasoningCapabilities({ protocol, modelKey }),
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
    defaults: overrides.defaults ?? {},
    enabled: true,
  };
}

function depsFor(
  target: ModelTarget | null,
  baseUrl = 'https://relay.example/v1',
): NamingTaskDeps {
  if (target === null) return {};
  return {
    catalog: {
      resolve: async () => target,
      resolveSecret: async () => ({ apiKey: 'sk-test', baseUrl }),
    },
  };
}

/** One streamed turn, the way a provider ends it. */
function sseResponse(content: string, status = 200): Response {
  const frames =
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
    'data: [DONE]\n\n';
  return new Response(frames, { status, headers: { 'content-type': 'text/event-stream' } });
}

/** A minimal Anthropic stream: one text block and a stop. */
function anthropicSseResponse(content: string): Response {
  const frames = [
    {
      type: 'message_start',
      message: {
        id: 'msg_naming',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 4, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: content } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 3 },
    },
    { type: 'message_stop' },
  ];
  return new Response(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function captureFetch(
  handler: (req: CapturedRequest, call: number) => Response | Promise<Response>,
): { calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      const captured: CapturedRequest = { url, headers, body };
      calls.push(captured);
      return await handler(captured, calls.length - 1);
    }),
  );
  return { calls };
}

const attachments: SourceAttachment[] = [{ assetUri: 'sl://x/a.png', name: 'spec.docx' }];

describe('naming reasoning source of truth', () => {
  it('no longer ships the standalone family-heuristic table', () => {
    const dir = new URL('./', import.meta.url);
    expect(existsSync(new URL('./reasoning.ts', dir))).toBe(false);
    const namingSource = readFileSync(new URL('./naming-task.ts', dir), 'utf8');
    expect(namingSource).not.toContain('reasoning.js');
    expect(namingSource).not.toContain('resolveNamingReasoning');
    expect(namingSource).not.toContain('floorNote');
    const indexSource = readFileSync(new URL('./index.ts', dir), 'utf8');
    expect(indexSource).not.toContain('reasoning.js');
  });
});

describe('namingReasoningFor', () => {
  it('asks for none on models that can stop thinking', () => {
    for (const [modelKey, protocol] of [
      ['gpt-5.4', 'openai'],
      ['gpt-5.6-sol', 'openai'],
      ['gemini-2.5-flash', 'gemini'],
    ] as const) {
      expect(namingReasoningFor(modelTarget({ modelKey, protocol })).reasoningEffort).toBe('none');
    }
  });

  it('uses the real lowest tier for models that cannot stop thinking', () => {
    for (const [modelKey, protocol] of [
      ['gpt-6.3-astra', 'openai'],
      ['gemini-4-neon', 'gemini'],
      ['claude-opus-5-6', 'anthropic'],
    ] as const) {
      expect(namingReasoningFor(modelTarget({ modelKey, protocol })).reasoningEffort).toBe('low');
    }
    expect(
      namingReasoningFor(modelTarget({ modelKey: 'gemini-2.5-pro', protocol: 'gemini' }))
        .reasoningEffort,
    ).toBe('minimal');
  });

  it('omits thinking for classic non-reasoning models', () => {
    expect(namingReasoningFor(modelTarget({ modelKey: 'gpt-4o' })).reasoningEffort).toBe('default');
  });

  it('falls back to the registry unknown default (none) for unrecognised relay models', () => {
    expect(namingReasoningFor(modelTarget({ modelKey: 'my-relay-model' })).reasoningEffort).toBe(
      'none',
    );
  });

  it('trusts the target capabilities instead of re-deriving a family heuristic', () => {
    const target = modelTarget({
      modelKey: 'gpt-5.4',
      reasoning: { supported: true, tiers: ['low', 'medium', 'high'] },
    });
    expect(namingReasoningFor(target).reasoningEffort).toBe('low');
    expect(namingReasoningFor(target).capabilities).toEqual(target.capabilities);
  });
});

describe('runNamingTask', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    // The strip-retry latch is process-scoped; one case must not leak into the next.
    clearModelTransportLatches();
  });

  it('returns the cleaned title from the streamed content', async () => {
    const { calls } = captureFetch(() => sseResponse('「季度复盘报告」'));
    const result = await runNamingTask(
      depsFor(modelTarget(), 'https://relay-ok.example/v1'),
      '帮我做季度复盘',
      attachments,
      new AbortController().signal,
    );
    expect(result).toBe('季度复盘报告');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://relay-ok.example/v1/chat/completions');
    expect(calls[0]?.headers['authorization']).toBe('Bearer sk-test');
    // Naming streams like every other call; the SDK consumes the same one-shot turn.
    expect(calls[0]?.body['stream']).toBe(true);
  });

  it('sends the reasoning effort decided by the registry in a single stream call', async () => {
    const cases: Array<[string, string | undefined]> = [
      ['gpt-5.4', 'none'],
      ['gpt-5.6-sol', 'none'],
      ['gpt-6.3-astra', 'low'],
      ['o3', 'low'],
      // Classic non-reasoning model: omit the reasoning field entirely.
      ['gpt-4o', undefined],
      // Unknown relay model: registry default lowest tier (`none`), sent and latched on 400.
      ['my-relay-model', 'none'],
    ];
    for (const [modelKey, effort] of cases) {
      const { calls } = captureFetch(() => sseResponse('标题'));
      const result = await runNamingTask(
        depsFor(modelTarget({ modelKey }), `https://relay-${modelKey}.example/v1`),
        '生成标题',
        [],
        new AbortController().signal,
      );
      expect(result).toBe('标题');
      expect(calls).toHaveLength(1);
      expect(calls[0]?.body['reasoning_effort']).toBe(effort);
      expect(calls[0]?.body).not.toHaveProperty('max_tokens');
      vi.unstubAllGlobals();
    }
  });

  it('does not send reasoning_effort for classic non-reasoning models', async () => {
    const { calls } = captureFetch(() => sseResponse('标题'));
    await runNamingTask(
      depsFor(modelTarget({ modelKey: 'gpt-4o' }), 'https://relay-omit.example/v1'),
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(calls[0]?.body).not.toHaveProperty('reasoning_effort');
  });

  it('does not inherit the model default temperature or reasoning tier', async () => {
    const { calls } = captureFetch(() => sseResponse('标题'));
    const target = modelTarget({
      modelKey: 'gpt-5.4',
      defaults: { temperature: 0.9, reasoningEffort: 'high' },
    });
    await runNamingTask(
      depsFor(target, 'https://relay-noadv.example/v1'),
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(calls[0]?.body).not.toHaveProperty('temperature');
    // `gpt-5.4` can stop thinking, so naming still asks for `none` rather than `high`.
    expect(calls[0]?.body['reasoning_effort']).toBe('none');
  });

  it('sends no token cap at all, letting the provider/model decide', async () => {
    for (const modelKey of ['o3', 'gpt-5.4', 'gpt-4o', 'my-relay-model']) {
      const { calls } = captureFetch(() => sseResponse('标题'));
      await runNamingTask(
        depsFor(modelTarget({ modelKey }), `https://relay-budget-${modelKey}.example/v1`),
        '生成标题',
        [],
        new AbortController().signal,
      );
      expect(calls[0]?.body).not.toHaveProperty('max_tokens');
      expect(calls[0]?.body).not.toHaveProperty('max_completion_tokens');
      vi.unstubAllGlobals();
    }
  });

  it('strips reasoning_effort and retries once on a 400 rejection, then latches the model', async () => {
    const baseUrl = 'https://relay-400.example/v1';
    const { calls } = captureFetch((req, call) => {
      if (call === 0) {
        return new Response('unsupported parameter: reasoning_effort', { status: 400 });
      }
      expect(req.body).not.toHaveProperty('reasoning_effort');
      return sseResponse('重试成功名');
    });

    // `o3` cannot disable thinking, so the field is sent first.
    const first = await runNamingTask(
      depsFor(modelTarget({ modelKey: 'o3' }), baseUrl),
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(first).toBe('重试成功名');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body['reasoning_effort']).toBe('low');

    // A second call to the same provider+model must NOT send the field at all — the latch holds.
    const second = await runNamingTask(
      depsFor(modelTarget({ modelKey: 'o3' }), baseUrl),
      '再生成标题',
      [],
      new AbortController().signal,
    );
    expect(second).toBe('重试成功名');
    expect(calls).toHaveLength(3);
    expect(calls[2]?.body).not.toHaveProperty('reasoning_effort');
  });

  it('returns null when the signal is already aborted', async () => {
    captureFetch(() => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const controller = new AbortController();
    controller.abort();
    const result = await runNamingTask(
      depsFor(modelTarget(), 'https://relay-abort.example/v1'),
      '生成标题',
      [],
      controller.signal,
    );
    expect(result).toBeNull();
  });

  it('returns null when the model returns empty or punctuation-only content', async () => {
    captureFetch(() => sseResponse('  。。。 '));
    const result = await runNamingTask(
      depsFor(modelTarget(), 'https://relay-empty.example/v1'),
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(result).toBeNull();
  });

  it('names through the Anthropic wire instead of failing the protocol', async () => {
    const { calls } = captureFetch(() => anthropicSseResponse('跨协议标题'));
    const result = await runNamingTask(
      depsFor(
        modelTarget({
          protocol: 'anthropic',
          modelKey: 'claude-sonnet-4-5',
        }),
        'https://relay-anthropic.example/v1',
      ),
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(result).toBe('跨协议标题');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://relay-anthropic.example/v1/messages');
    expect(calls[0]?.headers['x-api-key']).toBe('sk-test');
    // Anthropic requires max_tokens; naming asks for the lowest tier, so the floor applies.
    expect(calls[0]?.body['max_tokens']).toBe(8192);
  });

  it('returns null when no model is configured', async () => {
    const result = await runNamingTask(
      depsFor(null),
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(result).toBeNull();
  });

  it('returns null on a non-2xx response that is not a reasoning rejection', async () => {
    captureFetch(() => new Response('upstream exploded', { status: 500 }));
    const result = await runNamingTask(
      depsFor(modelTarget(), 'https://relay-500.example/v1'),
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(result).toBeNull();
  });

  it('does not strip and retry a 400 about an unrelated field or parameter', async () => {
    for (const detail of ['unknown field: temperature', 'unsupported parameter: temperature']) {
      const { calls } = captureFetch(() => new Response(detail, { status: 400 }));
      const result = await runNamingTask(
        depsFor(modelTarget({ modelKey: 'o3' }), 'https://relay-unrelated.example/v1'),
        '生成标题',
        [],
        new AbortController().signal,
      );
      expect(result).toBeNull();
      expect(calls).toHaveLength(1);
      vi.unstubAllGlobals();
    }
  });

  it('strips and retries when the 400 mentions reasoning or thinking', async () => {
    const { calls } = captureFetch((_req, call) => {
      if (call === 0) {
        return new Response('thinking is not supported by this model', { status: 400 });
      }
      return sseResponse('关闭思考后的标题');
    });
    const result = await runNamingTask(
      depsFor(modelTarget({ modelKey: 'o3' }), 'https://relay-thinking.example/v1'),
      '生成标题',
      [],
      new AbortController().signal,
    );
    expect(result).toBe('关闭思考后的标题');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).not.toHaveProperty('reasoning_effort');
  });
});
