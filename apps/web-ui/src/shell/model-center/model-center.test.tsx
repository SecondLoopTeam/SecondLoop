// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelsResponse, ModelView, ProbeResponse, ProviderView } from '@secondloop/core';

const api = vi.hoisted(() => ({
  listProviders: vi.fn(),
  createProvider: vi.fn(),
  updateProvider: vi.fn(),
  deleteProvider: vi.fn(),
  listModels: vi.fn(),
  createModel: vi.fn(),
  updateModel: vi.fn(),
  deleteModel: vi.fn(),
  probe: vi.fn(),
  getModelDefaults: vi.fn(),
  saveModelDefaults: vi.fn(),
}));

vi.mock('./api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api.js')>();
  return { ...actual, ...api };
});

import { ModelCenterPanel } from './ModelCenterPanel.js';
import { ModelHttpError, describeModelError } from './api.js';
import { formatContext } from './labels.js';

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

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flush(times = 6): Promise<void> {
  const run = async () => {
    for (let i = 0; i < times; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  };
  return run();
}

function provider(over: Partial<ProviderView> = {}): ProviderView {
  return {
    id: 'p1',
    name: 'OpenAI 官方',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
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

/** A model row with the additive Issue #64 fields the settings list now renders. */
type ModelFixture = ModelView & {
  references?: NonNullable<ModelsResponse['models'][number]['references']>;
  readiness?: NonNullable<ModelsResponse['models'][number]['readiness']>;
};

function model(over: Partial<ModelFixture> = {}): ModelFixture {
  return {
    id: 'm1',
    providerId: 'p1',
    providerName: 'OpenAI 官方',
    modelKey: 'gpt-4.1',
    displayName: 'GPT-4.1',
    kind: 'llm',
    protocol: 'openai',
    protocolInherited: true,
    capabilities: {
      vision: 'true',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
      contextWindow: 128000,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
    },
    defaults: { reasoningEffort: 'medium' },
    purposeNote: '适合深度推理',
    visionState: 'true',
    enabled: true,
    sortOrder: 0,
    source: 'db',
    ...over,
  };
}

function imageModel(over: Partial<ModelView> = {}): ModelView {
  return model({
    id: 'm2',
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
    defaults: {},
    purposeNote: undefined,
    visionState: 'unknown',
    ...over,
  });
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.listProviders.mockResolvedValue({ providers: [provider()], writable: true });
  api.listModels.mockResolvedValue({ models: [model(), imageModel()] });
  api.getModelDefaults.mockResolvedValue({ defaults: { llmModelId: 'm1' } });
  api.createProvider.mockResolvedValue({ id: 'p2' });
  api.updateProvider.mockResolvedValue({ id: 'p1' });
  api.deleteProvider.mockResolvedValue({ deleted: true });
  api.createModel.mockResolvedValue({ id: 'm3' });
  api.updateModel.mockResolvedValue({ id: 'm1' });
  api.deleteModel.mockResolvedValue({ deleted: true });
  api.probe.mockResolvedValue({ ok: true, message: '连通成功' });
  api.saveModelDefaults.mockResolvedValue({ defaults: { llmModelId: 'm1' } });
});

async function mount(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<ModelCenterPanel theme="light" onThemeChange={() => undefined} />);
  });
  await flush();
  return container;
}

function buttonByText(root: ParentNode, text: string): HTMLButtonElement {
  const match = Array.from(root.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

function buttonWithin(root: ParentNode, text: string): HTMLButtonElement {
  return buttonByText(root, text);
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('模型与外观 · layout and tabs', () => {
  it('renders the three sections with only the two model tabs', async () => {
    const container = await mount();
    expect(container.textContent).toContain('系统默认模型');
    expect(container.textContent).toContain('供应商渠道');
    expect(container.textContent).toContain('模型库');
    expect(container.textContent).toContain('语言模型 (1)');
    expect(container.textContent).toContain('生图模型 (1)');
    // 2A boundary guard: no TTS/ASR/video tabs or shells.
    expect(container.textContent).not.toContain('语音合成');
    expect(container.textContent).not.toContain('语音识别');
    expect(container.textContent).not.toContain('视频模型');
    const tabs = container.querySelectorAll('[role="tab"]');
    expect(tabs.length).toBe(2);
  });

  it('prints the issue’s exact light-channel explanation', async () => {
    const container = await mount();
    expect(container.textContent).toContain(
      '工作流自动命名、非公共技能跑后优化及未单独选模型的轻量步骤，将自动复用此模型的最低思考档位',
    );
  });
});

describe('系统默认模型 · required main agent model', () => {
  it('disables the save button and warns when no llm default is chosen', async () => {
    api.getModelDefaults.mockResolvedValue({ defaults: {} });
    const container = await mount();
    const save = buttonByText(container, '保存默认模型');
    expect(save.disabled).toBe(true);
    expect(container.textContent).toContain('请先选择主 Agent 默认模型后再保存');
  });

  it('saves the selected llm default', async () => {
    api.getModelDefaults.mockResolvedValue({ defaults: {} });
    api.saveModelDefaults.mockResolvedValue({ defaults: { llmModelId: 'm1' } });
    const container = await mount();
    const select = container.querySelector('#default-agent-model') as HTMLSelectElement;
    await act(async () => {
      setSelectValue(select, 'm1');
    });
    const save = buttonByText(container, '保存默认模型');
    expect(save.disabled).toBe(false);
    await act(async () => {
      save.click();
    });
    await flush();
    expect(api.saveModelDefaults).toHaveBeenCalledWith({ llmModelId: 'm1', imageModelId: null });
  });
});

describe('供应商渠道 · CRUD, toggle, probe', () => {
  it('creates a provider with the typed name and base URL', async () => {
    const container = await mount();
    await act(async () => {
      buttonByText(container, '添加供应商').click();
    });
    const name = container.querySelector('#provider-name') as HTMLInputElement;
    const url = container.querySelector('#provider-base-url') as HTMLInputElement;
    await act(async () => {
      setInputValue(name, '公司中转');
      setInputValue(url, 'https://relay.internal.dev/v1');
    });
    await act(async () => {
      buttonByText(container, '创建渠道').click();
    });
    await flush();
    expect(api.createProvider).toHaveBeenCalledWith({
      name: '公司中转',
      protocol: 'openai',
      baseUrl: 'https://relay.internal.dev/v1',
      enabled: true,
    });
  });

  it('toggles a provider off through the disable confirmation', async () => {
    const container = await mount();
    const sw = container.querySelector(
      '[role="switch"][aria-label="启用 OpenAI 官方"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sw.click();
    });
    const dialog = container.querySelector('[role="alertdialog"]');
    if (dialog === null) throw new Error('disable dialog not shown');
    await act(async () => {
      buttonWithin(dialog, '仍要停用').click();
    });
    await flush();
    expect(api.updateProvider).toHaveBeenCalledWith('p1', { enabled: false });
  });

  it('shows the probe success message on a channel', async () => {
    api.probe.mockResolvedValue({ ok: true, message: '连通成功' });
    const container = await mount();
    await act(async () => {
      buttonByText(container, '测试连通').click();
    });
    await flush();
    expect(container.textContent).toContain('连通成功');
  });

  it('shows the probe failure message in Chinese', async () => {
    api.probe.mockResolvedValue({ ok: false, message: '鉴权失败：API Key 无效' });
    const container = await mount();
    await act(async () => {
      buttonByText(container, '测试连通').click();
    });
    await flush();
    expect(container.textContent).toContain('鉴权失败：API Key 无效');
  });

  it('deletes a channel whose models are all disabled and unreferenced after confirmation', async () => {
    api.listModels.mockResolvedValue({
      models: [model({ enabled: false }), imageModel({ enabled: false })],
    });
    const container = await mount();
    await act(async () => {
      buttonByText(container, '删除').click();
    });
    const dialog = container.querySelector('[role="alertdialog"]');
    if (dialog === null) throw new Error('confirm dialog not shown');
    expect(dialog.textContent).toContain('确定删除渠道「OpenAI 官方」？此操作不可撤销。');
    await act(async () => {
      buttonWithin(dialog, '删除').click();
    });
    await flush();
    expect(api.deleteProvider).toHaveBeenCalledWith('p1');
  });

  it('surfaces a friendly duplicate-name error on create', async () => {
    api.createProvider.mockRejectedValue(
      new ModelHttpError(409, 'duplicate_name', '服务端名称冲突'),
    );
    const container = await mount();
    await act(async () => {
      buttonByText(container, '添加供应商').click();
    });
    const name = container.querySelector('#provider-name') as HTMLInputElement;
    const url = container.querySelector('#provider-base-url') as HTMLInputElement;
    await act(async () => {
      setInputValue(name, 'OpenAI 官方');
      setInputValue(url, 'https://api.openai.com/v1');
    });
    await act(async () => {
      buttonByText(container, '创建渠道').click();
    });
    await flush();
    expect(container.textContent).toContain('渠道名称已存在，请换一个名称');
  });
});

describe('从渠道拉取模型', () => {
  it('imports pulled models and disables the image kind for an Anthropic channel', async () => {
    api.listProviders.mockResolvedValue({
      providers: [provider({ id: 'pa', name: 'Anthropic 官方', protocol: 'anthropic' })],
      writable: true,
    });
    api.listModels.mockResolvedValue({ models: [] });
    api.probe.mockResolvedValue({
      ok: true,
      message: '已拉取 1 个模型',
      models: [{ modelKey: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5' }],
    });
    const container = await mount();
    await act(async () => {
      buttonByText(container, '拉取模型').click();
    });
    await flush();
    expect(container.textContent).toContain('从渠道拉取模型');

    const kindSelect = container.querySelector(
      '[aria-label="claude-sonnet-4-5 类型"]',
    ) as HTMLSelectElement;
    const imageOption = kindSelect.querySelector('option[value="image"]') as HTMLOptionElement;
    expect(imageOption.disabled).toBe(true);

    await act(async () => {
      buttonByText(container, '导入 1 个模型').click();
    });
    await flush();
    expect(api.createModel).toHaveBeenCalledTimes(1);
    const payload = api.createModel.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.modelKey).toBe('claude-sonnet-4-5');
    expect(payload.kind).toBe('llm');
    expect(payload.protocolOverride).toBeNull();
  });

  it('shows the probe error with a retry when the pull fails', async () => {
    api.probe.mockResolvedValue({ ok: false, message: '无法获取模型列表：网络错误' });
    const container = await mount();
    await act(async () => {
      buttonByText(container, '拉取模型').click();
    });
    await flush();
    expect(container.textContent).toContain('无法获取模型列表：网络错误');
    expect(buttonByText(container, '重试')).toBeTruthy();
  });

  it('opens the dialog immediately in loading state and dedupes repeated clicks', async () => {
    const pending = deferred<ProbeResponse>();
    api.probe.mockReturnValue(pending.promise);
    const container = await mount();
    const pull = buttonByText(container, '拉取模型');
    await act(async () => {
      pull.click();
      pull.click();
    });
    expect(api.probe).toHaveBeenCalledTimes(1);
    expect(api.probe).toHaveBeenCalledWith({
      scope: 'provider',
      providerId: 'p1',
      listOnly: true,
    });
    expect(buttonByText(container, '拉取中…').disabled).toBe(true);
    expect(container.textContent).toContain('从渠道拉取模型');
    expect(container.textContent).toContain('正在从渠道拉取模型列表…');

    await act(async () => {
      pending.resolve({
        ok: true,
        message: '已拉取 1 个模型',
        models: [{ modelKey: 'delayed-model', displayName: 'Delayed Model' }],
      });
    });
    await flush();
    expect(container.textContent).toContain('delayed-model');
    expect(container.textContent).not.toContain('正在从渠道拉取模型列表…');
    expect(buttonByText(container, '拉取模型').disabled).toBe(false);
  });

  it('shows loading and dedupes clicks on the empty library "从渠道拉取" button', async () => {
    api.listModels.mockResolvedValue({ models: [] });
    const pending = deferred<ProbeResponse>();
    api.probe.mockReturnValue(pending.promise);
    const container = await mount();
    const pull = buttonByText(container, '从渠道拉取');
    await act(async () => {
      pull.click();
      pull.click();
    });
    expect(api.probe).toHaveBeenCalledTimes(1);
    expect(api.probe).toHaveBeenCalledWith({
      scope: 'provider',
      providerId: 'p1',
      listOnly: true,
    });
    const busyButtons = Array.from(container.querySelectorAll('button')).filter(
      (button) => button.textContent?.trim() === '拉取中…',
    );
    expect(busyButtons.length).toBe(2);
    expect(busyButtons.every((button) => button.disabled)).toBe(true);
    expect(container.textContent).toContain('正在从渠道拉取模型列表…');

    await act(async () => {
      pending.resolve({
        ok: true,
        message: '已拉取 1 个模型',
        models: [{ modelKey: 'library-model' }],
      });
    });
    await flush();
    expect(container.textContent).toContain('library-model');
  });

  it('shows loading and disables retry while a failed pull is retried', async () => {
    api.probe.mockResolvedValueOnce({
      ok: false,
      message: '无法连接渠道，请检查接口地址或网络',
    });
    const container = await mount();
    await act(async () => {
      buttonByText(container, '拉取模型').click();
    });
    await flush();
    expect(container.textContent).toContain('无法连接渠道，请检查接口地址或网络');

    const pending = deferred<ProbeResponse>();
    api.probe.mockReturnValueOnce(pending.promise);
    const retry = buttonByText(container, '重试');
    await act(async () => {
      retry.click();
    });
    expect(api.probe).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('正在从渠道拉取模型列表…');
    expect(buttonByText(container, '重试').disabled).toBe(true);

    await act(async () => {
      pending.resolve({
        ok: true,
        message: '已拉取 1 个模型',
        models: [{ modelKey: 'retry-model' }],
      });
    });
    await flush();
    expect(container.textContent).toContain('retry-model');
  });

  it('ignores a late response after the dialog is closed', async () => {
    const pending = deferred<ProbeResponse>();
    api.probe.mockReturnValue(pending.promise);
    const container = await mount();
    await act(async () => {
      buttonByText(container, '拉取模型').click();
    });
    expect(container.textContent).toContain('正在从渠道拉取模型列表…');
    const close = container.querySelector('button[aria-label="关闭"]') as HTMLButtonElement;
    await act(async () => {
      close.click();
    });
    expect(container.textContent).not.toContain('从渠道拉取模型');

    await act(async () => {
      pending.resolve({
        ok: true,
        message: '已拉取 1 个模型',
        models: [{ modelKey: 'late-model' }],
      });
    });
    await flush();
    expect(container.textContent).not.toContain('从渠道拉取模型');
    expect(container.textContent).not.toContain('late-model');

    const next = deferred<ProbeResponse>();
    api.probe.mockReturnValue(next.promise);
    await act(async () => {
      buttonByText(container, '拉取模型').click();
    });
    expect(api.probe).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('正在从渠道拉取模型列表…');
    await act(async () => {
      next.resolve({
        ok: true,
        message: '已拉取 1 个模型',
        models: [{ modelKey: 'fresh-model' }],
      });
    });
    await flush();
    expect(container.textContent).toContain('fresh-model');
  });

  it('shows the server friendly message for an empty list and supports retry', async () => {
    api.probe.mockResolvedValueOnce({
      ok: true,
      message: '连接正常，但该渠道没有返回可用模型。',
      models: [],
    });
    const container = await mount();
    await act(async () => {
      buttonByText(container, '拉取模型').click();
    });
    await flush();
    expect(container.textContent).toContain('连接正常，但该渠道没有返回可用模型。');
    const retry = buttonByText(container, '重试');
    expect(retry.disabled).toBe(false);

    api.probe.mockResolvedValueOnce({
      ok: true,
      message: '已拉取 1 个模型',
      models: [{ modelKey: 'empty-retry-model' }],
    });
    await act(async () => {
      retry.click();
    });
    await flush();
    expect(api.probe).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('empty-retry-model');
  });
});

describe('S1B 模型抽屉', () => {
  it('builds the create payload with inherit protocol and reasoning defaults', async () => {
    const container = await mount();
    await act(async () => {
      buttonByText(container, '添加模型').click();
    });
    const key = container.querySelector('#model-key') as HTMLInputElement;
    const name = container.querySelector('#model-display-name') as HTMLInputElement;
    const context = container.querySelector('#model-context') as HTMLInputElement;
    const temperature = container.querySelector('#model-temperature') as HTMLInputElement;
    await act(async () => {
      setInputValue(key, 'gpt-5.2');
      setInputValue(name, 'GPT-5.2');
      setInputValue(context, '256000');
      setInputValue(temperature, '0.5');
    });
    await act(async () => {
      setSelectValue(container.querySelector('#model-reasoning') as HTMLSelectElement, 'high');
    });
    await act(async () => {
      buttonByText(container, '创建模型').click();
    });
    await flush();

    expect(api.createModel).toHaveBeenCalledTimes(1);
    const payload = api.createModel.mock.calls[0]?.[0] as Record<string, any>;
    expect(payload.providerId).toBe('p1');
    expect(payload.modelKey).toBe('gpt-5.2');
    expect(payload.displayName).toBe('GPT-5.2');
    expect(payload.kind).toBe('llm');
    expect(payload.protocolOverride).toBeNull();
    expect(payload.defaults).toEqual({ reasoningEffort: 'high', temperature: 0.5 });
    expect(payload.capabilities.contextWindow).toBe(256000);
  });

  it('sends protocolOverride when the operator overrides the channel protocol', async () => {
    const container = await mount();
    const edit = container.querySelector('button[aria-label="编辑"]') as HTMLButtonElement;
    await act(async () => {
      edit.click();
    });
    await act(async () => {
      buttonByText(container, '单独覆盖').click();
    });
    const override = container.querySelector(
      'select[aria-label="覆盖接口格式"]',
    ) as HTMLSelectElement;
    await act(async () => {
      setSelectValue(override, 'anthropic');
    });
    await act(async () => {
      buttonByText(container, '保存修改').click();
    });
    await flush();
    expect(api.updateModel).toHaveBeenCalledTimes(1);
    const payload = api.updateModel.mock.calls[0]?.[1] as Record<string, any>;
    expect(payload.protocolOverride).toBe('anthropic');
  });

  it('flags a duplicate model id on the same channel and blocks save', async () => {
    const container = await mount();
    await act(async () => {
      buttonByText(container, '添加模型').click();
    });
    const key = container.querySelector('#model-key') as HTMLInputElement;
    const name = container.querySelector('#model-display-name') as HTMLInputElement;
    await act(async () => {
      setInputValue(key, 'gpt-4.1');
      setInputValue(name, '重复模型');
    });
    await act(async () => {
      buttonByText(container, '创建模型').click();
    });
    await flush();
    expect(container.textContent).toContain('同一渠道下已存在该模型 ID');
    expect(api.createModel).not.toHaveBeenCalled();
  });

  it('surfaces a friendly duplicate_model error from the server', async () => {
    api.createModel.mockRejectedValue(new ModelHttpError(400, 'duplicate_model', '重复'));
    const container = await mount();
    await act(async () => {
      buttonByText(container, '添加模型').click();
    });
    const key = container.querySelector('#model-key') as HTMLInputElement;
    const name = container.querySelector('#model-display-name') as HTMLInputElement;
    await act(async () => {
      setInputValue(key, 'brand-new');
      setInputValue(name, '全新模型');
    });
    await act(async () => {
      buttonByText(container, '创建模型').click();
    });
    await flush();
    expect(container.textContent).toContain('该渠道下已存在相同的模型 ID');
  });

  it('hides the reasoning selector for a classic non-reasoning model and explains why', async () => {
    api.listModels.mockResolvedValue({
      models: [
        model({
          modelKey: 'gpt-4o',
          displayName: 'GPT-4o',
          capabilities: {
            vision: 'unknown',
            toolCall: true,
            reasoning: { supported: false, tiers: [] },
            inputModalities: ['text'],
            outputModalities: ['text'],
          },
        }),
      ],
    });
    const container = await mount();
    const edit = container.querySelector('button[aria-label="编辑"]') as HTMLButtonElement;
    await act(async () => {
      edit.click();
    });
    expect(container.textContent).toContain('该模型不支持思考强度调节');
    expect(container.querySelector('[data-reasoning-select="true"]')).toBeNull();
  });
});

describe('writable:false read-only mode', () => {
  it('disables every mutation control including the defaults save', async () => {
    api.listProviders.mockResolvedValue({ providers: [provider()], writable: false });
    const container = await mount();
    expect(container.textContent).not.toContain('添加供应商');
    expect(container.textContent).not.toContain('拉取模型');
    expect(container.textContent).not.toContain('编辑');
    const toggles = Array.from(container.querySelectorAll('[role="switch"]'));
    expect(toggles.every((toggle) => (toggle as HTMLButtonElement).disabled)).toBe(true);
    expect(container.textContent).toContain('当前配置来自环境变量，只读');
    const llmSelect = container.querySelector('#default-agent-model') as HTMLSelectElement;
    const imageSelect = container.querySelector('#default-image-model') as HTMLSelectElement;
    expect(llmSelect.disabled).toBe(true);
    expect(imageSelect.disabled).toBe(true);
    expect(buttonByText(container, '保存默认模型').disabled).toBe(true);
  });
});

describe('模型库 Tabs', () => {
  it('switches to the image tab and shows only image models', async () => {
    const container = await mount();
    const imageTab = container.querySelector('[role="tab"][data-tab="image"]') as HTMLButtonElement;
    await act(async () => {
      imageTab.click();
    });
    expect(container.textContent).toContain('GPT-Image-1');
    expect(container.textContent).not.toContain('gpt-4.1');
  });

  it('opens an image drawer without the language-only fields', async () => {
    const container = await mount();
    const imageTab = container.querySelector('[role="tab"][data-tab="image"]') as HTMLButtonElement;
    await act(async () => {
      imageTab.click();
    });
    await act(async () => {
      buttonByText(container, '添加模型').click();
    });
    expect(container.textContent).toContain('添加生图模型');
    expect(container.textContent).not.toContain('默认思考强度');
    expect(container.querySelector('#model-context')).toBeNull();
    expect(container.textContent).toContain('连通测试');
    expect(container.textContent).toContain('用途说明');
  });
});

describe('R1 fixes', () => {
  it('recovers when a failed pull is retried successfully (P0-1)', async () => {
    api.probe
      .mockResolvedValueOnce({ ok: false, message: '无法获取模型列表：网络错误' })
      .mockResolvedValue({
        ok: true,
        message: '已拉取 1 个模型',
        models: [{ modelKey: 'fresh-model', displayName: 'Fresh Model' }],
      });
    const container = await mount();
    await act(async () => {
      buttonByText(container, '拉取模型').click();
    });
    await flush();
    expect(container.textContent).toContain('无法获取模型列表：网络错误');
    await act(async () => {
      buttonByText(container, '重试').click();
    });
    await flush();
    // The modal must render the newly pulled row instead of crashing on a missing entry.
    expect(container.textContent).toContain('fresh-model');
    expect(container.querySelector('[aria-label="fresh-model 类型"]')).not.toBeNull();
    await act(async () => {
      buttonByText(container, '导入 1 个模型').click();
    });
    await flush();
    expect(api.createModel).toHaveBeenCalledTimes(1);
  });

  it('blocks saving an image model when the effective protocol is Anthropic (P1-2)', async () => {
    const container = await mount();
    const imageTab = container.querySelector('[role="tab"][data-tab="image"]') as HTMLButtonElement;
    await act(async () => {
      imageTab.click();
    });
    const edit = container.querySelector('button[aria-label="编辑"]') as HTMLButtonElement;
    await act(async () => {
      edit.click();
    });
    await act(async () => {
      buttonByText(container, '单独覆盖').click();
    });
    const override = container.querySelector(
      'select[aria-label="覆盖接口格式"]',
    ) as HTMLSelectElement;
    await act(async () => {
      setSelectValue(override, 'anthropic');
    });
    expect(container.textContent).toContain('Anthropic 协议不支持文生图');
    expect(buttonByText(container, '保存修改').disabled).toBe(true);
  });

  it('disables adding image models when no channel supports image generation (P1-2)', async () => {
    api.listProviders.mockResolvedValue({
      providers: [provider({ protocol: 'anthropic' })],
      writable: true,
    });
    api.listModels.mockResolvedValue({ models: [] });
    const container = await mount();
    const imageTab = container.querySelector('[role="tab"][data-tab="image"]') as HTMLButtonElement;
    await act(async () => {
      imageTab.click();
    });
    expect(container.textContent).toContain('Anthropic 协议不支持生图');
    const addButtons = Array.from(container.querySelectorAll('button')).filter(
      (button) => button.textContent?.trim() === '添加模型',
    );
    expect(addButtons.length).toBeGreaterThan(0);
    expect(addButtons.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
  });

  it('renders the preset labels for 128K/200K/1M (P2-1)', () => {
    expect(formatContext(131072)).toBe('128K');
    expect(formatContext(204800)).toBe('200K');
    expect(formatContext(1000000)).toBe('1M');
    expect(formatContext(256000)).toBe('256K');
    expect(formatContext(undefined)).toBeUndefined();
  });

  it('refreshes defaults after deleting a model so a cleared default re-prompts (P2-6)', async () => {
    api.getModelDefaults
      .mockResolvedValueOnce({ defaults: { llmModelId: 'm1' } })
      .mockResolvedValue({ defaults: {} });
    const container = await mount();
    const deleteIcon = container.querySelector('button[aria-label="删除"]') as HTMLButtonElement;
    await act(async () => {
      deleteIcon.click();
    });
    const dialog = container.querySelector('[role="alertdialog"]');
    if (dialog === null) throw new Error('confirm dialog not shown');
    await act(async () => {
      buttonWithin(dialog, '删除').click();
    });
    await flush();
    expect(api.getModelDefaults.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(container.textContent).toContain('请先选择主 Agent 默认模型后再保存');
  });

  it('uses the right API key placeholder for create vs edit (P2-11)', async () => {
    const container = await mount();
    await act(async () => {
      buttonByText(container, '添加供应商').click();
    });
    const createKey = container.querySelector('#provider-api-key') as HTMLInputElement;
    expect(createKey.placeholder).toBe('留空表示暂不配置');
    await act(async () => {
      buttonByText(container, '取消').click();
    });
    await act(async () => {
      buttonByText(container, '编辑').click();
    });
    const editKey = container.querySelector('#provider-api-key') as HTMLInputElement;
    expect(editKey.placeholder).toBe('留空表示保留原密钥');
  });

  it('counts only llm and image models on a provider card (P2-12)', async () => {
    api.listProviders.mockResolvedValue({
      providers: [provider({ modelCounts: { llm: 1, image: 1, tts: 3, asr: 2, video: 4 } })],
      writable: true,
    });
    const container = await mount();
    expect(container.textContent).toContain('2 个模型');
    expect(container.textContent).not.toContain('11 个模型');
  });
});

describe('R2 fixes', () => {
  function drawerOf(container: HTMLElement): HTMLElement {
    const drawer = container.querySelector(
      '[role="dialog"][aria-labelledby="model-drawer-title"]',
    );
    if (drawer === null) throw new Error('model drawer not shown');
    return drawer as HTMLElement;
  }

  it('probes an unsaved llm with draft.modelKey and draft.kind (P0-2)', async () => {
    const container = await mount();
    await act(async () => {
      buttonByText(container, '添加模型').click();
    });
    const drawer = drawerOf(container);
    const testButton = buttonWithin(drawer, '测试连通');
    expect(testButton.disabled).toBe(true);
    expect(drawer.textContent).toContain('先填写模型 ID');

    const key = container.querySelector('#model-key') as HTMLInputElement;
    const name = container.querySelector('#model-display-name') as HTMLInputElement;
    await act(async () => {
      setInputValue(key, 'gpt-5.2');
      setInputValue(name, 'GPT-5.2');
    });
    await act(async () => {
      buttonWithin(drawer, '测试连通').click();
    });
    await flush();
    expect(api.probe).toHaveBeenCalledTimes(1);
    const payload = api.probe.mock.calls[0]?.[0] as Record<string, any>;
    expect(payload.scope).toBe('model');
    expect(payload.modelId).toBeUndefined();
    expect(payload.draft).toMatchObject({
      protocol: 'openai',
      modelKey: 'gpt-5.2',
      kind: 'llm',
      apiKey: '',
    });
  });

  it('probes an unsaved image model with draft.kind image (P0-2)', async () => {
    const container = await mount();
    const imageTab = container.querySelector('[role="tab"][data-tab="image"]') as HTMLButtonElement;
    await act(async () => {
      imageTab.click();
    });
    await act(async () => {
      buttonByText(container, '添加模型').click();
    });
    const drawer = drawerOf(container);
    const key = container.querySelector('#model-key') as HTMLInputElement;
    const name = container.querySelector('#model-display-name') as HTMLInputElement;
    await act(async () => {
      setInputValue(key, 'gpt-image-1');
      setInputValue(name, 'GPT-Image-1');
    });
    await act(async () => {
      buttonWithin(drawer, '测试连通').click();
    });
    await flush();
    const payload = api.probe.mock.calls[0]?.[0] as Record<string, any>;
    expect(payload.draft.kind).toBe('image');
    expect(payload.draft.modelKey).toBe('gpt-image-1');
  });

  it('clears the image default with an explicit null (P1-1)', async () => {
    api.getModelDefaults.mockResolvedValue({
      defaults: { llmModelId: 'm1', imageModelId: 'm2' },
    });
    api.saveModelDefaults.mockResolvedValue({ defaults: { llmModelId: 'm1' } });
    const container = await mount();
    const imageSelect = container.querySelector('#default-image-model') as HTMLSelectElement;
    expect(imageSelect.value).toBe('m2');
    await act(async () => {
      setSelectValue(imageSelect, '');
    });
    const save = buttonByText(container, '保存默认模型');
    expect(save.disabled).toBe(false);
    await act(async () => {
      save.click();
    });
    await flush();
    expect(api.saveModelDefaults).toHaveBeenCalledWith({ llmModelId: 'm1', imageModelId: null });
    expect(
      (container.querySelector('#default-image-model') as HTMLSelectElement).value,
    ).toBe('');
  });

  it('derives non-disable reasoning tiers from the registry and explains the floor', async () => {
    api.listModels.mockResolvedValue({
      models: [
        model({
          modelKey: 'claude-opus-5-6',
          displayName: 'Claude Opus 5.6',
          protocol: 'anthropic',
          protocolInherited: false,
          capabilities: {
            vision: 'unknown',
            toolCall: true,
            reasoning: { supported: true, tiers: ['low', 'medium', 'high'] },
            inputModalities: ['text'],
            outputModalities: ['text'],
          },
        }),
      ],
    });
    const container = await mount();
    const edit = container.querySelector('button[aria-label="编辑"]') as HTMLButtonElement;
    await act(async () => {
      edit.click();
    });
    const drawer = drawerOf(container);
    expect(drawer.textContent).toContain('该模型不支持完全关闭思考，最低为低');
    const select = drawer.querySelector('#model-reasoning') as HTMLSelectElement;
    expect(select.value).toBe('medium');
    const labels = Array.from(select.options).map((option) => option.textContent?.trim());
    expect(labels).toEqual(['模型默认', '低', '中', '高', '超高', '极限']);
    expect(labels).not.toContain('关闭');
  });

  it('derives the saved reasoning capabilities from the registry on save', async () => {
    api.listModels.mockResolvedValue({
      models: [
        model({
          modelKey: 'gpt-5.2',
          displayName: 'GPT-5.2',
          capabilities: {
            vision: 'unknown',
            toolCall: true,
            reasoning: {
              supported: true,
              tiers: ['low', 'medium', 'high'],
              floorNote: 'gpt-5-minimal',
            },
            inputModalities: ['text'],
            outputModalities: ['text'],
          },
        }),
      ],
    });
    const container = await mount();
    const edit = container.querySelector('button[aria-label="编辑"]') as HTMLButtonElement;
    await act(async () => {
      edit.click();
    });
    const drawer = drawerOf(container);
    await act(async () => {
      buttonWithin(drawer, '保存修改').click();
    });
    await flush();
    const payload = api.updateModel.mock.calls[0]?.[1] as Record<string, any>;
    expect(payload.capabilities.reasoning).toEqual({
      supported: true,
      tiers: ['none', 'low', 'medium', 'high', 'xhigh'],
    });
  });

  it('maps the new error codes to Chinese (P2-3)', () => {
    expect(describeModelError(new ModelHttpError(400, 'default_kind_mismatch', 'x'))).toBe(
      '选择的模型类型不对，请改选对应类型的默认模型',
    );
    expect(describeModelError(new ModelHttpError(404, 'not_found', 'x'))).toBe('请求的资源不存在');
    expect(describeModelError(new ModelHttpError(403, 'read_only', 'x'))).toBe(
      '当前部署为只读，无法修改',
    );
    expect(describeModelError(new ModelHttpError(400, 'invalid_request', 'x'))).toBe(
      '请求参数有误，请检查后重试',
    );
    expect(describeModelError(new ModelHttpError(409, 'conflict', 'x'))).toBe(
      '操作与当前状态冲突，请刷新后重试',
    );
    expect(describeModelError(new ModelHttpError(500, 'internal_error', 'x'))).toBe(
      '服务器内部错误，请稍后重试',
    );
    expect(describeModelError(new ModelHttpError(410, 'gone', 'x'))).toBe(
      '该接口已停用，请刷新页面后重试',
    );
  });
});

describe('R3 polish', () => {
  it('shows 没有匹配的模型 when a search yields no rows', async () => {
    const container = await mount();
    const search = container.querySelector(
      'input[aria-label="搜索模型名或 ID"]',
    ) as HTMLInputElement;
    await act(async () => {
      setInputValue(search, 'zzz-no-such-model');
    });
    expect(container.textContent).toContain('没有匹配的模型');
    expect(container.textContent).not.toContain('还没有语言模型');
  });

  it('keeps the original empty copy when no filter is active', async () => {
    api.listModels.mockResolvedValue({ models: [] });
    const container = await mount();
    expect(container.textContent).toContain('还没有语言模型');
  });

  it('turns a network-level fetch failure into Chinese', () => {
    expect(describeModelError(new Error('TypeError: fetch failed'))).toBe(
      '无法连接服务器，请检查网络后重试',
    );
    expect(describeModelError(new Error('Failed to fetch'))).toBe(
      '无法连接服务器，请检查网络后重试',
    );
  });
});

describe('S3B 引用徽标、停用保护与硬删 409', () => {
  const referencedModel = (over: Partial<ModelFixture> = {}): ModelFixture =>
    model({
      references: {
        count: 2,
        workflowNames: ['小红书爆款图文', '每日抖音采集'],
        isDefault: false,
        defaultRoles: [],
      },
      readiness: { ref: 'm1', ok: true },
      ...over,
    });

  function dialogOf(container: HTMLElement): HTMLElement {
    const dialog = container.querySelector('[role="alertdialog"]');
    if (dialog === null) throw new Error('guard dialog not shown');
    return dialog as HTMLElement;
  }

  function buttonTexts(root: ParentNode): string[] {
    return Array.from(root.querySelectorAll('button')).map(
      (button) => button.textContent?.trim() ?? '',
    );
  }

  it('renders the reference-count badge with its workflow list and the default-role badge', async () => {
    api.listModels.mockResolvedValue({
      models: [
        referencedModel({
          references: {
            count: 2,
            workflowNames: ['小红书爆款图文', '每日抖音采集'],
            isDefault: true,
            defaultRoles: ['llm'],
          },
        }),
      ],
    });
    const container = await mount();
    expect(container.textContent).toContain('被 2 个工作流引用');
    expect(container.textContent).toContain('主 Agent 默认');
    const badge = Array.from(container.querySelectorAll('[title]')).find((element) =>
      (element.getAttribute('title') ?? '').includes('小红书爆款图文'),
    );
    expect(badge).toBeTruthy();
    expect(badge?.getAttribute('aria-label')).toContain('每日抖音采集');
  });

  it('shows 已停用 for a disabled model and the Chinese readiness reason for an unavailable one', async () => {
    api.listModels.mockResolvedValue({
      models: [
        model({ id: 'm1', enabled: false, displayName: '已停模型', readiness: { ref: 'm1', ok: false, reason: 'disabled' } }),
        model({
          id: 'm3',
          displayName: '无密钥模型',
          modelKey: 'gpt-keyless',
          enabled: true,
          readiness: {
            ref: 'm3',
            ok: false,
            reason: 'no_key',
            message: '该渠道还没有配置 API Key。',
          },
        }),
      ],
    });
    const container = await mount();
    expect(container.textContent).toContain('已停用');
    expect(container.textContent).toContain('该渠道还没有配置 API Key。');
  });

  it('lists affected workflows in the disable confirmation and PATCHes only after 仍要停用', async () => {
    api.listModels.mockResolvedValue({ models: [referencedModel()] });
    const container = await mount();
    const sw = container.querySelector(
      '[role="switch"][aria-label="启用 GPT-4.1"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sw.click();
    });
    expect(api.updateModel).not.toHaveBeenCalled();
    const dialog = dialogOf(container);
    expect(dialog.textContent).toContain('确认停用模型 GPT-4.1？');
    expect(dialog.textContent).toContain('该模型当前正在被 2 个工作流使用');
    expect(dialog.textContent).toContain('小红书爆款图文');
    expect(dialog.textContent).toContain('每日抖音采集');
    expect(dialog.textContent).toContain('2 个工作流引用');
    await act(async () => {
      buttonWithin(dialog, '仍要停用').click();
    });
    await flush();
    expect(api.updateModel).toHaveBeenCalledWith('m1', { enabled: false });
  });

  it('opens the blocked dialog directly from local references without calling DELETE', async () => {
    api.listModels.mockResolvedValue({
      models: [referencedModel({ references: { count: 0, workflowNames: [], isDefault: true, defaultRoles: ['llm'] } })],
    });
    const container = await mount();
    const del = container.querySelector('button[aria-label="删除"]') as HTMLButtonElement;
    await act(async () => {
      del.click();
    });
    expect(api.deleteModel).not.toHaveBeenCalled();
    const dialog = dialogOf(container);
    expect(dialog.textContent).toContain('无法删除默认模型 GPT-4.1');
    expect(dialog.textContent).toContain('主 Agent 默认模型');
    expect(buttonTexts(dialog)).not.toContain('强制删除');
  });

  it('renders a model_referenced 409 with its workflows and no force-delete button', async () => {
    api.deleteModel.mockRejectedValue(
      new ModelHttpError(
        409,
        'model_referenced',
        '该模型仍被 2 个工作流引用（小红书爆款图文、每日抖音采集），请先解除绑定或停用后再删除。',
        {
          workflowIds: ['g1', 'g2'],
          workflowNames: ['小红书爆款图文', '每日抖音采集'],
          isDefault: false,
          defaultRoles: [],
        },
      ),
    );
    const container = await mount();
    await act(async () => {
      (container.querySelector('button[aria-label="删除"]') as HTMLButtonElement).click();
    });
    const confirm = dialogOf(container);
    await act(async () => {
      buttonWithin(confirm, '删除').click();
    });
    await flush();
    const dialog = dialogOf(container);
    expect(dialog.textContent).toContain('无法删除被引用的模型 GPT-4.1');
    expect(dialog.textContent).toContain('该模型仍被 2 个工作流引用');
    expect(dialog.textContent).toContain('小红书爆款图文');
    expect(dialog.textContent).toContain('请先在工作流中解除对该模型的绑定');
    const labels = buttonTexts(dialog);
    expect(labels).not.toContain('强制删除');
    expect(labels).not.toContain('删除');
  });

  it('renders a model_is_default 409 guiding the operator to switch the default first', async () => {
    api.deleteModel.mockRejectedValue(
      new ModelHttpError(
        409,
        'model_is_default',
        '该模型正作为主 Agent 默认模型使用，请先切换默认模型后再删除。',
        { workflowIds: [], workflowNames: [], isDefault: true, defaultRoles: ['llm'] },
      ),
    );
    const container = await mount();
    await act(async () => {
      (container.querySelector('button[aria-label="删除"]') as HTMLButtonElement).click();
    });
    const confirm = dialogOf(container);
    await act(async () => {
      buttonWithin(confirm, '删除').click();
    });
    await flush();
    const dialog = dialogOf(container);
    expect(dialog.textContent).toContain('无法删除默认模型 GPT-4.1');
    expect(dialog.textContent).toContain('请先在「系统默认模型」中切换默认模型后再删除');
    expect(buttonTexts(dialog)).not.toContain('强制删除');
  });

  it('renders a provider_has_models 409 listing models, marking referenced ones, no force delete', async () => {
    api.listModels.mockResolvedValue({
      models: [model({ enabled: false }), imageModel({ enabled: false })],
    });
    api.deleteProvider.mockRejectedValue(
      new ModelHttpError(
        409,
        'provider_has_models',
        '该渠道下仍有 1 个已启用模型、1 个被工作流或默认设置引用的模型，请先停用并解除引用、或迁移后再删除渠道。',
        { modelIds: ['m1', 'm2'], referencedModelIds: ['m1'] },
      ),
    );
    const container = await mount();
    await act(async () => {
      buttonByText(container, '删除').click();
    });
    const confirm = dialogOf(container);
    await act(async () => {
      buttonWithin(confirm, '删除').click();
    });
    await flush();
    const dialog = dialogOf(container);
    expect(dialog.textContent).toContain('无法删除渠道 OpenAI 官方');
    expect(dialog.textContent).toContain('GPT-4.1');
    expect(dialog.textContent).toContain('GPT-Image-1');
    expect(dialog.textContent).toContain('被引用');
    expect(buttonTexts(dialog)).not.toContain('强制删除');
  });

  it('keeps a disabled default model selectable and warns in the defaults section', async () => {
    api.listModels.mockResolvedValue({ models: [model({ enabled: false })] });
    api.getModelDefaults.mockResolvedValue({ defaults: { llmModelId: 'm1' } });
    const container = await mount();
    const select = container.querySelector('#default-agent-model') as HTMLSelectElement;
    expect(select.value).toBe('m1');
    const option = select.querySelector('option[value="m1"]') as HTMLOptionElement;
    expect(option.textContent).toContain('（已停用）');
    expect(container.textContent).toContain('当前默认模型已停用');
  });
});

describe('保存默认模型后立即同步模型引用状态', () => {
  function deleteButtonInRow(container: HTMLElement, displayName: string): HTMLButtonElement {
    const rows = Array.from(container.querySelectorAll('div')).filter((element) => {
      const buttons = element.querySelectorAll('button[aria-label="删除"]');
      return (element.textContent ?? '').includes(displayName) && buttons.length === 1;
    });
    const smallest = rows.sort(
      (a, b) => (a.textContent?.length ?? 0) - (b.textContent?.length ?? 0),
    )[0];
    if (smallest === undefined) throw new Error(`delete button not found for: ${displayName}`);
    return smallest.querySelector('button[aria-label="删除"]') as HTMLButtonElement;
  }

  it('clears the image default and deletes the old default model without a reload', async () => {
    const defaultImage = model({
      id: 'm2',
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
      defaults: {},
      purposeNote: undefined,
      visionState: 'unknown',
      references: { count: 0, workflowNames: [], isDefault: true, defaultRoles: ['image'] },
    });
    const clearedImage = model({
      ...defaultImage,
      references: { count: 0, workflowNames: [], isDefault: false, defaultRoles: [] },
    });
    api.listModels
      .mockResolvedValueOnce({ models: [model(), defaultImage] })
      .mockResolvedValue({ models: [model(), clearedImage] });
    api.getModelDefaults.mockResolvedValue({
      defaults: { llmModelId: 'm1', imageModelId: 'm2' },
    });
    api.saveModelDefaults.mockResolvedValue({ defaults: { llmModelId: 'm1' } });

    const container = await mount();
    const imageTab = container.querySelector('[role="tab"][data-tab="image"]') as HTMLButtonElement;
    await act(async () => {
      imageTab.click();
    });
    const imageSelect = container.querySelector('#default-image-model') as HTMLSelectElement;
    await act(async () => {
      setSelectValue(imageSelect, '');
    });
    await act(async () => {
      buttonByText(container, '保存默认模型').click();
    });
    await flush();
    expect(api.saveModelDefaults).toHaveBeenCalledWith({ llmModelId: 'm1', imageModelId: null });
    expect(container.querySelector('#model-library-section')?.textContent).not.toContain('默认生图');

    await act(async () => {
      deleteButtonInRow(container, 'GPT-Image-1').click();
    });
    const confirm = container.querySelector('[role="alertdialog"]');
    if (confirm === null) throw new Error('confirm dialog not shown');
    expect(confirm.textContent).not.toContain('无法删除默认模型');
    await act(async () => {
      buttonWithin(confirm, '删除').click();
    });
    await flush();
    expect(api.deleteModel).toHaveBeenCalledWith('m2');
  });

  it('re-reads models after enabling a channel so readiness badges update', async () => {
    api.listProviders
      .mockResolvedValueOnce({ providers: [provider({ enabled: false })], writable: true })
      .mockResolvedValue({ providers: [provider({ enabled: true })], writable: true });
    api.listModels
      .mockResolvedValueOnce({
        models: [
          model({
            readiness: {
              ref: 'm1',
              ok: false,
              reason: 'disabled',
              message: '模型或渠道已停用。',
            },
          }),
        ],
      })
      .mockResolvedValue({ models: [model({ readiness: { ref: 'm1', ok: true } })] });
    const container = await mount();
    expect(container.textContent).toContain('模型或渠道已停用。');
    const sw = container.querySelector(
      '[role="switch"][aria-label="启用 OpenAI 官方"]',
    ) as HTMLButtonElement;
    await act(async () => {
      sw.click();
    });
    await flush();
    expect(api.updateProvider).toHaveBeenCalledWith('p1', { enabled: true });
    expect(container.textContent).not.toContain('模型或渠道已停用。');
  });

  it('switches the main agent default and deletes the old default llm without a reload', async () => {
    const oldDefault = model({
      references: { count: 0, workflowNames: [], isDefault: true, defaultRoles: ['llm'] },
    });
    const nextDefault = model({
      id: 'm3',
      modelKey: 'gpt-4.1-mini',
      displayName: 'GPT-4.1 Mini',
      references: { count: 0, workflowNames: [], isDefault: false, defaultRoles: [] },
    });
    api.listModels
      .mockResolvedValueOnce({ models: [oldDefault, nextDefault] })
      .mockResolvedValue({
        models: [
          model({ ...oldDefault, references: { count: 0, workflowNames: [], isDefault: false, defaultRoles: [] } }),
          model({ ...nextDefault, references: { count: 0, workflowNames: [], isDefault: true, defaultRoles: ['llm'] } }),
        ],
      });
    api.getModelDefaults.mockResolvedValue({ defaults: { llmModelId: 'm1' } });
    api.saveModelDefaults.mockResolvedValue({ defaults: { llmModelId: 'm3' } });

    const container = await mount();
    const llmSelect = container.querySelector('#default-agent-model') as HTMLSelectElement;
    await act(async () => {
      setSelectValue(llmSelect, 'm3');
    });
    await act(async () => {
      buttonByText(container, '保存默认模型').click();
    });
    await flush();
    expect(api.saveModelDefaults).toHaveBeenCalledWith({ llmModelId: 'm3', imageModelId: null });

    await act(async () => {
      deleteButtonInRow(container, 'GPT-4.1').click();
    });
    const confirm = container.querySelector('[role="alertdialog"]');
    if (confirm === null) throw new Error('confirm dialog not shown');
    expect(confirm.textContent).not.toContain('无法删除默认模型');
    await act(async () => {
      buttonWithin(confirm, '删除').click();
    });
    await flush();
    expect(api.deleteModel).toHaveBeenCalledWith('m1');
  });
});

describe('S级体验统一 · 供应商右侧抽屉', () => {
  function drawerOf(container: HTMLElement): HTMLElement {
    const drawer = container.querySelector(
      '[role="dialog"][aria-labelledby="provider-drawer-title"]',
    );
    if (drawer === null) throw new Error('provider drawer not shown');
    return drawer as HTMLElement;
  }

  async function openEditDrawer(container: HTMLElement): Promise<HTMLElement> {
    await act(async () => {
      buttonByText(container, '编辑').click();
    });
    return drawerOf(container);
  }

  it('opens the edit channel drawer on the shared shell with the 供应商渠道 badge', async () => {
    const container = await mount();
    const drawer = await openEditDrawer(container);
    expect(drawer.textContent).toContain('编辑供应商渠道');
    expect(drawer.textContent).toContain('供应商渠道');
    // Same shell classes as the model drawer: width, full height and left border.
    expect(drawer.className).toContain('w-[460px]');
    expect(drawer.className).toContain('h-full');
    expect(drawer.className).toContain('border-l');
    expect(drawer.parentElement?.className).toContain('backdrop-blur-[1px]');
  });

  it('runs the saved-channel connectivity probe from the drawer and shows the result', async () => {
    api.probe.mockResolvedValue({ ok: true, message: '连通成功' });
    const container = await mount();
    const drawer = await openEditDrawer(container);
    await act(async () => {
      buttonWithin(drawer, '测试连通').click();
    });
    await flush();
    expect(api.probe).toHaveBeenCalledWith({ scope: 'provider', providerId: 'p1' });
    expect(drawer.textContent).toContain('连通成功');
  });

  it('deletes a channel from the drawer through the existing reference guard, then closes', async () => {
    api.listModels.mockResolvedValue({
      models: [model({ enabled: false }), imageModel({ enabled: false })],
    });
    const container = await mount();
    const drawer = await openEditDrawer(container);
    await act(async () => {
      buttonWithin(drawer, '删除渠道').click();
    });
    const confirm = container.querySelector('[role="alertdialog"]');
    if (confirm === null) throw new Error('confirm dialog not shown');
    expect(confirm.textContent).toContain('确定删除渠道「OpenAI 官方」？此操作不可撤销。');
    await act(async () => {
      buttonWithin(confirm, '删除').click();
    });
    await flush();
    expect(api.deleteProvider).toHaveBeenCalledWith('p1');
    expect(
      container.querySelector('[role="dialog"][aria-labelledby="provider-drawer-title"]'),
    ).toBeNull();
  });

  it('shows the 409 blocked-delete guard from the drawer without calling DELETE', async () => {
    const container = await mount();
    const drawer = await openEditDrawer(container);
    await act(async () => {
      buttonWithin(drawer, '删除渠道').click();
    });
    const dialog = container.querySelector('[role="alertdialog"]');
    if (dialog === null) throw new Error('blocked dialog not shown');
    expect(dialog.textContent).toContain('无法删除渠道 OpenAI 官方');
    expect(api.deleteProvider).not.toHaveBeenCalled();
  });

  it('closes the provider drawer on Escape', async () => {
    const container = await mount();
    await openEditDrawer(container);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(
      container.querySelector('[role="dialog"][aria-labelledby="provider-drawer-title"]'),
    ).toBeNull();
  });

  it('renders the model drawer on the exact same shell (zero visual drift)', async () => {
    const container = await mount();
    await act(async () => {
      (container.querySelector('button[aria-label="编辑"]') as HTMLButtonElement).click();
    });
    const panel = container.querySelector(
      '[role="dialog"][aria-labelledby="model-drawer-title"]',
    ) as HTMLElement;
    expect(panel).not.toBeNull();
    expect(panel.className).toContain('w-[460px]');
    expect(panel.className).toContain('h-full');
    expect(panel.className).toContain('border-l');
    expect(panel.parentElement?.className).toContain('backdrop-blur-[1px]');
    expect(panel.parentElement?.className).toContain('bg-text-primary/25');
  });
});
