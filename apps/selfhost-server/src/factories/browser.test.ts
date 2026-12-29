import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { defaultBrowserFactory } from './browser.js';

const ENV_KEYS = [
  'SECONDLOOP_DATABASE_URL',
  'SECONDLOOP_SIGNING_KEY',
  'SECONDLOOP_DATA_DIR',
  'SECONDLOOP_STORAGE_ROOT',
  'SECONDLOOP_HOST',
] as const;

const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  const dir = mkdtempSync(join(tmpdir(), 'browser-factory-'));
  dirs.push(dir);
  process.env.SECONDLOOP_DATABASE_URL = 'pglite:/tmp/unused';
  process.env['SECONDLOOP_SIGNING_KEY'] = 'test-signing-key';
  delete process.env.SECONDLOOP_DATA_DIR;
  process.env.SECONDLOOP_STORAGE_ROOT = join(dir, 'storage');
  delete process.env.SECONDLOOP_HOST;
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('defaultBrowserFactory', () => {
  it('constructs a local browser runtime from loadConfig() without desktop config', async () => {
    const config = loadConfig();
    expect(config.desktop).toBeUndefined();
    expect(config.dataDir).toBeTruthy();
    expect(config.browserDataDir).toBeTruthy();

    const provider = defaultBrowserFactory({
      config,
      db: {} as never,
      options: { signingSecret: 'config.signingSecret' },
    });
    expect(typeof provider.createSession).toBe('function');
    expect(typeof provider.reapOrphans).toBe('function');
    await provider.dispose();
  });

  it('keeps config.desktop undefined when SECONDLOOP_DATA_DIR is present and uses it for browser state', async () => {
    const dataDir = join(dirs[0]!, 'custom-data');
    process.env.SECONDLOOP_DATA_DIR = dataDir;

    const config = loadConfig();
    expect(config.desktop).toBeUndefined();
    expect(config.host).toBeUndefined();
    expect(config.dataDir).toBe(dataDir);
    expect(config.browserDataDir).toBe(dataDir);

    const provider = defaultBrowserFactory({
      config,
      db: {} as never,
      options: { signingSecret: 'config.signingSecret' },
    });
    expect(typeof provider.createSession).toBe('function');
    await provider.dispose();
  });
});
