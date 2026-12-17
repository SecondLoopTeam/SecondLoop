// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Real-mount regression guard for the `BrowserLoginDrawer` reconnect crash (R2-01).
 *
 * The Escape-scope `useEffect` for the "确定放弃等待？" confirmation had been pasted inside the
 * `reconnect` `useCallback`. React only noticed when the operator actually clicked 重新连接:
 * calling a hook from an event callback threw `Invalid hook call`, so the A→B degradation to
 * a fresh login session never ran and the timeout overlay stayed pinned to the dead session.
 *
 * These tests mount the real component in happy-dom and click the real buttons — a source
 * substring check would not have caught a hook inside a callback.
 */

const apiMocks = vi.hoisted(() => ({
  startBrowserLoginSession: vi.fn(),
  issueBrowserLiveViewTicket: vi.fn(),
  completeBrowserLogin: vi.fn(),
  releaseBrowserSession: vi.fn(),
  resumeBrowserCheckpoint: vi.fn(),
  abortBrowserCheckpoint: vi.fn(),
}));

vi.mock('../api.js', () => ({
  startBrowserLoginSession: apiMocks.startBrowserLoginSession,
  issueBrowserLiveViewTicket: apiMocks.issueBrowserLiveViewTicket,
  completeBrowserLogin: apiMocks.completeBrowserLogin,
  releaseBrowserSession: apiMocks.releaseBrowserSession,
  resumeBrowserCheckpoint: apiMocks.resumeBrowserCheckpoint,
  abortBrowserCheckpoint: apiMocks.abortBrowserCheckpoint,
}));

import { BrowserLoginDrawer } from './BrowserLoginDrawer.js';
import { escapeScopeDepth } from './modal-escape-scope.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(times = 12): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

let errorSpy: ReturnType<typeof vi.spyOn>;
const consoleErrors: string[] = [];
const mountedRoots: Array<ReturnType<typeof createRoot>> = [];

beforeEach(() => {
  consoleErrors.length = 0;
  for (const mock of Object.values(apiMocks)) mock.mockReset();
  apiMocks.releaseBrowserSession.mockResolvedValue(undefined);
  apiMocks.abortBrowserCheckpoint.mockResolvedValue({ ok: true });
  const original = console.error;
  errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    const text = args.map(String).join(' ');
    consoleErrors.push(text);
    original(...args);
  });
});

afterEach(async () => {
  for (const root of mountedRoots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  errorSpy.mockRestore();
  document.body.innerHTML = '';
});

async function mount(): Promise<{ container: HTMLDivElement; onClose: ReturnType<typeof vi.fn> }> {
  const onClose = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      <BrowserLoginDrawer
        runId="run-1"
        nodeId="step-1"
        attempt={1}
        browserSessionId="sess-1"
        profileKey="github"
        loginUrl="https://example.com/login"
        currentUrl="https://example.com/login"
        stepLabel="登录后抓取"
        profileDisplayName="GitHub 账号"
        waitTimeoutSec={300}
        // Already past the wait window: the drawer opens on the timeout overlay.
        deadlineAt={new Date(Date.now() - 1000).toISOString()}
        onClose={onClose}
      />,
    );
  });
  await flush();
  return { container, onClose };
}

describe('BrowserLoginDrawer reconnect after timeout (R2-01)', () => {
  it('degrades to a fresh login session on a 404 ticket without an Invalid hook call', async () => {
    const fresh = {
      sessionId: 'sess-fresh',
      embedUrl: '/api/browser/sessions/sess-fresh/live-view?ticket=t2',
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
    // Path A ticket works at mount; the reconnect attempt 404s and must fall through to B.
    apiMocks.issueBrowserLiveViewTicket
      .mockResolvedValueOnce({
        sessionId: 'sess-1',
        embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=t1',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
      .mockRejectedValueOnce(new Error('HTTP 404: session not found'));
    apiMocks.startBrowserLoginSession.mockResolvedValue(fresh);

    const { container } = await mount();

    // The timeout overlay is showing with the 重新连接 action.
    expect(container.textContent).toContain('等待登录已超时');
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('sess-1');

    const reconnectButton = buttonByText(container, '重新连接');
    await act(async () => {
      reconnectButton.click();
    });
    await flush();

    // The hook call that used to throw here is gone: the B fallback actually ran.
    expect(apiMocks.issueBrowserLiveViewTicket).toHaveBeenCalledTimes(2);
    expect(apiMocks.startBrowserLoginSession).toHaveBeenCalledWith('github');
    expect(container.querySelector('iframe')?.getAttribute('src')).toBe(fresh.embedUrl);
    // The timeout overlay cleared and the deadline was renewed to a live countdown.
    expect(container.textContent).not.toContain('等待登录已超时');
    expect(container.textContent).toContain('剩余');
    expect(consoleErrors.join(' ')).not.toContain('Invalid hook call');
  });

  it('Escape on the abort confirmation closes only the confirmation, not the login modal', async () => {
    apiMocks.issueBrowserLiveViewTicket.mockResolvedValue({
      sessionId: 'sess-1',
      embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=t1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const { container, onClose } = await mount();
    expect(container.querySelector('[role="dialog"][aria-label="请登录目标网站以继续运行"]')).not.toBeNull();

    await act(async () => {
      buttonByText(container, '放弃等待').click();
    });
    await flush();
    expect(container.querySelector('[role="alertdialog"][aria-label="确认放弃等待"]')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();

    // Only the confirmation closed: the login modal and its iframe are still mounted.
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.querySelector('[role="dialog"][aria-label="请登录目标网站以继续运行"]')).not.toBeNull();
    expect(container.querySelector('iframe')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    // Every escape scope registered by the drawer released cleanly.
    expect(escapeScopeDepth()).toBe(1);
  });
});
