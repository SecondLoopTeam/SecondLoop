import type {
  InvokeFastNodeParams,
  InvokeFastNodeResult,
  IssueSandboxProxyTokenParams,
  LlmGatewayPort,
  NodeBudget,
  UsageReport,
} from '@secondloop/core';
import type { LlmConfig } from './config.js';
import { deriveSecret, hmacSha256Base64Url } from './signing.js';

/**
 * Control-plane LLM gateway: the only place an upstream credential exists.
 *
 * Two responsibilities that must not be confused. `invokeFastNode` is the trusted path —
 * the control plane itself calls the provider and streams deltas to the canvas.
 * `issueSandboxProxyToken` is the untrusted path — the sandbox gets a short-lived,
 * job-scoped, HMAC-signed handle instead of a key, and the proxy endpoint below exchanges
 * it for real upstream traffic while enforcing the node's token budget.
 */

/** What a sandbox proxy token asserts. Deliberately contains no credential material. */
export interface SandboxProxyTokenClaims {
  version: 1;
  actorId: string;
  runId: string;
  nodeId: string;
  attempt: number;
  budget: NodeBudget;
  /** Unix seconds. */
  expiresAtSec: number;
}

export interface SelfhostLlmGatewayOptions {
  llm: LlmConfig;
  /** Root secret; the proxy-token subkey is derived from it. */
  signingSecret: string;
  /** Lifetime of a proxy token. A sandbox job outliving it simply fails its next call. */
  proxyTokenTtlSec: number;
  /** Injected for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

export interface SelfhostLlmGateway extends LlmGatewayPort {
  /** Verify a token presented to the proxy endpoint. Returns null on any defect. */
  verifySandboxProxyToken(token: string): SandboxProxyTokenClaims | null;
  /**
   * Control-plane HTTP entry for the sandbox's model egress. Speaks the frame format
   * `packages/skill-runner/src/proxy-stream.ts` parses: `data: {delta|done|usage|error}`.
   */
  handleProxyRequest(request: Request): Promise<Response>;
}

const TOKEN_PREFIX = 'slpx';

export function createSelfhostLlmGateway(
  options: SelfhostLlmGatewayOptions,
): SelfhostLlmGateway {
  const fetchImpl = options.fetchImpl ?? fetch;
  const tokenSecret = deriveSecret(options.signingSecret, 'sandbox-proxy-token');

  function signPayload(encodedPayload: string): string {
    return hmacSha256Base64Url(tokenSecret, encodedPayload);
  }

  function upstreamUrl(path: string): string {
    return `${options.llm.baseUrl.replace(/\/+$/u, '')}/${path.replace(/^\/+/u, '')}`;
  }

  function verifyToken(token: string): SandboxProxyTokenClaims | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [prefix, encoded, signature] = parts;
    if (prefix !== TOKEN_PREFIX || encoded === undefined || signature === undefined) return null;
    // Compare the HMAC before parsing: a forged payload must not reach the JSON parser.
    if (signPayload(encoded) !== signature) return null;

    let claims: SandboxProxyTokenClaims;
    try {
      claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SandboxProxyTokenClaims;
    } catch {
      return null;
    }
    if (claims.version !== 1) return null;
    if (claims.expiresAtSec * 1000 < Date.now()) return null;
    return claims;
  }

  return {
    async invokeFastNode(params: InvokeFastNodeParams): Promise<InvokeFastNodeResult> {
      const response = await fetchImpl(upstreamUrl('chat/completions'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.llm.apiKey}`,
        },
        body: JSON.stringify({
          model: params.modelRef || options.llm.defaultModel,
          messages: params.messages,
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: params.budget.maxTokens,
        }),
        signal: AbortSignal.timeout(params.budget.timeoutSec * 1000),
      });

      if (!response.ok || response.body === null) {
        const detail = await response.text().catch(() => '');
        throw new Error(
          `llm upstream responded ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 512)}`}`,
        );
      }

      const pieces: string[] = [];
      let usage: UsageReport = emptyUsage();
      for await (const chunk of readOpenAiSse(response.body)) {
        if (chunk.delta !== '') {
          pieces.push(chunk.delta);
          // Awaited on purpose: the caller persists each delta to the event log, and the
          // contract is that no delta is still in flight when the call resolves.
          await params.onDelta(chunk.delta);
        }
        if (chunk.usage !== undefined) usage = chunk.usage;
      }

      return {
        outputText: pieces.join(''),
        usage: { ...usage, modelCalls: Math.max(1, usage.modelCalls) },
      };
    },

    async issueSandboxProxyToken(params: IssueSandboxProxyTokenParams): Promise<string> {
      const claims: SandboxProxyTokenClaims = {
        version: 1,
        actorId: params.actorId,
        runId: params.runId,
        nodeId: params.nodeId,
        attempt: params.attempt,
        budget: params.budget,
        expiresAtSec: Math.floor(Date.now() / 1000) + options.proxyTokenTtlSec,
      };
      const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
      return `${TOKEN_PREFIX}.${encoded}.${signPayload(encoded)}`;
    },

    verifySandboxProxyToken(token: string): SandboxProxyTokenClaims | null {
      return verifyToken(token);
    },

    async handleProxyRequest(request: Request): Promise<Response> {
      if (request.method !== 'POST') {
        return new Response('method not allowed', { status: 405 });
      }
      const header = request.headers.get('authorization') ?? '';
      const token = /^Bearer\s+(.+)$/iu.exec(header.trim())?.[1]?.trim() ?? '';
      const claims = verifyToken(token);
      if (claims === null) {
        return new Response('unauthorized', { status: 401 });
      }

      const body = (await request.json().catch(() => null)) as {
        modelRef?: unknown;
        messages?: unknown;
      } | null;
      if (body === null || !Array.isArray(body.messages)) {
        return new Response('bad request', { status: 400 });
      }
      const modelRef = typeof body.modelRef === 'string' ? body.modelRef : '';

      const upstream = await fetchImpl(upstreamUrl('chat/completions'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.llm.apiKey}`,
        },
        body: JSON.stringify({
          model: modelRef || options.llm.defaultModel,
          messages: body.messages,
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: claims.budget.maxTokens,
        }),
        signal: AbortSignal.timeout(claims.budget.timeoutSec * 1000),
      });

      if (!upstream.ok || upstream.body === null) {
        const detail = await upstream.text().catch(() => '');
        return sseResponse(async function* relayError() {
          yield { error: `upstream ${upstream.status}: ${detail.slice(0, 512)}` };
        });
      }

      return sseResponse(async function* relay() {
        let completionTokens = 0;
        let promptTokens = 0;
        let sawUsage = false;
        for await (const chunk of readOpenAiSse(upstream.body as ReadableStream<Uint8Array>)) {
          if (chunk.delta !== '') {
            yield { delta: chunk.delta };
          }
          if (chunk.usage !== undefined) {
            sawUsage = true;
            promptTokens = chunk.usage.promptTokens;
            completionTokens = chunk.usage.completionTokens;
          }
        }
        if (sawUsage) {
          yield { usage: { promptTokens, completionTokens } };
        }
        yield { done: true };
      });
    },
  };
}

interface OpenAiChunk {
  delta: string;
  usage?: UsageReport;
}

/**
 * Parse an OpenAI-compatible SSE stream into deltas.
 *
 * Frames are `\n\n`-separated and a trailing partial frame stays buffered: a provider that
 * flushes mid-frame must not turn into a parse error.
 */
async function* readOpenAiSse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<OpenAiChunk, void, undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value !== undefined) buffer += decoder.decode(value, { stream: true });

    let separator = buffer.indexOf('\n\n');
    while (separator !== -1) {
      const frame = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      separator = buffer.indexOf('\n\n');
      const chunk = parseOpenAiFrame(frame);
      if (chunk !== null) yield chunk;
    }
  }
  const tail = parseOpenAiFrame(buffer);
  if (tail !== null) yield tail;
}

function parseOpenAiFrame(frame: string): OpenAiChunk | null {
  const dataLines = frame
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim());
  if (dataLines.length === 0) return null;
  const payload = dataLines.join('\n');
  if (payload === '[DONE]') return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;

  const record = parsed as {
    choices?: Array<{ delta?: { content?: unknown } }>;
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
  };
  const delta = record.choices?.[0]?.delta?.content;
  const usage = record.usage;
  const chunk: OpenAiChunk = { delta: typeof delta === 'string' ? delta : '' };
  if (usage !== undefined) {
    chunk.usage = {
      promptTokens: toNumber(usage.prompt_tokens),
      completionTokens: toNumber(usage.completion_tokens),
      sandboxSeconds: 0,
      modelCalls: 1,
    };
  }
  return chunk;
}

function toNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function emptyUsage(): UsageReport {
  return { promptTokens: 0, completionTokens: 0, sandboxSeconds: 0, modelCalls: 1 };
}

function sseResponse(
  frames: () => AsyncGenerator<Record<string, unknown>, void, undefined>,
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const frame of frames()) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: message })}\n\n`));
      } finally {
        controller.close();
      }
    },
  });
  return new Response(body, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    },
  });
}
