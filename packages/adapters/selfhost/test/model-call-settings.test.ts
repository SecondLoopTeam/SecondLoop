import { describe, expect, it } from 'vitest';
import type { ModelCapabilities, ModelTarget } from '@secondloop/core';
import { modelCallSettings } from '../src/model-transport.js';

/**
 * Anthropic `max_tokens` vs the model's own output ceiling (Issue #62 P2-4).
 *
 * The SDK clamps `max_tokens` to the model's known maximum. If our wire value (budget + 8192)
 * exceeds that, the clamp would leave `max_tokens <= budget`, which Anthropic always rejects, so
 * the thinking budget has to be stepped down (or dropped) first.
 */

function target(reasoning: ModelCapabilities['reasoning'], maxOutput?: number): ModelTarget {
  return {
    modelId: 'm1',
    providerId: 'p1',
    providerName: 'anthropic',
    modelKey: 'claude-3-haiku-20240307',
    displayName: 'Haiku',
    kind: 'llm',
    protocol: 'anthropic',
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning,
      inputModalities: ['text'],
      outputModalities: ['text'],
      ...(maxOutput === undefined ? {} : { maxOutput }),
    },
    defaults: {},
    enabled: true,
  };
}

const FULL: ModelCapabilities['reasoning'] = {
  supported: true,
  tiers: ['off', 'low', 'medium', 'high'],
};

describe('modelCallSettings — Anthropic max output clamp', () => {
  it('keeps the high budget when maxOutput is large enough', () => {
    const settings = modelCallSettings(target(FULL), 'high', undefined);
    expect(settings.providerOptions).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 16384 } },
    });
    expect(settings.maxOutputTokens).toBe(24576 - 16384);
    expect(settings.effectiveReasoning).toBe('high');
  });

  it('steps high down to medium when 24576 would be clamped below the model ceiling', () => {
    const settings = modelCallSettings(target(FULL, 12288), 'high', undefined);
    expect(settings.providerOptions).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 4096 } },
    });
    expect(settings.maxOutputTokens).toBe(12288 - 4096);
    expect(settings.effectiveReasoning).toBe('medium');
  });

  it('steps high down to low when only 9216 fits', () => {
    const settings = modelCallSettings(target(FULL, 9216), 'high', undefined);
    expect(settings.providerOptions).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 1024 } },
    });
    expect(settings.maxOutputTokens).toBe(9216 - 1024);
    expect(settings.effectiveReasoning).toBe('low');
  });

  it('omits thinking entirely when even the 1024 budget cannot fit', () => {
    const settings = modelCallSettings(target(FULL, 4096), 'high', undefined);
    expect(settings.providerOptions).toBeUndefined();
    expect(settings.effectiveReasoning).toBe('off');
    expect(settings.maxOutputTokens).toBe(8192);
  });
});
