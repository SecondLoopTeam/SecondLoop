import { describe, expect, it } from 'vitest';
import type { ModelTarget } from '@secondloop/core';
import type {
  ModelTransport,
  StreamRequest,
  TransportFrame,
  TransportSecret,
} from '@secondloop/adapters-selfhost';
import {
  AUTH_WALL_VISION_CACHE_MAX,
  AUTH_WALL_VISION_MAX_PER_SESSION,
  AUTH_WALL_VISION_MAX_PER_STEP,
  AUTH_WALL_VISION_MIN_INTERVAL_MS,
  AUTH_WALL_VISION_TIMEOUT_MS,
  createAuthWallAdjudicator,
} from './auth-wall-adjudicator.js';

function target(overrides: Partial<ModelTarget> = {}): ModelTarget {
  return {
    modelId: 'm1',
    providerId: 'p1',
    providerName: 'DeepSeek',
    modelKey: 'deepseek-chat',
    displayName: 'DeepSeek Chat',
    kind: 'llm',
    protocol: 'openai',
    capabilities: {
      vision: 'true',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
    },
    defaults: {},
    enabled: true,
    ...overrides,
  };
}

const secret: TransportSecret = { apiKey: 'test-key', baseUrl: 'https://api.example.com/v1' };

interface TransportStub {
  transport: ModelTransport;
  requests: { target: ModelTarget; secret: TransportSecret; req: StreamRequest }[];
}

function transportWith(
  handler: (req: StreamRequest, target: ModelTarget) => AsyncIterable<TransportFrame>,
): TransportStub {
  const requests: TransportStub['requests'] = [];
  const transport: ModelTransport = {
    stream(t, s, req) {
      requests.push({ target: t, secret: s, req });
      return handler(req, t);
    },
    async generateImage() {
      throw new Error('unused');
    },
    async listModels() {
      return [];
    },
    async probeText() {
      return { ok: true, message: 'ok' };
    },
  };
  return { transport, requests };
}

function textFrames(chunks: string[], usage?: { promptTokens: number; completionTokens: number }): AsyncIterable<TransportFrame> {
  return (async function* () {
    for (const delta of chunks) {
      yield { type: 'text', delta } as TransportFrame;
    }
    if (usage !== undefined) {
      yield { type: 'usage', ...usage };
    }
    yield { type: 'finish', reason: 'stop' };
  })();
}

function request(overrides: Partial<Parameters<ReturnType<typeof createAuthWallAdjudicator>['adjudicate']>[0]> = {}) {
  return {
    sessionId: 'sess-1',
    stepKey: 'step-1',
    url: 'https://example.com/feed',
    screenshotBase64: 'aGVsbG8=',
    mimeType: 'image/jpeg',
    screenshotHash: 'a1b2c3d4e5f60718',
    kind: 'login_modal',
    confidence: 'medium' as const,
    edge: 'right',
    ...overrides,
  };
}

describe('Issue #112 L3b auth-wall visual adjudicator', () => {
  it('constants satisfy the reviewed defaults', () => {
    expect(AUTH_WALL_VISION_TIMEOUT_MS).toBe(4_000);
    expect(AUTH_WALL_VISION_MAX_PER_STEP).toBe(3);
    expect(AUTH_WALL_VISION_MAX_PER_SESSION).toBe(6);
    expect(AUTH_WALL_VISION_MIN_INTERVAL_MS).toBe(3_000);
    expect(AUTH_WALL_VISION_CACHE_MAX).toBe(32);
  });

  it('asks the current model for strict small JSON with the screenshot and stops early on complete JSON', async () => {
    const stub = transportWith(() =>
      textFrames(
        ['{"blocking":"yes",', '"confidence":"high",', '"reason":"确有登录遮罩"}', ' trailing'],
        { promptTokens: 88, completionTokens: 9 },
      ),
    );
    const adjudicator = createAuthWallAdjudicator({
      transport: stub.transport,
      resolveModel: async () => ({ target: target(), secret }),
    });
    const result = await adjudicator.adjudicate(request());
    expect(result.blocking).toBe('yes');
    expect(result.confidence).toBe('high');
    expect(result.reason).toBe('确有登录遮罩');
    expect(result.state).toBe('done');
    expect(result.modelId).toBe('deepseek-chat');
    expect(result.screenshotHash).toBe('a1b2c3d4e5f60718');
    expect(stub.requests).toHaveLength(1);
    const sent = stub.requests[0]!.req;
    expect(sent.messages).toEqual([
      {
        role: 'user',
        content: [
          expect.objectContaining({ type: 'text' }),
          {
            type: 'image_url',
            image_url: { url: 'data:image/jpeg;base64,aGVsbG8=' },
          },
        ],
      },
    ]);
    expect(sent.temperature).toBe(0);
    expect(sent.timeoutMs).toBe(4_000);
    // P1-8: the upstream request signal is aborted before returning on complete JSON.
    expect(sent.signal?.aborted).toBe(true);
  });

  it('normalises optional fields and truncates reason to <=20 chars; malformed JSON degrades to parse_error', async () => {
    const shortReason = '一'.repeat(40);
    const ok = createAuthWallAdjudicator({
      transport: transportWith(() =>
        textFrames([JSON.stringify({ blocking: 'no', confidence: 'medium', reason: shortReason })]),
      ).transport,
      resolveModel: async () => ({ target: target(), secret }),
    });
    const parsed = await ok.adjudicate(request());
    expect(parsed.blocking).toBe('no');
    expect(parsed.reason?.length).toBe(20);

    const bad = createAuthWallAdjudicator({
      transport: transportWith(() => textFrames(['not json at all'])).transport,
      resolveModel: async () => ({ target: target(), secret }),
    });
    const malformed = await bad.adjudicate(request());
    expect(malformed.blocking).toBe('unknown');
    expect(malformed.confidence).toBe('low');
    expect(malformed.state).toBe('error');
    expect(malformed.errorKind).toBe('parse_error');
  });

  it('degrades to timeout without throwing, even when the stream ignores the abort signal', async () => {
    const stub = transportWith((req) => {
      return (async function* () {
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) resolve();
          else req.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
      })();
    });
    const adjudicator = createAuthWallAdjudicator({
      transport: stub.transport,
      resolveModel: async () => ({ target: target(), secret }),
      timeoutMs: 25,
    });
    const result = await adjudicator.adjudicate(request());
    expect(result.blocking).toBe('unknown');
    expect(result.state).toBe('error');
    expect(result.errorKind).toBe('timeout');
  });

  it('latches unsupported vision on 400/422 capability rejection and skips the rest of the session', async () => {
    let resolveCalls = 0;
    const stub = transportWith(() => {
      throw Object.assign(new Error('unsupported image input'), {
        statusCode: 422,
        responseBody: 'model does not support image input',
      });
      // unreachable, satisfies generator return type
      return textFrames([]);
    });
    const adjudicator = createAuthWallAdjudicator({
      transport: stub.transport,
      resolveModel: async () => {
        resolveCalls += 1;
        return { target: target(), secret };
      },
    });
    const first = await adjudicator.adjudicate(request());
    expect(first.state).toBe('unsupported');
    expect(first.errorKind).toBe('unsupported');
    expect(first.unsupportedVision).toBe(true);
    const second = await adjudicator.adjudicate(
      request({ url: 'https://example.com/other', screenshotHash: 'bbbbbbbbbbbbbbbb' }),
    );
    expect(second.state).toBe('unsupported');
    expect(resolveCalls).toBe(1);
    expect(stub.requests).toHaveLength(1);
  });

  it('degrades when no model is resolved', async () => {
    const stub = transportWith(() => textFrames(['{}']));
    const adjudicator = createAuthWallAdjudicator({
      transport: stub.transport,
      resolveModel: async () => null,
    });
    const result = await adjudicator.adjudicate(request());
    expect(result.blocking).toBe('unknown');
    expect(result.state).toBe('error');
    expect(result.errorKind).toBe('model_error');
    expect(stub.requests).toHaveLength(0);
  });

  it('enforces max 3 per step, max 6 per session and a 3s per-URL interval', async () => {
    let nowMs = 0;
    const stub = transportWith(() =>
      textFrames(['{"blocking":"no","confidence":"high","reason":"no wall"}']),
    );
    const adjudicator = createAuthWallAdjudicator({
      transport: stub.transport,
      resolveModel: async () => ({ target: target(), secret }),
      now: () => nowMs,
    });

    // Same URL inside the 3s interval -> budget, no transport call.
    await adjudicator.adjudicate(request({ stepKey: 's1', url: 'https://a.test/', screenshotHash: 'aaaaaaaaaaaaaaaa' }));
    nowMs = 1_000;
    const throttled = await adjudicator.adjudicate(
      request({ stepKey: 's1', url: 'https://a.test/', screenshotHash: 'bbbbbbbbbbbbbbbb' }),
    );
    expect(throttled.state).toBe('budget');
    expect(throttled.errorKind).toBe('budget');
    expect(stub.requests).toHaveLength(1);

    // Step budget: 3 calls max per stepKey (different URLs avoid interval).
    nowMs = 3_000;
    await adjudicator.adjudicate(request({ stepKey: 's1', url: 'https://a.test/', screenshotHash: 'bbbbbbbbbbbbbbbb' }));
    nowMs = 3_000;
    await adjudicator.adjudicate(request({ stepKey: 's1', url: 'https://b.test/', screenshotHash: 'cccccccccccccccc' }));
    const stepCapped = await adjudicator.adjudicate(
      request({ stepKey: 's1', url: 'https://c.test/', screenshotHash: 'dddddddddddddddd' }),
    );
    expect(stepCapped.state).toBe('budget');
    expect(stub.requests).toHaveLength(3);

    // New step can run up to the session cap of 6.
    await adjudicator.adjudicate(request({ stepKey: 's2', url: 'https://d.test/', screenshotHash: 'eeeeeeeeeeeeeeee' }));
    await adjudicator.adjudicate(request({ stepKey: 's2', url: 'https://e.test/', screenshotHash: 'ffffffffffffffff' }));
    await adjudicator.adjudicate(request({ stepKey: 's2', url: 'https://f.test/', screenshotHash: '1111111111111111' }));
    expect(stub.requests).toHaveLength(6);
    const sessionCapped = await adjudicator.adjudicate(
      request({ stepKey: 's3', url: 'https://g.test/', screenshotHash: '2222222222222222' }),
    );
    expect(sessionCapped.state).toBe('budget');
    expect(stub.requests).toHaveLength(6);
  });

  it('caches by (url, screenshotHash) and evicts the oldest entry beyond the cache cap', async () => {
    let nowMs = 0;
    const stub = transportWith(() =>
      textFrames(['{"blocking":"no","confidence":"high","reason":"no wall"}']),
    );
    const adjudicator = createAuthWallAdjudicator({
      transport: stub.transport,
      resolveModel: async () => ({ target: target(), secret }),
      now: () => nowMs,
      maxPerStep: 100,
      maxPerSession: 100,
      cacheMax: 2,
    });
    await adjudicator.adjudicate(request({ url: 'https://a.test/', screenshotHash: 'aaaaaaaaaaaaaaaa' }));
    nowMs = 1_000;
    const cached = await adjudicator.adjudicate(
      request({ url: 'https://a.test/', screenshotHash: 'aaaaaaaaaaaaaaaa' }),
    );
    expect(cached.cached).toBe(true);
    expect(stub.requests).toHaveLength(1);
    await adjudicator.adjudicate(request({ url: 'https://b.test/', screenshotHash: 'bbbbbbbbbbbbbbbb' }));
    await adjudicator.adjudicate(request({ url: 'https://c.test/', screenshotHash: 'cccccccccccccccc' }));
    expect(stub.requests).toHaveLength(3);
    // a.test entry was evicted; after the 3s same-URL interval it re-queries.
    nowMs = 4_000;
    const again = await adjudicator.adjudicate(
      request({ url: 'https://a.test/', screenshotHash: 'aaaaaaaaaaaaaaaa' }),
    );
    expect(again.cached).toBeUndefined();
    expect(stub.requests).toHaveLength(4);
  });
});


describe('Issue #112 review rework adjudicator hardening', () => {
  it('P1-7: returns unsupported without calling transport.stream when the resolved model declares vision=false', async () => {
    let resolveCalls = 0;
    const stub = transportWith(() => textFrames(['{"blocking":"no","confidence":"high"}']));
    const textOnly = target({
      capabilities: {
        ...target().capabilities,
        vision: 'false',
      },
    });
    const adjudicator = createAuthWallAdjudicator({
      transport: stub.transport,
      resolveModel: async () => {
        resolveCalls += 1;
        return { target: textOnly, secret };
      },
    });
    const first = await adjudicator.adjudicate(request());
    expect(first.state).toBe('unsupported');
    expect(first.errorKind).toBe('unsupported');
    expect(first.unsupportedVision).toBe(true);
    expect(stub.requests).toHaveLength(0);
    const second = await adjudicator.adjudicate(
      request({ url: 'https://example.com/other', screenshotHash: 'bbbbbbbbbbbbbbbb' }),
    );
    expect(second.state).toBe('unsupported');
    expect(resolveCalls).toBe(1);
    expect(stub.requests).toHaveLength(0);
  });

  it('P0-2: absorbs an async AbortError from the losing stream promise after timeout (no unhandled rejection)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let seenSignal: AbortSignal | undefined;
      const stub = transportWith((req) => {
        seenSignal = req.signal;
        return (async function* () {
          await new Promise<void>((resolve) => {
            if (req.signal?.aborted) resolve();
            else req.signal?.addEventListener('abort', () => setTimeout(resolve, 10), { once: true });
          });
          throw Object.assign(new Error('stream aborted after timeout'), { name: 'AbortError' });
        })();
      });
      const adjudicator = createAuthWallAdjudicator({
        transport: stub.transport,
        resolveModel: async () => ({ target: target(), secret }),
        timeoutMs: 20,
      });
      const result = await adjudicator.adjudicate(request());
      expect(result.state).toBe('error');
      expect(result.errorKind).toBe('timeout');
      expect(seenSignal?.aborted).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('P1-2: reserves per-step budget synchronously before the first await (concurrent calls capped at 3)', async () => {
    const stub = transportWith(() =>
      textFrames(['{"blocking":"no","confidence":"high","reason":"none"}']),
    );
    const adjudicator = createAuthWallAdjudicator({
      transport: stub.transport,
      resolveModel: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { target: target(), secret };
      },
    });
    const urls = ['a', 'b', 'c', 'd', 'e'];
    const results = await Promise.all(
      urls.map((name, i) =>
        adjudicator.adjudicate(
          request({
            stepKey: 'step-concurrent',
            url: `https://${name}.test/page`,
            screenshotHash: String(i).repeat(16),
            sessionId: 'sess-concurrent',
          }),
        ),
      ),
    );
    expect(stub.requests).toHaveLength(3);
    expect(results.filter((result) => result.state === 'budget')).toHaveLength(2);
  });

  it('P1-2: deduplicates in-flight requests with the same (session, normalised url, screenshotHash)', async () => {
    let resolveCalls = 0;
    const stub = transportWith(() =>
      textFrames(['{"blocking":"no","confidence":"high","reason":"none"}']),
    );
    const adjudicator = createAuthWallAdjudicator({
      transport: stub.transport,
      resolveModel: async () => {
        resolveCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { target: target(), secret };
      },
    });
    const first = adjudicator.adjudicate(
      request({ url: 'https://a.test/page?one=1', screenshotHash: 'aaaaaaaaaaaaaaaa' }),
    );
    const second = adjudicator.adjudicate(
      request({ url: 'https://a.test/page?two=2', screenshotHash: 'aaaaaaaaaaaaaaaa' }),
    );
    const [r1, r2] = await Promise.all([first, second]);
    expect(resolveCalls).toBe(1);
    expect(stub.requests).toHaveLength(1);
    expect(r1.state).toBe('done');
    expect(r2.state).toBe('done');
  });

  it('P2-6: clearSession releases per-session budget and unsupported latch state', async () => {
    const stub = transportWith(() => {
      throw Object.assign(new Error('unsupported image input'), {
        statusCode: 422,
        responseBody: 'model does not support image input',
      });
      return textFrames([]);
    });
    const adjudicator = createAuthWallAdjudicator({
      transport: stub.transport,
      resolveModel: async () => ({ target: target(), secret }),
    });
    await adjudicator.adjudicate(request());
    const latched = await adjudicator.adjudicate(
      request({ url: 'https://example.com/other', screenshotHash: 'bbbbbbbbbbbbbbbb' }),
    );
    expect(latched.state).toBe('unsupported');
    adjudicator.clearSession('sess-1');
    await adjudicator.adjudicate(
      request({ url: 'https://example.com/other', screenshotHash: 'bbbbbbbbbbbbbbbb' }),
    );
    expect(stub.requests.length).toBeGreaterThanOrEqual(2);
  });

  it('P2-7: normalises URL query/fragment before cache and throttle keys', async () => {
    let nowMs = 0;
    const stub = transportWith(() =>
      textFrames(['{"blocking":"no","confidence":"high","reason":"none"}']),
    );
    const adjudicator = createAuthWallAdjudicator({
      transport: stub.transport,
      resolveModel: async () => ({ target: target(), secret }),
      now: () => nowMs,
    });
    await adjudicator.adjudicate(
      request({ url: 'https://a.test/page?secret=1#one', screenshotHash: 'aaaaaaaaaaaaaaaa' }),
    );
    nowMs = 1_000;
    const cached = await adjudicator.adjudicate(
      request({ url: 'https://a.test/page?other=2#two', screenshotHash: 'aaaaaaaaaaaaaaaa' }),
    );
    expect(cached.cached).toBe(true);
    expect(stub.requests).toHaveLength(1);
  });
});
