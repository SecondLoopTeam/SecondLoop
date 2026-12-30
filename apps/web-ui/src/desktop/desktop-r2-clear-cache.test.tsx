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
import { DesktopManagerDrawer } from './DesktopManagerDrawer.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
const originalFetch = globalThis.fetch;
const originalToken = (globalThis as { __SECONDLOOP_TOKEN__?: string }).__SECONDLOOP_TOKEN__;

function installSnapshot(): DesktopBrowserInstallSnapshot {
  return {
    active: false,
    progress: null,
    speedBytesPerSec: null,
    etaSeconds: null,
    mirrorLabel: null,
    logs: [],
    resumable: true,
    errorCode: null,
    errorMessage: null,
  };
}

function statusFixture(cacheBytes: number, downloadDirBytes: number): DesktopBrowserStatus & {
  preferredEngine: 'auto';
} {
  return {
    available: true,
    channel: 'cft',
    source: 'managed',
    version: '131',
    detectedVersion: '131',
    minSupportedVersion: 120,
    executablePath: '/managed/chrome',
    code: null,
    reason: null,
    canDownloadCfT: true,
    managedInstalled: true,
    managedExecutablePath: '/managed/chrome',
    managedVersion: '131',
    cacheBytes,
    downloadDirBytes,
    preferredEngine: 'auto',
    install: installSnapshot(),
  };
}

function bridgeFixture(): DesktopBridgeApi {
  const prefs: DesktopPrefs = {
    trustedLocalScriptsAccepted: true,
    trustedAcceptedAt: '2026-03-01T00:00:00.000Z',
    autoCheckUpdates: true,
    lastUpdateCheckAt: null,
    lastUpdateStatus: null,
    lastUpdateMessage: null,
  };
  const info: DesktopSystemInfo = {
    platform: 'darwin',
    arch: 'arm64',
    osLabel: 'macOS arm64',
    appVersion: '2.0.0',
    electronVersion: '39.0.0',
    nodeVersion: '22.0.0',
    userDataDir: '/tmp/secondloop',
    controlPlaneUrl: 'http://127.0.0.1:3000',
    isPackaged: true,
  };
  return {
    getSystemInfo: vi.fn(async () => info),
    openDataDir: vi.fn(async () => ({ ok: true })),
    copyDiagnostics: vi.fn(async () => ({ ok: true, text: 'diag' })),
    getPrefs: vi.fn(async () => prefs),
    updatePrefs: vi.fn(async (patch: Partial<DesktopPrefs>) => ({ ...prefs, ...patch })),
    exportLocalBackup: vi.fn(async () => ({ ok: true, filePath: '/tmp/backup.zip' })),
    checkForUpdates: vi.fn(async (): Promise<DesktopUpdateCheckResult> => ({
      status: 'up-to-date',
      message: '当前已是最新版本',
      checkedAt: '2026-03-01T00:00:00.000Z',
    })),
  };
}

async function flush(times = 16): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (match === undefined) throw new Error(`button not found: ${text}`);
  return match;
}

beforeEach(() => {
  (globalThis as { __SECONDLOOP_TOKEN__?: string }).__SECONDLOOP_TOKEN__ = 'test-token';
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  delete (window as Window & { secondloopDesktop?: DesktopBridgeApi }).secondloopDesktop;
  globalThis.fetch = originalFetch;
  if (originalToken === undefined) {
    delete (globalThis as { __SECONDLOOP_TOKEN__?: string }).__SECONDLOOP_TOKEN__;
  } else {
    (globalThis as { __SECONDLOOP_TOKEN__?: string }).__SECONDLOOP_TOKEN__ = originalToken;
  }
});

describe('DesktopManagerDrawer clear-cache partial failure (fetch → api.ts → drawer)', () => {
  it('keeps the confirm dialog open with cleared bytes + failure details and refreshes real occupancy', async () => {
    (window as Window & { secondloopDesktop?: DesktopBridgeApi }).secondloopDesktop =
      bridgeFixture();
    const initialStatus = statusFixture(4096, 8192);
    const updatedStatus = statusFixture(1234, 5678);
    let statusCalls = 0;
    const clearRequests: Array<{ url: string; body: unknown; auth: string | null }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/desktop/browser/status' && method === 'GET') {
        statusCalls += 1;
        return jsonResponse(statusCalls === 1 ? initialStatus : updatedStatus);
      }
      if (url === '/api/desktop/browser/clear-cache' && method === 'POST') {
        const headers =
          init?.headers !== null && init?.headers !== undefined
            ? new Headers(init.headers as HeadersInit)
            : new Headers();
        clearRequests.push({
          url,
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
          auth: headers.get('authorization'),
        });
        return jsonResponse({
          ok: false,
          clearedBytes: 5,
          failures: [{ path: '/tmp/locked-cache', error: 'EACCES' }],
          status: updatedStatus,
        });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<DesktopManagerDrawer onClose={vi.fn()} />);
    });
    await flush();

    expect(
      container.querySelector('[data-desktop-cache-note="true"]')?.textContent,
    ).toContain('4096 字节');
    expect(
      container.querySelector('[data-desktop-download-residue="true"]')?.textContent,
    ).toContain('8192 字节');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-desktop-action="clear-cache"]')?.click();
    });
    const confirm = container.querySelector('[role="alertdialog"]');
    await act(async () => {
      buttonByText(confirm as ParentNode, '清理').click();
    });
    await flush();

    expect(clearRequests).toHaveLength(1);
    expect(clearRequests[0]?.body).toEqual({ removeManaged: false });
    expect(clearRequests[0]?.auth).toBe('Bearer test-token');
    expect(statusCalls).toBeGreaterThanOrEqual(2);
    const stillOpen = container.querySelector('[role="alertdialog"]');
    expect(stillOpen).not.toBeNull();
    expect(stillOpen?.textContent).toContain('已清理 5 字节');
    expect(stillOpen?.textContent).toContain('/tmp/locked-cache');
    expect(stillOpen?.textContent).toContain('EACCES');
    expect(
      container.querySelector('[data-desktop-cache-note="true"]')?.textContent,
    ).toContain('1234 字节');
    expect(
      container.querySelector('[data-desktop-download-residue="true"]')?.textContent,
    ).toContain('5678 字节');
  });
});
