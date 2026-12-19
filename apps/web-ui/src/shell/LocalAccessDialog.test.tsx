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

import { LocalAccessDialog } from './LocalAccessDialog.js';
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
  overrides: Partial<React.ComponentProps<typeof LocalAccessDialog>> = {},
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
      <LocalAccessDialog
        runId="run-1"
        nodeId="step-1"
        attempt={1}
        browserSessionId="sess-1"
        checkpointId="cp-1"
        origin="http://localhost:3000"
        stepLabel="读取本地订单"
        reason="该步骤需要访问本地开发服务器"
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

describe('LocalAccessDialog', () => {
  it('shows the full origin, step name and Chinese explanation with three decisions', async () => {
    const { container } = await mount();
    expect(container.querySelector('[role="dialog"][aria-label="本地地址访问授权"]')).not.toBeNull();
    expect(container.textContent).toContain('http://localhost:3000');
    expect(container.textContent).toContain('读取本地订单');
    expect(container.textContent).toContain('该步骤需要访问本地开发服务器');
    for (const label of ['仅本次允许', '允许并记住该地址', '拒绝访问']) {
      expect(buttonByText(container, label)).toBeTruthy();
    }
  });

  it.each([
    ['仅本次允许', 'allow_once'],
    ['允许并记住该地址', 'allow_remember'],
    ['拒绝访问', 'deny'],
  ] as const)('sends %s through the unified decision API', async (label, decision) => {
    const { container, onClose, onResolved } = await mount();
    await act(async () => {
      buttonByText(container, label).click();
    });
    await flush();
    expect(apiMocks.submitInterruptionDecision).toHaveBeenCalledWith('sess-1', {
      checkpointKind: 'local_network_access',
      decision,
      checkpointId: 'cp-1',
    });
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('derives the origin from host/port/protocol when origin is absent', async () => {
    const { container } = await mount({
      origin: undefined,
      protocol: 'https:',
      host: '192.168.1.20',
      port: 8443,
    });
    expect(container.textContent).toContain('https://192.168.1.20:8443');
  });

  it('shows a Chinese error and keeps the dialog open when the decision fails', async () => {
    apiMocks.submitInterruptionDecision.mockRejectedValue(new Error('网络开小差了'));
    const { container, onClose } = await mount();
    await act(async () => {
      buttonByText(container, '仅本次允许').click();
    });
    await flush();
    expect(container.textContent).toContain('网络开小差了');
    expect(onClose).not.toHaveBeenCalled();
  });


  it('shows an expired notice instead of dead decision buttons for a suspended checkpoint', async () => {
    const { container, onClose } = await mount({ suspended: true });
    expect(container.textContent).toContain('该授权请求已超时失效');
    expect(container.querySelectorAll('button')).toHaveLength(2); // close icon + 关闭
    await act(async () => {
      buttonByText(container, '关闭').click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(apiMocks.submitInterruptionDecision).not.toHaveBeenCalled();
  });

  it('owns Escape while open and releases it on unmount', async () => {
    const { container, onClose } = await mount();
    expect(escapeScopeDepth()).toBe(1);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
