import { describe, expect, it } from 'vitest';
import type { GraphIR, ModelView, ProviderView, SkillSummary, StepNode } from '@secondloop/core';
import {
  buildModelCatalog,
  buildStepModelBadges,
  effectiveAllowedTools,
  effectiveLlmEntry,
  legacyModelName,
  legacyModelVisible,
  modelAcceptsImages,
  modelContextLabel,
  modelLacksVision,
  stepConfig,
  stepDependsOnVision,
  stepImageToolState,
  stepIsBuiltinTransform,
  stepModelBadge,
  stepUsesImageTool,
  variantAllowedTools,
} from './catalog.js';

/**
 * The pure rules behind 「使用模型」 and the canvas badge: which models a select may offer, when
 * a slot exists at all, and when the card prints a name. None of this needs a DOM, so a broken
 * rule fails here before it can reach a screenshot.
 */

function provider(over: Partial<ProviderView> = {}): ProviderView {
  return {
    id: 'p1',
    name: 'Anthropic 官方',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    hasApiKey: true,
    enabled: true,
    sortOrder: 0,
    source: 'db',
    modelCounts: { llm: 1, image: 0, tts: 0, asr: 0, video: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function model(over: Partial<ModelView> = {}): ModelView {
  return {
    id: 'm1',
    providerId: 'p1',
    providerName: 'Anthropic 官方',
    modelKey: 'claude-sonnet-4-5',
    displayName: 'Claude Sonnet 4.5',
    kind: 'llm',
    protocol: 'anthropic',
    protocolInherited: true,
    capabilities: {
      vision: 'true',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
      contextWindow: 200_000,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
    },
    defaults: { reasoningEffort: 'medium' },
    purposeNote: '擅长网页视觉理解与精细文案改写',
    visionState: 'true',
    enabled: true,
    sortOrder: 0,
    source: 'db',
    ...over,
  };
}

function step(over: Partial<StepNode> = {}): StepNode {
  return {
    id: 'step-1',
    nodeType: 'step',
    label: '生成图文并配封面图',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'browser-agent', skillVersion: '1' },
    inputs: [],
    outputs: [],
    config: {},
    ...over,
  } as StepNode;
}

function skill(over: Partial<SkillSummary> = {}): SkillSummary {
  return {
    uri: 'skill://browser-agent',
    name: 'browser-agent',
    description: '浏览器智能体',
    role: 'business',
    allowedTools: ['browser_goto', 'browser_screenshot'],
    executionTier: 'agentic',
    inputs: [],
    outputs: [],
    configSchema: [],
    ...over,
  };
}

const catalog = buildModelCatalog(
  [
    model(),
    model({
      id: 'm2',
      providerId: 'p2',
      providerName: 'OneAPI 团队中转',
      modelKey: 'deepseek-r1',
      displayName: 'DeepSeek R1',
      capabilities: {
        vision: 'false',
        toolCall: true,
        reasoning: { supported: true, tiers: ['low', 'medium', 'high'] },
        contextWindow: 128_000,
        inputModalities: ['text'],
        outputModalities: ['text'],
      },
      purposeNote: undefined,
      visionState: 'false',
      sortOrder: 1,
    }),
    model({ id: 'm3', modelKey: 'retired', displayName: '已停用模型', enabled: false }),
    model({
      id: 'img1',
      modelKey: 'gpt-image-1',
      displayName: 'GPT-Image-1',
      kind: 'image',
      capabilities: {
        vision: 'unknown',
        toolCall: false,
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: ['image'],
      },
      purposeNote: '画封面图',
      visionState: 'unknown',
    }),
  ],
  [provider({ id: 'p2', name: 'OneAPI 团队中转', sortOrder: 1 }), provider()],
  { llmModelId: 'm1', imageModelId: 'img1' },
);

describe('model catalogue projection', () => {
  it('groups only enabled models, in the settings centre’s channel order', () => {
    expect(catalog.groups.map((group) => group.providerName)).toEqual([
      'Anthropic 官方',
      'OneAPI 团队中转',
    ]);
    const ids = catalog.groups.flatMap((group) => group.models.map((entry) => entry.modelId));
    expect(ids).toContain('m1');
    expect(ids).toContain('m2');
    expect(ids).not.toContain('m3');
  });

  it('keeps every model in `byId` so a step pinned to a disabled model still names it', () => {
    expect(catalog.byId.m3?.displayName).toBe('已停用模型');
  });

  it('resolves a legacy wire name through `byKey`', () => {
    expect(catalog.byKey['claude-sonnet-4-5']?.modelId).toBe('m1');
    expect(catalog.byKey['gpt-image-1']?.modelId).toBe('img1');
    expect(catalog.byKey['never-existed']).toBeUndefined();
  });

  it('projects the resolved protocol so reasoning specs can be resolved from the entry', () => {
    expect(catalog.byId.m1?.protocol).toBe('anthropic');
    expect(catalog.byId.m2?.protocol).toBe('anthropic');
  });

  it('reads capability chips from the entry, not from the model-centre view', () => {
    expect(modelAcceptsImages(catalog.byId.m1!)).toBe(true);
    expect(modelAcceptsImages(catalog.byId.m2!)).toBe(false);
    expect(modelContextLabel(catalog.byId.m2!)).toBe('128K');
    expect(catalog.byId.m1?.purposeNote).toBe('擅长网页视觉理解与精细文案改写');
  });
});

describe('vision verdict reading', () => {
  it('treats either record of "cannot see images" as a negative', () => {
    expect(modelLacksVision(catalog.byId.m2!)).toBe(true);
    expect(modelLacksVision({ ...catalog.byId.m1!, visionState: 'false' })).toBe(true);
    expect(
      modelLacksVision({ ...catalog.byId.m1!, visionState: 'unknown', capabilitiesVision: 'false' }),
    ).toBe(true);
  });

  it('never reads `unknown` as a negative', () => {
    expect(modelLacksVision(catalog.byId.img1!)).toBe(false);
    expect(modelLacksVision(undefined)).toBe(false);
  });
});

describe('slot visibility', () => {
  it('hides the whole section for a deterministic transform', () => {
    const transform = step({
      kind: 'light',
      lightSpec: { mode: 'builtin_transform', transformOp: 'format_transform' },
    });
    expect(stepIsBuiltinTransform(transform)).toBe(true);
    expect(stepIsBuiltinTransform(step({ kind: 'light', lightSpec: { mode: 'inline_prompt' } }))).toBe(
      false,
    );
  });

  it('shows the image slot only for a skill granted `generate_image`', () => {
    expect(stepUsesImageTool(step(), skill({ allowedTools: ['browser_goto', 'generate_image'] }))).toBe(
      true,
    );
    expect(stepUsesImageTool(step(), skill())).toBe(false);
    // Without a skill list there is nothing to read: `unknown`, never "no".
    expect(stepImageToolState(step(), undefined)).toBe('unknown');
    expect(stepUsesImageTool(step(), undefined)).toBe(false);
    expect(stepUsesImageTool(step({ kind: 'light' }), skill({ allowedTools: ['generate_image'] }))).toBe(
      false,
    );
  });

  it('flags the steps whose work depends on looking at screenshots', () => {
    expect(stepDependsOnVision(step(), skill())).toBe(true);
    // The browser agent's loop is screenshot-driven even when its tool list is terse.
    expect(
      stepDependsOnVision(
        step({ skillRef: { skillId: 'browser-agent', skillVersion: '1' } }),
        skill({ name: 'browser-agent', allowedTools: [] }),
      ),
    ).toBe(true);
    expect(
      stepDependsOnVision(
        step({ skillRef: { skillId: 'xhs', skillVersion: '1' } }),
        skill({ name: 'xhs', allowedTools: ['browser_extract'] }),
      ),
    ).toBe(false);
  });

  it('resolves the legacy `config.model` only where it could ever have been read', () => {
    const fastWithLegacy = step({ executionTier: 'fast', config: { model: 'gpt-4.1' } });
    expect(legacyModelName(fastWithLegacy)).toBe('gpt-4.1');
    expect(legacyModelVisible(fastWithLegacy)).toBe(true);
    // An agentic step's leftover value is dead jsonb: offering to "switch it" would be noise.
    expect(legacyModelVisible(step({ config: { model: 'gpt-4.1' } }))).toBe(false);
    // A pinned slot already wins over the legacy field.
    expect(
      legacyModelVisible({
        ...fastWithLegacy,
        models: { llm: { modelId: 'm1', source: 'user_selected' } },
      }),
    ).toBe(false);
    expect(legacyModelName(step({ config: { model: '   ' } }))).toBeUndefined();
  });

  it('resolves the effective language model as the pin, else the workspace default', () => {
    expect(
      effectiveLlmEntry(step({ models: { llm: { modelId: 'm2', source: 'user_selected' } } }), catalog)
        ?.modelId,
    ).toBe('m2');
    expect(effectiveLlmEntry(step(), catalog)?.modelId).toBe('m1');
    expect(effectiveLlmEntry(step(), null)).toBeUndefined();
  });
});

describe('canvas badge composition', () => {
  it('draws nothing for a step that follows the default', () => {
    expect(stepModelBadge(step(), catalog)).toBeUndefined();
    expect(stepModelBadge(step({ models: { llm: { source: 'default' } } }), catalog)).toBeUndefined();
  });

  it('names the pinned model with its source', () => {
    expect(
      stepModelBadge(step({ models: { llm: { modelId: 'm1', source: 'user_selected' } } }), catalog),
    ).toEqual({ label: 'Claude Sonnet 4.5', source: 'user_selected' });
    expect(
      stepModelBadge(
        step({ models: { llm: { modelId: 'm1', source: 'agent_recommended' } } }),
        catalog,
      )?.source,
    ).toBe('agent_recommended');
  });

  it('marks a step that also generates images', () => {
    expect(
      stepModelBadge(
        step({
          models: {
            llm: { modelId: 'm2', source: 'user_selected' },
            image: { modelId: 'img1', source: 'user_selected' },
          },
        }),
        catalog,
      ),
    ).toEqual({ label: 'DeepSeek R1 · +生图', source: 'user_selected' });
  });

  it('never badges a deterministic transform', () => {
    const transform = step({
      kind: 'light',
      lightSpec: { mode: 'builtin_transform' },
      models: { llm: { modelId: 'm1', source: 'user_selected' } },
    });
    expect(stepModelBadge(transform, catalog)).toBeUndefined();
  });

  it('builds the canvas map from the graph and yields none without a catalogue', () => {
    const graph = {
      graphId: 'g-1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        step({ models: { llm: { modelId: 'm1', source: 'user_selected' } } }),
        step({ id: 'step-2', executionTier: 'fast' }),
      ],
      edges: [],
    } as GraphIR;
    expect(buildStepModelBadges(graph, catalog)).toEqual({
      'step-1': { label: 'Claude Sonnet 4.5', source: 'user_selected' },
    });
    expect(buildStepModelBadges(graph, null)).toEqual({});
    expect(buildStepModelBadges(null, catalog)).toEqual({});
  });
});
function variantStep(markdown: string): StepNode {
  return step({
    skillRef: {
      skillId: 'browser-agent',
      skillVersion: '1',
      variant: {
        baseSkillId: 'browser-agent',
        baseSkillVersion: '1',
        variantId: 'v1',
        skillMarkdown: markdown,
        inputs: [],
        outputs: [],
      },
    },
  });
}

/**
 * 3A: a draft-private variant carries its own SKILL.md, and its `allowedTools` is what the
 * runtime filters against. Judging the step by the public skill's list would hide the image
 * slot of a variant that added `generate_image`, or show one the variant dropped.
 */
describe('variant allowedTools (effective grants)', () => {
  it('reads a block sequence from the variant frontmatter', () => {
    const markdown = [
      '---',
      'name: browser-agent',
      'allowedTools:',
      '  - browser_goto',
      '  - generate_image',
      '---',
      '# 正文',
    ].join('\n');
    expect(variantAllowedTools(markdown)).toEqual(['browser_goto', 'generate_image']);
    expect(stepImageToolState(variantStep(markdown), skill())).toBe('used');
  });

  it('reads a flow sequence from the variant frontmatter', () => {
    const markdown = ['---', 'name: browser-agent', 'allowedTools: [browser_goto, generate_image]', '---', 'body'].join('\n');
    expect(variantAllowedTools(markdown)).toEqual(['browser_goto', 'generate_image']);
    expect(stepImageToolState(variantStep(markdown), skill())).toBe('used');
  });

  it('returns undefined (not "no tools") when the variant declares no allowedTools', () => {
    const markdown = ['---', 'name: browser-agent', 'description: 只改了文案', '---', 'body'].join('\n');
    expect(variantAllowedTools(markdown)).toBeUndefined();
    // Falls back to the base skill, which has no generate_image here.
    expect(effectiveAllowedTools(variantStep(markdown), skill())).toEqual([
      'browser_goto',
      'browser_screenshot',
    ]);
    expect(stepImageToolState(variantStep(markdown), skill())).toBe('unused');
  });

  it('lets the variant drop a base skill’s generate_image grant', () => {
    const markdown = ['---', 'allowedTools:', '  - browser_goto', '---', 'body'].join('\n');
    const baseWithImage = skill({ allowedTools: ['browser_goto', 'generate_image'] });
    expect(stepImageToolState(variantStep(markdown), baseWithImage)).toBe('unused');
  });

  it('falls back to the base skill when the variant frontmatter cannot be read', () => {
    const baseWithImage = skill({ allowedTools: ['browser_goto', 'generate_image'] });
    // No closing delimiter.
    const unterminated = ['---', 'allowedTools: [generate_image]', 'body'].join('\n');
    expect(variantAllowedTools(unterminated)).toBeUndefined();
    expect(stepImageToolState(variantStep(unterminated), baseWithImage)).toBe('used');
    // A bare scalar where only a sequence is valid.
    const scalar = ['---', 'allowedTools: generate_image', '---', 'body'].join('\n');
    expect(variantAllowedTools(scalar)).toBeUndefined();
    expect(stepImageToolState(variantStep(scalar), baseWithImage)).toBe('used');
    // No frontmatter at all.
    expect(variantAllowedTools('# just a body')).toBeUndefined();
  });

  it('ignores a nested allowedTools key under another mapping', () => {
    const markdown = [
      '---',
      'config:',
      '  allowedTools:',
      '    - generate_image',
      '---',
      'body',
    ].join('\n');
    expect(variantAllowedTools(markdown)).toBeUndefined();
  });

  it('reads the variant grants for the vision hint too', () => {
    const markdown = ['---', 'allowedTools:', '  - browser_screenshot', '---', 'body'].join('\n');
    const textSkill = skill({ name: 'xhs', allowedTools: [] });
    const xhsVariant = step({
      skillRef: {
        skillId: 'xhs',
        skillVersion: '1',
        variant: {
          baseSkillId: 'xhs',
          baseSkillVersion: '1',
          variantId: 'v1',
          skillMarkdown: markdown,
          inputs: [],
          outputs: [],
        },
      },
    });
    expect(stepDependsOnVision(xhsVariant, textSkill)).toBe(true);
  });
});

/**
 * R2 P0: the drawer white-screened on a step whose jsonb `config` was missing, because the
 * legacy-key check called `hasOwnProperty` on `undefined`. Every reader of `config` goes
 * through `stepConfig`, so a missing/null/non-object value reads as "no config".
 */
describe('stepConfig null safety', () => {
  it('reads a missing, null or non-object config as an empty record', () => {
    const noConfig = { ...step() } as Record<string, unknown>;
    delete noConfig['config'];
    expect(stepConfig(noConfig as unknown as StepNode)).toEqual({});
    expect(stepConfig({ ...step(), config: null } as unknown as StepNode)).toEqual({});
    expect(stepConfig({ ...step(), config: 'oops' } as unknown as StepNode)).toEqual({});
    expect(stepConfig(step({ config: { tone: '温柔' } }))).toEqual({ tone: '温柔' });
  });

  it('never throws when reading the legacy model name off a missing config', () => {
    const noConfig = { ...step(), executionTier: 'fast' } as Record<string, unknown>;
    delete noConfig['config'];
    const node = noConfig as unknown as StepNode;
    expect(legacyModelName(node)).toBeUndefined();
    expect(legacyModelVisible(node)).toBe(false);
  });
});
