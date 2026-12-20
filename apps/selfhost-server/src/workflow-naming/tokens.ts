import type { NamingReasoningPlan } from './reasoning.js';

/**
 * Token-cap suggestion for the naming request body (Issue #41).
 *
 * A tiny `max_tokens: 24–32` is wrong for forced-thinking models: the request either fails or
 * the reasoning tokens consume the whole budget and `content` comes back empty. Forced
 * reasoning therefore gets a real completion budget (`max_completion_tokens`, which is also the
 * only accepted cap on GPT-5/o-series), while thinking-off and plain models keep a loose small
 * cap. Unknown reasoners that omit `reasoning_effort` get neither conflict-prone field and rely
 * on WP1's short timeout.
 */
export interface NamingTokenParams {
  max_tokens?: number;
  max_completion_tokens?: number;
}

const LOOSE_CAP = 64;
const REASONING_COMPLETION_BUDGET = 512;

const REASONING_FAMILY =
  /(?<![a-z0-9])gpt-5(?!\d)|(?<![a-z0-9])(?:o1|o3|o4-mini)(?![a-z0-9])|(?<![a-z0-9])deepseek-r1(?![a-z0-9])|reasoner|(?<![a-z0-9])gemini-2\.5-pro(?![a-z0-9])/u;
const COMPLETION_TOKENS_ONLY =
  /(?<![a-z0-9])gpt-5(?!\d)|(?<![a-z0-9])(?:o1|o3|o4-mini)(?![a-z0-9])/u;

export function namingTokenParams(
  plan: NamingReasoningPlan,
  modelId: string,
): NamingTokenParams {
  const model = modelId.trim().toLowerCase();

  if (plan.mode === 'minimal' || plan.mode === 'low') {
    return { max_completion_tokens: REASONING_COMPLETION_BUDGET };
  }

  if (plan.mode === 'omit' && REASONING_FAMILY.test(model)) {
    // This reasoner rejects reasoning_effort but still thinks by default; do not starve it with
    // a tiny cap, and do not guess between max_tokens and max_completion_tokens on an unknown
    // relay — omit both and let the short timeout bound the call.
    return {};
  }

  if (COMPLETION_TOKENS_ONLY.test(model)) {
    return { max_completion_tokens: LOOSE_CAP };
  }

  return { max_tokens: LOOSE_CAP };
}
