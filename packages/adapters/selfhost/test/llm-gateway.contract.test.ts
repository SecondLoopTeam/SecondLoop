import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FAKE_UPSTREAM_API_KEY,
  describeLlmGatewayPortContract,
} from '@secondloop/adapter-tests';
import {
  createSelfhostLlmGateway,
  type LlmCredentialSnapshot,
  type SelfhostLlmGateway,
} from '../src/llm-gateway.js';

/**
 * The gateway's upstream is an OpenAI-compatible HTTP endpoint, so the suite runs against a
 * real loopback server speaking SSE. A stubbed `fetch` would prove the parser works on
 * strings this test already formatted; a socket-level server proves it works on frames the
 * way a provider actually chunks them, including a split across TCP writes.
 */

const REPLY_WORDS = ['Adapter', 'contract:', 'the', 'fast', 'node', 'streamed', 'this', 'reply.'];

let server: Server;
let gateway: SelfhostLlmGateway;
let baseUrl = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url !== '/v1/chat/completions') {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    // Drain the request body; the assertions are about the response path.
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });

      const frames: string[] = [];
      for (const [index, word] of REPLY_WORDS.entries()) {
        const delta = index === 0 ? word : ` ${word}`;
        frames.push(
          `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`,
        );
      }
      // The real provider sends `"usage": null` on ordinary content chunks before the
      // final one carries the totals. A parser that only rejects `undefined` dereferences
      // that null and fails the whole node mid-stream, which is what happened against
      // apihub on the first golden-flow run.
      frames.push(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: ' ' } }],
          usage: null,
        })}\n\n`,
      );
      frames.push(
        `data: ${JSON.stringify({
          choices: [{ delta: {} }],
          usage: { prompt_tokens: 11, completion_tokens: 8 },
        })}\n\n`,
      );
      frames.push('data: [DONE]\n\n');

      // Write the whole stream in one call, then a final chunk split mid-frame: the parser
      // must buffer the partial frame instead of erroring on it.
      const payload = frames.join('');
      const cut = payload.length - 12;
      res.write(payload.slice(0, cut));
      setTimeout(() => {
        res.end(payload.slice(cut));
      }, 5);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}/v1`;

  gateway = createSelfhostLlmGateway({
    llm: {
      baseUrl,
      apiKey: FAKE_UPSTREAM_API_KEY,
      defaultModel: 'fixture/fast-model',
      imageModel: 'fixture/image-model',
    },
    signingSecret: 'test-signing-secret',
    proxyTokenTtlSec: 60,
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});

describeLlmGatewayPortContract('selfhost openai-compatible proxy', () => gateway, {
  upstreamApiKey: FAKE_UPSTREAM_API_KEY,
});

describe('Selfhost LLM proxy token', () => {
  it('round-trips its claims through verification', () => {
    const token = gateway.issueSandboxProxyToken({
      actorId: 'actor-adapter-tests',
      runId: 'run-1',
      nodeId: 'node-a',
      attempt: 2,
      budget: { maxSteps: 15, maxTokens: 4096, timeoutSec: 180 },
    });
    return token.then((value) => {
      const claims = gateway.verifySandboxProxyToken(value);
      expect(claims?.runId).toBe('run-1');
      expect(claims?.nodeId).toBe('node-a');
      expect(claims?.attempt).toBe(2);
      expect(claims?.budget.maxTokens).toBe(4096);
    });
  });

  it('rejects a token whose payload was edited after signing', async () => {
    const token = await gateway.issueSandboxProxyToken({
      actorId: 'actor-adapter-tests',
      runId: 'run-1',
      nodeId: 'node-a',
      attempt: 1,
      budget: { maxSteps: 15, maxTokens: 4096, timeoutSec: 180 },
    });
    const [prefix, , signature] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({
        version: 1,
        actorId: 'actor-adapter-tests',
        runId: 'run-1',
        nodeId: 'node-a',
        attempt: 1,
        budget: { maxSteps: 15, maxTokens: 999999, timeoutSec: 180 },
        expiresAtSec: Math.floor(Date.now() / 1000) + 600,
      }),
      'utf8',
    ).toString('base64url');

    expect(gateway.verifySandboxProxyToken(`${prefix}.${forged}.${signature}`)).toBeNull();
  });

  it('refuses a proxy request with no token', async () => {
    const response = await gateway.handleProxyRequest(
      new Request('http://127.0.0.1/api/llm/proxy', { method: 'POST', body: '{}' }),
    );
    expect(response.status).toBe(401);
  });
});

describe('role routing and advanced params', () => {
  /**
   * A recording chat upstream.
   *
   * The contract under test is the *wire* request — which endpoint, which key, which model,
   * which folded parameters — so this observes the actual body rather than trusting a stub
   * to have been called with the shape the implementation intended.
   */
  async function startChatUpstream(): Promise<{
    baseUrl: string;
    requests: Array<{ url: string; authorization: string; body: Record<string, unknown> }>;
    close: () => Promise<void>;
  }> {
    const requests: Array<{ url: string; authorization: string; body: Record<string, unknown> }> =
      [];
    const chatServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        requests.push({
          url: req.url ?? '',
          authorization: req.headers.authorization ?? '',
          body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>),
        });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((resolve) => {
      chatServer.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });
    const address = chatServer.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
      requests,
      close: () =>
        new Promise<void>((resolve) => {
          chatServer.close(() => {
            resolve();
          });
        }),
    };
  }

  function gatewayWithSnapshot(snapshot: LlmCredentialSnapshot): SelfhostLlmGateway {
    return createSelfhostLlmGateway({
      llm: {
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: 'env-agent-key',
        defaultModel: 'env/agent-model',
        imageModel: 'env/image-model',
      },
      signingSecret: 'test-signing-secret',
      proxyTokenTtlSec: 60,
      resolveCredentials: async () => snapshot,
    });
  }

  it('sends a fast step to the fast-text role when one is configured', async () => {
    const agentUpstream = await startChatUpstream();
    const fastUpstream = await startChatUpstream();
    try {
      const roleGateway = gatewayWithSnapshot({
        baseUrl: agentUpstream.baseUrl,
        apiKey: 'agent-key',
        defaultModel: 'agent/model-large',
        advancedParams: { reasoningEffort: 'high', temperature: 0.9 },
        fastTextBaseUrl: fastUpstream.baseUrl,
        fastTextApiKey: 'fast-key',
        fastTextModel: 'fast/model-small',
        fastTextAdvancedParams: { temperature: 0.2 },
        imageModel: 'agent/image',
      });

      await roleGateway.invokeFastNode({
        actorId: 'operator',
        modelRef: '',
        role: 'fast_text',
        messages: [{ role: 'user', content: 'summarise' }],
        budget: { maxSteps: 1, maxTokens: 256, timeoutSec: 30 },
        onDelta: async () => {},
      });

      expect(agentUpstream.requests).toHaveLength(0);
      const sent = fastUpstream.requests[0];
      expect(sent?.authorization).toBe('Bearer fast-key');
      expect(sent?.body['model']).toBe('fast/model-small');
      // The fast role's own folded block wins; inheriting the agent's would apply a
      // temperature the operator only set for the expensive model.
      expect(sent?.body['temperature']).toBe(0.2);
      expect(sent?.body['reasoning_effort']).toBeUndefined();
    } finally {
      await agentUpstream.close();
      await fastUpstream.close();
    }
  });

  it('falls back to the agent role when fast-text is not configured', async () => {
    const agentUpstream = await startChatUpstream();
    try {
      const fallbackGateway = gatewayWithSnapshot({
        baseUrl: agentUpstream.baseUrl,
        apiKey: 'agent-key',
        defaultModel: 'agent/model-large',
        advancedParams: { reasoningEffort: 'medium' },
        imageModel: 'agent/image',
      });

      await fallbackGateway.invokeFastNode({
        actorId: 'operator',
        modelRef: '',
        role: 'fast_text',
        messages: [{ role: 'user', content: 'summarise' }],
        budget: { maxSteps: 1, maxTokens: 256, timeoutSec: 30 },
        onDelta: async () => {},
      });

      const sent = agentUpstream.requests[0];
      expect(sent?.authorization).toBe('Bearer agent-key');
      expect(sent?.body['model']).toBe('agent/model-large');
      expect(sent?.body['reasoning_effort']).toBe('medium');
      // Temperature was left blank by the operator, so nothing may be sent: a provider
      // that never heard of the field rejects the whole call rather than ignoring it.
      expect(sent?.body['temperature']).toBeUndefined();
    } finally {
      await agentUpstream.close();
    }
  });
});

const IMAGE_BASE64 = Buffer.from('fake-png-bytes').toString('base64');

interface ImageUpstreamRequest {
  url: string;
  authorization: string;
  body: Record<string, unknown>;
}

interface ImageUpstream {
  baseUrl: string;
  requests: ImageUpstreamRequest[];
  close: () => Promise<void>;
}

/**
 * A stand-in for an OpenAI-compatible image upstream.
 *
 * Loopback HTTP rather than a stubbed `fetch`: the contract under test is the wire request
 * — path, `model`, `response_format` — and a stub would let the test invent that shape
 * instead of observing what the gateway actually sends.
 */
async function startImageUpstream(
  respond: (request: ImageUpstreamRequest) => { status: number; body: unknown },
): Promise<ImageUpstream> {
  const requests: ImageUpstreamRequest[] = [];
  const imageServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const request: ImageUpstreamRequest = {
        url: req.url ?? '',
        authorization: req.headers.authorization ?? '',
        body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>),
      };
      requests.push(request);
      const answer = respond(request);
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => {
    imageServer.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = imageServer.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        imageServer.close(() => {
          resolve();
        });
      }),
  };
}

function imageGatewayFor(imageBaseUrl: string): SelfhostLlmGateway {
  return createSelfhostLlmGateway({
    llm: {
      baseUrl: imageBaseUrl,
      apiKey: FAKE_UPSTREAM_API_KEY,
      defaultModel: 'fixture/fast-model',
      imageModel: 'fixture/image-model',
    },
    signingSecret: 'test-signing-secret',
    proxyTokenTtlSec: 60,
  });
}

async function requestImage(
  imageGateway: SelfhostLlmGateway,
  payload: Record<string, unknown>,
): Promise<Response> {
  const token = await imageGateway.issueSandboxProxyToken({
    actorId: 'actor-adapter-tests',
    runId: 'run-image',
    nodeId: 'card',
    attempt: 1,
    budget: { maxSteps: 15, maxTokens: 4096, timeoutSec: 60 },
  });
  return imageGateway.handleImageRequest(
    new Request('http://control/api/llm/proxy/images', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    }),
  );
}

describe('image egress', () => {
  it('refuses a request without a valid job token', async () => {
    const response = await gateway.handleImageRequest(
      new Request('http://control/api/llm/proxy/images', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer forged' },
        body: JSON.stringify({ prompt: 'a calm lake' }),
      }),
    );
    expect(response.status).toBe(401);
  });

  it('posts to the OpenAI images endpoint with the configured model', async () => {
    const upstream = await startImageUpstream(() => ({
      status: 200,
      body: { created: 1, data: [{ b64_json: IMAGE_BASE64 }] },
    }));

    try {
      const response = await requestImage(imageGatewayFor(upstream.baseUrl), {
        prompt: 'a calm lake',
        size: '1024x1024',
      });
      expect(response.status).toBe(200);

      expect(upstream.requests).toHaveLength(1);
      const sent = upstream.requests[0];
      expect(sent?.url).toBe('/v1/images/generations');
      expect(sent?.authorization).toBe(`Bearer ${FAKE_UPSTREAM_API_KEY}`);
      expect(sent?.body['model']).toBe('fixture/image-model');
      expect(sent?.body['prompt']).toBe('a calm lake');
      expect(sent?.body['n']).toBe(1);
      expect(sent?.body['size']).toBe('1024x1024');
      expect(sent?.body['response_format']).toBe('b64_json');

      const body = (await response.json()) as { data?: Array<{ b64_json?: string }> };
      const returned = Buffer.from(body.data?.[0]?.b64_json ?? '', 'base64');
      expect(returned.equals(Buffer.from(IMAGE_BASE64, 'base64'))).toBe(true);
    } finally {
      await upstream.close();
    }
  });

  it('fails explicitly when the upstream rejects the request', async () => {
    const upstream = await startImageUpstream(() => ({
      status: 400,
      body: { error: { message: 'size is not supported' } },
    }));

    try {
      const response = await requestImage(imageGatewayFor(upstream.baseUrl), {
        prompt: 'a calm lake',
      });
      expect(response.status).toBe(502);
      // No size was asked for, so none may be sent: a provider rejects one it cannot honour.
      expect(upstream.requests[0]?.body['size']).toBeUndefined();
      const body = (await response.json()) as { error?: { message?: string } };
      expect(body.error?.message).toContain('400');
      expect(body.error?.message).toContain('size is not supported');
    } finally {
      await upstream.close();
    }
  });

  it('fails explicitly when the upstream returns no image', async () => {
    const upstream = await startImageUpstream(() => ({ status: 200, body: { data: [] } }));

    try {
      const response = await requestImage(imageGatewayFor(upstream.baseUrl), {
        prompt: 'a calm lake',
      });
      expect(response.status).toBe(502);
      const body = (await response.json()) as { error?: { message?: string } };
      expect(body.error?.message).toContain('b64_json');
    } finally {
      await upstream.close();
    }
  });
});
