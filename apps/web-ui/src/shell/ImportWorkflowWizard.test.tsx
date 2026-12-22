// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportWorkflowResult, ModelView } from '@secondloop/core';

vi.mock('../api.js', () => ({
  importWorkflow: vi.fn(),
}));
vi.mock('./model-replace-dialog/loader.js', () => ({
  loadLocalModelsForImport: vi.fn(),
}));

import { importWorkflow, type ImportWorkflowPreviewResult } from '../api.js';
import { loadLocalModelsForImport } from './model-replace-dialog/loader.js';
import { ImportWorkflowWizard } from './ImportWorkflowWizard.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
beforeEach(() => {
  vi.mocked(importWorkflow).mockReset();
  vi.mocked(loadLocalModelsForImport).mockReset();
});
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = '';
});

function model(over: Partial<ModelView> = {}): ModelView {
  return {
    id: 'local-llm',
    providerId: 'p1',
    providerName: '本地渠道',
    modelKey: 'claude-local',
    displayName: '本地语言模型',
    kind: 'llm',
    protocol: 'openai',
    protocolInherited: true,
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: false, tiers: [] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
    defaults: {},
    visionState: 'unknown',
    enabled: true,
    sortOrder: 0,
    source: 'db',
    ...over,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mount(
  onImported = vi.fn(),
): Promise<{ container: HTMLDivElement; onImported: ReturnType<typeof vi.fn>; onClose: ReturnType<typeof vi.fn> }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const onClose = vi.fn();
  await act(async () => {
    root.render(
      <ImportWorkflowWizard open onClose={onClose} onImported={onImported} />,
    );
  });
  return { container, onImported, onClose };
}

async function chooseFile(container: HTMLElement, amount: unknown): Promise<void> {
  const input = container.querySelector<HTMLInputElement>('input[data-import-file-input="true"]');
  if (input === null) throw new Error('file input missing');
  const file = {
    name: 'workflow.json',
    type: 'application/json',
    text: async () => JSON.stringify(amount),
  } as unknown as File;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button missing: ${text}`);
  return match;
}

const v2Document = {
  formatVersion: 2,
  name: '跨环境流程',
  graph: {
    graphId: 'source',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 's1',
        nodeType: 'step',
        label: '写文案',
        kind: 'light',
        executionTier: 'fast',
        inputs: [],
        outputs: [],
        config: {},
      },
      {
        id: 's2',
        nodeType: 'step',
        label: '生成封面',
        kind: 'light',
        executionTier: 'fast',
        inputs: [],
        outputs: [],
        config: {},
      },
    ],
    edges: [],
  },
  modelRequirements: {},
};

describe('ImportWorkflowWizard', () => {
  it('imports a v1 export directly and reports success', async () => {
    const result: ImportWorkflowResult = {
      graphId: 'g-v1',
      name: '旧版流程',
      matched: [],
      unmapped: [],
    };
    vi.mocked(importWorkflow).mockResolvedValue(result);
    const { container, onImported } = await mount();

    await chooseFile(container, { formatVersion: 1, name: '旧版流程', graph: { nodes: [], edges: [] } });

    expect(importWorkflow).toHaveBeenCalledTimes(1);
    expect(importWorkflow).toHaveBeenCalledWith({
      export: { formatVersion: 1, name: '旧版流程', graph: { nodes: [], edges: [] } },
    });
    expect(loadLocalModelsForImport).not.toHaveBeenCalled();
    expect(onImported).toHaveBeenCalledWith(result);
    expect(container.textContent).toContain('已导入工作流「旧版流程」');
    expect(container.textContent).toContain('旧版格式已直接导入');
  });

  it('shows matched/unmapped, filters models by kind+enabled, submits remap and opens the import', async () => {
    const first: ImportWorkflowPreviewResult = {
      graphId: 'g-dry-first',
      name: '跨环境流程',
      dryRun: true,
      matched: [
        {
          stepId: 's1',
          slot: 'llm',
          kind: 'llm',
          modelKey: 'gpt-4o',
          modelId: 'local-matched',
          displayName: 'GPT-4o',
        },
      ],
      unmapped: [
        {
          stepId: 's1',
          slot: 'llm',
          requirement: {
            kind: 'llm',
            modelKey: 'claude-sonnet',
            displayName: 'Claude Sonnet',
            capabilities: {},
          },
          reason: '本地未找到匹配模型',
        },
        {
          stepId: 's2',
          slot: 'image',
          requirement: {
            kind: 'image',
            modelKey: 'dall-e-3',
            displayName: 'DALL·E 3',
            capabilities: {},
          },
          reason: '本地未找到匹配模型',
        },
      ],
    };
    const second: ImportWorkflowResult = {
      graphId: 'g-second',
      name: '跨环境流程',
      matched: [
        ...first.matched,
        {
          stepId: 's1',
          slot: 'llm',
          kind: 'llm',
          modelKey: 'claude-sonnet',
          modelId: 'local-llm',
          displayName: '本地语言模型',
        },
      ],
      unmapped: [],
    };
    vi.mocked(importWorkflow).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    vi.mocked(loadLocalModelsForImport).mockResolvedValue([
      model(),
      model({ id: 'local-llm-disabled', displayName: '停用语言模型', enabled: false }),
      model({
        id: 'local-image',
        modelKey: 'local-image-key',
        displayName: '本地生图模型',
        kind: 'image',
      }),
    ]);
    const { container, onImported } = await mount();

    await chooseFile(container, v2Document);

    expect(importWorkflow).toHaveBeenNthCalledWith(1, { export: v2Document, dryRun: true });
    expect(container.querySelector('[data-import-matched="true"]')?.textContent).toContain('写文案');
    expect(container.querySelector('[data-import-unmapped="true"]')?.textContent).toContain(
      'Claude Sonnet',
    );
    expect(container.textContent).toContain('原模型：Claude Sonnet（claude-sonnet）');
    expect(container.textContent).toContain('DALL·E 3');
    expect(container.textContent).toContain('生成封面');

    const llmSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="为步骤「写文案」选择语言模型"]',
    );
    expect(llmSelect).not.toBeNull();
    const llmOptions = Array.from(llmSelect?.options ?? []).map((option) => ({
      value: option.value,
      text: option.textContent,
    }));
    expect(llmOptions.some((option) => option.value === 'local-llm')).toBe(true);
    expect(llmOptions.some((option) => option.value === 'local-llm-disabled')).toBe(false);
    expect(llmOptions.some((option) => option.value === 'local-image')).toBe(false);
    expect(llmOptions.some((option) => option.text === '跟随默认')).toBe(true);

    const imageSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="为步骤「生成封面」选择生图模型"]',
    );
    const imageOptions = Array.from(imageSelect?.options ?? []).map((option) => option.value);
    expect(imageOptions).toContain('local-image');
    expect(imageOptions).not.toContain('local-llm');

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      setter?.call(llmSelect, 'local-llm');
      llmSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      buttonByText(container, '确认映射并导入').dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flush();

    expect(importWorkflow).toHaveBeenNthCalledWith(2, {
      export: v2Document,
      remap: {
        's1:llm': { slot: 'llm', modelId: 'local-llm' },
        's2:image': { slot: 'image', modelId: null },
      },
    });
    // Discovery was the dry run; the real import happened exactly once.
    expect(importWorkflow).toHaveBeenCalledTimes(2);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(onImported).toHaveBeenCalledWith(second);
    expect(container.textContent).toContain('已导入工作流「跨环境流程」');
  });

  it('dry-runs discovery and imports a fully matched v2 export exactly once', async () => {
    const plan: ImportWorkflowPreviewResult = {
      graphId: 'g-dry-auto',
      name: '跨环境流程',
      dryRun: true,
      matched: [
        {
          stepId: 's1',
          slot: 'llm',
          kind: 'llm',
          modelKey: 'gpt-4o',
          modelId: 'local-matched',
          displayName: 'GPT-4o',
        },
      ],
      unmapped: [],
    };
    const created: ImportWorkflowResult = {
      graphId: 'g-auto',
      name: '跨环境流程',
      matched: plan.matched,
      unmapped: [],
    };
    vi.mocked(importWorkflow).mockResolvedValueOnce(plan).mockResolvedValueOnce(created);
    const { container, onImported } = await mount();

    await chooseFile(container, v2Document);

    expect(importWorkflow).toHaveBeenNthCalledWith(1, { export: v2Document, dryRun: true });
    expect(importWorkflow).toHaveBeenNthCalledWith(2, { export: v2Document });
    expect(importWorkflow).toHaveBeenCalledTimes(2);
    expect(loadLocalModelsForImport).not.toHaveBeenCalled();
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(onImported).toHaveBeenCalledWith(created);
    expect(container.textContent).toContain('已导入工作流「跨环境流程」');
  });

  it('leaves no workflow behind when the operator cancels the mapping step', async () => {
    const plan: ImportWorkflowPreviewResult = {
      graphId: 'g-dry-cancel',
      name: '跨环境流程',
      dryRun: true,
      matched: [],
      unmapped: [
        {
          stepId: 's1',
          slot: 'llm',
          requirement: {
            kind: 'llm',
            modelKey: 'claude-sonnet',
            displayName: 'Claude Sonnet',
            capabilities: {},
          },
          reason: '本地未找到匹配模型',
        },
      ],
    };
    vi.mocked(importWorkflow).mockResolvedValueOnce(plan);
    vi.mocked(loadLocalModelsForImport).mockResolvedValue([model()]);
    const { container, onImported, onClose } = await mount();

    await chooseFile(container, v2Document);

    expect(importWorkflow).toHaveBeenCalledTimes(1);
    expect(importWorkflow).toHaveBeenNthCalledWith(1, { export: v2Document, dryRun: true });

    await act(async () => {
      buttonByText(container, '取消').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(importWorkflow).toHaveBeenCalledTimes(1);
    expect(onImported).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('re-runs discovery before importing again when the real remap fails', async () => {
    const plan: ImportWorkflowPreviewResult = {
      graphId: 'g-dry-retry',
      name: '跨环境流程',
      dryRun: true,
      matched: [],
      unmapped: [
        {
          stepId: 's1',
          slot: 'llm',
          requirement: {
            kind: 'llm',
            modelKey: 'claude-sonnet',
            displayName: 'Claude Sonnet',
            capabilities: {},
          },
          reason: '本地未找到匹配模型',
        },
      ],
    };
    const created: ImportWorkflowResult = {
      graphId: 'g-retry',
      name: '跨环境流程',
      matched: [
        {
          stepId: 's1',
          slot: 'llm',
          kind: 'llm',
          modelKey: 'claude-local',
          modelId: 'local-llm',
          displayName: '本地语言模型',
        },
      ],
      unmapped: [],
    };
    vi.mocked(importWorkflow)
      .mockResolvedValueOnce(plan)
      .mockRejectedValueOnce(new Error('网络中断，请重试'))
      .mockResolvedValueOnce(plan)
      .mockResolvedValueOnce(created);
    vi.mocked(loadLocalModelsForImport).mockResolvedValue([model()]);
    const { container, onImported } = await mount();

    await chooseFile(container, v2Document);

    const llmSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="为步骤「写文案」选择语言模型"]',
    );
    expect(llmSelect).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      setter?.call(llmSelect, 'local-llm');
      llmSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await act(async () => {
      buttonByText(container, '确认映射并导入').dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flush();

    expect(importWorkflow).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('网络中断，请重试');
    expect(onImported).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLSelectElement>(
        'select[aria-label="为步骤「写文案」选择语言模型"]',
      )?.value,
    ).toBe('local-llm');

    await act(async () => {
      buttonByText(container, '确认映射并导入').dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flush();

    expect(importWorkflow).toHaveBeenCalledTimes(4);
    expect(importWorkflow).toHaveBeenNthCalledWith(1, { export: v2Document, dryRun: true });
    expect(importWorkflow).toHaveBeenNthCalledWith(2, {
      export: v2Document,
      remap: { 's1:llm': { slot: 'llm', modelId: 'local-llm' } },
    });
    // The retry previews again instead of resending the failed real import.
    expect(importWorkflow).toHaveBeenNthCalledWith(3, { export: v2Document, dryRun: true });
    expect(importWorkflow).toHaveBeenNthCalledWith(4, {
      export: v2Document,
      remap: { 's1:llm': { slot: 'llm', modelId: 'local-llm' } },
    });
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(onImported).toHaveBeenCalledWith(created);
  });

  it('treats a 201 with residual unmapped slots as done: one create, a fallback notice, no retry loop', async () => {
    const plan: ImportWorkflowPreviewResult = {
      graphId: 'g-dry-race',
      name: '跨环境流程',
      dryRun: true,
      matched: [
        {
          stepId: 's1',
          slot: 'llm',
          kind: 'llm',
          modelKey: 'gpt-4o',
          modelId: 'local-matched',
          displayName: 'GPT-4o',
        },
      ],
      unmapped: [],
    };
    const created: ImportWorkflowResult = {
      graphId: 'g-race',
      name: '跨环境流程',
      matched: plan.matched,
      unmapped: [
        {
          stepId: 's2',
          slot: 'image',
          requirement: {
            kind: 'image',
            modelKey: 'dall-e-3',
            displayName: 'DALL·E 3',
            capabilities: {},
          },
          reason: '模型在预览后被停用',
        },
      ],
    };
    vi.mocked(importWorkflow).mockResolvedValueOnce(plan).mockResolvedValueOnce(created);
    const { container, onImported } = await mount();

    await chooseFile(container, v2Document);

    // A residual unmapped after a 201 does not feed back into another real import.
    expect(importWorkflow).toHaveBeenCalledTimes(2);
    expect(importWorkflow).toHaveBeenNthCalledWith(1, { export: v2Document, dryRun: true });
    expect(importWorkflow).toHaveBeenNthCalledWith(2, { export: v2Document });

    const fallback = container.querySelector('[data-import-unmapped-fallback="true"]');
    expect(fallback?.textContent).toContain('以下槽位已回退为跟随默认');
    expect(fallback?.textContent).toContain('生成封面');
    // Deferred: the operator decides whether to open the just-imported workflow.
    expect(onImported).not.toHaveBeenCalled();

    await act(async () => {
      buttonByText(container, '打开工作流').dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flush();

    expect(onImported).toHaveBeenCalledTimes(1);
    expect(onImported).toHaveBeenCalledWith(created);
  });

  it('does not open the workflow when a late real-import response resolves after the operator cancels', async () => {
    const plan: ImportWorkflowPreviewResult = {
      graphId: 'g-dry-busy',
      name: '跨环境流程',
      dryRun: true,
      matched: [],
      unmapped: [
        {
          stepId: 's1',
          slot: 'llm',
          requirement: {
            kind: 'llm',
            modelKey: 'claude-sonnet',
            displayName: 'Claude Sonnet',
            capabilities: {},
          },
          reason: '本地未找到匹配模型',
        },
      ],
    };
    let resolveImport!: (result: ImportWorkflowResult) => void;
    const pending = new Promise<ImportWorkflowResult>((resolve) => {
      resolveImport = resolve;
    });
    vi.mocked(importWorkflow).mockResolvedValueOnce(plan).mockReturnValueOnce(pending);
    vi.mocked(loadLocalModelsForImport).mockResolvedValue([model()]);
    const { container, onImported } = await mount();

    await chooseFile(container, v2Document);
    expect(
      container.querySelector('select[aria-label="为步骤「写文案」选择语言模型"]'),
    ).not.toBeNull();

    await act(async () => {
      buttonByText(container, '确认映射并导入').dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    await flush();

    // The real import is in flight; cancelling must invalidate its eventual result.
    await act(async () => {
      buttonByText(container, '取消').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    await act(async () => {
      resolveImport({ graphId: 'g-late', name: '跨环境流程', matched: [], unmapped: [] });
      await Promise.resolve();
    });
    await flush();

    expect(importWorkflow).toHaveBeenCalledTimes(2);
    expect(onImported).not.toHaveBeenCalled();
  });
});
