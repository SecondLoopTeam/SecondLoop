// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  submitInterruptionDecision: vi.fn(),
}));

vi.mock('../api.js', () => ({
  submitInterruptionDecision: apiMocks.submitInterruptionDecision,
}));

import { SensitiveActionDialog } from './SensitiveActionDialog.js';
import { escapeScopeDepth } from './modal-escape-scope.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

async function flush(times = 10): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  apiMocks.submitInterruptionDecision.mockReset();
  apiMocks.submitInterruptionDecision.mockResolvedValue({ ok: true, resolved: true });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function mount(
  overrides: Partial<React.ComponentProps<typeof SensitiveActionDialog>> = {},
): Promise<{
  container: HTMLDivElement;
  onClose: ReturnType<typeof vi.fn>;
  onResolved: ReturnType<typeof vi.fn>;
}> {
  const onClose = vi.fn();
  const onResolved = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <SensitiveActionDialog
        runId="run-1"
        nodeId="step-1"
        attempt={1}
        browserSessionId="sess-1"
        checkpointId="cp-2"
        action="点击「确认支付」"
        targetSite="shop.example.com"
        intent="完成订单支付"
        elementSummary="按钮：确认支付"
        stepLabel="下单结算"
        onClose={onClose}
        onResolved={onResolved}
        {...overrides}
      />,
    );
  });
  await flush();
  return { container, onClose, onResolved };
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

describe('SensitiveActionDialog', () => {
  it('shows target site, action summary and intent in plain Chinese', async () => {
    const { container } = await mount();
    expect(container.querySelector('[role="dialog"][aria-label="高危操作确认"]')).not.toBeNull();
    expect(container.textContent).toContain('确认执行高危操作');
    expect(container.textContent).toContain('shop.example.com');
    expect(container.textContent).toContain('点击「确认支付」');
    expect(container.textContent).toContain('完成订单支付');
    expect(container.textContent).toContain('下单结算');
    expect(buttonByText(container, '确认执行')).toBeTruthy();
    expect(buttonByText(container, '取消')).toBeTruthy();
  });

  it.each([
    ['确认执行', 'approve'],
    ['取消', 'cancel'],
  ] as const)('sends %s through the unified decision API', async (label, decision) => {
    const { container, onClose, onResolved } = await mount();
    await act(async () => {
      buttonByText(container, label).click();
    });
    await flush();
    expect(apiMocks.submitInterruptionDecision).toHaveBeenCalledWith('sess-1', {
      checkpointKind: 'sensitive_action',
      decision,
      checkpointId: 'cp-2',
    });
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows a Chinese error when the decision fails', async () => {
    apiMocks.submitInterruptionDecision.mockRejectedValue(new Error('请求失败，请重试'));
    const { container, onClose } = await mount();
    await act(async () => {
      buttonByText(container, '确认执行').click();
    });
    await flush();
    expect(container.textContent).toContain('请求失败，请重试');
    expect(onClose).not.toHaveBeenCalled();
  });


  it('shows an expired notice instead of dead decision buttons for a suspended checkpoint', async () => {
    const { container, onClose } = await mount({ suspended: true });
    expect(container.textContent).toContain('该确认请求已超时失效');
    expect(container.querySelectorAll('button')).toHaveLength(2); // close icon + 关闭
    await act(async () => {
      buttonByText(container, '关闭').click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(apiMocks.submitInterruptionDecision).not.toHaveBeenCalled();
  });

  it('owns Escape while open and releases it on unmount', async () => {
    const { onClose } = await mount();
    expect(escapeScopeDepth()).toBe(1);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
