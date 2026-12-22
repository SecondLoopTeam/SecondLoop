import { describe, expect, it } from 'vitest';
import type { NodeBudget } from '@secondloop/core';
import {
  createSelfhostLlmGateway,
  DEFAULT_IMAGE_REQUEST_TIMEOUT_MS,
  DEFAULT_MODEL_REQUEST_TIMEOUT_MS,
  resolveImageRequestTimeoutMs,
  resolveModelRequestTimeoutMs,
} from '../src/llm-gateway.js';
import { deriveSecret, hmacSha256Base64Url } from '../src/signing.js';

const TEST_SIGNING_SECRET = 'unit-test-signing-secret';

/**
 * Silent upstream retries, token renewal and the removed cumulative token budget.
 *
 * Retries are pinned with an injected `fetch`: a transient 5xx or a dropped connection must
 * be retried without surfacing, and a hard 4xx must fail at once. Issue #30 removed the
 * cumulative token soft/hard budget, so these also pin that a long step keeps making
 * requests, that the `usage` frame survives, and that an expired token is accepted while
 * its job is active and rejected once the job is gone.
 */

function okSse(delta = 'hello', promptTokens = 3, completionTokens = 2): Response {
  const frames =
    `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } })}\n\n` +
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
  options: {
    proxyTokenTtlSec?: number;
    isJobActive?: (claims: { runId: string; nodeId: string; attempt: number }) => Promise<boolean>;
  } = {},
) {
  return createSelfhostLlmGateway({
    llm: {
      baseUrl: 'http://upstream.test/v1',
      apiKey: 'sk-test',
      defaultModel: 'fixture/model',
      imageModel: 'fixture/image',
    },
    signingSecret: TEST_SIGNING_SECRET,
    proxyTokenTtlSec: options.proxyTokenTtlSec ?? 60,
    fetchImpl,
    // The whole point: run the retry path instantly.
    retryDelayMs: 0,
    ...(options.isJobActive === undefined ? {} : { isJobActive: options.isJobActive }),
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
    budget: { maxTokens: 100, ...budget },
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
      budget: { maxTokens: 100 },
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
        budget: { maxTokens: 100 },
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
      budget: { maxTokens: 100 },
      onDelta: async () => {},
    });
    expect(result.outputText).toBe('ok');
    expect(calls).toBe(2);
  });
});

describe('single-request timeouts (Issue #30)', () => {
  it('defaults to 5 minutes for models and 10 minutes for images', () => {
    expect(DEFAULT_MODEL_REQUEST_TIMEOUT_MS).toBe(300_000);
    expect(DEFAULT_IMAGE_REQUEST_TIMEOUT_MS).toBe(600_000);
    expect(resolveModelRequestTimeoutMs({})).toBe(300_000);
    expect(resolveImageRequestTimeoutMs({})).toBe(600_000);
  });

  it('honours env overrides and ignores invalid values', () => {
    expect(
      resolveModelRequestTimeoutMs({ SECONDLOOP_MODEL_REQUEST_TIMEOUT_MS: '120000' }),
    ).toBe(120_000);
    expect(resolveModelRequestTimeoutMs({ SECONDLOOP_MODEL_REQUEST_TIMEOUT_MS: '0' })).toBe(
      300_000,
    );
    expect(
      resolveImageRequestTimeoutMs({ SECONDLOOP_IMAGE_REQUEST_TIMEOUT_MS: '900000' }),
    ).toBe(900_000);
    expect(resolveImageRequestTimeoutMs({ SECONDLOOP_IMAGE_REQUEST_TIMEOUT_MS: 'nope' })).toBe(
      600_000,
    );
  });
});

describe('handleProxyRequest has no cumulative token budget (Issue #30)', () => {
  it('does not stop at a request count: a long step keeps making requests', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return okSse('ok', 1, 1);
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);
    const token = await tokenFor(gateway);

    for (let index = 0; index < 6; index += 1) {
      const response = await gateway.handleProxyRequest(proxyRequest(token));
      const body = await response.text();
      expect(body).toContain('"delta":"ok"');
      expect(body).not.toContain('为保护费用');
    }
    expect(calls).toBe(6);
  });

  it('still yields the usage frame for the cost readout', async () => {
    const fetchImpl = (async () => okSse('ok', 7, 5)) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);
    const token = await tokenFor(gateway);

    const body = await (await gateway.handleProxyRequest(proxyRequest(token))).text();
    expect(body).toContain('"usage":{"promptTokens":7,"completionTokens":5}');
    expect(body).toContain('"done":true');
  });

  it('ignores legacy budget.maxTokens on proxy requests and never sends max_tokens', async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return okSse('ok');
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);
    const token = await tokenFor(gateway, { maxTokens: 8192 });
    const claims = await gateway.verifySandboxProxyToken(token);
    expect(claims?.budget).toEqual({});

    await (await gateway.handleProxyRequest(proxyRequest(token))).text();
    expect(capturedBody).toBeDefined();
    expect(capturedBody).not.toHaveProperty('max_tokens');
  });

  it('ignores maxTokens on a pre-upgrade token whose claims still carry it', async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return okSse('ok');
    }) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl);
    const encoded = Buffer.from(
      JSON.stringify({
        version: 1,
        actorId: 'a',
        runId: 'run-x',
        nodeId: 'node-y',
        attempt: 1,
        budget: { maxTokens: 8192 },
        expiresAtSec: Math.floor(Date.now() / 1000) + 600,
      }),
      'utf8',
    ).toString('base64url');
    const signature = hmacSha256Base64Url(
      deriveSecret(TEST_SIGNING_SECRET, 'sandbox-proxy-token'),
      encoded,
    );
    const legacyToken = `slpx.${encoded}.${signature}`;
    expect((await gateway.verifySandboxProxyToken(legacyToken))?.budget.maxTokens).toBe(8192);

    await (await gateway.handleProxyRequest(proxyRequest(legacyToken))).text();
    expect(capturedBody).toBeDefined();
    expect(capturedBody).not.toHaveProperty('max_tokens');
  });
});

describe('active-job token renewal (Issue #30)', () => {
  it('rejects an unexpired token immediately once its job is no longer active (P1-4)', async () => {
    const fetchImpl = (async () => okSse('ok')) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl, {
      proxyTokenTtlSec: 60,
      isJobActive: async () => false,
    });
    const token = await tokenFor(gateway);
    expect(await gateway.verifySandboxProxyToken(token)).toBeNull();
    const response = await gateway.handleProxyRequest(proxyRequest(token));
    expect(response.status).toBe(401);
  });

  it('checks the active-job authority inside the unexpired window and accepts an active job', async () => {
    let checks = 0;
    const fetchImpl = (async () => okSse('alive')) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl, {
      proxyTokenTtlSec: 60,
      isJobActive: async () => {
        checks += 1;
        return true;
      },
    });
    const token = await tokenFor(gateway);
    const claims = await gateway.verifySandboxProxyToken(token);
    expect(claims?.runId).toBe('run-x');
    expect(checks).toBe(1);
    const response = await gateway.handleProxyRequest(proxyRequest(token));
    expect(response.status).toBe(200);
    expect(checks).toBe(2);
  });

  it('fails closed when the active-job check throws', async () => {
    const fetchImpl = (async () => okSse('ok')) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl, {
      proxyTokenTtlSec: 60,
      isJobActive: async () => {
        throw new Error('db unavailable');
      },
    });
    const token = await tokenFor(gateway);
    expect(await gateway.verifySandboxProxyToken(token)).toBeNull();
    const response = await gateway.handleProxyRequest(proxyRequest(token));
    expect(response.status).toBe(401);
  });

  it('falls back to expiry when no active-job authority is injected', async () => {
    const fetchImpl = (async () => okSse('ok')) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl, { proxyTokenTtlSec: 60 });
    const token = await tokenFor(gateway);
    expect(await gateway.verifySandboxProxyToken(token)).not.toBeNull();
    const response = await gateway.handleProxyRequest(proxyRequest(token));
    expect(response.status).toBe(200);
  });

  it('rejects an expired token when its job is no longer active', async () => {
    const fetchImpl = (async () => okSse('ok')) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl, {
      proxyTokenTtlSec: -5,
      isJobActive: async () => false,
    });
    const token = await tokenFor(gateway);
    expect(await gateway.verifySandboxProxyToken(token)).toBeNull();
    const response = await gateway.handleProxyRequest(proxyRequest(token));
    expect(response.status).toBe(401);
  });

  it('rejects an expired token when no active-job check is injected', async () => {
    const fetchImpl = (async () => okSse('ok')) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl, { proxyTokenTtlSec: -5 });
    const token = await tokenFor(gateway);
    expect(await gateway.verifySandboxProxyToken(token)).toBeNull();
  });

  it('accepts an expired token while its job is active', async () => {
    const seen: Array<{ runId: string; nodeId: string; attempt: number }> = [];
    const fetchImpl = (async () => okSse('renewed')) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl, {
      proxyTokenTtlSec: -5,
      isJobActive: async (claims) => {
        seen.push(claims);
        return claims.runId === 'run-x' && claims.nodeId === 'node-y' && claims.attempt === 1;
      },
    });
    const token = await tokenFor(gateway);

    const claims = await gateway.verifySandboxProxyToken(token);
    expect(claims?.runId).toBe('run-x');
    expect(claims?.nodeId).toBe('node-y');

    const response = await gateway.handleProxyRequest(proxyRequest(token));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('renewed');
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen[0]).toMatchObject({ runId: 'run-x', nodeId: 'node-y', attempt: 1 });
  });

  it('accepts an expired token for image generation while its job is active', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('png').toString('base64') }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    const gateway = makeGateway(fetchImpl, {
      proxyTokenTtlSec: -5,
      isJobActive: async () => true,
    });
    const token = await tokenFor(gateway);
    const response = await gateway.handleImageRequest(
      new Request('http://control/api/llm/proxy/images', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ prompt: 'a cat' }),
      }),
    );
    expect(response.status).toBe(200);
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
      budget: { maxTokens: 100 },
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
        budget: { maxTokens: 100 },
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
