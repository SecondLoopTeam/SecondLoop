import { describe, expect, it } from 'vitest';
import {
  createSelfhostLlmGateway,
  MODEL_REQUEST_TIMEOUT_ENV,
  type SelfhostLlmGateway,
} from '../src/llm-gateway.js';

/**
 * Reasoning/thinking extraction + caller-owned cancellation (Issue #35 WP-B).
 *
 * `parseOpenAiFrame` must pull a reasoning delta out of whichever vendor key a provider uses
 * (`reasoning_content`, `reasoning`, `thinking`) without ever mixing it into `outputText`, and
 * the gateway (`AbortSignal.any([params.signal, timeout])`) must let a caller's `stop` abort the
 * upstream request. A stub fetch returning an SSE `Response` exercises the real parser loop.
 */

function gatewayWith(fetchImpl: typeof fetch): SelfhostLlmGateway {
  return createSelfhostLlmGateway({
    llm: { baseUrl: 'http://upstream.local', apiKey: 'k', defaultModel: 'm', imageModel: '' },
    signingSecret: 'test-signing-secret',
    proxyTokenTtlSec: 60,
    fetchImpl,
    retryDelayMs: 0,
  });
}

function sseResponse(frames: unknown[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
      }
      // A real provider always closes with a finish reason. Only add one when the case itself
      // did not, so a case that asserts `finish_reason: 'length'` keeps that verdict.
      const hasFinish = frames.some((frame) => {
        const choices = (frame as { choices?: Array<{ finish_reason?: unknown }> }).choices;
        const reason = choices?.[0]?.finish_reason;
        return typeof reason === 'string' && reason !== '';
      });
      if (!hasFinish) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
          ),
        );
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('llm gateway reasoning extraction', () => {
  it('reads reasoning from reasoning_content / reasoning / thinking and keeps outputText content-only', async () => {
    const gateway = gatewayWith(async () =>
      sseResponse([
        { choices: [{ delta: { reasoning_content: '先想' } }] },
        { choices: [{ delta: { reasoning: '再想' } }] },
        // A relay that spells the reasoning key `thinking`. The transport's wire hop renames it
        // to `reasoning_content` before the SDK parser sees it (Issue #62 P1-6).
        { choices: [{ delta: { thinking: '三想' } }] },
        { choices: [{ delta: { content: '答案' } }] },
        { choices: [{ delta: {} }], usage: { prompt_tokens: 3, completion_tokens: 2 } },
      ]),
    );
    const reasoning: string[] = [];
    const deltas: string[] = [];
    const result = await gateway.invokeFastNode({
      actorId: 'op',
      modelRef: '',
      messages: [{ role: 'user', content: 'hi' }],
      budget: { maxTokens: 128 },
      onDelta: async (delta) => {
        deltas.push(delta);
      },
      onReasoning: async (delta) => {
        reasoning.push(delta);
      },
    });

    expect(reasoning).toEqual(['先想', '再想', '三想']);
    expect(deltas).toEqual(['答案']);
    expect(result.outputText).toBe('答案');
    expect(result.reasoningText).toBe('先想再想三想');
  });

  it('never calls onReasoning and omits reasoningText when the model streams none', async () => {
    const gateway = gatewayWith(async () =>
      sseResponse([
        { choices: [{ delta: { content: '普通' } }] },
        { choices: [{ delta: { content: '回复' } }] },
      ]),
    );
    let reasoningCalls = 0;
    const result = await gateway.invokeFastNode({
      actorId: 'op',
      modelRef: '',
      messages: [{ role: 'user', content: 'hi' }],
      budget: { maxTokens: 128 },
      onDelta: async () => {},
      onReasoning: async () => {
        reasoningCalls += 1;
      },
    });
    expect(reasoningCalls).toBe(0);
    expect(result.outputText).toBe('普通回复');
    expect(result.reasoningText).toBeUndefined();
  });

  it('surfaces a request-timeout abort with the timeout reason (TimeoutError), not a generic abort', async () => {
    const previous = process.env[MODEL_REQUEST_TIMEOUT_ENV];
    process.env[MODEL_REQUEST_TIMEOUT_ENV] = '25';
    try {
      const gateway = gatewayWith(async () => {
        // A stream that never sends a frame: only the 25ms request budget can end it.
        const stream = new ReadableStream<Uint8Array>({ start() {} });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      });
      await expect(
        gateway.invokeFastNode({
          actorId: 'op',
          modelRef: '',
          messages: [{ role: 'user', content: 'hi' }],
          budget: { maxTokens: 128 },
          onDelta: async () => {},
        }),
      ).rejects.toMatchObject({ name: 'TimeoutError' });
    } finally {
      if (previous === undefined) delete process.env[MODEL_REQUEST_TIMEOUT_ENV];
      else process.env[MODEL_REQUEST_TIMEOUT_ENV] = previous;
    }
  });

  it('combines the caller signal with the request timeout so a stop aborts the upstream fetch', async () => {
    let observedSignal: AbortSignal | undefined;
    const gateway = gatewayWith(async (_url, init) => {
      observedSignal = init?.signal as AbortSignal;
      // A body that stays open until the fetch signal aborts, then errors the reader.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          observedSignal?.addEventListener('abort', () => {
            controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });

    const controller = new AbortController();
    const pending = gateway.invokeFastNode({
      actorId: 'op',
      modelRef: '',
      messages: [{ role: 'user', content: 'hi' }],
      budget: { maxTokens: 128 },
      onDelta: async () => {},
      signal: controller.signal,
    });
    // The gateway must have wrapped the caller signal (not used it raw); aborting the caller
    // propagates through AbortSignal.any to the fetch signal the stub observes.
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    expect(observedSignal?.aborted).toBe(true);
  });

  it('ignores a legacy budget.maxTokens and never sends max_tokens upstream', async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const gateway = gatewayWith(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse([
        { choices: [{ delta: { content: 'ok' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]);
    });
    await gateway.invokeFastNode({
      actorId: 'op',
      modelRef: '',
      messages: [{ role: 'user', content: 'hi' }],
      budget: { maxTokens: 8192 },
      onDelta: async () => {},
    });
    expect(capturedBody).toBeDefined();
    expect(capturedBody).not.toHaveProperty('max_tokens');
  });

  it('keeps finish_reason=length when a later chunk carries an empty finish_reason', async () => {
    const gateway = gatewayWith(async () =>
      sseResponse([
        { choices: [{ delta: { content: '{"summary":"cut' } }] },
        { choices: [{ delta: {}, finish_reason: 'length' }] },
        { choices: [{ delta: {}, finish_reason: '' }] },
        { choices: [{ delta: {} }], usage: { prompt_tokens: 9, completion_tokens: 4096 } },
      ]),
    );
    const result = await gateway.invokeFastNode({
      actorId: 'op',
      modelRef: '',
      messages: [{ role: 'user', content: 'hi' }],
      budget: {},
      onDelta: async () => {},
    });
    expect(result.finishReason).toBe('length');
  });

  it('omits max_tokens for an empty budget and forwards the upstream finish_reason', async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const gateway = gatewayWith(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse([
        { choices: [{ delta: { reasoning_content: '先想' } }] },
        { choices: [{ delta: { content: '{"summary":"cut' } }] },
        { choices: [{ delta: {}, finish_reason: 'length' }] },
        { choices: [{ delta: {} }], usage: { prompt_tokens: 9, completion_tokens: 4096 } },
      ]);
    });
    const result = await gateway.invokeFastNode({
      actorId: 'op',
      modelRef: '',
      messages: [{ role: 'user', content: 'hi' }],
      budget: {},
      onDelta: async () => {},
    });
    expect(capturedBody).toBeDefined();
    expect(capturedBody).not.toHaveProperty('max_tokens');
    expect(result.outputText).toBe('{"summary":"cut');
    expect(result.finishReason).toBe('length');
  });
});
