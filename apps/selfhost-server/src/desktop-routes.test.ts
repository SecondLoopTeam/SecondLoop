import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DesktopDownloadProgress } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import {
  createDesktopRoutes,
  type DesktopManagedBrowserInstallResult,
  type DesktopResolvedBrowser,
  type DesktopRouteOptions,
} from './desktop-routes.js';

const WORKSPACE = 'ws-1';
const ACTOR = 'actor-1';
const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sl-desktop-routes-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function deps(
  dataDir: string,
  overrides: {
    identity?: { actorId: string; workspaceId: string; role: string } | null;
    browserProvider?: Record<string, unknown>;
  } = {},
): Dependencies {
  return {
    config: {
      workspaceId: WORKSPACE,
      actorId: ACTOR,
      dataDir,
      browserDataDir: dataDir,
      browserCftVersion: '159.0.8154.112',
      modules: { browser: { adapter: 'local' } },
    },
    auth: {
      verifyRequest: async () =>
        overrides.identity === undefined
          ? { actorId: ACTOR, workspaceId: WORKSPACE, role: 'operator' }
          : overrides.identity,
    },
    ...(overrides.browserProvider === undefined
      ? {}
      : { browserProvider: overrides.browserProvider }),
  } as unknown as Dependencies;
}

function req(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json' },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

const noSystemBrowser: DesktopResolvedBrowser = {
  available: false,
  source: 'none',
  code: 'browser_missing',
  reason: '未找到可用的系统浏览器（Chrome / Edge）',
  canDownloadCfT: true,
  minSupportedVersion: 120,
};

const systemBrowser: DesktopResolvedBrowser = {
  available: true,
  source: 'standard-path',
  channel: 'chrome',
  version: '131.0.1',
  detectedVersion: '131.0.1',
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  minSupportedVersion: 120,
  canDownloadCfT: true,
};

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeOptions(overrides: Partial<DesktopRouteOptions> = {}): DesktopRouteOptions {
  return {
    resolveBrowser: async () => noSystemBrowser,
    verifyBrowser: async (resolved) => resolved,
    selectInstalledManagedBrowser: async () => null,
    ...overrides,
  };
}

async function sseEvents(response: Response, count: number): Promise<Array<{ event: string; data: unknown }>> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('missing response body');
  const decoder = new TextDecoder();
  let buffer = '';
  const events: Array<{ event: string; data: unknown }> = [];
  while (events.length < count) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index >= 0) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const eventLine = frame.split('\n').find((line) => line.startsWith('event: '));
      const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
      if (eventLine !== undefined && dataLine !== undefined) {
        events.push({
          event: eventLine.slice('event: '.length),
          data: JSON.parse(dataLine.slice('data: '.length)) as unknown,
        });
      }
      index = buffer.indexOf('\n\n');
    }
  }
  await reader.cancel().catch(() => undefined);
  return events;
}

describe('desktop routes authentication', () => {
  it('401 without operator identity for every endpoint', async () => {
    const dir = await tempDir();
    const app = createDesktopRoutes(
      deps(dir, { identity: null }),
      makeOptions({ installManagedBrowser: async () => ({ ok: true }) }),
    );
    for (const [path, method] of [
      ['/browser/status', 'GET'],
      ['/browser/detect', 'POST'],
      ['/browser/install', 'POST'],
      ['/browser/install/cancel', 'POST'],
      ['/browser/install/stream', 'GET'],
      ['/browser/clear-cache', 'POST'],
    ] as const) {
      const response = await app.request(req(path, { method }));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'unauthorized' });
    }
  });
});

describe('desktop browser status + detect', () => {
  it('maps resolved system browser and managed cache/install state', async () => {
    const dir = await tempDir();
    const managedDir = join(dir, 'browser', 'chrome-for-testing', '159.0.8154.112', 'mac-arm64');
    const downloads = join(dir, 'browser', 'downloads');
    await mkdir(managedDir, { recursive: true });
    await mkdir(downloads, { recursive: true });
    await writeFile(join(managedDir, 'binary.bin'), Buffer.alloc(12));
    await writeFile(join(downloads, 'partial.part'), Buffer.alloc(7));
    const managed = join(managedDir, 'chrome');

    const app = createDesktopRoutes(
      deps(dir),
      makeOptions({
        resolveBrowser: async () => systemBrowser,
        selectInstalledManagedBrowser: async () => managed,
      }),
    );
    const response = await app.request(req('/browser/status'));
    expect(response.status).toBe(200);
    const status = (await response.json()) as Record<string, unknown>;
    expect(status).toMatchObject({
      available: true,
      channel: 'chrome',
      source: 'standard-path',
      version: '131.0.1',
      detectedVersion: '131.0.1',
      minSupportedVersion: 120,
      executablePath: systemBrowser.executablePath,
      code: null,
      reason: null,
      canDownloadCfT: true,
      managedInstalled: true,
      managedExecutablePath: managed,
      managedVersion: '159.0.8154.112',
      cacheBytes: 12,
      downloadDirBytes: 7,
    });
    expect(status.install).toMatchObject({
      active: false,
      progress: null,
      speedBytesPerSec: null,
      etaSeconds: null,
      mirrorLabel: null,
      logs: [],
      resumable: false,
      errorCode: null,
      errorMessage: null,
    });
  });

  it('uses installed managed CfT as effective availability when system browser is missing', async () => {
    const dir = await tempDir();
    const app = createDesktopRoutes(
      deps(dir),
      makeOptions({
        selectInstalledManagedBrowser: async () =>
          '/tmp/chrome-for-testing/159.0.8154.112/mac-arm64/chrome-mac-arm64/Google Chrome for Testing',
      }),
    );
    const status = (await (await app.request(req('/browser/status'))).json()) as Record<string, unknown>;
    expect(status).toMatchObject({
      available: true,
      channel: 'cft',
      source: 'managed',
      version: '159.0.8154.112',
      managedInstalled: true,
      code: null,
    });
  });

  it('POST detect forces fresh resolve + select calls', async () => {
    const dir = await tempDir();
    let resolves = 0;
    let selects = 0;
    const app = createDesktopRoutes(
      deps(dir),
      makeOptions({
        resolveBrowser: async () => {
          resolves += 1;
          return resolves === 1 ? noSystemBrowser : systemBrowser;
        },
        selectInstalledManagedBrowser: async () => {
          selects += 1;
          return null;
        },
      }),
    );
    const before = (await (await app.request(req('/browser/status'))).json()) as { available: boolean };
    expect(before.available).toBe(false);
    const detected = (await (
      await app.request(req('/browser/detect', { method: 'POST' }))
    ).json()) as { available: boolean; channel: string };
    expect(detected.available).toBe(true);
    expect(detected.channel).toBe('chrome');
    expect(resolves).toBe(2);
    expect(selects).toBe(2);
  });
});

describe('desktop browser install state machine', () => {
  it('202 starts install, 409 while active, throttled speed/eta/logs, completed terminal status', async () => {
    const dir = await tempDir();
    const pending = deferred<DesktopManagedBrowserInstallResult>();
    let receivedSignal: AbortSignal | undefined;
    let progressSink: ((progress: DesktopDownloadProgress) => void) | undefined;
    const app = createDesktopRoutes(
      deps(dir),
      makeOptions({
        installManagedBrowser: async (installOptions) => {
          receivedSignal = installOptions.signal;
          progressSink = installOptions.onProgress;
          return pending.promise;
        },
      }),
    );

    const started = await app.request(req('/browser/install', { method: 'POST' }));
    expect(started.status).toBe(202);
    const startedBody = (await started.json()) as {
      started: boolean;
      install: { active: boolean; mirrorLabel: string | null; logs: Array<{ message: string }> };
    };
    expect(startedBody.started).toBe(true);
    expect(startedBody.install.active).toBe(true);
    expect(startedBody.install.mirrorLabel).toBe('国内高速镜像');
    expect(startedBody.install.logs.length).toBeGreaterThan(0);
    expect(receivedSignal?.aborted).toBe(false);

    const conflict = await app.request(req('/browser/install', { method: 'POST' }));
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: '浏览器组件正在下载中',
      code: 'install_in_progress',
    });

    progressSink?.({
      id: 'chrome-for-testing:159:mac-arm64',
      kind: 'browser-binary',
      label: 'Chrome for Testing',
      status: 'downloading',
      receivedBytes: 1_000,
      totalBytes: 10_000,
      fraction: 0.1,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    progressSink?.({
      id: 'chrome-for-testing:159:mac-arm64',
      kind: 'browser-binary',
      label: 'Chrome for Testing',
      status: 'downloading',
      receivedBytes: 5_000,
      totalBytes: 10_000,
      fraction: 0.5,
      updatedAt: '2026-01-01T00:00:02.000Z',
    });
    const liveStatus = (await (
      await app.request(req('/browser/status'))
    ).json()) as {
      install: {
        active: boolean;
        speedBytesPerSec: number | null;
        etaSeconds: number | null;
        logs: Array<{ message: string }>;
      };
    };
    expect(liveStatus.install.active).toBe(true);
    expect(liveStatus.install.speedBytesPerSec).toBe(2000);
    expect(liveStatus.install.etaSeconds).toBe(3);
    expect(liveStatus.install.logs.some((entry) => /下载/u.test(entry.message))).toBe(true);

    pending.resolve({
      ok: true,
      code: 'OK',
      version: '159.0.8154.112',
      executablePath: '/tmp/managed-chrome',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const doneStatus = (await (
      await app.request(req('/browser/status'))
    ).json()) as {
      install: {
        active: boolean;
        progress: { status: string; fraction?: number } | null;
        speedBytesPerSec: number | null;
        etaSeconds: number | null;
        resumable: boolean;
        errorCode: string | null;
        errorMessage: string | null;
        logs: Array<{ message: string }>;
      };
    };
    expect(doneStatus.install.active).toBe(false);
    expect(doneStatus.install.progress?.status).toBe('completed');
    expect(doneStatus.install.progress?.fraction).toBe(1);
    expect(doneStatus.install.speedBytesPerSec).toBe(0);
    expect(doneStatus.install.etaSeconds).toBe(0);
    expect(doneStatus.install.resumable).toBe(false);
    expect(doneStatus.install.errorCode).toBeNull();
    expect(doneStatus.install.errorMessage).toBeNull();
    expect(doneStatus.install.logs.at(-1)?.message).toBe('浏览器组件安装完成');
  });

  it('records resumable failure fields', async () => {
    const dir = await tempDir();
    const app = createDesktopRoutes(
      deps(dir),
      makeOptions({
        installManagedBrowser: async () => ({
          ok: false,
          code: 'DOWNLOAD_FAILED',
          reason: '所有镜像下载均失败：连接中断',
          resumable: true,
        }),
      }),
    );
    expect((await app.request(req('/browser/install', { method: 'POST' }))).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const status = (await (await app.request(req('/browser/status'))).json()) as {
      install: {
        active: boolean;
        progress: { status: string } | null;
        resumable: boolean;
        errorCode: string | null;
        errorMessage: string | null;
      };
    };
    expect(status.install).toMatchObject({
      active: false,
      resumable: true,
      errorCode: 'DOWNLOAD_FAILED',
      errorMessage: '所有镜像下载均失败：连接中断',
    });
    expect(status.install.progress?.status).toBe('failed');
  });

  it('cancel aborts the active signal and reports cancelled state', async () => {
    const dir = await tempDir();
    const pending = deferred<DesktopManagedBrowserInstallResult>();
    let receivedSignal: AbortSignal | undefined;
    const app = createDesktopRoutes(
      deps(dir),
      makeOptions({
        installManagedBrowser: async (installOptions) => {
          receivedSignal = installOptions.signal;
          installOptions.signal?.addEventListener('abort', () => {
            pending.resolve({ ok: false, code: 'CANCELLED', reason: '下载已取消' });
          });
          return pending.promise;
        },
      }),
    );
    const idle = (await (
      await app.request(req('/browser/install/cancel', { method: 'POST' }))
    ).json()) as { ok: boolean; cancelled: boolean };
    expect(idle).toMatchObject({ ok: true, cancelled: false });

    await app.request(req('/browser/install', { method: 'POST' }));
    const cancelled = await app.request(req('/browser/install/cancel', { method: 'POST' }));
    expect(cancelled.status).toBe(200);
    const body = (await cancelled.json()) as { ok: boolean; cancelled: boolean };
    expect(body).toMatchObject({ ok: true, cancelled: true });
    expect(receivedSignal?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const status = (await (await app.request(req('/browser/status'))).json()) as {
      install: { active: boolean; progress: { status: string } | null; errorCode: string | null };
    };
    expect(status.install.active).toBe(false);
    expect(status.install.progress?.status).toBe('cancelled');
    expect(status.install.errorCode).toBe('CANCELLED');
  });

  it('streams initial snapshot, progress and exactly one done event; client cancel keeps download alive', async () => {
    const dir = await tempDir();
    const pending = deferred<DesktopManagedBrowserInstallResult>();
    let progressSink: ((progress: DesktopDownloadProgress) => void) | undefined;
    let signalRef: AbortSignal | undefined;
    const app = createDesktopRoutes(
      deps(dir),
      makeOptions({
        installManagedBrowser: async (installOptions) => {
          signalRef = installOptions.signal;
          progressSink = installOptions.onProgress;
          return pending.promise;
        },
      }),
    );

    const streamResponse = await app.request(req('/browser/install/stream'));
    expect(streamResponse.status).toBe(200);
    expect(streamResponse.headers.get('content-type')).toContain('text/event-stream');
    expect(streamResponse.headers.get('cache-control')).toBe('no-store');
    const reader = streamResponse.body!.getReader();
    const decoder = new TextDecoder();
    const readUntil = async (pattern: string, accumulator: { text: string }): Promise<void> => {
      while (!accumulator.text.includes(pattern)) {
        const chunk = await reader.read();
        if (chunk.done) break;
        accumulator.text += decoder.decode(chunk.value, { stream: true });
      }
    };
    const acc = { text: '' };
    await readUntil('event: progress', acc);
    expect(acc.text).toContain('"active":false');

    // Disconnect the stream before starting; it must not abort or affect the download.
    await reader.cancel();
    const started = await app.request(req('/browser/install', { method: 'POST' }));
    expect(started.status).toBe(202);
    expect(signalRef?.aborted).toBe(false);

    // A fresh subscriber immediately receives the live snapshot and subsequent terminal event once.
    const live = await app.request(req('/browser/install/stream'));
    const liveReader = live.body!.getReader();
    const liveAcc = { text: '' };
    const originalRead = liveReader.read.bind(liveReader);
    const readInto = async (pattern: string): Promise<void> => {
      while (!liveAcc.text.includes(pattern)) {
        const chunk = await originalRead();
        if (chunk.done) break;
        liveAcc.text += decoder.decode(chunk.value, { stream: true });
      }
    };
    await readInto('"active":true');
    progressSink?.({
      id: 'chrome-for-testing:159:mac-arm64',
      kind: 'browser-binary',
      status: 'downloading',
      receivedBytes: 10,
      totalBytes: 100,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    await readInto('"receivedBytes":10');
    pending.resolve({ ok: true, code: 'OK', version: '159', executablePath: '/tmp/x' });
    await readInto('event: done');
    const doneCount = (liveAcc.text.match(/event: done/gu) ?? []).length;
    expect(doneCount).toBe(1);
    expect(liveAcc.text).toContain('"status":"completed"');
    await liveReader.cancel().catch(() => undefined);
  });
});

describe('desktop clear-cache', () => {
  it('409 when an install is running', async () => {
    const dir = await tempDir();
    const pending = deferred<DesktopManagedBrowserInstallResult>();
    const app = createDesktopRoutes(
      deps(dir),
      makeOptions({
        installManagedBrowser: async () => pending.promise,
      }),
    );
    await app.request(req('/browser/install', { method: 'POST' }));
    const response = await app.request(req('/browser/clear-cache', { method: 'POST', body: {} }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: '浏览器组件正在下载中，请先取消后再清理缓存',
      code: 'install_in_progress',
    });
    pending.resolve({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('409 sessions_active when removeManaged requested with active browser sessions', async () => {
    const dir = await tempDir();
    let clearCalls = 0;
    const app = createDesktopRoutes(
      deps(dir, { browserProvider: { liveCount: 1, listSuspendedSessions: () => [] } }),
      makeOptions({
        hasActiveSessions: async () => true,
        clearCache: async () => {
          clearCalls += 1;
          return { clearedBytes: 1 };
        },
      }),
    );
    const response = await app.request(
      req('/browser/clear-cache', { method: 'POST', body: { removeManaged: true } }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: '当前有正在运行的浏览器会话，请先关闭后再清理缓存',
      code: 'sessions_active',
    });
    expect(clearCalls).toBe(0);
  });

  it('detects active provider sessions without injected checker', async () => {
    const dir = await tempDir();
    const app = createDesktopRoutes(
      deps(dir, { browserProvider: { liveCount: 2, listSuspendedSessions: () => [] } }),
      makeOptions({ clearCache: async () => ({ clearedBytes: 0 }) }),
    );
    const response = await app.request(
      req('/browser/clear-cache', { method: 'POST', body: { removeManaged: true } }),
    );
    expect(response.status).toBe(409);
  });

  it('returns 409 sessions_active for any active session even without removeManaged', async () => {
    const dir = await tempDir();
    const clearCalls: Array<{ removeManaged: boolean }> = [];
    const app = createDesktopRoutes(
      deps(dir, { browserProvider: { liveCount: 1, listSuspendedSessions: () => [] } }),
      makeOptions({
        clearCache: async (options) => {
          clearCalls.push({ removeManaged: options.removeManaged });
          return { clearedBytes: 42 };
        },
      }),
    );
    const response = await app.request(
      req('/browser/clear-cache', { method: 'POST', body: {} }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: '当前有正在运行的浏览器会话，请先关闭后再清理缓存',
      code: 'sessions_active',
    });
    expect(clearCalls).toEqual([]);
  });

  it('clears downloads without removeManaged when no sessions are active, returns fresh status', async () => {
    const dir = await tempDir();
    const clearCalls: Array<{ removeManaged: boolean }> = [];
    let installed: string | null = '/tmp/chrome-for-testing/159.0.8154.112/mac-arm64/chrome';
    const app = createDesktopRoutes(
      deps(dir, { browserProvider: { liveCount: 0, listSuspendedSessions: () => [] } }),
      makeOptions({
        selectInstalledManagedBrowser: async () => installed,
        clearCache: async (options) => {
          clearCalls.push({ removeManaged: options.removeManaged });
          installed = null;
          return { clearedBytes: 42 };
        },
      }),
    );
    const response = await app.request(
      req('/browser/clear-cache', { method: 'POST', body: {} }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      clearedBytes: number;
      status: { managedInstalled: boolean };
    };
    expect(body.ok).toBe(true);
    expect(body.clearedBytes).toBe(42);
    expect(body.status.managedInstalled).toBe(false);
    expect(clearCalls).toEqual([{ removeManaged: false }]);
  });

  it('removeManaged clears managed cache when no sessions are active', async () => {
    const dir = await tempDir();
    const clearCalls: Array<{ removeManaged: boolean }> = [];
    const app = createDesktopRoutes(
      deps(dir, { browserProvider: { liveCount: 0, listSuspendedSessions: () => [] } }),
      makeOptions({
        clearCache: async (options) => {
          clearCalls.push({ removeManaged: options.removeManaged });
          return 123;
        },
      }),
    );
    const response = await app.request(
      req('/browser/clear-cache', { method: 'POST', body: { removeManaged: true } }),
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { clearedBytes: number }).clearedBytes).toBe(123);
    expect(clearCalls).toEqual([{ removeManaged: true }]);
  });
});

describe('desktop routes R1 fixes', () => {
  it('rejects non-loopback Host and mismatched Origin while accepting exact loopback', async () => {
    const dir = await tempDir();
    const app = createDesktopRoutes(deps(dir), makeOptions());
    const evilHost = await app.request(new Request('http://evil.example/browser/status'));
    expect(evilHost.status).toBe(403);
    expect(await evilHost.json()).toEqual({ error: 'desktop_routes_loopback_only' });

    const badOrigin = await app.request(
      new Request('http://127.0.0.1:4444/browser/status', {
        headers: { origin: 'http://localhost:4444' },
      }),
    );
    expect(badOrigin.status).toBe(403);

    const goodOrigin = await app.request(
      new Request('http://127.0.0.1:4444/browser/status', {
        headers: { origin: 'http://127.0.0.1:4444' },
      }),
    );
    expect(goodOrigin.status).toBe(200);
  });

  it('verifies browser availability with a real probe instead of trusting channel candidates', async () => {
    const dir = await tempDir();
    const app = createDesktopRoutes(deps(dir), {
      resolveBrowser: async () => ({
        available: true,
        source: 'channel',
        channel: 'chrome',
        minSupportedVersion: 120,
      }),
      selectInstalledManagedBrowser: async () => null,
      cacheUsage: async () => ({ cacheBytes: 0, downloadDirBytes: 0 }),
      getBrowserPreference: async () => 'auto',
    });
    const status = (await (
      await app.request(req('/browser/status'))
    ).json()) as {
      available: boolean;
      source: string;
      channel: string | null;
      code: string | null;
      reason: string | null;
    };
    expect(status.available).toBe(false);
    expect(status.code).toBe('browser_missing');
    expect(status.reason).toContain('未检测到可验证');
  });

  it('select validates enum, rejects managed without install, persists preference and affects status', async () => {
    const dir = await tempDir();
    let managed: string | null = null;
    const app = createDesktopRoutes(
      deps(dir),
      makeOptions({
        resolveBrowser: async () => systemBrowser,
        selectInstalledManagedBrowser: async () => managed,
        cacheUsage: async () => ({ cacheBytes: 0, downloadDirBytes: 0 }),
      }),
    );

    const invalid = await app.request(
      req('/browser/select', { method: 'POST', body: { preference: 'nope' } }),
    );
    expect(invalid.status).toBe(400);

    const missing = await app.request(
      req('/browser/select', { method: 'POST', body: { preference: 'managed' } }),
    );
    expect(missing.status).toBe(409);

    managed = '/tmp/chrome-for-testing/159.0.8154.112/mac-arm64/chrome';
    const selected = await app.request(
      req('/browser/select', { method: 'POST', body: { preference: 'managed' } }),
    );
    expect(selected.status).toBe(200);
    const selectedBody = (await selected.json()) as {
      preferredEngine: string;
      available: boolean;
      source: string;
      channel: string | null;
      managedInstalled: boolean;
    };
    expect(selectedBody).toMatchObject({
      preferredEngine: 'managed',
      available: true,
      source: 'managed',
      channel: 'cft',
      managedInstalled: true,
    });
    expect(
      JSON.parse(await (await import('node:fs/promises')).readFile(join(dir, 'browser', 'preference.json'), 'utf8')),
    ).toEqual({ preference: 'managed' });

    const status = (await (
      await app.request(req('/browser/status'))
    ).json()) as { preferredEngine: string; source: string };
    expect(status.preferredEngine).toBe('managed');
    expect(status.source).toBe('managed');

    const systemSelected = await app.request(
      req('/browser/select', { method: 'POST', body: { preference: 'system' } }),
    );
    expect(systemSelected.status).toBe(200);
    const systemBody = (await systemSelected.json()) as {
      preferredEngine: string;
      source: string;
      available: boolean;
    };
    expect(systemBody).toMatchObject({
      preferredEngine: 'system',
      source: 'standard-path',
      available: true,
    });
  });

  it('holds the install mutex after abort until the install promise settles', async () => {
    const dir = await tempDir();
    const pending = deferred<DesktopManagedBrowserInstallResult>();
    let signalRef: AbortSignal | undefined;
    const app = createDesktopRoutes(
      deps(dir),
      makeOptions({
        installManagedBrowser: async (installOptions) => {
          signalRef = installOptions.signal;
          return pending.promise;
        },
      }),
    );
    expect((await app.request(req('/browser/install', { method: 'POST' }))).status).toBe(202);
    const cancelled = await app.request(req('/browser/install/cancel', { method: 'POST' }));
    expect(cancelled.status).toBe(200);
    const body = (await cancelled.json()) as {
      cancelled: boolean;
      install: { active: boolean };
    };
    expect(body.cancelled).toBe(true);
    expect(signalRef?.aborted).toBe(true);
    expect(body.install.active).toBe(true);

    expect((await app.request(req('/browser/install', { method: 'POST' }))).status).toBe(409);
    expect(
      (await app.request(req('/browser/clear-cache', { method: 'POST', body: {} }))).status,
    ).toBe(409);

    pending.resolve({ ok: false, code: 'CANCELLED', reason: '下载已取消' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const status = (await (
      await app.request(req('/browser/status'))
    ).json()) as { install: { active: boolean; progress: { status: string } | null } };
    expect(status.install.active).toBe(false);
    expect(status.install.progress?.status).toBe('cancelled');
  });

  it('streams require Bearer (query token rejected), send an immediate first frame and late terminal done', async () => {
    const dir = await tempDir();
    const baseDeps = deps(dir);
    const app = createDesktopRoutes(
      {
        ...baseDeps,
        auth: {
          verifyRequest: async (request: Request) =>
            request.headers.get('authorization') === 'Bearer ok'
              ? { actorId: ACTOR, workspaceId: WORKSPACE, role: 'operator' }
              : null,
        },
      } as unknown as Dependencies,
      makeOptions({
        installManagedBrowser: async () => ({
          ok: false,
          code: 'DOWNLOAD_FAILED',
          reason: '下载中断',
          resumable: false,
        }),
        cacheUsage: async () => ({ cacheBytes: 0, downloadDirBytes: 0 }),
      }),
    );
    const queryOnly = await app.request(
      new Request('http://127.0.0.1/browser/install/stream?token=ok', {
        headers: { authorization: '' },
      }),
    );
    expect(queryOnly.status).toBe(401);

    const first = await app.request(
      new Request('http://127.0.0.1/browser/install/stream', {
        headers: { authorization: 'Bearer ok' },
      }),
    );
    expect(first.status).toBe(200);
    const events = await sseEvents(first, 1);
    expect(events[0]?.event).toBe('progress');
    expect((events[0]?.data as { active: boolean }).active).toBe(false);

    expect(
      (
        await app.request(
          new Request('http://127.0.0.1/browser/install', {
            method: 'POST',
            headers: { authorization: 'Bearer ok' },
          }),
        )
      ).status,
    ).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const late = await app.request(
      new Request('http://127.0.0.1/browser/install/stream', {
        headers: { authorization: 'Bearer ok' },
      }),
    );
    expect(late.status).toBe(200);
    const lateEvents = await sseEvents(late, 1);
    expect(lateEvents[0]?.event).toBe('done');
    expect(lateEvents[0]?.data).toMatchObject({
      active: false,
      progress: { status: 'failed' },
      errorCode: 'DOWNLOAD_FAILED',
      errorMessage: '下载中断',
    });
  });

  it('surfaces clear-cache partial failure details and raises 500 when nothing was cleared', async () => {
    const dir = await tempDir();
    const partial = createDesktopRoutes(
      deps(dir, { browserProvider: { liveCount: 0, listSuspendedSessions: () => [] } }),
      makeOptions({
        cacheUsage: async () => ({ cacheBytes: 0, downloadDirBytes: 0 }),
        clearCache: async () => ({
          clearedBytes: 5,
          failures: [{ path: join(dir, 'locked'), error: 'EACCES' }],
        }),
      }),
    );
    const partialResponse = await partial.request(
      req('/browser/clear-cache', { method: 'POST', body: {} }),
    );
    expect(partialResponse.status).toBe(200);
    expect(await partialResponse.json()).toMatchObject({
      ok: false,
      clearedBytes: 5,
      failures: [{ path: join(dir, 'locked'), error: 'EACCES' }],
    });

    const allFailed = createDesktopRoutes(
      deps(dir, { browserProvider: { liveCount: 0, listSuspendedSessions: () => [] } }),
      makeOptions({
        cacheUsage: async () => ({ cacheBytes: 0, downloadDirBytes: 0 }),
        clearCache: async () => ({
          clearedBytes: 0,
          failures: [{ path: join(dir, 'locked'), error: 'EACCES' }],
        }),
      }),
    );
    const failedResponse = await allFailed.request(
      req('/browser/clear-cache', { method: 'POST', body: {} }),
    );
    expect(failedResponse.status).toBe(500);
    expect(await failedResponse.json()).toMatchObject({
      code: 'cache_clear_failed',
      clearedBytes: 0,
      failures: [{ path: join(dir, 'locked'), error: 'EACCES' }],
    });
  });
});

describe('desktop routes R2 fixes', () => {
  it('rejects concurrent install and clear while a clear is pending, then releases the lock', async () => {
    const dir = await tempDir();
    const pendingClear = deferred<{ clearedBytes: number }>();
    const clearStarted = deferred<void>();
    let installCalls = 0;
    const app = createDesktopRoutes(
      deps(dir, { browserProvider: { liveCount: 0, listSuspendedSessions: () => [] } }),
      makeOptions({
        clearCache: async () => {
          clearStarted.resolve();
          return pendingClear.promise;
        },
        installManagedBrowser: async () => {
          installCalls += 1;
          return { ok: true, code: 'OK', version: '159.0.8154.112' };
        },
      }),
    );
    const clearPromise = app.request(
      req('/browser/clear-cache', { method: 'POST', body: {} }),
    );
    await clearStarted.promise;

    const concurrentInstall = await app.request(req('/browser/install', { method: 'POST' }));
    expect(concurrentInstall.status).toBe(409);
    expect(await concurrentInstall.json()).toEqual({
      error: '浏览器缓存正在清理中，请稍后再试',
      code: 'cache_clear_in_progress',
    });
    const concurrentClear = await app.request(
      req('/browser/clear-cache', { method: 'POST', body: {} }),
    );
    expect(concurrentClear.status).toBe(409);
    expect(await concurrentClear.json()).toEqual({
      error: '浏览器缓存正在清理中，请稍后再试',
      code: 'cache_clear_in_progress',
    });
    expect(installCalls).toBe(0);

    pendingClear.resolve({ clearedBytes: 3 });
    const cleared = await clearPromise;
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ ok: true, clearedBytes: 3 });

    const install = await app.request(req('/browser/install', { method: 'POST' }));
    expect(install.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(installCalls).toBe(1);
  });

  it('releases the clear lock after a thrown error so a later install can start', async () => {
    const dir = await tempDir();
    let installCalls = 0;
    const app = createDesktopRoutes(
      deps(dir, { browserProvider: { liveCount: 0, listSuspendedSessions: () => [] } }),
      makeOptions({
        clearCache: async () => {
          throw new Error('清理挂载失败');
        },
        installManagedBrowser: async () => {
          installCalls += 1;
          return { ok: true, code: 'OK', version: '159.0.8154.112' };
        },
      }),
    );
    const failed = await app.request(
      req('/browser/clear-cache', { method: 'POST', body: {} }),
    );
    expect(failed.status).toBe(500);

    const install = await app.request(req('/browser/install', { method: 'POST' }));
    expect(install.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(installCalls).toBe(1);
  });

  it('keeps late SSE subscribers on a non-terminal snapshot until the install promise settles', async () => {
    const dir = await tempDir();
    const pending = deferred<DesktopManagedBrowserInstallResult>();
    let progressSink: ((progress: DesktopDownloadProgress) => void) | undefined;
    const app = createDesktopRoutes(
      deps(dir),
      makeOptions({
        installManagedBrowser: async (installOptions) => {
          progressSink = installOptions.onProgress;
          return pending.promise;
        },
        cacheUsage: async () => ({ cacheBytes: 0, downloadDirBytes: 0 }),
      }),
    );

    expect((await app.request(req('/browser/install', { method: 'POST' }))).status).toBe(202);
    progressSink?.({
      id: 'chrome-for-testing:159:mac-arm64',
      kind: 'browser-binary',
      status: 'completed',
      receivedBytes: 100,
      totalBytes: 100,
      fraction: 1,
      updatedAt: '2026-01-01T00:00:05.000Z',
    });

    const liveStatus = (await (
      await app.request(req('/browser/status'))
    ).json()) as {
      install: { active: boolean; progress: { status: string } | null };
    };
    expect(liveStatus.install.active).toBe(true);
    expect(liveStatus.install.progress?.status).not.toBe('completed');

    const streamResponse = await app.request(req('/browser/install/stream'));
    expect(streamResponse.status).toBe(200);
    const reader = streamResponse.body!.getReader();
    const decoder = new TextDecoder();
    const firstEvent = await reader.read();
    const firstText = decoder.decode(firstEvent.value, { stream: true });
    expect(firstText).toContain('event: progress');
    expect(firstText).toContain('"active":true');
    expect(firstText).not.toContain('"status":"completed"');
    expect(firstText).not.toContain('event: done');

    pending.resolve({ ok: true, code: 'OK', version: '159.0.8154.112' });
    let rest = '';
    while (!rest.includes('event: done')) {
      // eslint-disable-next-line no-await-in-loop
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += decoder.decode(chunk.value, { stream: true });
    }
    const combined = firstText + rest;
    expect((combined.match(/event: done/gu) ?? []).length).toBe(1);
    expect(rest).toContain('"active":false');
    expect(rest).toContain('"status":"completed"');
    await reader.cancel().catch(() => undefined);
  });
});

describe('desktop routes R3 P1-4 system preference CfT fallback', () => {
  it('falls back to installed managed CfT when preferredEngine=system and no system browser exists', async () => {
    const dir = await tempDir();
    const managed = '/tmp/chrome-for-testing/159.0.8154.112/mac-arm64/chrome';
    const app = createDesktopRoutes(
      deps(dir),
      makeOptions({
        resolveBrowser: async () => noSystemBrowser,
        selectInstalledManagedBrowser: async () => managed,
        getBrowserPreference: async () => 'system',
        cacheUsage: async () => ({ cacheBytes: 0, downloadDirBytes: 0 }),
      }),
    );
    for (const [path, method] of [
      ['/browser/status', 'GET'],
      ['/browser/detect', 'POST'],
    ] as const) {
      const response = await app.request(req(path, { method }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        preferredEngine: 'system',
        managedInstalled: true,
        available: true,
        channel: 'cft',
        source: 'managed',
        executablePath: managed,
        version: '159.0.8154.112',
        code: null,
        reason: null,
      });
    }
  });
});
