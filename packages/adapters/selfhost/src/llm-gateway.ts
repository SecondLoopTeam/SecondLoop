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
  /**
   * Text config, plus the image channel.
   *
   * `imageModel` is a hint only: the magpie image endpoint picks the model, and passing a
   * `group/...` id there is rejected as "model not found". `imageEndpoint` is the MCP URL
   * that actually draws; the OpenAI-compatible `images/generations` path on the chat
   * gateway has no image model routed at all.
   */
  llm: LlmConfig & { imageModel?: string; imageEndpoint?: string };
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
  /**
   * Control-plane entry for image generation. Same token check and budget as the text
   * proxy: a Skill reaches images through this process, never with a provider key.
   */
  handleImageRequest(request: Request): Promise<Response>;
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
        tools?: unknown;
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
          // Forwarded only when present: some providers reject an empty `tools` array.
          ...(Array.isArray(body.tools) && body.tools.length > 0 ? { tools: body.tools } : {}),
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
        let sawToolCalls = false;
        for await (const chunk of readOpenAiSse(upstream.body as ReadableStream<Uint8Array>)) {
          if (chunk.delta !== '') {
            yield { delta: chunk.delta };
          }
          if (chunk.toolCalls !== undefined) {
            sawToolCalls = true;
            yield { toolCalls: chunk.toolCalls };
          }
          if (chunk.finishReason !== undefined) {
            yield { finishReason: chunk.finishReason };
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
        yield { done: true, ...(sawToolCalls ? { finishReason: 'tool_calls' } : {}) };
      });
    },

    async handleImageRequest(request: Request): Promise<Response> {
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
        model?: unknown;
        prompt?: unknown;
        n?: unknown;
      } | null;
      if (body === null || typeof body.prompt !== 'string' || body.prompt.trim() === '') {
        return new Response('bad request', { status: 400 });
      }

      const endpoint = options.llm.imageEndpoint;
      if (endpoint === undefined || endpoint === '') {
        return new Response(
          JSON.stringify({ error: { message: 'no image endpoint configured' } }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        );
      }

      // The magpie image MCP may answer immediately with the image or hand back an id to
      // poll. Both are handled here so the sandbox tool sees one synchronous answer.
      const deadlineMs = Date.now() + claims.budget.timeoutSec * 1000;
      const callImage = async (
        name: string,
        args: Record<string, unknown>,
      ): Promise<{ image?: string; pendingId?: string; error?: string }> => {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${options.llm.apiKey}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
          signal: AbortSignal.timeout(Math.max(1000, deadlineMs - Date.now())),
        });
        const payload = (await response.json().catch(() => null)) as {
          result?: { content?: Array<{ type?: string; text?: string; data?: string }>; isError?: boolean };
          error?: { message?: string };
        } | null;
        const result = payload?.result;
        if (result === undefined) {
          return { error: payload?.error?.message ?? `image endpoint responded ${response.status}` };
        }
        const parts = result.content ?? [];
        const imagePart = parts.find((part) => part.type === 'image' && typeof part.data === 'string');
        if (imagePart?.data !== undefined) return { image: imagePart.data };
        const text = parts.find((part) => typeof part.text === 'string')?.text ?? '';
        const pending = /id "([^"]+)"/u.exec(text)?.[1];
        if (result.isError === true) return { error: text };
        if (pending !== undefined) return { pendingId: pending };
        return { error: text === '' ? 'image endpoint returned no image' : text };
      };

      let outcome = await callImage('generate_image', { prompt: body.prompt });
      // Poll an asynchronous generation, sleeping between attempts until the budget runs
      // out. A single long request would be cut by the provider's own 20s-ish turnaround.
      while (outcome.pendingId !== undefined && Date.now() < deadlineMs) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        outcome = await callImage('generation_result', { id: outcome.pendingId });
      }

      if (outcome.image === undefined) {
        return new Response(
          JSON.stringify({ error: { message: outcome.error ?? 'image generation timed out' } }),
          { status: 502, headers: { 'content-type': 'application/json' } },
        );
      }

      // The sandbox tool speaks the OpenAI images shape, so the base64 is wrapped to match
      // rather than teaching two shapes the same endpoint.
      return new Response(JSON.stringify({ data: [{ b64_json: outcome.image }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
}

/** One tool-call fragment exactly as the provider streams it. */
interface OpenAiToolCallDelta {
  index: number;
  id?: string;
  name?: string;
  argumentsDelta?: string;
}

interface OpenAiChunk {
  delta: string;
  toolCalls?: OpenAiToolCallDelta[];
  finishReason?: string;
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
    choices?: Array<{
      delta?: { content?: unknown; tool_calls?: unknown };
      finish_reason?: unknown;
    }>;
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } | null;
  };
  const choice = record.choices?.[0];
  const delta = choice?.delta?.content;
  const usage = record.usage;
  const chunk: OpenAiChunk = { delta: typeof delta === 'string' ? delta : '' };

  // Tool calls arrive as fragments: the first carries id and name, the rest only append
  // to `arguments`. They must be relayed verbatim — dropping them leaves the model with
  // no way to call a tool, and it degrades into printing call syntax as text.
  const rawCalls = choice?.delta?.tool_calls;
  if (Array.isArray(rawCalls)) {
    const calls: OpenAiToolCallDelta[] = [];
    for (const raw of rawCalls) {
      if (typeof raw !== 'object' || raw === null) continue;
      const entry = raw as {
        index?: unknown;
        id?: unknown;
        function?: { name?: unknown; arguments?: unknown };
      };
      const index = typeof entry.index === 'number' ? entry.index : 0;
      const call: OpenAiToolCallDelta = { index };
      if (typeof entry.id === 'string') call.id = entry.id;
      if (typeof entry.function?.name === 'string') call.name = entry.function.name;
      if (typeof entry.function?.arguments === 'string') {
        call.argumentsDelta = entry.function.arguments;
      }
      calls.push(call);
    }
    if (calls.length > 0) chunk.toolCalls = calls;
  }
  if (typeof choice?.finish_reason === 'string') chunk.finishReason = choice.finish_reason;
  // Providers send `"usage": null` on ordinary content chunks, not just omitting it.
  // Testing only for `undefined` let that null through to a `.prompt_tokens` read and
  // killed the run mid-stream with "Cannot read properties of null".
  if (typeof usage === 'object' && usage !== null) {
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
