// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '@secondloop/ui-canvas';
import type { ProjectedBrowserWindowState } from '@secondloop/ui-canvas';
import { BrowserLiveViewModal } from '../shell/BrowserLiveViewModal.js';
import { describeBrowserWindowActionError } from '../api.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

beforeEach(() => {
  // These cases exercise the desktop shell surface; plain-web hiding is covered separately.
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

function mountModal(
  over: Partial<React.ComponentProps<typeof BrowserLiveViewModal>> = {},
): {
  container: HTMLDivElement;
  props: React.ComponentProps<typeof BrowserLiveViewModal>;
} {
  const props: React.ComponentProps<typeof BrowserLiveViewModal> = {
    title: '请登录目标网站以继续运行',
    accountLabel: '测试账号',
    domain: 'example.com',
    addressUrl: 'https://example.com/login',
    guidance: '请完成登录后继续',
    embedUrl: '/api/browser/sessions/sess-1/live-view?ticket=t1',
    busy: false,
    error: null,
    savingLabel: '我已完成登录，继续运行',
    onRefresh: vi.fn(),
    onAbort: vi.fn(),
    onSave: vi.fn(),
    onCancel: vi.fn(),
    ...over,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<BrowserLiveViewModal {...props} />));
  return { container, props };
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

function findButton(container: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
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

describe('BrowserLiveViewModal · dual-mode bar 5 states', () => {
  it('state 1: default embedded state keeps the 40px bar, green badge and blue primary CTA', () => {
    const { container } = mountModal();
    const bar = container.querySelector('[data-browser-dual-mode-bar="true"]');
    expect(bar?.getAttribute('data-browser-dual-mode-state')).toBe('embedded');
    expect(bar?.textContent).toContain('独立隔离窗口 · 不碰日常浏览器数据');
    const popout = container.querySelector<HTMLButtonElement>(
      '[data-browser-dual-mode-popout="true"]',
    );
    expect(popout?.textContent).toContain('弹出独立窗口接管');
    expect(popout?.className).toContain('bg-accent-solid');

    // Existing statePill/wait markup stays intact (zero break for wave2b tests).
    expect(container.querySelector('[data-live-view-wait="true"]')?.textContent).toContain(
      '等待登录中',
    );
    const connectedEvent = new MessageEvent('message', {
      data: { type: 'secondloop-live-view', status: 'connected' },
      origin: window.location.origin,
    });
    act(() => {
      window.dispatchEvent(connectedEvent);
    });
    const pill = Array.from(container.querySelectorAll('span')).find(
      (span) => span.textContent === '已连接',
    );
    expect(pill?.parentElement?.className).toContain('bg-success-soft');
    expect(pill?.parentElement?.className).toContain('text-success-ink');
  });

  it('state 2: detached takeover shows the light-blue tag, central hand-back CTA and simplified footer', () => {
    const onHandBackToAi = vi.fn();
    const onFocusWindow = vi.fn();
    const onSave = vi.fn();
    const { container } = mountModal({
      windowState: windowState(),
      onHandBackToAi,
      onFocusWindow,
      onSave,
    });

    const bar = container.querySelector('[data-browser-dual-mode-bar="true"]');
    expect(bar?.getAttribute('data-browser-dual-mode-state')).toBe('detached');
    const tag = container.querySelector('[data-browser-dual-mode-detached="true"]');
    expect(tag?.textContent).toContain('独立窗口已弹出');
    expect(tag?.className).toContain('bg-accent-soft');
    expect(tag?.className).toContain('text-accent-ink');

    const overlay = container.querySelector('[data-browser-dual-mode-overlay="detached"]');
    expect(overlay?.className).toContain('bg-live-view-bg');
    expect(overlay?.textContent).toContain('独立浏览器窗口已弹出');
    expect(overlay?.textContent).toContain('请直接在该窗口完成登录或验证');

    act(() => {
      buttonByText(container, '已完成接管，交回 AI').click();
      buttonByText(container, '重新把窗口置前').click();
    });
    expect(onHandBackToAi).toHaveBeenCalledTimes(1);
    expect(onFocusWindow).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();

    const footer = container.querySelector('[data-live-view-footer="true"]');
    expect(footer?.textContent).toContain('接管中 · 完成后请点击画面中央交回 AI');
    expect(footer?.textContent).toContain('取消');
    expect(footer?.textContent).not.toContain('我已完成登录，继续运行');
    expect(findButton(footer as ParentNode, '我已完成登录，继续运行')).toBeUndefined();
  });

  it('state 2 busy: action buttons are disabled while a window action is in flight', () => {
    const { container } = mountModal({
      windowState: windowState(),
      windowActionBusy: true,
      onHandBackToAi: vi.fn(),
      onFocusWindow: vi.fn(),
    });
    expect(findButton(container, '已完成接管，交回 AI')?.disabled).toBe(true);
    expect(findButton(container, '重新把窗口置前')?.disabled).toBe(true);
  });

  it('state 1: minimized without frameStalled stays embedded (no stalled overlay) with the pop-out CTA', () => {
    const minimized = mountModal({
      windowState: windowState({
        state: 'minimized',
        visible: false,
        frameStalled: false,
      }),
    });
    const bar = minimized.container.querySelector('[data-browser-dual-mode-bar="true"]');
    expect(bar?.getAttribute('data-browser-dual-mode-state')).toBe('embedded');
    expect(minimized.container.querySelector('[data-browser-dual-mode-overlay="stalled"]')).toBeNull();
    expect(minimized.container.querySelector('[data-browser-dual-mode-overlay]')).toBeNull();
    const popout = minimized.container.querySelector<HTMLButtonElement>(
      '[data-browser-dual-mode-popout="true"]',
    );
    expect(popout?.textContent).toContain('弹出独立窗口接管');
    expect(popout?.className).toContain('bg-accent-solid');
    expect(minimized.container.textContent).not.toContain('浏览器窗口在后台已暂停刷新');
  });

  it('state 3: frameStalled true shows the stalled card and 弹出查看', () => {
    const onPopOutWindow = vi.fn();
    const stalled = mountModal({
      windowState: windowState({
        state: 'minimized',
        visible: false,
        frameStalled: true,
        stalledSinceMs: 1_700_000_000_000,
      }),
      onPopOutWindow,
    });
    const bar = stalled.container.querySelector('[data-browser-dual-mode-bar="true"]');
    expect(bar?.getAttribute('data-browser-dual-mode-state')).toBe('stalled');
    expect(stalled.container.querySelector('[data-browser-dual-mode-overlay="stalled"]')).not.toBeNull();
    expect(stalled.container.textContent).toContain(
      '浏览器窗口在后台已暂停刷新，点击弹出可查看实时画面',
    );
    act(() => buttonByText(stalled.container, '弹出查看').click());
    expect(onPopOutWindow).toHaveBeenCalledTimes(1);
  });

  it('state 4: queued shows the top blue queue banner with the queue position', () => {
    const { container } = mountModal({ queued: true, queuePosition: 2 });
    const bar = container.querySelector('[data-browser-dual-mode-bar="true"]');
    expect(bar?.getAttribute('data-browser-dual-mode-state')).toBe('queued');
    const banner = container.querySelector('[data-browser-dual-mode-queued="true"]');
    expect(banner?.className).toContain('bg-accent-soft');
    expect(banner?.textContent).toContain('已保存登录态，正在等待浏览器空闲槽位继续运行…');
    expect(banner?.textContent).toContain('当前排队第 2 位');
    expect(container.querySelector('[data-browser-dual-mode-overlay="queued"]')?.textContent).toContain(
      '当前排队第 2 位',
    );
  });

  it('state 5: user-closed shows the soft warning card and wires reopen / continue embedded', () => {
    const onReopenWindow = vi.fn();
    const onContinueEmbedded = vi.fn();
    const { container } = mountModal({
      windowState: windowState({
        state: 'closed',
        available: true,
        visible: false,
        reason: 'user_closed',
      }),
      onReopenWindow,
      onContinueEmbedded,
    });

    const overlay = container.querySelector('[data-browser-dual-mode-overlay="closed"]');
    expect(overlay?.textContent).toContain('独立浏览器窗口已关闭，当前登录态已尽量保存');
    act(() => buttonByText(container, '重新打开浏览器会话').click());
    expect(onReopenWindow).toHaveBeenCalledTimes(1);

    act(() => buttonByText(container, '继续内嵌查看').click());
    expect(onContinueEmbedded).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-browser-dual-mode-overlay="closed"]')).toBeNull();
  });

  it('renders a friendly inline message for window action errors', () => {
    const withCode = (status: number, code: string): Error => {
      const error = new ApiRequestError(status, { error: code } as never) as unknown as {
        code?: string;
      };
      error.code = code;
      return error as unknown as Error;
    };
    const message = describeBrowserWindowActionError(withCode(409, 'not_parked'));
    expect(message).toContain('尚未暂停等待人工操作');
    expect(describeBrowserWindowActionError(withCode(409, 'window_unavailable'))).toContain(
      '内嵌画面',
    );
    const { container } = mountModal({ windowActionError: message });
    expect(container.querySelector('[data-browser-dual-mode-error="true"]')?.textContent).toBe(
      message,
    );
  });

  it('keeps header/footer wrapping with min-w-0 guards (P2 contract ①)', () => {
    const { container } = mountModal({
      windowState: windowState(),
      stepLabel: '非常长的步骤名称用以验证不会产生横向溢出',
    });
    const header = container.querySelector('[data-live-view-header="true"]');
    const footer = container.querySelector('[data-live-view-footer="true"]');
    expect(header?.className).toContain('flex-wrap');
    expect(header?.className).toContain('min-w-0');
    expect(header?.querySelector('.min-w-0')).not.toBeNull();
    expect(footer?.className).toContain('flex-wrap');
    expect(footer?.className).toContain('min-w-0');
    expect(footer?.querySelector('.min-w-0')).not.toBeNull();
  });

  it('footer privacy copy is desktop-specific, while plain web keeps the legacy server copy', () => {
    const desktop = mountModal();
    const desktopFooter = desktop.container.querySelector('[data-live-view-footer="true"]');
    expect(desktopFooter?.textContent).toContain(
      '登录态仅加密保存在本机隔离目录，不接触日常浏览器数据',
    );
    expect(desktopFooter?.textContent).not.toContain('前端不会接触任何登录凭据');

    delete (window as Window & { secondloopDesktop?: unknown }).secondloopDesktop;
    const web = mountModal();
    const webFooter = web.container.querySelector('[data-live-view-footer="true"]');
    expect(webFooter?.textContent).toContain(
      '登录态仅加密保存在服务端，前端不会接触任何登录凭据',
    );
    expect(webFooter?.textContent).not.toContain('不接触日常浏览器数据');
  });

  it('P1-9: plain web hides the dual-mode bar, pop-out and overlay even with window state (no bridge)', () => {
    delete (window as Window & { secondloopDesktop?: unknown }).secondloopDesktop;
    const onPopOutWindow = vi.fn();
    const onReopenWindow = vi.fn();
    const { container } = mountModal({
      windowState: windowState({ state: 'minimized', visible: false }),
      onPopOutWindow,
      onReopenWindow,
    });
    expect(container.querySelector('[data-browser-dual-mode-bar="true"]')).toBeNull();
    expect(container.querySelector('[data-browser-dual-mode-overlay]')).toBeNull();
    expect(container.textContent).not.toContain('弹出独立窗口接管');
    expect(findButton(container, '弹出查看')).toBeUndefined();
    expect(findButton(container, '重新打开浏览器会话')).toBeUndefined();
    expect(container.textContent).toContain('我已完成登录，继续运行');
    expect(onPopOutWindow).not.toHaveBeenCalled();
    expect(onReopenWindow).not.toHaveBeenCalled();
  });
});
