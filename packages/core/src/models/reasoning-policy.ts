/**
 * Issue #78 reasoning policy: clamp / lowest-tier / capability derivation pure functions.
 *
 * Every mapping decision lives here as a pure function so the adapter that builds a request
 * never re-derives "what does `high` mean for this model". The registry
 * ({@link resolveModelReasoning}) is the single source of truth for model families; this module
 * turns a request into a clamped concrete tier and derives the capability shape persisted on a
 * model.
 */
import { resolveModelReasoning } from './reasoning-registry.js';
import {
  normalizeReasoningEffort,
  type ConcreteReasoningEffort,
  type ModelReasoningCapabilities,
  type ModelTarget,
  type ProviderProtocol,
  type ReasoningEffort,
} from './types.js';

/** Ascending rank of the seven concrete tiers. `default` never participates in clamping. */
const CONCRETE_TIER_RANK: Record<ConcreteReasoningEffort, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

function lowestOf(
  tiers: readonly ConcreteReasoningEffort[],
): ConcreteReasoningEffort | undefined {
  let lowest: ConcreteReasoningEffort | undefined;
  for (const tier of tiers) {
    if (lowest === undefined || CONCRETE_TIER_RANK[tier] < CONCRETE_TIER_RANK[lowest]) {
      lowest = tier;
    }
  }
  return lowest;
}

/** The outcome of clamping a requested tier against a model's expressible tiers. */
export interface ReasoningClampResult {
  effort: ReasoningEffort;
  clampedFrom?: ReasoningEffort;
  reason?: 'unsupported-tier' | 'cannot-disable';
}

/**
 * Clamp a requested reasoning effort to what a model can express.
 *
 * - `default` passes through untouched (send nothing, let the model decide);
 * - a model with no tiers (non-reasoning) falls back to `default` with `unsupported-tier`;
 * - a supported tier is returned as-is;
 * - `none` on a model that cannot disable falls to its lowest real tier with `cannot-disable`;
 * - any other unsupported tier drops to the highest expressible tier at or below the request,
 *   or the lowest non-`none` tier when none exists — a non-`none` request never yields `none`.
 */
export function clampReasoningEffort(
  spec: { tiers: readonly ConcreteReasoningEffort[] },
  requested: ReasoningEffort,
): ReasoningClampResult {
  if (requested === 'default') return { effort: 'default' };
  if (spec.tiers.length === 0) {
    return { effort: 'default', clampedFrom: requested, reason: 'unsupported-tier' };
  }
  if (spec.tiers.includes(requested)) return { effort: requested };
  if (requested === 'none') {
    return {
      effort: lowestOf(spec.tiers) ?? 'default',
      clampedFrom: 'none',
      reason: 'cannot-disable',
    };
  }
  const nonNone = spec.tiers.filter((tier) => tier !== 'none');
  if (nonNone.length === 0) {
    return { effort: 'default', clampedFrom: requested, reason: 'unsupported-tier' };
  }
  const requestedRank = CONCRETE_TIER_RANK[requested];
  const atOrBelow = nonNone.filter((tier) => CONCRETE_TIER_RANK[tier] <= requestedRank);
  if (atOrBelow.length > 0) {
    const best = atOrBelow.reduce((a, b) =>
      CONCRETE_TIER_RANK[b] > CONCRETE_TIER_RANK[a] ? b : a,
    );
    return { effort: best, clampedFrom: requested, reason: 'unsupported-tier' };
  }
  return {
    effort: lowestOf(nonNone)!,
    clampedFrom: requested,
    reason: 'unsupported-tier',
  };
}

/**
 * The lowest tier a model can physically express.
 *
 * A non-reasoning model (`supported: false` or empty tiers) returns `default`, meaning "send
 * nothing"; otherwise the lowest concrete tier in the list.
 */
export function lowestTier(capabilitiesOrSpec: {
  supported?: boolean;
  tiers: readonly ConcreteReasoningEffort[];
}): ReasoningEffort {
  if (capabilitiesOrSpec.supported === false || capabilitiesOrSpec.tiers.length === 0) {
    return 'default';
  }
  return lowestOf(capabilitiesOrSpec.tiers) ?? 'default';
}

/** Derive the persisted capability shape for a model from the reasoning registry. */
export function deriveReasoningCapabilities(input: {
  protocol: ProviderProtocol;
  modelKey: string;
}): ModelReasoningCapabilities {
  const spec = resolveModelReasoning(input);
  return {
    supported: spec.tiers.length > 0,
    tiers: [...spec.tiers],
    ...(spec.tiers.length === 0 && spec.note !== undefined ? { floorNote: spec.note } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Normalise unknown/legacy persisted capability JSON.
 *
 * `supported !== true` yields an empty non-reasoning block; otherwise tiers are normalised
 * (`'off'` -> `'none'`), filtered to concrete tiers, deduplicated and sorted ascending. An
 * empty tier list collapses to `supported: false`. A string `floorNote` is preserved for old
 * data compatibility only.
 */
export function normalizeReasoningCapabilities(input: unknown): ModelReasoningCapabilities {
  if (!isRecord(input) || input.supported !== true) return { supported: false, tiers: [] };
  const rawTiers = Array.isArray(input.tiers) ? input.tiers : [];
  const seen = new Set<ConcreteReasoningEffort>();
  for (const raw of rawTiers) {
    const normalized = normalizeReasoningEffort(raw);
    if (normalized === undefined || normalized === 'default') continue;
    seen.add(normalized);
  }
  const tiers = [...seen].sort((a, b) => CONCRETE_TIER_RANK[a] - CONCRETE_TIER_RANK[b]);
  const floorNote = typeof input.floorNote === 'string' ? input.floorNote : undefined;
  if (tiers.length === 0) {
    return floorNote === undefined
      ? { supported: false, tiers: [] }
      : { supported: false, tiers: [], floorNote };
  }
  return floorNote === undefined
    ? { supported: true, tiers }
    : { supported: true, tiers, floorNote };
}

/** The result of {@link lightProfile}: a target pinned to its lowest tier, temperature dropped. */
export interface LightProfile {
  target: ModelTarget;
  reasoningEffort: ReasoningEffort;
  omitTemperature: true;
}

/**
 * The 4B lightweight channel: the main agent's default model at its *lowest* tier.
 *
 * Deliberately ignores `target.defaults.reasoningEffort` — the operator may set the main model
 * to `high`, but auto-naming and post-run optimisation must not burn that budget. Temperature
 * is always omitted because a thinking request and a temperature are mutually exclusive on
 * some protocols.
 */
export function lightProfile(target: ModelTarget): LightProfile {
  return {
    target,
    reasoningEffort: lowestTier(target.capabilities.reasoning),
    omitTemperature: true,
  };
}

/**
 * The Anthropic `max_tokens` floor (Issue #62 hard constraint, PM-reviewed).
 *
 * Anthropic rejects a request whose `max_tokens` is not strictly greater than the thinking
 * budget. Adding a fixed 8192 on top guarantees headroom; the floor of 8192 keeps a
 * non-thinking request valid. `high` (16384) therefore yields 24576.
 */
export function anthropicMaxTokens(budgetTokens: number): number {
  return Math.max(8192, budgetTokens > 0 ? budgetTokens + 8192 : 8192);
}
