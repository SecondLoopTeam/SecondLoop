/**
 * Issue #78 reasoning-capability registry: the single source of truth for what each model
 * family can express and how its wire protocol encodes it.
 *
 * Pure data + pure functions only (no IO, no third-party imports) so `packages/core` stays
 * runnable on workerd. Callers ask {@link resolveModelReasoning} for a protocol + modelKey and
 * get back a frozen-shape {@link ModelReasoningSpec}; adapters translate the named `mode` into
 * wire parameters, and the settings UI reuses {@link REASONING_TIER_LABEL} for Chinese labels.
 */
import type {
  ConcreteReasoningEffort,
  ProviderProtocol,
} from './types.js';

/** How the wire request expresses a reasoning strength. */
export type ReasoningWireMode =
  | 'none'
  | 'openai-effort'
  | 'openai-toggle-effort'
  | 'anthropic-adaptive'
  | 'anthropic-budget'
  | 'gemini-level'
  | 'gemini-budget';

/** When the request must omit `temperature` for this model. */
export type ReasoningTemperaturePolicy = 'never' | 'when-thinking' | 'always';

/** One model family's resolved reasoning behaviour. */
export interface ModelReasoningSpec {
  mode: ReasoningWireMode;
  /** Ascending concrete tiers the model can express; empty for a non-reasoning model. */
  tiers: ConcreteReasoningEffort[];
  omitsTemperature: ReasoningTemperaturePolicy;
  /** Chinese explanation when the model cannot disable thinking or does not reason at all. */
  note?: string;
  source: 'registry' | 'unknown-default';
  /** Family identifier, e.g. `openai-gpt-5.6`, `anthropic-opus-4-5`, `deepseek`. */
  family?: string;
  /** Only for `anthropic-budget` / `gemini-budget`: tier -> budget tokens. */
  budgetByTier?: Partial<Record<ConcreteReasoningEffort, number>>;
  /** Only for toggle families: the shape of the enable/disable switch. */
  toggle?: 'thinking-object' | 'enable-thinking';
}

/** Chinese label for each concrete tier, shared by the UI and catalog description. */
export const REASONING_TIER_LABEL: Record<ConcreteReasoningEffort, string> = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '极限',
};

const ALL_TIERS: readonly ConcreteReasoningEffort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/** Current OpenAI models no longer accept `minimal` (upstream returns 400). */
const OPENAI_TIERS_NO_MINIMAL: readonly ConcreteReasoningEffort[] = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

const NOTE_NON_REASONING = '该模型不支持思考强度调节';

function cannotDisableNote(lowest: ConcreteReasoningEffort): string {
  return `该模型不支持完全关闭思考，最低为${REASONING_TIER_LABEL[lowest]}`;
}

type SpecBody = Omit<ModelReasoningSpec, 'source'>;

function registrySpec(body: SpecBody): ModelReasoningSpec {
  return { ...body, source: 'registry' };
}

function nonReasoningSpec(family: string): ModelReasoningSpec {
  return registrySpec({
    mode: 'none',
    tiers: [],
    omitsTemperature: 'never',
    note: NOTE_NON_REASONING,
    family,
  });
}

interface RegistryEntry {
  protocol: ProviderProtocol;
  match: (base: string) => ModelReasoningSpec | undefined;
}

const BUDGET_3_TIER: Record<'low' | 'medium' | 'high', number> = {
  low: 1024,
  medium: 4096,
  high: 16384,
};

// ---------------------------------------------------------------------------
// Anthropic helpers
// ---------------------------------------------------------------------------

const ANTHROPIC_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable', 'mythos'] as const;
type AnthropicFamily = (typeof ANTHROPIC_FAMILIES)[number];

function anthropicFamily(base: string): AnthropicFamily | undefined {
  for (const family of ANTHROPIC_FAMILIES) {
    const prefix = `claude-${family}`;
    if (base === prefix || base.startsWith(`${prefix}-`)) return family;
  }
  return undefined;
}

/** Version token right after `claude-<family>-`, e.g. `4-5` / `4.5` -> `4.5`. */
function anthropicVersion(base: string, family: AnthropicFamily): string | undefined {
  const prefix = `claude-${family}-`;
  if (!base.startsWith(prefix)) return undefined;
  const match = /^(\d+)(?:[-.](\d+))?/u.exec(base.slice(prefix.length));
  if (match === null) return undefined;
  return match[2] === undefined ? match[1]! : `${match[1]}.${match[2]}`;
}

function anthropicAdaptiveCanDisable(family: AnthropicFamily, version?: string): ModelReasoningSpec {
  return registrySpec({
    mode: 'anthropic-adaptive',
    tiers: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    omitsTemperature: 'always',
    family: version === undefined ? `anthropic-${family}` : `anthropic-${family}-${version.replace('.', '-')}`,
  });
}

function anthropicAdaptiveCannotDisable(
  family: AnthropicFamily,
  version?: string,
): ModelReasoningSpec {
  return registrySpec({
    mode: 'anthropic-adaptive',
    tiers: ['low', 'medium', 'high', 'xhigh', 'max'],
    omitsTemperature: 'always',
    note: cannotDisableNote('low'),
    family: version === undefined ? `anthropic-${family}` : `anthropic-${family}-${version.replace('.', '-')}`,
  });
}

/** Anthropic 4.x legacy generation (<= 4.5) uses the budget-based thinking wire shape. */
function isAnthropicLegacy4Version(version: string): boolean {
  const [major, minor = '0'] = version.split('.');
  return Number(major) === 4 && Number(minor) <= 5;
}

function matchAnthropic(base: string): ModelReasoningSpec | undefined {
  const family = anthropicFamily(base);
  if (family === undefined) return undefined;
  if (family === 'fable' || family === 'mythos') {
    return anthropicAdaptiveCannotDisable(family, anthropicVersion(base, family));
  }
  const version = anthropicVersion(base, family);
  if (version === undefined) return undefined;

  if (isAnthropicLegacy4Version(version)) {
    return registrySpec({
      mode: 'anthropic-budget',
      tiers: ['none', 'low', 'medium', 'high'],
      omitsTemperature: 'when-thinking',
      family: `anthropic-${family}-${version.replace('.', '-')}`,
      budgetByTier: { ...BUDGET_3_TIER },
    });
  }
  if (version === '4.6' && (family === 'opus' || family === 'sonnet')) {
    return registrySpec({
      mode: 'anthropic-adaptive',
      tiers: ['none', 'low', 'medium', 'high', 'max'],
      omitsTemperature: 'when-thinking',
      family: `anthropic-${family}-4-6`,
    });
  }
  if (version === '4.7' || version === '4.8' || version === '5') {
    return anthropicAdaptiveCanDisable(family, version);
  }
  if (version === '5.5' || version === '5.6') {
    if (family === 'opus' || family === 'sonnet') {
      return anthropicAdaptiveCannotDisable(family, version);
    }
    return anthropicAdaptiveCanDisable(family, version);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// OpenAI-compatible family matchers
// ---------------------------------------------------------------------------

function matchQwen(base: string): boolean {
  if (!base.startsWith('qwen')) return false;
  if (base.includes('3.6') || base.includes('3.7')) return true;
  return /^qwen[-_.]?4(?:$|[^0-9])/u.test(base);
}

function matchGrok(base: string): ModelReasoningSpec | undefined {
  const match = /^grok-4\.([3-7])(?:$|[-.])/u.exec(base);
  if (match === null) return undefined;
  const minor = match[1]!;
  if (minor === '3') {
    return registrySpec({
      mode: 'openai-effort',
      tiers: ['none', 'low', 'medium', 'high', 'xhigh'],
      omitsTemperature: 'when-thinking',
      family: 'xai-grok',
    });
  }
  return registrySpec({
    mode: 'openai-effort',
    tiers: ['low', 'medium', 'high', 'xhigh'],
    omitsTemperature: 'when-thinking',
    note: cannotDisableNote('low'),
    family: 'xai-grok',
  });
}

const OPENAI_EFFORT: Omit<ModelReasoningSpec, 'tiers' | 'family' | 'note' | 'source'> = {
  mode: 'openai-effort',
  omitsTemperature: 'when-thinking',
};

function openaiSpec(
  family: string,
  tiers: ConcreteReasoningEffort[],
  note?: string,
): ModelReasoningSpec {
  return registrySpec({
    ...OPENAI_EFFORT,
    family,
    tiers,
    ...(note === undefined ? {} : { note }),
  });
}

// ---------------------------------------------------------------------------
// The registry table. Order is significant: specific versions before generic families.
// ---------------------------------------------------------------------------

const REGISTRY: readonly RegistryEntry[] = [
  // -- Classic non-reasoning models ------------------------------------------------
  {
    protocol: 'openai',
    match: (base) =>
      base.startsWith('gpt-4o') || base.startsWith('gpt-4.1') || base.startsWith('gpt-4-turbo')
        ? nonReasoningSpec('openai-classic')
        : undefined,
  },
  {
    protocol: 'anthropic',
    match: (base) =>
      base.startsWith('claude-3-5-') ||
      base.startsWith('claude-3-opus') ||
      base.startsWith('claude-3-sonnet') ||
      base.startsWith('claude-3-haiku')
        ? nonReasoningSpec('anthropic-classic')
        : undefined,
  },
  {
    protocol: 'anthropic',
    match: (base) =>
      base.startsWith('claude-3-7-')
        ? registrySpec({
            mode: 'anthropic-budget',
            tiers: ['none', 'low', 'medium', 'high'],
            omitsTemperature: 'when-thinking',
            family: 'anthropic-3-7',
            budgetByTier: { ...BUDGET_3_TIER },
          })
        : undefined,
  },
  {
    protocol: 'gemini',
    match: (base) =>
      /^gemini-(?:2\.0|1\.5)(?:$|[-.])/u.test(base)
        ? nonReasoningSpec('gemini-classic')
        : undefined,
  },

  // -- OpenAI ---------------------------------------------------------------------
  {
    protocol: 'openai',
    match: (base) =>
      /^gpt-5\.(?:2|4|5)-pro(?:$|[-.])/u.test(base)
        ? openaiSpec(
            'openai-gpt-5-pro',
            ['medium', 'high', 'xhigh'],
            cannotDisableNote('medium'),
          )
        : undefined,
  },
  {
    protocol: 'openai',
    match: (base) =>
      /^gpt-5\.(?:2|3|4|5)(?:$|[-.])/u.test(base)
        ? openaiSpec('openai-gpt-5', ['none', 'low', 'medium', 'high', 'xhigh'])
        : undefined,
  },
  {
    protocol: 'openai',
    match: (base) =>
      /^gpt-5\.6(?:$|[-.])/u.test(base)
        ? openaiSpec('openai-gpt-5.6', [...OPENAI_TIERS_NO_MINIMAL])
        : undefined,
  },
  {
    protocol: 'openai',
    match: (base) =>
      /^gpt-6-sol(?:$|[-.])/u.test(base)
        ? openaiSpec('openai-gpt-6-sol', [...OPENAI_TIERS_NO_MINIMAL])
        : undefined,
  },
  {
    protocol: 'openai',
    match: (base) =>
      /^gpt-6-luna(?:$|[-.])/u.test(base)
        ? openaiSpec('openai-gpt-6-luna', [...OPENAI_TIERS_NO_MINIMAL])
        : undefined,
  },
  {
    protocol: 'openai',
    match: (base) =>
      /^gpt-6\.1-terra(?:$|[-.])/u.test(base)
        ? openaiSpec('openai-gpt-6.1-terra', [...OPENAI_TIERS_NO_MINIMAL])
        : undefined,
  },
  {
    protocol: 'openai',
    match: (base) =>
      /^gpt-6-astra(?:$|[-.])/u.test(base) ||
      /^gpt-6\.1-sol(?:$|[-.])/u.test(base) ||
      /^gpt-6\.2(?:$|[-.])/u.test(base) ||
      /^gpt-6\.3(?:$|[-.])/u.test(base)
        ? openaiSpec(
            'openai-gpt-6-astra',
            ['low', 'medium', 'high', 'xhigh', 'max'],
            cannotDisableNote('low'),
          )
        : undefined,
  },
  {
    protocol: 'openai',
    match: (base) =>
      /^(?:o1|o3|o4-mini)(?:$|[-.])/u.test(base)
        ? openaiSpec('openai-o-series', ['low', 'medium', 'high'], cannotDisableNote('low'))
        : undefined,
  },

  // -- Anthropic ------------------------------------------------------------------
  {
    protocol: 'anthropic',
    match: matchAnthropic,
  },

  // -- Gemini ---------------------------------------------------------------------
  {
    protocol: 'gemini',
    match: (base) =>
      /^gemini-2\.5-pro(?:$|[-.])/u.test(base)
        ? registrySpec({
            mode: 'gemini-budget',
            tiers: ['minimal', 'low', 'medium', 'high'],
            omitsTemperature: 'when-thinking',
            note: cannotDisableNote('minimal'),
            family: 'gemini-2.5-pro',
            budgetByTier: { minimal: 128, ...BUDGET_3_TIER },
          })
        : undefined,
  },
  {
    protocol: 'gemini',
    match: (base) =>
      /^gemini-2\.5-flash(?:$|[-.])/u.test(base)
        ? registrySpec({
            mode: 'gemini-budget',
            tiers: ['none', 'low', 'medium', 'high'],
            omitsTemperature: 'when-thinking',
            family: 'gemini-2.5-flash',
            budgetByTier: { none: 0, ...BUDGET_3_TIER },
          })
        : undefined,
  },
  {
    protocol: 'gemini',
    match: (base) =>
      /^gemini-3(?:$|[-.])/u.test(base)
        ? registrySpec({
            mode: 'gemini-level',
            tiers: ['minimal', 'low', 'medium', 'high', 'xhigh'],
            omitsTemperature: 'when-thinking',
            note: cannotDisableNote('minimal'),
            family: 'gemini-3',
          })
        : undefined,
  },
  {
    protocol: 'gemini',
    match: (base) =>
      /^gemini-4(?:$|[-.])/u.test(base)
        ? registrySpec({
            mode: 'gemini-level',
            tiers: ['low', 'medium', 'high', 'xhigh'],
            omitsTemperature: 'when-thinking',
            note: cannotDisableNote('low'),
            family: 'gemini-4',
          })
        : undefined,
  },

  // -- OpenAI-compatible families -------------------------------------------------
  {
    protocol: 'openai',
    match: (base) =>
      base.startsWith('deepseek-') && base.includes('v4')
        ? registrySpec({
            mode: 'openai-toggle-effort',
            tiers: ['none', 'low', 'high', 'max'],
            omitsTemperature: 'when-thinking',
            family: 'deepseek',
            toggle: 'thinking-object',
          })
        : undefined,
  },
  {
    protocol: 'openai',
    match: (base) =>
      matchQwen(base)
        ? registrySpec({
            mode: 'openai-toggle-effort',
            tiers: ['none', 'low', 'medium', 'high'],
            omitsTemperature: 'when-thinking',
            family: 'qwen',
            toggle: 'enable-thinking',
          })
        : undefined,
  },
  {
    protocol: 'openai',
    match: (base) =>
      base.startsWith('doubao-seed') || (base.startsWith('doubao-') && base.includes('seed'))
        ? registrySpec({
            mode: 'openai-toggle-effort',
            tiers: ['none', 'low', 'medium', 'high'],
            omitsTemperature: 'when-thinking',
            family: 'doubao',
            toggle: 'thinking-object',
          })
        : undefined,
  },
  {
    protocol: 'openai',
    match: matchGrok,
  },
];

const STRIPPED_PREFIXES = ['models/', 'openai/', 'anthropic/', 'google/', 'gemini/'] as const;

function stripPrefixes(key: string): string {
  let base = key;
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const prefix of STRIPPED_PREFIXES) {
      if (base.startsWith(prefix)) {
        base = base.slice(prefix.length);
        stripped = true;
        break;
      }
    }
  }
  return base;
}

function normalizeKey(modelKey: string): { rawLower: string; base: string } {
  const rawLower = modelKey.trim().toLowerCase();
  let base = stripPrefixes(rawLower);
  // Ignore trailing date/`latest` suffixes so a dated snapshot matches its family.
  base = base.replace(/(?:-latest|-\d{4}-\d{2}-\d{2}|-\d{8})$/u, '');
  return { rawLower, base };
}

const UNKNOWN_MODE: Record<ProviderProtocol, ReasoningWireMode> = {
  openai: 'openai-effort',
  anthropic: 'anthropic-adaptive',
  gemini: 'gemini-level',
};

/** Tiers the unknown-default fallback exposes, trimmed to what each protocol can express. */
const UNKNOWN_TIERS: Record<ProviderProtocol, readonly ConcreteReasoningEffort[]> = {
  openai: ALL_TIERS,
  anthropic: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  gemini: ['minimal', 'low', 'medium', 'high', 'xhigh'],
};

function cloneSpec(spec: ModelReasoningSpec): ModelReasoningSpec {
  return {
    ...spec,
    tiers: [...spec.tiers],
    ...(spec.budgetByTier === undefined ? {} : { budgetByTier: { ...spec.budgetByTier } }),
  };
}

/**
 * Resolve a model's reasoning behaviour from its protocol and wire model key.
 *
 * Matching order: raw `openrouter/...` first, then prefix stripping + suffix stripping, then
 * the protocol-filtered registry table (specific families before generic ones), and finally an
 * unknown default whose tiers are trimmed to what the protocol can express.
 */
export function resolveModelReasoning(input: {
  protocol: ProviderProtocol;
  modelKey: string;
}): ModelReasoningSpec {
  const { rawLower, base } = normalizeKey(input.modelKey);

  if (input.protocol === 'openai' && rawLower.startsWith('openrouter/')) {
    return registrySpec({
      mode: 'openai-effort',
      tiers: [...ALL_TIERS],
      omitsTemperature: 'when-thinking',
      family: 'openrouter',
    });
  }

  for (const entry of REGISTRY) {
    if (entry.protocol !== input.protocol) continue;
    const matched = entry.match(base);
    if (matched !== undefined) return cloneSpec(matched);
  }

  return {
    mode: UNKNOWN_MODE[input.protocol],
    tiers: [...UNKNOWN_TIERS[input.protocol]],
    omitsTemperature: 'when-thinking',
    source: 'unknown-default',
  };
}
