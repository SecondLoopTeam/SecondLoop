// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelPreflightAffectedStep, PreflightReport } from '@secondloop/core';
import { RunPreflightDialog } from '../RunPreflightDialog.js';
import type { ModelReplacementDecision } from './model-preflight.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
});

function alt(kind: 'llm' | 'image', modelId: string, displayName: string) {
  return {
    modelId,
    modelKey: modelId,
    displayName,
    providerId: 'p1',
    providerName: '渠道一',
    protocol: 'openai' as const,
    kind,
  };
}

const llmStep: ModelPreflightAffectedStep = {
  stepId: 's1',
  stepLabel: '写文案',
  slot: 'llm',
  modelId: 'dead-llm',
  modelKey: 'dead',
  displayName: '旧语言模型',
  status: 'missing',
  reason: '模型不存在或已被删除',
  alternatives: [alt('llm', 'llm-a', '语言甲'), alt('llm', 'llm-b', '语言乙')],
};

const imageStep: ModelPreflightAffectedStep = {
  stepId: 's1',
  stepLabel: '写文案',
  slot: 'image',
  modelId: 'dead-image',
  modelKey: 'dead-img',
  displayName: '旧生图模型',
  status: 'disabled',
  reason: '模型已停用',
  alternatives: [alt('image', 'img-a', '生图甲')],
};

const report: PreflightReport = {
  blocks: [
    {
      id: 'block:model:preflight:llm',
      severity: 'block',
      category: 'model',
      title: '步骤模型不可用',
      message: '模型不可用',
      affectedSteps: [llmStep, imageStep],
      alternatives: [...llmStep.alternatives, ...imageStep.alternatives],
    },
  ],
  suggestions: [],
  blockedEdgeIds: [],
};

async function mount(
  onConfirm: (decision: ModelReplacementDecision) => void,
  onAction: (item: unknown, action: unknown) => void = () => undefined,
): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <RunPreflightDialog
        report={report}
        onAction={onAction}
        onRunAnyway={() => undefined}
        onClose={() => undefined}
        onConfirmModelReplacements={onConfirm}
      />,
    );
  });
  return container;
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button missing: ${text}`);
  return match;
}

describe('RunPreflightDialog model replacement interaction', () => {
  it('sends this-run selections with saveAsDefault=false when the default unchecked box stays off', async () => {
    const onConfirm = vi.fn();
    const container = await mount(onConfirm);
    const checkbox = container.querySelector<HTMLInputElement>('input[data-model-save-default="true"]');
    expect(checkbox?.checked).toBe(false);

    const llmSelect = container.querySelector<HTMLSelectElement>('select[aria-label="选择可用语言模型"]');
    expect(llmSelect).not.toBeNull();
    const optionValues = Array.from(llmSelect?.options ?? []).map((option) => option.value);
    expect(optionValues).toEqual(['llm-a', 'llm-b']);

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      setter?.call(llmSelect, 'llm-b');
      llmSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      buttonByText(container, '替换并开始运行').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm.mock.calls[0]?.[0]).toMatchObject({
      saveAsDefault: false,
      selectedModelIds: { 's1:llm': 'llm-b', 's1:image': 'img-a' },
    });
  });

  it('sets saveAsDefault=true after the operator checks the box', async () => {
    const onConfirm = vi.fn();
    const container = await mount(onConfirm);
    const checkbox = container.querySelector<HTMLInputElement>('input[data-model-save-default="true"]');
    await act(async () => {
      checkbox?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(checkbox?.checked).toBe(true);
    await act(async () => {
      buttonByText(container, '替换并开始运行').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onConfirm.mock.calls[0]?.[0]).toMatchObject({ saveAsDefault: true });
  });

  it('offers 前往设置中心管理模型 and calls onAction with open-models', async () => {
    const onAction = vi.fn();
    const container = await mount(() => undefined, onAction);
    await act(async () => {
      buttonByText(container, '前往设置中心管理模型').dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction.mock.calls[0]?.[1]).toEqual({ kind: 'open-models' });
  });
});
