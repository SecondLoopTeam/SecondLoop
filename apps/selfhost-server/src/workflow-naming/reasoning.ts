import type { ProviderProtocol } from '@secondloop/core';

/**
 * Issue #41 reasoning-effort plan for workflow auto-naming.
 *
 * The naming call speaks the OpenAI-compatible `/chat/completions` wire, whose only knob this
 * repo's gateway can express is `reasoning_effort`. The buckets below are heuristic intents:
 * turn thinking off where the family supports `'none'`, otherwise ask for the lowest non-zero
 * effort, and omit the field entirely when the model is unknown or known to reject it.
 */
export type NamingReasoningMode = 'none' | 'minimal' | 'low' | 'omit';
export type NamingReasoningEffort = 'none' | 'minimal' | 'low';

export interface NamingReasoningPlan {
  mode: NamingReasoningMode;
  reasoningEffort?: NamingReasoningEffort;
}

const GPT5_VARIANT = /(?<![a-z0-9])gpt-5\.\d/u;
const BARE_GPT5 = /(?<![a-z0-9])gpt-5(?![.\d])/u;
const GEMINI_FLASH = /gemini-2\.5-flash/u;
const GEMINI_PRO = /gemini-2\.5-pro/u;
const O_SERIES_REASONING = /(?<![a-z0-9])(?:o1|o3|o4-mini)(?![a-z0-9])/u;

/**
 * Decide which `reasoning_effort` intent to send for a naming model.
 *
 * `protocol` is accepted for the caller's shape; classification is model-id driven because an
 * OpenAI-compatible relay can serve any of these families under the `openai` wire. Anything
 * unknown falls through to `omit` — sending an unsupported field makes some relays reject the
 * whole request, while omitting it merely leaves the default in place (WP1 adds a 400/422
 * strip-and-latch fallback on top).
 */
export function resolveNamingReasoning(
  _protocol: ProviderProtocol,
  modelId: string,
): NamingReasoningPlan {
  const model = modelId.trim().toLowerCase();
  if (model === '') return { mode: 'omit' };

  // Thinking-off families first, and `gpt-5.x` before bare `gpt-5`, so a versioned variant is
  // never eaten by the broader original-gpt-5 rule.
  if (GPT5_VARIANT.test(model)) return { mode: 'none', reasoningEffort: 'none' };
  if (GEMINI_FLASH.test(model)) return { mode: 'none', reasoningEffort: 'none' };

  if (BARE_GPT5.test(model)) return { mode: 'minimal', reasoningEffort: 'minimal' };

  if (O_SERIES_REASONING.test(model) || GEMINI_PRO.test(model)) {
    return { mode: 'low', reasoningEffort: 'low' };
  }

  // DeepSeek R1, `*reasoner*`, plain non-thinking models, unknown/custom relay models.
  return { mode: 'omit' };
}

/**
 * Negative-latch key for "this relay+model rejected the reasoning parameter".
 *
 * Includes both the endpoint and the model id so one relay's incompatibility never suppresses
 * the parameter for the same model served elsewhere.
 */
export function latchKey(baseUrl: string, modelId: string): string {
  return JSON.stringify([baseUrl, modelId]);
}
