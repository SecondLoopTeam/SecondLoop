// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowSummary } from '@secondloop/core';
import { WorkflowMenu } from './ShellMenus.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Array<ReturnType<typeof createRoot>> = [];

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(async () => {
  for (const root of mountedRoots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function workflow(graphId: string, name: string): WorkflowSummary {
  return { graphId, name, createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z', nodeCount: 1 };
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

function buttonByLabel(container: HTMLElement, label: string): HTMLButtonElement {
  const match = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (match === null) throw new Error(`button not found by label: ${label}`);
  return match;
}

async function mount(
  onRename = vi.fn(),
  onDelete = vi.fn(),
  workflows: WorkflowSummary[] = [workflow('g1', '工作流一'), workflow('g2', '工作流二')],
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      <WorkflowMenu
        workflows={workflows}
        activeGraphId="g1"
        onSelect={() => undefined}
        onCreate={() => undefined}
        onRename={onRename}
        onDelete={onDelete}
        onClose={() => undefined}
      />,
    );
  });
  return { container, onRename, onDelete };
}

describe('WorkflowMenu rename uses inline editing, not prompt()', () => {
  it('edits in place and commits on Enter', async () => {
    const promptSpy = vi.fn(() => 'should-not-use');
    vi.stubGlobal('prompt', promptSpy);
    const { container, onRename } = await mount();

    await act(async () => {
      buttonByLabel(container, '重命名 工作流一').click();
    });
    expect(promptSpy).not.toHaveBeenCalled();

    const input = container.querySelector<HTMLInputElement>('input[aria-label="重命名 工作流一"]');
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, '新名字');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onRename).toHaveBeenCalledWith('g1', '新名字');
    expect(container.querySelector('input')).toBeNull();
  });

  it('cancels on Escape without submitting', async () => {
    const { container, onRename } = await mount();
    await act(async () => {
      buttonByLabel(container, '重命名 工作流一').click();
    });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="重命名 工作流一"]');
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onRename).not.toHaveBeenCalled();
    expect(container.querySelector('input')).toBeNull();
  });

  it('rejects a blank name and does not submit an unchanged name', async () => {
    const { container, onRename } = await mount();
    await act(async () => {
      buttonByLabel(container, '重命名 工作流一').click();
    });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="重命名 工作流一"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, '   ');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    // Blank is rejected: the field stays open and nothing is submitted.
    expect(onRename).not.toHaveBeenCalled();
    expect(container.querySelector('input')).not.toBeNull();
    expect(container.textContent).toContain('工作流名称不能为空');

    // Now restore the original name and press Enter: still no rename.
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, '工作流一');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onRename).not.toHaveBeenCalled();
  });
});

describe('WorkflowMenu shows the full name on hover (Issue #41 scene 12)', () => {
  it('puts the untruncated workflow name in the name span title', async () => {
    const longName = '这是一个被手动改成非常非常长的正式工作流名称用于悬停查看全称';
    const { container } = await mount(vi.fn(), vi.fn(), [workflow('g1', longName)]);
    const span = Array.from(container.querySelectorAll('span')).find(
      (candidate) => candidate.textContent === longName,
    );
    expect(span).toBeDefined();
    expect(span?.getAttribute('title')).toBe(longName);
    expect(span?.className).toContain('truncate');
  });
});

describe('WorkflowMenu delete uses the shared ConfirmDialog', () => {
  it('asks in a custom layer before deleting, never a native confirm', async () => {
    const confirmSpy = vi.fn(() => true);
    vi.stubGlobal('confirm', confirmSpy);
    const { container, onDelete } = await mount();

    await act(async () => {
      buttonByLabel(container, '删除 工作流一').click();
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    const dialog = container.querySelector('[role="alertdialog"][aria-label="删除工作流"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('确定要删除工作流「工作流一」吗？');

    await act(async () => {
      buttonByText(dialog as HTMLElement, '删除').click();
    });
    expect(onDelete).toHaveBeenCalledWith('g1');
  });
});
