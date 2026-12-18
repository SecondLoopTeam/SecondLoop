// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from './ConfirmDialog.js';
import { escapeScopeDepth } from './modal-escape-scope.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mountedRoots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of mountedRoots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function mount(props: {
  onConfirm?: () => void;
  onCancel?: () => void;
  busy?: boolean;
  error?: string;
}) {
  const onConfirm = vi.fn(props.onConfirm);
  const onCancel = vi.fn(props.onCancel);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      <ConfirmDialog
        title="删除工作流"
        message="确定要删除工作流「调研」吗？删除后无法恢复。"
        confirmLabel="删除"
        tone="danger"
        {...(props.busy === undefined ? {} : { busy: props.busy })}
        {...(props.error === undefined ? {} : { error: props.error })}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
  });
  return { container, onConfirm, onCancel };
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

describe('ConfirmDialog', () => {
  it('is an accessible alertdialog and runs confirm / cancel', async () => {
    const { container, onConfirm, onCancel } = await mount({});
    expect(container.querySelector('[role="alertdialog"][aria-label="删除工作流"]')).not.toBeNull();
    expect(container.textContent).toContain('确定要删除工作流「调研」吗？删除后无法恢复。');

    await act(async () => {
      buttonByText(container, '删除').click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);

    await act(async () => {
      buttonByText(container, '取消').click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('owns Escape and hands it back on close', async () => {
    const { onCancel } = await mount({});
    expect(escapeScopeDepth()).toBe(1);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('does not cancel on Escape while busy, and disables both actions', async () => {
    const { container, onCancel } = await mount({ busy: true });
    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('shows a failure inside the layer instead of a native alert', async () => {
    const { container } = await mount({ error: '删除失败，请稍后重试' });
    expect(container.textContent).toContain('删除失败，请稍后重试');
  });
});
