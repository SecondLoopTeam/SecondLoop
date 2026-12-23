import { describe, expect, it } from 'vitest';
import { describeModelCatalog } from './describe-model-catalog.js';
import type { ModelDescriptor, ModelTarget } from './types.js';

function target(overrides: Partial<ModelTarget> = {}): ModelTarget {
  return {
    modelId: 'm1',
    providerId: 'p1',
    providerName: 'OpenAI 官方',
    modelKey: 'gpt-4o',
    displayName: 'GPT-4o',
    kind: 'llm',
    protocol: 'openai',
    capabilities: {
      vision: 'true',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
      contextWindow: 128000,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
    },
    defaults: { reasoningEffort: 'high' },
    enabled: true,
    ...overrides,
  };
}

function descriptor(overrides: Partial<ModelDescriptor> = {}): ModelDescriptor {
  const base = target();
  return {
    modelId: base.modelId,
    displayName: base.displayName,
    modelKey: base.modelKey,
    kind: base.kind,
    providerName: base.providerName,
    protocol: base.protocol,
    capabilities: base.capabilities,
    source: 'db',
    ...overrides,
  };
}

describe('describeModelCatalog', () => {
  it('includes the display name, wire name, kind, channel and capability summary', () => {
    const text = describeModelCatalog([target()]);
    expect(text).toContain('GPT-4o');
    expect(text).toContain('gpt-4o');
    expect(text).toContain('语言模型');
    expect(text).toContain('OpenAI 官方');
    expect(text).toContain('128000');
    expect(text).toContain('关闭/低/中/高');
  });

  it('renders all seven tier labels and a clear message for non-reasoning models', () => {
    const full = target({
      capabilities: {
        ...target().capabilities,
        reasoning: {
          supported: true,
          tiers: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        },
      },
    });
    const text = describeModelCatalog([full]);
    expect(text).toContain('关闭/极低/低/中/高/超高/极限');

    const noReasoning = target({
      capabilities: {
        ...target().capabilities,
        reasoning: { supported: false, tiers: [] },
      },
    });
    expect(describeModelCatalog([noReasoning])).toContain('无思考档位');
  });

  it('renders a default marker only for the default model', () => {
    const a = target({ modelId: 'm1', displayName: 'A' });
    const b = target({ modelId: 'm2', displayName: 'B', modelKey: 'gpt-4o-mini' });
    const text = describeModelCatalog([a, b], { llmModelId: 'm1' });
    const aLine = text.split('\n').find((line) => line.includes('A（wire 名'))!;
    const bLine = text.split('\n').find((line) => line.includes('B（wire 名'))!;
    expect(aLine).toContain('（默认）');
    expect(bLine).not.toContain('（默认）');
  });

  it('includes the purpose note when present', () => {
    const text = describeModelCatalog([descriptor({ purposeNote: '速度快成本低，适合整理' })]);
    expect(text).toContain('速度快成本低，适合整理');
  });

  it('renders a placeholder for an empty catalog', () => {
    expect(describeModelCatalog([])).toContain('当前没有可用模型');
  });

  it('never leaks credentials or endpoints', () => {
    const text = describeModelCatalog([
      descriptor({ purposeNote: '用于复杂网页操作' }),
      target({ modelId: 'm2', kind: 'image', displayName: '画图', modelKey: 'dall-e-3' }),
    ]);
    expect(text).not.toContain('apiKey');
    expect(text).not.toContain('baseUrl');
    expect(text.toLowerCase()).not.toContain('http');
  });

  it('accepts a ModelDescriptor projection too', () => {
    const descriptor: ModelDescriptor = {
      modelId: 'm9',
      displayName: 'Claude',
      modelKey: 'claude-sonnet-4-5',
      kind: 'llm',
      providerName: 'Anthropic 官方',
      protocol: 'anthropic',
      purposeNote: '推理强',
      capabilities: target().capabilities,
      source: 'db',
    };
    const text = describeModelCatalog([descriptor]);
    expect(text).toContain('Claude');
    expect(text).toContain('推理强');
    expect(text).not.toContain('apiKey');
    expect(text).not.toContain('baseUrl');
    expect(text.toLowerCase()).not.toContain('http');
  });
});
