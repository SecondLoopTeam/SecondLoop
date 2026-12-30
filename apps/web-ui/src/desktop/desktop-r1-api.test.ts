// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cancelDesktopBrowserInstall,
  clearDesktopBrowserCache,
  selectDesktopBrowserEngine,
  subscribeDesktopBrowserInstall,
} from '../api.js';

const originalToken = (globalThis as { __SECONDLOOP_TOKEN__?: string }).__SECONDLOOP_TOKEN__;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (originalToken === undefined) {
    delete (globalThis as { __SECONDLOOP_TOKEN__?: string }).__SECONDLOOP_TOKEN__;
  } else {
    (globalThis as { __SECONDLOOP_TOKEN__?: string }).__SECONDLOOP_TOKEN__ = originalToken;
  }
});

function snapshotJson(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    active: true,
    progress: {
      id: 'browser-binary:cft',
      kind: 'browser-binary',
      label: '独立浏览器组件',
      status: 'downloading',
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
    ...over,
  };
}

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function settle(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

describe('desktop install SSE client (P1-3)', () => {
  it('uses fetch with Bearer header (no token query), buffers cross-chunk lines and stops on done', async () => {
    (globalThis as { __SECONDLOOP_TOKEN__?: string }).__SECONDLOOP_TOKEN__ = 'tok-secret';
    const progress = snapshotJson();
    const done = snapshotJson({
      active: false,
      progress: {
        id: 'browser-binary:cft',
        kind: 'browser-binary',
        label: '独立浏览器组件',
        status: 'completed',
        receivedBytes: 100,
        totalBytes: 100,
        updatedAt: '2026-03-01T00:00:00.000Z',
      },
    });
    const payload = `event: progress\ndata: ${JSON.stringify(progress)}\n\nevent: done\ndata: ${JSON.stringify(done)}\n\n`;
    const split = [payload.slice(0, 17), payload.slice(17, 41), payload.slice(41)];
    const fetchMock = vi.fn(async () => streamResponse(split));
    vi.stubGlobal('fetch', fetchMock);
    const onSnapshot = vi.fn();
    const onProgress = vi.fn();
    const onError = vi.fn();
    const onClose = vi.fn();
    const unsubscribe = subscribeDesktopBrowserInstall({ onSnapshot, onProgress, onError, onClose });
    await settle(30);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/desktop/browser/install/stream');
    expect(url).not.toContain('token');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-secret');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(onSnapshot).toHaveBeenCalledTimes(2);
    expect(onSnapshot.mock.calls[0]?.[0]).toMatchObject({
      progress: { status: 'downloading', receivedBytes: 10 },
    });
    expect(onSnapshot.mock.calls[1]?.[0]).toMatchObject({
      active: false,
      progress: { status: 'completed' },
    });
    expect(onError).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('aborts the request and stops callbacks when unsubscribed', async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const onSnapshot = vi.fn();
    const onError = vi.fn();
    const unsubscribe = subscribeDesktopBrowserInstall({ onSnapshot, onError });
    await settle();
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.signal?.aborted).toBe(false);
    unsubscribe();
    expect(init?.signal?.aborted).toBe(true);
    await settle();
    expect(onSnapshot).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('refreshes status and reconnects with backoff after an abnormal disconnect, bounded to 3 attempts', async () => {
    vi.useFakeTimers();
    let streamCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/desktop/browser/install/stream') {
        streamCalls += 1;
        if (streamCalls === 1) {
          // Abnormal disconnect: closes with a non-terminal progress snapshot.
          return streamResponse([`event: progress\ndata: ${JSON.stringify(snapshotJson())}\n\n`]);
        }
        return streamResponse([
          `event: done\ndata: ${JSON.stringify(
            snapshotJson({
              active: false,
              progress: {
                id: 'browser-binary:cft',
                status: 'completed',
                receivedBytes: 100,
                totalBytes: 100,
              },
            }),
          )}\n\n`,
        ]);
      }
      if (url === '/api/desktop/browser/status') {
        return new Response(JSON.stringify(snapshotJson({ active: true })), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const snapshots: unknown[] = [];
    const onError = vi.fn();
    subscribeDesktopBrowserInstall({
      onSnapshot(snapshot) {
        snapshots.push(snapshot);
      },
      onError,
    });
    await vi.advanceTimersByTimeAsync(0);
    await settle(20);
    expect(streamCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(300);
    await settle(20);
    expect(fetchMock.mock.calls.some((call) => String(call[0]) === '/api/desktop/browser/status')).toBe(true);
    expect(streamCalls).toBe(2);
    expect(onError).not.toHaveBeenCalled();
    expect(snapshots.at(-1)).toMatchObject({ active: false, progress: { status: 'completed' } });
  });

  it('selects a desktop browser engine through POST /desktop/browser/select', async () => {
    (globalThis as { __SECONDLOOP_TOKEN__?: string }).__SECONDLOOP_TOKEN__ = 'tok-select';
    const status = {
      available: true,
      channel: 'cft',
      source: 'managed',
      version: '1',
      detectedVersion: '1',
      minSupportedVersion: 120,
      executablePath: '/managed',
      code: null,
      reason: null,
      canDownloadCfT: true,
      managedInstalled: true,
      managedExecutablePath: '/managed',
      managedVersion: '1',
      cacheBytes: 1,
      downloadDirBytes: 0,
      install: snapshotJson({ active: false, progress: null }),
    };
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(status), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await selectDesktopBrowserEngine('managed');
    expect(result?.channel).toBe('cft');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/desktop/browser/select');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ preference: 'managed' }));
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok-select');
  });

  it('P1-11: status catch-up with active:true + progress completed does NOT close the stream early', async () => {
    vi.useFakeTimers();
    let streamCalls = 0;
    const completedInstall = snapshotJson({
      active: true,
      progress: {
        id: 'browser-binary:cft',
        kind: 'browser-binary',
        label: '独立浏览器组件',
        status: 'completed',
        receivedBytes: 100,
        totalBytes: 100,
        updatedAt: '2026-03-01T00:00:00.000Z',
      },
    });
    const statusBody = {
      available: true,
      channel: 'cft',
      source: 'managed',
      version: '1',
      detectedVersion: '1',
      minSupportedVersion: 120,
      executablePath: '/managed',
      code: null,
      reason: null,
      canDownloadCfT: true,
      managedInstalled: true,
      managedExecutablePath: '/managed',
      managedVersion: '1',
      cacheBytes: 1,
      downloadDirBytes: 0,
      preferredEngine: 'auto',
      install: completedInstall,
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/desktop/browser/install/stream') {
        streamCalls += 1;
        if (streamCalls === 1) {
          return streamResponse([`event: progress
data: ${JSON.stringify(snapshotJson())}

`]);
        }
        return streamResponse([
          `event: done
data: ${JSON.stringify(
            snapshotJson({
              active: false,
              progress: {
                id: 'browser-binary:cft',
                kind: 'browser-binary',
                label: '独立浏览器组件',
                status: 'completed',
                receivedBytes: 100,
                totalBytes: 100,
                updatedAt: '2026-03-01T00:00:00.000Z',
              },
            }),
          )}

`,
        ]);
      }
      if (url === '/api/desktop/browser/status') {
        return new Response(JSON.stringify(statusBody), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const snapshots: Array<{
      active?: boolean;
      progress?: { status?: string } | null;
    }> = [];
    const onClose = vi.fn();
    const onDone = vi.fn();
    subscribeDesktopBrowserInstall({
      onSnapshot(snapshot) {
        snapshots.push(snapshot);
      },
      onClose,
      onDone,
    });
    await vi.advanceTimersByTimeAsync(0);
    await settle(40);
    expect(
      snapshots.some(
        (snapshot) => snapshot.active === true && snapshot.progress?.status === 'completed',
      ),
    ).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    await settle(40);
    expect(streamCalls).toBe(2);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('parses cancel active:true snapshot and partial clear-cache failure details', async () => {
    const activeInstall = snapshotJson();
    const statusBody = {
      available: true,
      channel: 'cft',
      source: 'managed',
      version: '1',
      detectedVersion: '1',
      minSupportedVersion: 120,
      executablePath: '/managed',
      code: null,
      reason: null,
      canDownloadCfT: true,
      managedInstalled: true,
      managedExecutablePath: '/managed',
      managedVersion: '1',
      cacheBytes: 10,
      downloadDirBytes: 20,
      preferredEngine: 'system',
      install: snapshotJson({ active: false, progress: null }),
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/desktop/browser/install/cancel') {
        return new Response(
          JSON.stringify({ ok: true, cancelled: true, install: activeInstall }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === '/api/desktop/browser/clear-cache') {
        return new Response(
          JSON.stringify({
            ok: false,
            clearedBytes: 5,
            failures: [{ path: '/tmp/locked', error: 'EACCES' }],
            status: statusBody,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const cancelled = await cancelDesktopBrowserInstall();
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.install?.active).toBe(true);
    const cleared = await clearDesktopBrowserCache({ removeManaged: false });
    expect(cleared.ok).toBe(false);
    expect(cleared.clearedBytes).toBe(5);
    expect(cleared.failures[0]).toMatchObject({ path: '/tmp/locked', error: 'EACCES' });
    expect((cleared.status as { preferredEngine?: string } | null)?.preferredEngine).toBe('system');
  });
});
