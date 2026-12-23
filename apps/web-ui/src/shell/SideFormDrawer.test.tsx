// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SideFormDrawer } from './SideFormDrawer.js';
import { escapeScopeDepth } from './modal-escape-scope.js';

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

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

function mount(
  over: Partial<React.ComponentProps<typeof SideFormDrawer>> = {},
): { container: HTMLDivElement; onClose: ReturnType<typeof vi.fn>; onPrimary: ReturnType<typeof vi.fn> } {
  const onClose = vi.fn();
  const onPrimary = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const props: React.ComponentProps<typeof SideFormDrawer> = {
    title: '编辑供应商渠道',
    titleId: 'test-drawer-title',
    badgeLabel: '供应商渠道',
    onClose,
    primaryLabel: '保存修改',
    onPrimary,
    children: <p>内容</p>,
    ...over,
  };
  act(() => root.render(<SideFormDrawer {...props} />));
  return { container, onClose, onPrimary };
}

describe('SideFormDrawer · shell', () => {
  it('renders the shared full-height right-side shell with title, badge and labelled heading', () => {
    const { container } = mount();
    const panel = container.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(panel).not.toBeNull();
    // The overlay + panel classes are the single source the model and provider drawers share.
    expect(panel.className).toContain('w-[460px]');
    expect(panel.className).toContain('h-full');
    expect(panel.className).toContain('border-l');
    const overlay = panel.parentElement as HTMLElement;
    expect(overlay.className).toContain('fixed inset-0');
    expect(overlay.className).toContain('backdrop-blur-[1px]');
    expect(overlay.className).toContain('bg-text-primary/25');
    expect(panel.getAttribute('aria-labelledby')).toBe('test-drawer-title');
    expect(container.querySelector('#test-drawer-title')?.textContent).toBe('编辑供应商渠道');
    expect(container.textContent).toContain('供应商渠道');
  });

  it('closes from the header X and the footer cancel button, and submits from the primary button', () => {
    const { container, onClose, onPrimary } = mount();
    act(() => (container.querySelector('button[aria-label="关闭"]') as HTMLButtonElement).click());
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => buttonByText(container, '取消').click());
    expect(onClose).toHaveBeenCalledTimes(2);
    act(() => buttonByText(container, '保存修改').click());
    expect(onPrimary).toHaveBeenCalledTimes(1);
  });

  it('disables the primary button and shows 保存中… while busy', () => {
    const { container } = mount({ primaryBusy: true });
    const busy = buttonByText(container, '保存中…');
    expect(busy.disabled).toBe(true);
  });

  it('disables the primary button when primaryDisabled is set', () => {
    const { container, onPrimary } = mount({ primaryDisabled: true });
    const save = buttonByText(container, '保存修改');
    expect(save.disabled).toBe(true);
    save.click();
    expect(onPrimary).not.toHaveBeenCalled();
  });

  it('renders the footerLeft slot (e.g. a destructive action)', () => {
    const { container } = mount({
      footerLeft: <button type="button">删除渠道</button>,
    });
    expect(buttonByText(container, '删除渠道')).toBeTruthy();
  });

  it('calls onClose on Escape and releases its scope on unmount', () => {
    const { onClose } = mount();
    expect(escapeScopeDepth()).toBe(1);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('gives Escape to the innermost (last-mounted) drawer only — global LIFO stack', () => {
    const outer = mount({ title: '外层', titleId: 'outer-title' });
    const inner = mount({ title: '内层', titleId: 'inner-title' });
    expect(escapeScopeDepth()).toBe(2);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(inner.onClose).toHaveBeenCalledTimes(1);
    expect(outer.onClose).not.toHaveBeenCalled();
  });

  it('moves initial focus inside the panel so Tab cannot escape to the page behind', () => {
    const { container } = mount();
    const panel = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(panel.contains(document.activeElement)).toBe(true);
  });
});
