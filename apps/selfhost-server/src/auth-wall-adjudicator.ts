import { lowestTier, type ModelTarget } from '@secondloop/core';
import {
  visionStateForProbeError,
  type ModelTransport,
  type TransportSecret,
  type TransportFrame,
} from '@secondloop/adapters-selfhost';

/**
 * Issue #112 L3b: the on-demand visual auth-wall adjudicator.
 *
 * Only a high-ambiguity edge candidate reaches here (the gateway's `shouldAdjudicateWithVision`
 * gate and `supportsVision` capability check run first). The adjudicator asks the current agent
 * model one tiny strict-JSON question over a masked viewport screenshot and is deliberately
 * conservative: timeouts, unsupported-vision rejections, malformed answers and every transport
 * error degrade to `unknown` and never throw into the browser tool flow.
 *
 * Budgets are enforced per step (default 3), per session (default 6), per URL minimum interval
 * (default 3s) and a session-local `(url, screenshotHash)` cache capped at 32 entries, so a
 * looping page can never multiply paid vision calls.
 */

export const AUTH_WALL_VISION_TIMEOUT_MS = 4_000;
export const AUTH_WALL_VISION_MAX_PER_STEP = 3;
export const AUTH_WALL_VISION_MAX_PER_SESSION = 6;
export const AUTH_WALL_VISION_MIN_INTERVAL_MS = 3_000;
export const AUTH_WALL_VISION_CACHE_MAX = 32;

export type AuthWallVisionBlocking = 'yes' | 'no' | 'unknown';
export type AuthWallVisionConfidence = 'high' | 'medium' | 'low';
export type AuthWallVisionErrorKind =
  | 'timeout'
  | 'model_error'
  | 'parse_error'
  | 'unsupported'
  | 'budget'
  | 'other';

export interface AuthWallAdjudicationRequest {
  sessionId: string;
  /** Step identity for the per-step budget; defaults to the session id. */
  stepKey?: string;
  url: string;
  screenshotBase64: string;
  mimeType?: string;
  screenshotHash: string;
  kind?: string;
  edge?: string;
  frameUrl?: string;
  signals?: string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface AuthWallAdjudicationResult {
  blocking: AuthWallVisionBlocking;
  confidence: AuthWallVisionConfidence;
  reason?: string;
  state: 'skipped' | 'requested' | 'done' | 'error' | 'unsupported' | 'budget';
  errorKind?: AuthWallVisionErrorKind;
  unsupportedVision?: boolean;
  cached?: boolean;
  modelId?: string;
  screenshotHash?: string;
  latencyMs?: number;
  tokensIn?: number;
  tokensOut?: number;
}

export interface AuthWallAdjudicatorResolvedModel {
  target: ModelTarget;
  secret: TransportSecret;
}

export interface AuthWallAdjudicatorOptions {
  transport: ModelTransport;
  /** Resolve the current step / default agent model. Never a new provider role. */
  resolveModel: () => Promise<AuthWallAdjudicatorResolvedModel | null>;
  now?: () => number;
  timeoutMs?: number;
  maxPerStep?: number;
  maxPerSession?: number;
  minIntervalMs?: number;
  cacheMax?: number;
}

export interface AuthWallAdjudicator {
  adjudicate(request: AuthWallAdjudicationRequest): Promise<AuthWallAdjudicationResult>;
  /** Issue #112 P2-6: release all in-memory state for a finished browser session. */
  clearSession(sessionId: string): void;
}

const VISION_PROMPT =
  '判断这张网页截图中是否存在阻断用户操作、要求登录/注册/验证的登录墙、登录弹窗或遮罩。\n' +
  '只输出严格的小 JSON，不要解释或代码块：' +
  '{"blocking":"yes|no|unknown","confidence":"high|medium|low","reason":"<=20字"}\n' +
  '不确定时 blocking 用 unknown。';

interface SessionAdjudicatorState {
  total: number;
  stepCounts: Map<string, number>;
  lastByUrl: Map<string, number>;
  cache: Map<string, AuthWallAdjudicationResult>;
  inFlight: Map<string, Promise<AuthWallAdjudicationResult>>;
  unsupported: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeBlocking(value: unknown): AuthWallVisionBlocking | null {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (lower === 'yes' || lower === 'no' || lower === 'unknown') return lower;
  if (lower === 'true') return 'yes';
  if (lower === 'false') return 'no';
  return null;
}

function normalizeConfidence(value: unknown): AuthWallVisionConfidence | null {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (lower === 'high' || lower === 'medium' || lower === 'low') return lower;
  return null;
}

/** Extract the first complete balanced `{...}` object from streamed text. */
function extractCompleteJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

function parseAdjudicationJson(text: string): AuthWallAdjudicationResult {
  const jsonText = extractCompleteJsonObject(text);
  if (jsonText === null) {
    return {
      blocking: 'unknown',
      confidence: 'low',
      state: 'error',
      errorKind: 'parse_error',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return {
      blocking: 'unknown',
      confidence: 'low',
      state: 'error',
      errorKind: 'parse_error',
    };
  }
  if (!isRecord(parsed)) {
    return {
      blocking: 'unknown',
      confidence: 'low',
      state: 'error',
      errorKind: 'parse_error',
    };
  }
  const blocking = normalizeBlocking(parsed['blocking']);
  const confidence = normalizeConfidence(parsed['confidence']);
  if (blocking === null || confidence === null) {
    return {
      blocking: 'unknown',
      confidence: 'low',
      state: 'error',
      errorKind: 'parse_error',
    };
  }
  const rawReason = parsed['reason'];
  const reason =
    typeof rawReason === 'string' ? rawReason.replace(/\s+/gu, ' ').trim().slice(0, 20) : undefined;
  return {
    blocking,
    confidence,
    ...(reason === undefined || reason === '' ? {} : { reason }),
    state: 'done',
  };
}

function errorKindForFailure(error: unknown): {
  errorKind: AuthWallVisionErrorKind;
  unsupportedVision: boolean;
} {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    /timeout|timed out|aborted/i.test(message)
  ) {
    return { errorKind: 'timeout', unsupportedVision: false };
  }
  try {
    if (visionStateForProbeError(error) === 'false') {
      return { errorKind: 'unsupported', unsupportedVision: true };
    }
  } catch {
    // Fall through to a generic model error.
  }
  if (error instanceof Error && /vision|image|multimodal|视觉|图片/i.test(message)) {
    // Only count it as unsupported when the provider actually rejected it as such; the
    // vision-probe classifier above already handled the explicit 400/422 cases.
    return { errorKind: 'model_error', unsupportedVision: false };
  }
  return { errorKind: 'model_error', unsupportedVision: false };
}

function normalizeAdjudicationUrl(raw: string): string {
  const text = String(raw ?? '').trim();
  if (text === '') return '';
  try {
    const parsed = new URL(text);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return (text.split(/[?#]/u)[0] ?? '').slice(0, 512);
  }
}

export function createAuthWallAdjudicator(
  options: AuthWallAdjudicatorOptions,
): AuthWallAdjudicator {
  const now = options.now ?? Date.now;
  const timeoutMs = Math.max(1, options.timeoutMs ?? AUTH_WALL_VISION_TIMEOUT_MS);
  const maxPerStep = Math.max(1, options.maxPerStep ?? AUTH_WALL_VISION_MAX_PER_STEP);
  const maxPerSession = Math.max(1, options.maxPerSession ?? AUTH_WALL_VISION_MAX_PER_SESSION);
  const minIntervalMs = Math.max(0, options.minIntervalMs ?? AUTH_WALL_VISION_MIN_INTERVAL_MS);
  const cacheMax = Math.max(1, options.cacheMax ?? AUTH_WALL_VISION_CACHE_MAX);
  const states = new Map<string, SessionAdjudicatorState>();

  function stateFor(sessionId: string): SessionAdjudicatorState {
    let state = states.get(sessionId);
    if (state === undefined) {
      state = {
        total: 0,
        stepCounts: new Map(),
        lastByUrl: new Map(),
        cache: new Map(),
        inFlight: new Map(),
        unsupported: false,
      };
      states.set(sessionId, state);
    }
    return state;
  }

  function cacheResult(
    state: SessionAdjudicatorState,
    key: string,
    result: AuthWallAdjudicationResult,
  ): void {
    if (state.cache.has(key)) state.cache.delete(key);
    state.cache.set(key, result);
    while (state.cache.size > cacheMax) {
      const oldest = state.cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      state.cache.delete(oldest);
    }
  }

  return {
    clearSession(sessionId: string): void {
      states.delete(sessionId);
    },

    async adjudicate(request: AuthWallAdjudicationRequest): Promise<AuthWallAdjudicationResult> {
      const state = stateFor(request.sessionId);
      const normalizedUrl = normalizeAdjudicationUrl(request.url) || request.url;
      const cacheKey = `${normalizedUrl}\u0000${request.screenshotHash}`;
      if (state.unsupported) {
        return {
          blocking: 'unknown',
          confidence: 'low',
          state: 'unsupported',
          errorKind: 'unsupported',
          unsupportedVision: true,
          screenshotHash: request.screenshotHash,
        };
      }
      const cached = state.cache.get(cacheKey);
      if (cached !== undefined) {
        return { ...cached, cached: true };
      }
      const existingFlight = state.inFlight.get(cacheKey);
      if (existingFlight !== undefined) {
        return await existingFlight;
      }
      const stepKey = request.stepKey ?? request.sessionId;
      const stepCount = state.stepCounts.get(stepKey) ?? 0;
      if (stepCount >= maxPerStep || state.total >= maxPerSession) {
        return {
          blocking: 'unknown',
          confidence: 'low',
          state: 'budget',
          errorKind: 'budget',
          screenshotHash: request.screenshotHash,
        };
      }
      const nowMs = now();
      const previousLastAt = state.lastByUrl.get(normalizedUrl);
      if (previousLastAt !== undefined && nowMs - previousLastAt < minIntervalMs) {
        return {
          blocking: 'unknown',
          confidence: 'low',
          state: 'budget',
          errorKind: 'budget',
          screenshotHash: request.screenshotHash,
        };
      }
      // P1-2: reserve the budget/throttle slots synchronously BEFORE the first await.
      state.total += 1;
      state.stepCounts.set(stepKey, stepCount + 1);
      state.lastByUrl.set(normalizedUrl, nowMs);
      const releaseReservation = (): void => {
        const currentStep = state.stepCounts.get(stepKey) ?? 1;
        if (currentStep <= 1) state.stepCounts.delete(stepKey);
        else state.stepCounts.set(stepKey, currentStep - 1);
        state.total = Math.max(0, state.total - 1);
        if (state.lastByUrl.get(normalizedUrl) === nowMs) {
          if (previousLastAt === undefined) state.lastByUrl.delete(normalizedUrl);
          else state.lastByUrl.set(normalizedUrl, previousLastAt);
        }
      };

      const run = (async (): Promise<AuthWallAdjudicationResult> => {
        let resolved: AuthWallAdjudicatorResolvedModel | null;
        try {
          resolved = await options.resolveModel();
        } catch {
          releaseReservation();
          return {
            blocking: 'unknown',
            confidence: 'low',
            state: 'error',
            errorKind: 'model_error',
            screenshotHash: request.screenshotHash,
          };
        }
        if (resolved === null) {
          releaseReservation();
          return {
            blocking: 'unknown',
            confidence: 'low',
            state: 'error',
            errorKind: 'model_error',
            screenshotHash: request.screenshotHash,
          };
        }
        const modelId = resolved.target.modelKey || resolved.target.modelId;
        // P1-7: never send an image to a model that explicitly declares text-only vision.
        if (resolved.target.capabilities.vision === 'false') {
          releaseReservation();
          state.unsupported = true;
          return {
            blocking: 'unknown',
            confidence: 'low',
            state: 'unsupported',
            errorKind: 'unsupported',
            unsupportedVision: true,
            modelId,
            screenshotHash: request.screenshotHash,
          };
        }
        const startedAt = Date.now();
        const mimeType =
          request.mimeType === undefined || request.mimeType === ''
            ? 'image/jpeg'
            : request.mimeType;
        const controller = new AbortController();
        const callerSignal = request.signal;
        const onCallerAbort = (): void => controller.abort();
        if (callerSignal !== undefined) {
          if (callerSignal.aborted) controller.abort();
          else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        }
        const effectiveTimeout = Math.max(1, request.timeoutMs ?? timeoutMs);
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

        let text = '';
        let tokensIn: number | undefined;
        let tokensOut: number | undefined;
        let completed = false;
        let failure: AuthWallAdjudicationResult | undefined;

        const consume = async (): Promise<AuthWallAdjudicationResult | null> => {
          const frames = options.transport.stream(resolved.target, resolved.secret, {
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: VISION_PROMPT },
                  {
                    type: 'image_url',
                    image_url: { url: `data:${mimeType};base64,${request.screenshotBase64}` },
                  },
                ],
              },
            ],
            temperature: 0,
            reasoningEffort: lowestTier(resolved.target.capabilities.reasoning),
            signal: controller.signal,
            timeoutMs: effectiveTimeout,
          });
          for await (const frame of frames as AsyncIterable<TransportFrame>) {
            if (frame.type === 'text') {
              text += frame.delta;
              const complete = extractCompleteJsonObject(text);
              if (complete !== null) {
                // P1-8: early stop must cancel the upstream stream immediately.
                if (!controller.signal.aborted) controller.abort();
                return parseAdjudicationJson(complete);
              }
            } else if (frame.type === 'usage') {
              if (typeof frame.promptTokens === 'number') tokensIn = frame.promptTokens;
              if (typeof frame.completionTokens === 'number') tokensOut = frame.completionTokens;
            }
          }
          return null;
        };

        try {
          const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutTimer = setTimeout(() => {
              controller.abort();
              reject(Object.assign(new Error('auth wall vision timeout'), { name: 'TimeoutError' }));
            }, effectiveTimeout);
          });
          void timeoutPromise.catch(() => undefined);
          const streamPromise = consume().then((value) => {
            completed = true;
            return value;
          });
          // P0-2: absorb a late rejection from the losing stream promise (especially an
          // AbortError raised after the timeout already aborted the transport).
          void streamPromise.catch(() => undefined);
          const raced = await Promise.race([streamPromise, timeoutPromise]);
          if (raced !== null) {
            failure = raced;
          } else {
            failure = parseAdjudicationJson(text);
          }
        } catch (error) {
          if (completed === false) {
            const classified = errorKindForFailure(error);
            failure = {
              blocking: 'unknown',
              confidence: 'low',
              state: classified.errorKind === 'unsupported' ? 'unsupported' : 'error',
              errorKind: classified.errorKind,
              ...(classified.unsupportedVision ? { unsupportedVision: true } : {}),
            };
          }
        } finally {
          if (!controller.signal.aborted) controller.abort();
          if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
          if (callerSignal !== undefined) callerSignal.removeEventListener('abort', onCallerAbort);
        }

        const latencyMs = Math.max(0, Date.now() - startedAt);
        const base: AuthWallAdjudicationResult = failure ?? {
          blocking: 'unknown',
          confidence: 'low',
          state: 'error',
          errorKind: 'other',
        };
        const result: AuthWallAdjudicationResult = {
          ...base,
          modelId,
          screenshotHash: request.screenshotHash,
          latencyMs,
          ...(tokensIn === undefined ? {} : { tokensIn }),
          ...(tokensOut === undefined ? {} : { tokensOut }),
        };
        if (result.unsupportedVision === true || result.errorKind === 'unsupported') {
          state.unsupported = true;
        }
        cacheResult(state, cacheKey, result);
        return result;
      })();
      state.inFlight.set(cacheKey, run);
      try {
        return await run;
      } finally {
        if (state.inFlight.get(cacheKey) === run) state.inFlight.delete(cacheKey);
      }
    },
  };
}
