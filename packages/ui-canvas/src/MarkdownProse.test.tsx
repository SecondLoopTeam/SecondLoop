// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownProse } from './MarkdownProse.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ unmount(): void }> = [];

afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
});

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

describe('MarkdownProse', () => {
  it('typesets a GFM table into a real table instead of showing the pipe syntax', async () => {
    const container = await mount(
      <MarkdownProse
        content={'| 名称 | 数量 |\n| --- | --- |\n| 苹果 | 2 |\n| 梨 | 3 |'}
        density="drawer"
      />,
    );
    expect(container.querySelector('table')).not.toBeNull();
    expect(container.querySelectorAll('tbody tr').length).toBe(2);
    const text = container.textContent ?? '';
    expect(text).not.toContain('|---|');
    expect(text).not.toContain('---');
    expect(text).toContain('苹果');
  });

  it('wraps a wide table in an outer overflow-x-auto scroller on card density too', async () => {
    const container = await mount(
      <MarkdownProse
        content={'| 名称 | 说明 | 数量 | 备注 |\n| --- | --- | --- | --- |\n| 苹果 | 很长的说明 | 2 | 无 |'}
        density="card"
      />,
    );
    const table = container.querySelector('table');
    expect(table).not.toBeNull();
    const wrapper = table?.parentElement;
    expect(wrapper?.className).toContain('overflow-x-auto');
    expect(wrapper?.className).not.toContain('overflow-hidden');
    // The horizontal scroller must opt out of React Flow's wheel zoom and node drag.
    expect(wrapper?.className).toContain('nowheel');
    expect(wrapper?.className).toContain('nodrag');
    expect(wrapper?.className).toContain('nopan');
  });

  it('opens links in a new tab without an opener', async () => {
    const container = await mount(
      <MarkdownProse content={'[官网](https://example.com/a?b=1)'} density="card" />,
    );
    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute('target')).toBe('_blank');
    expect(anchor?.getAttribute('rel')).toContain('noopener');
    expect(anchor?.getAttribute('rel')).toContain('noreferrer');
    expect(anchor?.getAttribute('href')).toBe('https://example.com/a?b=1');
  });

  it('drops a javascript: link instead of making it live', async () => {
    const container = await mount(
      <MarkdownProse content={'[点我](javascript:alert(1))'} density="card" />,
    );
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('点我');
  });

  it('shows raw HTML as literal text, never as elements', async () => {
    const container = await mount(
      <MarkdownProse
        content={'<script>alert(1)</script>\n\n<img src="x" onerror="alert(2)">\n\n正文'}
        density="card"
      />,
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    const text = container.textContent ?? '';
    expect(text).toContain('<script>');
    expect(text).toContain('onerror');
  });

  it('says 暂无内容 for an empty body', async () => {
    const container = await mount(<MarkdownProse content={'   '} density="card" />);
    expect(container.textContent).toContain('暂无内容');
  });

  it('clamps the card without an internal scroll area and fades only when it overflows', async () => {
    const short = await mount(
      <MarkdownProse content={'# 标题\n\n正文'} density="card" />,
    );
    const root = short.querySelector('[data-markdown-prose]');
    expect(root).not.toBeNull();
    expect(root?.className).toContain('max-h-[156px]');
    expect(root?.className).toContain('overflow-hidden');
    // Short content fits in the clamped box, so it must not be washed out.
    expect(root?.className).not.toContain('card-text-fade');
    expect(root?.className).not.toContain('nowheel');
    expect(root?.className).not.toContain('overflow-y-auto');

    // When the content is taller than the box the fade is applied.
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    const originalScroll = Object.getOwnPropertyDescriptor(proto, 'scrollHeight');
    const originalClient = Object.getOwnPropertyDescriptor(proto, 'clientHeight');
    Object.defineProperty(proto, 'scrollHeight', { configurable: true, get: () => 320 });
    Object.defineProperty(proto, 'clientHeight', { configurable: true, get: () => 156 });
    try {
      const tall = await mount(
        <MarkdownProse content={'# 长文\n\n第一段\n\n第二段\n\n第三段'} density="card" />,
      );
      expect(tall.querySelector('[data-markdown-prose]')?.className).toContain('card-text-fade');
    } finally {
      if (originalScroll === undefined) delete proto.scrollHeight;
      else Object.defineProperty(proto, 'scrollHeight', originalScroll);
      if (originalClient === undefined) delete proto.clientHeight;
      else Object.defineProperty(proto, 'clientHeight', originalClient);
    }
  });

  it('draws a fenced block once: pre owns border and padding, inner code drops the inline chrome (P2-4)', async () => {
    const container = await mount(
      <MarkdownProse
        content={'行内 `code` 与\n\n```\nconst plain = 1;\n```\n\n```ts\nconst typed = 2;\n```'}
        density="drawer"
      />,
    );

    const inline = container.querySelector('p code');
    expect(inline).not.toBeNull();
    expect(inline?.className).toContain('border');
    expect(inline?.className).toContain('bg-md-code-bg');
    expect(inline?.className).toContain('px-1');

    const pres = Array.from(container.querySelectorAll('pre'));
    expect(pres.length).toBe(2);
    for (const pre of pres) {
      expect(pre.className).toContain('border');
      expect(pre.className).toContain('bg-md-code-bg');
      expect(pre.className).toContain('p-2');
      const code = pre.querySelector('code');
      expect(code).not.toBeNull();
      // The inner code must not repeat the frame or padding the pre already draws.
      expect(code?.className).not.toContain('border');
      expect(code?.className).not.toContain('bg-md-code-bg');
      expect(code?.className).not.toContain('px-1');
      expect(code?.className).not.toContain('rounded');
    }
  });

  it('stops a link click from bubbling to a card open handler', async () => {
    const parentClick = vi.fn();
    const container = await mount(
      <div onClick={parentClick}>
        <MarkdownProse content={'[官网](https://example.com/a)'} density="card" />
      </div>,
    );
    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();
    anchor?.addEventListener('click', (event) => event.preventDefault());
    await act(async () => {
      anchor?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(parentClick).not.toHaveBeenCalled();
  });
});