import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DesktopStartupState } from '@secondloop/core';
import {
  DesktopLifecycle,
  applyStartedPortToConfig,
  buildDesktopConfigOptions,
  type DesktopLifecycleRuntime,
  type DesktopServerConfigOptions,
  type LifecycleServerConfig,
  type StartedServerHandle,
} from './lifecycle.js';
import type { DesktopRuntimePaths } from './paths.js';

const dirs: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'secondloop-lifecycle-'));
  dirs.push(dir);
  return dir;
}

function makePaths(root: string): DesktopRuntimePaths {
  const dataDir = join(root, 'data');
  const webRoot = join(root, 'web');
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(join(webRoot, 'index.html'), '<html><body>desktop</body></html>');
  return {
    isPackaged: false,
    repoRoot: root,
    appPath: join(root, 'apps', 'desktop'),
    resourcesPath: join(root, 'resources'),
    dataDir,
    userDataDir: dataDir,
    prefsPath: join(dataDir, 'desktop-prefs.json'),
    logsDir: join(dataDir, 'logs'),
    migrationsDir: join(root, 'migrations'),
    webRoot,
    runnerEntryPath: join(root, 'skill-runner', 'harness.js'),
    serverBundlePath: join(root, 'server.js'),
    preloadPath: join(root, 'preload.cjs'),
  };
}

function fakeConfig(): LifecycleServerConfig {
  return {
    port: 0,
    publicBaseUrl: 'http://127.0.0.1:0',
    controlBaseUrl: 'http://127.0.0.1:0',
    signingSecret: 'test-secret',
    desktop: { actualPort: 0 },
  };
}

function fakeServer(port = 51234, close = vi.fn(async () => undefined)): {
  handle: StartedServerHandle;
  close: typeof close;
} {
  return {
    handle: {
      url: `http://127.0.0.1:${String(port)}`,
      port,
      host: '127.0.0.1',
      close,
    },
    close,
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('desktop lifecycle config options and port writeback', () => {
  it('builds explicit desktop config options anchored at the runtime paths', () => {
    const paths = makePaths(tempRoot());
    const options = buildDesktopConfigOptions(paths);
    expect(options).toMatchObject({
      dataDir: paths.dataDir,
      storageRoot: join(paths.dataDir, 'storage'),
      workdirRoot: join(paths.dataDir, 'workdirs'),
      skillsRoot: join(paths.dataDir, 'skills'),
      migrationsDir: paths.migrationsDir,
      webRoot: paths.webRoot,
      host: '127.0.0.1',
      port: 0,
      browserMode: 'headful',
      browserAutoDownload: false,
      modules: {
        scheduler: { adapter: 'local' },
        sandbox: {
          adapter: 'local-process',
          options: { runnerEntryPath: paths.runnerEntryPath },
        },
        browser: { adapter: 'local' },
      },
    });
  });

  it('writes the bound port and URL back to config fields', () => {
    const config = fakeConfig();
    applyStartedPortToConfig(config, 'http://127.0.0.1:54321', 54321);
    expect(config.port).toBe(54321);
    expect(config.publicBaseUrl).toBe('http://127.0.0.1:54321');
    expect(config.controlBaseUrl).toBe('http://127.0.0.1:54321');
    expect(config.desktop?.actualPort).toBe(54321);
  });
});

describe('DesktopLifecycle.start', () => {
  it('starts the control plane, writes back the port and reports ready state', async () => {
    const paths = makePaths(tempRoot());
    const states: DesktopStartupState[] = [];
    const { handle } = fakeServer(51234);
    const config = fakeConfig();
    let capturedOptions: DesktopServerConfigOptions | undefined;
    let startedRuntime: DesktopLifecycleRuntime | undefined;

    const lifecycle = new DesktopLifecycle({
      paths,
      createConfig: async (options) => {
        capturedOptions = options;
        return config;
      },
      startServer: async ({ config: serverConfig }) => {
        expect(serverConfig).toBe(config);
        return handle;
      },
      onStateChange: (state) => states.push(state),
      onStarted: (runtime) => {
        startedRuntime = runtime;
      },
    });

    const runtime = await lifecycle.start();
    expect(capturedOptions).toEqual(buildDesktopConfigOptions(paths));
    expect(runtime.port).toBe(51234);
    expect(runtime.url).toBe('http://127.0.0.1:51234');
    expect(runtime.origin).toBe('http://127.0.0.1:51234');
    expect(runtime.token).toBe(config.signingSecret);
    expect(runtime.server).toBe(handle);
    expect(startedRuntime).toBe(runtime);
    expect(config.port).toBe(51234);
    expect(config.publicBaseUrl).toBe('http://127.0.0.1:51234');
    expect(config.controlBaseUrl).toBe('http://127.0.0.1:51234');
    expect(config.desktop?.actualPort).toBe(51234);
    expect(states.map((state) => state.phase)).toEqual(['starting', 'ready']);
    expect(lifecycle.getState()).toMatchObject({
      phase: 'ready',
      ready: true,
      port: 51234,
      controlPlaneUrl: 'http://127.0.0.1:51234',
      host: '127.0.0.1',
      dataDir: paths.dataDir,
    });
    expect(lifecycle.getOrigin()).toBe('http://127.0.0.1:51234');
    expect(lifecycle.getToken()).toBe(config.signingSecret);
  });

  it('closes a started server and reports failed state when onStarted throws', async () => {
    const paths = makePaths(tempRoot());
    const states: DesktopStartupState[] = [];
    const { handle, close } = fakeServer();
    const lifecycle = new DesktopLifecycle({
      paths,
      createConfig: async () => fakeConfig(),
      startServer: async () => handle,
      onStateChange: (state) => states.push(state),
      onStarted: () => {
        throw new Error('window creation failed');
      },
    });

    await expect(lifecycle.start()).rejects.toThrow('window creation failed');
    expect(close).toHaveBeenCalledTimes(1);
    expect(lifecycle.getRuntime()).toBeUndefined();
    expect(lifecycle.getState()).toMatchObject({
      phase: 'failed',
      ready: false,
    });
    expect(lifecycle.getState().error).toContain('window creation failed');
    expect(states.map((state) => state.phase)).toEqual(['starting', 'failed']);
  });

  it('fails cleanly when the Web UI build is missing', async () => {
    const paths = makePaths(tempRoot());
    rmSync(paths.webRoot, { recursive: true, force: true });
    const createConfig = vi.fn(async () => fakeConfig());
    const startServer = vi.fn(async () => fakeServer().handle);
    const lifecycle = new DesktopLifecycle({ paths, createConfig, startServer });

    await expect(lifecycle.start()).rejects.toThrow(/Web UI/);
    expect(createConfig).not.toHaveBeenCalled();
    expect(startServer).not.toHaveBeenCalled();
    expect(lifecycle.getState().phase).toBe('failed');
  });
});

describe('DesktopLifecycle.shutdown', () => {
  it('runs the graceful shutdown sequence exactly once and is idempotent', async () => {
    const paths = makePaths(tempRoot());
    const order: string[] = [];
    const { handle, close } = fakeServer();
    const closeSpy = vi.fn(async () => {
      order.push('close');
      await close();
    });
    const server = { ...handle, close: closeSpy };
    const stopNotifications = vi.fn(() => {
      order.push('stopNotifications');
    });
    const destroyTray = vi.fn(() => {
      order.push('destroyTray');
    });
    const cancelDownloads = vi.fn(async (options: { controlPlaneUrl: string; token: string }) => {
      order.push(`cancelDownloads:${options.controlPlaneUrl}:${options.token}`);
    });
    const exitApp = vi.fn((code: number) => {
      order.push(`exit:${String(code)}`);
    });
    const forceCleanup = vi.fn();

    const lifecycle = new DesktopLifecycle({
      paths,
      createConfig: async () => fakeConfig(),
      startServer: async () => server,
      stopNotifications,
      destroyTray,
      cancelDownloads,
      hasActiveDownloads: () => true,
      forceCleanup,
      exitApp,
      shutdownTimeoutMs: 1000,
    });
    await lifecycle.start();

    await Promise.all([lifecycle.shutdown(0), lifecycle.shutdown(0), lifecycle.shutdown(0)]);
    await lifecycle.shutdown(0);

    expect(order).toEqual([
      'stopNotifications',
      'destroyTray',
      `cancelDownloads:http://127.0.0.1:51234:${fakeConfig().signingSecret}`,
      'close',
      'exit:0',
    ]);
    expect(stopNotifications).toHaveBeenCalledTimes(1);
    expect(destroyTray).toHaveBeenCalledTimes(1);
    expect(cancelDownloads).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(forceCleanup).not.toHaveBeenCalled();
    expect(exitApp).toHaveBeenCalledTimes(1);
    expect(lifecycle.getRuntime()).toBeUndefined();
    expect(lifecycle.getState()).toMatchObject({ phase: 'stopped', ready: false });
  });

  it('skips the cancel endpoint when no download is active', async () => {
    const paths = makePaths(tempRoot());
    const cancelDownloads = vi.fn(async () => undefined);
    const exitApp = vi.fn();
    const lifecycle = new DesktopLifecycle({
      paths,
      createConfig: async () => fakeConfig(),
      startServer: async () => fakeServer().handle,
      cancelDownloads,
      hasActiveDownloads: () => false,
      exitApp,
    });
    await lifecycle.start();
    await lifecycle.shutdown(0);
    expect(cancelDownloads).not.toHaveBeenCalled();
    expect(exitApp).toHaveBeenCalledWith(0, { cleanShutdownCompleted: true });
  });

  it('waits for browser install cleanup status to become inactive before closing control plane', async () => {
    const paths = makePaths(tempRoot());
    const order: string[] = [];
    let statusCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/desktop/browser/install/cancel')) {
        expect(init?.method).toBe('POST');
        expect(new Headers(init?.headers).get('authorization')).toBe(
          `Bearer ${fakeConfig().signingSecret}`,
        );
        order.push('cancel');
        return new Response(
          JSON.stringify({ ok: true, cancelled: true, install: { active: true } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/desktop/browser/status')) {
        expect(init?.method).toBe('GET');
        expect(new Headers(init?.headers).get('authorization')).toBe(
          `Bearer ${fakeConfig().signingSecret}`,
        );
        statusCalls += 1;
        order.push(`status:${String(statusCalls)}`);
        const active = statusCalls === 1;
        return new Response(JSON.stringify({ install: { active } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const closeSpy = vi.fn(async () => {
      order.push('close');
    });
    const exitApp = vi.fn(() => {
      order.push('exit');
    });
    try {
      const lifecycle = new DesktopLifecycle({
        paths,
        createConfig: async () => fakeConfig(),
        startServer: async () => ({ ...fakeServer().handle, close: closeSpy }),
        hasActiveDownloads: () => true,
        exitApp,
        shutdownTimeoutMs: 500,
        cancelPollIntervalMs: 5,
        forceShutdownTimeoutMs: 100,
      });
      await lifecycle.start();
      await lifecycle.shutdown(0);

      expect(statusCalls).toBe(2);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(exitApp).toHaveBeenCalledWith(0, { cleanShutdownCompleted: true });
      expect(order).toEqual(['cancel', 'status:1', 'status:2', 'close', 'exit']);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('escalates to forced cleanup when browser install cleanup stays active past the grace period', async () => {
    const paths = makePaths(tempRoot());
    const order: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/desktop/browser/install/cancel')) {
        order.push('cancel');
        return new Response(
          JSON.stringify({ ok: true, cancelled: true, install: { active: true } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/desktop/browser/status')) {
        order.push('status');
        return new Response(JSON.stringify({ install: { active: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const warnings: string[] = [];
    const closeSpy = vi.fn(async () => {
      order.push('close');
    });
    const forceCleanup = vi.fn(async (context: { pendingSteps: readonly string[] }) => {
      order.push(`forceCleanup:${context.pendingSteps.join(',')}`);
    });
    const exitApp = vi.fn(() => {
      order.push('exit');
    });
    try {
      const lifecycle = new DesktopLifecycle({
        paths,
        createConfig: async () => fakeConfig(),
        startServer: async () => ({ ...fakeServer().handle, close: closeSpy }),
        hasActiveDownloads: () => true,
        forceCleanup,
        exitApp,
        shutdownTimeoutMs: 80,
        forceShutdownTimeoutMs: 100,
        cancelPollIntervalMs: 5,
        logger: {
          warn: (message) => warnings.push(message),
          info: () => undefined,
          error: () => undefined,
        },
      });
      await lifecycle.start();
      const startedAt = Date.now();
      await lifecycle.shutdown(0);

      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(order).toContain('cancel');
      expect(order).toContain('status');
      expect(closeSpy).not.toHaveBeenCalled();
      expect(forceCleanup).toHaveBeenCalledTimes(1);
      expect(forceCleanup.mock.calls[0]?.[0]?.pendingSteps).toContain('cancelDownloads');
      expect(warnings.some((line) => line.includes('cancelDownloads'))).toBe(true);
      expect(warnings.some((line) => line.includes('bounded forced cleanup'))).toBe(true);
      expect(warnings.some((line) => line.includes('skipping graceful control-plane close'))).toBe(
        true,
      );
      expect(order.at(-1)).toBe('exit');
      expect(exitApp).toHaveBeenCalledWith(0, { cleanShutdownCompleted: false });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each([
    ['HTTP 503', () => new Response('service unavailable', { status: 503 })],
    [
      'network error',
      () => {
        throw new Error('network down');
      },
    ],
    ['invalid JSON', () => new Response('{not-json', { status: 200 })],
    [
      'missing install.active',
      () =>
        new Response(JSON.stringify({ ok: true, install: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ],
  ] as const)(
    'polls status after cancel response is %s and closes once status confirms inactive',
    async (_label, cancelResponse) => {
      const paths = makePaths(tempRoot());
      const order: string[] = [];
      let statusCalls = 0;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/api/desktop/browser/install/cancel')) {
          expect(init?.method).toBe('POST');
          order.push('cancel');
          return cancelResponse();
        }
        if (url.endsWith('/api/desktop/browser/status')) {
          expect(init?.method).toBe('GET');
          statusCalls += 1;
          order.push('status');
          return new Response(JSON.stringify({ install: { active: false } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      });
      const closeSpy = vi.fn(async () => {
        order.push('close');
      });
      const forceCleanup = vi.fn();
      const exitApp = vi.fn(() => {
        order.push('exit');
      });
      try {
        const lifecycle = new DesktopLifecycle({
          paths,
          createConfig: async () => fakeConfig(),
          startServer: async () => ({ ...fakeServer().handle, close: closeSpy }),
          hasActiveDownloads: () => true,
          forceCleanup,
          exitApp,
          shutdownTimeoutMs: 300,
          forceShutdownTimeoutMs: 100,
          cancelPollIntervalMs: 5,
        });
        await lifecycle.start();
        await lifecycle.shutdown(0);

        expect(statusCalls).toBeGreaterThanOrEqual(1);
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(forceCleanup).not.toHaveBeenCalled();
        expect(exitApp).toHaveBeenCalledWith(0, { cleanShutdownCompleted: true });
        expect(order).toEqual(['cancel', 'status', 'close', 'exit']);
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it.each([
    [
      'HTTP 503',
      () => new Response('service unavailable', { status: 503 }),
      () =>
        new Response(JSON.stringify({ install: { active: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ],
    [
      'network error',
      () => {
        throw new Error('network down');
      },
      () =>
        new Response(JSON.stringify({ install: { active: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ],
    [
      'invalid JSON',
      () => new Response('{not-json', { status: 200 }),
      () =>
        new Response(JSON.stringify({ install: { active: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ],
    [
      'missing install.active',
      () =>
        new Response(JSON.stringify({ ok: true, install: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      () =>
        new Response(JSON.stringify({ install: { active: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ],
    [
      'unknown status response',
      () => new Response(JSON.stringify({ ok: true, install: { active: true } }), { status: 200 }),
      () => new Response('status unavailable', { status: 503 }),
    ],
  ] as const)(
    'escalates to forceCleanup when cancel is %s and status never confirms inactive',
    async (_label, cancelResponse, statusResponse) => {
      const paths = makePaths(tempRoot());
      const order: string[] = [];
      let statusCalls = 0;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith('/api/desktop/browser/install/cancel')) {
          order.push('cancel');
          return cancelResponse();
        }
        if (url.endsWith('/api/desktop/browser/status')) {
          statusCalls += 1;
          order.push('status');
          return statusResponse();
        }
        throw new Error(`unexpected fetch: ${url}`);
      });
      const warnings: string[] = [];
      const closeSpy = vi.fn(async () => {
        order.push('close');
      });
      const forceCleanup = vi.fn(async (context: { pendingSteps: readonly string[] }) => {
        order.push(`forceCleanup:${context.pendingSteps.join(',')}`);
      });
      const exitApp = vi.fn(() => {
        order.push('exit');
      });
      try {
        const lifecycle = new DesktopLifecycle({
          paths,
          createConfig: async () => fakeConfig(),
          startServer: async () => ({ ...fakeServer().handle, close: closeSpy }),
          hasActiveDownloads: () => true,
          forceCleanup,
          exitApp,
          shutdownTimeoutMs: 70,
          forceShutdownTimeoutMs: 100,
          cancelPollIntervalMs: 5,
          logger: {
            warn: (message) => warnings.push(message),
            info: () => undefined,
            error: () => undefined,
          },
        });
        await lifecycle.start();
        const startedAt = Date.now();
        await lifecycle.shutdown(0);

        expect(Date.now() - startedAt).toBeLessThan(1000);
        expect(statusCalls).toBeGreaterThanOrEqual(1);
        expect(closeSpy).not.toHaveBeenCalled();
        expect(forceCleanup).toHaveBeenCalledTimes(1);
        expect(exitApp).toHaveBeenCalledWith(0, { cleanShutdownCompleted: false });
        expect(warnings.some((line) => line.includes('browser install cleanup did not settle'))).toBe(
          true,
        );
        expect(warnings.some((line) => line.includes('bounded forced cleanup'))).toBe(true);
        expect(order.at(-1)).toBe('exit');
      } finally {
        fetchSpy.mockRestore();
      }
    },
  );

  it('polls status after an injected cancel callback fails and closes once inactive', async () => {
    const paths = makePaths(tempRoot());
    const order: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/desktop/browser/status')) {
        order.push('status');
        return new Response(JSON.stringify({ install: { active: false } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const closeSpy = vi.fn(async () => {
      order.push('close');
    });
    const forceCleanup = vi.fn();
    const exitApp = vi.fn(() => {
      order.push('exit');
    });
    try {
      const lifecycle = new DesktopLifecycle({
        paths,
        createConfig: async () => fakeConfig(),
        startServer: async () => ({ ...fakeServer().handle, close: closeSpy }),
        hasActiveDownloads: () => true,
        cancelDownloads: async () => {
          throw new Error('socket hang up');
        },
        forceCleanup,
        exitApp,
        shutdownTimeoutMs: 300,
        forceShutdownTimeoutMs: 100,
        cancelPollIntervalMs: 5,
      });
      await lifecycle.start();
      await lifecycle.shutdown(0);

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(forceCleanup).not.toHaveBeenCalled();
      expect(exitApp).toHaveBeenCalledWith(0, { cleanShutdownCompleted: true });
      expect(order).toEqual(['status', 'close', 'exit']);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('still cancels downloads and calls close when stopNotifications hangs', async () => {
    const paths = makePaths(tempRoot());
    const order: string[] = [];
    const neverStop = new Promise<void>(() => undefined);
    const cancelDownloads = vi.fn(async () => {
      order.push('cancelDownloads');
    });
    const closeSpy = vi.fn(async () => {
      order.push('close');
    });
    const exitApp = vi.fn(() => {
      order.push('exit');
    });
    const lifecycle = new DesktopLifecycle({
      paths,
      createConfig: async () => fakeConfig(),
      startServer: async () => ({ ...fakeServer(51236).handle, close: closeSpy }),
      stopNotifications: () => neverStop,
      cancelDownloads,
      hasActiveDownloads: () => true,
      exitApp,
      shutdownTimeoutMs: 120,
      forceShutdownTimeoutMs: 30,
    });
    await lifecycle.start();
    const startedAt = Date.now();
    await lifecycle.shutdown(0);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(cancelDownloads).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(exitApp).toHaveBeenCalledTimes(1);
    expect(exitApp).toHaveBeenCalledWith(0, { cleanShutdownCompleted: false });
    expect(order).toEqual(['cancelDownloads', 'close', 'exit']);
  });

  it('runs bounded forced cleanup and waits for cleanup to settle after the grace timeout', async () => {
    const paths = makePaths(tempRoot());
    const order: string[] = [];
    let resolveClose: (() => void) | undefined;
    const hangingClose = new Promise<void>((resolvePromise) => {
      resolveClose = resolvePromise;
    });
    const neverClosingServer: StartedServerHandle = {
      url: 'http://127.0.0.1:51235',
      port: 51235,
      close: () => {
        order.push('close:hang');
        return hangingClose;
      },
    };
    const warnings: string[] = [];
    const infos: string[] = [];
    const exitApp = vi.fn((code: number) => {
      order.push(`exit:${String(code)}`);
    });
    const forceCleanup = vi.fn(async (context: { pendingSteps: readonly string[] }) => {
      order.push(`forceCleanup:${context.pendingSteps.join(',')}`);
      resolveClose?.();
    });
    const lifecycle = new DesktopLifecycle({
      paths,
      createConfig: async () => fakeConfig(),
      startServer: async () => neverClosingServer,
      cancelDownloads: async () => undefined,
      hasActiveDownloads: () => true,
      forceCleanup,
      exitApp,
      shutdownTimeoutMs: 25,
      forceShutdownTimeoutMs: 300,
      logger: {
        warn: (message) => warnings.push(message),
        info: (message) => infos.push(message),
      },
    });
    await lifecycle.start();
    const startedAt = Date.now();
    await lifecycle.shutdown(3);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(forceCleanup).toHaveBeenCalledTimes(1);
    expect(forceCleanup.mock.calls[0]?.[0]?.pendingSteps).toContain('closeControlPlane');
    expect(order).toContain('close:hang');
    expect(order.findIndex((entry) => entry.startsWith('forceCleanup:'))).toBeGreaterThan(
      order.indexOf('close:hang'),
    );
    expect(order.at(-1)).toBe('exit:3');
    expect(exitApp).toHaveBeenCalledTimes(1);
    expect(exitApp).toHaveBeenCalledWith(3, { cleanShutdownCompleted: true });
    expect(warnings.some((line) => line.includes('bounded forced cleanup'))).toBe(true);
    expect(infos.some((line) => line.includes('forced cleanup window'))).toBe(true);
    expect(lifecycle.getRuntime()).toBeUndefined();
    expect(lifecycle.getState().phase).toBe('stopped');
  });

  it('exits within a bounded force window even when cleanup and forceCleanup hang', async () => {
    const paths = makePaths(tempRoot());
    const warnings: string[] = [];
    const errors: string[] = [];
    const exitApp = vi.fn();
    const neverClosingServer: StartedServerHandle = {
      url: 'http://127.0.0.1:51237',
      port: 51237,
      close: () => new Promise<void>(() => undefined),
    };
    const forceCleanup = vi.fn(() => new Promise<void>(() => undefined));
    const lifecycle = new DesktopLifecycle({
      paths,
      createConfig: async () => fakeConfig(),
      startServer: async () => neverClosingServer,
      cancelDownloads: async () => undefined,
      hasActiveDownloads: () => true,
      forceCleanup,
      exitApp,
      shutdownTimeoutMs: 20,
      forceShutdownTimeoutMs: 30,
      logger: {
        warn: (message) => warnings.push(message),
        error: (message) => errors.push(message),
      },
    });
    await lifecycle.start();
    const startedAt = Date.now();
    await lifecycle.shutdown(4);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(forceCleanup).toHaveBeenCalledTimes(1);
    expect(exitApp).toHaveBeenCalledTimes(1);
    expect(exitApp).toHaveBeenCalledWith(4, { cleanShutdownCompleted: false });
    expect(warnings.some((line) => line.includes('graceful') && line.includes('forced cleanup'))).toBe(
      true,
    );
    expect(errors.some((line) => line.includes('forced cleanup did not finish'))).toBe(true);
    expect(lifecycle.getRuntime()).toBeUndefined();
    expect(lifecycle.getState().phase).toBe('stopped');
    expect(lifecycle.getState().error).toContain('强制退出');
  });

  it('passes cleanShutdownCompleted=false when forced cleanup window times out with pending steps', async () => {
    const paths = makePaths(tempRoot());
    const exitApp = vi.fn();
    const neverClosingServer: StartedServerHandle = {
      url: 'http://127.0.0.1:51238',
      port: 51238,
      close: () => new Promise<void>(() => undefined),
    };
    const forceCleanup = vi.fn(async () => undefined);
    const lifecycle = new DesktopLifecycle({
      paths,
      createConfig: async () => fakeConfig(),
      startServer: async () => neverClosingServer,
      cancelDownloads: async () => undefined,
      hasActiveDownloads: () => true,
      forceCleanup,
      exitApp,
      shutdownTimeoutMs: 20,
      forceShutdownTimeoutMs: 30,
      logger: {
        warn: () => undefined,
        info: () => undefined,
        error: () => undefined,
      },
    });
    await lifecycle.start();
    await lifecycle.shutdown(0);
    expect(forceCleanup).toHaveBeenCalledTimes(1);
    expect(exitApp).toHaveBeenCalledTimes(1);
    expect(exitApp).toHaveBeenCalledWith(0, { cleanShutdownCompleted: false });
  });

  it('reports cleanShutdownCompleted=false when started.close() rejects', async () => {
    const paths = makePaths(tempRoot());
    const exitApp = vi.fn();
    const warnings: string[] = [];
    const closeSpy = vi.fn(async () => {
      throw new Error('close failed');
    });
    const forceCleanup = vi.fn(async () => undefined);
    const lifecycle = new DesktopLifecycle({
      paths,
      createConfig: async () => fakeConfig(),
      startServer: async () => ({ ...fakeServer().handle, close: closeSpy }),
      hasActiveDownloads: () => false,
      forceCleanup,
      exitApp,
      shutdownTimeoutMs: 100,
      forceShutdownTimeoutMs: 100,
      logger: {
        warn: (message) => warnings.push(message),
        info: () => undefined,
        error: () => undefined,
      },
    });
    await lifecycle.start();
    await lifecycle.shutdown(0);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(forceCleanup).toHaveBeenCalledTimes(1);
    expect(exitApp).toHaveBeenCalledWith(0, { cleanShutdownCompleted: false });
    expect(warnings.some((line) => line.includes('closeControlPlane failed'))).toBe(true);
  });

  it('reports cleanShutdownCompleted=false when cancel timeout skips started.close()', async () => {
    const paths = makePaths(tempRoot());
    const exitApp = vi.fn();
    const closeSpy = vi.fn(async () => undefined);
    const forceCleanup = vi.fn(async () => undefined);
    const lifecycle = new DesktopLifecycle({
      paths,
      createConfig: async () => fakeConfig(),
      startServer: async () => ({ ...fakeServer().handle, close: closeSpy }),
      hasActiveDownloads: () => true,
      cancelDownloads: (options) =>
        new Promise<void>((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new Error('cancel aborted')), {
            once: true,
          });
        }),
      forceCleanup,
      exitApp,
      shutdownTimeoutMs: 25,
      forceShutdownTimeoutMs: 100,
      logger: {
        warn: () => undefined,
        info: () => undefined,
        error: () => undefined,
      },
    });
    await lifecycle.start();
    await lifecycle.shutdown(0);
    expect(closeSpy).not.toHaveBeenCalled();
    expect(forceCleanup).toHaveBeenCalledTimes(1);
    expect(exitApp).toHaveBeenCalledWith(0, { cleanShutdownCompleted: false });
  });

  it('rejects a start attempt once shutdown has begun', async () => {
    const paths = makePaths(tempRoot());
    const lifecycle = new DesktopLifecycle({
      paths,
      createConfig: async () => fakeConfig(),
      startServer: async () => fakeServer().handle,
      exitApp: () => undefined,
    });
    await lifecycle.shutdown(0);
    await expect(lifecycle.start()).rejects.toThrow(/shutting down/u);
  });
});
