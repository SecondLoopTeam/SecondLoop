// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelView, ProviderView, ReasoningEffort } from '@secondloop/core';
import { ModelLibrary } from './ModelLibrary.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

function provider(): ProviderView {
  return {
    id: 'p1',
    name: '渠道 A',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    hasApiKey: true,
    enabled: true,
    sortOrder: 0,
    source: 'db',
    modelCounts: { llm: 9, image: 0, tts: 0, asr: 0, video: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function model(id: string, effort: string | undefined): ModelView {
  return {
    id,
    providerId: 'p1',
    providerName: '渠道 A',
    modelKey: id,
    displayName: id,
    kind: 'llm',
    protocol: 'openai',
    protocolInherited: true,
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
    defaults: effort === undefined ? {} : { reasoningEffort: effort as ReasoningEffort },
    visionState: 'unknown',
    enabled: true,
    sortOrder: 0,
    source: 'db',
  };
}

describe('ModelLibrary · reasoning chip', () => {
  it('renders all eight Chinese labels and normalizes legacy off to 关闭', async () => {
    const models = [
      model('m-default', undefined),
      model('m-none', 'none'),
      model('m-off', 'off'),
      model('m-minimal', 'minimal'),
      model('m-low', 'low'),
      model('m-medium', 'medium'),
      model('m-high', 'high'),
      model('m-xhigh', 'xhigh'),
      model('m-max', 'max'),
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    act(() =>
      root.render(
        <ModelLibrary
          models={models}
          providers={[provider()]}
          writable
          testState={{}}
          onAdd={() => undefined}
          onEdit={() => undefined}
          onToggle={() => undefined}
          onDelete={() => undefined}
          onTest={() => undefined}
          onPull={() => undefined}
        />,
      ),
    );

    const chip = (id: string): { label: string; tier: string | null } => {
      const row = Array.from(container.querySelectorAll('div')).find((element) => {
        const code = element.querySelector('code');
        return code?.textContent === id && element.querySelector('[data-model-reasoning]') !== null;
      });
      const element = row?.querySelector('[data-model-reasoning]');
      if (element === undefined || element === null) throw new Error(`chip not found: ${id}`);
      return {
        label: element.textContent?.trim() ?? '',
        tier: element.getAttribute('data-model-reasoning'),
      };
    };

    expect(chip('m-default')).toEqual({ label: '思考: 模型默认', tier: 'default' });
    expect(chip('m-none')).toEqual({ label: '思考: 关闭', tier: 'none' });
    expect(chip('m-off')).toEqual({ label: '思考: 关闭', tier: 'none' });
    expect(chip('m-minimal')).toEqual({ label: '思考: 极低', tier: 'minimal' });
    expect(chip('m-low')).toEqual({ label: '思考: 低', tier: 'low' });
    expect(chip('m-medium')).toEqual({ label: '思考: 中', tier: 'medium' });
    expect(chip('m-high')).toEqual({ label: '思考: 高', tier: 'high' });
    expect(chip('m-xhigh')).toEqual({ label: '思考: 超高', tier: 'xhigh' });
    expect(chip('m-max')).toEqual({ label: '思考: 极限', tier: 'max' });
  });
});
