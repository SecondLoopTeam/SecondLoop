import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDependencies } from './deps.js';
import { createDesktopConfig } from './desktop-config.js';

const createDatabaseRuntimeMock = vi.hoisted(() => vi.fn());

vi.mock('@secondloop/adapters-selfhost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@secondloop/adapters-selfhost')>();
  return {
    ...actual,
    createDatabaseRuntime: (...args: Parameters<typeof actual.createDatabaseRuntime>) =>
      createDatabaseRuntimeMock(...args),
  };
});

vi.setConfig({ testTimeout: 120000 });

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

let closeCalls = 0;

beforeEach(async () => {
  closeCalls = 0;
  const actual = await vi.importActual<typeof import('@secondloop/adapters-selfhost')>(
    '@secondloop/adapters-selfhost',
  );
  createDatabaseRuntimeMock.mockReset();
  createDatabaseRuntimeMock.mockImplementation(
    async (...args: Parameters<typeof actual.createDatabaseRuntime>) => {
      const runtime = await actual.createDatabaseRuntime(...args);
      const originalClose = runtime.close.bind(runtime);
      return {
        ...runtime,
        close: async () => {
          closeCalls += 1;
          await originalClose();
        },
      };
    },
  );
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('dependency lifecycle cleanup', () => {
  it('closes the database when a factory throws during createDependencies', async () => {
    const dataDir = tempDir('deps-factory-fail-');
    const config = await createDesktopConfig({ dataDir, port: 0 });
    await expect(
      createDependencies(config, {
        sandbox: () => {
          throw new Error('sandbox factory boom');
        },
      }),
    ).rejects.toThrow(/sandbox factory boom/u);
    expect(closeCalls).toBe(1);
  });

  it('continues cleanup and closes the database when one resource cleanup throws', async () => {
    const dataDir = tempDir('deps-cleanup-fail-');
    const config = await createDesktopConfig({ dataDir, port: 0 });
    const deps = await createDependencies(config);

    let sandboxCleanupCalled = false;
    const originalSandboxCleanup = deps.sandbox.cleanup.bind(deps.sandbox);
    deps.sandbox.cleanup = async () => {
      sandboxCleanupCalled = true;
      await originalSandboxCleanup();
    };
    if (deps.browserProvider === undefined) throw new Error('browserProvider missing');
    deps.browserProvider.dispose = async () => {
      throw new Error('dispose boom');
    };

    await expect(deps.close()).rejects.toThrow(/dependency cleanup failed/u);
    expect(sandboxCleanupCalled).toBe(true);
    expect(closeCalls).toBe(1);
  });
});
