import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FAKE_UPSTREAM_API_KEY,
  describeLlmGatewayPortContract,
} from '@secondloop/adapter-tests';
import type { ModelCapabilities, ModelTarget } from '@secondloop/core';
import { createEnvModelCatalog } from '../src/catalog.js';
import {
  createSelfhostLlmGateway,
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
          choices: [{ delta: {}, finish_reason: 'stop' }],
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

  const envCatalog = createEnvModelCatalog({
    baseUrl,
    apiKey: FAKE_UPSTREAM_API_KEY,
    model: 'fixture/fast-model',
    imageModel: 'fixture/image-model',
  });
  // The contract suite names the model by its wire key; map that to the env catalogue entry so
  // this fixture still exercises a concrete modelRef now that the gateway no longer silently
  // falls back to the default for an unresolvable reference (Issue #64).
  gateway = createSelfhostLlmGateway({
    llm: {
      baseUrl,
      apiKey: FAKE_UPSTREAM_API_KEY,
      defaultModel: 'fixture/fast-model',
      imageModel: 'fixture/image-model',
    },
    signingSecret: 'test-signing-secret',
    proxyTokenTtlSec: 60,
    resolution: {
      resolve: async (ref) => {
        const direct = await envCatalog.resolve(ref).catch(() => null);
        if (direct !== null) return direct;
        const models = await envCatalog.listModels();
        const named = models.find((model) => model.modelKey === ref);
        return named === undefined ? null : envCatalog.resolve(named.id as 'default:llm').catch(() => null);
      },
      capabilities: (modelId) => envCatalog.capabilities(modelId),
      ready: (refs) => envCatalog.ready(refs),
    },
    resolveSecret: (ref) => envCatalog.resolveSecret(ref),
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
  // The same gateway also owns the sandbox frame contract (`proxy-stream.ts` parses these bytes).
  proxy: () => gateway,
});

describe('Selfhost LLM proxy token', () => {
  it('round-trips its claims through verification', async () => {
    const token = await gateway.issueSandboxProxyToken({
      actorId: 'actor-adapter-tests',
      runId: 'run-1',
      nodeId: 'node-a',
      attempt: 2,
      budget: { maxTokens: 4096 },
    });
    const claims = await gateway.verifySandboxProxyToken(token);
    expect(claims?.runId).toBe('run-1');
    expect(claims?.nodeId).toBe('node-a');
    expect(claims?.attempt).toBe(2);
    // Legacy budget input is ignored; tokens are minted without any cap.
    expect(claims?.budget).toEqual({});
  });

  it('rejects a token whose payload was edited after signing', async () => {
    const token = await gateway.issueSandboxProxyToken({
      actorId: 'actor-adapter-tests',
      runId: 'run-1',
      nodeId: 'node-a',
      attempt: 1,
      budget: { maxTokens: 4096 },
    });
    const [prefix, , signature] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({
        version: 1,
        actorId: 'actor-adapter-tests',
        runId: 'run-1',
        nodeId: 'node-a',
        attempt: 1,
        budget: { maxTokens: 999999 },
        expiresAtSec: Math.floor(Date.now() / 1000) + 600,
      }),
      'utf8',
    ).toString('base64url');

    expect(await gateway.verifySandboxProxyToken(`${prefix}.${forged}.${signature}`)).toBeNull();
  });

  it('refuses a proxy request with no token', async () => {
    const response = await gateway.handleProxyRequest(
      new Request('http://127.0.0.1/api/llm/proxy', { method: 'POST', body: '{}' }),
    );
    expect(response.status).toBe(401);
  });
});

/**
 * A gateway whose model comes from a hand-built resolution port.
 *
 * The production resolution is a database catalogue; here the target is explicit so the request
 * the gateway puts on the wire can be pinned without a database round-trip.
 */
function gatewayWithTarget(params: {
  baseUrl: string;
  protocol?: 'openai' | 'anthropic' | 'gemini';
  capabilities?: ModelCapabilities;
  defaults?: { reasoningEffort?: ModelTarget['defaults']['reasoningEffort']; temperature?: number };
  kind?: 'llm' | 'image';
  modelKey?: string;
}): SelfhostLlmGateway {
  const target: ModelTarget = {
    modelId: 'model-under-test',
    providerId: 'provider-under-test',
    providerName: 'test channel',
    modelKey: params.modelKey ?? 'fixture/fast-model',
    displayName: 'test model',
    kind: params.kind ?? 'llm',
    protocol: params.protocol ?? 'openai',
    capabilities:
      params.capabilities ?? {
        vision: 'unknown',
        toolCall: true,
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: ['text'],
      },
    defaults: params.defaults ?? {},
    enabled: true,
  };
  const imageTarget: ModelTarget = {
    ...target,
    modelId: 'image-under-test',
    modelKey: 'fixture/image-model',
    kind: 'image',
  };
  return createSelfhostLlmGateway({
    llm: {
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'env-agent-key',
      defaultModel: 'env/agent-model',
      imageModel: 'env/image-model',
    },
    signingSecret: 'test-signing-secret',
    proxyTokenTtlSec: 60,
    retryDelayMs: 0,
    resolution: {
      resolve: async (ref) => {
        if (ref === 'default:llm') return target;
        if (ref === 'default:image') return imageTarget;
        return ref === target.modelId || ref === target.modelKey ? target : null;
      },
      capabilities: async () => target.capabilities,
      ready: async () => [],
    },
    // The endpoint rides with the key: ModelTarget deliberately carries neither.
    resolveSecret: async () => ({ apiKey: 'agent-key', baseUrl: params.baseUrl }),
  });
}

describe('profile routing and the 4B light channel', () => {
  /**
   * A recording chat upstream.
   *
   * The contract under test is the *wire* request — endpoint, key, model, folded parameters — so
   * this observes the actual body rather than trusting a stub to have been called with the shape
   * the implementation intended.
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
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`,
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

  it('runs a light call at the model\'s lowest tier and drops the temperature', async () => {
    const upstream = await startChatUpstream();
    try {
      // A model that cannot stop thinking: its lowest physically expressible tier is `low`.
      const gateway = gatewayWithTarget({
        baseUrl: upstream.baseUrl,
        capabilities: {
          vision: 'unknown',
          toolCall: true,
          reasoning: { supported: true, tiers: ['low', 'medium', 'high'] },
          inputModalities: ['text'],
          outputModalities: ['text'],
        },
        defaults: { reasoningEffort: 'high', temperature: 0.9 },
      });

      await gateway.invokeFastNode({
        actorId: 'operator',
        modelRef: '',
        profile: 'light',
        messages: [{ role: 'user', content: 'summarise' }],
        budget: { maxTokens: 256 },
        onDelta: async () => {},
      });

      const sent = upstream.requests[0];
      expect(sent?.authorization).toBe('Bearer agent-key');
      expect(sent?.body['model']).toBe('fixture/fast-model');
      // The main model may run at `high`, but the light channel must not spend that budget.
      expect(sent?.body['reasoning_effort']).toBe('low');
      // A thinking request and a temperature are mutually exclusive on some protocols.
      expect(sent?.body['temperature']).toBeUndefined();
    } finally {
      await upstream.close();
    }
  });

  it('keeps the agent profile on the model\'s own default tier and temperature', async () => {
    const upstream = await startChatUpstream();
    try {
      const gateway = gatewayWithTarget({
        baseUrl: upstream.baseUrl,
        modelKey: 'gpt-5.6-sol',
        capabilities: {
          vision: 'unknown',
          toolCall: true,
          reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
          inputModalities: ['text'],
          outputModalities: ['text'],
        },
        defaults: { reasoningEffort: 'none', temperature: 0.9 },
      });

      await gateway.invokeFastNode({
        actorId: 'operator',
        modelRef: '',
        profile: 'agent',
        messages: [{ role: 'user', content: 'work' }],
        budget: { maxTokens: 256 },
        onDelta: async () => {},
      });

      const sent = upstream.requests[0];
      expect(sent?.body['reasoning_effort']).toBe('none');
      expect(sent?.body['temperature']).toBe(0.9);
    } finally {
      await upstream.close();
    }
  });

  it('treats the legacy fast_text role as the light profile', async () => {
    const upstream = await startChatUpstream();
    try {
      const gateway = gatewayWithTarget({
        baseUrl: upstream.baseUrl,
        capabilities: {
          vision: 'unknown',
          toolCall: true,
          reasoning: { supported: true, tiers: ['low', 'medium', 'high'] },
          inputModalities: ['text'],
          outputModalities: ['text'],
        },
        defaults: { reasoningEffort: 'high', temperature: 0.9 },
      });

      await gateway.invokeFastNode({
        actorId: 'operator',
        modelRef: '',
        role: 'fast_text',
        messages: [{ role: 'user', content: 'summarise' }],
        budget: { maxTokens: 256 },
        onDelta: async () => {},
      });

      const sent = upstream.requests[0];
      expect(sent?.body['reasoning_effort']).toBe('low');
      expect(sent?.body['temperature']).toBeUndefined();
    } finally {
      await upstream.close();
    }
  });

  it('fails explicitly instead of falling back when an explicit model reference does not resolve', async () => {
    const upstream = await startChatUpstream();
    try {
      const gateway = gatewayWithTarget({ baseUrl: upstream.baseUrl });
      await expect(
        gateway.invokeFastNode({
          actorId: 'operator',
          // An unresolvable reference must surface model_unavailable_at_runtime, never silently
          // run on the default or the boot environment model (Issue #64).
          modelRef: 'legacy/gpt-4o-mini',
          profile: 'light',
          messages: [{ role: 'user', content: 'summarise' }],
          budget: {},
          onDelta: async () => {},
        }),
      ).rejects.toMatchObject({ code: 'model_unavailable_at_runtime' });
      expect(upstream.requests).toEqual([]);
    } finally {
      await upstream.close();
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
    budget: { maxTokens: 4096 },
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
