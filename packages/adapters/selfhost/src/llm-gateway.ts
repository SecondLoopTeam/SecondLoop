import {
  type InvokeFastNodeParams,
  type InvokeFastNodeResult,
  type IssueSandboxProxyTokenParams,
  type LlmGatewayPort,
  type ModelResolutionPort,
  type ModelTarget,
  type ModelKind,
  type NodeBudget,
  type ProviderProtocol,
  type ReasoningEffort,
  type UsageReport,
  lightProfile,
  scrubKnownSecrets,
} from '@secondloop/core';
import type { LlmConfig } from './config.js';
import { createEnvModelCatalog, type SelfhostModelCatalog } from './catalog.js';
import {
  ModelTransportError,
  upstreamErrorInfo,
  type ModelTransport,
  type TransportFrame,
  type TransportSecret,
  createModelTransport,
} from './model-transport.js';
import { ModelUnavailableAtRuntimeError } from './model-runtime-error.js';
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
 *
 * Model calls themselves are no longer built here: they go through {@link ModelTransport},
 * which speaks OpenAI-compatible / Anthropic / Gemini behind one frame shape, and the target
 * comes from the catalogue's {@link ModelResolutionPort}. This adapter owns only the token
 * authority, the retry/timeout policy and the wire formats the sandbox already parses.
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
  /**
   * Issue #63 single-step bindings, signed here so the sandbox cannot forge them.
   *
   * Absent means "follow the default", which is exactly the pre-#63 behaviour: a step with no
   * binding produces the same claims (and the same upstream request) it always did.
   */
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
  omitTemperature?: boolean;
  imageModelId?: string;
  /** Issue #64 frozen model labels/protocol, used only for runtime-unavailable errors/wire. */
  stepLabel?: string;
  providerName?: string;
  displayName?: string;
  protocol?: ProviderProtocol;
  imageProviderName?: string;
  imageDisplayName?: string;
  imageProtocol?: ProviderProtocol;
  /** Unix seconds. */
  expiresAtSec: number;
}

export interface SelfhostLlmGatewayOptions {
  /**
   * The environment channel, used as the zero-configuration fallback when no catalogue is
   * injected (unit tests, and a deployment that has never opened the settings centre).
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
   * Where a model reference resolves to a callable target (Issue #62).
   *
   * Absent falls back to an environment-only catalogue built from `options.llm`, which is what
   * keeps this adapter usable in pure unit tests and in a deployment with no settings rows.
   */
  resolution?: ModelResolutionPort;
  /**
   * Decrypt the credential for a reference. Absent pairs with the environment-only fallback;
   * the two are always supplied together by `deps.ts`.
   */
  resolveSecret?: (ref: string) => Promise<TransportSecret | null>;
  /** The three-protocol transport; defaults to one built from the injected fetch. */
  transport?: ModelTransport;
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

/**
 * The optional "list the catalogue" capability the image path needs.
 *
 * Declared structurally (not on a frozen port) because only the self-host catalogues implement it,
 * and `ModelResolutionPort` deliberately resolves ids alone. See `resolveImageRef`.
 */
interface ModelListLookup {
  listModels(filter?: { kind?: ModelKind }): Promise<
    Array<{ id: string; modelKey: string; kind: ModelKind; enabled: boolean }>
  >;
}

/** A claimed string, trimmed; `''` and a non-string both read as "absent". */
function claimString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** A claimed tier, ignored unless it is one of the frozen vocabulary's values. */
function claimedReasoningEffort(value: unknown): ReasoningEffort | undefined {
  return value === 'off' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'default'
    ? value
    : undefined;
}

/** A claimed protocol, ignored unless it is one of the frozen wire protocols. */
function claimedProtocol(value: unknown): ProviderProtocol | undefined {
  return value === 'openai' || value === 'anthropic' || value === 'gemini' ? value : undefined;
}

export function createSelfhostLlmGateway(
  options: SelfhostLlmGatewayOptions,
): SelfhostLlmGateway {
  const fetchImpl = options.fetchImpl ?? fetch;
  const tokenSecret = deriveSecret(options.signingSecret, 'sandbox-proxy-token');
  const retryBaseDelayMs = options.retryDelayMs ?? 250;
  const MAX_UPSTREAM_RETRIES = 2;
  const modelRequestTimeoutMs = resolveModelRequestTimeoutMs();
  const imageRequestTimeoutMs = resolveImageRequestTimeoutMs();

  // Credentials only ever come from the catalogue: the environment is one synthetic channel in
  // it, not a second credential path this adapter could accidentally prefer.
  const envCatalog: SelfhostModelCatalog | null =
    options.resolution === undefined || options.resolveSecret === undefined
      ? createEnvModelCatalog({
          baseUrl: options.llm.baseUrl,
          apiKey: options.llm.apiKey,
          model: options.llm.defaultModel,
          imageModel: options.llm.imageModel,
        })
      : null;
  const resolution: ModelResolutionPort = options.resolution ?? envCatalog!;
  const resolveSecret =
    options.resolveSecret ?? ((ref: string) => envCatalog!.resolveSecret(ref));
  const transport =
    options.transport ??
    createModelTransport({
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
    });

  /**
   * Resolve an image reference: a catalogue id first, then the wire name the image tool sends.
   *
   * `ModelResolutionPort` resolves catalogue ids only, while `generate_image` carries the model it
   * was configured with as a **wire** name (`model_key`) — which is why the pre-#63 gateway
   * silently ignored that field. Both self-host catalogues implement `listModels`, so the reverse
   * lookup is read structurally off the injected resolution instead of widening a frozen port for
   * one caller; a resolution object without it simply reports "not found" as before.
   */
  async function resolveImageRef(ref: string): Promise<ModelTarget | null> {
    const direct = await resolution.resolve(ref).catch(() => null);
    if (direct !== null || ref === 'default:image') return direct;
    const lookup = (resolution as Partial<ModelListLookup>).listModels;
    if (typeof lookup !== 'function') return null;
    const models = await lookup.call(resolution, { kind: 'image' }).catch(() => null);
    const named = models?.find((model) => model.kind === 'image' && model.modelKey === ref);
    if (named === undefined) return null;
    return resolution.resolve(named.id).catch(() => null);
  }

  /** Transient upstream statuses worth retrying; 4xx (auth, bad request) are not. */
  function isTransientStatus(status: number | undefined): boolean {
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

  /** A resolved call: the model to run, its secret, and the reasoning tier to ask for. */
  interface ResolvedCall {
    target: ModelTarget;
    secret: TransportSecret;
    reasoningEffort: ReasoningEffort;
    temperature: number | undefined;
    /** True for the light channel: the target's own default temperature must not apply. */
    omitTemperature: boolean;
  }

  /**
   * Resolve a concrete model reference, or the workspace default when the reference is empty.
   *
   * Issue #64: a non-empty reference is a binding decision (normally the frozen snapshot's
   * `modelId`). If it no longer resolves — model deleted, model disabled or its channel off —
   * this throws `model_unavailable_at_runtime` instead of silently falling back to the current
   * default or the boot environment. Only an empty reference legitimately asks for `default:llm`,
   * whose own catalogue resolution keeps the single allowed `source='env'` fallback.
   */
  async function resolveCall(params: {
    modelRef: string;
    light: boolean;
    reasoningEffort?: ReasoningEffort;
    temperature?: number;
    omitTemperature?: boolean;
    modelInfo?: {
      stepId?: string;
      stepLabel?: string;
      providerName?: string;
      displayName?: string;
      protocol?: ProviderProtocol;
      slot?: 'llm' | 'image';
    };
  }): Promise<ResolvedCall | null> {
    const ref = params.modelRef.trim();
    let target: ModelTarget | null = null;
    const unavailable = (
      modelId: string,
      providerName?: string,
      displayName?: string,
      reason?: string,
    ): ModelUnavailableAtRuntimeError => {
      const resolvedProvider = providerName ?? params.modelInfo?.providerName;
      const resolvedDisplay = displayName ?? params.modelInfo?.displayName;
      return new ModelUnavailableAtRuntimeError({
        modelId,
        ...(params.modelInfo?.stepId === undefined ? {} : { stepId: params.modelInfo.stepId }),
        ...(params.modelInfo?.stepLabel === undefined
          ? {}
          : { stepLabel: params.modelInfo.stepLabel }),
        ...(resolvedProvider === undefined ? {} : { providerName: resolvedProvider }),
        ...(resolvedDisplay === undefined ? {} : { displayName: resolvedDisplay }),
        slot: params.modelInfo?.slot ?? 'llm',
        ...(reason === undefined ? {} : { reason }),
      });
    };
    if (ref !== '') {
      target = await resolution.resolve(ref).catch(() => null);
      if (target === null) {
        throw unavailable(ref, undefined, undefined, '模型不存在或已停用');
      }
    } else {
      target = await resolution.resolve('default:llm').catch(() => null);
      if (target === null) return null;
    }
    const secret = await resolveSecret(target.modelId).catch(() => null);
    if (secret === null) {
      if (ref !== '') {
        throw unavailable(target.modelId, target.providerName, target.displayName, '模型或所在渠道已停用或渠道凭据缺失');
      }
      return null;
    }
    const frozenProtocol = params.modelInfo?.protocol;
    const resolvedTarget: ModelTarget =
      frozenProtocol === undefined || frozenProtocol === target.protocol
        ? target
        : { ...target, protocol: frozenProtocol };
    const light = params.light ? lightProfile(resolvedTarget) : null;
    const reasoningEffort: ReasoningEffort =
      params.reasoningEffort ??
      light?.reasoningEffort ??
      resolvedTarget.defaults.reasoningEffort ??
      'default';
    const omitTemperature = light !== null || params.omitTemperature === true;
    return {
      target: resolvedTarget,
      secret,
      reasoningEffort,
      // The lightweight channel never sends a temperature: on some protocols thinking and
      // temperature are mutually exclusive, and the transport drops it there anyway.
      temperature: omitTemperature
        ? undefined
        : (params.temperature ?? resolvedTarget.defaults.temperature),
      omitTemperature,
    };
  }

  /**
   * Run a stream, retrying transient upstream failures that happen before any frame is relayed.
   *
   * Retrying after content has been relayed would duplicate it for the consumer, so only a clean
   * attempt is retried. 4xx is never retried: the request itself is wrong. An abort — manual stop
   * or an expired request budget — ends the loop immediately with the signal's own reason.
   */
  async function* streamWithRetry(
    call: ResolvedCall,
    request: { messages: unknown[]; tools?: unknown[]; signal: AbortSignal },
  ): AsyncGenerator<TransportFrame, void, undefined> {
    for (let attempt = 0; ; attempt += 1) {
      let relayed = 0;
      try {
        for await (const frame of transport.stream(call.target, call.secret, {
          messages: request.messages,
          ...(request.tools === undefined ? {} : { tools: request.tools }),
          ...(call.temperature === undefined ? {} : { temperature: call.temperature }),
          ...(call.omitTemperature ? { omitTemperature: true } : {}),
          reasoningEffort: call.reasoningEffort,
          signal: request.signal,
        })) {
          // A stop can land mid-stream; do not dispatch a late delta to the caller (P1-3).
          if (request.signal.aborted) break;
          relayed += 1;
          yield frame;
        }
        return;
      } catch (error) {
        if (request.signal.aborted) throw abortReason(request.signal);
        if (isAbortError(error, request.signal)) throw error;
        const info = upstreamErrorInfo(error);
        const transient = info.statusCode === undefined || isTransientStatus(info.statusCode);
        if (relayed > 0 || !transient || attempt >= MAX_UPSTREAM_RETRIES) {
          throw upstreamError(error, call.secret);
        }
        await retryDelay(attempt, request.signal);
      }
    }
  }

  /** Redact a known credential/endpoint in addition to the credential-shaped patterns. */
  function withKnownSecrets(text: string, secret: TransportSecret | null): string {
    if (secret === null) return text;
    return scrubKnownSecrets(text, [secret.apiKey, secret.baseUrl ?? '']);
  }

  /** Turn a transport throw into the operator-readable, scrubbed message this adapter always used. */
  function upstreamError(error: unknown, secret: TransportSecret | null = null): Error {
    if (error instanceof ModelTransportError) {
      return new ModelTransportError(error.code, withKnownSecrets(error.message, secret), error.status);
    }
    const info = upstreamErrorInfo(error);
    // Prefer the raw response body alone: it is what the old hand-written client printed, so
    // the message reads `llm upstream responded <status>: <body>` rather than also prefixing
    // the SDK's own English message (Issue #62 P1-6).
    const rawDetail = info.responseBody ?? (info.statusCode === undefined ? info.text : '');
    const detail = withKnownSecrets(scrubAnyRunText(rawDetail.slice(0, 512)), secret);
    if (info.statusCode === undefined) {
      const message =
        detail === '' ? (error instanceof Error ? error.message : String(error)) : detail;
      return new Error(message.startsWith('upstream ') ? message : `upstream request failed: ${message}`);
    }
    return new Error(
      `llm upstream responded ${String(info.statusCode)}${detail === '' ? '' : `: ${detail}`}`,
    );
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

  function signPayload(encodedPayload: string): string {
    return hmacSha256Base64Url(tokenSecret, encodedPayload);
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
      // `role: 'fast_text'` is the pre-#62 spelling of `profile: 'light'`; both mean "the default
      // llm at its lowest reasoning tier", so the transition needs no second code path.
      const light = params.profile === 'light' || params.role === 'fast_text';
      const call = await resolveCall({
        modelRef: params.modelRef,
        light,
        ...(params.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: params.reasoningEffort }),
        ...(params.temperature === undefined ? {} : { temperature: params.temperature }),
        ...(params.omitTemperature === true ? { omitTemperature: true } : {}),
        ...(params.modelInfo === undefined ? {} : { modelInfo: params.modelInfo }),
      });
      if (call === null) {
        throw new Error('还没有可用的模型凭据，请先在设置中心配置主 Agent 默认模型。');
      }

      const combinedSignal =
        params.signal === undefined
          ? AbortSignal.timeout(modelRequestTimeoutMs)
          : AbortSignal.any([params.signal, AbortSignal.timeout(modelRequestTimeoutMs)]);

      const pieces: string[] = [];
      const reasoningPieces: string[] = [];
      let usage: UsageReport = emptyUsage();
      let finishReason: string | undefined;

      for await (const frame of streamWithRetry(call, {
        messages: params.messages,
        signal: combinedSignal,
      })) {
        if (frame.type === 'text') {
          pieces.push(frame.delta);
          // Awaited on purpose: the caller persists each delta to the event log, and the
          // contract is that no delta is still in flight when the call resolves.
          await params.onDelta(frame.delta);
        }
        if (frame.type === 'reasoning') {
          reasoningPieces.push(frame.delta);
          if (params.onReasoning !== undefined) await params.onReasoning(frame.delta);
        }
        if (frame.type === 'usage') {
          usage = {
            ...usage,
            promptTokens: frame.promptTokens ?? usage.promptTokens,
            completionTokens: frame.completionTokens ?? usage.completionTokens,
            modelCalls: 1,
          };
        }
        if (frame.type === 'finish' && frame.reason !== null) finishReason = frame.reason;
      }
      // Surface a mid-stream abort to the caller with the signal's own reason: a manual stop
      // throws `AbortError`, an expired request budget throws `TimeoutError` (R1 P2).
      if (combinedSignal.aborted) throw abortReason(combinedSignal);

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
        // Issue #63 single-step bindings. Nothing is added for a step that binds no model, so an
        // unbound dispatch keeps the exact claims (and byte layout) it had before.
        ...(params.modelId === undefined || params.modelId.trim() === ''
          ? {}
          : { modelId: params.modelId.trim() }),
        ...(params.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: params.reasoningEffort }),
        ...(params.temperature === undefined || !Number.isFinite(params.temperature)
          ? {}
          : { temperature: params.temperature }),
        ...(params.omitTemperature === true ? { omitTemperature: true } : {}),
        ...(params.imageModelId === undefined || params.imageModelId.trim() === ''
          ? {}
          : { imageModelId: params.imageModelId.trim() }),
        // Issue #64 frozen snapshot labels: optional so pre-snapshot tokens keep their byte layout.
        ...(params.stepLabel === undefined || params.stepLabel.trim() === ''
          ? {}
          : { stepLabel: params.stepLabel.trim() }),
        ...(params.providerName === undefined || params.providerName.trim() === ''
          ? {}
          : { providerName: params.providerName.trim() }),
        ...(params.displayName === undefined || params.displayName.trim() === ''
          ? {}
          : { displayName: params.displayName.trim() }),
        ...(params.protocol === undefined ? {} : { protocol: params.protocol }),
        ...(params.imageProviderName === undefined || params.imageProviderName.trim() === ''
          ? {}
          : { imageProviderName: params.imageProviderName.trim() }),
        ...(params.imageDisplayName === undefined || params.imageDisplayName.trim() === ''
          ? {}
          : { imageDisplayName: params.imageDisplayName.trim() }),
        ...(params.imageProtocol === undefined ? {} : { imageProtocol: params.imageProtocol }),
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
      const tools =
        Array.isArray(body.tools) && body.tools.length > 0 ? body.tools : undefined;

      // A sandbox step is always the agent channel. Credential lookup happens per request so a key
      // saved in the dialog applies without a restart. Issue #63: the signed claims supply the
      // step's own model, thinking tier and temperature; claims win over the body's `modelRef`
      // because only the control plane can say which model the step was configured with, and each
      // field being absent means "use that model's own default".
      const claimedTemperature =
        typeof claims.temperature === 'number' && Number.isFinite(claims.temperature)
          ? claims.temperature
          : undefined;
      const claimedReasoning = claimedReasoningEffort(claims.reasoningEffort);
      // A claim carrying a strength/temperature but **no** `modelId` means the step follows the
      // default model and only overrides how hard it thinks. The target is then `default:llm`
      // (empty ref), never the body's hint: applying the step's strength to a model it never chose
      // would be a different model than the drawer promised.
      const followsDefault = claimedReasoning !== undefined || claimedTemperature !== undefined;
      const modelRef =
        claimString(claims.modelId) ??
        (followsDefault || typeof body.modelRef !== 'string' ? '' : body.modelRef);
      const claimedProtocolValue = claimedProtocol(claims.protocol);
      const claimedStepLabel = claimString(claims.stepLabel);
      const claimedProviderName = claimString(claims.providerName);
      const claimedDisplayName = claimString(claims.displayName);
      let call: ResolvedCall | null;
      try {
        call = await resolveCall({
          modelRef,
          light: false,
          ...(claimedReasoning === undefined ? {} : { reasoningEffort: claimedReasoning }),
          ...(claimedTemperature === undefined ? {} : { temperature: claimedTemperature }),
          ...(claims.omitTemperature === true ? { omitTemperature: true } : {}),
          modelInfo: {
            stepId: claims.nodeId,
            slot: 'llm',
            ...(claimedStepLabel === undefined ? {} : { stepLabel: claimedStepLabel }),
            ...(claimedProviderName === undefined ? {} : { providerName: claimedProviderName }),
            ...(claimedDisplayName === undefined ? {} : { displayName: claimedDisplayName }),
            ...(claimedProtocolValue === undefined ? {} : { protocol: claimedProtocolValue }),
          },
        });
      } catch (error) {
        if (error instanceof ModelUnavailableAtRuntimeError) {
          return sseResponse(async function* unavailableModel() {
            yield { error: scrubRunText(claims.runId, error.message) };
          });
        }
        throw error;
      }
      if (call === null) {
        return sseResponse(async function* noModel() {
          yield {
            error: scrubRunText(
              claims.runId,
              '还没有可用的模型凭据，请先在设置中心配置主 Agent 默认模型。',
            ),
          };
        });
      }

      const signal = AbortSignal.timeout(modelRequestTimeoutMs);
      return sseResponse(async function* relay() {
        let completionTokens = 0;
        let promptTokens = 0;
        let sawUsage = false;
        let sawToolCalls = false;
        let finishReason: string | undefined;
        try {
          for await (const frame of streamWithRetry(call, {
            messages: body.messages as unknown[],
            ...(tools === undefined ? {} : { tools }),
            signal,
          })) {
            switch (frame.type) {
              case 'text':
                yield { delta: frame.delta };
                break;
              case 'toolCalls':
                sawToolCalls = true;
                // Fragments are relayed verbatim: the sandbox keys them by provider index and
                // assembles each call only once its arguments are complete.
                yield { toolCalls: frame.parts };
                break;
              case 'usage':
                sawUsage = true;
                promptTokens = frame.promptTokens ?? promptTokens;
                completionTokens = frame.completionTokens ?? completionTokens;
                break;
              case 'finish':
                if (frame.reason !== null) {
                  finishReason = frame.reason;
                  yield { finishReason: frame.reason };
                }
                break;
              case 'reasoning':
                // Reasoning deltas are dropped here: the sandbox frame format has no field for
                // them, and widening it would change `proxy-stream.ts` byte-for-byte.
                break;
            }
          }
        } catch (error) {
          // A persistent network failure is reported as an SSE `{ error }` frame, the same shape
          // an upstream 4xx/5xx produces, so the sandbox parser reports a model error rather than
          // receiving a bare HTTP 500 it cannot decode.
          yield { error: scrubRunText(claims.runId, errorMessage(error, call.secret)) };
          return;
        }
        if (sawUsage) {
          // Kept: `proxy-stream.ts` fills `message.usage` from this frame, which the cost
          // readout and `measureMetrics` depend on.
          yield { usage: { promptTokens, completionTokens } };
        }
        yield {
          done: true,
          ...(sawToolCalls ? { finishReason: 'tool_calls' } : finishReason === undefined ? {} : { finishReason }),
        };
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
        imageModelRef?: unknown;
        /**
         * The `generate_image` tool's own field: the wire model name (or a catalogue id) the step
         * was configured with. Before #63 the gateway read only `imageModelRef`, so this field —
         * the one the tool actually sends — was silently dropped.
         */
        model?: unknown;
      } | null;
      if (body === null || typeof body.prompt !== 'string' || body.prompt.trim() === '') {
        return new Response('bad request', { status: 400 });
      }
      // Issue #33 P1-7: the image tool sends reference image paths, but neither
      // `images/generations` nor Gemini's image model path takes reference images here.
      // Silently dropping them (the old behaviour) made a "generate from my logo" call invent an
      // image with no logo and report success. Fail loudly with a clear, scrubbed message instead.
      const referencePaths = Array.isArray(body.referencePaths)
        ? body.referencePaths.filter(
            (value): value is string => typeof value === 'string' && value.trim() !== '',
          )
        : [];
      if (referencePaths.length > 0) {
        return imageFailure(
          scrubRunText(
            claims.runId,
            '当前图像生成协议不支持参考图（referencePaths），无法按参考图生成；请移除参考图后重试。',
          ),
          501,
        );
      }
      // Forwarded only when the caller named one: an explicit `size` the provider does not
      // support is a hard 400, while omitting it lets the provider use its own default.
      const size = typeof body.size === 'string' && body.size !== '' ? body.size : undefined;

      // Issue #63: the step's own image slot wins, then the sandbox's own hint (the `generate_image`
      // tool sends the wire model name as `model`), then the workspace default.
      // Issue #64: a frozen `claims.imageModelId` is a binding decision — if it was deleted or
      // disabled mid-run the step must fail explicitly instead of silently falling back.
      const claimedImageId = claimString(claims.imageModelId);
      let resolved: ModelTarget | null = null;
      if (claimedImageId !== undefined) {
        resolved = await resolveImageRef(claimedImageId);
        if (resolved === null) {
          const claimedImageProtocol = claimedProtocol(claims.imageProtocol);
          const error = new ModelUnavailableAtRuntimeError({
            modelId: claimedImageId,
            stepId: claims.nodeId,
            ...(claimString(claims.stepLabel) === undefined
              ? {}
              : { stepLabel: claimString(claims.stepLabel)! }),
            ...(claimString(claims.imageProviderName) === undefined
              ? {}
              : { providerName: claimString(claims.imageProviderName)! }),
            ...(claimString(claims.imageDisplayName) === undefined
              ? {}
              : { displayName: claimString(claims.imageDisplayName)! }),
            slot: 'image',
            reason: '模型不存在或已停用',
          });
          void claimedImageProtocol;
          return imageFailure(scrubRunText(claims.runId, error.message));
        }
        const claimedImageProtocol = claimedProtocol(claims.imageProtocol);
        if (
          claimedImageProtocol !== undefined &&
          claimedImageProtocol !== resolved.protocol
        ) {
          resolved = { ...resolved, protocol: claimedImageProtocol };
        }
      } else {
        const imageRefs = [
          claimString(body.imageModelRef),
          claimString(body.model),
        ].filter((ref): ref is string => ref !== undefined);
        for (const ref of [...imageRefs, 'default:image']) {
          resolved = await resolveImageRef(ref);
          if (resolved !== null) break;
        }
      }
      const secret =
        resolved === null ? null : await resolveSecret(resolved.modelId).catch(() => null);
      if (resolved === null || secret === null) {
        return imageFailure(
          scrubRunText(
            claims.runId,
            '还没有可用的生图模型，请先在设置中心配置默认生图模型。',
          ),
        );
      }

      try {
        const image = await transport.generateImage(resolved, secret, {
          prompt: body.prompt,
          ...(size === undefined ? {} : { size }),
          timeoutMs: imageRequestTimeoutMs,
        });
        // The sandbox tool speaks the OpenAI images shape, so the decoded bytes are wrapped
        // back into it rather than teaching the tool a second response shape.
        return new Response(JSON.stringify({ data: [{ b64_json: image.b64 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      } catch (error) {
        if (error instanceof ModelTransportError && error.code === 'kind_unsupported') {
          return imageFailure(
            withKnownSecrets(scrubRunText(claims.runId, error.message), secret),
            501,
          );
        }
        return imageFailure(
          withKnownSecrets(
            scrubRunText(claims.runId, error instanceof Error ? error.message : String(error)),
            secret,
          ),
        );
      }
    },
  };
}

/** The scrubbed, single-line description of a failed upstream call. */
function errorMessage(error: unknown, secret: TransportSecret | null = null): string {
  const scrub = (text: string): string =>
    secret === null ? text : scrubKnownSecrets(text, [secret.apiKey, secret.baseUrl ?? '']);
  if (error instanceof ModelTransportError) return scrub(error.message);
  const info = upstreamErrorInfo(error);
  // The old hand-written client printed the response body alone; prefer it over the SDK's
  // English message so the frame reads `upstream <status>: <body>` (Issue #62 P1-6).
  const raw = info.responseBody ?? info.text;
  if (info.statusCode !== undefined) {
    const detail = raw.trim() === '' ? '' : `: ${scrub(raw.slice(0, 512))}`;
    return `upstream ${String(info.statusCode)}${detail}`;
  }
  const detail =
    raw.trim() === '' ? (error instanceof Error ? error.message : String(error)) : raw;
  return `upstream request failed: ${scrub(detail.slice(0, 512))}`;
}

function imageFailure(message: string, status = 502): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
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