import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decryptSecret, encryptSecret } from '@secondloop/adapters-selfhost';
import { createDesktopConfig } from './desktop-config.js';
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

describe('desktop control plane integration', () => {
  it('starts on 127.0.0.1 with an ephemeral port, enforces loopback CORS and supports restart key reuse', async () => {
    const dataDir = tempDir('desktop-it-');
    const webRoot = join(dataDir, 'web');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(join(webRoot, 'index.html'), '<html><head></head><body>desktop</body></html>');

    const config = await createDesktopConfig({
      dataDir,
      storageRoot: join(dataDir, 'storage'),
      workdirRoot: join(dataDir, 'workdirs'),
      skillsRoot: join(dataDir, 'skills'),
      webRoot,
      port: 0,
    });
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBeGreaterThan(0);
    expect(config.port).not.toBe(3099);
    // Force the OS-assigned path: CORS must validate against the actual bound port.
    config.port = 0;

    const ciphertext = encryptSecret(config.signingSecret, 'persisted-provider-secret');
    const events: string[] = [];
    const factoryCalls: string[] = [];
    const started = await startControlPlaneServer({
      config,
      factories: {
        scheduler: (cfg) => {
          factoryCalls.push('scheduler');
          return defaultSchedulerFactory(cfg);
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
      expect(events).toEqual(['scheduler:startup', 'sandbox:startup', 'browser:startup']);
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

      const evil = await fetch(`${started.url}/api/models`, {
        headers: { Origin: 'https://evil.example' },
      });
      expect(evil.status).toBe(403);
      expect(evil.headers.get('access-control-allow-origin')).toBeNull();
      expect(await evil.json()).toEqual({ error: 'forbidden_origin' });

      const wrongLoopbackPort = await fetch(`${started.url}/api/models`, {
        headers: { Origin: `http://127.0.0.1:${String(started.port + 1)}` },
      });
      expect(wrongLoopbackPort.status).toBe(403);

      const ownGet = await fetch(`${started.url}/api/models`, {
        headers: { Origin: ownOrigin, authorization: `Bearer ${config.signingSecret}` },
      });
      expect(ownGet.status).not.toBe(403);
      expect(ownGet.headers.get('access-control-allow-origin')).toBe(ownOrigin);

      const noOrigin = await fetch(`${started.url}/api/models`, {
        headers: { authorization: `Bearer ${config.signingSecret}` },
      });
      expect(noOrigin.status).not.toBe(403);
    } finally {
      await started.close();
    }
    expect(events).toEqual([
      'scheduler:startup',
      'sandbox:startup',
      'browser:startup',
      'browser:shutdown',
      'sandbox:shutdown',
      'scheduler:shutdown',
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
});
