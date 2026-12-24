// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpServerDrawer } from './McpServerDrawer.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Issue #93: 「用途说明（供 AI 选型参考）」 is a multi-line textarea, not a single-line input,
 * so an operator can write a useful selection hint for the AI. The value must still travel on
 * submit unchanged.
 */

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

function setValue(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function mount(onSubmit: (draft: unknown) => void): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <McpServerDrawer
        mode="create"
        busy={false}
        error={null}
        onSubmit={onSubmit}
        onClose={() => undefined}
      />,
    );
  });
  return container;
}

describe('McpServerDrawer — 用途说明 textarea', () => {
  it('renders a 3-row resizable textarea that commits the typed description', async () => {
    const onSubmit = vi.fn();
    const container = await mount(onSubmit);

    const desc = container.querySelector<HTMLTextAreaElement>('#mcp-desc');
    expect(desc).not.toBeNull();
    expect(desc?.tagName).toBe('TEXTAREA');
    expect(Number(desc?.rows)).toBe(3);
    expect(desc?.className).toContain('resize-y');
    expect(desc?.placeholder).toBe('一句话说明这个服务器能做什么');

    setValue(container.querySelector<HTMLInputElement>('#mcp-name')!, 'Notion 官方 MCP');
    setValue(container.querySelector<HTMLInputElement>('#mcp-url')!, 'https://mcp.notion.com/mcp');
    const description = '检索团队 Notion 知识库与数据库页面\n供 AI 选型参考';
    setValue(desc!, description);

    const save = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === '保存',
    );
    expect(save).not.toBeUndefined();
    act(() => {
      save?.click();
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    const draft = onSubmit.mock.calls[0]?.[0] as { description?: string };
    expect(draft.description).toBe(description);
  });
});
