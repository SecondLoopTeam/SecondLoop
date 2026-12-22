/**
 * The three-protocol reasoning policy (Issue #62 §3, Ticket 1A).
 *
 * Every mapping decision lives here as a pure function so the adapter that actually builds a
 * request never has to re-derive "what does `high` mean for Anthropic". The output is a
 * protocol-tagged {@link ReasoningPlan}; the transport turns it into wire parameters. Because
 * the plan names a protocol, {@link planReasoning} takes the protocol as its third argument —
 * the capabilities alone cannot tell OpenAI from Anthropic.
 */
import type {
  ModelCapabilities,
  ModelReasoningCapabilities,
  ModelTarget,
  ProviderProtocol,
  ReasoningEffort,
} from './types.js';

/**
 * A protocol-tagged intent. The adapter reads `mode` and applies the named field; `effective`
 * records the tier that will really run, which can differ from the request when a model floors
 * a tier or cannot disable thinking.
 */
export type ReasoningPlan =
  | { mode: 'omit'; effective: ReasoningEffort; floorNote?: string }
  | {
      mode: 'openai';
      reasoningEffort: 'minimal' | 'low' | 'medium' | 'high';
      effective: ReasoningEffort;
    }
  | { mode: 'anthropic'; budgetTokens: number; effective: ReasoningEffort; floorNote?: string }
  | { mode: 'gemini'; thinkingBudget: number; effective: ReasoningEffort; floorNote?: string };

/** Ascending rank used to compare/`clamp` tiers. */
const TIER_RANK: Record<ReasoningEffort, number> = {
  off: 0,
  low: 1,
  medium: 2,
  high: 3,
  default: 4,
};

/** Budget tokens for the three concrete non-off tiers (Anthropic + Gemini agree here). */
const TIER_BUDGET: Record<'low' | 'medium' | 'high', number> = {
  low: 1024,
  medium: 4096,
  high: 16384,
};

/** The true-zero floor Gemini 2.5 Pro imposes even when asked to disable thinking. */
export const GEMINI_PRO_FLOOR_NOTE = 'gemini-pro-min-128';

/** A bare gpt-5 has no callable `low`; its lowest real effort is `minimal`. */
export const GPT5_MINIMAL_FLOOR_NOTE = 'gpt-5-minimal';

/**
 * The lowest tier a model can physically express.
 *
 * Empty tiers or an unsupported model return `off`, which callers treat as "send nothing".
 */
export function lowestTier(capabilities: ModelCapabilities): ReasoningEffort {
  const { supported, tiers } = capabilities.reasoning;
  if (!supported || tiers.length === 0) return 'off';
  return tiers.reduce((lowest, tier) =>
    TIER_RANK[tier] < TIER_RANK[lowest] ? tier : lowest,
  );
}

/**
 * Clamp a requested tier to what this model can express.
 *
 * A disabled `off` on a model that cannot stop thinking falls to its lowest real tier; a
 * request above the model's ceiling falls to the highest available below it. `default` is
 * passed through untouched.
 */
function clampTier(
  tiers: Exclude<ReasoningEffort, 'default'>[],
  requested: ReasoningEffort,
): ReasoningEffort {
  if (requested === 'default') return 'default';
  if (tiers.includes(requested)) return requested;
  const ordered = [...tiers].sort((a, b) => TIER_RANK[a] - TIER_RANK[b]);
  const below = ordered.filter((tier) => TIER_RANK[tier] <= TIER_RANK[requested]);
  return below.length > 0 ? below[below.length - 1]! : ordered[0]!;
}

/**
 * Turn a requested reasoning strength into a protocol-specific plan.
 *
 * A non-reasoning model (`supported: false` or `tiers: []`) always yields `omit` — the caller
 * sends no reasoning parameter and never errors. `default` always omits so the upstream keeps
 * its own default.
 */
export function planReasoning(
  capabilities: ModelCapabilities,
  requested: ReasoningEffort,
  protocol: ProviderProtocol,
): ReasoningPlan {
  const reasoning = capabilities.reasoning;
  if (!reasoning.supported || reasoning.tiers.length === 0) {
    return { mode: 'omit', effective: 'off' };
  }
  const floorNote = reasoning.floorNote;
  if (requested === 'default') {
    return floorNote === undefined
      ? { mode: 'omit', effective: 'default' }
      : { mode: 'omit', effective: 'default', floorNote };
  }

  const effective = clampTier(reasoning.tiers, requested);

  switch (protocol) {
    case 'openai': {
      if (effective === 'off') {
        // A bare gpt-5 cannot turn thinking off; the Issue table calls for `minimal` instead.
        if (floorNote === GPT5_MINIMAL_FLOOR_NOTE) {
          return { mode: 'openai', reasoningEffort: 'minimal', effective: 'off' };
        }
        return floorNote === undefined
          ? { mode: 'omit', effective: 'off' }
          : { mode: 'omit', effective: 'off', floorNote };
      }
      // A bare gpt-5 has no `low`; its lowest callable effort is `minimal`. The capability
      // carries that as a `gpt-5-minimal` floor so the adapter picks the right wire value.
      const wire =
        effective === 'low' && floorNote === GPT5_MINIMAL_FLOOR_NOTE
          ? 'minimal'
          : (effective as 'low' | 'medium' | 'high');
      return { mode: 'openai', reasoningEffort: wire, effective };
    }
    case 'anthropic': {
      if (effective === 'off') {
        return floorNote === undefined
          ? { mode: 'omit', effective: 'off' }
          : { mode: 'omit', effective: 'off', floorNote };
      }
      const budgetTokens = TIER_BUDGET[effective as 'low' | 'medium' | 'high'];
      return floorNote === undefined
        ? { mode: 'anthropic', budgetTokens, effective }
        : { mode: 'anthropic', budgetTokens, effective, floorNote };
    }
    case 'gemini': {
      if (effective === 'off') {
        const thinkingBudget = floorNote === GEMINI_PRO_FLOOR_NOTE ? 128 : 0;
        return floorNote === undefined
          ? { mode: 'gemini', thinkingBudget, effective: 'off' }
          : { mode: 'gemini', thinkingBudget, effective: 'off', floorNote };
      }
      const thinkingBudget = TIER_BUDGET[effective as 'low' | 'medium' | 'high'];
      return floorNote === undefined
        ? { mode: 'gemini', thinkingBudget, effective }
        : { mode: 'gemini', thinkingBudget, effective, floorNote };
    }
  }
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
    reasoningEffort: lowestTier(target.capabilities),
    omitTemperature: true,
  };
}

/**
 * The Anthropic `max_tokens` floor (Issue #62 hard constraint, PM-reviewed).
 *
 * Anthropic rejects a request whose `max_tokens` is not strictly greater than the thinking
 * budget. Adding a fixed 8192 on top guarantees headroom; the floor of 8192 keeps an `off`
 * request valid. `high` (16384) therefore yields 24576.
 */
export function anthropicMaxTokens(budgetTokens: number): number {
  return Math.max(8192, budgetTokens > 0 ? budgetTokens + 8192 : 8192);
}

/** Input for {@link deriveReasoningCapabilities}. */
export interface DeriveReasoningInput {
  protocol: ProviderProtocol;
  /** The wire model name, the only thing known about a new model before it is probed. */
  modelKey: string;
  /**
   * The capability the UI submitted. Used verbatim for every model this function does not
   * special-case, so a model the operator knows reasons differently is never overwritten.
   */
  requestedDefault?: ModelReasoningCapabilities;
}

/**
 * Derive the reasoning capability the product path must actually carry.
 *
 * The settings form cannot know that a Gemini 2.5 Pro cannot reach a true zero or that a bare
 * gpt-5 has no `low`; this is the one place that knowledge lives, keyed on protocol + model
 * name. Anything it does not recognise is left exactly as the UI declared it.
 *
 * - `gemini-2.5-pro*` of the Gemini protocol keeps `off` in its tiers (so the policy's 128
 *   floor is reachable) but carries the `gemini-pro-min-128` floor marker;
 * - a bare `gpt-5` / `gpt-5.*` carries the `gpt-5-minimal` marker so `off`/`low` map to `minimal`;
 * - the OpenAI o-series cannot be switched off, so `off` is dropped from its tiers and the
 *   lowest tier falls to `low`.
 */
export function deriveReasoningCapabilities(
  input: DeriveReasoningInput,
): ModelReasoningCapabilities {
  const modelKey = input.modelKey.trim().toLowerCase();
  const fullTiers: Exclude<ReasoningEffort, 'default'>[] = ['off', 'low', 'medium', 'high'];
  if (input.protocol === 'gemini' && /^gemini-2\.5-pro(?:$|[-.])/u.test(modelKey)) {
    return { supported: true, tiers: fullTiers, floorNote: GEMINI_PRO_FLOOR_NOTE };
  }
  if (input.protocol === 'openai' && (modelKey === 'gpt-5' || modelKey.startsWith('gpt-5.'))) {
    return { supported: true, tiers: fullTiers, floorNote: GPT5_MINIMAL_FLOOR_NOTE };
  }
  if (input.protocol === 'openai' && /^o\d/u.test(modelKey)) {
    return { supported: true, tiers: ['low', 'medium', 'high'] };
  }
  return input.requestedDefault ?? { supported: false, tiers: [] };
}

/** Input for {@link normalizeReasoningCapabilities}. */
export interface NormalizeReasoningInput {
  supported: boolean;
  /**
   * The operator's chosen default strength. A model the operator leaves on a concrete tier is
   * treated as reasoning-capable; the value drives the form but not the tier list itself.
   */
  defaultEffort?: ReasoningEffort;
  /** Whether the model can truly stop thinking (`off` in tiers). Defaults to `true`. */
  canDisable?: boolean;
  /** A readable floor marker, e.g. `gemini-pro-min-128`. */
  floorNote?: string;
}

/**
 * Derive a model's physical tier list from what the operator filled in.
 *
 * Shared by the settings UI (to preview the tiers a model exposes) and the routing layer (to
 * default a missing capability block). A model that cannot disable thinking omits `off`, so
 * {@link lowestTier} and {@link lightProfile} fall to its real floor instead of a false zero.
 */
export function normalizeReasoningCapabilities(
  input: NormalizeReasoningInput,
): ModelReasoningCapabilities {
  if (!input.supported) return { supported: false, tiers: [] };
  // The operator's `defaultEffort` records intent for the form; the physical ability to stop
  // thinking is what decides whether `off` belongs in the tier list.
  const canDisable = input.canDisable ?? true;
  const tiers: Exclude<ReasoningEffort, 'default'>[] = canDisable
    ? ['off', 'low', 'medium', 'high']
    : ['low', 'medium', 'high'];
  return input.floorNote === undefined
    ? { supported: true, tiers }
    : { supported: true, tiers, floorNote: input.floorNote };
}
