import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    randomBytes: (size: number) => Buffer.alloc(size, 0xab),
  };
});

import {
  DEFAULT_SECRET_KEY_FILENAME,
  loadOrCreateSecretKey,
} from '../src/secret-key-store.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-key-ownership-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('root secret key temp-file ownership', () => {
  it('never unlinks a pre-existing temp path when exclusive open fails (EEXIST)', () => {
    const dir = tempDir();
    const keyPath = join(dir, DEFAULT_SECRET_KEY_FILENAME);
    const tempPath = `${keyPath}.${String(process.pid)}.${Buffer.alloc(6, 0xab).toString('hex')}.tmp`;
    writeFileSync(tempPath, 'owned-by-someone-else');

    let caught: unknown;
    try {
      loadOrCreateSecretKey({ dataDir: dir });
    } catch (error) {
      caught = error;
    }
    expect((caught as NodeJS.ErrnoException).code).toBe('EEXIST');
    expect(existsSync(tempPath)).toBe(true);
    expect(readFileSync(tempPath, 'utf8')).toBe('owned-by-someone-else');
    expect(existsSync(keyPath)).toBe(false);
  });
});
