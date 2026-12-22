import {
  type InvokeFastNodeParams,
  type InvokeFastNodeResult,
  type IssueSandboxProxyTokenParams,
  type LlmGatewayPort,
  type NodeBudget,
  type UsageReport,
} from '@secondloop/core';
import type { LlmConfig } from './config.js';
import { scrubAnyRunText, scrubRunText } from './secret-registry.js';
import { deriveSecret, equalText, hmacSha256Base64Url } from './signing.js';

/**
 * Control-plane LLM gateway: the only place an upstream credential exists.
 *
 * Two responsibilities that must not be confused. `invokeFastNode` is the trusted path —
 * the control plane itself calls the provider and streams deltas to the canvas.
 * `issueSandboxProxyToken` is the untrusted path — the sandbox gets a short-lived,
 * job-scoped, HMAC-signed handle instead of a key, and the proxy endpoint below exchanges
 * it for real upstream traffic. There is deliberately no cumulative token budget (Issue
 * #30): a long step is bounded only by per-request timeouts and the operator's stop.
 */

/** Default timeout for a single model request (ms), overridable via env. */
export const DEFAULT_MODEL_REQUEST_TIMEOUT_MS = 300_000;
export const MODEL_REQUEST_TIMEOUT_ENV = 'SECONDLOOP_MODEL_REQUEST_TIMEOUT_MS';

/** Default timeout for a single image-generation request (ms), overridable via env. */
export const DEFAULT_IMAGE_REQUEST_TIMEOUT_MS = 600_000;
export const IMAGE_REQUEST_TIMEOUT_ENV = 'SECONDLOOP_IMAGE_REQUEST_TIMEOUT_MS';

export function resolveModelRequestTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[MODEL_REQUEST_TIMEOUT_ENV];
  if (raw === undefined || raw.trim() === '') return DEFAULT_MODEL_REQUEST_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MODEL_REQUEST_TIMEOUT_MS;
}

export function resolveImageRequestTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[IMAGE_REQUEST_TIMEOUT_ENV];
  if (raw === undefined || raw.trim() === '') return DEFAULT_IMAGE_REQUEST_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_IMAGE_REQUEST_TIMEOUT_MS;
}

/**
 * Whether the job a token was minted for is still active.
 *
 * Cross-package contract (Issue #30): the browser gateway declares the same option name and
 * signature, and the server injects one implementation backed by the `active_jobs` table.
 */
export type IsJobActive = (claims: {
  runId: string;
  nodeId: string;
  attempt: number;
  /** Per-item identity of the job (Issue #52 stage B review P0-4). */
  itemKey?: string;
}) => Promise<boolean>;

/** What a sandbox proxy token asserts. Deliberately contains no credential material. */
export interface SandboxProxyTokenClaims {
  version: 1;
  actorId: string;
  runId: string;
  nodeId: string;
  /**
   * Per-item identity of the job (Issue #52 stage B review P0-4); absent for a whole-step job.
   *
   * Two items of one node run attempt 1 concurrently, so the active-job authority cannot tell
   * them apart from `(run, node, attempt)` alone: one item's finished job would 401 the sibling
   * that is still live (or keep a finished item's token alive).
   */
  itemKey?: string;
  attempt: number;
  budget: NodeBudget;
  /** Unix seconds. */
  expiresAtSec: number;
}

/** The effective endpoint and key for one call, after the dialog's settings are applied. */
export interface LlmCredentialSnapshot {
  baseUrl: string;
  apiKey: string;
  defaultModel: string;
  /** The folded advanced block for the agent role; empty when the dialog left it blank. */
  advancedParams?: Record<string, unknown>;
  /**
   * The fast-text role's own endpoint, key and model.
   *
   * Absent means "inherit the agent's", which is the rule the dialog states. A fast step is
   * usually a cheap summarising turn on a different provider, so resolving it through the
   * agent's key would send that step to a model the operator never chose for it.
   */
  fastTextBaseUrl?: string;
  fastTextApiKey?: string;
  fastTextModel?: string;
  fastTextAdvancedParams?: Record<string, unknown>;
  imageModel: string;
  /**
   * The image channel's own endpoint and key, when it is configured separately.
   *
   * Absent means "inherit the agent's", which is the same rule the dialog states. A
   * separate image provider is common — a hosted image API next to a text model — so
   * forcing both through one key would make the channel unusable in that setup.
   */
  imageBaseUrl?: string;
  imageApiKey?: string;
}


export interface SelfhostLlmGatewayOptions {
  /**
   * Text config plus the image channel's model.
   *
   * Images go to `images/generations` on the same base URL with the same key: there is no
   * separate image endpoint, only a model override.
   */
  llm: LlmConfig & { imageModel: string };
  /** Root secret; the proxy-token subkey is derived from it. */
  signingSecret: string;
  /**
   * Fallback lifetime of a proxy token used only when no `isJobActive` authority is wired
   * (pure unit tests). With `isJobActive`, that authority decides every request regardless
   * of expiry, so the TTL never extends a finished job's token.
   */
  proxyTokenTtlSec: number;
  /**
   * Where the effective endpoint and key come from at call time.
   *
   * The dialog writes to `provider_credentials`, so a gateway built only from
   * `options.llm` would keep using whatever the process started with and silently ignore
   * every key an operator saved. Resolving per call is what makes the saved key the one
   * that runs; absent, the environment values stay authoritative (tests, and a deployment
   * that has never opened the dialog).
   */
  resolveCredentials?: () => Promise<LlmCredentialSnapshot | null>;
  /** Injected for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * Base delay between automatic upstream retries, in milliseconds.
   *
   * A transient 5xx or a dropped connection is retried up to two times with a short jittered
   * backoff. Tests set this to `0` so the retry path does not slow the suite.
   */
  retryDelayMs?: number;
  /**
   * Whether the job a token was minted for is still active (Issue #30). When supplied this
   * is authoritative on every request — including inside the initial TTL window — so a job
   * that finished, failed or was aborted loses its token immediately, while an active job
   * keeps its token valid past `proxyTokenTtlSec`. Without it (pure unit tests), expiry plus
   * `pausedGraceMs` is the only fallback.
   */
  isJobActive?: IsJobActive;
  /**
   * Extra token lifetime (ms) granted for the job's accumulated human-pause time, so a long
   * login or operator takeover cannot expire a job token under the resumed step (Issue #23 P0-3).
   */
  pausedGraceMs?: (claims: SandboxProxyTokenClaims) => number;
}

export interface SelfhostLlmGateway extends LlmGatewayPort {
  /**
   * Verify a token presented to a control-plane endpoint. Returns null on any defect, or
   * when the token has expired and its job is no longer active.
   */
  verifySandboxProxyToken(token: string): Promise<SandboxProxyTokenClaims | null>;
  /**
   * Control-plane HTTP entry for the sandbox's model egress. Speaks the frame format
   * `packages/skill-runner/src/proxy-stream.ts` parses: `data: {delta|done|usage|error}`.
   */
  handleProxyRequest(request: Request): Promise<Response>;
  /**
   * Control-plane entry for image generation. Same token check as the text proxy: a Skill
   * reaches images through this process, never with a provider key.
   */
  handleImageRequest(request: Request): Promise<Response>;
}

const TOKEN_PREFIX = 'slpx';

export function createSelfhostLlmGateway(
  options: SelfhostLlmGatewayOptions,
): SelfhostLlmGateway {
  const fetchImpl = options.fetchImpl ?? fetch;
  const tokenSecret = deriveSecret(options.signingSecret, 'sandbox-proxy-token');
  const retryBaseDelayMs = options.retryDelayMs ?? 250;
  const MAX_UPSTREAM_RETRIES = 2;
  const modelRequestTimeoutMs = resolveModelRequestTimeoutMs();
  const imageRequestTimeoutMs = resolveImageRequestTimeoutMs();

  /** Transient upstream statuses worth retrying; 4xx (auth, bad request) are not. */
  function isTransientStatus(status: number): boolean {
    return status === 429 || status === 502 || status === 503 || status === 504;
  }

  function isAbortError(error: unknown, signal?: AbortSignal | null): boolean {
    if (signal?.aborted === true) return true;
    if (!(error instanceof Error)) return false;
    // `AbortSignal.timeout()` rejects with a `TimeoutError`, not an `AbortError` — without this
    // the retry loop treated an expired budget as a transient network blip and retried twice on
    // an already-aborted signal.
    return error.name === 'AbortError' || error.name === 'TimeoutError';
  }

  /**
   * The reason an aborted signal carries: a manual stop is an `AbortError`, an expired
   * `AbortSignal.timeout` budget is a `TimeoutError`. Preserve it so the build runner maps a
   * 300s stall to `code: 'timeout'` rather than the generic `aborted` (R1 P2).
   */
  function abortReason(signal: AbortSignal): Error {
    return signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error('aborted'), { name: 'AbortError' });
  }

  function retryDelay(attempt: number, signal?: AbortSignal | null): Promise<void> {
    if (signal?.aborted === true) return Promise.resolve();
    const base = retryBaseDelayMs * (attempt + 1);
    // Full jitter on top of the linear base; with `retryDelayMs: 0` this is a no-op, which is
    // how tests run the retry path without waiting.
    const delay = base === 0 ? 0 : base + Math.floor(Math.random() * base);
    if (delay === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, delay);
      function done(): void {
        timer && clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      }
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /**
   * Fetch an upstream request, silently retrying transient failures *before* any bytes are
   * relayed downstream.
   *
   * A network error (a fetch `TypeError`) or a transient status (429/502/503/504) is retried
   * up to twice with a short jittered backoff. An `AbortError` from the caller's
   * `AbortSignal.timeout` is never retried — the budget is spent, retrying would only extend
   * it. A 400/401/403/404 is returned as-is so the caller fails fast with the real status.
   * The response body of a retried status is cancelled so the connection is freed.
   */
  async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
    for (let attempt = 0; attempt <= MAX_UPSTREAM_RETRIES; attempt += 1) {
      try {
        const response = await fetchImpl(url, init);
        if (response.ok || !isTransientStatus(response.status) || attempt === MAX_UPSTREAM_RETRIES) {
          return response;
        }
        await response.body?.cancel().catch(() => undefined);
      } catch (error) {
        if (isAbortError(error, init.signal) || attempt === MAX_UPSTREAM_RETRIES) throw error;
        // Any non-abort throw out of fetch is a network-level failure; fall through to retry.
      }
      await retryDelay(attempt, init.signal);
      // The backoff wait may itself have been cut short by an abort; do not start another try
      // against an already-aborted signal (P1-3).
      const signal = init.signal;
      if (signal !== null && signal !== undefined && signal.aborted) {
        throw abortReason(signal);
      }
    }
    // Unreachable: the loop returns or throws on its last iteration.
    throw new Error('upstream request failed after retries');
  }

  function signPayload(encodedPayload: string): string {
    return hmacSha256Base64Url(tokenSecret, encodedPayload);
  }

  /**
   * The endpoint, key and model to use right now.
   *
   * A resolver that throws or returns null is not an error: it means "nothing configured
   * through the dialog", and the environment values are the answer. Failing the call
   * instead would make a deployment that never opened the dialog stop working.
   */
  async function effective(): Promise<LlmCredentialSnapshot> {
    const resolved = await options.resolveCredentials?.().catch(() => null);
    if (resolved === null || resolved === undefined) {
      return {
        baseUrl: options.llm.baseUrl,
        apiKey: options.llm.apiKey,
        defaultModel: options.llm.defaultModel,
        imageModel: options.llm.imageModel,
      };
    }
    return resolved;
  }

  function upstreamUrl(path: string, baseUrl: string): string {
    return `${baseUrl.replace(/\/+$/u, '')}/${path.replace(/^\/+/u, '')}`;
  }

  /**
   * The folded advanced block, narrowed to what the wire accepts.
   *
   * The dialog stores whatever it sent as an opaque JSON blob, so narrowing here is what
   * keeps a hand-edited row from smuggling arbitrary fields into an upstream request. An
   * empty value means "do not send it": a provider that does not know `reasoning_effort`
   * rejects the whole call rather than ignoring the field.
   */
  function advancedBody(params: Record<string, unknown> | undefined): Record<string, unknown> {
    if (params === undefined) return {};
    return {
      ...(typeof params.reasoningEffort === 'string' && params.reasoningEffort !== ''
        ? { reasoning_effort: params.reasoningEffort }
        : {}),
      ...(typeof params.temperature === 'number' ? { temperature: params.temperature } : {}),
    };
  }

  function verifyToken(
    token: string,
  ): { claims: SandboxProxyTokenClaims; expired: boolean } | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [prefix, encoded, signature] = parts;
    if (prefix !== TOKEN_PREFIX || encoded === undefined || signature === undefined) return null;
    // Compare the HMAC before parsing (constant time): a forged payload must not reach the
    // JSON parser or leak timing information about the signature.
    if (!equalText(signPayload(encoded), signature)) return null;

    let claims: SandboxProxyTokenClaims;
    try {
      claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SandboxProxyTokenClaims;
    } catch {
      return null;
    }
    if (claims.version !== 1) return null;
    if (typeof claims.expiresAtSec !== 'number' || !Number.isFinite(claims.expiresAtSec)) {
      return null;
    }
    const graceMs = Math.max(0, options.pausedGraceMs?.(claims) ?? 0);
    const expired = claims.expiresAtSec * 1000 + graceMs < Date.now();
    return { claims, expired };
  }

  /**
   * Verify and authorise a token (Issue #30). With `isJobActive` wired, the active-job
   * authority is checked unconditionally on every request: an unexpired token whose job is
   * gone is rejected immediately, and an active job's token survives past its TTL. When no
   * authority is injected (pure unit tests), expiry plus `pausedGraceMs` is the fallback.
   */
  async function authorizeToken(token: string): Promise<SandboxProxyTokenClaims | null> {
    const verified = verifyToken(token);
    if (verified === null) return null;
    if (options.isJobActive !== undefined) {
      let active = false;
      try {
        active = await options.isJobActive(verified.claims);
      } catch {
        active = false;
      }
      return active ? verified.claims : null;
    }
    return verified.expired ? null : verified.claims;
  }

  return {
    async invokeFastNode(params: InvokeFastNodeParams): Promise<InvokeFastNodeResult> {
      const creds = await effective();
      // A fast-text role with nothing configured falls back to the agent's endpoint and key,
      // which is the dialog's stated rule. Only the model name and the advanced block are
      // taken from that role, because those are what "仅指定模型" promised to change.
      const useFastText = params.role === 'fast_text';
      const baseUrl = (useFastText ? creds.fastTextBaseUrl : undefined) ?? creds.baseUrl;
      const apiKey = (useFastText ? creds.fastTextApiKey : undefined) ?? creds.apiKey;
      const model =
        params.modelRef ||
        (useFastText ? creds.fastTextModel : undefined) ||
        creds.defaultModel;
      const advanced = useFastText
        ? (creds.fastTextAdvancedParams ?? creds.advancedParams)
        : creds.advancedParams;

      const combinedSignal =
        params.signal === undefined
          ? AbortSignal.timeout(modelRequestTimeoutMs)
          : AbortSignal.any([params.signal, AbortSignal.timeout(modelRequestTimeoutMs)]);
      const response = await fetchWithRetry(upstreamUrl('chat/completions', baseUrl), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: params.messages,
          stream: true,
          stream_options: { include_usage: true },
          // Legacy `budget.maxTokens` is deliberately ignored: no artificial output cap is
          // sent, and the provider/model applies its own default.
          ...advancedBody(advanced),
        }),
        // Combine the caller's cancellation with the per-request timeout: either aborts the
        // upstream call (Issue #35). `AbortSignal.any` needs at least one signal; the timeout
        // is always present, and the caller signal is added only when supplied.
        signal: combinedSignal,
      });

      if (!response.ok || response.body === null) {
        const detail = await response.text().catch(() => '');
        // Issue #33 WP5: an upstream error body can echo a credential or a referenced secret.
        // Scrub before it is thrown back to the executor (which scrubs known values again on
        // its own catch), so patterns never reach a caller error surface in the clear.
        throw new Error(
          `llm upstream responded ${response.status}${detail === '' ? '' : `: ${scrubAnyRunText(detail.slice(0, 512))}`}`,
        );
      }

      const pieces: string[] = [];
      const reasoningPieces: string[] = [];
      let usage: UsageReport = emptyUsage();
      let finishReason: string | undefined;
      for await (const chunk of readOpenAiSse(response.body, combinedSignal)) {
        // A stop can land mid-stream; do not dispatch a late delta to the caller (P1-3).
        if (combinedSignal.aborted) break;
        if (chunk.delta !== '') {
          pieces.push(chunk.delta);
          // Awaited on purpose: the caller persists each delta to the event log, and the
          // contract is that no delta is still in flight when the call resolves.
          await params.onDelta(chunk.delta);
        }
        if (chunk.reasoning !== undefined && chunk.reasoning !== '') {
          reasoningPieces.push(chunk.reasoning);
          // Reasoning is kept out of `outputText` and forwarded on its own channel so a UI
          // can show a thinking stream without polluting the answer (Issue #35).
          if (params.onReasoning !== undefined) await params.onReasoning(chunk.reasoning);
        }
        if (chunk.usage !== undefined) usage = chunk.usage;
        if (chunk.finishReason !== undefined) finishReason = chunk.finishReason;
      }
      // Surface a mid-stream abort to the caller with the signal's own reason: a manual stop
      // throws `AbortError`, an expired request budget throws `TimeoutError` (R1 P2).
      if (combinedSignal.aborted) {
        throw abortReason(combinedSignal);
      }

      return {
        outputText: pieces.join(''),
        usage: { ...usage, modelCalls: Math.max(1, usage.modelCalls) },
        ...(reasoningPieces.length === 0 ? {} : { reasoningText: reasoningPieces.join('') }),
        ...(finishReason === undefined ? {} : { finishReason }),
      };
    },

    async issueSandboxProxyToken(params: IssueSandboxProxyTokenParams): Promise<string> {
      const claims: SandboxProxyTokenClaims = {
        version: 1,
        actorId: params.actorId,
        runId: params.runId,
        nodeId: params.nodeId,
        ...(params.itemKey === undefined || params.itemKey === ''
          ? {}
          : { itemKey: params.itemKey }),
        attempt: params.attempt,
        // Legacy `params.budget.maxTokens` is not persisted: old and new tokens carry no cap.
        budget: {},
        expiresAtSec: Math.floor(Date.now() / 1000) + options.proxyTokenTtlSec,
      };
      const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
      return `${TOKEN_PREFIX}.${encoded}.${signPayload(encoded)}`;
    },

    async verifySandboxProxyToken(token: string): Promise<SandboxProxyTokenClaims | null> {
      return authorizeToken(token);
    },

    async handleProxyRequest(request: Request): Promise<Response> {
      if (request.method !== 'POST') {
        return new Response('method not allowed', { status: 405 });
      }
      const header = request.headers.get('authorization') ?? '';
      const token = /^Bearer\s+(.+)$/iu.exec(header.trim())?.[1]?.trim() ?? '';
      const claims = await authorizeToken(token);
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
      const creds = await effective();

      let upstream: Response;
      try {
        upstream = await fetchWithRetry(upstreamUrl('chat/completions', creds.baseUrl), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${creds.apiKey}`,
          },
          body: JSON.stringify({
            model: modelRef || creds.defaultModel,
            messages: body.messages,
            // Forwarded only when present: some providers reject an empty `tools` array.
            ...(Array.isArray(body.tools) && body.tools.length > 0 ? { tools: body.tools } : {}),
            stream: true,
            stream_options: { include_usage: true },
            // Same rule as invokeFastNode: legacy `claims.budget.maxTokens` (including tokens
            // minted before this change) is ignored, so no `max_tokens` is sent.
            ...advancedBody(creds.advancedParams),
          }),
          signal: AbortSignal.timeout(modelRequestTimeoutMs),
        });
      } catch (error) {
        // A persistent network failure is reported as an SSE `{ error }` frame, the same shape
        // an upstream 4xx/5xx produces, so the sandbox parser reports a model error rather than
        // receiving a bare HTTP 500 it cannot decode.
        const detail = error instanceof Error ? error.message : String(error);
        return sseResponse(async function* networkFailure() {
          yield { error: scrubRunText(claims.runId, `upstream request failed: ${detail.slice(0, 512)}`) };
        });
      }

      if (!upstream.ok || upstream.body === null) {
        const detail = await upstream.text().catch(() => '');
        return sseResponse(async function* relayError() {
          yield { error: scrubRunText(claims.runId, `upstream ${upstream.status}: ${detail.slice(0, 512)}`) };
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
          // Kept: `proxy-stream.ts` fills `message.usage` from this frame, which the cost
          // readout and `measureMetrics` depend on.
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
      const claims = await authorizeToken(token);
      if (claims === null) {
        return new Response('unauthorized', { status: 401 });
      }

      const body = (await request.json().catch(() => null)) as {
        prompt?: unknown;
        size?: unknown;
        referencePaths?: unknown;
      } | null;
      if (body === null || typeof body.prompt !== 'string' || body.prompt.trim() === '') {
        return new Response('bad request', { status: 400 });
      }
      // Issue #33 P1-7: the image tool sends reference image paths, but the OpenAI
      // `images/generations` protocol this gateway speaks has no reference-image input. Silently
      // dropping them (the old behaviour) made a "generate from my logo" call invent an image
      // with no logo and report success. Fail loudly with a clear, scrubbed degradation message
      // instead, so the skill (and the operator) know the reference was not honoured.
      const referencePaths = Array.isArray(body.referencePaths)
        ? body.referencePaths.filter(
            (value): value is string => typeof value === 'string' && value.trim() !== '',
          )
        : [];
      if (referencePaths.length > 0) {
        return imageFailure(
          scrubRunText(
            claims.runId,
            '当前图像生成协议（images/generations）不支持参考图（referencePaths），无法按参考图生成；请移除参考图后重试。',
          ),
          501,
        );
      }
      // Forwarded only when the caller named one: an explicit `size` the provider does not
      // support is a hard 400, while omitting it lets the provider use its own default.
      const size = typeof body.size === 'string' && body.size !== '' ? body.size : undefined;

      const creds = await effective();
      const imageBase = creds.imageBaseUrl ?? creds.baseUrl;
      const imageKey = creds.imageApiKey ?? creds.apiKey;
      const upstream = await fetchImpl(upstreamUrl('images/generations', imageBase), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${imageKey}`,
        },
        body: JSON.stringify({
          model: creds.imageModel,
          prompt: body.prompt,
          n: 1,
          ...(size === undefined ? {} : { size }),
          response_format: 'b64_json',
        }),
        signal: AbortSignal.timeout(imageRequestTimeoutMs),
      });

      if (!upstream.ok) {
        const detail = await upstream.text().catch(() => '');
        return imageFailure(
          scrubRunText(
            claims.runId,
            `image upstream responded ${upstream.status}: ${detail.slice(0, 512)}`,
          ),
        );
      }

      const payload = (await upstream.json().catch(() => null)) as {
        data?: Array<{ b64_json?: unknown }>;
      } | null;
      const encoded = payload?.data?.[0]?.b64_json;
      if (typeof encoded !== 'string' || encoded === '') {
        // A 200 with no image is a failure, not an empty picture: returning one would hand
        // the Skill a zero-byte PNG and hide a broken image model behind a blank card.
        const detail = JSON.stringify(payload).slice(0, 512);
        return imageFailure(
          `image upstream responded ${upstream.status} without data[0].b64_json: ${detail}`,
        );
      }

      // The sandbox tool speaks the OpenAI images shape, so the decoded bytes are wrapped
      // back into it rather than teaching the tool a second response shape.
      const bytes = Buffer.from(encoded, 'base64');
      return new Response(JSON.stringify({ data: [{ b64_json: bytes.toString('base64') }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
}

function imageFailure(message: string, status = 502): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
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
  /** Reasoning/thinking delta, when the provider streams one (`reasoning_content`/`reasoning`/`thinking`). */
  reasoning?: string;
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
  signal?: AbortSignal,
): AsyncGenerator<OpenAiChunk, void, undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let aborted = false;

  // Explicitly cancel the reader the instant the caller aborts — do not rely on the underlying
  // fetch surfacing the abort from a blocking read (P1-3, Spec §1.6).
  const onAbort = (): void => {
    aborted = true;
    void reader.cancel().catch(() => undefined);
  };
  if (signal !== undefined) {
    if (signal.aborted) {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || aborted) break;
      if (value !== undefined) buffer += decoder.decode(value, { stream: true });

      let separator = buffer.indexOf('\n\n');
      while (separator !== -1) {
        if (aborted) break;
        const frame = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        separator = buffer.indexOf('\n\n');
        const chunk = parseOpenAiFrame(frame);
        if (chunk !== null) yield chunk;
      }
    }
    if (!aborted) {
      const tail = parseOpenAiFrame(buffer);
      if (tail !== null) yield tail;
    }
  } finally {
    if (signal !== undefined) signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released/cancelled; nothing to do.
    }
  }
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
      delta?: {
        content?: unknown;
        tool_calls?: unknown;
        reasoning_content?: unknown;
        reasoning?: unknown;
        thinking?: unknown;
      };
      finish_reason?: unknown;
    }>;
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } | null;
  };
  const choice = record.choices?.[0];
  const delta = choice?.delta?.content;
  const usage = record.usage;
  const chunk: OpenAiChunk = { delta: typeof delta === 'string' ? delta : '' };

  // Reasoning/thinking arrives under one of three vendor-specific keys. Take the first
  // non-empty string; a model that streams none simply never sets it (honest fallback).
  const reasoningFields = [
    choice?.delta?.reasoning_content,
    choice?.delta?.reasoning,
    choice?.delta?.thinking,
  ];
  for (const candidate of reasoningFields) {
    if (typeof candidate === 'string' && candidate !== '') {
      chunk.reasoning = candidate;
      break;
    }
  }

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
  if (typeof choice?.finish_reason === 'string' && choice.finish_reason !== '') {
    chunk.finishReason = choice.finish_reason;
  }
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
