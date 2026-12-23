// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@secondloop/core';
import { ProviderDrawer, type ProviderDrawerProps, type ProviderDraft } from './ProviderDrawer.js';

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
    id: 'p1',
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

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

function mount(
  over: Partial<ProviderDrawerProps> = {},
): {
  container: HTMLDivElement;
  onSubmit: ReturnType<typeof vi.fn>;
  onClose: ReturnType<typeof vi.fn>;
} {
  const onSubmit = vi.fn();
  const onClose = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const props: ProviderDrawerProps = {
    mode: 'create',
    busy: false,
    error: null,
    onSubmit,
    onClose,
    ...over,
  };
  act(() => root.render(<ProviderDrawer {...props} />));
  return { container, onSubmit, onClose };
}

describe('ProviderDrawer · create mode', () => {
  it('renders the vendor presets and the five core fields', () => {
    const { container } = mount();
    expect(container.textContent).toContain('常见厂商预设');
    expect(container.querySelector('#provider-name')).not.toBeNull();
    expect(container.querySelector('#provider-protocol')).not.toBeNull();
    expect(container.querySelector('#provider-base-url')).not.toBeNull();
    expect(container.querySelector('#provider-api-key')).not.toBeNull();
    expect(container.querySelector('[role="switch"]')).not.toBeNull();
  });

  it('fills protocol, base URL and name from a preset only while the name is empty', () => {
    const { container } = mount();
    act(() => buttonByText(container, 'Anthropic 官方').click());
    expect((container.querySelector('#provider-base-url') as HTMLInputElement).value).toBe(
      'https://api.anthropic.com',
    );
    expect((container.querySelector('#provider-name') as HTMLInputElement).value).toBe(
      'Anthropic 官方',
    );
    expect((container.querySelector('#provider-protocol') as HTMLSelectElement).value).toBe(
      'anthropic',
    );
  });

  it('submits the typed draft including a typed API key', () => {
    const { container, onSubmit } = mount();
    act(() => {
      setInputValue(container.querySelector('#provider-name') as HTMLInputElement, '公司中转');
      setInputValue(
        container.querySelector('#provider-base-url') as HTMLInputElement,
        'https://relay.internal.dev/v1',
      );
      setInputValue(container.querySelector('#provider-api-key') as HTMLInputElement, 'sk-123');
    });
    act(() => buttonByText(container, '创建渠道').click());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const draft = onSubmit.mock.calls[0]?.[0] as ProviderDraft;
    expect(draft).toEqual({
      name: '公司中转',
      protocol: 'openai',
      baseUrl: 'https://relay.internal.dev/v1',
      apiKey: 'sk-123',
      enabled: true,
    });
  });

  it('blocks submit and shows a required hint when the name is empty', () => {
    const { container, onSubmit } = mount();
    act(() =>
      setInputValue(
        container.querySelector('#provider-base-url') as HTMLInputElement,
        'https://relay.internal.dev/v1',
      ),
    );
    expect(container.textContent).not.toContain('请填写渠道名称');
    act(() => buttonByText(container, '创建渠道').click());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.textContent).toContain('请填写渠道名称');
  });

  it('uses the create placeholder and offers neither a test nor a delete entry', () => {
    const { container } = mount();
    expect((container.querySelector('#provider-api-key') as HTMLInputElement).placeholder).toBe(
      '留空表示暂不配置',
    );
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent?.includes('测试连通'))).toBe(false);
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent?.includes('删除渠道'))).toBe(false);
  });
});

describe('ProviderDrawer · edit mode', () => {
  it('shows the edit title, the badge and the keep-key placeholder', () => {
    const { container } = mount({ mode: 'edit', provider: provider() });
    expect(container.textContent).toContain('编辑供应商渠道');
    expect(container.textContent).toContain('供应商渠道');
    expect((container.querySelector('#provider-api-key') as HTMLInputElement).placeholder).toBe(
      '留空表示保留原密钥',
    );
  });

  it('uses the "暂不配置" placeholder when editing a channel with no stored key', () => {
    const { container } = mount({ mode: 'edit', provider: provider({ hasApiKey: false }) });
    expect((container.querySelector('#provider-api-key') as HTMLInputElement).placeholder).toBe(
      '留空表示暂不配置',
    );
  });

  it('reuses the connectivity probe through onTest and shows the Chinese result', () => {
    const onTest = vi.fn();
    const { container } = mount({
      mode: 'edit',
      provider: provider(),
      onTest,
      testState: { busy: false, ok: true, message: '连通成功' },
    });
    expect(container.textContent).toContain('连通成功');
    act(() => buttonByText(container, '测试连通').click());
    expect(onTest).toHaveBeenCalledTimes(1);
  });

  it('shows 测试中… and disables the test button while probing', () => {
    const { container } = mount({
      mode: 'edit',
      provider: provider(),
      onTest: vi.fn(),
      testState: { busy: true },
    });
    const busy = buttonByText(container, '测试中…');
    expect(busy.disabled).toBe(true);
  });

  it('calls onDelete from the footer-left 删除渠道 button (never deletes itself)', () => {
    const onDelete = vi.fn();
    const { container } = mount({ mode: 'edit', provider: provider(), onDelete });
    act(() => buttonByText(container, '删除渠道').click());
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('calls onClose on Escape', () => {
    const { onClose } = mount({ mode: 'edit', provider: provider() });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
