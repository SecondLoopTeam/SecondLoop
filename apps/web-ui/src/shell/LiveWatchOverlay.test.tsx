// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveWatchOverlay, type LiveWatchClient } from './LiveWatchOverlay.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
const noop = (): void => undefined;

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

function fakeClient(over: Partial<LiveWatchClient> = {}): LiveWatchClient {
  return {
    issueTicket: vi.fn(async (sessionId: string, readOnly: boolean) => ({
      sessionId,
      embedUrl: `https://x/embed?readOnly=${String(readOnly)}`,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })),
    requestTakeover: vi.fn(async (sessionId: string) => ({
      status: 'paused' as const,
      sessionId,
      embedUrl: 'https://x/embed?interactive=1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })),
    decideTakeover: vi.fn(async () => ({ ok: true, resolved: true })),
    ...over,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(
  overrides: Partial<Parameters<typeof LiveWatchOverlay>[0]> = {},
  client: LiveWatchClient = fakeClient(),
): Promise<{
  container: HTMLElement;
  client: LiveWatchClient;
  onClose: ReturnType<typeof vi.fn>;
  unmount: () => Promise<void>;
}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const onClose = vi.fn();
  await act(async () => {
    root.render(
      <LiveWatchOverlay
        sessionId="sess-1"
        stepLabel="抓取抖音竞品"
        currentUrl="https://www.douyin.com/user/MS4wLjABAAAA"
        actionSummary="向下滚动页面"
        client={client}
        onClose={onClose}
        {...overrides}
      />,
    );
  });
  await flush();
  const unmount = async (): Promise<void> => {
    const index = roots.indexOf(root);
    if (index >= 0) roots.splice(index, 1);
    await act(async () => {
      root.unmount();
    });
  };
  return { container, client, onClose, unmount };
}

describe('LiveWatchOverlay read-only top bar', () => {
  it('starts read-only, shows the capsule, URL and the pause-and-takeover action', async () => {
    const { container, client } = await mount();
    const state = container.querySelector('[data-live-watch-state="readonly"]');
    expect(state?.textContent).toContain('只读观看中');
    expect((client.issueTicket as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('sess-1', true);
    const takeover = container.querySelector<HTMLElement>('[data-live-watch-takeover="true"]');
    expect(takeover?.textContent).toContain('暂停并接管');
    // R1 P1-2: the live-action capsule is expanded-only. In the ~460px window it crowded the
    // top bar (and, on a challenge, the amber badge); the URL line still carries the address.
    expect(container.querySelector('[data-live-watch-action="true"]')).toBeNull();
    expect(container.textContent).not.toContain('向下滚动页面');
  });

  it('shows the live-action capsule once the window is expanded', async () => {
    const { container } = await mount();
    const expand = container.querySelector<HTMLButtonElement>('[aria-label="放大全屏"]');
    await act(async () => {
      expand?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-live-watch-action="true"]')?.textContent,
    ).toContain('向下滚动页面');
  });

  it('truncates a 200+ character URL and keeps its full value in the title without squeezing the buttons', async () => {
    const longUrl = `https://www.douyin.com/discover?modal_id=${'7'.repeat(220)}&enter_from=web`;
    expect(longUrl.length).toBeGreaterThan(200);
    const { container } = await mount({ currentUrl: longUrl });
    const url = container.querySelector<HTMLElement>('[data-live-watch-url="true"]');
    expect(url).not.toBeNull();
    expect(url?.textContent).toBe(longUrl);
    expect(url?.getAttribute('title')).toBe(longUrl);
    expect(url?.className).toContain('truncate');
    expect(url?.className).toContain('min-w-0');
    expect(url?.className).toContain('flex-1');
    // The right-hand actions must not shrink when the URL is long.
    const closeButton = container.querySelector('[aria-label="关闭观看窗口"]');
    expect(closeButton?.parentElement?.className).toContain('shrink-0');
  });
});

describe('LiveWatchOverlay collapsed floor metrics (Issue #136 fix round 1)', () => {
  it('reports the measured collapsed height, updates with the log panel, and releases when expanded', async () => {
    const onCollapsedMetricsChange = vi.fn();
    const { container } = await mount({
      log: [
        {
          ts: 1,
          phase: '执行操作',
          tool: 'browser_goto',
          status: 'ok' as const,
          summaryZh: '打开网页',
        },
      ],
      onCollapsedMetricsChange,
    });
    expect(onCollapsedMetricsChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ collapsed: true, height: 420, width: 460 }),
    );
    const shell = container.querySelector<HTMLElement>('[data-live-watch="true"]');
    expect(shell).not.toBeNull();
    expect((shell as HTMLElement).style.maxHeight).toBe('calc(100vh - 280px)');
    expect(shell?.textContent).toBeDefined();
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.className).toContain('max-h-[calc(100vh-280px)]');
    vi.spyOn(shell as HTMLElement, 'getBoundingClientRect').mockReturnValue({
      left: 804,
      width: 460,
      height: 620,
    } as unknown as DOMRect);

    await act(async () => {
      container.querySelector<HTMLElement>('[data-live-watch-log-toggle="true"]')?.click();
    });
    await flush();
    expect(onCollapsedMetricsChange).toHaveBeenLastCalledWith({
      collapsed: true,
      left: 804,
      width: 460,
      height: 620,
    });

    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="放大全屏"]')?.click();
    });
    await flush();
    expect(onCollapsedMetricsChange).toHaveBeenLastCalledWith({
      collapsed: false,
      left: 0,
      width: 0,
      height: 0,
    });
  });
});

describe('LiveWatchOverlay collapsed floor metrics resize regression (Issue #136 fix round 3)', () => {
  it('re-reports left on window resize when the fixed panel size is unchanged, and cleans up on unmount', async () => {
    const onCollapsedMetricsChange = vi.fn();
    const { container, unmount } = await mount({ onCollapsedMetricsChange });
    const shell = container.querySelector<HTMLElement>('[data-live-watch="true"]');
    expect(shell).not.toBeNull();
    const rectSpy = vi.spyOn(shell as HTMLElement, 'getBoundingClientRect');

    rectSpy.mockReturnValue({
      left: 964,
      width: 460,
      height: 420,
    } as unknown as DOMRect);
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    await flush();
    expect(onCollapsedMetricsChange).toHaveBeenLastCalledWith({
      collapsed: true,
      left: 964,
      width: 460,
      height: 420,
    });

    const callsBeforeResize = onCollapsedMetricsChange.mock.calls.length;
    rectSpy.mockReturnValue({
      left: 804,
      width: 460,
      height: 420,
    } as unknown as DOMRect);
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    await flush();
    expect(onCollapsedMetricsChange).toHaveBeenLastCalledWith({
      collapsed: true,
      left: 804,
      width: 460,
      height: 420,
    });
    expect(onCollapsedMetricsChange.mock.calls.length).toBe(callsBeforeResize + 1);

    await unmount();
    const callsAfterUnmount = onCollapsedMetricsChange.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(onCollapsedMetricsChange.mock.calls.length).toBe(callsAfterUnmount);
    rectSpy.mockRestore();
  });
});

describe('LiveWatchOverlay takeover state machine', () => {
  it('switches to 人工接管中 with the guidance and 交回/停止 actions on 暂停并接管', async () => {
    const { container, client } = await mount();
    await act(async () => {
      container.querySelector<HTMLElement>('[data-live-watch-takeover="true"]')?.click();
    });
    await flush();
    expect((client.requestTakeover as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('sess-1');
    expect(container.querySelector('[data-live-watch-state="interactive"]')?.textContent).toContain('人工接管中');
    expect(container.querySelector('[data-live-watch-guidance="true"]')?.textContent).toContain('直接点击、滚动或输入');
    expect(container.querySelector('[data-live-watch-hint-input="true"]')).not.toBeNull();
    expect(container.textContent).toContain('交回 AI 继续');
    expect(container.textContent).toContain('停止运行');
  });

  it('sends the optional hint when handing control back and closes the panel', async () => {
    const { container, client, onClose } = await mount();
    await act(async () => {
      container.querySelector<HTMLElement>('[data-live-watch-takeover="true"]')?.click();
    });
    await flush();
    const input = container.querySelector<HTMLInputElement>('[data-live-watch-hint-input="true"]');
    await act(async () => {
      if (input !== null) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, '已点进作品列表，直接抓前 20 条');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    const resume = [...container.querySelectorAll('button')].find((button) =>
      (button.textContent ?? '').includes('交回 AI 继续'),
    );
    await act(async () => {
      resume?.click();
    });
    await flush();
    expect((client.decideTakeover as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('sess-1', {
      decision: 'continue',
      hint: '已点进作品列表，直接抓前 20 条',
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('shows a pausing state while the AI finishes its action', async () => {
    const client = fakeClient({
      requestTakeover: vi.fn(async (sessionId: string) => ({ status: 'pausing' as const, sessionId })),
    });
    const { container } = await mount({}, client);
    await act(async () => {
      container.querySelector<HTMLElement>('[data-live-watch-takeover="true"]')?.click();
    });
    await flush();
    expect(container.querySelector('[data-live-watch-state="pausing"]')?.textContent).toContain('正在暂停');
  });

  it('stops the step from the interactive footer', async () => {
    const { container, client, onClose } = await mount();
    await act(async () => {
      container.querySelector<HTMLElement>('[data-live-watch-takeover="true"]')?.click();
    });
    await flush();
    const stop = [...container.querySelectorAll('button')].find((button) =>
      (button.textContent ?? '').includes('停止运行'),
    );
    await act(async () => {
      stop?.click();
    });
    await flush();
    expect((client.decideTakeover as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('sess-1', {
      decision: 'stop',
    });
    expect(onClose).toHaveBeenCalled();
    void noop;
  });
});

describe('LiveWatchOverlay live log (Cap4)', () => {
  const okEntry = {
    ts: 1,
    phase: '执行操作',
    tool: 'browser_goto',
    status: 'ok' as const,
    summaryZh: '打开网页',
  };
  const failEntry = {
    ts: 2,
    phase: '执行操作',
    tool: 'browser_click',
    status: 'fail' as const,
    summaryZh: '点击页面元素',
    detailZh:
      "page.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting for locator('button.close')",
  };

  it('shows the live log from the small window and renders a precise Chinese failure reason', async () => {
    const { container } = await mount({ log: [okEntry, failEntry] });
    // Hidden until the operator toggles it in the small window.
    expect(container.querySelector('[data-live-watch-log="true"]')).toBeNull();
    await act(async () => {
      container.querySelector<HTMLElement>('[data-live-watch-log-toggle="true"]')?.click();
    });
    await flush();
    const log = container.querySelector('[data-live-watch-log="true"]');
    expect(log).not.toBeNull();
    expect(log?.textContent).toContain('打开网页');
    expect(log?.textContent).toContain('点击页面元素');
    expect(log?.textContent).toContain('失败');
    // The raw `page.click: Timeout …` is translated, never shown verbatim.
    expect(log?.textContent).toContain('等待 10 秒仍未找到页面上的目标元素');
    expect(log?.textContent).not.toContain('locator');
    expect(log?.textContent).not.toContain('这一步运行没有成功');
  });

  it('shows the live frame on the left and the log on the right in full screen by default', async () => {
    const { container } = await mount({ log: [okEntry] });
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="放大全屏"]')?.click();
    });
    await flush();
    expect(container.querySelector('[data-live-watch-frame="true"]')).not.toBeNull();
    expect(container.querySelector('[data-live-watch-log="true"]')).not.toBeNull();
  });

  it('routes a login-wall bar click to onOpenLogin instead of a dead-end takeover', async () => {
    const onOpenLogin = vi.fn();
    const { container, client } = await mount({ checkpointKind: 'browser_login', onOpenLogin });
    const bar = container.querySelector('[data-live-watch-takeover-bar="true"]');
    expect(bar?.textContent).toContain('检测到登录遮罩');
    const action = container.querySelector<HTMLElement>(
      '[data-live-watch-takeover-bar-action="true"]',
    );
    await act(async () => {
      action?.click();
    });
    await flush();
    expect(onOpenLogin).toHaveBeenCalledTimes(1);
    expect(client.requestTakeover).not.toHaveBeenCalled();
    // No permanent "正在暂停，等待当前动作完成…" deadlock.
    expect(container.querySelector('[data-live-watch-state="pausing"]')).toBeNull();
  });

  it('routes the footer takeover button to onOpenLogin for a browser_login checkpoint', async () => {
    const onOpenLogin = vi.fn();
    const { container, client } = await mount({ checkpointKind: 'browser_login', onOpenLogin });
    const button = container.querySelector<HTMLElement>('[data-live-watch-takeover="true"]');
    expect(button).not.toBeNull();
    await act(async () => {
      button?.click();
    });
    await flush();
    expect(onOpenLogin).toHaveBeenCalledTimes(1);
    expect(client.requestTakeover).not.toHaveBeenCalled();
    expect(container.querySelector('[data-live-watch-state="pausing"]')).toBeNull();
  });

  it('highlights a takeover bar after two consecutive failed actions', async () => {
    const { container } = await mount({ log: [failEntry, { ...failEntry, ts: 3 }] });
    expect(container.querySelector('[data-live-watch-takeover-bar="true"]')?.textContent).toContain(
      '连续 2 次操作失败',
    );
  });

  it('paints the takeover CTA with the semantic warning token (no hardcoded amber)', async () => {
    const { container } = await mount({ log: [failEntry, { ...failEntry, ts: 3 }] });
    const action = container.querySelector<HTMLElement>(
      '[data-live-watch-takeover-bar-action="true"]',
    );
    expect(action).not.toBeNull();
    const cls = action?.className ?? '';
    // Issue #57 M5 P2-6: the CTA now uses the semantic warning family (same family as the
    // challenge amber bar) instead of hardcoded amber-800/amber-400 pairs. Dual-theme audit
    // P0-2: the white label sits on the AA-tested solid fill, never the plain warning token.
    expect(cls).toContain('bg-warning-solid');
    expect(cls).toContain('text-white');
    expect(cls).toContain('hover:brightness-95');
    expect(cls).not.toContain('hover:opacity-90');
    expect(cls).not.toContain('bg-amber-800');
    expect(cls).not.toContain('dark:bg-amber-400');
    expect(cls).not.toMatch(/bg-warning(?!-solid)/);
  });

  it('does not show the takeover bar for a clean log', async () => {
    const { container } = await mount({ log: [okEntry] });
    expect(container.querySelector('[data-live-watch-takeover-bar="true"]')).toBeNull();
  });
});

describe('LiveWatchOverlay pointer highlight (Issue #26)', () => {
  type Highlight = { nx: number; ny: number; ts: number };

  function renderInto(root: ReturnType<typeof createRoot>, highlight?: Highlight) {
    return root.render(
      <LiveWatchOverlay
        sessionId="sess-1"
        stepLabel="抓取抖音竞品"
        client={fakeClient()}
        onClose={vi.fn()}
        {...(highlight === undefined ? {} : { pointerHighlight: highlight })}
      />,
    );
  }

  it('forwards a same-origin highlight into the live-view iframe, once per pointer', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      renderInto(root, { nx: 0.2, ny: 0.4, ts: 10 });
    });
    await flush();

    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    const postMessage = vi.fn();
    // happy-dom does not wire a real browsing context; a fake contentWindow lets us observe the
    // exact postMessage the effect emits without loading the remote embed page.
    Object.defineProperty(iframe as HTMLIFrameElement, 'contentWindow', {
      configurable: true,
      get: () => ({ postMessage }),
    });

    // A new pointer (different ts) must be forwarded to our own origin.
    await act(async () => {
      renderInto(root, { nx: 0.6, ny: 0.8, ts: 20 });
    });
    await flush();
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith(
      { type: 'secondloop-live-view-highlight', nx: 0.6, ny: 0.8, ts: 20 },
      window.location.origin,
    );

    // Re-rendering with the same ts must not restart the fade.
    await act(async () => {
      renderInto(root, { nx: 0.6, ny: 0.8, ts: 20 });
    });
    await flush();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('re-checks the freshness window before re-posting on iframe (re)load (P2-5)', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);
    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      roots.push(root);

      await act(async () => {
        renderInto(root, { nx: 0.1, ny: 0.2, ts: now });
      });
      await flush();

      const iframe = container.querySelector('iframe') as HTMLIFrameElement;
      const postMessage = vi.fn();
      Object.defineProperty(iframe, 'contentWindow', {
        configurable: true,
        get: () => ({ postMessage }),
      });

      // A load within the freshness window re-posts the highlight.
      await act(async () => {
        iframe.dispatchEvent(new Event('load'));
      });
      expect(postMessage).toHaveBeenCalledTimes(1);

      // A load well past the 1.5s window must NOT replay a stale pointer.
      vi.setSystemTime(now + 5_000);
      await act(async () => {
        iframe.dispatchEvent(new Event('load'));
      });
      expect(postMessage).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('LiveWatchOverlay step-ended takeover (Layer 2/3 + review rework)', () => {
  const endedData = { type: 'secondloop-live-view', status: 'ended' } as const;

  /** happy-dom does not load real frames; give the iframe a stable `contentWindow` object so the
   * strict `event.source === iframe.contentWindow` check has something to compare against. */
  function mockContentWindow(iframe: HTMLIFrameElement): object {
    const win = { postMessage: vi.fn() };
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, get: () => win });
    return win;
  }

  function dispatchMessage(data: unknown, source: unknown): void {
    const event = new MessageEvent('message', { data, origin: window.location.origin });
    Object.defineProperty(event, 'source', { configurable: true, value: source });
    window.dispatchEvent(event);
  }

  it('renders the gentle ended panel, drops the iframe and never shows the ticket error when stepEnded', async () => {
    const { container } = await mount({ stepEnded: true });
    expect(container.querySelector('[data-live-watch-ended-panel="true"]')).not.toBeNull();
    expect(container.textContent).toContain('步骤已结束，实时画面已关闭');
    expect(container.textContent).not.toContain('一次性票据');
    // The dead iframe is gone so it can never reload/reuse the released session.
    expect(container.querySelector('iframe')).toBeNull();
    // No read-only capsule and no pause-and-takeover action in the ended state.
    expect(container.textContent).not.toContain('只读观看中');
    expect(container.querySelector('[data-live-watch-takeover="true"]')).toBeNull();
    // The state capsule switches to a sensible 已结束.
    expect(container.querySelector('[data-live-watch-state="ended"]')?.textContent).toContain('已结束');
    // A close button still routes to onClose.
    expect(container.querySelector('[data-live-watch-ended-close="true"]')).not.toBeNull();
  });

  it('P1-1: hides the takeover bar in the ended state even with repeated failures or a login wall', async () => {
    const failEntry = {
      ts: 1,
      phase: '执行操作',
      tool: 'browser_click',
      status: 'fail' as const,
      summaryZh: '点击页面元素',
      detailZh: 'page.click: Timeout',
    };
    const byFailure = await mount({ stepEnded: true, log: [failEntry, { ...failEntry, ts: 2 }] });
    expect(byFailure.container.querySelector('[data-live-watch-takeover-bar="true"]')).toBeNull();
    const byLogin = await mount({ stepEnded: true, checkpointKind: 'browser_login' });
    expect(byLogin.container.querySelector('[data-live-watch-takeover-bar="true"]')).toBeNull();
  });

  it('ends the view when the embed page posts a same-origin ended message from the frame', async () => {
    const { container } = await mount();
    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    const source = mockContentWindow(iframe);
    await act(async () => {
      dispatchMessage(endedData, source);
    });
    await flush();
    expect(container.querySelector('[data-live-watch-ended-panel="true"]')).not.toBeNull();
    expect(container.textContent).toContain('步骤已结束，实时画面已关闭');
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('P2-3: a same-origin disconnected message does NOT end the view', async () => {
    const { container } = await mount();
    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    const source = mockContentWindow(iframe);
    await act(async () => {
      dispatchMessage({ type: 'secondloop-live-view', status: 'disconnected' }, source);
    });
    await flush();
    expect(container.querySelector('[data-live-watch-ended-panel="true"]')).toBeNull();
    expect(container.querySelector('iframe')).not.toBeNull();
  });

  it('ignores an ended message from a foreign origin', async () => {
    const { container } = await mount();
    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    const source = mockContentWindow(iframe);
    const event = new MessageEvent('message', { data: endedData, origin: 'https://evil.example' });
    Object.defineProperty(event, 'source', { configurable: true, value: source });
    await act(async () => {
      window.dispatchEvent(event);
    });
    await flush();
    // Still streaming: the foreign post must not end the view.
    expect(container.querySelector('[data-live-watch-ended-panel="true"]')).toBeNull();
    expect(container.querySelector('iframe')).not.toBeNull();
  });

  it('P1-2: ignores a same-origin ended message whose event.source is a different window', async () => {
    const { container } = await mount();
    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    mockContentWindow(iframe);
    await act(async () => {
      dispatchMessage(endedData, { otherWindow: true });
    });
    await flush();
    expect(container.querySelector('[data-live-watch-ended-panel="true"]')).toBeNull();
    expect(container.querySelector('iframe')).not.toBeNull();
  });

  it('P1-2: ignores a same-origin ended message when the source/frame window is null', async () => {
    const { container } = await mount();
    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, get: () => null });
    await act(async () => {
      dispatchMessage(endedData, null);
    });
    await flush();
    expect(container.querySelector('[data-live-watch-ended-panel="true"]')).toBeNull();
    expect(container.querySelector('iframe')).not.toBeNull();
  });

  it('P2-3: both ended close buttons route to onClose', async () => {
    const panel = await mount({ stepEnded: true });
    await act(async () => {
      panel.container.querySelector<HTMLElement>('[data-live-watch-ended-close="true"]')?.click();
    });
    expect(panel.onClose).toHaveBeenCalledTimes(1);

    const footer = await mount({ stepEnded: true });
    await act(async () => {
      footer.container
        .querySelector<HTMLElement>('[data-live-watch-ended-footer-close="true"]')
        ?.click();
    });
    expect(footer.onClose).toHaveBeenCalledTimes(1);
  });

  it('P2-3: flips from a running frame to the ended panel when stepEnded becomes true', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const renderOverlay = (stepEnded: boolean) =>
      root.render(
        <LiveWatchOverlay
          sessionId="sess-1"
          stepLabel="抓取抖音竞品"
          client={fakeClient()}
          onClose={vi.fn()}
          stepEnded={stepEnded}
        />,
      );
    await act(async () => {
      renderOverlay(false);
    });
    await flush();
    expect(container.querySelector('iframe')).not.toBeNull();
    await act(async () => {
      renderOverlay(true);
    });
    await flush();
    expect(container.querySelector('[data-live-watch-ended-panel="true"]')).not.toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('keeps the live execution log available in the ended panel in full screen', async () => {
    const { container } = await mount({
      stepEnded: true,
      log: [
        { ts: 1, phase: '执行操作', tool: 'browser_goto', status: 'ok' as const, summaryZh: '打开网页' },
      ],
    });
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="放大全屏"]')?.click();
    });
    await flush();
    expect(container.querySelector('[data-live-watch-ended-panel="true"]')).not.toBeNull();
    // The operator can still review the last actions even after the frame closed.
    expect(container.querySelector('[data-live-watch-log="true"]')).not.toBeNull();
  });
});

describe('实时执行日志 auto-follow', () => {
  const entry = (ts: number, summaryZh: string): { ts: number; phase: string; tool: string; status: 'ok'; summaryZh: string } => ({
    ts,
    phase: '执行操作',
    tool: 'browser_click',
    status: 'ok',
    summaryZh,
  });

  const longLog = [1, 2, 3, 4, 5, 6, 7, 8].map((ts) => entry(ts, `第 ${String(ts)} 步操作`));

  /** happy-dom has no layout engine: give the list the box a real 8-row log would have. */
  function stubBox(element: HTMLElement, box: { content: number; viewport: number }): void {
    Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => box.content });
    Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => box.viewport });
  }

  async function openLog(): Promise<HTMLElement> {
    const { container } = await mount({ log: longLog });
    await act(async () => {
      container.querySelector<HTMLElement>('[data-live-watch-log-toggle="true"]')?.click();
    });
    await flush();
    const list = container.querySelector<HTMLElement>('[data-live-watch-log-list="true"]');
    if (list === null) throw new Error('live log list missing');
    return list;
  }

  it('starts in follow-tail state and only offers 回到底部 once the operator scrolls up', async () => {
    const list = await openLog();
    stubBox(list, { content: 900, viewport: 300 });

    expect(list.getAttribute('data-follow-tail')).toBe('true');
    expect(list.parentElement?.textContent).not.toContain('回到底部');

    act(() => {
      list.scrollTop = 0;
      list.dispatchEvent(new Event('scroll'));
    });

    expect(list.getAttribute('data-follow-tail')).toBe('false');
    const jump = list.parentElement?.querySelector<HTMLElement>('[data-jump-to-latest="true"]');
    expect(jump?.textContent).toContain('回到底部');
  });

  it('turns a wheel gesture over the pill into log scrolling', async () => {
    const list = await openLog();
    stubBox(list, { content: 900, viewport: 300 });
    act(() => {
      list.scrollTop = 200;
      list.dispatchEvent(new Event('scroll'));
    });
    const jump = list.parentElement?.querySelector<HTMLElement>('[data-jump-to-latest="true"]');
    expect(jump).not.toBeNull();

    act(() => {
      jump?.dispatchEvent(new WheelEvent('wheel', { deltaY: 90, bubbles: true }));
    });

    expect(list.scrollTop).toBe(290);

    // The empty part of the reserved band forwards the wheel as well.
    const strip = list.parentElement?.querySelector<HTMLElement>('[data-jump-to-latest-strip="true"]');
    expect(strip).not.toBeNull();
    act(() => {
      strip?.dispatchEvent(new WheelEvent('wheel', { deltaY: 50, bubbles: true }));
    });

    expect(list.scrollTop).toBe(340);
  });

  it('returns to the newest action and hides the button when 回到底部 is clicked', async () => {
    const list = await openLog();
    stubBox(list, { content: 900, viewport: 300 });
    act(() => {
      list.scrollTop = 0;
      list.dispatchEvent(new Event('scroll'));
    });

    act(() => {
      list.parentElement?.querySelector<HTMLElement>('[data-jump-to-latest="true"]')?.click();
    });
    await flush();

    expect(list.scrollTop).toBe(900);
    expect(list.getAttribute('data-follow-tail')).toBe('true');
    expect(list.parentElement?.querySelector('[data-jump-to-latest="true"]')).toBeNull();
  });
});

describe('LiveWatchOverlay floor coordination (Issue #136)', () => {
  it('claims the bottom-right corner while collapsed and releases it on expand or close', async () => {
    const { container } = await mount();
    const shell = container.querySelector<HTMLElement>('[data-live-watch="true"]');
    expect(shell?.style.width).toBe('460px');
    expect(shell?.style.right).toBe('16px');
    expect(shell?.style.bottom).toBe('16px');
    expect(document.body.getAttribute('data-live-watch-open')).toBe('true');
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="放大全屏"]')?.click();
      await Promise.resolve();
    });
    expect(document.body.hasAttribute('data-live-watch-open')).toBe(false);
  });

  it('releases the minimap claim on unmount and wraps long error text', async () => {
    const failing = fakeClient({
      issueTicket: vi.fn(async () => {
        throw new Error('无法签发实时画面票据：' + '非常长的错误说明'.repeat(12));
      }),
    });
    const { container } = await mount({}, failing);
    expect(document.body.getAttribute('data-live-watch-open')).toBe('true');
    const error = container.querySelector<HTMLElement>('.break-words');
    expect(error?.className).toContain('break-words');
    expect(error?.textContent).toContain('无法签发实时画面票据');
    const root = roots.pop();
    await act(async () => {
      root?.unmount();
    });
    container.remove();
    expect(document.body.hasAttribute('data-live-watch-open')).toBe(false);
  });
});
