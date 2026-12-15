import { describe, expect, it } from 'vitest';
import { createSelfhostLlmGateway } from '../src/llm-gateway.js';

/**
 * Silent upstream retries and the gateway-side step backstop.
 *
 * Both are behaviours a real network produces and a happy-path contract test never sees, so
 * they are pinned here with an injected `fetch`: a transient 5xx or a dropped connection must
 * be retried without surfacing, a hard 4xx must fail at once, and the per-(run,node,attempt)
 * request count must cut off a runaway loop one request past `maxSteps`.
 */

function okSse(delta = 'hello'): Response {
  const frames =
    `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\n` +
    'data: [DONE]\n\n';
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function makeGateway(fetchImpl: typeof fetch) {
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

describe('handleProxyRequest step backstop', () => {
  async function tokenFor(gateway: ReturnType<typeof makeGateway>, maxSteps: number) {
    return gateway.issueSandboxProxyToken({
      actorId: 'a',
      runId: 'run-x',
      nodeId: 'node-y',
      attempt: 1,
      budget: { maxSteps, maxTokens: 100, timeoutSec: 30 },
    });
  }

  function proxyRequest(token: string): Request {
    return new Request('http://control/api/llm/proxy', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
  }

  it('rejects once the per-(run,node,attempt) request count exceeds maxSteps + 1', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return okSse('ok');
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);
    const token = await tokenFor(gateway, 2);

    // maxSteps 2 allows 3 logical requests; the 4th is refused before any upstream call.
    for (let index = 0; index < 3; index += 1) {
      const response = await gateway.handleProxyRequest(proxyRequest(token));
      await response.text();
    }
    const fourth = await gateway.handleProxyRequest(proxyRequest(token));
    const body = await fourth.text();
    expect(body).toContain('步骤执行超过安全步数上限');
    expect(calls).toBe(3);
  });

  it('retries a transient 502 before relaying', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls <= 2) return new Response(null, { status: 502 });
      return okSse('relayed');
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);
    const token = await tokenFor(gateway, 15);

    const response = await gateway.handleProxyRequest(proxyRequest(token));
    const body = await response.text();
    expect(body).toContain('relayed');
    expect(calls).toBe(3);
  });
});
