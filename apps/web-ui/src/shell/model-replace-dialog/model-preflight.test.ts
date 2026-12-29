import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type {
  GraphIR,
  ModelPreflightAffectedStep,
  ModelView,
  ModelsResponse,
  PreflightReport,
  ProviderView,
  SkillSummary,
  StepModelSource,
  StepNode,
} from '@secondloop/core';
import {
  buildRunModelPreflightInput,
  mergeModelPreflightFailure,
  planModelReplacements,
} from './model-preflight.js';
import type { RunModelPreflightSource } from './model-preflight.js';

function caps(over: Partial<ModelView['capabilities']> = {}): ModelView['capabilities'] {
  return {
    vision: 'unknown',
    toolCall: true,
    reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
    contextWindow: 128_000,
    inputModalities: ['text'],
    outputModalities: ['text'],
    ...over,
  };
}

function model(over: Partial<ModelsResponse['models'][number]> = {}) {
  return {
    id: 'm1',
    providerId: 'p1',
    providerName: 'Anthropic 官方',
    modelKey: 'claude-sonnet',
    displayName: 'Claude Sonnet',
    kind: 'llm' as const,
    protocol: 'anthropic' as const,
    protocolInherited: true,
    capabilities: caps(),
    defaults: {},
    visionState: 'true' as const,
    enabled: true,
    sortOrder: 0,
    source: 'db' as const,
    ...over,
  };
}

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
    modelCounts: { llm: 1, image: 1, tts: 0, asr: 0, video: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function skill(over: Partial<SkillSummary> = {}): SkillSummary {
  return {
    uri: 'skill://browser-agent',
    name: 'browser-agent',
    description: '浏览器与配图',
    role: 'business',
    allowedTools: ['browser_screenshot', 'generate_image'],
    executionTier: 'agentic',
    inputs: [],
    outputs: [],
    configSchema: [],
    ...over,
  };
}

function step(over: Partial<StepNode> = {}): StepNode {
  return {
    id: 's1',
    nodeType: 'step',
    label: '抓取网页并配图',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'browser-agent', skillVersion: '1' },
    inputs: [],
    outputs: [],
    config: {},
    ...over,
  } as StepNode;
}

function graph(nodes: GraphIR['nodes'] = [step()]): GraphIR {
  return { graphId: 'g1', version: 1, blackboardSchemaVersion: 1, nodes, edges: [] };
}

function alternative(
  kind: 'llm' | 'image',
  modelId: string,
  displayName: string,
): ModelPreflightAffectedStep['alternatives'][number] {
  return {
    modelId,
    modelKey: modelId,
    displayName,
    providerId: 'p1',
    providerName: 'Anthropic 官方',
    protocol: kind === 'llm' ? 'anthropic' : 'openai',
    kind,
  };
}

function affected(
  over: Partial<ModelPreflightAffectedStep> & Pick<ModelPreflightAffectedStep, 'stepId' | 'slot'>,
): ModelPreflightAffectedStep {
  return {
    stepLabel: '抓取网页并配图',
    modelId: 'dead',
    modelKey: 'dead-key',
    displayName: 'Dead Model',
    status: 'missing',
    reason: '模型不存在或已被删除',
    alternatives: [],
    ...over,
  };
}

describe('buildRunModelPreflightInput', () => {
  it('projects readiness + defaults and derives image/vision step ids from skill grants', () => {
    const source: RunModelPreflightSource = {
      models: [
        model({
          readiness: { ref: 'm1', ok: true },
        }),
        model({
          id: 'img1',
          modelKey: 'gpt-image-1',
          displayName: 'GPT-Image-1',
          kind: 'image',
          capabilities: caps({ outputModalities: ['image'] }),
          readiness: { ref: 'img1', ok: false, reason: 'disabled', message: '已停用' },
        }),
      ],
      providers: [provider(), provider({ id: 'p2', name: '停用渠道', enabled: false })],
      defaults: { llmModelId: 'm1', imageModelId: 'img1' },
    };
    const result = buildRunModelPreflightInput({
      source,
      graph: graph(),
      skills: [skill()],
    });

    expect(result.modelCatalog.defaults).toEqual({ llm: 'm1', image: 'img1' });
    expect(result.modelCatalog.models).toHaveLength(2);
    expect(result.modelCatalog.models[0]).toMatchObject({
      modelId: 'm1',
      providerEnabled: true,
      visionState: 'true',
    });
    expect(result.modelCatalog.models[1]).toMatchObject({
      modelId: 'img1',
      providerId: 'p1',
      providerEnabled: true,
    });
    expect(result.modelCatalog.imageStepIds).toEqual(['s1']);
    expect(result.modelCatalog.visionStepIds).toEqual(['s1']);
    expect(result.modelReadySet).toEqual([
      { ref: 'm1', ok: true },
      { ref: 'img1', ok: false, reason: 'disabled', message: '已停用' },
    ]);
  });

  it('reads a private variant frontmatter for image/vision step ids (variant adds and drops grants)', () => {
    const addsGrants = step({
      id: 's1',
      skillRef: {
        skillId: 'xhs',
        skillVersion: '1',
        variant: {
          baseSkillId: 'xhs',
          baseSkillVersion: '1',
          variantId: 'v-add',
          skillMarkdown: ['---', 'allowedTools:', '  - generate_image', '  - browser_screenshot', '---', 'body'].join('\n'),
          inputs: [],
          outputs: [],
        },
      },
    });
    const dropsGrants = step({
      id: 's2',
      label: '只抓文字',
      skillRef: {
        skillId: 'xhs',
        skillVersion: '1',
        variant: {
          baseSkillId: 'xhs',
          baseSkillVersion: '1',
          variantId: 'v-drop',
          skillMarkdown: ['---', 'allowedTools: [browser_goto]', '---', 'body'].join('\n'),
          inputs: [],
          outputs: [],
        },
      },
    });

    const result = buildRunModelPreflightInput({
      source: {
        models: [model()],
        providers: [],
        defaults: { llmModelId: 'm1' },
      },
      graph: graph([addsGrants, dropsGrants]),
      skills: [skill({ name: 'xhs', allowedTools: ['generate_image', 'browser_screenshot'] })],
    });

    expect(result.modelCatalog.imageStepIds).toEqual(['s1']);
    expect(result.modelCatalog.visionStepIds).toEqual(['s1']);
  });

  it('handles a cleared image default and no skill-derived hints', () => {
    const result = buildRunModelPreflightInput({
      source: {
        models: [model()],
        providers: [],
        defaults: { llmModelId: 'm1', imageModelId: null },
      },
      graph: graph([step({ skillRef: undefined })]),
      skills: [],
    });
    expect(result.modelCatalog.defaults).toEqual({ llm: 'm1' });
    expect(result.modelCatalog.imageStepIds).toBeUndefined();
    expect(result.modelCatalog.visionStepIds).toBeUndefined();
    expect(result.modelReadySet).toEqual([]);
  });
});

describe('planModelReplacements — this-run overrides vs save-as-default', () => {
  const steps = [
    affected({
      stepId: 's1',
      slot: 'llm',
      alternatives: [
        alternative('llm', 'alt-llm', 'Claude Sonnet 4.5'),
        alternative('llm', 'alt-llm-2', 'GPT-4o'),
      ],
    }),
    affected({
      stepId: 's1',
      slot: 'image',
      alternatives: [alternative('image', 'alt-image', 'GPT-Image-1')],
    }),
  ];

  it('unchecked turns choices into modelOverrides and leaves the draft untouched', () => {
    const plan = planModelReplacements({
      graph: graph(),
      steps,
      selectedModelIds: { 's1:llm': 'alt-llm-2' },
      saveAsDefault: false,
    });
    expect(plan.ok).toBe(true);
    expect(plan.mutations).toEqual([]);
    expect(plan.overrides).toEqual({
      s1: { llmModelId: 'alt-llm-2', imageModelId: 'alt-image' },
    });
  });

  it('checked emits one undoable updateStep per step and clears overrides', () => {
    const existingStep = step({
      models: {
        llm: { modelId: 'old-llm', source: 'agent_recommended' as StepModelSource, reasoningEffort: 'high' },
        image: { modelId: 'old-image', source: 'agent_recommended' as StepModelSource },
      },
    });
    const plan = planModelReplacements({
      graph: graph([existingStep]),
      steps,
      selectedModelIds: { 's1:llm': 'alt-llm' },
      saveAsDefault: true,
    });
    expect(plan.ok).toBe(true);
    expect(plan.overrides).toEqual({});
    expect(plan.mutations).toEqual([
      {
        kind: 'updateStep',
        nodeId: 's1',
        patch: {
          models: {
            llm: {
              modelId: 'alt-llm',
              source: 'user_selected',
              reasoningEffort: 'high',
            },
            image: { modelId: 'alt-image', source: 'user_selected' },
          },
        },
      },
    ]);
  });

  it('rejects a missing or unlisted alternative instead of silently using one', () => {
    const plan = planModelReplacements({
      graph: graph(),
      steps,
      selectedModelIds: { 's1:llm': 'not-in-alternatives' },
      saveAsDefault: false,
    });
    expect(plan.ok).toBe(false);
    expect(plan.message).toContain('所选模型不可用');
    expect(plan.overrides).toEqual({});
  });
});

describe('mergeModelPreflightFailure — server 409 details re-open the same dialog', () => {
  it('replaces stale model blocks and preserves non-model findings', () => {
    const typeBlock = {
      id: 'block:type:1',
      severity: 'block' as const,
      category: 'type' as const,
      title: '连线内容格式不匹配',
      message: '类型不匹配',
    };
    const oldReport: PreflightReport = {
      blocks: [
        typeBlock,
        {
          id: 'block:model:preflight:llm',
          severity: 'block',
          category: 'model',
          title: '步骤模型不可用',
          message: '旧模型问题',
          affectedSteps: [affected({
            stepId: 'old-step',
            slot: 'llm',
            alternatives: [alternative('llm', 'old-alt', '旧替代')],
          })],
          alternatives: [alternative('llm', 'old-alt', '旧替代')],
        },
      ],
      suggestions: [
        {
          id: 'suggest:model:vision:old-step',
          severity: 'suggest',
          category: 'model',
          title: '模型可能不支持看图',
          message: '提醒',
        },
      ],
      blockedEdgeIds: ['e1'],
    };
    const serverStep = affected({
      stepId: 's9',
      stepLabel: '服务端发现步骤',
      slot: 'llm',
      reason: '服务端校验：模型已停用',
      alternatives: [alternative('llm', 'new-alt', '新替代')],
    });

    const merged = mergeModelPreflightFailure(oldReport, [serverStep]);
    expect(merged.blockedEdgeIds).toEqual(['e1']);
    expect(merged.blocks).toHaveLength(2);
    expect(merged.blocks[0]).toEqual(typeBlock);
    expect(merged.blocks[1]).toMatchObject({
      id: 'block:model:preflight:llm',
      severity: 'block',
      category: 'model',
      affectedSteps: [serverStep],
      alternatives: [alternative('llm', 'new-alt', '新替代')],
    });
    expect(merged.blocks[1]?.message).toContain('服务端校验：模型已停用');
    expect(merged.suggestions).toHaveLength(1);
  });

  it('builds a report from scratch when the dialog was not previously open', () => {
    const merged = mergeModelPreflightFailure(null, [
      affected({
        stepId: 's-image',
        slot: 'image',
        alternatives: [alternative('image', 'alt-image', 'GPT-Image-1')],
      }),
    ]);
    expect(merged.blocks).toHaveLength(1);
    expect(merged.blocks[0]?.id).toBe('block:model:preflight:image');
    expect(merged.blocks[0]?.affectedSteps).toHaveLength(1);
    expect(merged.suggestions).toEqual([]);
  });
});

describe('S3A numbered marker contrast', () => {
  function tokenBlock(css: string, selector: string): string {
    const start = css.indexOf(`${selector} {`);
    const end = css.indexOf('\n}', start);
    return css.slice(start, end);
  }
  function token(block: string, name: string): string {
    const match = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`, 'u').exec(block);
    if (match === null) throw new Error(`missing ${name}`);
    return match[1] ?? '';
  }
  function channel(value: number): number {
    const n = value / 255;
    return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  }
  function luminance(hex: string): number {
    const value = Number.parseInt(hex.slice(1), 16);
    return (
      0.2126 * channel((value >> 16) & 255) +
      0.7152 * channel((value >> 8) & 255) +
      0.0722 * channel(value & 255)
    );
  }
  function contrast(a: string, b: string): number {
    const [hi, lo] = luminance(a) > luminance(b) ? [luminance(a), luminance(b)] : [luminance(b), luminance(a)];
    return (hi + 0.05) / (lo + 0.05);
  }

  it('keeps the numbered circle at >=4.5:1 in both themes', () => {
    const css = readFileSync(new URL('../../theme.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    for (const selector of [':root', '.dark']) {
      const block = tokenBlock(css, selector);
      expect(contrast('#ffffff', token(block, '--sl-accent-solid'))).toBeGreaterThanOrEqual(4.5);
    }
    const section = readFileSync(
      new URL('./ModelReplaceSection.tsx', import.meta.url),
      'utf8',
    ).replace(/\r\n/g, '\n');
    const markerIndex = section.indexOf('data-model-replace-index');
    expect(markerIndex).toBeGreaterThanOrEqual(0);
    const markerBlock = section.slice(markerIndex, markerIndex + 400);
    expect(markerBlock).toContain('bg-accent-solid');
    expect(markerBlock).toContain('text-white');
  });
});
