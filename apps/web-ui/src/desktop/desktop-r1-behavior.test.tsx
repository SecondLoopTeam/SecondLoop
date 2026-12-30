// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectedBrowserWindowState } from '@secondloop/ui-canvas';

const h = vi.hoisted(() => ({
  postBrowserSessionWindow: vi.fn(),
  getBrowserSessionWindow: vi.fn(),
}));

vi.mock('../api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.js')>();
  return { ...actual, ...h };
});

import { LiveWatchOverlay, type LiveWatchClient } from '../shell/LiveWatchOverlay.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  delete (window as Window & { secondloopDesktop?: unknown }).secondloopDesktop;
});

beforeEach(() => {
  for (const mock of Object.values(h)) mock.mockReset();
  h.postBrowserSessionWindow.mockResolvedValue({
    window: {
      sessionId: 'sess-1',
      available: true,
      visible: true,
      state: 'normal',
    },
  });
  h.getBrowserSessionWindow.mockResolvedValue({
    window: {
      sessionId: 'sess-1',
      available: true,
      visible: true,
      state: 'normal',
    },
  });
});

async function flush(times = 12): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function fakeClient(over: Partial<LiveWatchClient> = {}): LiveWatchClient {
  return {
    issueTicket: vi.fn(async (sessionId: string, readOnly: boolean) => ({
      sessionId,
      embedUrl: `https://example.test/embed?readOnly=${String(readOnly)}`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })),
    requestTakeover: vi.fn(async (sessionId: string) => ({
      status: 'paused' as const,
      sessionId,
      embedUrl: 'https://example.test/embed?interactive=1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })),
    decideTakeover: vi.fn(async () => ({ ok: true, resolved: true })),
    trustNow: vi.fn(async () => ({ ok: true, resolved: true, trustSaved: true })),
    challengeOnce: vi.fn(async () => ({ ok: true, resolved: true })),
    challengeStop: vi.fn(async () => ({ ok: true, resolved: true })),
    ...over,
  };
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
  overrides: Partial<React.ComponentProps<typeof LiveWatchOverlay>> = {},
  client: LiveWatchClient = fakeClient(),
): Promise<{
  container: HTMLDivElement;
  client: LiveWatchClient;
  onClose: ReturnType<typeof vi.fn>;
  rerender: (next: Partial<React.ComponentProps<typeof LiveWatchOverlay>>) => Promise<void>;
}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const onClose = vi.fn();
  let props: React.ComponentProps<typeof LiveWatchOverlay> = {
    sessionId: 'sess-1',
    stepLabel: '抓取步骤',
    currentUrl: 'https://example.test/page',
    client,
    onClose,
    ...overrides,
  };
  await act(async () => {
    root.render(<LiveWatchOverlay {...props} />);
  });
  await flush();
  const rerender = async (
    next: Partial<React.ComponentProps<typeof LiveWatchOverlay>>,
  ): Promise<void> => {
    props = { ...props, ...next };
    await act(async () => {
      root.render(<LiveWatchOverlay {...props} />);
    });
    await flush();
  };
  return { container, client, onClose, rerender };
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

describe('LiveWatchOverlay · desktop R1 fixes', () => {
  it('P1-9: plain web renders no dual-mode controls and never calls POST /window with window state', async () => {
    const { container } = await mount({
      windowState: windowState({ state: 'minimized', visible: false }),
    });
    expect(container.querySelector('[data-browser-dual-mode-bar="true"]')).toBeNull();
    expect(container.querySelector('[data-browser-dual-mode-overlay]')).toBeNull();
    expect(container.textContent).not.toContain('弹出独立窗口接管');
    expect(container.querySelector('[data-live-watch-takeover="true"]')).not.toBeNull();
    expect(h.postBrowserSessionWindow).not.toHaveBeenCalled();
  });

  it('P1-03: read-only watch never auto-shows at mount; explicit pop-out uses focus:false and shows honest read-only copy', async () => {
    Object.defineProperty(window, 'secondloopDesktop', { configurable: true, value: {} });
    h.postBrowserSessionWindow.mockResolvedValue({
      window: {
        sessionId: 'sess-1',
        available: true,
        visible: true,
        state: 'normal',
      },
    });
    const { container } = await mount();
    expect(h.postBrowserSessionWindow).not.toHaveBeenCalled();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-browser-dual-mode-popout="true"]')?.click();
    });
    await flush();
    expect(h.postBrowserSessionWindow).toHaveBeenCalledWith('sess-1', {
      action: 'show',
      focus: false,
    });
    expect(container.querySelector('[data-browser-dual-mode-overlay="detached"]')?.textContent).toContain(
      '独立窗口已弹出（只读观察中）',
    );
    expect(container.textContent).not.toContain('AI 已暂停操作避免冲突');
    expect(container.querySelector('[data-browser-dual-mode-hand-back="true"]')).toBeNull();
    const focus = container.querySelector<HTMLButtonElement>('[data-browser-dual-mode-focus="true"]');
    expect(focus?.textContent).toContain('重新把窗口置前');
    h.postBrowserSessionWindow.mockClear();
    await act(async () => {
      focus?.click();
    });
    await flush();
    expect(h.postBrowserSessionWindow).toHaveBeenCalledWith('sess-1', {
      action: 'show',
      focus: false,
    });
  });

  it('P1-03: read-only observation with a visible window never claims the AI is paused', async () => {
    Object.defineProperty(window, 'secondloopDesktop', { configurable: true, value: {} });
    const { container } = await mount({
      windowState: windowState({ visible: true, state: 'normal' }),
    });
    const overlay = container.querySelector('[data-browser-dual-mode-overlay="detached"]');
    expect(overlay?.textContent).toContain('独立窗口已弹出（只读观察中）');
    expect(overlay?.textContent).toContain('重新把窗口置前');
    expect(overlay?.textContent).not.toContain('AI 已暂停操作避免冲突');
    expect(container.querySelector('[data-browser-dual-mode-hand-back="true"]')).toBeNull();
    expect(h.postBrowserSessionWindow).not.toHaveBeenCalled();
  });

  it('P1-04: challenge detached center primary uses challenge_solved_once, never trust-now', async () => {
    Object.defineProperty(window, 'secondloopDesktop', { configurable: true, value: {} });
    const client = fakeClient();
    const { container } = await mount(
      {
        checkpointKind: 'challenge',
        checkpointId: 'cp-1',
        windowState: windowState(),
      },
      client,
    );
    expect(container.querySelector('[data-browser-dual-mode-overlay="detached"]')).not.toBeNull();
    const handBack = container.querySelector<HTMLButtonElement>(
      '[data-browser-dual-mode-hand-back="true"]',
    );
    await act(async () => {
      handBack?.click();
    });
    await flush();
    expect(client.challengeOnce).toHaveBeenCalledWith('sess-1', { checkpointId: 'cp-1' });
    expect(client.trustNow).not.toHaveBeenCalled();
    expect(client.decideTakeover).not.toHaveBeenCalled();
  });

  it('P1-04: challenge_solved_once queued result keeps the queue banner with its position', async () => {
    Object.defineProperty(window, 'secondloopDesktop', { configurable: true, value: {} });
    h.getBrowserSessionWindow.mockResolvedValue({
      window: {
        sessionId: 'sess-1',
        available: true,
        visible: false,
        state: 'hidden',
        queued: true,
        queuePosition: 2,
      },
    });
    const client = fakeClient({
      challengeOnce: vi.fn(async () => ({
        ok: true,
        resolved: true,
        status: 'queued',
        queuePosition: 2,
      })),
    });
    const { container, onClose } = await mount(
      {
        checkpointKind: 'challenge',
        checkpointId: 'cp-1',
        windowState: windowState(),
      },
      client,
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-browser-dual-mode-hand-back="true"]')
        ?.click();
    });
    await flush();
    expect(client.challengeOnce).toHaveBeenCalledTimes(1);
    expect(client.trustNow).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-live-watch-handback-queue-position="true"]')?.textContent,
    ).toContain('当前排队第 2 位');
  });

  it('P1-11: normal detached interactive state does not duplicate the bottom hand-back primary button', async () => {
    Object.defineProperty(window, 'secondloopDesktop', { configurable: true, value: {} });
    const client = fakeClient();
    const { container } = await mount(
      {
        checkpointKind: 'operator_takeover',
        windowState: windowState(),
      },
      client,
    );
    const footer = container.querySelector('footer');
    expect(footer?.textContent).not.toContain('交回 AI 继续');
    expect(
      container.querySelectorAll('[data-browser-dual-mode-hand-back="true"]').length,
    ).toBe(1);
  });

  it('P1-12/P1-05: a queued hand-back keeps the panel open and tracks the real GET queue position to settlement', async () => {
    Object.defineProperty(window, 'secondloopDesktop', { configurable: true, value: {} });
    h.postBrowserSessionWindow.mockResolvedValue({
      window: {
        sessionId: 'sess-1',
        available: true,
        visible: false,
        state: 'hidden',
      },
    });
    h.getBrowserSessionWindow
      .mockResolvedValueOnce({
        window: {
          sessionId: 'sess-1',
          available: true,
          visible: false,
          state: 'hidden',
          queued: true,
          queuePosition: 3,
        },
      })
      .mockResolvedValueOnce({
        window: {
          sessionId: 'sess-1',
          available: true,
          visible: false,
          state: 'hidden',
          queued: true,
          queuePosition: 1,
        },
      })
      .mockResolvedValueOnce({
        window: {
          sessionId: 'sess-1',
          available: true,
          visible: false,
          state: 'hidden',
          queued: false,
        },
      });
    const onHandbackQueued = vi.fn();
    const onHandbackSettled = vi.fn();
    const decideTakeover = vi.fn(async () => ({
      ok: true,
      resolved: true,
      status: 'queued',
      queuePosition: 3,
    }));
    const client = fakeClient({ decideTakeover });
    const { container, onClose, rerender } = await mount(
      {
        checkpointKind: 'operator_takeover',
        onHandbackQueued,
        onHandbackSettled,
      },
      client,
    );
    await act(async () => {
      buttonByText(container, '交回 AI 继续').click();
    });
    await flush();
    expect(decideTakeover).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(onHandbackQueued).toHaveBeenCalledWith('sess-1', 3);
    expect(container.querySelector('[data-live-watch-handback-queue="true"]')?.textContent).toContain(
      '已保存登录态，正在等待浏览器空闲槽位继续运行…',
    );
    expect(
      container.querySelector('[data-live-watch-handback-queue-position="true"]')?.textContent,
    ).toContain('当前排队第 3 位');

    // SSE queue/window event triggers an immediate GET; real position moves 3 → 1.
    await rerender({
      queued: true,
      queuePosition: 1,
      windowState: windowState({ state: 'hidden', visible: false }),
    });
    expect(
      container.querySelector('[data-live-watch-handback-queue-position="true"]')?.textContent,
    ).toContain('当前排队第 1 位');
    // Another matching event checks GET again and reports queued:false → finalize and close.
    await rerender({
      queued: false,
      queuePosition: null,
      windowState: windowState({ state: 'hidden', visible: false }),
    });
    expect(onHandbackSettled).toHaveBeenCalledWith('sess-1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('P1-05: settles directly on GET queued:false without any intermediate waiting edge', async () => {
    Object.defineProperty(window, 'secondloopDesktop', { configurable: true, value: {} });
    h.postBrowserSessionWindow.mockResolvedValue({
      window: { sessionId: 'sess-1', available: true, visible: false, state: 'hidden' },
    });
    h.getBrowserSessionWindow.mockResolvedValue({
      window: {
        sessionId: 'sess-1',
        available: true,
        visible: false,
        state: 'hidden',
        queued: false,
      },
    });
    const onHandbackSettled = vi.fn();
    const client = fakeClient({
      decideTakeover: vi.fn(async () => ({
        ok: true,
        resolved: true,
        status: 'queued',
        queuePosition: 2,
      })),
    });
    const { container, onClose } = await mount(
      { checkpointKind: 'operator_takeover', onHandbackSettled },
      client,
    );
    await act(async () => {
      buttonByText(container, '交回 AI 继续').click();
    });
    await flush();
    expect(h.getBrowserSessionWindow).toHaveBeenCalledWith('sess-1');
    expect(onHandbackSettled).toHaveBeenCalledWith('sess-1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('P1-05: moves queue position 2 → 1 from GET and ignores events for another session', async () => {
    Object.defineProperty(window, 'secondloopDesktop', { configurable: true, value: {} });
    h.postBrowserSessionWindow.mockResolvedValue({
      window: { sessionId: 'sess-1', available: true, visible: false, state: 'hidden' },
    });
    h.getBrowserSessionWindow
      .mockResolvedValueOnce({
        window: {
          sessionId: 'sess-1',
          available: true,
          visible: false,
          state: 'hidden',
          queued: true,
          queuePosition: 2,
        },
      })
      .mockResolvedValueOnce({
        window: {
          sessionId: 'sess-1',
          available: true,
          visible: false,
          state: 'hidden',
          queued: true,
          queuePosition: 1,
        },
      });
    const onHandbackSettled = vi.fn();
    const client = fakeClient({
      decideTakeover: vi.fn(async () => ({
        ok: true,
        resolved: true,
        status: 'queued',
        queuePosition: 2,
      })),
    });
    const { container, onClose, rerender } = await mount(
      { checkpointKind: 'operator_takeover', onHandbackSettled },
      client,
    );
    await act(async () => {
      buttonByText(container, '交回 AI 继续').click();
    });
    await flush();
    expect(
      container.querySelector('[data-live-watch-handback-queue-position="true"]')?.textContent,
    ).toContain('当前排队第 2 位');
    await rerender({
      queued: true,
      queuePosition: 2,
      windowState: windowState({ state: 'hidden', visible: false }),
    });
    expect(
      container.querySelector('[data-live-watch-handback-queue-position="true"]')?.textContent,
    ).toContain('当前排队第 1 位');
    const callsBeforeOtherSession = h.getBrowserSessionWindow.mock.calls.length;
    await rerender({
      queued: false,
      queuePosition: null,
      windowState: windowState({
        sessionId: 'sess-2',
        state: 'closed',
        visible: false,
        reason: 'user_closed',
      }),
    });
    expect(h.getBrowserSessionWindow.mock.calls.length).toBe(callsBeforeOtherSession);
    expect(onHandbackSettled).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-live-watch-handback-queue-position="true"]')?.textContent,
    ).toContain('当前排队第 1 位');
  });

  it('P1-12/P1-06: closing the queue notice only closes the UI, queue continues (no cancel promise)', async () => {
    Object.defineProperty(window, 'secondloopDesktop', { configurable: true, value: {} });
    h.postBrowserSessionWindow.mockResolvedValue({
      window: { sessionId: 'sess-1', available: true, visible: false, state: 'hidden' },
    });
    h.getBrowserSessionWindow.mockResolvedValue({
      window: {
        sessionId: 'sess-1',
        available: true,
        visible: false,
        state: 'hidden',
        queued: true,
        queuePosition: 2,
      },
    });
    const onHandbackSettled = vi.fn();
    const client = fakeClient({
      decideTakeover: vi.fn(async () => ({
        ok: true,
        resolved: true,
        status: 'queued',
        queuePosition: 2,
      })),
    });
    const { container, onClose } = await mount(
      {
        checkpointKind: 'operator_takeover',
        onHandbackSettled,
      },
      client,
    );
    await act(async () => {
      buttonByText(container, '交回 AI 继续').click();
    });
    await flush();
    const dismiss = container.querySelector<HTMLButtonElement>(
      '[data-live-watch-handback-cancel="true"]',
    );
    expect(dismiss?.textContent).toContain('关闭提示，排队继续');
    await act(async () => {
      dismiss?.click();
    });
    await flush();
    expect(onHandbackSettled).toHaveBeenCalledWith('sess-1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('P1-02: StrictMode double-mount initializes once and completes the read-only ticket', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const client = fakeClient();
    await act(async () => {
      root.render(
        <React.StrictMode>
          <LiveWatchOverlay
            sessionId="sess-1"
            stepLabel="抓取步骤"
            currentUrl="https://example.test/page"
            client={client}
            onClose={vi.fn()}
          />
        </React.StrictMode>,
      );
    });
    await flush();
    expect(client.issueTicket).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-live-watch-frame="true"]')?.getAttribute('src'),
    ).toContain('readOnly=true');
    expect(container.querySelector('[data-live-watch-state="readonly"]')).not.toBeNull();
  });

  it('P1-02: switching sessionId issues a fresh ticket and discards the stale session response', async () => {
    let resolveFirst: ((value: {
      sessionId: string;
      embedUrl: string;
      expiresAt: string;
    }) => void) | null = null;
    const issueTicket = vi.fn((sessionId: string, readOnly: boolean) => {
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
        embedUrl: `https://example.test/embed?readOnly=${String(readOnly)}&session=${sessionId}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    });
    const client = fakeClient({ issueTicket });
    const { container, rerender } = await mount({ sessionId: 'sess-1' }, client);
    await rerender({ sessionId: 'sess-2' });
    expect(
      container.querySelector('[data-live-watch-frame="true"]')?.getAttribute('src'),
    ).toContain('session=sess-2');
    await act(async () => {
      resolveFirst?.({
        sessionId: 'sess-1',
        embedUrl: 'https://example.test/embed?session=sess-1',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    });
    await flush();
    expect(
      container.querySelector('[data-live-watch-frame="true"]')?.getAttribute('src'),
    ).toContain('session=sess-2');
  });
});
