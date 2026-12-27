// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactContentPanel } from './ArtifactContentPanel.js';
import type { ArtifactContentModel } from './model.js';

/**
 * Behavioural contracts for the shared dispatcher (Issue #168, Spec P1.5 / P1.6).
 *
 * These need a real DOM because they turn on React state lifecycles: an async body that lands
 * after first paint must seed the draft; edits must flow through the *draft*, not a stale
 * `model.json`; malformed raw JSON must read as invalid; and the album download must follow the
 * selected picture. ArtifactContentPanel's SSR contracts live in artifact-content-panel.test.tsx.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: ReturnType<typeof createRoot>; container: HTMLDivElement }> = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  vi.restoreAllMocks();
});

function mount(model: ArtifactContentModel, over: Partial<React.ComponentProps<typeof ArtifactContentPanel>> = {}) {
  const onChange = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<ArtifactContentPanel model={model} onChange={onChange} {...over} />);
  });
  mounted.push({ root, container });
  return {
    container,
    onChange,
    rerender(next: ArtifactContentModel, nextOver: Partial<React.ComponentProps<typeof ArtifactContentPanel>> = {}) {
      act(() => {
        root.render(<ArtifactContentPanel model={next} onChange={onChange} {...over} {...nextOver} />);
      });
    },
  };
}

async function typeValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input) as object, 'value');
  await act(async () => {
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => (button.textContent ?? '').trim() === text,
  );
}

describe('异步正文切换：loading → 真实正文（P1.5）', () => {
  it('markdown 从 loading 空正文变为 loaded 时用真实正文初始化', () => {
    const { container, rerender } = mount({ media: 'markdown', text: '', loading: true });
    expect(container.textContent).toContain('这个产物还没有正文。');
    rerender({ media: 'markdown', text: 'loaded body' });
    expect(container.textContent).toContain('loaded body');
  });

  it('外部刷新不冲掉用户未保存的脏稿', async () => {
    const { container, onChange, rerender } = mount({ media: 'markdown', text: 'v1' });
    // Switch to raw and edit → dirty.
    act(() => {
      buttonByText(container, '原文编辑')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const textarea = container.querySelector('[data-artifact-raw-editor]') as HTMLTextAreaElement;
    await typeValue(textarea, 'my dirty edit');
    expect(onChange).toHaveBeenCalled();
    // A non-reset external refresh must not clobber the dirty draft.
    rerender({ media: 'markdown', text: 'v2 server' });
    const after = container.querySelector('[data-artifact-raw-editor]') as HTMLTextAreaElement;
    expect(after.value).toBe('my dirty edit');
  });
});

describe('表单 / 校验以当前 draft 为准（P1.5）', () => {
  it('model.json 提供后编辑仍然写回 draft，不读旧 model.json', async () => {
    const { container, onChange } = mount({ media: 'json', json: { a: 1 } });
    const input = container.querySelector('input[data-json-field="a"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    await typeValue(input, '2');
    expect(onChange).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(onChange.mock.calls[0]?.[0] as string) as { a: number };
    expect(payload.a).toBe(2);
  });

  it('原文改成非法 JSON 时报校验错误、且不静默判有效', async () => {
    const { container } = mount({ media: 'json', text: '{"a":1}' });
    act(() => {
      container.querySelector('[data-artifact-tab="raw"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const editor = container.querySelector('[data-json-raw-editor]') as HTMLTextAreaElement;
    expect(editor).not.toBeNull();
    await typeValue(editor, '{"a":}');
    expect(container.querySelector('[data-json-raw-error]')).not.toBeNull();
  });
});

describe('相册下载跟随当前选中项 & items 使用（P1.6）', () => {
  it('仅有 mediaUrls 的多图相册：切换后下载当前选中张', async () => {
    const openSpy = vi.spyOn(globalThis, 'open').mockImplementation(() => null as never);
    const { container } = mount({ media: 'image', mediaUrls: ['/storage/1.png', '/storage/2.png'] });
    expect(container.querySelector('[data-image-album="true"]')).not.toBeNull();
    // Select the second thumbnail.
    act(() => {
      container.querySelector('[aria-label="查看第 2 张"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    act(() => {
      buttonByText(container, '下载')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(openSpy).toHaveBeenCalledWith('/storage/2.png', '_blank', 'noopener,noreferrer');
  });

  it('模型只用 items 描述多图时也成相册', () => {
    const { container } = mount({
      media: 'image',
      items: [
        { url: '/i/1.png', name: '一' },
        { url: '/i/2.png', name: '二' },
      ],
    });
    expect(container.querySelector('[data-image-album="true"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-image-album="true"] button').length).toBe(2);
  });
});

describe('无基线时 initialTab=compare 回退正常阅读（P1.3）', () => {
  it('markdown 无 aiOriginal 时 initialTab=compare 落到可读排版', () => {
    const { container } = mount({ media: 'markdown', text: '正文' }, { initialTab: 'compare' });
    expect(container.querySelector('[data-artifact-tab="compare"]')).toBeNull();
    expect(container.textContent).toContain('正文');
  });
});
