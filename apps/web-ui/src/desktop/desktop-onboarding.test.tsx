// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DesktopBridgeApi,
  DesktopBrowserInstallSnapshot,
  DesktopBrowserStatus,
  DesktopPrefs,
} from '@secondloop/core';

const h = vi.hoisted(() => ({
  getDesktopBrowserStatus: vi.fn(),
  detectDesktopBrowser: vi.fn(),
  startDesktopBrowserInstall: vi.fn(),
  cancelDesktopBrowserInstall: vi.fn(),
  subscribeDesktopBrowserInstall: vi.fn(),
}));

vi.mock('../api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.js')>();
  return { ...actual, ...h };
});

import { DesktopOnboardingScreen } from './DesktopOnboardingScreen.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  delete (window as Window & { secondloopDesktop?: DesktopBridgeApi }).secondloopDesktop;
});

async function flush(times = 10): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function prefsFixture(over: Partial<DesktopPrefs> = {}): DesktopPrefs {
  return {
    trustedLocalScriptsAccepted: false,
    trustedAcceptedAt: null,
    autoCheckUpdates: true,
    lastUpdateCheckAt: null,
    lastUpdateStatus: null,
    lastUpdateMessage: null,
    ...over,
  };
}

function installSnapshot(
  over: Partial<DesktopBrowserInstallSnapshot> = {},
): DesktopBrowserInstallSnapshot {
  return {
    active: true,
    progress: {
      id: 'browser-binary:cft',
      kind: 'browser-binary',
      label: '独立浏览器组件',
      status: 'downloading',
      receivedBytes: 0,
      totalBytes: 0,
      updatedAt: '2026-03-01T00:00:00.000Z',
    },
    speedBytesPerSec: null,
    etaSeconds: null,
    mirrorLabel: null,
    logs: [],
    resumable: true,
    errorCode: null,
    errorMessage: null,
    ...over,
  };
}

function statusFixture(
  over: Partial<DesktopBrowserStatus> = {},
): DesktopBrowserStatus {
  return {
    available: true,
    channel: 'chrome',
    source: 'local',
    version: '131.0.0.0',
    detectedVersion: '131.0.0.0',
    minSupportedVersion: 120,
    executablePath: '/opt/chrome',
    code: null,
    reason: null,
    canDownloadCfT: true,
    managedInstalled: false,
    managedExecutablePath: null,
    managedVersion: null,
    cacheBytes: 0,
    downloadDirBytes: 0,
    install: installSnapshot({ active: false, progress: null }),
    ...over,
  };
}

interface BridgeHarness {
  bridge: DesktopBridgeApi;
  updatePrefs: ReturnType<typeof vi.fn>;
  copyDiagnostics: ReturnType<typeof vi.fn>;
}

function installBridge(over: Partial<DesktopBridgeApi> = {}): BridgeHarness {
  const getPrefs = vi.fn(async () => prefsFixture());
  const updatePrefs = vi.fn(async (patch: Partial<DesktopPrefs>) =>
    prefsFixture({ ...patch }),
  );
  const copyDiagnostics = vi.fn(async () => ({ ok: true, text: 'diagnostics' }));
  const bridge = {
    getSystemInfo: vi.fn(),
    openDataDir: vi.fn(async () => ({ ok: true })),
    copyDiagnostics,
    getPrefs,
    updatePrefs,
    exportLocalBackup: vi.fn(async () => ({ ok: true })),
    checkForUpdates: vi.fn(),
    ...over,
  } as unknown as DesktopBridgeApi;
  (window as Window & { secondloopDesktop?: DesktopBridgeApi }).secondloopDesktop = bridge;
  return { bridge, updatePrefs, copyDiagnostics };
}

async function mount(props: React.ComponentProps<typeof DesktopOnboardingScreen> = {}): Promise<{
  container: HTMLDivElement;
  onDone: ReturnType<typeof vi.fn>;
  onSkip: ReturnType<typeof vi.fn>;
}> {
  const onDone = vi.fn();
  const onSkip = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<DesktopOnboardingScreen onDone={onDone} onSkip={onSkip} {...props} />);
  });
  await flush();
  return { container, onDone, onSkip };
}

beforeEach(() => {
  for (const mock of Object.values(h)) mock.mockReset();
  h.getDesktopBrowserStatus.mockResolvedValue(statusFixture());
  h.detectDesktopBrowser.mockResolvedValue(statusFixture());
  h.startDesktopBrowserInstall.mockResolvedValue(null);
  h.cancelDesktopBrowserInstall.mockResolvedValue(undefined);
  h.subscribeDesktopBrowserInstall.mockReturnValue(vi.fn());
});

describe('DesktopOnboardingScreen · trust card (P2 contract ②)', () => {
  it('skips download when Chrome/Edge exists, defaults unchecked, and saves prefs only after checking', async () => {
    const { updatePrefs } = installBridge();
    const { container, onDone } = await mount();

    const root = container.querySelector<HTMLElement>('[data-desktop-onboarding="true"]');
    expect(root).not.toBeNull();
    expect(root?.classList.contains('pt-8')).toBe(true);
    expect(root?.classList.contains('sl-onboarding-root')).toBe(true);
    const dragStrip = container.querySelector<HTMLElement>(
      '[data-desktop-titlebar-drag-region="true"].sl-titlebar-drag-strip',
    );
    expect(dragStrip).not.toBeNull();
    expect(dragStrip?.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelector('[data-desktop-onboarding-card="true"]')?.className).toContain(
      'max-w-[540px]',
    );
    expect(root?.getAttribute('data-onboarding-view')).toBe('trust');
    expect(container.querySelectorAll('[data-onboarding-progress-step]').length).toBe(3);
    expect(container.textContent).toContain('工作流脚本将在本机直接运行，请仅运行您创建或信任的工作流与技能。');

    const checkbox = container.querySelector<HTMLInputElement>(
      '[data-onboarding-trust-checkbox="true"]',
    );
    const start = container.querySelector<HTMLButtonElement>('[data-onboarding-start="true"]');
    expect(checkbox?.checked).toBe(false);
    expect(start?.disabled).toBe(true);
    expect(start?.className).toContain('disabled:opacity-40');
    expect(start?.textContent).toContain('知道了，开始使用');

    await act(async () => {
      checkbox?.click();
    });
    expect(checkbox?.checked).toBe(true);
    expect(start?.disabled).toBe(false);

    await act(async () => {
      start?.click();
    });
    await flush();
    expect(updatePrefs).toHaveBeenCalledWith({ trustedLocalScriptsAccepted: true });
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});

describe('DesktopOnboardingScreen · on-demand download', () => {
  it('renders live SSE progress, mono metrics, collapsible logs and cancels cleanly', async () => {
    installBridge();
    h.getDesktopBrowserStatus.mockResolvedValue(
      statusFixture({ available: false, channel: null, install: installSnapshot({ active: false, progress: null }) }),
    );
    let handlers:
      | {
          onSnapshot?: (snapshot: DesktopBrowserInstallSnapshot) => void;
        }
      | null = null;
    const unsubscribe = vi.fn();
    h.subscribeDesktopBrowserInstall.mockImplementation((incoming: unknown) => {
      handlers = incoming as typeof handlers;
      return unsubscribe;
    });
    const { container, onSkip } = await mount();

    expect(h.startDesktopBrowserInstall).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-onboarding-view="downloading"]')).not.toBeNull();
    expect(container.textContent).toContain('未检测到本机 Chrome / Edge');
    expect(container.textContent).toContain('已自动启用国内高速镜像 · 支持断点续传');

    await act(async () => {
      handlers?.onSnapshot?.(
        installSnapshot({
          progress: {
            id: 'browser-binary:cft',
            kind: 'browser-binary',
            label: '独立浏览器组件',
            status: 'downloading',
            receivedBytes: 71_722_598,
            totalBytes: 180_355_472,
            fraction: 0.4,
            updatedAt: '2026-03-01T00:00:00.000Z',
          },
          speedBytesPerSec: 9 * 1_048_576,
          etaSeconds: 12,
          logs: [
            { ts: '2026-03-01T00:00:01.000Z', message: '正在连接国内镜像源', level: 'info' },
          ],
        }),
      );
    });

    expect(container.querySelector('[data-onboarding-progress-percent="true"]')?.textContent).toBe('40%');
    const metrics = container.querySelector('[data-onboarding-metrics-bytes="true"]')?.textContent ?? '';
    expect(metrics).toContain('68.4 MB / 172 MB');
    expect(metrics).toContain('9.0 MB/s');
    expect(metrics).toContain('预计剩余 12 秒');
    const logs = container.querySelector('[data-onboarding-logs="true"]');
    expect(logs?.textContent).toContain('正在连接国内镜像源');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-onboarding-log-toggle="true"]')?.click();
    });
    expect(container.querySelector('[data-onboarding-logs="true"]')).toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-onboarding-skip="true"]')?.click();
    });
    await flush();
    expect(h.cancelDesktopBrowserInstall).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalled();
    expect(onSkip).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-desktop-onboarding="true"]')?.getAttribute('data-onboarding-view'),
    ).toBe('trust');
    expect(container.querySelector('[data-onboarding-trust-card="true"]')).not.toBeNull();
    expect(
      container.querySelector('[data-onboarding-trust-notice="true"]')?.textContent,
    ).toContain('请先阅读并勾选确认本地运行安全说明');
  });

  it('P0-1: cancelling during the loading view lands on the blocking trust card and never calls onSkip', async () => {
    let resolvePrefs: ((prefs: DesktopPrefs) => void) | null = null;
    const getPrefs = vi.fn(
      () =>
        new Promise<DesktopPrefs>((resolve) => {
          resolvePrefs = resolve;
        }),
    );
    const { bridge: _bridge, updatePrefs } = installBridge({ getPrefs });
    const { container, onDone, onSkip } = await mount();
    expect(container.querySelector('[data-onboarding-loading="true"]')).not.toBeNull();
    expect(container.querySelector('[data-onboarding-trust-card="true"]')).toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-onboarding-skip="true"]')?.click();
    });
    await flush();
    expect(onSkip).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-desktop-onboarding="true"]')?.getAttribute('data-onboarding-view'),
    ).toBe('trust');
    expect(container.querySelector('[data-onboarding-trust-card="true"]')).not.toBeNull();

    await act(async () => {
      resolvePrefs?.(prefsFixture());
    });
    await flush();
    // The stale prefs response must not dismiss the trust card or call onDone.
    expect(onDone).not.toHaveBeenCalled();
    expect(updatePrefs).not.toHaveBeenCalled();
    expect(container.querySelector('[data-onboarding-trust-card="true"]')).not.toBeNull();
  });

  it('P0-1: pref-read failure stays on the blocking trust card and still requires explicit confirmation', async () => {
    const getPrefs = vi.fn(async (): Promise<DesktopPrefs> => {
      throw new Error('prefs unavailable');
    });
    const { updatePrefs } = installBridge({ getPrefs });
    const { container, onDone, onSkip } = await mount();
    expect(
      container.querySelector('[data-desktop-onboarding="true"]')?.getAttribute('data-onboarding-view'),
    ).toBe('trust');
    expect(
      container.querySelector('[data-onboarding-trust-notice="true"]')?.textContent,
    ).toContain('读取本机偏好设置失败');
    expect(h.getDesktopBrowserStatus).not.toHaveBeenCalled();
    expect(onSkip).not.toHaveBeenCalled();
    const checkbox = container.querySelector<HTMLInputElement>(
      '[data-onboarding-trust-checkbox="true"]',
    );
    await act(async () => {
      checkbox?.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-onboarding-start="true"]')?.click();
    });
    await flush();
    expect(updatePrefs).toHaveBeenCalledWith({ trustedLocalScriptsAccepted: true });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('P0-1/P1-6: a non-resumable failure clears partial files copy and cancel still cannot skip trust', async () => {
    const { updatePrefs: _updatePrefs } = installBridge();
    h.getDesktopBrowserStatus.mockResolvedValue(
      statusFixture({ available: false, channel: null, install: installSnapshot({ active: false, progress: null }) }),
    );
    let handlers:
      | {
          onSnapshot?: (snapshot: DesktopBrowserInstallSnapshot) => void;
          onError?: (message: string) => void;
        }
      | null = null;
    h.subscribeDesktopBrowserInstall.mockImplementation((incoming: unknown) => {
      handlers = incoming as typeof handlers;
      return vi.fn();
    });
    const { container, onSkip } = await mount();
    await act(async () => {
      handlers?.onSnapshot?.(
        installSnapshot({
          active: false,
          resumable: false,
          errorMessage: '网络连接中断',
          progress: {
            id: 'browser-binary:cft',
            kind: 'browser-binary',
            label: '独立浏览器组件',
            status: 'failed',
            receivedBytes: 10,
            totalBytes: 100,
            updatedAt: '2026-03-01T00:00:00.000Z',
          },
        }),
      );
    });
    expect(
      container.querySelector('[data-desktop-onboarding="true"]')?.getAttribute('data-onboarding-view'),
    ).toBe('failed');
    expect(container.querySelector('[data-onboarding-error="true"]')?.textContent).toContain(
      '未完成的安装文件已清理',
    );
    expect(container.querySelector('[data-onboarding-error="true"]')?.textContent).not.toContain(
      '已下载的部分已保留',
    );
    await act(async () => {
      handlers?.onError?.('实时进度连接中断，请稍后重试。');
    });
    expect(container.querySelector('[data-onboarding-stream-error="true"]')?.textContent).toContain(
      '实时进度连接中断',
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-onboarding-skip="true"]')?.click();
    });
    await flush();
    expect(onSkip).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-desktop-onboarding="true"]')?.getAttribute('data-onboarding-view'),
    ).toBe('trust');
  });

  it('shows a recoverable failure bar with resume, diagnostics copy and re-detect', async () => {
    const { copyDiagnostics } = installBridge();
    h.getDesktopBrowserStatus.mockResolvedValue(
      statusFixture({ available: false, channel: null, install: installSnapshot({ active: false, progress: null }) }),
    );
    let handlers:
      | {
          onSnapshot?: (snapshot: DesktopBrowserInstallSnapshot) => void;
        }
      | null = null;
    h.subscribeDesktopBrowserInstall.mockImplementation((incoming: unknown) => {
      handlers = incoming as typeof handlers;
      return vi.fn();
    });
    const { container } = await mount();

    await act(async () => {
      handlers?.onSnapshot?.(
        installSnapshot({
          active: false,
          progress: {
            id: 'browser-binary:cft',
            kind: 'browser-binary',
            label: '独立浏览器组件',
            status: 'failed',
            receivedBytes: 20 * 1_048_576,
            totalBytes: 180_355_472,
            fraction: 0.12,
            updatedAt: '2026-03-01T00:00:00.000Z',
          },
          errorMessage: '网络连接中断，已下载的部分已保留',
        }),
      );
    });

    expect(container.querySelector('[data-onboarding-view="failed"]')).not.toBeNull();
    expect(container.querySelector('[data-onboarding-error="true"]')?.textContent).toContain(
      '网络连接中断，已下载的部分已保留',
    );
    expect(container.querySelector('[data-onboarding-progress-percent="true"]')?.textContent).toBe(
      '12%',
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-onboarding-copy-diagnostics="true"]')?.click();
    });
    await flush();
    expect(copyDiagnostics).toHaveBeenCalledTimes(1);

    const startsBefore = h.startDesktopBrowserInstall.mock.calls.length;
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-onboarding-retry="true"]')?.click();
    });
    await flush();
    expect(h.startDesktopBrowserInstall.mock.calls.length).toBe(startsBefore + 1);

    // Retry re-enters the download view; another failure brings the recovery actions back.
    await act(async () => {
      handlers?.onSnapshot?.(
        installSnapshot({
          active: false,
          progress: {
            id: 'browser-binary:cft',
            kind: 'browser-binary',
            label: '独立浏览器组件',
            status: 'failed',
            receivedBytes: 20 * 1_048_576,
            totalBytes: 180_355_472,
            fraction: 0.12,
            updatedAt: '2026-03-01T00:00:00.000Z',
          },
          errorMessage: '网络连接中断，已下载的部分已保留',
        }),
      );
    });
    expect(container.querySelector('[data-onboarding-redetect="true"]')).not.toBeNull();
    h.detectDesktopBrowser.mockResolvedValue(statusFixture({ available: true }));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-onboarding-redetect="true"]')?.click();
    });
    await flush();
    expect(h.detectDesktopBrowser).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-onboarding-view="trust"]')).not.toBeNull();
  });
});
