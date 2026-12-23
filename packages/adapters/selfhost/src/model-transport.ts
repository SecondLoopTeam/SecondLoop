import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  jsonSchema,
  streamText,
  tool,
  generateImage,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import {
  anthropicMaxTokens,
  clampReasoningEffort,
  lowestTier,
  normalizeReasoningEffort,
  resolveModelReasoning,
  type ConcreteReasoningEffort,
  type ModelReasoningSpec,
  type ModelTarget,
  type ProbeResult,
  type ProviderProtocol,
  type ReasoningEffort,
  type ReasoningWireMode,
} from '@secondloop/core';

/**
 * The three-protocol transport (Issue #62, Ticket 1A).
 *
 * One seam between "a resolved model target + its secret" and the four things the control plane
 * actually does with a model: stream a chat completion (with tools, images and a reasoning
 * strength), generate an image, list the channel's models, and answer "does this model work".
 *
 * It is deliberately credential- and route-free: {@link TransportSecret} is handed in by the
 * caller that owns the ciphertext, and nothing here touches the database. That is what keeps
 * `ModelTarget` free of `apiKey`/`baseUrl` (T1-0's structural AC5 guarantee) while the transport
 * still needs an endpoint and a key to make a call.
 *
 * The only third-party surface is the AI SDK: `streamText` produces the frames, and each
 * protocol gets its own provider factory. The OpenAI-compatible path keeps the historical wire
 * behaviour (no `max_tokens`, `stream_options.include_usage`, trailing-slash-normalised base URL)
 * so existing relays keep working unchanged.
 */

/**
 * The decrypted credential for one call. Only the control plane ever holds one; never logged
 * or serialised.
 *
 * `baseUrl` rides along because {@link ModelTarget} deliberately carries no endpoint (T1-0's
 * structural AC5 guarantee) while a protocol factory still needs one. Both fields are resolved
 * by the catalog's internal `resolveSecret`, which is the same seam the ciphertext never leaves.
 */
export interface TransportSecret {
  apiKey: string;
  /** The provider's endpoint, trailing slashes already allowed; resolved internally only. */
  baseUrl?: string;
}

/** Reasoning strength applied to one call; `default` means "send nothing". */
export interface StreamRequest {
  /** OpenAI chat-shaped messages — the sandbox and the fast path both speak this shape. */
  messages: unknown[];
  /** OpenAI function-shaped tool declarations; converted per protocol. */
  tools?: unknown[];
  temperature?: number;
  /**
   * Send no temperature even when the target has a default.
   *
   * The 4B light channel needs this: `lightProfile` drops the temperature because a thinking
   * request and a temperature are mutually exclusive on some protocols, and falling back to the
   * model default would silently reintroduce it.
   */
  omitTemperature?: boolean;
  /** Overrides the target's own default reasoning tier. */
  reasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** One normalised stream frame, independent of the protocol that produced it. */
export type TransportFrame =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | {
      type: 'toolCalls';
      parts: { index: number; id?: string; name?: string; argumentsDelta?: string }[];
    }
  | { type: 'finish'; reason: string | null }
  | { type: 'usage'; promptTokens?: number; completionTokens?: number };

/** A channel's advertised model list. Mirrors {@link ProbeResult.models}. */
export type ProbeModelList = ProbeResult['models'];

export type ModelTransportErrorCode = 'kind_unsupported' | 'not_configured' | 'upstream';

/** A transport failure with a stable code so callers can map it to an HTTP/status shape. */
export class ModelTransportError extends Error {
  readonly code: ModelTransportErrorCode;
  readonly status?: number;

  constructor(code: ModelTransportErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'ModelTransportError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface ModelTransport {
  stream(
    target: ModelTarget,
    secret: TransportSecret,
    req: StreamRequest,
  ): AsyncIterable<TransportFrame>;
  generateImage(
    target: ModelTarget,
    secret: TransportSecret,
    req: { prompt: string; size?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ b64: string; mimeType: string }>;
  listModels(
    target: Pick<ModelTarget, 'protocol'>,
    secret: TransportSecret,
    baseUrl: string,
  ): Promise<ProbeModelList>;
  probeText(
    target: ModelTarget,
    secret: TransportSecret,
  ): Promise<{ ok: boolean; message: string; latencyMs?: number }>;
}

export interface ModelTransportDeps {
  /** Injected for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Base delay between automatic transient retries, in ms (tests use 0). */
  retryDelayMs?: number;
}

/** Default ceiling for a model-list request: a slow channel must not stall the settings page. */
export const MODEL_LIST_TIMEOUT_MS = 10_000;

/**
 * Ceiling for a single connectivity probe.
 *
 * Deliberately longer than the model-list cap: a probe is one real completion, and a slow
 * first token must not be reported as "network unreachable". Probe requests also pin the
 * lowest reasoning tier (see {@link probeText}) so a model the operator set to `high` does not
 * burn its budget — and blow this ceiling — just to say hello.
 */
export const PROBE_TIMEOUT_MS = 30_000;

/** One Chinese line for a network-level failure (no HTTP status); never the raw English detail. */
const NETWORK_UNREACHABLE_MESSAGE = '无法连接渠道，请检查接口地址或网络';

/** One Chinese line for a model-list timeout; never the raw English abort detail. */
const MODEL_LIST_TIMEOUT_MESSAGE = '拉取模型列表超时，请检查接口地址或网络';

/**
 * In-process negative latches, keyed `providerId + modelKey + paramKind`.
 *
 * Process-scoped on purpose: a restart is exactly when the operator may have fixed the relay,
 * so persisting this would suppress the parameter forever. Shared by the naming, gateway and
 * probe paths by living in the transport that all of them go through.
 */
const paramLatches = new Set<string>();

/** Clear every latch. Only tests and an operator-initiated "re-test" need this. */
export function clearModelTransportLatches(): void {
  paramLatches.clear();
}

/** Whether a `(provider, model, paramKind)` combination is currently latched off. */
export function isTransportParamLatched(
  providerId: string,
  modelKey: string,
  paramKind: 'reasoning' | 'tools',
): boolean {
  return paramLatches.has(latchKey(providerId, modelKey, paramKind));
}

function latchKey(providerId: string, modelKey: string, paramKind: string): string {
  return `${providerId}\u0000${modelKey}\u0000${paramKind}`;
}

/**
 * A 400/422 body only counts as "this relay rejects the reasoning field" when it names one of
 * the three protocols' real reasoning fields.
 */
const REASONING_REJECTION =
  /reasoning[\s_.-]?effort|\breasoning\b|\bthinking\b|thinking[\s_.-]?(?:config|level|budget|type)|\boutput[\s_.-]?config\b|\beffort\b|budget[\s_.-]?tokens?/iu;

/** Reusable reasoning-field token for the parameter-vs-value classification regexes. */
const REASONING_FIELD_TOKEN =
  '(?:reasoning[\\s_.-]?effort|\\breasoning\\b|thinking(?:[\\s_.-]?(?:config|level|budget|type))?|output[\\s_.-]?config(?:[\\s_.-]?effort)?|\\beffort\\b|budget[\\s_.-]?tokens?)';

/** The relay names the parameter itself as unknown/unrecognised (a parameter-level rejection). */
const UNKNOWN_REASONING_PARAM =
  /\b(?:unknown|unrecognized|unexpected|no\s+such)\b[\s\w-]{0,30}\b(?:field|param(?:eter)?|argument|property|key)\b/iu;

const PARAMETER_NOUN = '(?:parameter|param|field|property|argument|key)';
const PARAMETER_REJECTION_WORD =
  '(?:unknown|unrecognized|unexpected|unsupported|not\\s+supported|does\\s+not\\s+support|doesn\'t\\s+support|no\\s+such)';

/** `parameter reasoning_effort is not supported` / `unsupported field thinkingConfig`. */
const PARAMETER_LEVEL_REJECTION = new RegExp(
  `\\b${PARAMETER_REJECTION_WORD}\\b[\\s\\w_.\\-]{0,30}\\b${PARAMETER_NOUN}\\b|\\b${PARAMETER_NOUN}\\b[\\s\\w_.\\-]{0,30}\\b${PARAMETER_REJECTION_WORD}\\b`,
  'iu',
);

/** `reasoning_effort is not supported` / `thinkingLevel unsupported` (but not `unsupported value`). */
const FIELD_LEVEL_REJECTION = new RegExp(
  `${REASONING_FIELD_TOKEN}[\\s\`'"()\\[\\]:.,-]{0,8}(?:\\bis\\s+not\\s+supported\\b|\\bare\\s+not\\s+supported\\b|\\bis\\s+unsupported\\b|\\bare\\s+unsupported\\b|\\bnot\\s+supported\\b(?!\\s+(?:value|values|tier|tiers|level|levels|effort))|\\bunsupported\\b(?!\\s+(?:value|values|tier|tiers|level|levels|effort)))`,
  'iu',
);

/** The relay recognises the parameter but rejects the requested value/tier explicitly. */
const UNSUPPORTED_REASONING_VALUE =
  /unsupported[_\s-]?value|invalid[_\s-]?(?:value|effort|tier|level)|invalid\s+(?:reasoning[\s_.-]?)?(?:effort|tier|level|value)|must\s+be\s+one\s+of|allowed\s+values?\b|supported\s+values?\b|not\s+one\s+of/iu;

/** An adaptive-mode Anthropic model rejecting the adaptive/thinking encoding. */
function rejectsAdaptiveMode(text: string): boolean {
  return (
    /budget[_\s-]?tokens?|budgetTokens|\badaptive\b|thinking[._\s-]?type/iu.test(text) ||
    (/\benabled\b/iu.test(text) && /\bthinking\b/iu.test(text))
  );
}

/** A budget-mode Anthropic model rejecting the enabled/budget encoding in favour of adaptive. */
function rejectsBudgetMode(text: string): boolean {
  return /\badaptive\b|\beffort\b|output_config/iu.test(text);
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/u, '');
}

/**
 * Normalise a Gemini endpoint to the versioned base the SDK and the model-list call both need.
 *
 * The official preset is `https://generativelanguage.googleapis.com` with no version segment;
 * the SDK then requests `/models/...` and 404s. The same rule as {@link modelListEndpoint}:
 * append `/v1beta` unless the path already ends in `/v1beta` or `/v1alpha`.
 */
function geminiBaseUrl(baseUrl: string): string {
  const base = stripTrailingSlashes(baseUrl.trim());
  return /\/v1(?:beta|alpha)$/u.test(base) ? base : `${base}/v1beta`;
}

function configuredBaseUrl(secret: TransportSecret): string {
  const normalized = stripTrailingSlashes((secret.baseUrl ?? '').trim());
  if (normalized === '') {
    throw new ModelTransportError(
      'not_configured',
      '尚未配置模型接口地址（Base URL），请先在设置中心填写。',
    );
  }
  return normalized;
}

/**
 * Build a protocol-native language model for one target.
 *
 * `fetchImpl` is injected so the contract suites can point the real SDK at a loopback server
 * without stubbing the SDK itself: the request bytes are then the provider's, not the test's.
 */
export function buildLanguageModel(
  target: ModelTarget,
  secret: TransportSecret,
  deps: { fetchImpl?: typeof fetch } = {},
): LanguageModel {
  const baseURL = configuredBaseUrl(secret);
  const injectedFetch = deps.fetchImpl;
  const fetchOption =
    injectedFetch === undefined
      ? {}
      : { fetch: injectedFetch };
  // OpenAI-compatible relays sometimes send `finish_reason: ""` on a chunk *after* the chunk
  // that reported a real reason (`length`, `tool_calls`). The SDK maps that empty string to
  // `other`, which then overwrites the real verdict and misreports a truncated reply as a
  // complete one (Issue #35). Normalising the empty value to `null` at the wire restores the
  // historical behaviour without touching any non-empty reason.
  //
  // The same wire hop restores three behaviours the hand-written parser had before the AI SDK
  // (Issue #62 P1-6): a `thinking` reasoning key is renamed to `reasoning_content` (inside
  // `choices[].delta` only, so prose is never rewritten), a chunk that omits `choices` gets an
  // empty array (the SDK requires it), and a stream that never sends a finish reason gets one
  // injected before `[DONE]` (the SDK otherwise raises "ended without a finish reason"). The
  // finish-reason injection needs stream state, so it is buffered line-by-line, never a regex.
  const sanitizedFetch: typeof fetch = async (input, init) => {
    const response = await (injectedFetch ?? fetch)(input, init);
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok || response.body === null || !contentType.includes('text/event-stream')) {
      return response;
    }
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = '';
    let sawFinishReason = false;

    const injectFinish = (): string => {
      if (sawFinishReason) return '';
      sawFinishReason = true;
      return `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`;
    };

    /** Rewrite one SSE line; a non-`data:` or non-JSON line is passed through untouched. */
    const rewriteLine = (line: string): string => {
      const match = /^data:(.*)$/su.exec(line);
      if (match === null) return line;
      const payload = (match[1] ?? '').trim();
      if (payload === '[DONE]') return `${injectFinish()}${line}`;
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return line;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return line;
      const record = parsed as Record<string, unknown>;
      const choices = record['choices'];
      if (!Array.isArray(choices)) {
        record['choices'] = [];
      } else {
        for (const choice of choices) {
          if (typeof choice !== 'object' || choice === null) continue;
          const entry = choice as Record<string, unknown>;
          const finish = entry['finish_reason'];
          if (finish === '') entry['finish_reason'] = null;
          else if (typeof finish === 'string' && finish !== '') sawFinishReason = true;
          const delta = entry['delta'];
          if (typeof delta === 'object' && delta !== null) {
            const deltaRecord = delta as Record<string, unknown>;
            if ('thinking' in deltaRecord) {
              if (!('reasoning_content' in deltaRecord)) {
                deltaRecord['reasoning_content'] = deltaRecord['thinking'];
              }
              delete deltaRecord['thinking'];
            }
          }
        }
      }
      return `data: ${JSON.stringify(record)}`;
    };

    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          buffer += decoder.decode(chunk, { stream: true });
          let newline = buffer.indexOf('\n');
          let out = '';
          while (newline >= 0) {
            let line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (line.endsWith('\r')) line = line.slice(0, -1);
            out += `${rewriteLine(line)}\n`;
            newline = buffer.indexOf('\n');
          }
          if (out !== '') controller.enqueue(encoder.encode(out));
        },
        flush(controller) {
          buffer += decoder.decode();
          let out = '';
          if (buffer !== '') {
            out += `${rewriteLine(buffer)}\n`;
            buffer = '';
          }
          out += injectFinish();
          if (out !== '') controller.enqueue(encoder.encode(out));
        },
      }),
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  switch (target.protocol) {
    case 'anthropic': {
      const provider = createAnthropic({ baseURL, apiKey: secret.apiKey, ...fetchOption });
      return provider(target.modelKey);
    }
    case 'gemini': {
      const provider = createGoogleGenerativeAI({
        baseURL: geminiBaseUrl(baseURL),
        apiKey: secret.apiKey,
        ...fetchOption,
      });
      return provider(target.modelKey);
    }
    case 'openai': {
      const provider = createOpenAICompatible({
        // The namespace must be `openaiCompatible` so the SDK both parses `reasoningEffort` and
        // spreads unknown toggle fields (`thinking`, `enable_thinking`) onto the request body.
        name: 'openaiCompatible',
        baseURL,
        apiKey: secret.apiKey,
        includeUsage: true,
        fetch: sanitizedFetch,
      });
      return provider(target.modelKey);
    }
  }
}

/** What one call should send on the wire, derived from the frozen reasoning policy. */
export interface ModelCallSettings {
  providerOptions?: Record<string, Record<string, unknown>>;
  maxOutputTokens?: number;
  temperature?: number;
  /** The tier that will actually take effect, after clamping. */
  effectiveReasoning: ReasoningEffort;
}

/** Optional overrides used by the transport's fault-tolerance retry state machine. */
export interface ModelCallSettingsOptions {
  /** Force the Anthropic wire encoding (`adaptive` ↔ `budget`) after a relay rejection. */
  modeOverride?: ReasoningWireMode;
}

const ALL_CONCRETE_TIERS: readonly ConcreteReasoningEffort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/** Tiers each wire mode can physically express; unknown-default tiers are narrowed to these. */
const TIERS_BY_MODE: Record<ReasoningWireMode, readonly ConcreteReasoningEffort[]> = {
  none: [],
  'openai-effort': ALL_CONCRETE_TIERS,
  'openai-toggle-effort': ALL_CONCRETE_TIERS,
  'anthropic-adaptive': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  'anthropic-budget': ['none', 'low', 'medium', 'high'],
  'gemini-level': ['minimal', 'low', 'medium', 'high', 'xhigh'],
  'gemini-budget': ['none', 'minimal', 'low', 'medium', 'high'],
};

const ANTHROPIC_BUDGET_FALLBACK: Partial<Record<ConcreteReasoningEffort, number>> = {
  low: 1024,
  medium: 4096,
  high: 16384,
};

const GEMINI_BUDGET_FALLBACK: Partial<Record<ConcreteReasoningEffort, number>> = {
  none: 0,
  minimal: 128,
  low: 1024,
  medium: 4096,
  high: 16384,
  xhigh: 16384,
  max: 16384,
};

interface ResolvedReasoningCall {
  spec: ModelReasoningSpec;
  mode: ReasoningWireMode;
  tiers: ConcreteReasoningEffort[];
  effort: ReasoningEffort;
}

/** Resolve registry spec + wire mode + clamped concrete tier for one call. */
function resolveReasoningCall(
  target: ModelTarget,
  requested: ReasoningEffort,
  options?: ModelCallSettingsOptions,
): ResolvedReasoningCall {
  const spec = resolveModelReasoning({ protocol: target.protocol, modelKey: target.modelKey });
  const mode = options?.modeOverride ?? spec.mode;
  const allowed = TIERS_BY_MODE[mode];
  const tiers = spec.tiers.filter((tier) => allowed.includes(tier));
  const normalized = normalizeReasoningEffort(requested) ?? 'default';
  const clamp = clampReasoningEffort({ tiers }, normalized);
  return { spec, mode, tiers, effort: clamp.effort };
}

const TIER_RANK: Record<ConcreteReasoningEffort, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

/** Next lower non-`none` concrete tier present in `tiers`, or undefined when none exists. */
function nextLowerThinkingTier(
  tiers: readonly ConcreteReasoningEffort[],
  current: ReasoningEffort,
): ConcreteReasoningEffort | undefined {
  if (current === 'default' || current === 'none') return undefined;
  const currentRank = TIER_RANK[current];
  let best: ConcreteReasoningEffort | undefined;
  for (const tier of tiers) {
    if (tier === 'none') continue;
    if (TIER_RANK[tier] >= currentRank) continue;
    if (best === undefined || TIER_RANK[tier] > TIER_RANK[best]) best = tier;
  }
  return best;
}

/**
 * Turn a requested tier into per-protocol options.
 *
 * Shared by the transport and `agent-chat.ts` so the main agent and every other caller apply
 * exactly the same mapping, and so the Anthropic `max_tokens` floor lives in one place
 * (`anthropicMaxTokens`, frozen in `packages/core`). The reasoning registry is authoritative:
 * the target's stored capability blob never decides the wire shape.
 */
export function modelCallSettings(
  target: ModelTarget,
  requested: ReasoningEffort,
  temperature: number | undefined,
  options?: ModelCallSettingsOptions,
): ModelCallSettings {
  const { spec, mode, tiers, effort } = resolveReasoningCall(target, requested, options);
  const omitTemperature =
    spec.omitsTemperature === 'always' ||
    (spec.omitsTemperature === 'when-thinking' && effort !== 'default' && effort !== 'none');
  const temperatureField = (): { temperature?: number } =>
    omitTemperature || temperature === undefined ? {} : { temperature };

  switch (mode) {
    case 'none':
      return {
        effectiveReasoning: 'default',
        ...temperatureField(),
        ...(target.protocol === 'anthropic' ? { maxOutputTokens: anthropicMaxTokens(0) } : {}),
      };
    case 'openai-effort':
      if (effort === 'default') {
        return { effectiveReasoning: 'default', ...temperatureField() };
      }
      return {
        providerOptions: { openaiCompatible: { reasoningEffort: effort } },
        effectiveReasoning: effort,
        ...temperatureField(),
      };
    case 'openai-toggle-effort': {
      if (effort === 'default') {
        return { effectiveReasoning: 'default', ...temperatureField() };
      }
      const openaiCompatible: Record<string, unknown> = { reasoningEffort: effort };
      if (spec.family === 'qwen' || spec.toggle === 'enable-thinking') {
        openaiCompatible['enable_thinking'] = effort !== 'none';
      } else {
        openaiCompatible['thinking'] = { type: effort === 'none' ? 'disabled' : 'enabled' };
      }
      return {
        providerOptions: { openaiCompatible },
        effectiveReasoning: effort,
        ...temperatureField(),
      };
    }
    case 'anthropic-adaptive': {
      if (effort === 'default') {
        return {
          effectiveReasoning: 'default',
          maxOutputTokens: anthropicMaxTokens(0),
          ...temperatureField(),
        };
      }
      const anthropic: Record<string, unknown> =
        effort === 'none'
          ? { thinking: { type: 'disabled' } }
          : { thinking: { type: 'adaptive' }, effort };
      return {
        providerOptions: { anthropic },
        maxOutputTokens: anthropicMaxTokens(0),
        effectiveReasoning: effort,
        ...temperatureField(),
      };
    }
    case 'anthropic-budget': {
      if (effort === 'default') {
        return {
          effectiveReasoning: 'default',
          maxOutputTokens: anthropicMaxTokens(0),
          ...temperatureField(),
        };
      }
      if (effort === 'none') {
        return {
          providerOptions: { anthropic: { thinking: { type: 'disabled' } } },
          maxOutputTokens: anthropicMaxTokens(0),
          effectiveReasoning: 'none',
          ...temperatureField(),
        };
      }
      // @ai-sdk/anthropic writes `max_tokens = maxOutputTokens + thinkingBudget` (its
      // `maxOutputTokens` means "answer tokens, thinking excluded"). The frozen contract is the
      // *wire* value `anthropicMaxTokens(budget)`, so the non-thinking part is that value minus
      // the budget.
      let budgetTokens =
        spec.budgetByTier?.[effort] ?? ANTHROPIC_BUDGET_FALLBACK[effort] ?? 16384;
      let effective: ReasoningEffort = effort;
      const maxOutput = target.capabilities.maxOutput;
      if (
        typeof maxOutput === 'number' &&
        maxOutput > 0 &&
        anthropicMaxTokens(budgetTokens) > maxOutput
      ) {
        const allCandidates: Array<{ tier: 'low' | 'medium' | 'high'; budget: number }> = [
          { tier: 'high', budget: spec.budgetByTier?.high ?? 16384 },
          { tier: 'medium', budget: spec.budgetByTier?.medium ?? 4096 },
          { tier: 'low', budget: spec.budgetByTier?.low ?? 1024 },
        ];
        const candidates = allCandidates.filter((candidate) => tiers.includes(candidate.tier));
        const fit = candidates.find((candidate) => anthropicMaxTokens(candidate.budget) <= maxOutput);
        if (fit === undefined) {
          return {
            effectiveReasoning: 'default',
            maxOutputTokens: anthropicMaxTokens(0),
            ...temperatureField(),
          };
        }
        budgetTokens = fit.budget;
        effective = fit.tier;
      }
      const wireMaxTokens = anthropicMaxTokens(budgetTokens);
      return {
        providerOptions: {
          anthropic: { thinking: { type: 'enabled', budgetTokens } },
        },
        maxOutputTokens: wireMaxTokens - budgetTokens,
        effectiveReasoning: effective,
      };
    }
    case 'gemini-level': {
      if (effort === 'default') {
        return { effectiveReasoning: 'default', ...temperatureField() };
      }
      const thinkingLevel = effort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
      return {
        providerOptions: { google: { thinkingConfig: { thinkingLevel } } },
        effectiveReasoning: effort,
        ...temperatureField(),
      };
    }
    case 'gemini-budget': {
      if (effort === 'default') {
        return { effectiveReasoning: 'default', ...temperatureField() };
      }
      const thinkingBudget =
        effort === 'none'
          ? (spec.budgetByTier?.none ?? 0)
          : (spec.budgetByTier?.[effort] ?? GEMINI_BUDGET_FALLBACK[effort] ?? 4096);
      return {
        providerOptions: { google: { thinkingConfig: { thinkingBudget } } },
        effectiveReasoning: effort,
        ...temperatureField(),
      };
    }
  }
}

/** Parse a data URL into bytes + media type; the SDK wants bytes for Anthropic/Gemini. */
function decodeDataUrl(url: string): { data: Uint8Array; mediaType: string } | null {
  const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/su.exec(url);
  if (match === null) return null;
  const mediaType = match[1] ?? 'application/octet-stream';
  const payload = match[2] ?? '';
  try {
    // `Buffer` is available in the control plane; the transport only ever runs there.
    return { data: new Uint8Array(Buffer.from(payload, 'base64')), mediaType };
  } catch {
    return null;
  }
}

function imagePart(url: string, mediaType: string | undefined): ModelMessage['content'] {
  // A `file` part with an image media type is the shape the SDK's providers convert to their
  // native image blocks (`image` blocks are deprecated in this AI SDK line).
  const decoded = url.startsWith('data:') ? decodeDataUrl(url) : null;
  if (decoded !== null) {
    return [{ type: 'file', data: decoded.data, mediaType: decoded.mediaType }];
  }
  return [
    {
      type: 'file',
      data: new URL(url),
      mediaType: mediaType ?? 'image/png',
    },
  ];
}

/**
 * Convert OpenAI chat-shaped messages (what the sandbox and the fast path already produce) into
 * the SDK's `ModelMessage[]`.
 *
 * Only the shapes this repo actually emits are handled: text, image URLs/data URLs, assistant
 * tool calls and tool results. Anything unknown is dropped rather than guessed at — inventing a
 * part would make the upstream see something the caller never said.
 */
export function toModelMessages(messages: unknown[]): ModelMessage[] {
  const toolNamesById = new Map<string, string>();
  const converted: ModelMessage[] = [];

  for (const raw of messages) {
    if (typeof raw !== 'object' || raw === null) continue;
    const record = raw as {
      role?: unknown;
      content?: unknown;
      tool_calls?: unknown;
      tool_call_id?: unknown;
      name?: unknown;
    };
    const role = typeof record.role === 'string' ? record.role : '';
    if (role === 'system') {
      const text = textOf(record.content);
      if (text !== '') converted.push({ role: 'system', content: text });
      continue;
    }
    if (role === 'user') {
      converted.push({ role: 'user', content: toUserContent(record.content) as never });
      continue;
    }
    if (role === 'assistant') {
      const parts: unknown[] = [];
      const text = textOf(record.content);
      if (text !== '') parts.push({ type: 'text', text });
      if (Array.isArray(record.tool_calls)) {
        for (const call of record.tool_calls) {
          if (typeof call !== 'object' || call === null) continue;
          const entry = call as {
            id?: unknown;
            function?: { name?: unknown; arguments?: unknown };
          };
          const toolCallId = typeof entry.id === 'string' ? entry.id : '';
          const toolName = typeof entry.function?.name === 'string' ? entry.function.name : '';
          if (toolCallId === '' || toolName === '') continue;
          toolNamesById.set(toolCallId, toolName);
          parts.push({
            type: 'tool-call',
            toolCallId,
            toolName,
            input: parseJsonOrText(entry.function?.arguments),
          });
        }
      }
      if (parts.length > 0) converted.push({ role: 'assistant', content: parts as never });
      continue;
    }
    if (role === 'tool') {
      const toolCallId = typeof record.tool_call_id === 'string' ? record.tool_call_id : '';
      if (toolCallId === '') continue;
      const toolName = toolNamesById.get(toolCallId) ?? (typeof record.name === 'string' ? record.name : '');
      converted.push({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId,
            ...(toolName === '' ? {} : { toolName }),
            output: { type: 'text', value: textOf(record.content) },
          },
        ] as never,
      });
    }
  }
  return converted;
}

/**
 * Split the OpenAI-shaped turn into the SDK's two inputs.
 *
 * This AI SDK line rejects a `system` message inside `messages` (it is not a model message role);
 * every system turn becomes one `instructions` string, and the conversation keeps its order.
 */
export function toPrompt(messages: unknown[]): {
  instructions?: string;
  messages: ModelMessage[];
} {
  const all = toModelMessages(messages);
  const instructions = all
    .filter((message) => message.role === 'system')
    .map((message) => (typeof message.content === 'string' ? message.content : ''))
    .filter((text) => text !== '')
    .join('\n\n');
  return {
    ...(instructions === '' ? {} : { instructions }),
    messages: all.filter((message) => message.role !== 'system'),
  };
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const pieces: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      pieces.push(part);
      continue;
    }
    if (typeof part !== 'object' || part === null) continue;
    const record = part as { type?: unknown; text?: unknown };
    if (record.type === 'text' && typeof record.text === 'string') pieces.push(record.text);
  }
  return pieces.join('');
}

function toUserContent(content: unknown): ModelMessage['content'] {
  if (!Array.isArray(content)) return textOf(content);
  const parts: unknown[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push({ type: 'text', text: part });
      continue;
    }
    if (typeof part !== 'object' || part === null) continue;
    const record = part as {
      type?: unknown;
      text?: unknown;
      image_url?: unknown;
      image?: unknown;
      mediaType?: unknown;
    };
    if (record.type === 'text') {
      parts.push({ type: 'text', text: typeof record.text === 'string' ? record.text : '' });
      continue;
    }
    if (record.type === 'image_url') {
      const imageUrl = record.image_url;
      const url =
        typeof imageUrl === 'string'
          ? imageUrl
          : typeof imageUrl === 'object' && imageUrl !== null
            ? (imageUrl as { url?: unknown }).url
            : undefined;
      if (typeof url === 'string' && url !== '') {
        parts.push(...imagePart(url, undefined));
      }
      continue;
    }
    if (record.type === 'image') {
      if (typeof record.image === 'string' && record.image !== '') {
        parts.push(
          ...imagePart(
            record.image,
            typeof record.mediaType === 'string' ? record.mediaType : undefined,
          ),
        );
      }
      continue;
    }
  }
  return parts.length === 0 ? textOf(content) : (parts as never);
}

function parseJsonOrText(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? {};
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** Convert OpenAI `{type:'function', function:{name, description|parameters}}` declarations. */
export function toToolSet(tools: unknown[] | undefined): ToolSet {
  const set: ToolSet = {};
  if (tools === undefined) return set;
  for (const raw of tools) {
    if (typeof raw !== 'object' || raw === null) continue;
    const record = raw as {
      type?: unknown;
      name?: unknown;
      description?: unknown;
      parameters?: unknown;
      function?: { name?: unknown; description?: unknown; parameters?: unknown };
    };
    const fn = typeof record.function === 'object' && record.function !== null ? record.function : record;
    const name = typeof fn.name === 'string' ? fn.name : '';
    if (name === '') continue;
    const parameters =
      typeof fn.parameters === 'object' && fn.parameters !== null
        ? fn.parameters
        : { type: 'object', properties: {} };
    set[name] = tool({
      description: typeof fn.description === 'string' ? fn.description : undefined,
      inputSchema: jsonSchema(parameters as never),
    });
  }
  return set;
}

/** Recover an upstream HTTP status and body text out of whatever the SDK threw. */
export function upstreamErrorInfo(error: unknown): {
  statusCode: number | undefined;
  text: string;
  /** The raw response body alone, when the SDK exposed it separately from the message. */
  responseBody: string | undefined;
} {
  let statusCode: number | undefined;
  let responseBody: string | undefined;
  const messages: string[] = [];
  const seen = new Set<unknown>();
  const stack: unknown[] = [error];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || current === undefined || seen.has(current)) continue;
    if (typeof current === 'string') {
      messages.push(current);
      continue;
    }
    if (typeof current !== 'object') continue;
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (statusCode === undefined && typeof record['statusCode'] === 'number') {
      statusCode = record['statusCode'];
    }
    if (typeof record['message'] === 'string') messages.push(record['message']);
    if (typeof record['responseBody'] === 'string') {
      if (responseBody === undefined) responseBody = record['responseBody'];
      messages.push(record['responseBody']);
    }
    for (const key of ['lastError', 'cause', 'errors', 'error'] as const) {
      const next = record[key];
      if (Array.isArray(next)) stack.push(...next);
      else if (next !== undefined) stack.push(next);
    }
  }
  return { statusCode, text: messages.join(' '), responseBody };
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError' || error.name === 'TimeoutError';
}

function mapFinishReason(reason: string | undefined): string | null {
  if (reason === undefined || reason === 'unknown') return null;
  if (reason === 'tool-calls') return 'tool_calls';
  if (reason === 'content-filter') return 'content_filter';
  return reason;
}

/**
 * Convert the OpenAI `size` a skill asks for into Gemini's aspect ratio.
 *
 * Only the well-known sizes map; an unknown one is omitted rather than guessed, because a wrong
 * aspect ratio produces a wrong image instead of a clear rejection.
 */
export function aspectRatioForSize(size: string | undefined): `${number}:${number}` | undefined {
  if (size === undefined) return undefined;
  const known: Record<string, `${number}:${number}`> = {
    '1024x1024': '1:1',
    '1344x768': '16:9',
    '768x1344': '9:16',
    '1536x1024': '3:2',
    '1024x1536': '2:3',
    '1792x1024': '16:9',
    '1024x1792': '9:16',
  };
  return known[size];
}

/** The protocol path + auth headers for a hand-written model-list request (spike §2). */
function modelListEndpoint(
  protocol: ProviderProtocol,
  baseUrl: string,
): { url: string; headers: Record<string, string> } {
  const base = stripTrailingSlashes(baseUrl.trim());
  if (protocol === 'anthropic') {
    return {
      url: /\/v1$/u.test(base) ? `${base}/models` : `${base}/v1/models`,
      headers: { 'anthropic-version': '2023-06-01' },
    };
  }
  if (protocol === 'gemini') {
    return {
      url: `${geminiBaseUrl(base)}/models`,
      headers: {},
    };
  }
  return { url: `${base}/models`, headers: {} };
}

function authHeaders(
  protocol: ProviderProtocol,
  apiKey: string,
): Record<string, string> {
  switch (protocol) {
    case 'anthropic':
      return { 'x-api-key': apiKey };
    case 'gemini':
      return { 'x-goog-api-key': apiKey };
    case 'openai':
      return { authorization: `Bearer ${apiKey}` };
  }
}

function errorCodeForStatus(status: number | undefined): ProbeResult['errorCode'] {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'unsupported';
  if (status === 429) return 'rate_limited';
  if (status === undefined) return 'network';
  return 'unknown';
}

export function createModelTransport(deps: ModelTransportDeps = {}): ModelTransport {
  const retryBaseDelayMs = deps.retryDelayMs ?? 250;
  /** Hard cap on attempts for one call (initial + at most four parameter-degradation retries). */
  const MAX_TRANSPORT_ATTEMPTS = 5;

  const fetchImpl = (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): ReturnType<typeof fetch> => (deps.fetchImpl === undefined ? fetch(input, init) : deps.fetchImpl(input, init));

  async function retryDelay(attempt: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return;
    const base = retryBaseDelayMs * (attempt + 1);
    const delay = base === 0 ? 0 : base + Math.floor(Math.random() * base);
    if (delay === 0) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, delay);
      function done(): void {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      }
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /**
   * One upstream attempt, mapped frame by frame.
   *
   * Kept separate so the caller can retry a parameter rejection *before* any byte has been
   * handed downstream: a retried 400 has produced no frames, so the consumer never sees a
   * duplicate or a truncated reply.
   */
  async function* runOnce(params: {
    target: ModelTarget;
    secret: TransportSecret;
    messages: unknown[];
    tools: unknown[] | undefined;
    temperature: number | undefined;
    reasoning: ReasoningEffort;
    modeOverride: ReasoningWireMode | undefined;
    signal: AbortSignal | undefined;
  }): AsyncGenerator<TransportFrame, void, undefined> {
    const settings = modelCallSettings(
      params.target,
      params.reasoning,
      params.temperature,
      params.modeOverride === undefined ? undefined : { modeOverride: params.modeOverride },
    );
    const toolSet = toToolSet(params.tools);
    const prompt = toPrompt(params.messages);
    const result = streamText({
      model: buildLanguageModel(params.target, params.secret, { fetchImpl: deps.fetchImpl }),
      ...(prompt.instructions === undefined ? {} : { instructions: prompt.instructions }),
      messages: prompt.messages,
      ...(Object.keys(toolSet).length === 0 ? {} : { tools: toolSet }),
      abortSignal: params.signal,
      // The gateway owns transient retries: the SDK's own retry loop would multiply them and
      // its backoff would be invisible to the operator's timeout budget.
      maxRetries: 0,
      ...(settings.providerOptions === undefined
        ? {}
        : { providerOptions: settings.providerOptions as never }),
      ...(settings.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: settings.maxOutputTokens }),
      ...(settings.temperature === undefined ? {} : { temperature: settings.temperature }),
    });

    /** Tool-call fragments are keyed by the provider's tool-call id, then numbered in order. */
    const toolIndexById = new Map<string, number>();

    for await (const part of result.fullStream) {
      switch (part.type) {
        case 'text-delta':
          if (part.text !== '') yield { type: 'text', delta: part.text };
          break;
        case 'reasoning-delta':
          if (part.text !== '') yield { type: 'reasoning', delta: part.text };
          break;
        case 'tool-input-start': {
          const index = toolIndexById.size;
          toolIndexById.set(part.id, index);
          yield {
            type: 'toolCalls',
            parts: [{ index, id: part.id, name: part.toolName }],
          };
          break;
        }
        case 'tool-input-delta': {
          const index = toolIndexById.get(part.id);
          if (index === undefined) break;
          yield { type: 'toolCalls', parts: [{ index, argumentsDelta: part.delta }] };
          break;
        }
        case 'finish-step':
          yield {
            type: 'usage',
            promptTokens: part.usage.inputTokens,
            completionTokens: part.usage.outputTokens,
          };
          break;
        case 'finish':
          yield {
            type: 'usage',
            promptTokens: part.totalUsage.inputTokens,
            completionTokens: part.totalUsage.outputTokens,
          };
          yield { type: 'finish', reason: mapFinishReason(part.finishReason) };
          break;
        case 'abort':
          throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        case 'error':
          throw part.error;
        default:
          break;
      }
    }
  }

  /**
   * Combine the caller's cancellation with an optional per-request timeout.
   *
   * No timeout is invented when the caller supplies neither: the gateway already wraps its own
   * `modelRequestTimeoutMs`, and a hard-coded 300s cap here silently truncated an operator who
   * configured a longer budget (Issue #62 P2-3). An explicit `timeoutMs` still applies.
   */
  function combineSignals(
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
  ): AbortSignal | undefined {
    if (timeoutMs === undefined) return signal;
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  }

  return {
    async *stream(
      target: ModelTarget,
      secret: TransportSecret,
      req: StreamRequest,
    ): AsyncIterable<TransportFrame> {
      const signal = combineSignals(req.signal, req.timeoutMs);
      const requested =
        normalizeReasoningEffort(
          req.reasoningEffort ?? target.defaults.reasoningEffort ?? 'default',
        ) ?? 'default';
      const temperature =
        req.omitTemperature === true ? undefined : (req.temperature ?? target.defaults.temperature);
      // A latched pair never sends the parameter again: retrying the rejection on every call
      // would turn a known-incompatible relay into a permanent extra round-trip.
      let pendingLatch: string | null = null;
      let reasoning: ReasoningEffort = isTransportParamLatched(
        target.providerId,
        target.modelKey,
        'reasoning',
      )
        ? 'default'
        : requested;
      let modeOverride: ReasoningWireMode | undefined;
      let switchedAnthropicMode = false;
      let downgrades = 0;
      let stripped = false;
      const tools = req.tools;
      let emitted = 0;

      for (let attempt = 0; attempt < MAX_TRANSPORT_ATTEMPTS; attempt += 1) {
        try {
          for await (const frame of runOnce({
            target,
            secret,
            messages: req.messages,
            tools,
            temperature,
            reasoning,
            modeOverride,
            signal,
          })) {
            emitted += 1;
            yield frame;
          }
          // The retry only proves the parameter was the culprit when it actually succeeded.
          if (pendingLatch !== null) paramLatches.add(pendingLatch);
          return;
        } catch (error) {
          if (signal?.aborted === true) {
            throw signal.reason instanceof Error
              ? signal.reason
              : Object.assign(new Error('aborted'), { name: 'AbortError' });
          }
          if (isAbortError(error, signal)) throw error;
          const info = upstreamErrorInfo(error);
          // A rejected parameter arrives before any frame; retrying after content has been
          // relayed would duplicate it, so only a clean attempt may be degraded. Only the
          // reasoning parameter is retried: the Issue asks for thinking-parameter stripping,
          // and silently dropping tool declarations would hide a real failure (P2-5).
          const status = info.statusCode;
          if (
            emitted === 0 &&
            attempt < MAX_TRANSPORT_ATTEMPTS - 1 &&
            (status === 400 || status === 422)
          ) {
            const rejectedReasoning = REASONING_REJECTION.test(info.text);
            const current = resolveReasoningCall(
              target,
              reasoning,
              modeOverride === undefined ? undefined : { modeOverride },
            );
            const willSendThinking =
              current.mode !== 'none' && current.effort !== 'default';
            const latched = isTransportParamLatched(
              target.providerId,
              target.modelKey,
              'reasoning',
            );
            const hasReasoning = reasoning !== 'default' && willSendThinking && !latched;

            // Anthropic adaptive ↔ budget misjudgement: allow one cross-mode retry.
            if (target.protocol === 'anthropic' && !switchedAnthropicMode && willSendThinking) {
              if (current.mode === 'anthropic-adaptive' && rejectsAdaptiveMode(info.text)) {
                modeOverride = 'anthropic-budget';
                switchedAnthropicMode = true;
                continue;
              }
              if (current.mode === 'anthropic-budget' && rejectsBudgetMode(info.text)) {
                modeOverride = 'anthropic-adaptive';
                switchedAnthropicMode = true;
                continue;
              }
            }

            if (rejectedReasoning && hasReasoning) {
              const parameterUnsupported =
                UNKNOWN_REASONING_PARAM.test(info.text) ||
                PARAMETER_LEVEL_REJECTION.test(info.text) ||
                FIELD_LEVEL_REJECTION.test(info.text);
              const unsupportedValue =
                !parameterUnsupported && UNSUPPORTED_REASONING_VALUE.test(info.text);
              if (unsupportedValue) {
                const nextTier = nextLowerThinkingTier(current.tiers, current.effort);
                if (nextTier !== undefined && downgrades < 2) {
                  reasoning = nextTier;
                  downgrades += 1;
                  continue;
                }
              }
              // Parameter rejected, or no lower thinking tier remains: drop the reasoning
              // parameter once and only latch the pair when that retry succeeds.
              if (!stripped) {
                pendingLatch = latchKey(target.providerId, target.modelKey, 'reasoning');
                reasoning = 'default';
                modeOverride = undefined;
                stripped = true;
                continue;
              }
            }
          }
          throw error;
        }
      }
      throw new ModelTransportError('upstream', 'upstream retry budget exhausted');
    },

    async generateImage(
      target: ModelTarget,
      secret: TransportSecret,
      req: { prompt: string; size?: string; timeoutMs?: number; signal?: AbortSignal },
    ): Promise<{ b64: string; mimeType: string }> {
      if (target.kind !== 'image') {
        throw new ModelTransportError(
          'kind_unsupported',
          '该模型不是生图模型，无法用于图像生成。',
        );
      }
      if (target.protocol === 'anthropic') {
        throw new ModelTransportError(
          'kind_unsupported',
          'Anthropic 协议不支持文生图，请改用 OpenAI 兼容或 Gemini 协议的建模模型。',
        );
      }
      const signal = combineSignals(req.signal, req.timeoutMs);

      if (target.protocol === 'gemini') {
        const baseURL = geminiBaseUrl(configuredBaseUrl(secret));
        const provider = createGoogleGenerativeAI({
          baseURL,
          apiKey: secret.apiKey,
          ...(deps.fetchImpl === undefined ? {} : { fetch: deps.fetchImpl }),
        });
        const aspectRatio = aspectRatioForSize(req.size);
        try {
          const result = await generateImage({
            model: provider.image(target.modelKey),
            prompt: req.prompt,
            abortSignal: signal,
            maxRetries: 0,
            ...(aspectRatio === undefined ? {} : { aspectRatio }),
          });
          return { b64: result.image.base64, mimeType: result.image.mediaType };
        } catch (error) {
          throw imageUpstreamError(error);
        }
      }

      // OpenAI-compatible: keep the historical `images/generations` call verbatim (the sandbox's
      // image tool speaks this shape, including `response_format: b64_json`).
      const baseUrl = configuredBaseUrl(secret);
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/images/generations`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${secret.apiKey}`,
          },
          body: JSON.stringify({
            model: target.modelKey,
            prompt: req.prompt,
            n: 1,
            ...(req.size === undefined || req.size === '' ? {} : { size: req.size }),
            response_format: 'b64_json',
          }),
          signal,
        });
      } catch (error) {
        // A network-level throw has no status; map it to the same Chinese message the gemini
        // path and the text probe use instead of letting `fetch failed` escape.
        throw imageUpstreamError(error);
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new ModelTransportError(
          'upstream',
          `image upstream responded ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 512)}`}`,
          response.status,
        );
      }
      const payload = (await response.json().catch(() => null)) as {
        data?: Array<{ b64_json?: unknown }>;
      } | null;
      const encoded = payload?.data?.[0]?.b64_json;
      if (typeof encoded !== 'string' || encoded === '') {
        throw new ModelTransportError(
          'upstream',
          `image upstream responded ${response.status} without data[0].b64_json: ${JSON.stringify(payload).slice(0, 512)}`,
          200,
        );
      }
      return { b64: encoded, mimeType: 'image/png' };
    },

    async listModels(
      target: Pick<ModelTarget, 'protocol'>,
      secret: TransportSecret,
      baseUrl: string,
    ): Promise<ProbeModelList> {
      const endpoint = modelListEndpoint(target.protocol, baseUrl);
      const response = await fetchImpl(endpoint.url, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...endpoint.headers,
          ...authHeaders(target.protocol, secret.apiKey),
        },
        signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
      }).catch((error: unknown) => {
        // A network throw has no HTTP status: never echo Node's English `fetch failed`.
        if (
          error instanceof Error &&
          (error.name === 'TimeoutError' || error.name === 'AbortError')
        ) {
          throw new ModelTransportError('upstream', MODEL_LIST_TIMEOUT_MESSAGE);
        }
        throw new ModelTransportError('upstream', NETWORK_UNREACHABLE_MESSAGE);
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new ModelTransportError(
          'upstream',
          `模型列表接口返回 ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 256)}`}`,
          response.status,
        );
      }
      const payload = (await response.json().catch(() => null)) as unknown;
      if (typeof payload !== 'object' || payload === null) return [];
      const record = payload as {
        data?: unknown;
        models?: unknown;
      };
      if (Array.isArray(record.data)) {
        const models: NonNullable<ProbeModelList> = [];
        for (const entry of record.data) {
          if (typeof entry !== 'object' || entry === null) continue;
          const row = entry as { id?: unknown; display_name?: unknown; displayName?: unknown };
          if (typeof row.id !== 'string' || row.id === '') continue;
          const displayName =
            typeof row.display_name === 'string'
              ? row.display_name
              : typeof row.displayName === 'string'
                ? row.displayName
                : undefined;
          models.push({ modelKey: row.id, ...(displayName === undefined ? {} : { displayName }) });
        }
        return models;
      }
      if (Array.isArray(record.models)) {
        const models: NonNullable<ProbeModelList> = [];
        for (const entry of record.models) {
          if (typeof entry !== 'object' || entry === null) continue;
          const row = entry as {
            name?: unknown;
            displayName?: unknown;
            inputTokenLimit?: unknown;
            outputTokenLimit?: unknown;
          };
          if (typeof row.name !== 'string' || row.name === '') continue;
          models.push({
            modelKey: row.name.replace(/^models\//u, ''),
            ...(typeof row.displayName === 'string' && row.displayName !== ''
              ? { displayName: row.displayName }
              : {}),
            ...(typeof row.inputTokenLimit === 'number'
              ? { inputTokenLimit: row.inputTokenLimit }
              : {}),
            ...(typeof row.outputTokenLimit === 'number'
              ? { outputTokenLimit: row.outputTokenLimit }
              : {}),
          });
        }
        return models;
      }
      return [];
    },

    async probeText(
      target: ModelTarget,
      secret: TransportSecret,
    ): Promise<{ ok: boolean; message: string; latencyMs?: number }> {
      const startedAt = Date.now();
      try {
        let sawText = false;
        for await (const frame of this.stream(target, secret, {
          messages: [{ role: 'user', content: 'ping' }],
          reasoningEffort: lowestTier(target.capabilities.reasoning),
          timeoutMs: PROBE_TIMEOUT_MS,
        })) {
          if (frame.type === 'text' || frame.type === 'finish') sawText = true;
        }
        const latencyMs = Date.now() - startedAt;
        return sawText
          ? { ok: true, message: '连通正常', latencyMs }
          : { ok: false, message: '上游没有返回内容', latencyMs };
      } catch (error) {
        const latencyMs = Date.now() - startedAt;
        const { statusCode, text } = upstreamErrorInfo(error);
        if (error instanceof ModelTransportError) {
          return { ok: false, message: error.message, latencyMs };
        }
        // A network-level failure has no HTTP status: never append the raw English detail
        // (`fetch failed`, an exception name, …). One pure-Chinese line for every such case.
        if (statusCode === undefined) {
          return { ok: false, message: NETWORK_UNREACHABLE_MESSAGE, latencyMs };
        }
        const prefix =
          statusCode === 401 || statusCode === 403
            ? '鉴权失败（API Key 或权限不足）'
            : statusCode === 404
              ? '接口地址或模型不存在（404）'
              : `上游返回 ${String(statusCode)}`;
        const detail = text.trim() === '' ? '' : `：${text.slice(0, 200)}`;
        return { ok: false, message: `${prefix}${detail}`, latencyMs };
      }
    },
  };
}

/** Map any image-generation throw to the stable transport error shape. */
function imageUpstreamError(error: unknown): ModelTransportError {
  if (error instanceof ModelTransportError) return error;
  const info = upstreamErrorInfo(error);
  if (error instanceof Error && error.name === 'TimeoutError') {
    return new ModelTransportError('upstream', '图像生成请求超时');
  }
  // No HTTP status means the request never reached a response: report one Chinese line, not the
  // raw English (`fetch failed`) this path used to echo to the operator.
  if (info.statusCode === undefined) {
    return new ModelTransportError('upstream', NETWORK_UNREACHABLE_MESSAGE);
  }
  const detail = info.text.trim() === '' ? '' : `: ${info.text.slice(0, 512)}`;
  return new ModelTransportError(
    'upstream',
    `image upstream responded ${String(info.statusCode)}${detail}`,
    info.statusCode,
  );
}