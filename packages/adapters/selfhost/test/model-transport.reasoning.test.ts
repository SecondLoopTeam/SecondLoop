import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelTarget, ProviderProtocol, ReasoningEffort } from '@secondloop/core';
import {
  clearModelTransportLatches,
  createModelTransport,
  isTransportParamLatched,
} from '../src/model-transport.js';

/**
 * Issue #78 wire-level tests: the real AI SDK providers against loopback upstreams, asserting
 * the JSON body bytes each reasoning mode produces and the 400/422 degradation state machine.
 */

interface RecordedRequest {
  path: string;
  body: Record<string, unknown>;
}

interface MockReply {
  status?: number;
  json?: unknown;
  sse?: unknown[];
  /** Write the SSE frames, then destroy the socket mid-stream. */
  destroyAfterSse?: boolean;
}

interface MockUpstream {
  root: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

async function startUpstream(
  respond: (request: RecordedRequest, index: number) => MockReply,
): Promise<MockUpstream> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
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
      const recorded: RecordedRequest = { path: req.url ?? '', body };
      requests.push(recorded);
      const reply = respond(recorded, requests.length - 1);
      if (reply.sse !== undefined) {
        res.writeHead(reply.status ?? 200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        const payload = reply.sse
          .map((frame) => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`)
          .join('');
        if (reply.destroyAfterSse === true) {
          res.write(payload, () => res.destroy());
          return;
        }
        res.end(payload);
        return;
      }
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.json ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    root: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function baseUrl(protocol: ProviderProtocol, root: string): string {
  if (protocol === 'gemini') return `${root}/v1beta`;
  return `${root}/v1`;
}

function makeTarget(params: {
  protocol: ProviderProtocol;
  modelKey: string;
  providerId?: string;
  maxOutput?: number;
}): ModelTarget {
  return {
    modelId: `${params.protocol}:${params.modelKey}`,
    providerId: params.providerId ?? `provider-${params.protocol}`,
    providerName: params.protocol,
    modelKey: params.modelKey,
    displayName: params.modelKey,
    kind: 'llm',
    protocol: params.protocol,
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: false, tiers: [] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      ...(params.maxOutput === undefined ? {} : { maxOutput: params.maxOutput }),
    },
    defaults: {},
    enabled: true,
  };
}

const OPENAI_SSE = [
  { choices: [{ delta: { content: 'ok' } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
  '[DONE]',
];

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
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ];
}

function geminiSse(): unknown[] {
  return [
    {
      candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    },
  ];
}

async function collect(
  iterable: AsyncIterable<{ type: string; [key: string]: unknown }>,
): Promise<Array<{ type: string; [key: string]: unknown }>> {
  const frames: Array<{ type: string; [key: string]: unknown }> = [];
  for await (const frame of iterable) frames.push(frame);
  return frames;
}

async function send(
  transport: ReturnType<typeof createModelTransport>,
  target: ModelTarget,
  root: string,
  reasoningEffort: ReasoningEffort | undefined,
  extra: { temperature?: number } = {},
): Promise<Array<{ type: string; [key: string]: unknown }>> {
  return collect(
    transport.stream(
      target,
      { apiKey: 'k', baseUrl: baseUrl(target.protocol, root) },
      {
        messages: [{ role: 'user', content: 'hi' }],
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...(extra.temperature === undefined ? {} : { temperature: extra.temperature }),
      },
    ),
  );
}

afterEach(() => {
  clearModelTransportLatches();
});

describe('wire payloads — OpenAI protocol', () => {
  it('sends reasoning_effort and drops temperature when thinking; default/none keep temperature', async () => {
    const upstream = await startUpstream(() => ({ sse: OPENAI_SSE }));
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      const target = makeTarget({ protocol: 'openai', modelKey: 'gpt-5.6-sol' });

      await send(transport, target, upstream.root, 'high', { temperature: 0.7 });
      await send(transport, target, upstream.root, 'default', { temperature: 0.7 });
      await send(transport, target, upstream.root, 'none', { temperature: 0.7 });

      const [high, def, none] = upstream.requests.map((request) => request.body);
      expect(high?.['reasoning_effort']).toBe('high');
      expect(high).not.toHaveProperty('temperature');
      expect(def).not.toHaveProperty('reasoning_effort');
      expect(def?.['temperature']).toBe(0.7);
      expect(none?.['reasoning_effort']).toBe('none');
      expect(none?.['temperature']).toBe(0.7);
    } finally {
      await upstream.close();
    }
  });

  it('gpt-4o sends neither reasoning_effort nor thinking fields', async () => {
    const upstream = await startUpstream(() => ({ sse: OPENAI_SSE }));
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      await send(
        transport,
        makeTarget({ protocol: 'openai', modelKey: 'gpt-4o' }),
        upstream.root,
        'high',
        { temperature: 0.5 },
      );
      const body = upstream.requests[0]?.body;
      expect(body).not.toHaveProperty('reasoning_effort');
      expect(body).not.toHaveProperty('thinking');
      expect(body?.['temperature']).toBe(0.5);
    } finally {
      await upstream.close();
    }
  });

  it('deepseek-v4 sends reasoning_effort + thinking.type', async () => {
    const upstream = await startUpstream(() => ({ sse: OPENAI_SSE }));
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      const target = makeTarget({ protocol: 'openai', modelKey: 'deepseek-v4' });
      await send(transport, target, upstream.root, 'high', { temperature: 0.6 });
      await send(transport, target, upstream.root, 'none', { temperature: 0.6 });
      const [high, none] = upstream.requests.map((request) => request.body);
      expect(high?.['reasoning_effort']).toBe('high');
      expect(high?.['thinking']).toEqual({ type: 'enabled' });
      expect(high).not.toHaveProperty('temperature');
      expect(none?.['reasoning_effort']).toBe('none');
      expect(none?.['thinking']).toEqual({ type: 'disabled' });
      expect(none?.['temperature']).toBe(0.6);
    } finally {
      await upstream.close();
    }
  });

  it('qwen4-max sends enable_thinking and never thinking/thinking_budget', async () => {
    const upstream = await startUpstream(() => ({ sse: OPENAI_SSE }));
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      const target = makeTarget({ protocol: 'openai', modelKey: 'qwen4-max' });
      await send(transport, target, upstream.root, 'high', { temperature: 0.5 });
      await send(transport, target, upstream.root, 'none', { temperature: 0.5 });
      const [high, none] = upstream.requests.map((request) => request.body);
      expect(high?.['reasoning_effort']).toBe('high');
      expect(high?.['enable_thinking']).toBe(true);
      expect(high).not.toHaveProperty('thinking');
      expect(high).not.toHaveProperty('thinking_budget');
      expect(high).not.toHaveProperty('thinkingBudget');
      expect(high).not.toHaveProperty('temperature');
      expect(none?.['reasoning_effort']).toBe('none');
      expect(none?.['enable_thinking']).toBe(false);
      expect(none?.['temperature']).toBe(0.5);
    } finally {
      await upstream.close();
    }
  });
});

describe('wire payloads — Anthropic protocol', () => {
  it('adaptive model sends thinking adaptive + output_config.effort and no temperature', async () => {
    const upstream = await startUpstream(() => ({ sse: anthropicSse() }));
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      await send(
        transport,
        makeTarget({ protocol: 'anthropic', modelKey: 'claude-opus-5-6' }),
        upstream.root,
        'high',
        { temperature: 0.5 },
      );
      const body = upstream.requests[0]?.body;
      expect(body?.['thinking']).toEqual({ type: 'adaptive' });
      expect(body?.['output_config']).toEqual({ effort: 'high' });
      expect(body?.['max_tokens']).toBe(8192);
      expect(body).not.toHaveProperty('temperature');
      expect(JSON.stringify(body)).not.toContain('budget_tokens');
    } finally {
      await upstream.close();
    }
  });

  it('adaptive model that can disable sends thinking disabled for none', async () => {
    const upstream = await startUpstream(() => ({ sse: anthropicSse() }));
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      await send(
        transport,
        makeTarget({ protocol: 'anthropic', modelKey: 'claude-opus-4-7' }),
        upstream.root,
        'none',
        { temperature: 0.5 },
      );
      const body = upstream.requests[0]?.body;
      expect(body?.['thinking']).toEqual({ type: 'disabled' });
      expect(body).not.toHaveProperty('output_config');
      expect(body?.['max_tokens']).toBe(8192);
      expect(body).not.toHaveProperty('temperature');
    } finally {
      await upstream.close();
    }
  });

  it('budget model sends thinking enabled + budget_tokens and wire max_tokens floor', async () => {
    const upstream = await startUpstream(() => ({ sse: anthropicSse() }));
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      await send(
        transport,
        makeTarget({ protocol: 'anthropic', modelKey: 'claude-sonnet-4-5' }),
        upstream.root,
        'high',
        { temperature: 0.5 },
      );
      const body = upstream.requests[0]?.body;
      expect(body?.['thinking']).toEqual({ type: 'enabled', budget_tokens: 16384 });
      expect(body?.['max_tokens']).toBe(24576);
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('output_config');
    } finally {
      await upstream.close();
    }
  });
});

describe('wire payloads — Gemini protocol', () => {
  it('gemini-4-neon sends only thinkingLevel (no thinkingBudget)', async () => {
    const upstream = await startUpstream(() => ({ sse: geminiSse() }));
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      await send(
        transport,
        makeTarget({ protocol: 'gemini', modelKey: 'gemini-4-neon' }),
        upstream.root,
        'high',
        { temperature: 0.5 },
      );
      const generationConfig = upstream.requests[0]?.body['generationConfig'] as Record<
        string,
        unknown
      >;
      expect(generationConfig['thinkingConfig']).toEqual({ thinkingLevel: 'high' });
      const thinkingConfig = generationConfig['thinkingConfig'] as Record<string, unknown>;
      expect(thinkingConfig).not.toHaveProperty('thinkingBudget');
      expect(upstream.requests[0]?.body).not.toHaveProperty('temperature');
    } finally {
      await upstream.close();
    }
  });

  it('gemini-2.5-flash sends only thinkingBudget (no thinkingLevel), none -> 0', async () => {
    const upstream = await startUpstream(() => ({ sse: geminiSse() }));
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      const target = makeTarget({ protocol: 'gemini', modelKey: 'gemini-2.5-flash' });
      await send(transport, target, upstream.root, 'medium', { temperature: 0.5 });
      await send(transport, target, upstream.root, 'none', { temperature: 0.5 });
      const [medium, none] = upstream.requests.map(
        (request) => request.body['generationConfig'] as Record<string, unknown>,
      );
      expect(medium?.['thinkingConfig']).toEqual({ thinkingBudget: 4096 });
      expect(medium?.['thinkingConfig']).not.toHaveProperty('thinkingLevel');
      expect(none?.['thinkingConfig']).toEqual({ thinkingBudget: 0 });
      expect(none?.['temperature']).toBe(0.5);
    } finally {
      await upstream.close();
    }
  });
});

describe('400/422 degradation state machine', () => {
  it('unsupported_value downgrades max -> xhigh -> high and succeeds without latching', async () => {
    const upstream = await startUpstream((request, index) => {
      const effort = request.body['reasoning_effort'];
      if (index < 2 && (effort === 'max' || effort === 'xhigh')) {
        return {
          status: 400,
          json: { error: { message: `reasoning_effort: unsupported value '${String(effort)}'` } },
        };
      }
      return { sse: OPENAI_SSE };
    });
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      const target = makeTarget({ protocol: 'openai', modelKey: 'gpt-5.6-sol' });
      const frames = await send(transport, target, upstream.root, 'max');
      expect(frames.some((frame) => frame.type === 'text')).toBe(true);
      expect(upstream.requests.map((request) => request.body['reasoning_effort'])).toEqual([
        'max',
        'xhigh',
        'high',
      ]);
      expect(isTransportParamLatched(target.providerId, target.modelKey, 'reasoning')).toBe(false);
    } finally {
      await upstream.close();
    }
  });

  it('parameter-level rejection (field is not supported) strips once and latches, never downgrades', async () => {
    const upstream = await startUpstream((request, index) => {
      if (index === 0 && 'reasoning_effort' in request.body) {
        return {
          status: 400,
          json: { error: { message: 'reasoning_effort is not supported by this model' } },
        };
      }
      return { sse: OPENAI_SSE };
    });
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      const target = makeTarget({
        protocol: 'openai',
        modelKey: 'gpt-5.6-sol',
        providerId: 'p-field-level',
      });
      await send(transport, target, upstream.root, 'high');
      expect(upstream.requests).toHaveLength(2);
      expect(upstream.requests[0]?.body['reasoning_effort']).toBe('high');
      expect(upstream.requests[1]?.body).not.toHaveProperty('reasoning_effort');
      expect(isTransportParamLatched('p-field-level', 'gpt-5.6-sol', 'reasoning')).toBe(true);
    } finally {
      await upstream.close();
    }
  });

  it('Gemini thinkingBudget invalid-value 400 downgrades high -> medium', async () => {
    const upstream = await startUpstream((request, index) => {
      if (index === 0) {
        return {
          status: 400,
          json: { error: { message: 'Invalid value for thinkingBudget: 999999' } },
        };
      }
      return { sse: geminiSse() };
    });
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      await send(
        transport,
        makeTarget({ protocol: 'gemini', modelKey: 'gemini-2.5-flash' }),
        upstream.root,
        'high',
      );
      expect(upstream.requests).toHaveLength(2);
      const firstConfig = upstream.requests[0]?.body['generationConfig'] as Record<string, unknown>;
      const secondConfig = upstream.requests[1]?.body['generationConfig'] as Record<string, unknown>;
      expect(firstConfig['thinkingConfig']).toEqual({ thinkingBudget: 16384 });
      expect(secondConfig['thinkingConfig']).toEqual({ thinkingBudget: 4096 });
    } finally {
      await upstream.close();
    }
  });

  it('Gemini thinkingLevel invalid-value 400 downgrades high -> medium', async () => {
    const upstream = await startUpstream((request, index) => {
      if (index === 0) {
        return {
          status: 400,
          json: { error: { message: "thinkingLevel: unsupported value 'high'" } },
        };
      }
      return { sse: geminiSse() };
    });
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      await send(
        transport,
        makeTarget({ protocol: 'gemini', modelKey: 'gemini-4-neon' }),
        upstream.root,
        'high',
      );
      expect(upstream.requests).toHaveLength(2);
      const firstConfig = upstream.requests[0]?.body['generationConfig'] as Record<string, unknown>;
      const secondConfig = upstream.requests[1]?.body['generationConfig'] as Record<string, unknown>;
      expect(firstConfig['thinkingConfig']).toEqual({ thinkingLevel: 'high' });
      expect(secondConfig['thinkingConfig']).toEqual({ thinkingLevel: 'medium' });
    } finally {
      await upstream.close();
    }
  });

  it('Gemini thinkingConfig parameter rejection strips thinking and latches', async () => {
    const upstream = await startUpstream((request, index) => {
      if (index === 0 && 'thinkingConfig' in ((request.body['generationConfig'] ?? {}) as object)) {
        return {
          status: 400,
          json: { error: { message: 'thinkingConfig is not supported by this model' } },
        };
      }
      return { sse: geminiSse() };
    });
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      const target = makeTarget({
        protocol: 'gemini',
        modelKey: 'gemini-4-neon',
        providerId: 'p-gemini-config',
      });
      await send(transport, target, upstream.root, 'high');
      expect(upstream.requests).toHaveLength(2);
      const secondConfig = upstream.requests[1]?.body['generationConfig'] as Record<string, unknown> | undefined;
      expect(secondConfig?.['thinkingConfig']).toBeUndefined();
      expect(isTransportParamLatched('p-gemini-config', 'gemini-4-neon', 'reasoning')).toBe(true);
    } finally {
      await upstream.close();
    }
  });

  it('Anthropic output_config.effort parameter rejection strips and latches', async () => {
    const upstream = await startUpstream((request, index) => {
      if (index === 0) {
        return {
          status: 400,
          json: { error: { message: 'output_config.effort is not supported by this model' } },
        };
      }
      return { sse: anthropicSse() };
    });
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      const target = makeTarget({
        protocol: 'anthropic',
        modelKey: 'claude-opus-4-6',
        providerId: 'p-anthropic-effort',
      });
      await send(transport, target, upstream.root, 'high');
      expect(upstream.requests).toHaveLength(2);
      expect(upstream.requests[1]?.body).not.toHaveProperty('output_config');
      expect(upstream.requests[1]?.body).not.toHaveProperty('thinking');
      expect(isTransportParamLatched('p-anthropic-effort', 'claude-opus-4-6', 'reasoning')).toBe(
        true,
      );
    } finally {
      await upstream.close();
    }
  });

  it('parameter_unsupported strips the reasoning parameter, retries once and latches on success', async () => {
    const upstream = await startUpstream((request, index) => {
      if (index === 0 && 'reasoning_effort' in request.body) {
        return {
          status: 400,
          json: {
            error: { message: 'unknown field reasoning_effort is not supported by this relay' },
          },
        };
      }
      return { sse: OPENAI_SSE };
    });
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      const target = makeTarget({
        protocol: 'openai',
        modelKey: 'gpt-5.6-sol',
        providerId: 'p-latch',
      });
      await send(transport, target, upstream.root, 'high');
      expect(upstream.requests).toHaveLength(2);
      expect(upstream.requests[0]?.body['reasoning_effort']).toBe('high');
      expect(upstream.requests[1]?.body).not.toHaveProperty('reasoning_effort');
      expect(isTransportParamLatched('p-latch', 'gpt-5.6-sol', 'reasoning')).toBe(true);

      await send(transport, target, upstream.root, 'high');
      expect(upstream.requests).toHaveLength(3);
      expect(upstream.requests[2]?.body).not.toHaveProperty('reasoning_effort');
    } finally {
      await upstream.close();
    }
  });

  it('does not downgrade to none: lowest thinking tier failure strips instead', async () => {
    const upstream = await startUpstream((request, index) => {
      if (index === 0 && 'reasoning_effort' in request.body) {
        return {
          status: 422,
          json: { error: { message: "reasoning_effort: unsupported value 'high'" } },
        };
      }
      return { sse: OPENAI_SSE };
    });
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      // gpt-5.4 tiers are none/low/medium/high/xhigh: requested low has no lower thinking tier.
      await send(
        transport,
        makeTarget({ protocol: 'openai', modelKey: 'gpt-5.4' }),
        upstream.root,
        'low',
      );
      expect(upstream.requests.map((request) => request.body['reasoning_effort'])).toEqual([
        'low',
        undefined,
      ]);
    } finally {
      await upstream.close();
    }
  });

  it('switches Anthropic adaptive -> budget once and succeeds', async () => {
    const upstream = await startUpstream((request, index) => {
      if (index === 0) {
        return {
          status: 400,
          json: {
            error: { message: 'thinking.type adaptive is not supported by this model' },
          },
        };
      }
      return { sse: anthropicSse() };
    });
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      // Claude 4.6 supports both adaptive and budget modes in the SDK, so the switch reaches
      // the wire (the SDK rewrites budget thinking to adaptive for adaptive-only models).
      await send(
        transport,
        makeTarget({ protocol: 'anthropic', modelKey: 'claude-opus-4-6' }),
        upstream.root,
        'high',
      );
      expect(upstream.requests).toHaveLength(2);
      expect(upstream.requests[0]?.body['thinking']).toEqual({ type: 'adaptive' });
      expect(upstream.requests[1]?.body['thinking']).toEqual({
        type: 'enabled',
        budget_tokens: 16384,
      });
      expect(upstream.requests[1]?.body['max_tokens']).toBe(24576);
    } finally {
      await upstream.close();
    }
  });

  it('switches Anthropic budget -> adaptive once and succeeds', async () => {
    const upstream = await startUpstream((request, index) => {
      if (index === 0) {
        return {
          status: 400,
          json: {
            error: { message: 'budget_tokens is not supported; use adaptive effort instead' },
          },
        };
      }
      return { sse: anthropicSse() };
    });
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      await send(
        transport,
        makeTarget({ protocol: 'anthropic', modelKey: 'claude-sonnet-4-5' }),
        upstream.root,
        'high',
      );
      expect(upstream.requests).toHaveLength(2);
      expect(upstream.requests[1]?.body['thinking']).toEqual({ type: 'adaptive' });
      expect(upstream.requests[1]?.body['output_config']).toEqual({ effort: 'high' });
      expect(upstream.requests[1]?.body['max_tokens']).toBe(8192);
    } finally {
      await upstream.close();
    }
  });

  it('never retries after a frame has been emitted', async () => {
    const upstream = await startUpstream(() => ({
      sse: [{ choices: [{ delta: { content: 'first' } }] }],
      destroyAfterSse: true,
    }));
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      const frames: Array<{ type: string; [key: string]: unknown }> = [];
      let caught: unknown;
      try {
        for await (const frame of transport.stream(
          makeTarget({ protocol: 'openai', modelKey: 'gpt-5.6-sol' }),
          { apiKey: 'k', baseUrl: baseUrl('openai', upstream.root) },
          {
            messages: [{ role: 'user', content: 'hi' }],
            reasoningEffort: 'high',
          },
        )) {
          frames.push(frame);
        }
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeDefined();
      expect(frames.some((frame) => frame.type === 'text')).toBe(true);
      // One attempt only: a retried request after content would duplicate the reply.
      expect(upstream.requests).toHaveLength(1);
    } finally {
      await upstream.close();
    }
  });

  it('caps total attempts at 5 even when every degradation is rejected', async () => {
    const upstream = await startUpstream(() => ({
      status: 400,
      json: { error: { message: 'thinking.type adaptive is not supported; budget_tokens unsupported value' } },
    }));
    try {
      const transport = createModelTransport({ retryDelayMs: 0 });
      await expect(
        send(
          transport,
          makeTarget({ protocol: 'anthropic', modelKey: 'claude-opus-5-6' }),
          upstream.root,
          'max',
        ),
      ).rejects.toBeDefined();
      // Initial adaptive -> mode switch (budget) -> downgrade high? -> strip -> stop within cap.
      expect(upstream.requests.length).toBeLessThanOrEqual(5);
      expect(upstream.requests.length).toBeGreaterThanOrEqual(2);
    } finally {
      await upstream.close();
    }
  });
});
