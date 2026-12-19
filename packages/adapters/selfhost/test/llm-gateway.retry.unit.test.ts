import { describe, expect, it, vi } from 'vitest';
import type { NodeBudget } from '@secondloop/core';
import { createSelfhostLlmGateway, resolveStepTokenLimits } from '../src/llm-gateway.js';

/**
 * Silent upstream retries and the cumulative token budget.
 *
 * Both are behaviours a real network produces and a happy-path contract test never sees, so
 * they are pinned here with an injected `fetch`: a transient 5xx or a dropped connection must
 * be retried without surfacing, a hard 4xx must fail at once, and the per-(run,node,attempt)
 * token total must raise the soft signal once and hard-stop with a Chinese error.
 */

function okSse(delta = 'hello', promptTokens = 3, completionTokens = 2): Response {
  const frames =
    `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } })}\n\n` +
    'data: [DONE]\n\n';
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function makeGateway(
  fetchImpl: typeof fetch,
  onBudgetSoftLimit?: (event: { tokens: number; softLimit: number; hardLimit: number }) => void,
) {
  return createSelfhostLlmGateway({
    llm: {
      baseUrl: 'http://upstream.test/v1',
      apiKey: 'sk-test',
      defaultModel: 'fixture/model',
      imageModel: 'fixture/image',
    },
    signingSecret: 'unit-test-signing-secret',
    proxyTokenTtlSec: 60,
    fetchImpl,
    // The whole point: run the retry path instantly.
    retryDelayMs: 0,
    ...(onBudgetSoftLimit === undefined ? {} : { onBudgetSoftLimit }),
  });
}

async function tokenFor(
  gateway: ReturnType<typeof makeGateway>,
  budget: Partial<NodeBudget> = {},
) {
  return gateway.issueSandboxProxyToken({
    actorId: 'a',
    runId: 'run-x',
    nodeId: 'node-y',
    attempt: 1,
    budget: { maxSteps: 15, maxTokens: 100, timeoutSec: 30, ...budget },
  });
}

function proxyRequest(token: string): Request {
  return new Request('http://control/api/llm/proxy', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  });
}

describe('invokeFastNode upstream retry', () => {
  it('recovers silently after two transient 503s', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls <= 2) return new Response(null, { status: 503 });
      return okSse('recovered');
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);

    const result = await gateway.invokeFastNode({
      actorId: 'a',
      modelRef: '',
      role: 'agent',
      messages: [{ role: 'user', content: 'hi' }],
      budget: { maxSteps: 15, maxTokens: 100, timeoutSec: 30 },
      onDelta: async () => {},
    });

    expect(result.outputText).toBe('recovered');
    expect(calls).toBe(3);
  });

  it('fails at once on a 401 without retrying', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response('nope', { status: 401 });
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);

    await expect(
      gateway.invokeFastNode({
        actorId: 'a',
        modelRef: '',
        role: 'agent',
        messages: [{ role: 'user', content: 'hi' }],
        budget: { maxSteps: 15, maxTokens: 100, timeoutSec: 30 },
        onDelta: async () => {},
      }),
    ).rejects.toThrow(/401/u);
    expect(calls).toBe(1);
  });

  it('retries a network failure then succeeds', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      return okSse('ok');
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);

    const result = await gateway.invokeFastNode({
      actorId: 'a',
      modelRef: '',
      role: 'agent',
      messages: [{ role: 'user', content: 'hi' }],
      budget: { maxSteps: 15, maxTokens: 100, timeoutSec: 30 },
      onDelta: async () => {},
    });
    expect(result.outputText).toBe('ok');
    expect(calls).toBe(2);
  });
});

describe('handleProxyRequest cumulative token budget', () => {
  it('does not stop at a request count: a long step keeps making requests when tokens are fine', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return okSse('ok', 1, 1);
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);
    // maxSteps is 1 on purpose: it must have no effect any more.
    const token = await tokenFor(gateway, { maxSteps: 1, maxTotalTokens: 1_000 });

    for (let index = 0; index < 6; index += 1) {
      const response = await gateway.handleProxyRequest(proxyRequest(token));
      const body = await response.text();
      expect(body).toContain('"delta":"ok"');
      expect(body).not.toContain('为保护费用');
    }
    expect(calls).toBe(6);
  });

  it('fires the soft signal once when accumulated tokens cross the soft limit', async () => {
    let calls = 0;
    const softEvents: Array<{ tokens: number; softLimit: number; hardLimit: number }> = [];
    const fetchImpl = (async () => {
      calls += 1;
      return okSse('ok', 40, 20); // 60 tokens per request
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl, (event) => softEvents.push(event));
    const token = await tokenFor(gateway, { maxTotalTokens: 100 }); // soft 100, hard 150

    const first = await (await gateway.handleProxyRequest(proxyRequest(token))).text();
    expect(first).not.toContain('budgetSoftExceeded');
    expect(softEvents).toHaveLength(0);

    const second = await (await gateway.handleProxyRequest(proxyRequest(token))).text();
    // 60 + 60 = 120: soft crossed, hard not yet.
    expect(second).toContain('budgetSoftExceeded');
    expect(second).not.toContain('为保护费用');
    expect(softEvents).toEqual([
      expect.objectContaining({ tokens: 120, softLimit: 100, hardLimit: 150 }),
    ]);

    // Crossing again must not re-notify.
    const third = await (await gateway.handleProxyRequest(proxyRequest(token))).text();
    expect(third).toContain('"delta":"ok"');
    expect(softEvents).toHaveLength(1);
    expect(calls).toBe(3);
  });

  it('hard-stops with a Chinese error once accumulated tokens reach 1.5x the soft limit', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return okSse('ok', 80, 40); // 120 tokens per request
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);
    const token = await tokenFor(gateway, { maxTotalTokens: 100 }); // hard 150

    await (await gateway.handleProxyRequest(proxyRequest(token))).text(); // 120, below hard
    const crossing = await (await gateway.handleProxyRequest(proxyRequest(token))).text(); // 240
    expect(crossing).toContain('为保护费用，本步骤累计消耗已达上限');
    expect(crossing).toContain('240');
    expect(calls).toBe(2);

    // The next request is refused before reaching upstream at all.
    const blocked = await (await gateway.handleProxyRequest(proxyRequest(token))).text();
    expect(blocked).toContain('为保护费用，本步骤累计消耗已达上限');
    expect(calls).toBe(2);
  });

  it('reclaims an expired counter so a fresh token for the same step starts at zero', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
      let calls = 0;
      const fetchImpl = (async () => {
        calls += 1;
        return okSse('ok', 80, 40);
      }) as unknown as typeof fetch;
      const gateway = makeGateway(fetchImpl);
      const first = await tokenFor(gateway, { maxTotalTokens: 100 });
      // Spend past the hard cap (150) so the counter is over the ceiling.
      await (await gateway.handleProxyRequest(proxyRequest(first))).text();
      const blocked = await (await gateway.handleProxyRequest(proxyRequest(first))).text();
      expect(blocked).toContain('为保护费用');
      // Past the token TTL the old counter entry expires and must be reclaimed.
      vi.setSystemTime(new Date('2030-01-01T00:02:00.000Z'));
      const fresh = await tokenFor(gateway, { maxTotalTokens: 100 });
      const response = await gateway.handleProxyRequest(proxyRequest(fresh));
      const body = await response.text();
      expect(body).not.toContain('为保护费用');
      expect(body).toContain('"delta":"ok"');
      // first request + crossing request + the fresh request after expiry
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('resolveStepTokenLimits', () => {
  it('defaults to 1.5M soft / 2.25M hard and honours env override', () => {
    expect(resolveStepTokenLimits(undefined, {})).toEqual({
      softLimit: 1_500_000,
      hardLimit: 2_250_000,
    });
    expect(
      resolveStepTokenLimits(undefined, { SECONDLOOP_STEP_MAX_TOTAL_TOKENS: '1000' }),
    ).toEqual({ softLimit: 1000, hardLimit: 1500 });
    // An explicit budget wins over env; invalid values fall through.
    expect(
      resolveStepTokenLimits(
        { maxTotalTokens: 400 },
        { SECONDLOOP_STEP_MAX_TOTAL_TOKENS: '1000' },
      ),
    ).toEqual({ softLimit: 400, hardLimit: 600 });
    expect(resolveStepTokenLimits({ maxTotalTokens: 0 }, {})).toEqual({
      softLimit: 1_500_000,
      hardLimit: 2_250_000,
    });
  });
});

describe('handleProxyRequest error handling', () => {
  it('returns an SSE error frame on a persistent network failure', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);
    const token = await gateway.issueSandboxProxyToken({
      actorId: 'a',
      runId: 'run-n',
      nodeId: 'node-n',
      attempt: 1,
      budget: { maxSteps: 3, maxTokens: 100, timeoutSec: 30 },
    });
    const response = await gateway.handleProxyRequest(
      new Request('http://control/api/llm/proxy', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('upstream request failed');
    // One try plus the two silent retries.
    expect(calls).toBe(3);
  });

  it('does not retry an aborted / timed-out upstream request', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      throw error;
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);
    await expect(
      gateway.invokeFastNode({
        actorId: 'a',
        modelRef: '',
        role: 'agent',
        messages: [{ role: 'user', content: 'hi' }],
        budget: { maxSteps: 15, maxTokens: 100, timeoutSec: 1 },
        onDelta: async () => {},
      }),
    ).rejects.toThrow(/timeout|aborted/iu);
    expect(calls).toBe(1);
  });

  it('retries a transient 502 before relaying', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls <= 2) return new Response(null, { status: 502 });
      return okSse('relayed');
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);
    const token = await tokenFor(gateway);

    const response = await gateway.handleProxyRequest(proxyRequest(token));
    const body = await response.text();
    expect(body).toContain('relayed');
    expect(calls).toBe(3);
  });
});

describe('getStepUsage', () => {
  it('splits prompt/completion tokens and model calls per step attempt', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return okSse('ok', 7, 5);
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);
    const token = await tokenFor(gateway, { maxTotalTokens: 10_000 });

    // No calls yet: nothing observed for the key.
    expect(gateway.getStepUsage('run-x', 'node-y', 1)).toBeUndefined();

    await (await gateway.handleProxyRequest(proxyRequest(token))).text();
    await (await gateway.handleProxyRequest(proxyRequest(token))).text();

    expect(calls).toBe(2);
    expect(gateway.getStepUsage('run-x', 'node-y', 1)).toEqual({
      promptTokens: 14,
      completionTokens: 10,
      sandboxSeconds: 0,
      modelCalls: 2,
    });
    // Attempt is part of the key: another attempt has no usage of its own.
    expect(gateway.getStepUsage('run-x', 'node-y', 2)).toBeUndefined();
  });
});
