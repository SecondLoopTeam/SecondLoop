import { describe, expect, it } from 'vitest';
import {
  REASONING_TIER_LABEL,
  resolveModelReasoning,
  type ModelReasoningSpec,
} from './reasoning-registry.js';
import type { ConcreteReasoningEffort, ProviderProtocol } from './types.js';

const ALL: ConcreteReasoningEffort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

const NO_MINIMAL: ConcreteReasoningEffort[] = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

const NOTE_NON_REASONING = '该模型不支持思考强度调节';
const NOTE_FLOOR_MINIMAL = '该模型不支持完全关闭思考，最低为极低';
const NOTE_FLOOR_LOW = '该模型不支持完全关闭思考，最低为低';
const NOTE_FLOOR_MEDIUM = '该模型不支持完全关闭思考，最低为中';

const BUDGET_3 = { low: 1024, medium: 4096, high: 16384 };

interface RegistryCase {
  name: string;
  protocol: ProviderProtocol;
  modelKey: string;
  expected: {
    mode: ModelReasoningSpec['mode'];
    tiers: ConcreteReasoningEffort[];
    omitsTemperature: ModelReasoningSpec['omitsTemperature'];
    note?: string;
    family?: string;
    budgetByTier?: Partial<Record<ConcreteReasoningEffort, number>>;
    toggle?: ModelReasoningSpec['toggle'];
  };
}

const cases: RegistryCase[] = [
  // 1) Classic non-reasoning models
  {
    name: 'gpt-4o is non-reasoning',
    protocol: 'openai',
    modelKey: 'gpt-4o',
    expected: {
      mode: 'none',
      tiers: [],
      omitsTemperature: 'never',
      note: NOTE_NON_REASONING,
    },
  },
  {
    name: 'gpt-4o-mini is non-reasoning',
    protocol: 'openai',
    modelKey: 'gpt-4o-mini',
    expected: {
      mode: 'none',
      tiers: [],
      omitsTemperature: 'never',
      note: NOTE_NON_REASONING,
    },
  },
  {
    name: 'gpt-4.1 is non-reasoning',
    protocol: 'openai',
    modelKey: 'gpt-4.1',
    expected: {
      mode: 'none',
      tiers: [],
      omitsTemperature: 'never',
      note: NOTE_NON_REASONING,
    },
  },
  {
    name: 'gpt-4-turbo is non-reasoning',
    protocol: 'openai',
    modelKey: 'gpt-4-turbo',
    expected: {
      mode: 'none',
      tiers: [],
      omitsTemperature: 'never',
      note: NOTE_NON_REASONING,
    },
  },
  {
    name: 'claude-3-5-sonnet is non-reasoning',
    protocol: 'anthropic',
    modelKey: 'claude-3-5-sonnet',
    expected: {
      mode: 'none',
      tiers: [],
      omitsTemperature: 'never',
      note: NOTE_NON_REASONING,
    },
  },
  {
    name: 'claude-3-haiku is non-reasoning',
    protocol: 'anthropic',
    modelKey: 'claude-3-haiku-20240307',
    expected: {
      mode: 'none',
      tiers: [],
      omitsTemperature: 'never',
      note: NOTE_NON_REASONING,
    },
  },
  {
    name: 'claude-3-opus is non-reasoning',
    protocol: 'anthropic',
    modelKey: 'claude-3-opus-20240229',
    expected: {
      mode: 'none',
      tiers: [],
      omitsTemperature: 'never',
      note: NOTE_NON_REASONING,
    },
  },
  {
    name: 'claude-3-sonnet is non-reasoning',
    protocol: 'anthropic',
    modelKey: 'claude-3-sonnet-20240229',
    expected: {
      mode: 'none',
      tiers: [],
      omitsTemperature: 'never',
      note: NOTE_NON_REASONING,
    },
  },
  {
    name: 'gemini-2.0-flash is non-reasoning',
    protocol: 'gemini',
    modelKey: 'gemini-2.0-flash',
    expected: {
      mode: 'none',
      tiers: [],
      omitsTemperature: 'never',
      note: NOTE_NON_REASONING,
    },
  },
  {
    name: 'gemini-1.5-pro is non-reasoning',
    protocol: 'gemini',
    modelKey: 'gemini-1.5-pro',
    expected: {
      mode: 'none',
      tiers: [],
      omitsTemperature: 'never',
      note: NOTE_NON_REASONING,
    },
  },

  // 2) OpenAI
  ...(['gpt-5.2', 'gpt-5.3', 'gpt-5.4', 'gpt-5.4-sol', 'gpt-5.5'] as const).map<RegistryCase>(
    (modelKey) => ({
      name: `${modelKey} has none..xhigh (no minimal)`,
      protocol: 'openai',
      modelKey,
      expected: {
        mode: 'openai-effort',
        tiers: ['none', 'low', 'medium', 'high', 'xhigh'],
        omitsTemperature: 'when-thinking',
      },
    }),
  ),
  ...(['gpt-5.2-pro', 'gpt-5.4-pro', 'gpt-5.5-pro'] as const).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} is pro (medium..xhigh)`,
    protocol: 'openai',
    modelKey,
    expected: {
      mode: 'openai-effort',
      tiers: ['medium', 'high', 'xhigh'],
      omitsTemperature: 'when-thinking',
      note: NOTE_FLOOR_MEDIUM,
    },
  })),
  ...(['gpt-5.6', 'gpt-5.6-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-terra'] as const).map<RegistryCase>(
    (modelKey) => ({
      name: `${modelKey} supports none..max without minimal`,
      protocol: 'openai',
      modelKey,
      expected: {
        mode: 'openai-effort',
        tiers: NO_MINIMAL,
        omitsTemperature: 'when-thinking',
      },
    }),
  ),
  ...(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.2', 'gpt-6.3-astra'] as const).map<RegistryCase>(
    (modelKey) => ({
      name: `${modelKey} cannot disable thinking (low..max)`,
      protocol: 'openai',
      modelKey,
      expected: {
        mode: 'openai-effort',
        tiers: ['low', 'medium', 'high', 'xhigh', 'max'],
        omitsTemperature: 'when-thinking',
        note: NOTE_FLOOR_LOW,
      },
    }),
  ),
  ...(['o1', 'o3', 'o3-mini', 'o4-mini'] as const).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} legacy o-series is low..high`,
    protocol: 'openai',
    modelKey,
    expected: {
      mode: 'openai-effort',
      tiers: ['low', 'medium', 'high'],
      omitsTemperature: 'when-thinking',
      note: NOTE_FLOOR_LOW,
    },
  })),

  // 3) Anthropic
  ...(
    [
      'claude-opus-4-7',
      'claude-opus-4-8',
      'claude-sonnet-4-7',
      'claude-sonnet-5',
      'claude-haiku-5-5',
    ] as const
  ).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} adaptive, can disable`,
    protocol: 'anthropic',
    modelKey,
    expected: {
      mode: 'anthropic-adaptive',
      tiers: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      omitsTemperature: 'always',
    },
  })),
  ...(
    [
      'claude-opus-5-5',
      'claude-opus-5-6',
      'claude-sonnet-5-5',
      'claude-sonnet-5-6',
      'claude-fable-1',
      'claude-mythos-2',
    ] as const
  ).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} adaptive, cannot disable`,
    protocol: 'anthropic',
    modelKey,
    expected: {
      mode: 'anthropic-adaptive',
      tiers: ['low', 'medium', 'high', 'xhigh', 'max'],
      omitsTemperature: 'always',
      note: NOTE_FLOOR_LOW,
    },
  })),
  ...(['claude-opus-4-6', 'claude-sonnet-4-6'] as const).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} Claude 4.6 adaptive`,
    protocol: 'anthropic',
    modelKey,
    expected: {
      mode: 'anthropic-adaptive',
      tiers: ['none', 'low', 'medium', 'high', 'max'],
      omitsTemperature: 'when-thinking',
    },
  })),
  ...(
    [
      'claude-opus-4-5',
      'claude-haiku-4-5',
      'claude-sonnet-4-5',
      'claude-opus-4',
      'claude-opus-4-1',
      'claude-sonnet-4-20250514',
      'claude-3-7-sonnet',
      'claude-3-7-sonnet-20250219',
    ] as const
  ).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} Claude legacy budget generation uses budget tokens`,
    protocol: 'anthropic',
    modelKey,
    expected: {
      mode: 'anthropic-budget',
      tiers: ['none', 'low', 'medium', 'high'],
      omitsTemperature: 'when-thinking',
      budgetByTier: BUDGET_3,
    },
  })),

  // 4) Gemini
  ...(['gemini-3-pro', 'gemini-3-flash'] as const).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} Gemini 3 level tiers`,
    protocol: 'gemini',
    modelKey,
    expected: {
      mode: 'gemini-level',
      tiers: ['minimal', 'low', 'medium', 'high', 'xhigh'],
      omitsTemperature: 'when-thinking',
      note: NOTE_FLOOR_MINIMAL,
    },
  })),
  ...(['gemini-4-neon', 'gemini-4-pro'] as const).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} Gemini 4 level tiers`,
    protocol: 'gemini',
    modelKey,
    expected: {
      mode: 'gemini-level',
      tiers: ['low', 'medium', 'high', 'xhigh'],
      omitsTemperature: 'when-thinking',
      note: NOTE_FLOOR_LOW,
    },
  })),
  ...(['gemini-2.5-pro', 'gemini-2.5-pro-preview-06-05'] as const).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} Gemini 2.5 Pro budget tiers`,
    protocol: 'gemini',
    modelKey,
    expected: {
      mode: 'gemini-budget',
      tiers: ['minimal', 'low', 'medium', 'high'],
      omitsTemperature: 'when-thinking',
      note: NOTE_FLOOR_MINIMAL,
      budgetByTier: { minimal: 128, ...BUDGET_3 },
    },
  })),
  ...(['gemini-2.5-flash', 'gemini-2.5-flash-lite'] as const).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} Gemini 2.5 Flash budget tiers`,
    protocol: 'gemini',
    modelKey,
    expected: {
      mode: 'gemini-budget',
      tiers: ['none', 'low', 'medium', 'high'],
      omitsTemperature: 'when-thinking',
      budgetByTier: { none: 0, ...BUDGET_3 },
    },
  })),

  // 5) OpenAI-compatible families
  ...(['deepseek-v4', 'deepseek-v4-pro', 'deepseek-chat-v4'] as const).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} DeepSeek V4 toggle`,
    protocol: 'openai',
    modelKey,
    expected: {
      mode: 'openai-toggle-effort',
      tiers: ['none', 'low', 'high', 'max'],
      omitsTemperature: 'when-thinking',
      family: 'deepseek',
      toggle: 'thinking-object',
    },
  })),
  ...(['qwen4-max', 'qwen3.6-plus', 'qwen3.7-max'] as const).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} Qwen toggle`,
    protocol: 'openai',
    modelKey,
    expected: {
      mode: 'openai-toggle-effort',
      tiers: ['none', 'low', 'medium', 'high'],
      omitsTemperature: 'when-thinking',
      family: 'qwen',
      toggle: 'enable-thinking',
    },
  })),
  ...(['doubao-seed-1-6', 'doubao-pro-seed'] as const).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} Doubao Seed toggle`,
    protocol: 'openai',
    modelKey,
    expected: {
      mode: 'openai-toggle-effort',
      tiers: ['none', 'low', 'medium', 'high'],
      omitsTemperature: 'when-thinking',
      family: 'doubao',
      toggle: 'thinking-object',
    },
  })),
  {
    name: 'grok-4.3 can disable',
    protocol: 'openai',
    modelKey: 'grok-4.3',
    expected: {
      mode: 'openai-effort',
      tiers: ['none', 'low', 'medium', 'high', 'xhigh'],
      omitsTemperature: 'when-thinking',
      family: 'xai-grok',
    },
  },
  ...(['grok-4.4', 'grok-4.6', 'grok-4.7'] as const).map<RegistryCase>((modelKey) => ({
    name: `${modelKey} cannot disable`,
    protocol: 'openai',
    modelKey,
    expected: {
      mode: 'openai-effort',
      tiers: ['low', 'medium', 'high', 'xhigh'],
      omitsTemperature: 'when-thinking',
      family: 'xai-grok',
      note: NOTE_FLOOR_LOW,
    },
  })),
  {
    name: 'openrouter key resolves to openrouter family before prefix stripping',
    protocol: 'openai',
    modelKey: 'openrouter/anthropic/claude-opus-5-6',
    expected: {
      mode: 'openai-effort',
      tiers: ALL,
      omitsTemperature: 'when-thinking',
      family: 'openrouter',
    },
  },
  {
    name: 'openrouter key wins over an otherwise classic model',
    protocol: 'openai',
    modelKey: 'openrouter/openai/gpt-4o',
    expected: {
      mode: 'openai-effort',
      tiers: ALL,
      omitsTemperature: 'when-thinking',
      family: 'openrouter',
    },
  },

  // Prefix / suffix normalisation
  {
    name: 'openai/ prefix is stripped',
    protocol: 'openai',
    modelKey: 'openai/gpt-5.6-sol',
    expected: {
      mode: 'openai-effort',
      tiers: NO_MINIMAL,
      omitsTemperature: 'when-thinking',
    },
  },
  {
    name: 'models/ prefix is stripped',
    protocol: 'openai',
    modelKey: 'models/gpt-5.6-sol',
    expected: {
      mode: 'openai-effort',
      tiers: NO_MINIMAL,
      omitsTemperature: 'when-thinking',
    },
  },
  {
    name: 'anthropic/ prefix is stripped',
    protocol: 'anthropic',
    modelKey: 'anthropic/claude-opus-5-6',
    expected: {
      mode: 'anthropic-adaptive',
      tiers: ['low', 'medium', 'high', 'xhigh', 'max'],
      omitsTemperature: 'always',
      note: NOTE_FLOOR_LOW,
    },
  },
  {
    name: 'google/ prefix is stripped',
    protocol: 'gemini',
    modelKey: 'google/gemini-4-neon',
    expected: {
      mode: 'gemini-level',
      tiers: ['low', 'medium', 'high', 'xhigh'],
      omitsTemperature: 'when-thinking',
      note: NOTE_FLOOR_LOW,
    },
  },
  {
    name: 'YYYY-MM-DD suffix is ignored',
    protocol: 'openai',
    modelKey: 'gpt-5.6-sol-2026-01-01',
    expected: {
      mode: 'openai-effort',
      tiers: NO_MINIMAL,
      omitsTemperature: 'when-thinking',
    },
  },
  {
    name: 'YYYYMMDD suffix is ignored',
    protocol: 'openai',
    modelKey: 'gpt-5.6-sol-20260101',
    expected: {
      mode: 'openai-effort',
      tiers: NO_MINIMAL,
      omitsTemperature: 'when-thinking',
    },
  },
  {
    name: '-latest suffix is ignored',
    protocol: 'openai',
    modelKey: 'gpt-5.6-sol-latest',
    expected: {
      mode: 'openai-effort',
      tiers: NO_MINIMAL,
      omitsTemperature: 'when-thinking',
    },
  },
  {
    name: 'prefixed + dated model key still matches',
    protocol: 'openai',
    modelKey: 'openai/gpt-5.6-sol-2026-01-01',
    expected: {
      mode: 'openai-effort',
      tiers: NO_MINIMAL,
      omitsTemperature: 'when-thinking',
    },
  },
  {
    name: 'trim + uppercase model key still matches',
    protocol: 'openai',
    modelKey: '  GPT-5.6-SOL  ',
    expected: {
      mode: 'openai-effort',
      tiers: NO_MINIMAL,
      omitsTemperature: 'when-thinking',
    },
  },
];

describe('resolveModelReasoning — registry families', () => {
  it.each(cases)('$name', ({ protocol, modelKey, expected }) => {
    const spec = resolveModelReasoning({ protocol, modelKey });
    expect(spec.source).toBe('registry');
    expect(spec.mode).toBe(expected.mode);
    expect(spec.tiers).toEqual(expected.tiers);
    expect(spec.omitsTemperature).toBe(expected.omitsTemperature);
    expect(spec.note).toBe(expected.note);
    if (expected.family !== undefined) expect(spec.family).toBe(expected.family);
    if (expected.budgetByTier !== undefined) {
      expect(spec.budgetByTier).toEqual(expected.budgetByTier);
    } else {
      expect(spec.budgetByTier).toBeUndefined();
    }
    if (expected.toggle !== undefined) {
      expect(spec.toggle).toBe(expected.toggle);
    } else {
      expect(spec.toggle).toBeUndefined();
    }
  });

  it('keeps gpt-5.4-pro out of the generic gpt-5.4 family', () => {
    const spec = resolveModelReasoning({ protocol: 'openai', modelKey: 'gpt-5.4-pro' });
    expect(spec.tiers).toEqual(['medium', 'high', 'xhigh']);
  });

  it('keeps claude-opus-5-6 out of the Claude 5 can-disable family', () => {
    const spec = resolveModelReasoning({ protocol: 'anthropic', modelKey: 'claude-opus-5-6' });
    expect(spec.tiers).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(spec.note).toBe(NOTE_FLOOR_LOW);
  });

  it('returns fresh tier arrays so callers cannot mutate the registry', () => {
    const first = resolveModelReasoning({ protocol: 'openai', modelKey: 'gpt-5.6-sol' });
    first.tiers.push('none');
    const second = resolveModelReasoning({ protocol: 'openai', modelKey: 'gpt-5.6-sol' });
    expect(second.tiers).toEqual(NO_MINIMAL);
  });
});

describe('resolveModelReasoning — unknown defaults and protocol filtering', () => {
  const ANTHROPIC_UNKNOWN: ConcreteReasoningEffort[] = [
    'none',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ];
  const GEMINI_UNKNOWN: ConcreteReasoningEffort[] = [
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
  ];

  it.each([
    ['openai', 'openai-effort', ALL],
    ['anthropic', 'anthropic-adaptive', ANTHROPIC_UNKNOWN],
    ['gemini', 'gemini-level', GEMINI_UNKNOWN],
  ] as const)(
    'unknown %s model gets protocol-expressible tiers and %s',
    (protocol, mode, expectedTiers) => {
      const spec = resolveModelReasoning({ protocol, modelKey: 'my-custom-relay-model' });
      expect(spec.source).toBe('unknown-default');
      expect(spec.mode).toBe(mode);
      expect(spec.tiers).toEqual(expectedTiers);
      expect(spec.omitsTemperature).toBe('when-thinking');
      expect(spec.note).toBeUndefined();
    },
  );

  it.each([
    ['anthropic', 'gpt-5.6-sol', ANTHROPIC_UNKNOWN],
    ['gemini', 'gpt-5.6-sol', GEMINI_UNKNOWN],
    ['openai', 'claude-opus-5-6', ALL],
    ['openai', 'gemini-2.5-pro', ALL],
    ['anthropic', 'gemini-2.0-flash', ANTHROPIC_UNKNOWN],
  ] as const)(
    '%s protocol does not match another protocol family (%s)',
    (protocol, modelKey, expectedTiers) => {
      const spec = resolveModelReasoning({ protocol, modelKey });
      expect(spec.source).toBe('unknown-default');
      expect(spec.tiers).toEqual(expectedTiers);
    },
  );

  it('does not treat openrouter/ as openrouter on non-openai protocols', () => {
    const spec = resolveModelReasoning({
      protocol: 'anthropic',
      modelKey: 'openrouter/anthropic/claude-opus-5-6',
    });
    expect(spec.source).toBe('unknown-default');
    expect(spec.mode).toBe('anthropic-adaptive');
    expect(spec.tiers).toEqual(ANTHROPIC_UNKNOWN);
  });
});

describe('REASONING_TIER_LABEL', () => {
  it('maps all seven concrete tiers to Chinese labels', () => {
    expect(REASONING_TIER_LABEL).toEqual({
      none: '关闭',
      minimal: '极低',
      low: '低',
      medium: '中',
      high: '高',
      xhigh: '超高',
      max: '极限',
    });
  });
});
