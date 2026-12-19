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
): Promise<{ container: HTMLElement; client: LiveWatchClient; onClose: ReturnType<typeof vi.fn> }> {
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
  return { container, client, onClose };
}

describe('LiveWatchOverlay read-only top bar', () => {
  it('starts read-only, shows the capsule, URL and the pause-and-takeover action', async () => {
    const { container, client } = await mount();
    const state = container.querySelector('[data-live-watch-state="readonly"]');
    expect(state?.textContent).toContain('只读观看中');
    expect((client.issueTicket as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('sess-1', true);
    const takeover = container.querySelector<HTMLElement>('[data-live-watch-takeover="true"]');
    expect(takeover?.textContent).toContain('暂停并接管');
    expect(container.textContent).toContain('向下滚动页面');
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

  it('paints the takeover CTA with a high-contrast amber solid in both themes', async () => {
    const { container } = await mount({ log: [failEntry, { ...failEntry, ts: 3 }] });
    const action = container.querySelector<HTMLElement>(
      '[data-live-watch-takeover-bar-action="true"]',
    );
    expect(action).not.toBeNull();
    const cls = action?.className ?? '';
    // Deep amber solid ground with white text, readable on the light bar; the dark: pair keeps
    // it legible in the dark theme. The old `bg-warning-solid` was an undefined token, so the
    // button had no ground and white-on-white text — the exact contrast bug the audit caught.
    expect(cls).toContain('bg-amber-800');
    expect(cls).toContain('text-white');
    expect(cls).toContain('dark:bg-amber-400');
    expect(cls).toContain('dark:text-amber-950');
    expect(cls).not.toContain('bg-warning-solid');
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
