// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  startBrowserLoginSession: vi.fn(),
  issueBrowserLiveViewTicket: vi.fn(),
  completeBrowserLogin: vi.fn(),
  createBrowserProfile: vi.fn(),
  submitInterruptionDecision: vi.fn(),
  releaseBrowserSession: vi.fn(),
  resumeBrowserCheckpoint: vi.fn(),
  abortBrowserCheckpoint: vi.fn(),
  getBrowserSessionWindow: vi.fn(),
  postBrowserSessionWindow: vi.fn(),
}));

vi.mock('../api.js', () => ({ ...apiMocks }));

import type { ProjectedBrowserWindowState } from '@secondloop/ui-canvas';
import { BrowserLoginDrawer } from '../shell/BrowserLoginDrawer.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

beforeEach(() => {
  for (const mock of Object.values(apiMocks)) mock.mockReset();
  apiMocks.releaseBrowserSession.mockResolvedValue(undefined);
  apiMocks.abortBrowserCheckpoint.mockResolvedValue({ ok: true });
  apiMocks.submitInterruptionDecision.mockResolvedValue({ status: 'active', resolved: true, resumed: true });
  apiMocks.issueBrowserLiveViewTicket.mockResolvedValue({
    sessionId: 'sess-1',
    embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=t1',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  apiMocks.getBrowserSessionWindow.mockResolvedValue({
    window: { available: true, visible: true, state: 'normal' },
  });
  apiMocks.postBrowserSessionWindow.mockResolvedValue({
    window: { available: true, visible: true, state: 'normal' },
  });
  Object.defineProperty(window, 'secondloopDesktop', { configurable: true, value: {} });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  delete (window as Window & { secondloopDesktop?: unknown }).secondloopDesktop;
});

async function flush(times = 14): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function windowState(
  over: Partial<ProjectedBrowserWindowState> = {},
): ProjectedBrowserWindowState {
  return {
    sessionId: 'sess-1',
    state: 'normal',
    available: true,
    visible: true,
    ...over,
  };
}

async function mount(
  overrides: Partial<React.ComponentProps<typeof BrowserLoginDrawer>> = {},
): Promise<{
  container: HTMLDivElement;
  root: ReturnType<typeof createRoot>;
  onClose: ReturnType<typeof vi.fn>;
  onInPlaceResumed: ReturnType<typeof vi.fn>;
  rerender: (next: Partial<React.ComponentProps<typeof BrowserLoginDrawer>>) => Promise<void>;
}> {
  const onClose = vi.fn();
  const onInPlaceResumed = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  let props: React.ComponentProps<typeof BrowserLoginDrawer> = {
    runId: 'run-1',
    nodeId: 'step-1',
    attempt: 1,
    browserSessionId: 'sess-1',
    profileKey: 'github',
    checkpointId: 'cp-1',
    loginUrl: 'https://example.com/login',
    currentUrl: 'https://example.com/login',
    stepLabel: '登录后抓取',
    profileDisplayName: 'GitHub 账号',
    onClose,
    onInPlaceResumed,
    ...overrides,
  };
  await act(async () => {
    root.render(<BrowserLoginDrawer {...props} />);
  });
  await flush();
  const rerender = async (
    next: Partial<React.ComponentProps<typeof BrowserLoginDrawer>>,
  ): Promise<void> => {
    props = { ...props, ...next };
    await act(async () => {
      root.render(<BrowserLoginDrawer {...props} />);
    });
    await flush();
  };
  return { container, root, onClose, onInPlaceResumed, rerender };
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

describe('BrowserLoginDrawer · desktop R1 fixes', () => {
  it('P1-10: a newer SSE windowState overrides the initial GET snapshot (recoverable user_closed wins)', async () => {
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: true, state: 'normal' },
    });
    const { container, rerender } = await mount();
    expect(container.querySelector('[data-browser-dual-mode-overlay="detached"]')).not.toBeNull();
    await rerender({
      windowState: windowState({
        state: 'closed',
        available: true,
        visible: false,
        reason: 'user_closed',
      }),
    });
    expect(container.querySelector('[data-browser-dual-mode-bar="true"]')?.getAttribute(
      'data-browser-dual-mode-state',
    )).toBe('closed');
    expect(container.querySelector('[data-browser-dual-mode-overlay="closed"]')?.textContent).toContain(
      '独立浏览器窗口已关闭，当前登录态已尽量保存',
    );
  });

  it('P1-10: reopen success refreshes the embedUrl ticket returned by the server', async () => {
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: false, state: 'closed', reason: 'user_closed' },
    });
    apiMocks.postBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: true, state: 'normal' },
      ticket: {
        ticket: 't2',
        sessionId: 'sess-1',
        embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=t2',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    const { container } = await mount();
    await act(async () => {
      buttonByText(container, '重新打开浏览器会话').click();
    });
    await flush();
    expect(apiMocks.postBrowserSessionWindow).toHaveBeenCalledWith(
      'sess-1',
      { action: 'reopen' },
      expect.any(AbortSignal),
    );
    const frame = container.querySelector<HTMLIFrameElement>('iframe');
    expect(frame?.getAttribute('src')).toBe('/api/browser/sessions/sess-1/live-view?ticket=t2');
    expect(container.querySelector('[data-browser-dual-mode-overlay="closed"]')).toBeNull();
  });

  it('P1-12/P1-05: queued hand-back keeps the drawer open, tracks real GET position and finalizes on slot', async () => {
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: false, state: 'hidden' },
    });
    apiMocks.submitInterruptionDecision.mockResolvedValue({
      status: 'queued',
      resolved: true,
      resumed: true,
      queuePosition: 2,
    });
    const onHandbackQueued = vi.fn();
    const onHandbackSettled = vi.fn();
    const { container, onClose, onInPlaceResumed, rerender } = await mount({
      onHandbackQueued,
      onHandbackSettled,
    });
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: {
        available: true,
        visible: false,
        state: 'hidden',
        queued: true,
        queuePosition: 2,
      },
    });
    await act(async () => {
      buttonByText(container, '我已完成登录，继续运行').click();
    });
    await flush();
    expect(onClose).not.toHaveBeenCalled();
    expect(onHandbackQueued).toHaveBeenCalledWith('sess-1', 2);
    expect(container.querySelector('[data-login-handback-queue="true"]')?.textContent).toContain(
      '已保存登录态，正在等待浏览器空闲槽位继续运行…',
    );
    expect(
      container.querySelector('[data-login-handback-queue-position="true"]')?.textContent,
    ).toContain('当前排队第 2 位');

    await rerender({
      queued: true,
      queuePosition: 2,
      windowState: windowState({ state: 'hidden', visible: false }),
    });
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: false, state: 'hidden', queued: false },
    });
    await rerender({
      queued: false,
      queuePosition: null,
      windowState: windowState({ state: 'hidden', visible: false }),
    });
    expect(onHandbackSettled).toHaveBeenCalledWith('sess-1');
    expect(onInPlaceResumed).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('P1-12/P1-06: closing the queue notice settles UI and closes without promising backend cancel', async () => {
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: false, state: 'hidden' },
    });
    apiMocks.submitInterruptionDecision.mockResolvedValue({
      status: 'queued',
      resolved: true,
      resumed: true,
      queuePosition: 1,
    });
    const onHandbackSettled = vi.fn();
    const { container, onClose } = await mount({ onHandbackSettled });
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: {
        available: true,
        visible: false,
        state: 'hidden',
        queued: true,
        queuePosition: 1,
      },
    });
    await act(async () => {
      buttonByText(container, '我已完成登录，继续运行').click();
    });
    await flush();
    const dismiss = container.querySelector<HTMLButtonElement>(
      '[data-login-handback-cancel="true"]',
    );
    expect(dismiss?.textContent).toContain('关闭提示，排队继续');
    await act(async () => {
      dismiss?.click();
    });
    await flush();
    expect(onHandbackSettled).toHaveBeenCalledWith('sess-1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('P1-05: LoginDrawer settles when GET queued:false immediately and ignores another session event', async () => {
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: false, state: 'hidden' },
    });
    apiMocks.submitInterruptionDecision.mockResolvedValue({
      status: 'queued',
      resolved: true,
      resumed: true,
      queuePosition: 2,
    });
    const onHandbackSettled = vi.fn();
    const first = await mount({ onHandbackSettled });
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: false, state: 'hidden', queued: false },
    });
    await act(async () => {
      buttonByText(first.container, '我已完成登录，继续运行').click();
    });
    await flush();
    expect(apiMocks.getBrowserSessionWindow).toHaveBeenCalledWith('sess-1');
    expect(onHandbackSettled).toHaveBeenCalledWith('sess-1');
    expect(first.onClose).toHaveBeenCalledTimes(1);

    const second = await mount({
      onHandbackSettled: vi.fn(),
    });
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: {
        available: true,
        visible: false,
        state: 'hidden',
        queued: true,
        queuePosition: 2,
      },
    });
    await act(async () => {
      buttonByText(second.container, '我已完成登录，继续运行').click();
    });
    await flush();
    const callsBefore = apiMocks.getBrowserSessionWindow.mock.calls.length;
    await second.rerender({
      queued: false,
      queuePosition: null,
      windowState: windowState({
        sessionId: 'sess-2',
        state: 'closed',
        visible: false,
        reason: 'user_closed',
      }),
    });
    expect(apiMocks.getBrowserSessionWindow.mock.calls.length).toBe(callsBefore);
    expect(second.onClose).not.toHaveBeenCalled();
    expect(
      second.container.querySelector('[data-login-handback-queue-position="true"]')?.textContent,
    ).toContain('当前排队第 2 位');
  });

  it('P1-02: StrictMode initializes once (no stuck loading) and renders the login frame', async () => {
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: false, state: 'hidden' },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <React.StrictMode>
          <BrowserLoginDrawer
            runId="run-1"
            nodeId="step-1"
            attempt={1}
            browserSessionId="sess-1"
            profileKey="github"
            checkpointId="cp-1"
            loginUrl="https://example.com/login"
            currentUrl="https://example.com/login"
            stepLabel="登录后抓取"
            profileDisplayName="GitHub 账号"
            onClose={vi.fn()}
          />
        </React.StrictMode>,
      );
    });
    await flush();
    expect(apiMocks.issueBrowserLiveViewTicket).toHaveBeenCalledTimes(1);
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('/sessions/sess-1/');
    expect(container.textContent).not.toContain('正在拉起隔离的浏览器登录会话…');
  });

  it('P1-02: switching browserSessionId starts a new generation and discards the stale response', async () => {
    let resolveFirst: ((value: {
      sessionId: string;
      embedUrl: string;
      expiresAt: string;
    }) => void) | null = null;
    apiMocks.issueBrowserLiveViewTicket.mockImplementation((sessionId: string) => {
      if (sessionId === 'sess-1') {
        return new Promise<{
          sessionId: string;
          embedUrl: string;
          expiresAt: string;
        }>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        sessionId,
        embedUrl: `/api/browser/sessions/${sessionId}/live-view?ticket=t2`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    });
    const { container, rerender } = await mount();
    await rerender({ browserSessionId: 'sess-2' });
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('/sessions/sess-2/');
    await act(async () => {
      resolveFirst?.({
        sessionId: 'sess-1',
        embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=stale',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    });
    await flush();
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('/sessions/sess-2/');
  });

  it('P1-1 (R3): StrictMode stale fresh A only releases A and cannot claim B; unmount keeps B', async () => {
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: false, state: 'hidden' },
    });
    let resolveA: ((value: {
      sessionId: string;
      embedUrl: string;
      expiresAt: string;
    }) => void) | null = null;
    apiMocks.startBrowserLoginSession.mockImplementation((profileKey: string) => {
      if (profileKey === 'profile-a') {
        return new Promise<{
          sessionId: string;
          embedUrl: string;
          expiresAt: string;
        }>((resolve) => {
          resolveA = resolve;
        });
      }
      return Promise.resolve({
        sessionId: 'sess-b-fresh',
        embedUrl: '/api/browser/sessions/sess-b-fresh/live-view?ticket=tb',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    });
    apiMocks.issueBrowserLiveViewTicket.mockResolvedValue({
      sessionId: 'sess-b',
      embedUrl: '/api/browser/sessions/sess-b/live-view?ticket=tb',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let props: React.ComponentProps<typeof BrowserLoginDrawer> = {
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      profileKey: 'profile-a',
      checkpointId: 'cp-1',
      loginUrl: 'https://example.com/login',
      currentUrl: 'https://example.com/login',
      onClose: vi.fn(),
    };
    await act(async () => {
      root.render(
        <React.StrictMode>
          <BrowserLoginDrawer {...props} />
        </React.StrictMode>,
      );
    });
    await flush();
    expect(apiMocks.startBrowserLoginSession).toHaveBeenCalledTimes(1);
    expect(apiMocks.startBrowserLoginSession).toHaveBeenCalledWith('profile-a');

    props = { ...props, browserSessionId: 'sess-b' };
    await act(async () => {
      root.render(
        <React.StrictMode>
          <BrowserLoginDrawer {...props} />
        </React.StrictMode>,
      );
    });
    await flush();
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('/sessions/sess-b/');

    await act(async () => {
      resolveA?.({
        sessionId: 'sess-a',
        embedUrl: '/api/browser/sessions/sess-a/live-view?ticket=ta',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    });
    await flush();
    expect(apiMocks.releaseBrowserSession).toHaveBeenCalledTimes(1);
    expect(apiMocks.releaseBrowserSession).toHaveBeenCalledWith('sess-a');
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('/sessions/sess-b/');

    await act(async () => {
      root.unmount();
    });
    expect(apiMocks.releaseBrowserSession).toHaveBeenCalledTimes(1);
    expect(apiMocks.releaseBrowserSession).not.toHaveBeenCalledWith('sess-b');
  });

  it('P1-1 (R3): switching an opened owned session A to target B clears the old screen and releases A immediately', async () => {
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: false, state: 'hidden' },
    });
    let resolveB: ((value: {
      sessionId: string;
      embedUrl: string;
      expiresAt: string;
    }) => void) | null = null;
    apiMocks.startBrowserLoginSession.mockImplementation((profileKey: string) => {
      if (profileKey === 'profile-a') {
        return Promise.resolve({
          sessionId: 'sess-a',
          embedUrl: '/api/browser/sessions/sess-a/live-view?ticket=ta',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      return new Promise<{
        sessionId: string;
        embedUrl: string;
        expiresAt: string;
      }>((resolve) => {
        resolveB = resolve;
      });
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let props: React.ComponentProps<typeof BrowserLoginDrawer> = {
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      profileKey: 'profile-a',
      checkpointId: 'cp-1',
      loginUrl: 'https://example.com/login',
      currentUrl: 'https://example.com/login',
      onClose: vi.fn(),
    };
    await act(async () => {
      root.render(
        <React.StrictMode>
          <BrowserLoginDrawer {...props} />
        </React.StrictMode>,
      );
    });
    await flush();
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('/sessions/sess-a/');
    expect(apiMocks.releaseBrowserSession).not.toHaveBeenCalled();

    props = { ...props, profileKey: 'profile-b' };
    await act(async () => {
      root.render(
        <React.StrictMode>
          <BrowserLoginDrawer {...props} />
        </React.StrictMode>,
      );
    });
    await flush();
    expect(apiMocks.releaseBrowserSession).toHaveBeenCalledTimes(1);
    expect(apiMocks.releaseBrowserSession).toHaveBeenCalledWith('sess-a');
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.textContent).toContain('正在拉起隔离的浏览器登录会话…');

    await act(async () => {
      resolveB?.({
        sessionId: 'sess-b',
        embedUrl: '/api/browser/sessions/sess-b/live-view?ticket=tb',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    });
    await flush();
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('/sessions/sess-b/');
    await act(async () => {
      root.unmount();
    });
  });

  it('P1-2 (R3): marks hand-back pending before HTTP and clears it only after queued slot acquisition', async () => {
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: {
        available: true,
        visible: false,
        state: 'hidden',
        queued: true,
        queuePosition: 2,
      },
    });
    let resolveSubmit: ((value: {
      status: string;
      resolved: boolean;
      resumed: boolean;
      queuePosition: number;
    }) => void) | null = null;
    apiMocks.submitInterruptionDecision.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const onHandbackPendingChange = vi.fn();
    const onHandbackSettled = vi.fn();
    const { container, onClose, rerender } = await mount({
      onHandbackPendingChange,
      onHandbackSettled,
    });
    await act(async () => {
      buttonByText(container, '我已完成登录，继续运行').click();
    });
    await flush();
    expect(onHandbackPendingChange).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      checkpointId: 'cp-1',
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
    });
    const pendingOrder = onHandbackPendingChange.mock.invocationCallOrder[0] ?? 0;
    const submitOrder = apiMocks.submitInterruptionDecision.mock.invocationCallOrder[0] ?? 0;
    expect(pendingOrder).toBeLessThan(submitOrder);

    await act(async () => {
      resolveSubmit?.({
        status: 'queued',
        resolved: true,
        resumed: true,
        queuePosition: 2,
      });
    });
    await flush();
    expect(onHandbackPendingChange).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-login-handback-queue="true"]')).not.toBeNull();

    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: false, state: 'hidden', queued: false },
    });
    await rerender({
      queued: true,
      queuePosition: 2,
      windowState: windowState({ state: 'hidden', visible: false }),
    });
    expect(onHandbackPendingChange).toHaveBeenCalledTimes(2);
    expect(onHandbackPendingChange).toHaveBeenLastCalledWith(null);
    expect(onHandbackSettled).toHaveBeenCalledWith('sess-1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('P1-2 (R3): clears the pending marker when the hand-back submit fails', async () => {
    apiMocks.getBrowserSessionWindow.mockResolvedValue({
      window: { available: true, visible: false, state: 'hidden' },
    });
    apiMocks.submitInterruptionDecision.mockRejectedValue(new Error('submit failed'));
    const onHandbackPendingChange = vi.fn();
    const { container, onClose } = await mount({ onHandbackPendingChange });
    await act(async () => {
      buttonByText(container, '我已完成登录，继续运行').click();
    });
    await flush();
    expect(onHandbackPendingChange).toHaveBeenCalledTimes(2);
    expect(onHandbackPendingChange).toHaveBeenLastCalledWith(null);
    expect(onClose).not.toHaveBeenCalled();
  });
});
