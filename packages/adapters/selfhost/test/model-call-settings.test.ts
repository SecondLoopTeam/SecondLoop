import { describe, expect, it } from 'vitest';
import type { ModelCapabilities, ModelTarget, ProviderProtocol, ReasoningEffort } from '@secondloop/core';
import { modelCallSettings } from '../src/model-transport.js';

/**
 * Issue #78: `modelCallSettings` is driven by the reasoning registry, not the stored
 * capability blob. These cases pin the wire payload shape for every protocol mode.
 */

function target(
  protocol: ProviderProtocol,
  modelKey: string,
  overrides: {
    maxOutput?: number;
    reasoning?: ModelCapabilities['reasoning'];
    defaults?: ModelTarget['defaults'];
  } = {},
): ModelTarget {
  return {
    modelId: `m-${modelKey}`,
    providerId: 'p1',
    providerName: protocol,
    modelKey,
    displayName: modelKey,
    kind: 'llm',
    protocol,
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      // Deliberately stale/empty: the registry must win over whatever was persisted.
      reasoning: overrides.reasoning ?? { supported: false, tiers: [] },
      inputModalities: ['text'],
      outputModalities: ['text'],
      ...(overrides.maxOutput === undefined ? {} : { maxOutput: overrides.maxOutput }),
    },
    defaults: overrides.defaults ?? {},
    enabled: true,
  };
}

function noThinkingFields(settings: ReturnType<typeof modelCallSettings>): void {
  expect(settings.providerOptions).toBeUndefined();
}

describe('modelCallSettings — OpenAI protocol', () => {
  it('sends reasoning_effort for a thinking tier and omits temperature', () => {
    const settings = modelCallSettings(target('openai', 'gpt-5.6-sol'), 'high', 0.7);
    expect(settings.providerOptions).toEqual({
      openaiCompatible: { reasoningEffort: 'high' },
    });
    expect(settings.effectiveReasoning).toBe('high');
    expect(settings).not.toHaveProperty('temperature');
  });

  it.each(['gpt-5.6-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-terra'])(
    'clamps minimal to low on %s (the gpt-5.6/6.x family has no minimal tier)',
    (modelKey) => {
      const settings = modelCallSettings(target('openai', modelKey), 'minimal', 0.7);
      expect(settings.providerOptions).toEqual({
        openaiCompatible: { reasoningEffort: 'low' },
      });
      expect(settings.effectiveReasoning).toBe('low');
      expect(settings).not.toHaveProperty('temperature');
    },
  );

  it('sends minimal unchanged for an unknown OpenAI model (unknown-default keeps all 7 tiers)', () => {
    const settings = modelCallSettings(target('openai', 'unknown-model-x'), 'minimal', 0.7);
    expect(settings.providerOptions).toEqual({
      openaiCompatible: { reasoningEffort: 'minimal' },
    });
    expect(settings.effectiveReasoning).toBe('minimal');
  });

  it('sends none as-is and keeps temperature when thinking is off', () => {
    const settings = modelCallSettings(target('openai', 'gpt-5.6-sol'), 'none', 0.7);
    expect(settings.providerOptions).toEqual({
      openaiCompatible: { reasoningEffort: 'none' },
    });
    expect(settings.temperature).toBe(0.7);
    expect(settings.effectiveReasoning).toBe('none');
  });

  it('sends no reasoning field for default and keeps temperature', () => {
    const settings = modelCallSettings(target('openai', 'gpt-5.6-sol'), 'default', 0.7);
    noThinkingFields(settings);
    expect(settings.temperature).toBe(0.7);
    expect(settings.effectiveReasoning).toBe('default');
  });

  it('never sends minimal on gpt-5.4 (clamps down to low)', () => {
    const settings = modelCallSettings(target('openai', 'gpt-5.4'), 'minimal', 0.7);
    expect(settings.providerOptions).toEqual({
      openaiCompatible: { reasoningEffort: 'low' },
    });
    expect(settings.effectiveReasoning).toBe('low');
  });

  it('clamps max to xhigh on gpt-5.4', () => {
    const settings = modelCallSettings(target('openai', 'gpt-5.4'), 'max', undefined);
    expect(settings.providerOptions).toEqual({
      openaiCompatible: { reasoningEffort: 'xhigh' },
    });
    expect(settings.effectiveReasoning).toBe('xhigh');
  });

  it('clamps none to low on a model that cannot disable (gpt-6.3-astra)', () => {
    const settings = modelCallSettings(target('openai', 'gpt-6.3-astra'), 'none', 0.5);
    expect(settings.providerOptions).toEqual({
      openaiCompatible: { reasoningEffort: 'low' },
    });
    expect(settings.effectiveReasoning).toBe('low');
    expect(settings).not.toHaveProperty('temperature');
  });

  it('sends max unchanged on gpt-6.3-astra', () => {
    const settings = modelCallSettings(target('openai', 'gpt-6.3-astra'), 'max', undefined);
    expect(settings.providerOptions).toEqual({
      openaiCompatible: { reasoningEffort: 'max' },
    });
    expect(settings.effectiveReasoning).toBe('max');
  });

  it('omits every reasoning field for classic gpt-4o and keeps temperature', () => {
    const settings = modelCallSettings(target('openai', 'gpt-4o'), 'high', 0.5);
    noThinkingFields(settings);
    expect(settings.temperature).toBe(0.5);
    expect(settings.effectiveReasoning).toBe('default');
  });

  it('derives unknown models from the protocol default (all tiers, openai-effort)', () => {
    const high = modelCallSettings(target('openai', 'unknown-model-x'), 'xhigh', undefined);
    expect(high.providerOptions).toEqual({
      openaiCompatible: { reasoningEffort: 'xhigh' },
    });
    const off = modelCallSettings(target('openai', 'unknown-model-x'), 'none', 0.5);
    expect(off.providerOptions).toEqual({
      openaiCompatible: { reasoningEffort: 'none' },
    });
    expect(off.temperature).toBe(0.5);
  });
});

describe('modelCallSettings — Anthropic adaptive', () => {
  it('claude-opus-5-6 sends adaptive thinking + effort and never temperature', () => {
    const settings = modelCallSettings(target('anthropic', 'claude-opus-5-6'), 'high', 0.5);
    expect(settings.providerOptions).toEqual({
      anthropic: { thinking: { type: 'adaptive' }, effort: 'high' },
    });
    expect(settings.maxOutputTokens).toBe(8192);
    expect(settings.effectiveReasoning).toBe('high');
    expect(settings).not.toHaveProperty('temperature');
    expect(JSON.stringify(settings)).not.toContain('budgetTokens');
    expect(JSON.stringify(settings)).not.toContain('"enabled"');
  });

  it('claude-opus-5-6 omits thinking for default but still omits temperature', () => {
    const settings = modelCallSettings(target('anthropic', 'claude-opus-5-6'), 'default', 0.5);
    expect(settings.providerOptions).toBeUndefined();
    expect(settings.maxOutputTokens).toBe(8192);
    expect(settings.effectiveReasoning).toBe('default');
    expect(settings).not.toHaveProperty('temperature');
  });

  it('claude-opus-5-6 clamps none to low (cannot disable) and omits temperature', () => {
    const settings = modelCallSettings(target('anthropic', 'claude-opus-5-6'), 'none', 0.5);
    expect(settings.providerOptions).toEqual({
      anthropic: { thinking: { type: 'adaptive' }, effort: 'low' },
    });
    expect(settings.effectiveReasoning).toBe('low');
    expect(settings).not.toHaveProperty('temperature');
  });

  it('adaptive model that can disable sends thinking disabled for none (opus-4-7)', () => {
    const settings = modelCallSettings(target('anthropic', 'claude-opus-4-7'), 'none', 0.5);
    expect(settings.providerOptions).toEqual({
      anthropic: { thinking: { type: 'disabled' } },
    });
    expect(settings.maxOutputTokens).toBe(8192);
    expect(settings.effectiveReasoning).toBe('none');
    expect(settings).not.toHaveProperty('temperature');
  });

  it('Claude 4.6 adaptive follows when-thinking temperature policy', () => {
    const high = modelCallSettings(target('anthropic', 'claude-opus-4-6'), 'high', 0.4);
    expect(high.providerOptions).toEqual({
      anthropic: { thinking: { type: 'adaptive' }, effort: 'high' },
    });
    expect(high.maxOutputTokens).toBe(8192);
    expect(high).not.toHaveProperty('temperature');

    const none = modelCallSettings(target('anthropic', 'claude-opus-4-6'), 'none', 0.4);
    expect(none.providerOptions).toEqual({
      anthropic: { thinking: { type: 'disabled' } },
    });
    expect(none.temperature).toBe(0.4);
    expect(none.effectiveReasoning).toBe('none');
  });

  it('never emits legacy enabled/budgetTokens in adaptive mode', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as ReasoningEffort[]) {
      const settings = modelCallSettings(target('anthropic', 'claude-opus-4-7'), effort, 0.3);
      const json = JSON.stringify(settings);
      expect(json).not.toContain('budgetTokens');
      expect(json).not.toContain('"enabled"');
      expect(settings.providerOptions?.['anthropic']?.['thinking']).toEqual({ type: 'adaptive' });
    }
  });
});

describe('modelCallSettings — Anthropic budget (legacy 4.5 models)', () => {
  it('claude-opus-4-5 high sends enabled + budgetTokens 16384 and maxOutputTokens semantics', () => {
    const settings = modelCallSettings(target('anthropic', 'claude-opus-4-5'), 'high', 0.3);
    expect(settings.providerOptions).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 16384 } },
    });
    expect(settings.maxOutputTokens).toBe(24576 - 16384);
    expect(settings.effectiveReasoning).toBe('high');
    expect(settings).not.toHaveProperty('temperature');
  });

  it('claude-sonnet-4-5 medium sends budget 4096', () => {
    const settings = modelCallSettings(target('anthropic', 'claude-sonnet-4-5'), 'medium', 0.3);
    expect(settings.providerOptions).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 4096 } },
    });
    expect(settings.maxOutputTokens).toBe(12288 - 4096);
    expect(settings.effectiveReasoning).toBe('medium');
  });

  it('none disables thinking, keeps temperature and the 8192 floor', () => {
    const settings = modelCallSettings(target('anthropic', 'claude-opus-4-5'), 'none', 0.4);
    expect(settings.providerOptions).toEqual({
      anthropic: { thinking: { type: 'disabled' } },
    });
    expect(settings.maxOutputTokens).toBe(8192);
    expect(settings.temperature).toBe(0.4);
    expect(settings.effectiveReasoning).toBe('none');
  });

  it('default omits thinking, keeps temperature and the 8192 floor', () => {
    const settings = modelCallSettings(target('anthropic', 'claude-sonnet-4-5'), 'default', 0.4);
    expect(settings.providerOptions).toBeUndefined();
    expect(settings.maxOutputTokens).toBe(8192);
    expect(settings.temperature).toBe(0.4);
    expect(settings.effectiveReasoning).toBe('default');
  });

  it('clamps a budget that does not fit capabilities.maxOutput', () => {
    const medium = modelCallSettings(
      target('anthropic', 'claude-opus-4-5', { maxOutput: 12288 }),
      'high',
      undefined,
    );
    expect(medium.providerOptions).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 4096 } },
    });
    expect(medium.maxOutputTokens).toBe(12288 - 4096);
    expect(medium.effectiveReasoning).toBe('medium');

    const low = modelCallSettings(
      target('anthropic', 'claude-opus-4-5', { maxOutput: 9216 }),
      'high',
      undefined,
    );
    expect(low.providerOptions).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 1024 } },
    });
    expect(low.maxOutputTokens).toBe(9216 - 1024);
    expect(low.effectiveReasoning).toBe('low');
  });

  it('drops thinking to default (never none) when even the low budget cannot fit', () => {
    const settings = modelCallSettings(
      target('anthropic', 'claude-opus-4-5', { maxOutput: 4096 }),
      'high',
      0.3,
    );
    expect(settings.providerOptions).toBeUndefined();
    expect(settings.effectiveReasoning).toBe('default');
    expect(settings.maxOutputTokens).toBe(8192);
  });
});

describe('modelCallSettings — Anthropic mode override', () => {
  it('adaptive -> budget clamps xhigh/max down to high', () => {
    const settings = modelCallSettings(
      target('anthropic', 'claude-opus-4-7'),
      'max',
      undefined,
      { modeOverride: 'anthropic-budget' },
    );
    expect(settings.providerOptions).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 16384 } },
    });
    expect(settings.effectiveReasoning).toBe('high');
    expect(settings.maxOutputTokens).toBe(8192);
  });

  it('budget -> adaptive preserves the current thinking tier', () => {
    const settings = modelCallSettings(
      target('anthropic', 'claude-opus-4-5'),
      'high',
      undefined,
      { modeOverride: 'anthropic-adaptive' },
    );
    expect(settings.providerOptions).toEqual({
      anthropic: { thinking: { type: 'adaptive' }, effort: 'high' },
    });
    expect(settings.effectiveReasoning).toBe('high');
    expect(settings.maxOutputTokens).toBe(8192);
  });
});

describe('modelCallSettings — Gemini level mode', () => {
  it('gemini-4-neon sends only thinkingLevel (never thinkingBudget)', () => {
    const settings = modelCallSettings(target('gemini', 'gemini-4-neon'), 'high', 0.5);
    expect(settings.providerOptions).toEqual({
      google: { thinkingConfig: { thinkingLevel: 'high' } },
    });
    const config = settings.providerOptions?.['google']?.['thinkingConfig'] as Record<string, unknown>;
    expect(config).not.toHaveProperty('thinkingBudget');
    expect(settings.effectiveReasoning).toBe('high');
    expect(settings).not.toHaveProperty('temperature');
  });

  it('gemini-4-neon clamps none to low (cannot disable)', () => {
    const settings = modelCallSettings(target('gemini', 'gemini-4-neon'), 'none', 0.5);
    expect(settings.providerOptions).toEqual({
      google: { thinkingConfig: { thinkingLevel: 'low' } },
    });
    expect(settings.effectiveReasoning).toBe('low');
  });

  it('gemini-4-neon default omits thinkingConfig and keeps temperature', () => {
    const settings = modelCallSettings(target('gemini', 'gemini-4-neon'), 'default', 0.5);
    expect(settings.providerOptions).toBeUndefined();
    expect(settings.temperature).toBe(0.5);
    expect(settings.effectiveReasoning).toBe('default');
  });

  it('gemini-3 minimal maps to thinkingLevel minimal', () => {
    const settings = modelCallSettings(target('gemini', 'gemini-3-pro'), 'minimal', 0.5);
    expect(settings.providerOptions).toEqual({
      google: { thinkingConfig: { thinkingLevel: 'minimal' } },
    });
    expect(settings.effectiveReasoning).toBe('minimal');
  });
});

describe('modelCallSettings — Gemini budget mode', () => {
  it('gemini-2.5-flash sends only thinkingBudget (never thinkingLevel)', () => {
    const settings = modelCallSettings(target('gemini', 'gemini-2.5-flash'), 'medium', 0.5);
    expect(settings.providerOptions).toEqual({
      google: { thinkingConfig: { thinkingBudget: 4096 } },
    });
    const config = settings.providerOptions?.['google']?.['thinkingConfig'] as Record<string, unknown>;
    expect(config).not.toHaveProperty('thinkingLevel');
    expect(settings.effectiveReasoning).toBe('medium');
    expect(settings).not.toHaveProperty('temperature');
  });

  it('gemini-2.5-flash none sends thinkingBudget 0 and keeps temperature', () => {
    const settings = modelCallSettings(target('gemini', 'gemini-2.5-flash'), 'none', 0.5);
    expect(settings.providerOptions).toEqual({
      google: { thinkingConfig: { thinkingBudget: 0 } },
    });
    expect(settings.temperature).toBe(0.5);
    expect(settings.effectiveReasoning).toBe('none');
  });

  it('gemini-2.5-pro clamps none to minimal -> budget 128', () => {
    const settings = modelCallSettings(target('gemini', 'gemini-2.5-pro'), 'none', 0.5);
    expect(settings.providerOptions).toEqual({
      google: { thinkingConfig: { thinkingBudget: 128 } },
    });
    expect(settings.effectiveReasoning).toBe('minimal');
    expect(settings).not.toHaveProperty('temperature');
  });

  it('gemini-2.5-pro high sends budget 16384', () => {
    const settings = modelCallSettings(target('gemini', 'gemini-2.5-pro'), 'high', undefined);
    expect(settings.providerOptions).toEqual({
      google: { thinkingConfig: { thinkingBudget: 16384 } },
    });
  });
});

describe('modelCallSettings — toggle families', () => {
  it('deepseek-v4 sends reasoningEffort + thinking object', () => {
    const settings = modelCallSettings(target('openai', 'deepseek-v4'), 'high', 0.6);
    expect(settings.providerOptions).toEqual({
      openaiCompatible: {
        reasoningEffort: 'high',
        thinking: { type: 'enabled' },
      },
    });
    expect(settings.effectiveReasoning).toBe('high');
    expect(settings).not.toHaveProperty('temperature');
  });

  it('deepseek-v4 none sends thinking disabled and keeps temperature', () => {
    const settings = modelCallSettings(target('openai', 'deepseek-v4'), 'none', 0.6);
    expect(settings.providerOptions).toEqual({
      openaiCompatible: {
        reasoningEffort: 'none',
        thinking: { type: 'disabled' },
      },
    });
    expect(settings.temperature).toBe(0.6);
    expect(settings.effectiveReasoning).toBe('none');
  });

  it('deepseek-v4 clamps an unsupported medium down to low', () => {
    const settings = modelCallSettings(target('openai', 'deepseek-v4'), 'medium', undefined);
    expect(settings.providerOptions).toEqual({
      openaiCompatible: {
        reasoningEffort: 'low',
        thinking: { type: 'enabled' },
      },
    });
    expect(settings.effectiveReasoning).toBe('low');
  });

  it('doubao-seed-1-6 sends reasoningEffort + thinking object', () => {
    const settings = modelCallSettings(target('openai', 'doubao-seed-1-6'), 'medium', undefined);
    expect(settings.providerOptions).toEqual({
      openaiCompatible: {
        reasoningEffort: 'medium',
        thinking: { type: 'enabled' },
      },
    });
  });

  it('qwen4-max sends enable_thinking and never a thinking/thinking_budget field', () => {
    const enabled = modelCallSettings(target('openai', 'qwen4-max'), 'high', 0.5);
    expect(enabled.providerOptions).toEqual({
      openaiCompatible: {
        reasoningEffort: 'high',
        enable_thinking: true,
      },
    });
    const enabledOptions = enabled.providerOptions?.['openaiCompatible'] as Record<string, unknown>;
    expect(enabledOptions).not.toHaveProperty('thinking');
    expect(enabledOptions).not.toHaveProperty('thinking_budget');
    expect(enabledOptions).not.toHaveProperty('thinkingBudget');
    expect(enabled).not.toHaveProperty('temperature');

    const disabled = modelCallSettings(target('openai', 'qwen4-max'), 'none', 0.5);
    expect(disabled.providerOptions).toEqual({
      openaiCompatible: {
        reasoningEffort: 'none',
        enable_thinking: false,
      },
    });
    expect(disabled.temperature).toBe(0.5);
  });

  it('grok-4.6 uses openai-effort and cannot disable', () => {
    const high = modelCallSettings(target('openai', 'grok-4.6'), 'high', 0.5);
    expect(high.providerOptions).toEqual({
      openaiCompatible: { reasoningEffort: 'high' },
    });
    expect(high).not.toHaveProperty('temperature');

    const none = modelCallSettings(target('openai', 'grok-4.6'), 'none', 0.5);
    expect(none.providerOptions).toEqual({
      openaiCompatible: { reasoningEffort: 'low' },
    });
    expect(none.effectiveReasoning).toBe('low');
  });
});
