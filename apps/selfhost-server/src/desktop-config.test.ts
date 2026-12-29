import { describe, expect, it } from 'vitest';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDesktopConfig } from './desktop-config.js';
import { loadConfig } from './config.js';
import { isLoopbackBindHost, isLoopbackOriginAllowed } from './main.js';
import { decryptSecret, encryptSecret } from '@secondloop/adapters-selfhost';

const ENV_KEYS = [
  'SECONDLOOP_DATABASE_URL',
  'SECONDLOOP_SIGNING_KEY',
  'SECONDLOOP_EVENT_KEY',
  'SECONDLOOP_PORT',
  'SECONDLOOP_STORAGE_ROOT',
  'SECONDLOOP_WORKDIR_ROOT',
  'SECONDLOOP_SKILLS_ROOT',
  'SECONDLOOP_WEB_ROOT',
  'SECONDLOOP_SANDBOX_IMAGE',
  'SECONDLOOP_BROWSER_IMAGE',
  'SECONDLOOP_BROWSER_NETWORK',
  'SECONDLOOP_BROWSER_MAX_CONCURRENCY',
  'SECONDLOOP_LLM_BASE_URL',
  'SECONDLOOP_LLM_API_KEY',
  'SECONDLOOP_LLM_MODEL',
  'SECONDLOOP_IMAGE_MODEL',
] as const;

function withEnv(
  values: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => void,
): void {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    const next = values[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  try {
    fn();
  } finally {
    for (const key of ENV_KEYS) {
      const previous = saved.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
}

describe('desktop config', () => {
  it('keeps the existing Docker loadConfig() shape and defaults unchanged', () => {
    withEnv(
      {
        SECONDLOOP_DATABASE_URL: 'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop',
        'SECONDLOOP_SIGNING_KEY': 'test-signing-key',
        SECONDLOOP_EVENT_KEY: 'test-event-key',
      },
      () => {
        const config = loadConfig();
        expect(config.databaseUrl).toBe(
          'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop',
        );
        expect(config.port).toBe(3000);
        expect(config.signingSecret).toBe('test-signing-key');
        expect(config.inngest.eventKey).toBe('test-event-key');
        expect(config.desktop).toBeUndefined();
        expect(config.modules).toBeUndefined();
        expect(config.host).toBeUndefined();
      },
    );
  });

  it('builds explicit desktop paths, locks loopback, keeps port 0 unprobed and ignores ambient env', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'desktop-config-'));
    const storageRoot = join(dataDir, 'explicit-storage');
    const workdirRoot = join(dataDir, 'explicit-work');
    const skillsRoot = join(dataDir, 'explicit-skills');
    const webRoot = join(dataDir, 'explicit-web');

    const config = await withEnvAsync(
      {
        SECONDLOOP_DATABASE_URL: 'postgres://ambient.invalid/ambient',
        SECONDLOOP_PORT: '9999',
        SECONDLOOP_STORAGE_ROOT: '/ambient/storage',
        SECONDLOOP_WORKDIR_ROOT: '/ambient/work',
        SECONDLOOP_SKILLS_ROOT: '/ambient/skills',
        SECONDLOOP_WEB_ROOT: '/ambient/web',
        'SECONDLOOP_SIGNING_KEY': 'ambient-secret',
        SECONDLOOP_SANDBOX_IMAGE: 'ambient/sandbox:tag',
        SECONDLOOP_BROWSER_IMAGE: 'ambient/browser:tag',
        SECONDLOOP_BROWSER_MAX_CONCURRENCY: '7',
      },
      () =>
        createDesktopConfig({
          dataDir,
          storageRoot,
          workdirRoot,
          skillsRoot,
          webRoot,
          port: 0,
        }),
    );

    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(0);
    expect(config.port).not.toBe(3099);
    expect(config.port).not.toBe(9999);
    expect(config.storageRoot).toBe(storageRoot);
    expect(config.workdirRoot).toBe(workdirRoot);
    expect(config.skillsRoot).toBe(skillsRoot);
    expect(config.webRoot).toBe(webRoot);
    expect(config.databaseUrl).toBe(`pglite:${join(dataDir, 'database')}`);
    expect(config.signingSecret).not.toBe('ambient-secret');
    expect(config.signingSecret).toMatch(/^[0-9a-f]{64}$/u);
    expect(config.sandboxImage).toContain('sandbox:dev');
    expect(config.browserImage).toContain('browser-image:dev');
    expect(config.browserMaxConcurrency).toBe(2);
    expect(config.publicBaseUrl).toBe('http://127.0.0.1:0');
    expect(config.controlBaseUrl).toBe('http://127.0.0.1:0');
    expect(config.inngest.serveUrl).toBe('http://127.0.0.1:0/inngest');
    expect(config.desktop?.autoMigrate).toBe(true);
    expect(config.desktop?.migrationsDir).toBeUndefined();
    expect(config.modules?.scheduler?.adapter).toBe('inngest');
    expect(config.modules?.sandbox?.adapter).toBe('local-process');
    expect(config.modules?.browser?.adapter).toBe('docker');
    if (process.platform !== 'win32') {
      expect(statSync(config.desktop!.secretKeyPath).mode & 0o777).toBe(0o600);
    }
  });

  it('imports an explicit legacy root secret and reuses it across restarts', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'desktop-config-secret-'));
    const legacy = '0123456789abcdef0123456789abcdef';
    const ciphertext = encryptSecret(legacy, 'desktop-provider-key');

    const first = await createDesktopConfig({ dataDir, importSecretKey: legacy, port: 0 });
    expect(first.signingSecret).toBe(legacy);
    expect(decryptSecret(first.signingSecret, ciphertext)).toBe('desktop-provider-key');

    const restarted = await createDesktopConfig({ dataDir, port: 0 });
    expect(restarted.signingSecret).toBe(legacy);
    expect(decryptSecret(restarted.signingSecret, ciphertext)).toBe('desktop-provider-key');
  });

  it('passes through an explicit migrationsDir for bundled desktop installs', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'desktop-config-migrations-'));
    const migrationsDir = join(dataDir, 'explicit-migrations');
    const config = await createDesktopConfig({ dataDir, migrationsDir, port: 0 });
    expect(config.desktop?.migrationsDir).toBe(migrationsDir);
  });

  it('rejects a non-loopback host rather than exposing the desktop server', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'desktop-config-host-'));
    await expect(
      createDesktopConfig({ dataDir, host: '0.0.0.0' as unknown as '127.0.0.1' }),
    ).rejects.toThrow(/must bind 127\.0\.0\.1/u);
  });

  it('allows only the actual loopback port and rejects arbitrary origins', () => {
    expect(isLoopbackBindHost('127.0.0.1')).toBe(true);
    expect(isLoopbackBindHost('::1')).toBe(true);
    expect(isLoopbackBindHost('0.0.0.0')).toBe(false);
    expect(isLoopbackOriginAllowed('http://127.0.0.1:41234', 41234)).toBe(true);
    expect(isLoopbackOriginAllowed('http://localhost:41234', 41234)).toBe(false);
    expect(isLoopbackOriginAllowed('http://[::1]:41234', 41234)).toBe(false);
    expect(isLoopbackOriginAllowed('http://127.0.0.1:41235', 41234)).toBe(false);
    expect(isLoopbackOriginAllowed('http://127.0.0.1', 80)).toBe(false);
    expect(isLoopbackOriginAllowed('https://127.0.0.1:41234', 41234)).toBe(false);
    expect(isLoopbackOriginAllowed('null', 41234)).toBe(false);
    expect(isLoopbackOriginAllowed('https://evil.example', 41234)).toBe(false);
  });
});

async function withEnvAsync<T>(
  values: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    const next = values[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  try {
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      const previous = saved.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
}
