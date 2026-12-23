/**
 * The provider/model centre's pure domain types (Issue #62, Ticket 1A + 2A).
 *
 * These declarations are the frozen vocabulary shared by the control plane, the settings UI
 * and the later workflow-level model binding (#63). Nothing here performs IO or imports a
 * third-party package: `packages/core` must stay runnable on workerd (see
 * `scripts/check-core-purity.mjs`), so this module is plain data describing what a model is
 * and can do.
 *
 * The wire protocol union is the same three values the legacy settings contract already used;
 * it is declared here so the new model centre owns it and `api/contract.ts` re-exports it.
 */

/** The three upstream protocols Ticket 1 must actually speak. */
export type ProviderProtocol = 'openai' | 'anthropic' | 'gemini';

/**
 * The five model kinds the data model supports (2A).
 *
 * All five are frozen at once so the schema never needs a migration to widen the enum, but the
 * settings UI only surfaces `llm` and `image` this cycle — the other three have no execution
 * tools yet.
 */
export type ModelKind = 'llm' | 'image' | 'tts' | 'asr' | 'video';

/**
 * A selectable reasoning strength (Issue #78). `default` means "let the model decide" (send
 * nothing); the seven concrete tiers are ranked `none < minimal < low < medium < high < xhigh < max`.
 */
export type ReasoningEffort =
  | 'default'
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

/** The seven concrete tiers, excluding the sentinel `default`. */
export type ConcreteReasoningEffort = Exclude<ReasoningEffort, 'default'>;

const REASONING_EFFORT_VALUES: readonly ReasoningEffort[] = [
  'default',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/**
 * Normalise a persisted or user-supplied reasoning effort.
 *
 * Accepts the eight canonical values (trimmed, case-insensitive) and the legacy `'off'`,
 * which maps to `'none'`. Anything else is rejected as `undefined`.
 */
export function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'off') return 'none';
  return (REASONING_EFFORT_VALUES as readonly string[]).includes(normalized)
    ? (normalized as ReasoningEffort)
    : undefined;
}

/**
 * Three-state vision verdict (Issue #25 Cap1).
 *
 * `unknown` is the absence of a verdict, never a negative one, so an unclassifiable probe is
 * not mistaken for "cannot read images".
 */
export type VisionState = 'true' | 'false' | 'unknown';

/** How a model can express reasoning, independent of any wire encoding. */
export interface ModelReasoningCapabilities {
  supported: boolean;
  /**
   * The tiers this model can physically express, ascending. Empty for a non-reasoning model.
   *
   * `none` appearing here means the model can be told to stop thinking entirely; a model whose
   * lowest real tier is `low` simply omits `none`.
   */
  tiers: ConcreteReasoningEffort[];
  /**
   * Legacy marker retained only so older persisted capability JSON still reads back. New code
   * derives behaviour from `tiers` (and {@link ModelReasoningSpec.note}); this field is never
   * read to decide a clamp.
   */
  floorNote?: string;
}

/** Everything the system knows about one model's abilities. */
export interface ModelCapabilities {
  vision: VisionState;
  toolCall: boolean;
  reasoning: ModelReasoningCapabilities;
  /** Context window in tokens, operator-entered or probed. */
  contextWindow?: number;
  maxOutput?: number;
  inputModalities: ('text' | 'image' | 'audio' | 'video')[];
  outputModalities: ('text' | 'image' | 'audio' | 'video')[];
  /** Reserved for Commercial Cloud M2; never read in Ticket 1. */
  pricing?: { inputPerMTok?: number; outputPerMTok?: number; currency?: string };
}

/**
 * A fully resolved model ready to call.
 *
 * **Must never carry `apiKey` or `baseUrl`** — the credential lives only inside the gateway
 * adapter, keyed by `modelId`. Keeping those fields off the type is the structural guarantee
 * behind AC5, not a convention.
 */
export interface ModelTarget {
  /** `models.id`. */
  modelId: string;
  providerId: string;
  /** The channel's display name, safe for UI and agent prompts. */
  providerName: string;
  /** The wire model name sent upstream. */
  modelKey: string;
  displayName: string;
  kind: ModelKind;
  /** Already resolved: a single-model override wins over the channel default. */
  protocol: ProviderProtocol;
  capabilities: ModelCapabilities;
  defaults: { reasoningEffort?: ReasoningEffort; temperature?: number };
  enabled: boolean;
}

/**
 * The allow-list projection handed to the main agent (#63), frozen here.
 *
 * Deliberately narrower than {@link ModelTarget}: no credentials, no endpoint, no per-call
 * defaults — just enough metadata for the agent to choose a model by purpose.
 */
export interface ModelDescriptor {
  modelId: string;
  displayName: string;
  modelKey: string;
  kind: ModelKind;
  providerName: string;
  protocol: ProviderProtocol;
  purposeNote?: string;
  capabilities: ModelCapabilities;
  isDefaultLlm?: boolean;
  isDefaultImage?: boolean;
  source: 'db' | 'env';
}
