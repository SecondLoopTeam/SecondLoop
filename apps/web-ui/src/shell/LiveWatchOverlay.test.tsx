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
