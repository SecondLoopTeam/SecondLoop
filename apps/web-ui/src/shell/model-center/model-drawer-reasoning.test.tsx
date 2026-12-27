// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelView, ProviderView } from '@secondloop/core';
import { ModelDrawer } from './ModelDrawer.js';
import type { ModelDrawerProps } from './ModelDrawer.js';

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

function provider(over: Partial<ProviderView> = {}): ProviderView {
  return {
    id: 'p-openai',
    name: 'OpenAI 官方',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    hasApiKey: true,
    enabled: true,
    sortOrder: 0,
    source: 'db',
    modelCounts: { llm: 0, image: 0, tts: 0, asr: 0, video: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function model(over: Partial<ModelView> = {}): ModelView {
  return {
    id: 'm1',
    providerId: 'p-openai',
    providerName: 'OpenAI 官方',
    modelKey: 'gpt-4.1',
    displayName: 'GPT-4.1',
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
    defaults: {},
    visionState: 'unknown',
    enabled: true,
    sortOrder: 0,
    source: 'db',
    ...over,
  };
}

function renderDrawer(over: Partial<ModelDrawerProps> = {}): {
  container: HTMLDivElement;
  onSubmit: ReturnType<typeof vi.fn>;
} {
  const onSubmit = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const props: ModelDrawerProps = {
    mode: 'create',
    kind: 'llm',
    providers: [provider()],
    allModels: [],
    busy: false,
    error: null,
    onSubmit,
    onClose: () => undefined,
    ...over,
  };
  act(() => root.render(<ModelDrawer {...props} />));
  return { container, onSubmit };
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

function click(element: Element | null): void {
  if (element === null) throw new Error('element not found');
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

function reasoningSelect(container: HTMLElement): HTMLSelectElement {
  const select = container.querySelector(
    '[data-reasoning-select="true"]',
  ) as HTMLSelectElement | null;
  if (select === null) throw new Error('reasoning select not found');
  return select;
}

function tierLabels(container: HTMLElement): string[] {
  return Array.from(reasoningSelect(container).options).map(
    (option) => option.textContent?.trim() ?? '',
  );
}

function chooseReasoning(container: HTMLElement, tier: string): void {
  act(() => setSelectValue(reasoningSelect(container), tier));
}

function overrideProtocol(container: HTMLElement, protocol: 'openai' | 'anthropic' | 'gemini'): void {
  const select = container.querySelector(
    'select[aria-label="覆盖接口格式"]',
  ) as HTMLSelectElement | null;
  if (select === null) click(buttonByText(container, '单独覆盖'));
  const next = container.querySelector(
    'select[aria-label="覆盖接口格式"]',
  ) as HTMLSelectElement;
  act(() => setSelectValue(next, protocol));
}

function typeModelKey(container: HTMLElement, key: string): void {
  const input = container.querySelector('#model-key') as HTMLInputElement;
  act(() => setInputValue(input, key));
}

describe('ModelDrawer · dynamic reasoning tiers', () => {
  it('follows the typed model id and protocol for all six families in real time', () => {
    const { container } = renderDrawer();
    // Unknown model key: full 7 concrete tiers plus 模型默认.
    expect(tierLabels(container)).toEqual([
      '模型默认',
      '关闭',
      '极低',
      '低',
      '中',
      '高',
      '超高',
      '极限',
    ]);

    overrideProtocol(container, 'openai');
    typeModelKey(container, 'gpt-5.6-sol');
    expect(tierLabels(container)).toEqual([
      '模型默认',
      '关闭',
      '低',
      '中',
      '高',
      '超高',
      '极限',
    ]);
    expect(tierLabels(container)).not.toContain('极低');
    expect(container.querySelector('[data-reasoning-note="true"]')).toBeNull();

    overrideProtocol(container, 'anthropic');
    typeModelKey(container, 'claude-opus-5-6');
    expect(tierLabels(container)).toEqual(['模型默认', '低', '中', '高', '超高', '极限']);
    expect(container.querySelector('[data-reasoning-note="true"]')?.textContent).toContain(
      '该模型不支持完全关闭思考，最低为低',
    );

    typeModelKey(container, 'claude-opus-4-5');
    expect(tierLabels(container)).toEqual(['模型默认', '关闭', '低', '中', '高']);
    expect(container.querySelector('[data-reasoning-note="true"]')).toBeNull();

    overrideProtocol(container, 'gemini');
    typeModelKey(container, 'gemini-4-neon');
    expect(tierLabels(container)).toEqual(['模型默认', '低', '中', '高', '超高']);
    expect(container.querySelector('[data-reasoning-note="true"]')?.textContent).toContain(
      '该模型不支持完全关闭思考，最低为低',
    );

    typeModelKey(container, 'gemini-2.5-flash');
    expect(tierLabels(container)).toEqual(['模型默认', '关闭', '低', '中', '高']);

    overrideProtocol(container, 'openai');
    typeModelKey(container, 'gpt-4o');
    expect(container.querySelector('[data-reasoning-select="true"]')).toBeNull();
    expect(container.querySelector('[data-reasoning-note="true"]')?.textContent).toContain(
      '该模型不支持思考强度调节',
    );
  });

  it('re-resolves when the inherited provider protocol changes while editing', () => {
    const openai = provider();
    const anthropic = provider({
      id: 'p-anthropic',
      name: 'Anthropic 官方',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      sortOrder: 1,
    });
    const { container } = renderDrawer({
      mode: 'edit',
      model: model({ modelKey: 'claude-opus-5-6', displayName: 'Claude Opus 5.6' }),
      providers: [openai, anthropic],
    });

    // Inherited OpenAI protocol does not know the Anthropic family → unknown-default 7 tiers.
    expect(tierLabels(container)).toEqual([
      '模型默认',
      '关闭',
      '极低',
      '低',
      '中',
      '高',
      '超高',
      '极限',
    ]);

    const providerSelect = container.querySelector('#model-provider') as HTMLSelectElement;
    act(() => setSelectValue(providerSelect, 'p-anthropic'));
    expect(tierLabels(container)).toEqual(['模型默认', '低', '中', '高', '超高', '极限']);
    expect(container.textContent).toContain('该模型不支持完全关闭思考，最低为低');
  });
});

describe('ModelDrawer · clamping and submission', () => {
  it('clamps max down to high and submits the clamped tier and derived capabilities', () => {
    const { container, onSubmit } = renderDrawer();
    overrideProtocol(container, 'openai');
    typeModelKey(container, 'gpt-5.6-sol');
    chooseReasoning(container, 'max');
    expect(reasoningSelect(container).value).toBe('max');

    overrideProtocol(container, 'anthropic');
    typeModelKey(container, 'claude-opus-4-5');
    expect(container.querySelector('[data-reasoning-clamp-notice="true"]')?.textContent).toBe(
      '所选模型不支持「极限」，已调整为「高」',
    );
    expect(reasoningSelect(container).value).toBe('high');

    act(() =>
      setInputValue(
        container.querySelector('#model-display-name') as HTMLInputElement,
        'Claude Opus 4.5',
      ),
    );
    click(buttonByText(container, '创建模型'));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    const payload = onSubmit.mock.calls[0]?.[0] as Record<string, any>;
    expect(payload.defaults.reasoningEffort).toBe('high');
    expect(payload.capabilities.reasoning).toEqual({
      supported: true,
      tiers: ['none', 'low', 'medium', 'high'],
    });
  });

  it('clamps an explicit 关闭 to the lowest thinking tier on a non-disable model', () => {
    const { container, onSubmit } = renderDrawer();
    overrideProtocol(container, 'anthropic');
    typeModelKey(container, 'claude-opus-4-5');
    chooseReasoning(container, 'none');
    expect(reasoningSelect(container).value).toBe('none');

    typeModelKey(container, 'claude-opus-5-6');
    expect(container.querySelector('[data-reasoning-clamp-notice="true"]')?.textContent).toBe(
      '该模型不支持完全关闭思考，已调整为「低」',
    );
    expect(reasoningSelect(container).value).toBe('low');

    act(() =>
      setInputValue(
        container.querySelector('#model-display-name') as HTMLInputElement,
        'Claude Opus 5.6',
      ),
    );
    click(buttonByText(container, '创建模型'));
    const payload = onSubmit.mock.calls[0]?.[0] as Record<string, any>;
    expect(payload.defaults.reasoningEffort).toBe('low');
    expect(payload.capabilities.reasoning).toEqual({
      supported: true,
      tiers: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
  });

  it('submits unsupported capabilities for a classic non-reasoning model', () => {
    const { container, onSubmit } = renderDrawer();
    overrideProtocol(container, 'openai');
    typeModelKey(container, 'gpt-5.6-sol');
    chooseReasoning(container, 'high');
    typeModelKey(container, 'gpt-4o');
    act(() =>
      setInputValue(
        container.querySelector('#model-display-name') as HTMLInputElement,
        'GPT-4o',
      ),
    );
    click(buttonByText(container, '创建模型'));

    const payload = onSubmit.mock.calls[0]?.[0] as Record<string, any>;
    expect(payload.defaults).toEqual({});
    expect(payload.capabilities.reasoning).toEqual({ supported: false, tiers: [] });
  });
});

describe('ModelDrawer · temperature hint', () => {
  it('always hints for Anthropic 4.7+ even at default or 关闭', () => {
    const { container } = renderDrawer();
    overrideProtocol(container, 'anthropic');
    typeModelKey(container, 'claude-opus-4-7');
    expect(container.textContent).toContain('当前思考档位下将自动省略温度参数');
    expect(container.querySelector('#model-temperature')).not.toBeNull();

    chooseReasoning(container, 'none');
    expect(container.textContent).toContain('当前思考档位下将自动省略温度参数');
  });

  it('hints only while thinking for Anthropic 4.5 budget models', () => {
    const { container } = renderDrawer();
    overrideProtocol(container, 'anthropic');
    typeModelKey(container, 'claude-opus-4-5');
    expect(container.textContent).not.toContain('当前思考档位下将自动省略温度参数');

    chooseReasoning(container, 'low');
    expect(container.textContent).toContain('当前思考档位下将自动省略温度参数');

    chooseReasoning(container, 'none');
    expect(container.textContent).not.toContain('当前思考档位下将自动省略温度参数');
  });

  it('hints only for a non-default/non-none tier on OpenAI thinking models', () => {
    const { container } = renderDrawer();
    overrideProtocol(container, 'openai');
    typeModelKey(container, 'gpt-5.6-sol');
    expect(container.textContent).not.toContain('当前思考档位下将自动省略温度参数');

    chooseReasoning(container, 'high');
    expect(container.textContent).toContain('当前思考档位下将自动省略温度参数');

    chooseReasoning(container, 'none');
    expect(container.textContent).not.toContain('当前思考档位下将自动省略温度参数');
  });
});

describe('ModelDrawer · reasoning select semantics', () => {
  it('associates the 默认思考强度 label with the select and keeps 模型默认 first', () => {
    const { container } = renderDrawer();
    const select = reasoningSelect(container);
    expect(select.id).toBe('model-reasoning');
    expect(container.querySelector('label[for="model-reasoning"]')?.textContent?.trim()).toBe(
      '默认思考强度',
    );
    expect(Array.from(select.options).map((option) => [option.value, option.textContent?.trim()])).toEqual([
      ['default', '模型默认'],
      ['none', '关闭'],
      ['minimal', '极低'],
      ['low', '低'],
      ['medium', '中'],
      ['high', '高'],
      ['xhigh', '超高'],
      ['max', '极限'],
    ]);
  });

  it('disables the reasoning select while a submit is in flight', () => {
    const { container } = renderDrawer({ busy: true });
    expect(reasoningSelect(container).disabled).toBe(true);
  });

  it('echoes an existing default and clears it when switched back to 模型默认', () => {
    const { container, onSubmit } = renderDrawer({
      mode: 'edit',
      model: model({
        modelKey: 'gpt-5.2',
        displayName: 'GPT-5.2',
        defaults: { reasoningEffort: 'medium' },
      }),
    });
    expect(reasoningSelect(container).value).toBe('medium');

    chooseReasoning(container, 'default');
    expect(reasoningSelect(container).value).toBe('default');
    click(buttonByText(container, '保存修改'));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    const payload = onSubmit.mock.calls[0]?.[0] as Record<string, any>;
    expect(payload.defaults).toEqual({});
  });
});
