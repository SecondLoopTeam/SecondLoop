import { describe, expect, it } from 'vitest';
import {
  anthropicMaxTokens,
  deriveReasoningCapabilities,
  lightProfile,
  lowestTier,
  normalizeReasoningCapabilities,
  planReasoning,
} from './reasoning-policy.js';
import type { ModelCapabilities, ModelTarget } from './types.js';

function caps(reasoning: ModelCapabilities['reasoning']): ModelCapabilities {
  return {
    vision: 'unknown',
    toolCall: true,
    reasoning,
    inputModalities: ['text'],
    outputModalities: ['text'],
  };
}

/** A fully reasoning-capable model that can also be switched off. */
const FULL = caps({ supported: true, tiers: ['off', 'low', 'medium', 'high'] });
const NON_REASONING = caps({ supported: false, tiers: [] });
const FLOOR_ONLY = caps({ supported: true, tiers: ['low', 'medium', 'high'] });
const GEMINI_PRO = caps({
  supported: true,
  tiers: ['off', 'low', 'medium', 'high'],
  floorNote: 'gemini-pro-min-128',
});
const GPT5_BARE = caps({
  supported: true,
  tiers: ['off', 'low', 'medium', 'high'],
  floorNote: 'gpt-5-minimal',
});

function target(overrides: Partial<ModelTarget> = {}): ModelTarget {
  return {
    modelId: 'm1',
    providerId: 'p1',
    providerName: '渠道',
    modelKey: 'gpt-x',
    displayName: '模型 X',
    kind: 'llm',
    protocol: 'openai',
    capabilities: FULL,
    defaults: {},
    enabled: true,
    ...overrides,
  };
}

describe('lowestTier', () => {
  it('returns off for a non-reasoning model', () => {
    expect(lowestTier(NON_REASONING)).toBe('off');
  });

  it('returns off for an empty tier list', () => {
    expect(lowestTier(caps({ supported: true, tiers: [] }))).toBe('off');
  });

  it('returns the lowest physical tier when off is unavailable', () => {
    expect(lowestTier(FLOOR_ONLY)).toBe('low');
  });

  it('returns off when the model can disable thinking', () => {
    expect(lowestTier(FULL)).toBe('off');
  });

  it('does not trust array order', () => {
    expect(lowestTier(caps({ supported: true, tiers: ['high', 'low', 'medium'] }))).toBe('low');
  });
});

describe('planReasoning — OpenAI', () => {
  it('omits off and default', () => {
    expect(planReasoning(FULL, 'off', 'openai')).toEqual({ mode: 'omit', effective: 'off' });
    expect(planReasoning(FULL, 'default', 'openai')).toEqual({
      mode: 'omit',
      effective: 'default',
    });
  });

  it('maps low/medium/high to the wire effort', () => {
    expect(planReasoning(FULL, 'low', 'openai')).toEqual({
      mode: 'openai',
      reasoningEffort: 'low',
      effective: 'low',
    });
    expect(planReasoning(FULL, 'medium', 'openai')).toEqual({
      mode: 'openai',
      reasoningEffort: 'medium',
      effective: 'medium',
    });
    expect(planReasoning(FULL, 'high', 'openai')).toEqual({
      mode: 'openai',
      reasoningEffort: 'high',
      effective: 'high',
    });
  });

  it('uses minimal for a bare gpt-5 at low', () => {
    expect(planReasoning(GPT5_BARE, 'low', 'openai')).toEqual({
      mode: 'openai',
      reasoningEffort: 'minimal',
      effective: 'low',
    });
  });

  it('falls back to the capability floor when off cannot be disabled', () => {
    expect(planReasoning(FLOOR_ONLY, 'off', 'openai')).toEqual({
      mode: 'openai',
      reasoningEffort: 'low',
      effective: 'low',
    });
  });
});

describe('planReasoning — Anthropic', () => {
  it('omits thinking for off and default', () => {
    expect(planReasoning(FULL, 'off', 'anthropic')).toEqual({ mode: 'omit', effective: 'off' });
    expect(planReasoning(FULL, 'default', 'anthropic')).toEqual({
      mode: 'omit',
      effective: 'default',
    });
  });

  it('maps low/medium/high to budget tokens', () => {
    expect(planReasoning(FULL, 'low', 'anthropic')).toEqual({
      mode: 'anthropic',
      budgetTokens: 1024,
      effective: 'low',
    });
    expect(planReasoning(FULL, 'medium', 'anthropic')).toEqual({
      mode: 'anthropic',
      budgetTokens: 4096,
      effective: 'medium',
    });
    expect(planReasoning(FULL, 'high', 'anthropic')).toEqual({
      mode: 'anthropic',
      budgetTokens: 16384,
      effective: 'high',
    });
  });

  it('honours a floor note on the plan', () => {
    expect(planReasoning(GEMINI_PRO, 'high', 'anthropic')).toMatchObject({
      mode: 'anthropic',
      budgetTokens: 16384,
      floorNote: 'gemini-pro-min-128',
    });
  });
});

describe('planReasoning — Gemini', () => {
  it('maps off to a zero thinking budget', () => {
    expect(planReasoning(FULL, 'off', 'gemini')).toEqual({
      mode: 'gemini',
      thinkingBudget: 0,
      effective: 'off',
    });
  });

  it('maps low/medium/high to the same budget tokens', () => {
    expect(planReasoning(FULL, 'low', 'gemini')).toEqual({
      mode: 'gemini',
      thinkingBudget: 1024,
      effective: 'low',
    });
    expect(planReasoning(FULL, 'medium', 'gemini')).toEqual({
      mode: 'gemini',
      thinkingBudget: 4096,
      effective: 'medium',
    });
    expect(planReasoning(FULL, 'high', 'gemini')).toEqual({
      mode: 'gemini',
      thinkingBudget: 16384,
      effective: 'high',
    });
  });

  it('floors a Gemini 2.5 Pro off request to 128', () => {
    expect(planReasoning(GEMINI_PRO, 'off', 'gemini')).toEqual({
      mode: 'gemini',
      thinkingBudget: 128,
      effective: 'off',
      floorNote: 'gemini-pro-min-128',
    });
  });

  it('omits default', () => {
    expect(planReasoning(FULL, 'default', 'gemini')).toEqual({
      mode: 'omit',
      effective: 'default',
    });
  });
});

describe('planReasoning — non-reasoning models', () => {
  it('always omits regardless of protocol or request', () => {
    for (const protocol of ['openai', 'anthropic', 'gemini'] as const) {
      for (const requested of ['off', 'low', 'medium', 'high', 'default'] as const) {
        expect(planReasoning(NON_REASONING, requested, protocol)).toEqual({
          mode: 'omit',
          effective: 'off',
        });
      }
    }
  });
});

describe('anthropicMaxTokens', () => {
  it('keeps a strictly-larger max_tokens than the thinking budget', () => {
    expect(anthropicMaxTokens(0)).toBe(8192);
    expect(anthropicMaxTokens(1024)).toBe(9216);
    expect(anthropicMaxTokens(4096)).toBe(12288);
    expect(anthropicMaxTokens(16384)).toBe(24576);
  });
});

describe('deriveReasoningCapabilities', () => {
  it('gives a Gemini 2.5 Pro the 128 floor while keeping off reachable', () => {
    const derived = deriveReasoningCapabilities({
      protocol: 'gemini',
      modelKey: 'gemini-2.5-pro-preview-06-05',
      requestedDefault: FULL.reasoning,
    });
    expect(derived).toEqual({
      supported: true,
      tiers: ['off', 'low', 'medium', 'high'],
      floorNote: 'gemini-pro-min-128',
    });
    expect(planReasoning(caps(derived), 'off', 'gemini')).toEqual({
      mode: 'gemini',
      thinkingBudget: 128,
      effective: 'off',
      floorNote: 'gemini-pro-min-128',
    });
  });

  it('gives a bare gpt-5 the minimal floor so off degrades to minimal', () => {
    const derived = deriveReasoningCapabilities({
      protocol: 'openai',
      modelKey: 'gpt-5',
      requestedDefault: FULL.reasoning,
    });
    expect(derived.floorNote).toBe('gpt-5-minimal');
    expect(planReasoning(caps(derived), 'off', 'openai')).toEqual({
      mode: 'openai',
      reasoningEffort: 'minimal',
      effective: 'off',
    });
    expect(planReasoning(caps(derived), 'low', 'openai')).toEqual({
      mode: 'openai',
      reasoningEffort: 'minimal',
      effective: 'low',
    });
  });

  it('drops off from the o-series so off falls to low', () => {
    const derived = deriveReasoningCapabilities({
      protocol: 'openai',
      modelKey: 'o3',
      requestedDefault: FULL.reasoning,
    });
    expect(derived).toEqual({ supported: true, tiers: ['low', 'medium', 'high'] });
    expect(planReasoning(caps(derived), 'off', 'openai')).toEqual({
      mode: 'openai',
      reasoningEffort: 'low',
      effective: 'low',
    });
  });

  it('leaves an unrecognised model exactly as the UI declared it', () => {
    expect(
      deriveReasoningCapabilities({
        protocol: 'openai',
        modelKey: 'gpt-4o-mini',
        requestedDefault: FULL.reasoning,
      }),
    ).toEqual(FULL.reasoning);
  });
});

describe('lightProfile', () => {
  it('pins the lowest tier and ignores the configured default', () => {
    const profile = lightProfile(target({ defaults: { reasoningEffort: 'high', temperature: 0.5 } }));
    expect(profile.reasoningEffort).toBe('off');
    expect(profile.omitTemperature).toBe(true);
    expect(profile.target.modelId).toBe('m1');
  });

  it('uses the capability floor for a model that cannot disable', () => {
    const profile = lightProfile(target({ capabilities: FLOOR_ONLY }));
    expect(profile.reasoningEffort).toBe('low');
  });

  it('returns off for a non-reasoning model even with a high default', () => {
    const profile = lightProfile(target({ capabilities: NON_REASONING, defaults: { reasoningEffort: 'high' } }));
    expect(profile.reasoningEffort).toBe('off');
  });
});

describe('normalizeReasoningCapabilities', () => {
  it('returns an empty tier list for a non-reasoning model', () => {
    expect(normalizeReasoningCapabilities({ supported: false })).toEqual({
      supported: false,
      tiers: [],
    });
  });

  it('includes off when the model can disable thinking', () => {
    expect(normalizeReasoningCapabilities({ supported: true })).toEqual({
      supported: true,
      tiers: ['off', 'low', 'medium', 'high'],
    });
  });

  it('omits off and passes the floor note through when it cannot disable', () => {
    expect(
      normalizeReasoningCapabilities({
        supported: true,
        canDisable: false,
        floorNote: 'gemini-pro-min-128',
      }),
    ).toEqual({
      supported: true,
      tiers: ['low', 'medium', 'high'],
      floorNote: 'gemini-pro-min-128',
    });
  });
});
