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
  createBrowserProfile: vi.fn(),
  submitInterruptionDecision: vi.fn(),
  releaseBrowserSession: vi.fn(),
  resumeBrowserCheckpoint: vi.fn(),
  abortBrowserCheckpoint: vi.fn(),
}));

vi.mock('../api.js', () => ({
  startBrowserLoginSession: apiMocks.startBrowserLoginSession,
  issueBrowserLiveViewTicket: apiMocks.issueBrowserLiveViewTicket,
  completeBrowserLogin: apiMocks.completeBrowserLogin,
  createBrowserProfile: apiMocks.createBrowserProfile,
  submitInterruptionDecision: apiMocks.submitInterruptionDecision,
  releaseBrowserSession: apiMocks.releaseBrowserSession,
  resumeBrowserCheckpoint: apiMocks.resumeBrowserCheckpoint,
  abortBrowserCheckpoint: apiMocks.abortBrowserCheckpoint,
}));

import { ApiRequestError } from '@secondloop/ui-canvas';
import type { AuthWallEvidence } from '@secondloop/core';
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
  apiMocks.submitInterruptionDecision.mockResolvedValue({ status: 'active', resolved: true, resumed: true });
  apiMocks.createBrowserProfile.mockResolvedValue({ profile: {} });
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

async function mount(
  overrides: Partial<React.ComponentProps<typeof BrowserLoginDrawer>> = {},
): Promise<{
  container: HTMLDivElement;
  onClose: ReturnType<typeof vi.fn>;
  onInPlaceResumed: ReturnType<typeof vi.fn>;
  onResumed: ReturnType<typeof vi.fn>;
}> {
  const onClose = vi.fn();
  const onInPlaceResumed = vi.fn();
  const onResumed = vi.fn();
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
        checkpointId="cp-1"
        loginUrl="https://example.com/login"
        currentUrl="https://example.com/login"
        stepLabel="登录后抓取"
        profileDisplayName="GitHub 账号"
        onClose={onClose}
        onInPlaceResumed={onInPlaceResumed}
        onResumed={onResumed}
        {...overrides}
      />,
    );
  });
  await flush();
  return { container, onClose, onInPlaceResumed, onResumed };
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

    // No backend deadline: the drawer is in the steady wait state, never a fake countdown
    // or timeout overlay (Issue #30 removed the 300s human-login timeout).
    expect(container.textContent).toContain('等待登录中');
    expect(container.textContent).not.toContain('等待登录已超时');
    expect(container.textContent).not.toContain('剩余');
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('sess-1');

    const reconnectButton = buttonByText(container, '刷新重连');
    await act(async () => {
      reconnectButton.click();
    });
    await flush();

    // The hook call that used to throw here is gone: the B fallback actually ran.
    expect(apiMocks.issueBrowserLiveViewTicket).toHaveBeenCalledTimes(2);
    expect(apiMocks.startBrowserLoginSession).toHaveBeenCalledWith('github');
    expect(container.querySelector('iframe')?.getAttribute('src')).toBe(fresh.embedUrl);
    expect(container.textContent).not.toContain('等待登录已超时');
    expect(container.textContent).toContain('等待登录中');
    expect(consoleErrors.join(' ')).not.toContain('Invalid hook call');
  });

  it('ignores legacy waitTimeoutSec and fabricates no countdown without a deadline', async () => {
    apiMocks.issueBrowserLiveViewTicket.mockResolvedValue({
      sessionId: 'sess-1',
      embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=t1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const { container } = await mount({ waitTimeoutSec: 300, deadlineAt: undefined });
    expect(container.textContent).toContain('等待登录中');
    expect(container.textContent).not.toContain('剩余');
    expect(container.textContent).not.toContain('等待已超时');
    expect(container.textContent).not.toContain('等待登录已超时');
  });

  it('keeps the timeout overlay when the backend supplies an explicit past deadline', async () => {
    apiMocks.issueBrowserLiveViewTicket.mockResolvedValue({
      sessionId: 'sess-1',
      embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=t1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const { container } = await mount({
      deadlineAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(container.textContent).toContain('等待已超时');
    expect(container.textContent).toContain('等待登录已超时');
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

describe('unbound profileKey (anonymous run) login', () => {
  it('opens the Live View from the session ticket and saves in place via the decision API', async () => {
    apiMocks.issueBrowserLiveViewTicket.mockResolvedValue({
      sessionId: 'sess-1',
      embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=t1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    apiMocks.submitInterruptionDecision.mockResolvedValue({
      status: 'active',
      resolved: true,
      resumed: true,
      profileKey: 'auto.example.com',
    });

    const { container, onClose, onInPlaceResumed } = await mount({
      profileKey: undefined,
      profileDisplayName: undefined,
      siteDomain: 'example.com',
      hint: '请用扫码登录',
      deadlineAt: new Date(Date.now() + 300_000).toISOString(),
    });
    expect(apiMocks.startBrowserLoginSession).not.toHaveBeenCalled();
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('ticket=t1');
    expect(container.textContent).toContain('example.com');
    expect(container.textContent).toContain('请用扫码登录');

    await act(async () => {
      buttonByText(container, '我已完成登录，继续运行').click();
    });
    await flush();

    expect(apiMocks.submitInterruptionDecision).toHaveBeenCalledWith('sess-1', {
      checkpointKind: 'browser_login',
      decision: 'login_completed',
      checkpointId: 'cp-1',
    });
    expect(onInPlaceResumed).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('opens a fresh implicit site session when suspended without profileKey, then re-runs the step', async () => {
    const fresh = {
      sessionId: 'sess-fresh',
      embedUrl: '/api/browser/sessions/sess-fresh/live-view?ticket=t2',
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
    apiMocks.startBrowserLoginSession
      .mockRejectedValueOnce(new ApiRequestError(404, { error: 'profile not found' }))
      .mockResolvedValueOnce(fresh);
    apiMocks.submitInterruptionDecision.mockResolvedValue({
      status: 'active',
      resolved: false,
      resumed: false,
      profileKey: 'auto.example.com',
    });
    apiMocks.resumeBrowserCheckpoint.mockResolvedValue({ ok: true, runId: 'run-2' });

    const { container, onResumed } = await mount({
      profileKey: undefined,
      profileDisplayName: undefined,
      siteDomain: 'example.com',
      suspended: true,
      deadlineAt: new Date(Date.now() + 300_000).toISOString(),
    });
    expect(apiMocks.startBrowserLoginSession).toHaveBeenNthCalledWith(1, 'auto.example.com');
    expect(apiMocks.createBrowserProfile).toHaveBeenCalledWith({
      profileKey: 'auto.example.com',
      displayName: 'example.com',
      startUrl: 'https://example.com/login',
      allowedDomains: ['example.com', '*.example.com'],
    });
    expect(apiMocks.startBrowserLoginSession).toHaveBeenNthCalledWith(2, 'auto.example.com');
    expect(container.querySelector('iframe')?.getAttribute('src')).toContain('sess-fresh');

    await act(async () => {
      buttonByText(container, '我已完成登录，继续运行').click();
    });
    await flush();

    // A fresh path-B session has no waiter, so the decision omits the checkpointId.
    expect(apiMocks.submitInterruptionDecision).toHaveBeenCalledWith('sess-fresh', {
      checkpointKind: 'browser_login',
      decision: 'login_completed',
    });
    expect(apiMocks.resumeBrowserCheckpoint).toHaveBeenCalledWith('run-1', 'step-1', 1);
    expect(onResumed).toHaveBeenCalledWith('run-2');
  });
});


describe('Issue #112 BrowserLoginDrawer auth-wall evidence summary', () => {
  it('renders the whitelist Chinese summary only when authWallEvidence is provided', async () => {
    apiMocks.issueBrowserLiveViewTicket.mockResolvedValue({
      checkedAt: new Date().toISOString(),
      ticket: 't1',
      embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=t1',
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    const evidence: AuthWallEvidence = {
      schemaVersion: 1,
      evaluatedAt: '2026-01-01T00:00:00.000Z',
      detector: 'rules+lazy',
      branch: 'login_modal',
      kind: 'login_modal',
      confidence: 'medium',
      signals: ['login'],
      lazy: { deferred: true, triggers: ['obscured_action'] },
      dismiss: {
        attempted: true,
        clicked: true,
        outcome: 'still_present',
        reasonCode: 'still_present',
      },
    };
    const withEvidence = await mount({ authWallEvidence: evidence });
    expect(withEvidence.container.querySelector('[data-auth-wall-evidence="true"]')).not.toBeNull();
    expect(withEvidence.container.textContent).toContain('拦截判定摘要');
    expect(withEvidence.container.textContent).toContain('点击目标被遮挡');
    expect(withEvidence.container.textContent).toContain('关闭后遮挡仍存在');
    const dialog = withEvidence.container.querySelector('[role="dialog"][aria-modal="true"]');
    expect(dialog).not.toBeNull();
    // P1-6: summary must render inside the live-view dialog/focus-trap, in a compact collapsible slot.
    const slot = dialog!.querySelector('[data-live-view-evidence-slot="true"]');
    expect(slot).not.toBeNull();
    expect(slot!.closest('[aria-modal="true"]')).toBe(dialog);
    expect(slot!.querySelector('dl[aria-label="拦截判定摘要"]')).not.toBeNull();
    expect(slot!.querySelector('button[aria-expanded="true"]')).not.toBeNull();
    expect(withEvidence.container.querySelector('[data-live-view-evidence-slot="true"]')).toBe(slot);
    expect(
      Array.from(withEvidence.container.querySelectorAll('[data-auth-wall-evidence="true"]')).every(
        (node) => node.closest('[aria-modal="true"]') === dialog,
      ),
    ).toBe(true);
    // Existing login controls still work alongside the summary.
    await act(async () => {
      buttonByText(withEvidence.container, '我已完成登录，继续运行').click();
    });
    await flush();

    apiMocks.issueBrowserLiveViewTicket.mockResolvedValue({
      checkedAt: new Date().toISOString(),
      ticket: 't2',
      embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=t2',
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    const withoutEvidence = await mount();
    expect(withoutEvidence.container.querySelector('[data-auth-wall-evidence="true"]')).toBeNull();
    expect(withoutEvidence.container.textContent).not.toContain('拦截判定摘要');
  });
});
