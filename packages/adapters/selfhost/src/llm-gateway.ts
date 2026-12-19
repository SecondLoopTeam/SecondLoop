import {
  DEFAULT_STEP_MAX_TOTAL_TOKENS,
  STEP_MAX_TOTAL_TOKENS_ENV,
  STEP_TOKEN_HARD_LIMIT_FACTOR,
  type InvokeFastNodeParams,
  type InvokeFastNodeResult,
  type IssueSandboxProxyTokenParams,
  type LlmGatewayPort,
  type NodeBudget,
  type UsageReport,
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

/** Resolved cumulative token limits for one step. */
export interface StepTokenLimits {
  /** Soft limit: crossing it raises the `budget_soft_exceeded` signal (default 1.5M). */
  softLimit: number;
  /** Hard stop: requests are refused once the accumulated total reaches this (1.5x soft). */
  hardLimit: number;
}

/** Payload of the soft-limit seam WP2 will turn into the 2A soft pause. */
export interface BudgetSoftLimitEvent {
  runId: string;
  nodeId: string;
  attempt: number;
  tokens: number;
  softLimit: number;
  hardLimit: number;
}

function positiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Resolve a step's cumulative token limits.
 *
 * The budget's own `maxTotalTokens` is the soft limit; when absent the env override wins and
 * then the hard-coded default. The hard stop is always {@link STEP_TOKEN_HARD_LIMIT_FACTOR}
 * times the soft limit, so configuring one number configures both.
 */
export function resolveStepTokenLimits(
  budget: Pick<NodeBudget, 'maxTotalTokens'> | undefined,
  env: Record<string, string | undefined> = process.env,
): StepTokenLimits {
  const configured = budget?.maxTotalTokens;
  const softLimit =
    typeof configured === 'number' && Number.isFinite(configured) && configured > 0
      ? configured
      : (positiveInt(env[STEP_MAX_TOTAL_TOKENS_ENV]) ?? DEFAULT_STEP_MAX_TOTAL_TOKENS);
  return {
    softLimit,
    hardLimit: Math.ceil(softLimit * STEP_TOKEN_HARD_LIMIT_FACTOR),
  };
}

/** The Chinese hard-stop error the operator sees when a step burns through its token cap. */
export function tokenBudgetHardStopMessage(tokens: number): string {
  return `为保护费用，本步骤累计消耗已达上限（约 ${tokens.toLocaleString('en-US')} tokens），已自动停止以防止费用失控`;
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
  /** Lifetime of a proxy token. A sandbox job outliving it simply fails its next call. */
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
   * Soft cumulative-token-limit seam (Issue #23 WP1).
   *
   * Fired once per (run,node,attempt) when the accumulated prompt+completion usage crosses
   * `softLimit`. WP2 uses it to open the 2A soft-pause prompt; WP1 only exposes the signal
   * and never pauses by itself.
   */
  onBudgetSoftLimit?: (event: BudgetSoftLimitEvent) => void | Promise<void>;
  /**
   * Extra token lifetime (ms) granted for the job's accumulated human-pause time, so a long
   * login or operator takeover cannot expire a job token under the resumed step (Issue #23 P0-3).
   */
  pausedGraceMs?: (claims: SandboxProxyTokenClaims) => number;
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
  /**
   * Exact cumulative usage for one step attempt, read from the in-process counters the
   * proxy has already been maintaining. Used when an abort has to close the books after
   * the container is gone; `undefined` means no model call was observed for this key.
   */
  getStepUsage(runId: string, nodeId: string, attempt: number): UsageReport | undefined;
}

const TOKEN_PREFIX = 'slpx';

export function createSelfhostLlmGateway(
  options: SelfhostLlmGatewayOptions,
): SelfhostLlmGateway {
  const fetchImpl = options.fetchImpl ?? fetch;
  const tokenSecret = deriveSecret(options.signingSecret, 'sandbox-proxy-token');
  const retryBaseDelayMs = options.retryDelayMs ?? 250;
  const MAX_UPSTREAM_RETRIES = 2;
  // Cumulative prompt+completion tokens per (run, node, attempt). A step's cost is bounded
  // by this total, not by a count of tool calls: a long browsing step may legitimately make
  // hundreds of model calls, so a fixed step ceiling is the wrong instrument (Issue #23
  // WP1 removed it). The same map also remembers whether the soft-limit signal already
  // fired, so one crossing produces exactly one prompt.
  /**
   * Token totals keyed by `(run,node,attempt)`, with the token's expiry so a finished run's
   * counter can be reclaimed instead of leaking for the life of the process.
   * `MAX_COUNTER_ENTRIES` is a hard safety ceiling: an attacker who can mint tokens still
   * cannot grow this map unbounded.
   */
  const tokenUsageTotals = new Map<
    string,
    {
      tokens: number;
      promptTokens: number;
      completionTokens: number;
      modelCalls: number;
      expiresAtSec: number;
      softNotified: boolean;
    }
  >();
  const MAX_COUNTER_ENTRIES = 10_000;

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
    const graceMs = Math.max(0, options.pausedGraceMs?.(claims) ?? 0);
    if (claims.expiresAtSec * 1000 + graceMs < Date.now()) return null;
    return claims;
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
          max_tokens: params.budget.maxTokens,
          ...advancedBody(advanced),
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

    getStepUsage(runId: string, nodeId: string, attempt: number): UsageReport | undefined {
      const key = `${runId}#${nodeId}#${String(attempt)}`;
      const entry = tokenUsageTotals.get(key);
      if (entry === undefined) return undefined;
      return {
        promptTokens: entry.promptTokens,
        completionTokens: entry.completionTokens,
        sandboxSeconds: 0,
        modelCalls: entry.modelCalls,
      };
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
      const creds = await effective();

      // Cumulative token budget for this step. A long step is allowed to make as many model
      // calls as it needs; what it may not do is spend without bound. The soft limit raises
      // a signal (WP2's 2A soft pause), the hard limit refuses the next request with a clear
      // Chinese error. Counts are per logical request, accumulated from the upstream's own
      // `usage`, never from a guessed per-request cap.
      const requestKey = `${claims.runId}#${claims.nodeId}#${String(claims.attempt)}`;
      const limits = resolveStepTokenLimits(claims.budget);
      const nowSec = Math.floor(Date.now() / 1000);
      // Reclaim expired counters before using them, and keep the map bounded even under a
      // burst of fresh tokens.
      for (const [key, entry] of tokenUsageTotals) {
        if (entry.expiresAtSec <= nowSec) tokenUsageTotals.delete(key);
      }
      let usageEntry = tokenUsageTotals.get(requestKey);
      if (usageEntry === undefined) {
        if (tokenUsageTotals.size >= MAX_COUNTER_ENTRIES) {
          const oldest = tokenUsageTotals.keys().next().value;
          if (oldest !== undefined) tokenUsageTotals.delete(oldest);
        }
        usageEntry = {
          tokens: 0,
          promptTokens: 0,
          completionTokens: 0,
          modelCalls: 0,
          expiresAtSec: claims.expiresAtSec,
          softNotified: false,
        };
        tokenUsageTotals.set(requestKey, usageEntry);
      } else {
        // A refreshed token extends the counter's lifetime without resetting the spend.
        usageEntry.expiresAtSec = claims.expiresAtSec;
      }
      if (usageEntry.tokens >= limits.hardLimit) {
        return sseResponse(async function* overTokenBudget() {
          yield { error: tokenBudgetHardStopMessage(usageEntry.tokens) };
        });
      }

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
            max_tokens: claims.budget.maxTokens,
            ...advancedBody(creds.advancedParams),
          }),
          signal: AbortSignal.timeout(claims.budget.timeoutSec * 1000),
        });
      } catch (error) {
        // A persistent network failure is reported as an SSE `{ error }` frame, the same shape
        // an upstream 4xx/5xx produces, so the sandbox parser reports a model error rather than
        // receiving a bare HTTP 500 it cannot decode.
        const detail = error instanceof Error ? error.message : String(error);
        return sseResponse(async function* networkFailure() {
          yield { error: `upstream request failed: ${detail.slice(0, 512)}` };
        });
      }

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
          const totalThisRequest = promptTokens + completionTokens;
          const current = tokenUsageTotals.get(requestKey);
          if (current !== undefined) {
            current.tokens += totalThisRequest;
            current.promptTokens += promptTokens;
            current.completionTokens += completionTokens;
            current.modelCalls += 1;
            current.expiresAtSec = claims.expiresAtSec;
            if (!current.softNotified && current.tokens >= limits.softLimit) {
              current.softNotified = true;
              const event: BudgetSoftLimitEvent = {
                runId: claims.runId,
                nodeId: claims.nodeId,
                attempt: claims.attempt,
                tokens: current.tokens,
                softLimit: limits.softLimit,
                hardLimit: limits.hardLimit,
              };
              try {
                await options.onBudgetSoftLimit?.(event);
              } catch {
                // The soft signal is advisory; its failure must not break the model call.
              }
              // A stream-level mirror of the same seam, so a caller that only reads the SSE
              // frames can observe it too. `proxy-stream.ts` ignores unknown frames.
              yield { budgetSoftExceeded: event };
            }
          }
          yield { usage: { promptTokens, completionTokens } };
          if (current !== undefined && current.tokens >= limits.hardLimit) {
            // The request that crossed the hard cap is the last one: fail the step now with
            // the friendly Chinese ceiling message instead of waiting for the next turn.
            yield { error: tokenBudgetHardStopMessage(current.tokens) };
            return;
          }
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
        prompt?: unknown;
        size?: unknown;
      } | null;
      if (body === null || typeof body.prompt !== 'string' || body.prompt.trim() === '') {
        return new Response('bad request', { status: 400 });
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
        signal: AbortSignal.timeout(claims.budget.timeoutSec * 1000),
      });

      if (!upstream.ok) {
        const detail = await upstream.text().catch(() => '');
        return imageFailure(`image upstream responded ${upstream.status}: ${detail.slice(0, 512)}`);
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

function imageFailure(message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status: 502,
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
