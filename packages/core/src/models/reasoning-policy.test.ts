import { describe, expect, it } from 'vitest';
import {
  anthropicMaxTokens,
  clampReasoningEffort,
  deriveReasoningCapabilities,
  lightProfile,
  lowestTier,
  normalizeReasoningCapabilities,
} from './reasoning-policy.js';
import { normalizeReasoningEffort } from './types.js';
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
const FULL = caps({ supported: true, tiers: ['none', 'low', 'medium', 'high'] });
const NON_REASONING = caps({ supported: false, tiers: [] });
const FLOOR_ONLY = caps({ supported: true, tiers: ['low', 'medium', 'high'] });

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

describe('normalizeReasoningEffort', () => {
  it('maps legacy off to none', () => {
    expect(normalizeReasoningEffort('off')).toBe('none');
    expect(normalizeReasoningEffort(' OFF ')).toBe('none');
  });

  it('accepts all eight canonical values', () => {
    for (const value of [
      'default',
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ] as const) {
      expect(normalizeReasoningEffort(value)).toBe(value);
    }
  });

  it('trims and lowercases', () => {
    expect(normalizeReasoningEffort('  XHIGH ')).toBe('xhigh');
    expect(normalizeReasoningEffort('Default')).toBe('default');
  });

  it('rejects unknown and non-string values', () => {
    for (const value of ['ultra', '', 'high-ish', null, undefined, 3, {}]) {
      expect(normalizeReasoningEffort(value)).toBeUndefined();
    }
  });
});

describe('clampReasoningEffort', () => {
  const fullSpec = { tiers: ['none', 'low', 'medium', 'high'] as const };

  it('passes default through untouched', () => {
    expect(clampReasoningEffort(fullSpec, 'default')).toEqual({ effort: 'default' });
    expect(clampReasoningEffort({ tiers: [] }, 'default')).toEqual({ effort: 'default' });
  });

  it('returns a supported tier as-is', () => {
    expect(clampReasoningEffort(fullSpec, 'low')).toEqual({ effort: 'low' });
    expect(clampReasoningEffort(fullSpec, 'high')).toEqual({ effort: 'high' });
    expect(clampReasoningEffort(fullSpec, 'none')).toEqual({ effort: 'none' });
  });

  it('clamps xhigh down to high when xhigh is unsupported', () => {
    expect(clampReasoningEffort(fullSpec, 'xhigh')).toEqual({
      effort: 'high',
      clampedFrom: 'xhigh',
      reason: 'unsupported-tier',
    });
  });

  it('clamps max down to xhigh, and to high when xhigh is absent', () => {
    expect(
      clampReasoningEffort(
        { tiers: ['none', 'low', 'medium', 'high', 'xhigh'] },
        'max',
      ),
    ).toEqual({ effort: 'xhigh', clampedFrom: 'max', reason: 'unsupported-tier' });
    expect(clampReasoningEffort(fullSpec, 'max')).toEqual({
      effort: 'high',
      clampedFrom: 'max',
      reason: 'unsupported-tier',
    });
  });

  it('clamps unsupported minimal to low rather than none', () => {
    expect(clampReasoningEffort(fullSpec, 'minimal')).toEqual({
      effort: 'low',
      clampedFrom: 'minimal',
      reason: 'unsupported-tier',
    });
  });

  it('clamps none on a cannot-disable model to its lowest tier with cannot-disable', () => {
    expect(
      clampReasoningEffort({ tiers: ['low', 'medium', 'high', 'xhigh', 'max'] }, 'none'),
    ).toEqual({ effort: 'low', clampedFrom: 'none', reason: 'cannot-disable' });
    expect(
      clampReasoningEffort({ tiers: ['minimal', 'low', 'medium', 'high', 'xhigh'] }, 'none'),
    ).toEqual({ effort: 'minimal', clampedFrom: 'none', reason: 'cannot-disable' });
  });

  it('never returns none for a non-none request', () => {
    for (const requested of [
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ] as const) {
      const result = clampReasoningEffort(
        { tiers: ['none', 'low', 'high', 'max'] },
        requested,
      );
      expect(result.effort).not.toBe('none');
    }
  });

  it('clamps a below-floor non-none request up to the lowest non-none tier', () => {
    expect(clampReasoningEffort({ tiers: ['low', 'medium', 'high'] }, 'minimal')).toEqual({
      effort: 'low',
      clampedFrom: 'minimal',
      reason: 'unsupported-tier',
    });
  });

  it('clamps an above-ceiling request to the highest supported tier', () => {
    expect(clampReasoningEffort({ tiers: ['low', 'medium'] }, 'max')).toEqual({
      effort: 'medium',
      clampedFrom: 'max',
      reason: 'unsupported-tier',
    });
  });

  it('returns default when the only tier is none and a non-none tier is requested', () => {
    expect(clampReasoningEffort({ tiers: ['none'] }, 'low')).toEqual({
      effort: 'default',
      clampedFrom: 'low',
      reason: 'unsupported-tier',
    });
  });

  it('returns default for a non-reasoning model with any concrete request', () => {
    for (const requested of [
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ] as const) {
      expect(clampReasoningEffort({ tiers: [] }, requested)).toEqual({
        effort: 'default',
        clampedFrom: requested,
        reason: 'unsupported-tier',
      });
    }
  });
});

describe('lowestTier', () => {
  it('returns default for a non-reasoning model', () => {
    expect(lowestTier({ supported: false, tiers: [] })).toBe('default');
    expect(lowestTier(NON_REASONING.reasoning)).toBe('default');
  });

  it('returns default for an empty tier list even when supported', () => {
    expect(lowestTier({ supported: true, tiers: [] })).toBe('default');
  });

  it('returns none when the model can disable thinking', () => {
    expect(lowestTier(FULL.reasoning)).toBe('none');
    expect(lowestTier({ tiers: ['none', 'low', 'high'] })).toBe('none');
  });

  it('returns the lowest real tier when none is unavailable', () => {
    expect(lowestTier(FLOOR_ONLY.reasoning)).toBe('low');
    expect(lowestTier({ tiers: ['minimal', 'low', 'medium'] })).toBe('minimal');
  });

  it('does not trust array order', () => {
    expect(lowestTier({ supported: true, tiers: ['high', 'low', 'medium'] })).toBe('low');
  });

  it('derives Gemini 2.5 Pro as minimal and gpt-6.3-astra as low', () => {
    expect(
      lowestTier(
        deriveReasoningCapabilities({ protocol: 'gemini', modelKey: 'gemini-2.5-pro' }),
      ),
    ).toBe('minimal');
    expect(
      lowestTier(
        deriveReasoningCapabilities({ protocol: 'openai', modelKey: 'gpt-6.3-astra' }),
      ),
    ).toBe('low');
  });
});

describe('deriveReasoningCapabilities', () => {
  it('derives Gemini 2.5 Pro without old floor markers', () => {
    const derived = deriveReasoningCapabilities({
      protocol: 'gemini',
      modelKey: 'gemini-2.5-pro-preview-06-05',
    });
    expect(derived).toEqual({
      supported: true,
      tiers: ['minimal', 'low', 'medium', 'high'],
    });
    expect(derived.floorNote).toBeUndefined();
  });

  it('derives gpt-5.6-sol without minimal', () => {
    expect(
      deriveReasoningCapabilities({ protocol: 'openai', modelKey: 'gpt-5.6-sol' }),
    ).toEqual({
      supported: true,
      tiers: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
  });

  it('derives claude-opus-5-6 as cannot-disable', () => {
    expect(
      deriveReasoningCapabilities({ protocol: 'anthropic', modelKey: 'claude-opus-5-6' }),
    ).toEqual({
      supported: true,
      tiers: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
  });

  it('derives a non-reasoning model with the explanatory note kept in legacy floorNote', () => {
    expect(deriveReasoningCapabilities({ protocol: 'openai', modelKey: 'gpt-4o' })).toEqual({
      supported: false,
      tiers: [],
      floorNote: '该模型不支持思考强度调节',
    });
  });

  it.each([
    ['openai', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']],
    ['anthropic', ['none', 'low', 'medium', 'high', 'xhigh', 'max']],
    ['gemini', ['minimal', 'low', 'medium', 'high', 'xhigh']],
  ] as const)(
    'derives an unknown %s model with protocol-expressible tiers',
    (protocol, expectedTiers) => {
      expect(
        deriveReasoningCapabilities({ protocol, modelKey: 'custom-relay-model' }),
      ).toEqual({
        supported: true,
        tiers: expectedTiers,
      });
    },
  );
});

describe('normalizeReasoningCapabilities', () => {
  it('returns an empty tier list when supported is not true', () => {
    expect(normalizeReasoningCapabilities({ supported: false })).toEqual({
      supported: false,
      tiers: [],
    });
    expect(normalizeReasoningCapabilities({ supported: 'yes', tiers: ['low'] })).toEqual({
      supported: false,
      tiers: [],
    });
    expect(normalizeReasoningCapabilities(null)).toEqual({ supported: false, tiers: [] });
    expect(normalizeReasoningCapabilities('legacy')).toEqual({ supported: false, tiers: [] });
  });

  it('maps legacy off to none and keeps ascending order', () => {
    expect(
      normalizeReasoningCapabilities({
        supported: true,
        tiers: ['off', 'low', 'medium', 'high'],
      }),
    ).toEqual({
      supported: true,
      tiers: ['none', 'low', 'medium', 'high'],
    });
  });

  it('deduplicates, sorts and filters default/invalid tiers', () => {
    expect(
      normalizeReasoningCapabilities({
        supported: true,
        tiers: ['max', 'high', 'off', 'default', 'bogus', 'medium', 'low', 'minimal', 'xhigh', 'high'],
      }),
    ).toEqual({
      supported: true,
      tiers: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
  });

  it('collapses an empty normalised tier list to supported: false', () => {
    expect(
      normalizeReasoningCapabilities({ supported: true, tiers: ['default', 'bogus'] }),
    ).toEqual({ supported: false, tiers: [] });
    expect(normalizeReasoningCapabilities({ supported: true })).toEqual({
      supported: false,
      tiers: [],
    });
  });

  it('preserves a string floorNote for old data compatibility', () => {
    expect(
      normalizeReasoningCapabilities({
        supported: true,
        tiers: ['off', 'low'],
        floorNote: 'custom-floor',
      }),
    ).toEqual({
      supported: true,
      tiers: ['none', 'low'],
      floorNote: 'custom-floor',
    });
    expect(
      normalizeReasoningCapabilities({
        supported: true,
        tiers: ['low', 'medium', 'high'],
        floorNote: 'gemini-pro-min-128',
      }),
    ).toEqual({
      supported: true,
      tiers: ['low', 'medium', 'high'],
      floorNote: 'gemini-pro-min-128',
    });
    expect(
      normalizeReasoningCapabilities({ supported: true, tiers: ['low'], floorNote: 42 }),
    ).toEqual({ supported: true, tiers: ['low'] });
  });
});

describe('lightProfile', () => {
  it('pins the lowest tier and ignores the configured default', () => {
    const profile = lightProfile(target({ defaults: { reasoningEffort: 'high', temperature: 0.5 } }));
    expect(profile.reasoningEffort).toBe('none');
    expect(profile.omitTemperature).toBe(true);
    expect(profile.target.modelId).toBe('m1');
  });

  it('uses the capability floor for a model that cannot disable', () => {
    const profile = lightProfile(target({ capabilities: FLOOR_ONLY }));
    expect(profile.reasoningEffort).toBe('low');
  });

  it('returns default for a non-reasoning model even with a high default', () => {
    const profile = lightProfile(
      target({ capabilities: NON_REASONING, defaults: { reasoningEffort: 'high' } }),
    );
    expect(profile.reasoningEffort).toBe('default');
    expect(profile.omitTemperature).toBe(true);
  });
});

describe('anthropicMaxTokens', () => {
  it('keeps a strictly-larger max_tokens than the thinking budget', () => {
    expect(anthropicMaxTokens(0)).toBe(8192);
    expect(anthropicMaxTokens(-10)).toBe(8192);
    expect(anthropicMaxTokens(1024)).toBe(9216);
    expect(anthropicMaxTokens(4096)).toBe(12288);
    expect(anthropicMaxTokens(16384)).toBe(24576);
  });
});
