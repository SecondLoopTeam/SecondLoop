// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from './CommandPalette.js';
import type { PaletteCommand } from './command-filter.js';

const COMMANDS: PaletteCommand[] = [
  { id: 'action:run', group: 'action', title: '运行整图', keywords: ['run'], hint: '⌘⏎' },
  { id: 'action:tidy', group: 'action', title: '整理画布', keywords: ['tidy'], hint: '⇧⌥F' },
  { id: 'node:n1', group: 'goto-node', title: '封面图', keywords: ['产物'] },
  { id: 'workflow:g1', group: 'switch', title: '小红书图文（2 个节点）', keywords: ['工作流'] },
  { id: 'run:r1', group: 'switch', title: '第 14 次 · 待拍板', keywords: ['运行历史'] },
];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const containers: HTMLElement[] = [];

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  await act(async () => {
    root.render(element);
  });
  return container;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  for (const container of containers.splice(0)) container.remove();
});

describe('CommandPalette', () => {
  it('renders nothing when closed', async () => {
    const container = await mount(
      <CommandPalette open={false} commands={COMMANDS} onClose={() => undefined} onExecute={() => undefined} />,
    );
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('renders all three group headings and their commands when open', async () => {
    const container = await mount(
      <CommandPalette open commands={COMMANDS} onClose={() => undefined} onExecute={() => undefined} />,
    );

    expect(container.textContent).toContain('常用操作');
    expect(container.textContent).toContain('跳转到节点');
    expect(container.textContent).toContain('切换工作流 / 运行历史');
    expect(container.textContent).toContain('运行整图');
    expect(container.textContent).toContain('封面图');
    expect(container.textContent).toContain('第 14 次 · 待拍板');
    // All five commands are listed.
    expect(container.querySelectorAll('[data-command-id]')).toHaveLength(COMMANDS.length);
  });

  it('shows a Chinese empty state when nothing matches', async () => {
    const container = await mount(
      <CommandPalette open commands={[]} onClose={() => undefined} onExecute={() => undefined} />,
    );
    expect(container.textContent).toContain('没有匹配的命令');
    expect(container.querySelector('[data-command-id]')).toBeNull();
  });

  it('executes a command by id when clicked', async () => {
    const onExecute = vi.fn();
    const container = await mount(
      <CommandPalette open commands={COMMANDS} onClose={() => undefined} onExecute={onExecute} />,
    );

    const target = container.querySelector<HTMLButtonElement>('[data-command-id="action:tidy"]');
    expect(target).not.toBeNull();
    await act(async () => {
      target?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onExecute).toHaveBeenCalledWith('action:tidy');
  });

  it('closes on Escape', async () => {
    const onClose = vi.fn();
    const container = await mount(
      <CommandPalette open commands={COMMANDS} onClose={onClose} onExecute={() => undefined} />,
    );

    const input = container.querySelector('input');
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('refuses Enter while an IME composition is active (F5)', async () => {
    const onExecute = vi.fn();
    const container = await mount(
      <CommandPalette open commands={COMMANDS} onClose={() => undefined} onExecute={onExecute} />,
    );

    const input = container.querySelector('input');
    await act(async () => {
      // The candidate list's confirm Enter arrives mid-composition; it must not run the
      // highlighted command (which could be 运行整图).
      input?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }),
      );
    });

    expect(onExecute).not.toHaveBeenCalled();
  });

  it('refuses the legacy keyCode 229 Enter from an IME (F5)', async () => {
    const onExecute = vi.fn();
    const container = await mount(
      <CommandPalette open commands={COMMANDS} onClose={() => undefined} onExecute={onExecute} />,
    );

    const input = container.querySelector('input');
    const composing = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
    // Browsers that predate `isComposing` report 229 for a composition Enter.
    Object.defineProperty(composing, 'keyCode', { value: 229 });
    await act(async () => {
      input?.dispatchEvent(composing);
    });

    expect(onExecute).not.toHaveBeenCalled();
  });
});
