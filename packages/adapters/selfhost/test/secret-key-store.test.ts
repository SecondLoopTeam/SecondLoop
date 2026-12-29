import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret } from '../src/credential-crypto.js';
import {
  DEFAULT_SECRET_KEY_FILENAME,
  importSecretKey,
  loadOrCreateSecretKey,
  validateRootSecret,
} from '../src/secret-key-store.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-key-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('root secret key store', () => {
  it('generates a 32-byte key on first run and persists it with 0600 permissions on POSIX', () => {
    const dir = tempDir();
    const first = loadOrCreateSecretKey({ dataDir: dir });
    expect(first.generated).toBe(true);
    expect(first.imported).toBe(false);
    expect(first.source).toBe('generated');
    expect(first.keyPath).toBe(join(dir, DEFAULT_SECRET_KEY_FILENAME));
    expect(first.secret).toMatch(/^[0-9a-f]{64}$/u);

    const onDisk = readFileSync(first.keyPath, 'utf8');
    expect(onDisk.trim()).toBe(first.secret);
    if (process.platform !== 'win32') {
      expect(statSync(first.keyPath).mode & 0o777).toBe(0o600);
    }
  });

  it('reuses the same key after a restart and decrypts ciphertext from the previous process', () => {
    const dir = tempDir();
    const first = loadOrCreateSecretKey({ dataDir: dir });
    const ciphertext = encryptSecret(first.secret, 'sk-live-provider-key');

    const restarted = loadOrCreateSecretKey({ dataDir: dir });
    expect(restarted.generated).toBe(false);
    expect(restarted.source).toBe('existing');
    expect(restarted.secret).toBe(first.secret);
    expect(decryptSecret(restarted.secret, ciphertext)).toBe('sk-live-provider-key');
  });

  it('imports a legacy root secret and keeps existing ciphertext decryptable', () => {
    const legacyRoot = '0123456789abcdef0123456789abcdef';
    const ciphertext = encryptSecret(legacyRoot, 'legacy-provider-secret');
    const dir = tempDir();

    const imported = importSecretKey({ dataDir: dir }, legacyRoot);
    expect(imported.imported).toBe(true);
    expect(imported.generated).toBe(false);
    expect(imported.source).toBe('imported');
    expect(imported.secret).toBe(legacyRoot);
    expect(decryptSecret(imported.secret, ciphertext)).toBe('legacy-provider-secret');

    const loaded = loadOrCreateSecretKey({ dataDir: dir });
    expect(loaded.source).toBe('existing');
    expect(loaded.secret).toBe(legacyRoot);
    expect(decryptSecret(loaded.secret, ciphertext)).toBe('legacy-provider-secret');
  });

  it('accepts arbitrary non-empty legacy secret strings, matching the existing env validation', () => {
    const dir = tempDir();
    const loaded = loadOrCreateSecretKey({ dataDir: dir, importKey: 'test-signing-key' });
    expect(loaded.secret).toBe('test-signing-key');
    expect(validateRootSecret('test-signing-key\n')).toBe('test-signing-key');
  });

  it('fails closed on empty, corrupt, multiline or invalid UTF-8 key files without overwriting them', () => {
    const emptyDir = tempDir();
    const emptyPath = join(emptyDir, DEFAULT_SECRET_KEY_FILENAME);
    writeFileSync(emptyPath, '');
    expect(() => loadOrCreateSecretKey({ dataDir: emptyDir })).toThrow(/empty/u);
    expect(readFileSync(emptyPath, 'utf8')).toBe('');

    const corruptDir = tempDir();
    const corruptPath = join(corruptDir, DEFAULT_SECRET_KEY_FILENAME);
    writeFileSync(corruptPath, Buffer.from([0xff, 0xfe, 0x00]));
    expect(() => loadOrCreateSecretKey({ dataDir: corruptDir })).toThrow(/corrupt|UTF-8/u);
    expect(readFileSync(corruptPath).equals(Buffer.from([0xff, 0xfe, 0x00]))).toBe(true);

    const multilineDir = tempDir();
    writeFileSync(join(multilineDir, DEFAULT_SECRET_KEY_FILENAME), 'first-line\nsecond-line\n');
    expect(() => loadOrCreateSecretKey({ dataDir: multilineDir })).toThrow(/control|multiple lines/u);

    expect(() =>
      loadOrCreateSecretKey({ dataDir: tempDir(), importKey: '   ' }),
    ).toThrow(/empty/u);
  });

  it('tightens a loose key file mode to 0600 on POSIX load', () => {
    if (process.platform === 'win32') return;
    const dir = tempDir();
    const result = loadOrCreateSecretKey({ dataDir: dir });
    chmodSync(result.keyPath, 0o644);
    expect(statSync(result.keyPath).mode & 0o777).toBe(0o644);

    const reloaded = loadOrCreateSecretKey({ dataDir: dir });
    expect(reloaded.secret).toBe(result.secret);
    expect(statSync(result.keyPath).mode & 0o777).toBe(0o600);
  });
});
