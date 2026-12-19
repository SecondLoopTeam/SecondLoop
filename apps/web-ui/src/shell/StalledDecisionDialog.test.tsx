// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StalledDecisionDialog, type StalledDecisionClient } from './StalledDecisionDialog.js';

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

function fakeClient(): StalledDecisionClient {
  return {
    decide: vi.fn(async () => ({ ok: true })),
    issueTicket: vi.fn(async (sessionId: string) => ({
      sessionId,
      embedUrl: 'https://x/embed?readOnly=true',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })),
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(
  client: StalledDecisionClient = fakeClient(),
  over: Partial<Parameters<typeof StalledDecisionDialog>[0]> = {},
): Promise<{
  container: HTMLElement;
  client: StalledDecisionClient;
  onTakeover: ReturnType<typeof vi.fn>;
  onResolved: ReturnType<typeof vi.fn>;
}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const onTakeover = vi.fn();
  const onResolved = vi.fn();
  await act(async () => {
    root.render(
      <StalledDecisionDialog
        runId="run-1"
        nodeId="step-1"
        attempt={2}
        stepLabel="抓取抖音竞品"
        stallReason="连续 6 次操作后页面没有实质变化"
        recentActions={['向下滚动页面', '向下滚动页面']}
        deadlineAtMs={Date.now() + 9 * 60_000}
        client={client}
        onTakeover={onTakeover}
        onResolved={onResolved}
        onDismiss={() => undefined}
        {...over}
      />,
    );
  });
  await flush();
  return { container, client, onTakeover, onResolved };
}

describe('StalledDecisionDialog 2A three choices', () => {
  it('shows the stall reason, recent actions and exactly the three decision buttons', async () => {
    const { container } = await mount();
    expect(container.textContent).toContain('疑似卡住，需要人工介入');
    expect(container.textContent).toContain('连续 6 次操作后页面没有实质变化');
    expect(container.textContent).toContain('向下滚动页面');
    expect(container.querySelector('[data-stalled-action="takeover"]')?.textContent).toContain('人工接管');
    expect(container.querySelector('[data-stalled-action="hint"]')?.textContent).toContain('给一句提示继续');
    expect(container.querySelector('[data-stalled-action="stop"]')?.textContent).toContain('停止运行');
    // The deadline line is present, in Chinese.
    expect(container.querySelector('[data-stalled-deadline="true"]')?.textContent).toContain('自动安全停止');
  });

  it('routes 人工接管 through the takeover decision and hands the session to the shell', async () => {
    const { container, client, onTakeover } = await mount();
    await act(async () => {
      container.querySelector<HTMLElement>('[data-stalled-action="takeover"]')?.click();
    });
    await flush();
    expect((client.decide as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('run-1', 'step-1', {
      decision: 'takeover',
      attempt: 2,
    });
    expect(onTakeover).toHaveBeenCalled();
  });

  it('lets the operator send a one-line hint to continue', async () => {
    const { container, client, onResolved } = await mount();
    await act(async () => {
      container.querySelector<HTMLElement>('[data-stalled-action="hint"]')?.click();
    });
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-stalled-hint-input="true"]');
    expect(textarea).not.toBeNull();
    await act(async () => {
      if (textarea !== null) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        setter?.call(textarea, '先关掉登录弹窗再往下滚');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    await act(async () => {
      container.querySelector<HTMLElement>('[data-stalled-action="continue"]')?.click();
    });
    await flush();
    expect((client.decide as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('run-1', 'step-1', {
      decision: 'continue',
      attempt: 2,
      hint: '先关掉登录弹窗再往下滚',
    });
    expect(onResolved).toHaveBeenCalled();
  });

  it('stops the run cleanly', async () => {
    const { container, client, onResolved } = await mount();
    await act(async () => {
      container.querySelector<HTMLElement>('[data-stalled-action="stop"]')?.click();
    });
    await flush();
    expect((client.decide as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('run-1', 'step-1', {
      decision: 'stop',
      attempt: 2,
    });
    expect(onResolved).toHaveBeenCalled();
  });
});
