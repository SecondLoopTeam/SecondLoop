import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FAKE_UPSTREAM_API_KEY,
  describeLlmGatewayPortContract,
} from '@secondloop/adapter-tests';
import { createSelfhostLlmGateway, type SelfhostLlmGateway } from '../src/llm-gateway.js';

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
    llm: { baseUrl, apiKey: FAKE_UPSTREAM_API_KEY, defaultModel: 'fixture/fast-model' },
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

  it('draws through the image endpoint and wraps the base64 in the images shape', async () => {
    const token = await gateway.issueSandboxProxyToken({
      actorId: 'actor-adapter-tests',
      runId: 'run-image',
      nodeId: 'card',
      attempt: 1,
      budget: { maxSteps: 15, maxTokens: 4096, timeoutSec: 60 },
    });

    // A stand-in for the magpie image MCP: one JSON-RPC call that returns an image part.
    const imageServer = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => imageServer.listen(0, '127.0.0.1', resolve));
    const imageAddress = imageServer.address() as AddressInfo;

    try {
      const imageGateway = createSelfhostLlmGateway({
        llm: {
          baseUrl,
          apiKey: FAKE_UPSTREAM_API_KEY,
          defaultModel: 'fixture/fast-model',
          imageEndpoint: `http://127.0.0.1:${String(imageAddress.port)}/mcp`,
        },
        signingSecret: 'test-signing-secret',
        proxyTokenTtlSec: 60,
      });
      const imageToken = await imageGateway.issueSandboxProxyToken({
        actorId: 'actor-adapter-tests',
        runId: 'run-image',
        nodeId: 'card',
        attempt: 1,
        budget: { maxSteps: 15, maxTokens: 4096, timeoutSec: 60 },
      });

      const response = await imageGateway.handleImageRequest(
        new Request('http://control/api/llm/proxy/images', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${imageToken}` },
          body: JSON.stringify({ prompt: 'a calm lake' }),
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { data?: Array<{ b64_json?: string }> };
      expect(body.data?.[0]?.b64_json).toBe('aGVsbG8=');
    } finally {
      await new Promise<void>((resolve) => imageServer.close(() => resolve()));
    }
  });
});
