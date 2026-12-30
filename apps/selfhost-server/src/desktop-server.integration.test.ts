import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decryptSecret, encryptSecret } from '@secondloop/adapters-selfhost';
import { createDesktopConfig } from './desktop-config.js';
import { createDependencies } from './deps.js';
import type { ServerConfig } from './config.js';
import { startControlPlaneServer } from './main.js';
import { defaultSchedulerFactory } from './factories/scheduler.js';
import { defaultSandboxFactory } from './factories/sandbox.js';
import { defaultBrowserFactory } from './factories/browser.js';

vi.setConfig({ testTimeout: 120000 });

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function rawHttp(
  port: number,
  path: string,
  options: { headers?: Record<string, string> } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { Host: `127.0.0.1:${String(port)}`, ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function varyIncludesOrigin(headers: RawResponse['headers']): boolean {
  const raw = headers.vary;
  const value = Array.isArray(raw) ? raw.join(',') : (raw ?? '');
  return value
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .includes('origin');
}

describe('desktop control plane integration', () => {
  it('binds an unprobed loopback port, derives callback URLs, enforces Host/Origin and uses the scheduler seam', async () => {
    const dataDir = tempDir('desktop-it-');
    const webRoot = join(dataDir, 'web');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(
      join(webRoot, 'index.html'),
      '<html><head></head><body>desktop</body></html>',
    );
    writeFileSync(join(webRoot, 'asset.txt'), 'static-ok');

    const config = await createDesktopConfig({
      dataDir,
      storageRoot: join(dataDir, 'storage'),
      workdirRoot: join(dataDir, 'workdirs'),
      skillsRoot: join(dataDir, 'skills'),
      webRoot,
      port: 0,
    });
    expect(config.host).toBe('127.0.0.1');
    // No probe-then-release: port 0 stays 0 until the HTTP listener binds it.
    expect(config.port).toBe(0);
    expect(config.publicBaseUrl).toBe('http://127.0.0.1:0');
    expect(config.controlBaseUrl).toBe('http://127.0.0.1:0');

    const ciphertext = encryptSecret(config.signingSecret, 'persisted-provider-secret');
    const events: string[] = [];
    const factoryCalls: string[] = [];
    const started = await startControlPlaneServer({
      config,
      factories: {
        scheduler: (cfg, context) => {
          factoryCalls.push('scheduler');
          const runtime = defaultSchedulerFactory(cfg, context);
          return {
            ...runtime,
            mountRoutes: async (
              app: Parameters<typeof runtime.mountRoutes>[0],
              registration: Parameters<typeof runtime.mountRoutes>[1],
            ) => {
              events.push('scheduler:mountRoutes');
              await runtime.mountRoutes(app, registration);
            },
            start: async () => {
              events.push('scheduler:start');
              await runtime.start();
            },
            stop: async () => {
              events.push('scheduler:stop');
              await runtime.stop();
            },
          };
        },
        sandbox: (context) => {
          factoryCalls.push('sandbox');
          return defaultSandboxFactory(context);
        },
        browser: (context) => {
          factoryCalls.push('browser');
          return defaultBrowserFactory(context);
        },
      },
      extensions: {
        scheduler: {
          startup: [() => { events.push('scheduler:startup'); }],
          shutdown: [() => { events.push('scheduler:shutdown'); }],
          mountRoutes: [(app) => { app.get('/__ext/scheduler', (c) => c.text('scheduler-ok')); }],
        },
        sandbox: {
          startup: [() => { events.push('sandbox:startup'); }],
          shutdown: [() => { events.push('sandbox:shutdown'); }],
          mountRoutes: [(app) => { app.get('/__ext/sandbox', (c) => c.text('sandbox-ok')); }],
        },
        browser: {
          startup: [() => { events.push('browser:startup'); }],
          shutdown: [() => { events.push('browser:shutdown'); }],
          mountRoutes: [(app) => { app.get('/__ext/browser', (c) => c.text('browser-ok')); }],
        },
      },
    });

    try {
      expect(started.host).toBe('127.0.0.1');
      expect(started.port).toBeGreaterThan(0);
      expect(started.port).not.toBe(3099);
      // Callback/CORS URLs are derived from the actual bound listener address.
      expect(config.port).toBe(started.port);
      expect(config.publicBaseUrl).toBe(started.url);
      expect(config.controlBaseUrl).toBe(started.url);
      expect(config.desktop?.actualPort).toBe(started.port);
      expect(events).toEqual([
        'scheduler:mountRoutes',
        'scheduler:start',
        'scheduler:startup',
        'sandbox:startup',
        'browser:startup',
      ]);
      expect(factoryCalls).toEqual(['sandbox', 'browser', 'scheduler']);

      const health = await fetch(`${started.url}/healthz`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });

      for (const [path, expected] of [
        ['/__ext/scheduler', 'scheduler-ok'],
        ['/__ext/sandbox', 'sandbox-ok'],
        ['/__ext/browser', 'browser-ok'],
      ] as const) {
        const response = await fetch(`${started.url}${path}`);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(expected);
      }

      const ownOrigin = `http://127.0.0.1:${String(started.port)}`;
      const ownPreflight = await fetch(`${started.url}/api/models`, {
        method: 'OPTIONS',
        headers: {
          Origin: ownOrigin,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization',
        },
      });
      expect(ownPreflight.status).toBe(204);
      expect(ownPreflight.headers.get('access-control-allow-origin')).toBe(ownOrigin);
      expect(ownPreflight.headers.get('access-control-allow-credentials')).toBe('true');
      expect(varyIncludesOrigin({ vary: ownPreflight.headers.get('vary') ?? undefined })).toBe(true);

      const ownGet = await fetch(`${started.url}/api/models`, {
        headers: { Origin: ownOrigin, authorization: `Bearer ${config.signingSecret}` },
      });
      expect(ownGet.status).not.toBe(403);
      expect(ownGet.headers.get('access-control-allow-origin')).toBe(ownOrigin);
      expect(varyIncludesOrigin({ vary: ownGet.headers.get('vary') ?? undefined })).toBe(true);

      const noOrigin = await fetch(`${started.url}/api/models`, {
        headers: { authorization: `Bearer ${config.signingSecret}` },
      });
      expect(noOrigin.status).not.toBe(403);
      expect(noOrigin.headers.get('access-control-allow-origin')).toBeNull();
      expect(varyIncludesOrigin({ vary: noOrigin.headers.get('vary') ?? undefined })).toBe(true);

      for (const badOrigin of [
        'https://evil.example',
        `http://localhost:${String(started.port)}`,
        `http://[::1]:${String(started.port)}`,
        `http://127.0.0.1:${String(started.port + 1)}`,
        'null',
      ]) {
        const rejected = await fetch(`${started.url}/api/models`, {
          headers: { Origin: badOrigin },
        });
        expect(rejected.status).toBe(403);
        expect(rejected.headers.get('access-control-allow-origin')).toBeNull();
        expect(varyIncludesOrigin({ vary: rejected.headers.get('vary') ?? undefined })).toBe(true);
        expect(await rejected.json()).toEqual({ error: 'forbidden_origin' });
      }

      // DNS rebinding: a foreign Host must never receive HTML, injected token or API data.
      const evilHost = `evil.example:${String(started.port)}`;
      const spoofedShell = await rawHttp(started.port, '/', { headers: { Host: evilHost } });
      expect(spoofedShell.status).toBe(403);
      expect(varyIncludesOrigin(spoofedShell.headers)).toBe(true);
      expect(spoofedShell.body).not.toContain('<html');
      expect(spoofedShell.body).not.toContain('__SECONDLOOP_TOKEN__');
      expect(JSON.parse(spoofedShell.body)).toEqual({ error: 'forbidden_host' });

      const spoofedApi = await rawHttp(started.port, '/api/models', {
        headers: { Host: evilHost },
      });
      expect(spoofedApi.status).toBe(403);
      expect(varyIncludesOrigin(spoofedApi.headers)).toBe(true);
      expect(JSON.parse(spoofedApi.body)).toEqual({ error: 'forbidden_host' });

      // Valid Host still serves the SPA shell with the token for the operator origin, and
      // every loopback response (SPA, static, API) carries Vary: Origin.
      const shell = await rawHttp(started.port, '/');
      expect(shell.status).toBe(200);
      expect(shell.body).toContain('__SECONDLOOP_TOKEN__');
      expect(varyIncludesOrigin(shell.headers)).toBe(true);

      const ownOriginShell = await rawHttp(started.port, '/', {
        headers: { Origin: ownOrigin },
      });
      expect(ownOriginShell.status).toBe(200);
      expect(ownOriginShell.headers['access-control-allow-origin']).toBe(ownOrigin);
      expect(ownOriginShell.headers['access-control-allow-credentials']).toBe('true');
      expect(varyIncludesOrigin(ownOriginShell.headers)).toBe(true);

      const evilOriginShell = await rawHttp(started.port, '/', {
        headers: { Origin: 'https://evil.example' },
      });
      expect(evilOriginShell.status).toBe(403);
      expect(evilOriginShell.headers['access-control-allow-origin']).toBeUndefined();
      expect(varyIncludesOrigin(evilOriginShell.headers)).toBe(true);
      expect(JSON.parse(evilOriginShell.body)).toEqual({ error: 'forbidden_origin' });

      const normalAsset = await rawHttp(started.port, '/asset.txt');
      expect(normalAsset.status).toBe(200);
      expect(normalAsset.body).toBe('static-ok');
      expect(varyIncludesOrigin(normalAsset.headers)).toBe(true);

      const evilOriginAsset = await rawHttp(started.port, '/asset.txt', {
        headers: { Origin: 'https://evil.example' },
      });
      expect(evilOriginAsset.status).toBe(403);
      expect(evilOriginAsset.headers['access-control-allow-origin']).toBeUndefined();
      expect(varyIncludesOrigin(evilOriginAsset.headers)).toBe(true);
      expect(JSON.parse(evilOriginAsset.body)).toEqual({ error: 'forbidden_origin' });
    } finally {
      await started.close();
    }
    expect(events).toEqual([
      'scheduler:mountRoutes',
      'scheduler:start',
      'scheduler:startup',
      'sandbox:startup',
      'browser:startup',
      'browser:shutdown',
      'sandbox:shutdown',
      'scheduler:shutdown',
      'scheduler:stop',
    ]);

    const restarted = await createDesktopConfig({
      dataDir,
      storageRoot: join(dataDir, 'storage'),
      workdirRoot: join(dataDir, 'workdirs'),
      skillsRoot: join(dataDir, 'skills'),
      webRoot,
      port: 0,
    });
    expect(restarted.signingSecret).toBe(config.signingSecret);
    expect(decryptSecret(restarted.signingSecret, ciphertext)).toBe('persisted-provider-secret');
  });

  it('answers 503 immediately until all extension startup hooks complete', async () => {
    const dataDir = tempDir('desktop-ready-');
    const webRoot = join(dataDir, 'web');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(
      join(webRoot, 'index.html'),
      '<html><head></head><body>desktop</body></html>',
    );
    const config = await createDesktopConfig({ dataDir, webRoot, port: 0 });

    let releaseStartup!: () => void;
    const startupGate = new Promise<void>((resolveGate) => {
      releaseStartup = resolveGate;
    });
    let markEntered!: (port: number) => void;
    const entered = new Promise<number>((resolveEntered) => {
      markEntered = resolveEntered;
    });

    const startPromise = startControlPlaneServer({
      config,
      extensions: {
        scheduler: {
          startup: [
            async (context) => {
              markEntered(context.getPort());
              await startupGate;
            },
          ],
        },
      },
    });

    let started: Awaited<ReturnType<typeof startControlPlaneServer>> | undefined;
    try {
      const port = await entered;
      const duringRoot = await fetch(`http://127.0.0.1:${String(port)}/`);
      expect(duringRoot.status).toBe(503);
      expect(await duringRoot.json()).toEqual({ error: 'starting' });
      expect(duringRoot.headers.get('cache-control')).toBe('no-store');
      expect(varyIncludesOrigin({ vary: duringRoot.headers.get('vary') ?? undefined })).toBe(true);

      const duringHealth = await fetch(`http://127.0.0.1:${String(port)}/healthz`);
      expect(duringHealth.status).toBe(503);

      releaseStartup();
      started = await startPromise;
      expect(started.port).toBe(port);
      const afterHealth = await fetch(`${started.url}/healthz`);
      expect(afterHealth.status).toBe(200);
      const afterShell = await fetch(`${started.url}/`);
      expect(afterShell.status).toBe(200);
      expect(varyIncludesOrigin({ vary: afterShell.headers.get('vary') ?? undefined })).toBe(true);
    } catch (error) {
      releaseStartup();
      await startPromise.catch(() => undefined);
      throw error;
    } finally {
      if (started !== undefined) await started.close();
    }
  });

  it('starts non-desktop port 0 with pre-built deps (SECONDLOOP_PORT=0 regression)', async () => {
    const dataDir = tempDir('desktop-prebuilt-port0-');
    const webRoot = join(dataDir, 'web');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(join(webRoot, 'index.html'), '<html><body>desktop</body></html>');
    const config: ServerConfig = await createDesktopConfig({ dataDir, webRoot, port: 0 });
    const deps = await createDependencies(config);
    delete config.desktop;
    delete config.host;
    config.modules = undefined;

    let started: Awaited<ReturnType<typeof startControlPlaneServer>> | undefined;
    try {
      started = await startControlPlaneServer({ config, deps });
      expect(started.port).toBeGreaterThan(0);
      expect(config.port).toBe(started.port);
      expect(config.publicBaseUrl).toBe(`http://127.0.0.1:${String(started.port)}`);
      const health = await fetch(`http://127.0.0.1:${String(started.port)}/healthz`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true });
    } finally {
      if (started !== undefined) await started.close();
      else await deps.close();
    }
  });

  it('honors options.hostname in non-desktop mode and keeps desktop bind locked to loopback', async () => {
    const lockedDir = tempDir('desktop-host-locked-');
    const lockedConfig = await createDesktopConfig({ dataDir: lockedDir, port: 0 });
    await expect(
      startControlPlaneServer({ config: lockedConfig, hostname: '0.0.0.0' }),
    ).rejects.toThrow(/desktop mode must bind 127\.0\.0\.1/u);

    const dataDir = tempDir('desktop-host-override-');
    const webRoot = join(dataDir, 'web');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(join(webRoot, 'index.html'), '<html><body>desktop</body></html>');
    const config: ServerConfig = await createDesktopConfig({ dataDir, webRoot, port: 0 });
    const deps = await createDependencies(config);
    delete config.desktop;
    config.host = '0.0.0.0';
    config.modules = undefined;

    let started: Awaited<ReturnType<typeof startControlPlaneServer>> | undefined;
    try {
      started = await startControlPlaneServer({ config, deps, hostname: '127.0.0.1' });
      expect(started.host).toBe('127.0.0.1');
      expect(started.port).toBeGreaterThan(0);
      const health = await fetch(`${started.url}/healthz`);
      expect(health.status).toBe(200);
      // Effective listen hostname is loopback, so strict global Origin hardening is active
      // even though config.host was 0.0.0.0.
      const rejectedRoot = await rawHttp(started.port, '/', {
        headers: { Origin: 'https://evil.example' },
      });
      expect(rejectedRoot.status).toBe(403);
      expect(varyIncludesOrigin(rejectedRoot.headers)).toBe(true);
      expect(JSON.parse(rejectedRoot.body)).toEqual({ error: 'forbidden_origin' });
    } finally {
      if (started !== undefined) await started.close();
      else await deps.close();
    }
  });
  it('does not expose /api/desktop on a non-loopback server', async () => {
    const dataDir = tempDir('desktop-nonloopback-');
    const webRoot = join(dataDir, 'web');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(join(webRoot, 'index.html'), '<html><body>desktop</body></html>');
    const config: ServerConfig = await createDesktopConfig({ dataDir, webRoot, port: 0 });
    delete config.desktop;
    config.host = '0.0.0.0';
    config.port = 0;
    config.modules = undefined;
    const deps = await createDependencies(config);
    let started: Awaited<ReturnType<typeof startControlPlaneServer>> | undefined;
    try {
      started = await startControlPlaneServer({ config, deps });
      expect(started.port).toBeGreaterThan(0);
      const response = await rawHttp(started.port, '/api/desktop/browser/status', {
        headers: { Host: `127.0.0.1:${String(started.port)}` },
      });
      expect(response.status).toBe(404);
      expect(JSON.parse(response.body)).toEqual({ error: 'not_found' });
    } finally {
      if (started !== undefined) await started.close();
      else await deps.close();
    }
  });

});
