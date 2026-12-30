// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DesktopBridgeApi,
  DesktopBrowserInstallSnapshot,
  DesktopBrowserStatus,
  DesktopPrefs,
  DesktopSystemInfo,
  DesktopUpdateCheckResult,
} from '@secondloop/core';

const h = vi.hoisted(() => ({
  getDesktopBrowserStatus: vi.fn(),
  detectDesktopBrowser: vi.fn(),
  startDesktopBrowserInstall: vi.fn(),
  cancelDesktopBrowserInstall: vi.fn(),
  clearDesktopBrowserCache: vi.fn(),
  selectDesktopBrowserEngine: vi.fn(),
  subscribeDesktopBrowserInstall: vi.fn(),
}));

vi.mock('../api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api.js')>();
  return { ...actual, ...h };
});

import { DesktopManagerDrawer } from './DesktopManagerDrawer.js';

type UpdateStatusSnapshotFixture = DesktopUpdateCheckResult & {
  installing?: boolean;
  revision?: number;
};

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

function systemInfoFixture(over: Partial<DesktopSystemInfo> = {}): DesktopSystemInfo {
  return {
    platform: 'linux',
    arch: 'arm64',
    osLabel: 'Linux arm64',
    appVersion: '2.3.4',
    electronVersion: '39.8.10',
    nodeVersion: '22.19.0',
    userDataDir: '/home/tester/.config/secondloop-desktop/data',
    controlPlaneUrl: 'http://127.0.0.1:45891',
    isPackaged: true,
    ...over,
  };
}

function prefsFixture(over: Partial<DesktopPrefs> = {}): DesktopPrefs {
  return {
    trustedLocalScriptsAccepted: true,
    trustedAcceptedAt: '2026-03-01T00:00:00.000Z',
    autoCheckUpdates: true,
    lastUpdateCheckAt: null,
    lastUpdateStatus: null,
    lastUpdateMessage: null,
    ...over,
  };
}

type BrowserStatusFixture = DesktopBrowserStatus & {
  preferredEngine?: 'auto' | 'system' | 'managed';
};

function browserStatusFixture(over: Partial<BrowserStatusFixture> = {}): BrowserStatusFixture {
  return {
    preferredEngine: 'auto',
    available: true,
    channel: 'msedge',
    source: 'local',
    version: '131.0.0.0',
    detectedVersion: '131.0.0.0',
    minSupportedVersion: 120,
    executablePath: '/usr/bin/microsoft-edge',
    code: null,
    reason: null,
    canDownloadCfT: true,
    managedInstalled: false,
    managedExecutablePath: null,
    managedVersion: null,
    cacheBytes: 286 * 1_048_576,
    downloadDirBytes: 0,
    install: {
      active: false,
      progress: null,
      speedBytesPerSec: null,
      etaSeconds: null,
      mirrorLabel: null,
      logs: [],
      resumable: true,
      errorCode: null,
      errorMessage: null,
    },
    ...over,
  };
}

interface BridgeHarness {
  bridge: DesktopBridgeApi;
  openDataDir: ReturnType<typeof vi.fn>;
  copyDiagnostics: ReturnType<typeof vi.fn>;
  updatePrefs: ReturnType<typeof vi.fn>;
  checkForUpdates: ReturnType<typeof vi.fn>;
  exportLocalBackup: ReturnType<typeof vi.fn>;
}

function installBridge(over: Partial<DesktopBridgeApi> = {}): BridgeHarness {
  let prefs = prefsFixture();
  const openDataDir = vi.fn(async () => ({ ok: true }));
  const copyDiagnostics = vi.fn(async () => ({ ok: true, text: 'diag' }));
  const updatePrefs = vi.fn(async (patch: Partial<DesktopPrefs>) => {
    prefs = { ...prefs, ...patch };
    return prefs;
  });
  const checkForUpdates = vi.fn(async (): Promise<DesktopUpdateCheckResult> => ({
    status: 'up-to-date',
    message: '当前已是最新版本',
    checkedAt: '2026-03-01T00:00:00.000Z',
  }));
  const exportLocalBackup = vi.fn(async () => ({
    ok: true,
    filePath: '/home/tester/SecondLoop-Backup.zip',
  }));
  const bridge = {
    getSystemInfo: vi.fn(async () => systemInfoFixture()),
    openDataDir,
    copyDiagnostics,
    getPrefs: vi.fn(async () => prefs),
    updatePrefs,
    exportLocalBackup,
    checkForUpdates,
    ...over,
  } as unknown as DesktopBridgeApi;
  (window as Window & { secondloopDesktop?: DesktopBridgeApi }).secondloopDesktop = bridge;
  return { bridge, openDataDir, copyDiagnostics, updatePrefs, checkForUpdates, exportLocalBackup };
}

async function mount(
  onClose: () => void = vi.fn<() => void>(),
): Promise<{
  container: HTMLDivElement;
  onClose: () => void;
  root: ReturnType<typeof createRoot>;
}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<DesktopManagerDrawer onClose={onClose} />);
  });
  await flush();
  return { container, onClose, root };
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

beforeEach(() => {
  for (const mock of Object.values(h)) mock.mockReset();
  h.getDesktopBrowserStatus.mockResolvedValue(browserStatusFixture());
  h.detectDesktopBrowser.mockResolvedValue(browserStatusFixture({ channel: 'chrome' }));
  h.startDesktopBrowserInstall.mockResolvedValue(null);
  h.cancelDesktopBrowserInstall.mockResolvedValue(undefined);
  h.clearDesktopBrowserCache.mockResolvedValue(undefined);
  h.selectDesktopBrowserEngine.mockImplementation(async (preference: string) =>
    browserStatusFixture({
      managedInstalled: true,
      channel: preference === 'system' ? 'msedge' : 'cft',
      preferredEngine: preference as 'auto' | 'system' | 'managed',
    }),
  );
  h.subscribeDesktopBrowserInstall.mockReturnValue(vi.fn());
});

describe('DesktopManagerDrawer · layout and dynamic bridge facts (P2 contract ④)', () => {
  it('uses the 460px SideFormDrawer, four sections, dynamic paths/version and danger-ink cache action', async () => {
    installBridge();
    const { container } = await mount();

    const dialog = container.querySelector('[role="dialog"][aria-modal="true"]');
    expect(dialog?.className).toContain('w-[460px]');
    expect(container.querySelector('[data-desktop-manager="true"]')).not.toBeNull();

    const sections = Array.from(
      container.querySelectorAll('[data-desktop-section]'),
    ).map((section) => section.getAttribute('data-desktop-section'));
    expect(sections).toEqual(['status', 'browser', 'version', 'security']);

    const dataDir = container.querySelector('[data-desktop-data-dir="true"]');
    expect(dataDir?.textContent).toBe('/home/tester/.config/secondloop-desktop/data');
    expect(dataDir?.getAttribute('title')).toBe('/home/tester/.config/secondloop-desktop/data');
    expect(dataDir?.className).toContain('font-mono-sm');
    expect(dataDir?.className).toContain('truncate');

    const url = container.querySelector('[data-desktop-local-url="true"]');
    expect(url?.textContent).toBe('http://127.0.0.1:45891');

    const version = container.querySelector('[data-desktop-version="true"]');
    expect(version?.textContent).toBe('v2.3.4 (Linux arm64)');
    expect(container.textContent).not.toContain('~/Library');
    expect(container.textContent).not.toContain('v1.2.0');

    expect(container.querySelector('[data-desktop-browser-engine="true"]')?.textContent).toBe(
      '本机 Edge',
    );
    const cacheNote = container.querySelector<HTMLElement>('[data-desktop-cache-note="true"]');
    expect(cacheNote?.textContent).toContain(
      '已安装浏览器引擎占用 286 MB（299892736 字节）',
    );
    expect(cacheNote?.className).toContain('whitespace-normal');
    expect(cacheNote?.className).toContain('leading-relaxed');
    expect(cacheNote?.className).not.toContain('truncate');
    const managerRoot = container.querySelector<HTMLElement>('[data-desktop-manager="true"]');
    expect(managerRoot?.className).toContain('pb-4');
    expect(
      container.querySelector<HTMLButtonElement>('[data-desktop-action="export-backup"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-desktop-download-residue="true"]')?.textContent).toContain(
      '下载残留 0 MB（0 字节）',
    );

    const clearCache = container.querySelector<HTMLButtonElement>(
      '[data-desktop-action="clear-cache"]',
    );
    expect(clearCache?.className).toContain('border-step-fail-border');
    expect(clearCache?.className).toContain('text-danger-ink');
    expect(clearCache?.className).toContain('hover:bg-step-fail-bg');

    // Cross-platform wording only — never platform-specific file-manager jargon.
    expect(buttonByText(container, '打开数据目录')).toBeTruthy();
  });
});

describe('DesktopManagerDrawer · actions', () => {
  it('confirms cache cleanup with ConfirmDialog and refreshes browser status', async () => {
    installBridge();
    const { container } = await mount();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="clear-cache"]')?.click();
    });
    const confirm = container.querySelector('[role="alertdialog"]');
    expect(confirm?.textContent).toContain('清理浏览器缓存');

    await act(async () => {
      buttonByText(confirm as ParentNode, '清理').click();
    });
    await flush();
    expect(h.clearDesktopBrowserCache).toHaveBeenCalledWith({ removeManaged: false });
    expect(h.getDesktopBrowserStatus.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();

    // Cancel path never clears.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="clear-cache"]')?.click();
    });
    const confirmAgain = container.querySelector('[role="alertdialog"]');
    await act(async () => {
      buttonByText(confirmAgain as ParentNode, '取消').click();
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('opens data dir, copies diagnostics, checks updates and toggles auto-check', async () => {
    const harness = installBridge();
    const { container } = await mount();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="open-data-dir"]')?.click();
    });
    await flush();
    expect(harness.openDataDir).toHaveBeenCalledTimes(1);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="copy-diagnostics"]')?.click();
    });
    await flush();
    expect(harness.copyDiagnostics).toHaveBeenCalledTimes(1);
    expect(buttonByText(container, '已复制')).toBeTruthy();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="check-update"]')?.click();
    });
    await flush();
    expect(harness.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-desktop-update-result="true"]')?.textContent).toBe(
      '当前已是最新版本',
    );

    const autoUpdate = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="启动时自动检查更新"]',
    );
    expect(autoUpdate?.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      autoUpdate?.click();
    });
    await flush();
    expect(harness.updatePrefs).toHaveBeenCalledWith({ autoCheckUpdates: false });
    expect(autoUpdate?.getAttribute('aria-checked')).toBe('false');
  });

  it('shows the exported backup path and stays silent when the save dialog is cancelled', async () => {
    const harness = installBridge();
    const { container } = await mount();

    await act(async () => {
      buttonByText(container, '导出本地备份 →').click();
    });
    await flush();
    expect(harness.exportLocalBackup).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-desktop-backup-result="success"]')?.textContent).toContain(
      '/home/tester/SecondLoop-Backup.zip',
    );

    harness.exportLocalBackup.mockResolvedValueOnce({ ok: false, cancelled: true });
    await act(async () => {
      buttonByText(container, '导出本地备份 →').click();
    });
    await flush();
    expect(container.querySelector('[data-desktop-backup-result="success"]')).toBeNull();
    expect(container.querySelector('[data-desktop-backup-result="error"]')).toBeNull();

    harness.exportLocalBackup.mockResolvedValueOnce({
      ok: false,
      error: '磁盘空间不足',
    });
    await act(async () => {
      buttonByText(container, '导出本地备份 →').click();
    });
    await flush();
    expect(container.querySelector('[data-desktop-backup-result="error"]')?.textContent).toContain(
      '磁盘空间不足',
    );
  });

  it('detects browser changes and shows SSE download progress live', async () => {
    installBridge();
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
      container.querySelector<HTMLButtonElement>('[data-desktop-action="detect-browser"]')?.click();
    });
    await flush();
    expect(h.detectDesktopBrowser).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-desktop-browser-engine="true"]')?.textContent).toBe(
      '本机 Chrome（独立隔离模式）',
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="install-browser"]')?.click();
    });
    await flush();
    expect(h.startDesktopBrowserInstall).toHaveBeenCalledTimes(1);
    expect(handlers).not.toBeNull();
    await act(async () => {
      handlers?.onSnapshot?.({
        active: true,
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
        mirrorLabel: null,
        logs: [],
        resumable: true,
        errorCode: null,
        errorMessage: null,
      });
    });
    expect(
      container.querySelector('[data-desktop-install-progress="true"] [role="progressbar"]')?.getAttribute(
        'aria-valuenow',
      ),
    ).toBe('40');
    expect(container.querySelector('[data-desktop-install-metrics="true"]')?.textContent).toContain(
      '68.4 MB / 172 MB',
    );
    expect(container.querySelector('[data-desktop-install-metrics="true"]')?.textContent).toContain(
      '9.0 MB/s',
    );
  });
});


describe('DesktopManagerDrawer · R1 fixes', () => {
  it('P1-3: shows readable Chinese SSE error and switches engine when managed browser is installed', async () => {
    installBridge();
    h.getDesktopBrowserStatus.mockResolvedValue(
      browserStatusFixture({
        managedInstalled: true,
        managedExecutablePath: '/managed/chrome',
        managedVersion: '131.0.0.0',
        cacheBytes: 286 * 1_048_576,
        downloadDirBytes: 24 * 1_048_576,
      }),
    );
    let handlers: { onError?: (message: string) => void } | null = null;
    h.subscribeDesktopBrowserInstall.mockImplementation((incoming: unknown) => {
      handlers = incoming as typeof handlers;
      return vi.fn();
    });
    const { container } = await mount();
    expect(container.querySelector('[data-desktop-engine-select="true"]')).not.toBeNull();
    expect(
      container.querySelector('[data-desktop-download-residue="true"]')?.textContent,
    ).toContain('下载残留 24 MB（25165824 字节）');
    expect(container.querySelector('[data-desktop-cache-note="true"]')?.textContent).toContain(
      '已安装浏览器引擎占用 286 MB（299892736 字节）',
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-engine-option="managed"]')?.click();
    });
    await flush();
    expect(h.selectDesktopBrowserEngine).toHaveBeenCalledWith('managed');
    expect(
      container.querySelector('[data-desktop-engine-select="true"]')?.textContent,
    ).toContain('优先使用独立内置浏览器');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="install-browser"]')?.click();
    });
    await flush();
    expect(handlers).not.toBeNull();
    await act(async () => {
      handlers?.onError?.('实时进度连接中断，请稍后重试。');
    });
    expect(
      container.querySelector('[data-desktop-install-stream-error="true"]')?.textContent,
    ).toContain('实时进度连接中断');
  });

  it('P1-16: cache cleanup targets download residue, uninstall has its own confirmation and failures are displayed', async () => {
    installBridge();
    h.getDesktopBrowserStatus.mockResolvedValue(
      browserStatusFixture({
        managedInstalled: true,
        cacheBytes: 286 * 1_048_576,
        downloadDirBytes: 24 * 1_048_576,
      }),
    );
    h.clearDesktopBrowserCache.mockRejectedValueOnce(new Error('删除残留文件失败：权限不足'));
    const { container } = await mount();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="clear-cache"]')?.click();
    });
    expect(container.textContent).toContain('清理浏览器缓存');
    expect(container.textContent).toContain('下载残留文件（共 25165824 字节）');
    const confirmButtons = Array.from(container.querySelectorAll('button')).filter(
      (button) => button.textContent?.trim() === '清理',
    );
    await act(async () => {
      confirmButtons.at(-1)?.click();
    });
    await flush();
    expect(h.clearDesktopBrowserCache).toHaveBeenCalledWith({ removeManaged: false });
    expect(container.textContent).toContain('删除残留文件失败：权限不足');

    // Close the failed dialog, then open the separate uninstall confirmation.
    const cancelButtons = Array.from(container.querySelectorAll('button')).filter(
      (button) => button.textContent?.trim() === '取消',
    );
    await act(async () => {
      cancelButtons.at(-1)?.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-desktop-action="remove-managed-browser"]')
        ?.click();
    });
    expect(container.textContent).toContain('卸载独立浏览器引擎');
    expect(container.textContent).toContain('不会影响本机日常浏览器或已保存的登录态');
    const uninstallConfirm = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === '卸载',
    );
    h.clearDesktopBrowserCache.mockResolvedValueOnce(undefined);
    await act(async () => {
      uninstallConfirm?.click();
    });
    await flush();
    expect(h.clearDesktopBrowserCache).toHaveBeenLastCalledWith({ removeManaged: true });
  });

  it('P1-13: discards a late detect response after the drawer unmounts', async () => {
    installBridge();
    let resolveDetect: ((status: DesktopBrowserStatus) => void) | null = null;
    h.detectDesktopBrowser.mockImplementationOnce(
      () =>
        new Promise<DesktopBrowserStatus>((resolve) => {
          resolveDetect = resolve;
        }),
    );
    const { container, root } = await mount();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="detect-browser"]')?.click();
    });
    await act(async () => {
      root.unmount();
    });
    roots.splice(roots.indexOf(root), 1);
    await act(async () => {
      resolveDetect?.(browserStatusFixture({ channel: 'chrome' }));
    });
    await flush();
    // No throw / no late state on unmounted component; the stream must not be created late.
    expect(h.subscribeDesktopBrowserInstall).not.toHaveBeenCalled();
  });

  it('P1-10: backfills preferredEngine from status on open and refresh with honest fallback copy', async () => {
    installBridge();
    h.getDesktopBrowserStatus.mockResolvedValue(
      browserStatusFixture({ managedInstalled: true, preferredEngine: 'system' }),
    );
    const first = await mount();
    expect(
      first.container.querySelector('[data-desktop-engine-current="system"]')?.textContent,
    ).toContain('优先使用本机浏览器');
    expect(
      first.container
        .querySelector('[data-desktop-engine-option="system"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      first.container
        .querySelector('[data-desktop-engine-option="auto"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('false');
    expect(
      first.container.querySelector('[data-desktop-engine-select="true"]')?.textContent,
    ).toContain('优先使用独立内置浏览器');
    expect(
      first.container.querySelector('[data-desktop-engine-select="true"]')?.textContent,
    ).toContain('回退');

    await act(async () => {
      first.root.unmount();
    });
    roots.splice(roots.indexOf(first.root), 1);
    document.body.innerHTML = '';

    const second = await mount();
    expect(
      second.container.querySelector('[data-desktop-engine-current="system"]')?.textContent,
    ).toContain('优先使用本机浏览器');
    expect(
      second.container
        .querySelector('[data-desktop-engine-option="system"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('P1-08: partial clear-cache failure keeps the dialog open, shows bytes/failures and refreshes occupancy', async () => {
    installBridge();
    h.getDesktopBrowserStatus
      .mockResolvedValueOnce(
        browserStatusFixture({ cacheBytes: 286 * 1_048_576, downloadDirBytes: 24 * 1_048_576 }),
      )
      .mockResolvedValue(
        browserStatusFixture({ cacheBytes: 123, downloadDirBytes: 456 }),
      );
    h.clearDesktopBrowserCache.mockResolvedValueOnce({
      ok: false,
      clearedBytes: 5,
      failures: [{ path: '/tmp/locked-cache', error: 'EACCES' }],
      status: browserStatusFixture({ cacheBytes: 123, downloadDirBytes: 456 }),
    });
    const { container } = await mount();
    const callsBefore = h.getDesktopBrowserStatus.mock.calls.length;
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="clear-cache"]')?.click();
    });
    const confirm = container.querySelector('[role="alertdialog"]');
    await act(async () => {
      buttonByText(confirm as ParentNode, '清理').click();
    });
    await flush();

    expect(h.clearDesktopBrowserCache).toHaveBeenCalledWith({ removeManaged: false });
    const stillOpen = container.querySelector('[role="alertdialog"]');
    expect(stillOpen).not.toBeNull();
    expect(stillOpen?.textContent).toContain('已清理 5 字节');
    expect(stillOpen?.textContent).toContain('/tmp/locked-cache');
    expect(stillOpen?.textContent).toContain('EACCES');
    expect(h.getDesktopBrowserStatus.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(
      container.querySelector('[data-desktop-cache-note="true"]')?.textContent,
    ).toContain('123 字节');
    expect(
      container.querySelector('[data-desktop-download-residue="true"]')?.textContent,
    ).toContain('456 字节');
  });

  it('P1-09: cancel stays 正在取消中… and keeps the SSE subscription while install.active is true', async () => {
    installBridge();
    let handlers:
      | {
          onSnapshot?: (snapshot: DesktopBrowserInstallSnapshot) => void;
          onError?: (message: string) => void;
          onClose?: () => void;
        }
      | null = null;
    const unsubscribe = vi.fn();
    h.subscribeDesktopBrowserInstall.mockImplementation((incoming: unknown) => {
      handlers = incoming as typeof handlers;
      return unsubscribe;
    });
    const makeSnapshot = (
      active: boolean,
      status: 'downloading' | 'cancelled',
    ): DesktopBrowserInstallSnapshot => ({
      active,
      progress: {
        id: 'browser-binary:cft',
        kind: 'browser-binary',
        label: '独立浏览器组件',
        status,
        receivedBytes: 10,
        totalBytes: 100,
        updatedAt: '2026-03-01T00:00:00.000Z',
      },
      speedBytesPerSec: null,
      etaSeconds: null,
      mirrorLabel: null,
      logs: [],
      resumable: true,
      errorCode: null,
      errorMessage: null,
    });
    h.cancelDesktopBrowserInstall.mockResolvedValue({
      cancelled: true,
      install: makeSnapshot(true, 'cancelled'),
    });
    const { container } = await mount();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="install-browser"]')?.click();
    });
    await flush();
    expect(handlers).not.toBeNull();
    await act(async () => {
      handlers?.onSnapshot?.(makeSnapshot(true, 'downloading'));
    });
    const cancelButton = container.querySelector<HTMLButtonElement>(
      '[data-desktop-action="cancel-install"]',
    );
    expect(cancelButton?.textContent).toContain('取消下载');
    await act(async () => {
      cancelButton?.click();
    });
    await flush();
    expect(h.cancelDesktopBrowserInstall).toHaveBeenCalledTimes(1);
    const cancellingButton = container.querySelector<HTMLButtonElement>(
      '[data-desktop-action="cancel-install"]',
    );
    expect(cancellingButton?.textContent).toContain('正在取消中…');
    expect(cancellingButton?.disabled).toBe(true);
    expect(unsubscribe).not.toHaveBeenCalled();

    // Still active with cancelled progress is not settled yet: keep waiting.
    await act(async () => {
      handlers?.onSnapshot?.(makeSnapshot(true, 'cancelled'));
    });
    expect(
      container.querySelector('[data-desktop-action="cancel-install"]')?.textContent,
    ).toContain('正在取消中…');
    expect(unsubscribe).not.toHaveBeenCalled();

    // Authoritative active:false settles, clears the cancelling state and closes the stream.
    await act(async () => {
      handlers?.onSnapshot?.(makeSnapshot(false, 'cancelled'));
    });
    await flush();
    expect(
      container.querySelector('[data-desktop-action="cancel-install"]'),
    ).toBeNull();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  function makeCancelSnapshot(
    active: boolean,
    status: 'downloading' | 'cancelled',
  ): DesktopBrowserInstallSnapshot {
    return {
      active,
      progress: {
        id: 'browser-binary:cft',
        kind: 'browser-binary',
        label: '独立浏览器组件',
        status,
        receivedBytes: 10,
        totalBytes: 100,
        updatedAt: '2026-03-01T00:00:00.000Z',
      },
      speedBytesPerSec: null,
      etaSeconds: null,
      mirrorLabel: null,
      logs: [],
      resumable: true,
      errorCode: null,
      errorMessage: null,
    };
  }

  it('P2-1 (R3): after cancel SSE retries are exhausted, 刷新状态 confirms inactive and re-enables install', async () => {
    installBridge();
    let handlers:
      | {
          onSnapshot?: (snapshot: DesktopBrowserInstallSnapshot) => void;
          onError?: (message: string) => void;
          onClose?: () => void;
        }
      | null = null;
    h.subscribeDesktopBrowserInstall.mockImplementation((incoming: unknown) => {
      handlers = incoming as typeof handlers;
      return vi.fn();
    });
    h.cancelDesktopBrowserInstall.mockResolvedValue({
      cancelled: true,
      install: makeCancelSnapshot(true, 'cancelled'),
    });
    const { container } = await mount();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="install-browser"]')?.click();
    });
    await flush();
    await act(async () => {
      handlers?.onSnapshot?.(makeCancelSnapshot(true, 'downloading'));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="cancel-install"]')?.click();
    });
    await flush();
    await act(async () => {
      handlers?.onError?.('实时进度连接中断，请稍后重试。');
      handlers?.onClose?.();
    });
    expect(container.querySelector('[data-desktop-install-stream-error="true"]')).not.toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>('[data-desktop-action="install-browser"]')?.disabled,
    ).toBe(true);

    h.getDesktopBrowserStatus.mockResolvedValueOnce(
      browserStatusFixture({ install: makeCancelSnapshot(false, 'cancelled') }),
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="refresh-status"]')?.click();
    });
    await flush();
    expect(container.querySelector('[data-desktop-install-stream-error="true"]')).toBeNull();
    expect(container.querySelector('[data-desktop-action="cancel-install"]')).toBeNull();
    const installButton = container.querySelector<HTMLButtonElement>(
      '[data-desktop-action="install-browser"]',
    );
    expect(installButton?.disabled).toBe(false);
    expect(installButton?.textContent).toContain('下载 / 切换独立浏览器');
  });

  it('P2-1 (R3): 重新检测本机浏览器 reconciles the install snapshot and clears cancelling when inactive', async () => {
    installBridge();
    let handlers:
      | {
          onSnapshot?: (snapshot: DesktopBrowserInstallSnapshot) => void;
          onError?: (message: string) => void;
          onClose?: () => void;
        }
      | null = null;
    h.subscribeDesktopBrowserInstall.mockImplementation((incoming: unknown) => {
      handlers = incoming as typeof handlers;
      return vi.fn();
    });
    h.cancelDesktopBrowserInstall.mockResolvedValue({
      cancelled: true,
      install: makeCancelSnapshot(true, 'cancelled'),
    });
    const { container } = await mount();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="install-browser"]')?.click();
    });
    await flush();
    await act(async () => {
      handlers?.onSnapshot?.(makeCancelSnapshot(true, 'downloading'));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="cancel-install"]')?.click();
    });
    await flush();
    await act(async () => {
      handlers?.onError?.('实时进度连接中断，请稍后重试。');
      handlers?.onClose?.();
    });
    h.detectDesktopBrowser.mockResolvedValueOnce(
      browserStatusFixture({ install: makeCancelSnapshot(false, 'cancelled') }),
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="detect-browser"]')?.click();
    });
    await flush();
    expect(h.detectDesktopBrowser).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-desktop-install-stream-error="true"]')).toBeNull();
    expect(container.querySelector('[data-desktop-action="cancel-install"]')).toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>('[data-desktop-action="install-browser"]')?.disabled,
    ).toBe(false);
  });

  it('P2-1 (R3): 刷新状态 with install still active resubscribes to SSE instead of deadlocking', async () => {
    installBridge();
    const handlersList: Array<{
      onSnapshot?: (snapshot: DesktopBrowserInstallSnapshot) => void;
      onError?: (message: string) => void;
      onClose?: () => void;
    }> = [];
    h.subscribeDesktopBrowserInstall.mockImplementation((incoming: unknown) => {
      handlersList.push(incoming as (typeof handlersList)[number]);
      return vi.fn();
    });
    h.cancelDesktopBrowserInstall.mockResolvedValue({
      cancelled: true,
      install: makeCancelSnapshot(true, 'cancelled'),
    });
    const { container } = await mount();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="install-browser"]')?.click();
    });
    await flush();
    await act(async () => {
      handlersList[0]?.onSnapshot?.(makeCancelSnapshot(true, 'downloading'));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="cancel-install"]')?.click();
    });
    await flush();
    await act(async () => {
      handlersList[0]?.onError?.('实时进度连接中断，请稍后重试。');
      handlersList[0]?.onClose?.();
    });
    expect(h.subscribeDesktopBrowserInstall).toHaveBeenCalledTimes(1);

    h.getDesktopBrowserStatus.mockResolvedValueOnce(
      browserStatusFixture({ install: makeCancelSnapshot(true, 'cancelled') }),
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="refresh-status"]')?.click();
    });
    await flush();
    expect(h.subscribeDesktopBrowserInstall).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-desktop-install-stream-error="true"]')).toBeNull();
    expect(
      container.querySelector('[data-desktop-action="cancel-install"]')?.textContent,
    ).toContain('正在取消中…');

    await act(async () => {
      handlersList[1]?.onSnapshot?.(makeCancelSnapshot(false, 'cancelled'));
    });
    await flush();
    expect(container.querySelector('[data-desktop-action="cancel-install"]')).toBeNull();
    expect(
      container.querySelector<HTMLButtonElement>('[data-desktop-action="install-browser"]')?.disabled,
    ).toBe(false);
  });
});

describe('DesktopManagerDrawer · in-place update loop', () => {
  it('subscribes to update status, shows release notes, downloads with progress and installs in place', async () => {
    let listener: ((status: DesktopUpdateCheckResult) => void) | null = null;
    const unsubscribe = vi.fn();
    let resolveDownload: ((result: DesktopUpdateCheckResult) => void) | null = null;
    const downloadUpdate = vi.fn(
      () =>
        new Promise<DesktopUpdateCheckResult>((resolve) => {
          resolveDownload = resolve;
        }),
    );
    const installUpdate = vi.fn(async () => ({ ok: true }));
    installBridge({
      checkForUpdates: vi.fn(async (): Promise<DesktopUpdateCheckResult> => ({
        status: 'available',
        message: '发现新版本 2.0.0，可点击下载更新。',
        checkedAt: '2026-03-01T00:00:00.000Z',
        latestVersion: '2.0.0',
        releaseNotesSummary: '修复若干问题',
      })),
      downloadUpdate,
      installUpdate,
      onUpdateStatus: (incoming) => {
        listener = incoming;
        return unsubscribe;
      },
    });
    const { container, root } = await mount();
    expect(listener).toBeTypeOf('function');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="check-update"]')?.click();
    });
    await flush();
    expect(container.querySelector('[data-desktop-action="download-update"]')).not.toBeNull();
    expect(container.textContent).toContain('新版本 v2.0.0');
    expect(container.querySelector('[data-desktop-update-result="true"]')?.textContent).toBe(
      '发现新版本，可点击下载更新。',
    );
    expect(container.querySelector('[data-desktop-update-notes="true"]')?.textContent).toBe(
      '修复若干问题',
    );

    await act(async () => {
      listener?.({ status: 'checking', message: '正在检查更新…', checkedAt: '2026-03-01T00:00:01.000Z' });
    });
    const checkingButton = container.querySelector<HTMLButtonElement>(
      '[data-desktop-action="check-update"]',
    );
    expect(checkingButton?.disabled).toBe(true);
    expect(checkingButton?.textContent).toContain('检查中…');

    await act(async () => {
      listener?.({
        status: 'available',
        message: '发现新版本 2.0.0，可点击下载更新。',
        checkedAt: '2026-03-01T00:00:02.000Z',
        latestVersion: '2.0.0',
        releaseNotesSummary: '修复若干问题',
      });
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="download-update"]')?.click();
    });
    await flush();
    expect(downloadUpdate).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-desktop-update-progress="true"]')).not.toBeNull();
    expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('0');
    expect(
      container.querySelector<HTMLButtonElement>('[data-desktop-action="check-update"]')?.disabled,
    ).toBe(true);

    await act(async () => {
      listener?.({
        status: 'downloading',
        message: '正在下载新版本 2.0.0（42%）…',
        checkedAt: '2026-03-01T00:00:03.000Z',
        latestVersion: '2.0.0',
        downloadProgress: 42,
      });
    });
    expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('42');
    expect(
      container.querySelector('[data-desktop-update-progress="true"]')?.textContent,
    ).toContain('42%');
    expect(container.querySelector('[data-desktop-update-result="true"]')?.textContent).toBe(
      '正在下载新版本 2.0.0…',
    );
    expect(container.querySelector('[data-desktop-action="download-update"]')).toBeNull();

    await act(async () => {
      listener?.({
        status: 'downloaded',
        message: '新版本 2.0.0 已下载完成，重启应用即可安装。',
        checkedAt: '2026-03-01T00:00:04.000Z',
        latestVersion: '2.0.0',
        downloadProgress: 100,
      });
    });
    expect(container.textContent).toContain('已下载完成');
    const installButton = container.querySelector<HTMLButtonElement>(
      '[data-desktop-action="install-update"]',
    );
    expect(installButton).not.toBeNull();

    await act(async () => {
      resolveDownload?.({
        status: 'downloaded',
        message: '新版本 2.0.0 已下载完成，重启应用即可安装。',
        checkedAt: '2026-03-01T00:00:04.000Z',
        latestVersion: '2.0.0',
        downloadProgress: 100,
      });
    });
    await flush();
    await act(async () => {
      installButton?.click();
    });
    await flush();
    expect(installUpdate).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    roots.splice(roots.indexOf(root), 1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('hides update actions when unconfigured or when the bridge lacks download/install methods', async () => {
    let listener: ((status: DesktopUpdateCheckResult) => void) | null = null;
    const unsubscribe = vi.fn();
    installBridge({
      checkForUpdates: vi.fn(async (): Promise<DesktopUpdateCheckResult> => ({
        status: 'unconfigured',
        message: '当前版本暂未配置更新源',
        checkedAt: '2026-03-01T00:00:00.000Z',
      })),
      onUpdateStatus: (incoming) => {
        listener = incoming;
        return unsubscribe;
      },
    });
    const { container, root } = await mount();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="check-update"]')?.click();
    });
    await flush();
    expect(container.textContent).toContain('当前版本暂未配置更新源');
    expect(container.querySelector('[data-desktop-action="download-update"]')).toBeNull();
    expect(container.querySelector('[data-desktop-action="install-update"]')).toBeNull();

    await act(async () => {
      listener?.({
        status: 'available',
        message: '发现新版本 9.9.9，可点击下载更新。',
        checkedAt: '2026-03-01T00:00:01.000Z',
        latestVersion: '9.9.9',
      });
    });
    expect(container.querySelector('[data-desktop-action="download-update"]')).toBeNull();
    expect(container.textContent).toContain('新版本 v9.9.9');

    await act(async () => {
      listener?.({
        status: 'downloaded',
        message: '新版本 9.9.9 已下载完成，重启应用即可安装。',
        checkedAt: '2026-03-01T00:00:02.000Z',
        latestVersion: '9.9.9',
        downloadProgress: 100,
      });
    });
    expect(container.querySelector('[data-desktop-action="install-update"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
    roots.splice(roots.indexOf(root), 1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('returns to a gentle error and re-enables checking when a download call rejects', async () => {
    const downloadUpdate = vi.fn(async (): Promise<DesktopUpdateCheckResult> => {
      throw new Error('download failed');
    });
    installBridge({
      checkForUpdates: vi.fn(async (): Promise<DesktopUpdateCheckResult> => ({
        status: 'available',
        message: '发现新版本 5.0.0，可点击下载更新。',
        checkedAt: '2026-03-01T00:00:00.000Z',
        latestVersion: '5.0.0',
      })),
      downloadUpdate,
    });
    const { container } = await mount();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="check-update"]')?.click();
    });
    await flush();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="download-update"]')?.click();
    });
    await flush();
    expect(downloadUpdate).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-desktop-update-progress="true"]')).toBeNull();
    expect(container.querySelector('[data-desktop-update-result="true"]')?.textContent).toBe(
      '暂时无法连接更新源，请稍后重试。',
    );
    expect(
      container.querySelector<HTMLButtonElement>('[data-desktop-action="check-update"]')?.disabled,
    ).toBe(false);
  });

  it('replays downloaded state on mount and ignores stale prefs/revisions while disabling check', async () => {
    let listener: ((status: UpdateStatusSnapshotFixture) => void) | null = null;
    let resolvePrefs!: (prefs: DesktopPrefs) => void;
    const prefsPromise = new Promise<DesktopPrefs>((resolve) => {
      resolvePrefs = resolve;
    });
    const checkForUpdates = vi.fn(async (): Promise<DesktopUpdateCheckResult> => ({
      status: 'available',
      message: '发现新版本 3.0.0，可点击下载更新。',
      checkedAt: '2026-03-01T00:00:00.000Z',
      latestVersion: '3.0.0',
    }));
    installBridge({
      getPrefs: vi.fn(() => prefsPromise),
      checkForUpdates,
      installUpdate: vi.fn(async () => ({ ok: true })),
      onUpdateStatus: (incoming) => {
        listener = incoming as (status: UpdateStatusSnapshotFixture) => void;
        queueMicrotask(() => {
          listener?.({
            status: 'downloaded',
            message: '新版本 3.0.0 已下载完成，重启应用即可安装。',
            checkedAt: '2026-03-01T00:00:05.000Z',
            latestVersion: '3.0.0',
            downloadProgress: 100,
            revision: 5,
          });
        });
        return vi.fn();
      },
    });
    const { container } = await mount();
    await flush();
    expect(container.textContent).toContain('已下载完成');
    expect(container.querySelector('[data-desktop-action="install-update"]')).not.toBeNull();
    const checkButton = container.querySelector<HTMLButtonElement>(
      '[data-desktop-action="check-update"]',
    );
    expect(checkButton?.disabled).toBe(true);

    await act(async () => {
      resolvePrefs(
        prefsFixture({
          lastUpdateStatus: 'available',
          lastUpdateMessage: '发现新版本 3.0.0，可点击下载更新。',
        }),
      );
    });
    await flush();
    expect(container.textContent).toContain('已下载完成');
    expect(container.querySelector('[data-desktop-action="install-update"]')).not.toBeNull();

    await act(async () => {
      listener?.({
        status: 'downloading',
        message: '正在下载新版本 3.0.0（10%）…',
        checkedAt: '2026-03-01T00:00:04.000Z',
        latestVersion: '3.0.0',
        downloadProgress: 10,
        revision: 4,
      });
    });
    expect(container.querySelector('[data-desktop-update-progress="true"]')).toBeNull();
    expect(container.textContent).toContain('已下载完成');

    await act(async () => {
      checkButton?.click();
    });
    await flush();
    expect(checkForUpdates).not.toHaveBeenCalled();
  });

  it('keeps installing state from replay/click, disables actions, and recovers on error', async () => {
    let listener: ((status: UpdateStatusSnapshotFixture) => void) | null = null;
    let resolveInstall!: (result: { ok: boolean; message?: string }) => void;
    const installUpdate = vi.fn(
      () =>
        new Promise<{ ok: boolean; message?: string }>((resolve) => {
          resolveInstall = resolve;
        }),
    );
    installBridge({
      installUpdate,
      onUpdateStatus: (incoming) => {
        listener = incoming as (status: UpdateStatusSnapshotFixture) => void;
        return vi.fn();
      },
    });
    const { container } = await mount();
    await act(async () => {
      listener?.({
        status: 'downloaded',
        message: '新版本 4.0.0 已下载完成，重启应用即可安装。',
        checkedAt: '2026-03-01T00:00:01.000Z',
        latestVersion: '4.0.0',
        downloadProgress: 100,
        revision: 2,
      });
    });
    const installButton = container.querySelector<HTMLButtonElement>(
      '[data-desktop-action="install-update"]',
    );
    expect(installButton?.disabled).toBe(false);

    await act(async () => {
      installButton?.click();
    });
    await flush();
    expect(installUpdate).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector<HTMLButtonElement>('[data-desktop-action="check-update"]')?.disabled,
    ).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>('[data-desktop-action="install-update"]')
        ?.textContent,
    ).toContain('正在安装…');
    expect(
      container.querySelector<HTMLButtonElement>('[data-desktop-action="install-update"]')
        ?.disabled,
    ).toBe(true);

    await act(async () => {
      resolveInstall({ ok: true });
    });
    await flush();
    expect(
      container.querySelector<HTMLButtonElement>('[data-desktop-action="check-update"]')?.disabled,
    ).toBe(true);

    await act(async () => {
      listener?.({
        status: 'error',
        message: '安装更新失败，请稍后重试。',
        checkedAt: '2026-03-01T00:00:02.000Z',
        latestVersion: '4.0.0',
        revision: 3,
      });
    });
    expect(container.querySelector('[data-desktop-action="install-update"]')).toBeNull();
    expect(container.querySelector('[data-desktop-update-result="true"]')?.textContent).toBe(
      '安装更新失败，请稍后重试。',
    );
    expect(
      container.querySelector<HTMLButtonElement>('[data-desktop-action="check-update"]')?.disabled,
    ).toBe(false);
  });

  it('re-enables retry when installUpdate returns a failure result', async () => {
    let listener: ((status: UpdateStatusSnapshotFixture) => void) | null = null;
    const installUpdate = vi.fn(async () => ({
      ok: false,
      message: '安装更新失败，请稍后重试。',
    }));
    installBridge({
      installUpdate,
      onUpdateStatus: (incoming) => {
        listener = incoming as (status: UpdateStatusSnapshotFixture) => void;
        return vi.fn();
      },
    });
    const { container } = await mount();
    await act(async () => {
      listener?.({
        status: 'downloaded',
        message: '新版本 4.1.0 已下载完成，重启应用即可安装。',
        checkedAt: '2026-03-01T00:00:01.000Z',
        latestVersion: '4.1.0',
        downloadProgress: 100,
        revision: 2,
      });
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="install-update"]')?.click();
    });
    await flush();
    expect(container.querySelector('[data-desktop-update-result="true"]')?.textContent).toBe(
      '安装更新失败，请稍后重试。',
    );
    const installButton = container.querySelector<HTMLButtonElement>(
      '[data-desktop-action="install-update"]',
    );
    expect(installButton?.disabled).toBe(false);
    expect(installButton?.textContent).toContain('重启并安装');
  });
});
