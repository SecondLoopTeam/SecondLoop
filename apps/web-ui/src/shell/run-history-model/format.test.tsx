import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RunStepModelSnapshot, StepModelSnapshot } from '@secondloop/core';
import { formatStepModelUsage } from './format.js';
import { RunStepModelUsage } from './RunStepModelUsage.js';

function slot(over: Partial<StepModelSnapshot> = {}): StepModelSnapshot {
  return {
    modelId: 'm1',
    modelKey: 'gpt-4.1',
    displayName: 'GPT-4.1',
    providerId: 'p1',
    providerName: 'OpenAI 官方',
    protocol: 'openai',
    reasoningEffort: 'high',
    temperature: 0.7,
    capabilitiesFingerprint: 'fp',
    ...over,
  };
}

describe('run step model snapshot display', () => {
  it('shows provider · displayName and the thinking tier from llm snapshot', () => {
    const snapshot: RunStepModelSnapshot = { llm: slot() };
    expect(formatStepModelUsage(snapshot)).toBe('本次使用：OpenAI 官方 · GPT-4.1（高）');
  });

  it('lists the image slot on the same line when present', () => {
    const snapshot: RunStepModelSnapshot = {
      llm: slot(),
      image: slot({
        modelId: 'img1',
        modelKey: 'gpt-image-1',
        displayName: 'GPT-Image-1',
        providerName: 'OpenAI 官方',
        reasoningEffort: undefined,
      }),
    };
    expect(formatStepModelUsage(snapshot)).toBe(
      '本次使用：OpenAI 官方 · GPT-4.1（高） · 生图模型：OpenAI 官方 · GPT-Image-1',
    );
  });

  it('falls back to — for old runs without a snapshot', () => {
    expect(formatStepModelUsage(null)).toBe('本次使用：—');
    expect(formatStepModelUsage(undefined)).toBe('本次使用：—');
    expect(formatStepModelUsage({})).toBe('本次使用：—');
  });

  it('never reads credential fields even if an extra field rides along', () => {
    const leaked = ['sk', 'leak', '42'].join('-');
    const tainted = {
      ...slot(),
      apiKey: leaked,
      baseUrl: 'https://private-relay.example/v1',
    } as unknown as StepModelSnapshot;
    const text = formatStepModelUsage({ llm: tainted });
    expect(text).toBe('本次使用：OpenAI 官方 · GPT-4.1（高）');
    expect(text).not.toContain(leaked);
    expect(text).not.toContain('private-relay');
  });

  it('renders all eight Chinese reasoning labels and legacy off as 关闭', () => {
    const cases: Array<[string, string]> = [
      ['default', '模型默认'],
      ['none', '关闭'],
      ['off', '关闭'],
      ['minimal', '极低'],
      ['low', '低'],
      ['medium', '中'],
      ['high', '高'],
      ['xhigh', '超高'],
      ['max', '极限'],
    ];
    for (const [effort, label] of cases) {
      const text = formatStepModelUsage({
        llm: slot({ reasoningEffort: effort as StepModelSnapshot['reasoningEffort'] }),
      });
      expect(text).toBe(`本次使用：OpenAI 官方 · GPT-4.1（${label}）`);
    }
  });

  it('renders the usage line in the history list component', () => {
    const markup = renderToStaticMarkup(
      <RunStepModelUsage snapshot={{ llm: slot({ reasoningEffort: 'low' }) }} />,
    );
    expect(markup).toContain('本次使用：OpenAI 官方 · GPT-4.1（低）');
    expect(markup).toContain('data-run-model-usage="true"');

    const old = renderToStaticMarkup(<RunStepModelUsage snapshot={null} />);
    expect(old).toContain('本次使用：—');
  });
});
