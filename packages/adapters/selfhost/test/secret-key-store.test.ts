import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret } from '../src/credential-crypto.js';
import {
  DEFAULT_SECRET_KEY_FILENAME,
  importSecretKey,
  loadOrCreateSecretKey,
  validateRootSecret,
} from '../src/secret-key-store.js';

const execFileAsync = promisify(execFile);
const KEY_STORE_MODULE_URL = new URL('../src/secret-key-store.ts', import.meta.url).href;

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
    expect(onDisk).toBe(first.secret);
    if (process.platform !== 'win32') {
      expect(statSync(first.keyPath).mode & 0o777).toBe(0o600);
    }
  });

  it('publishes exactly once under concurrent first-start and losers re-read the winner key', async () => {
    const dir = tempDir();
    const script = `
      const mod = await import(${JSON.stringify(KEY_STORE_MODULE_URL)});
      const result = mod.loadOrCreateSecretKey({ dataDir: ${JSON.stringify(dir)} });
      process.stdout.write(JSON.stringify({ secret: result.secret, source: result.source }));
    `;
    const outputs = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const { stdout } = await execFileAsync(
          process.execPath,
          ['--experimental-strip-types', '--input-type=module', '-e', script],
          { timeout: 30_000 },
        );
        return JSON.parse(stdout) as { secret: string; source: string };
      }),
    );
    const secrets = new Set(outputs.map((output) => output.secret));
    expect(secrets.size).toBe(1);
    const winner = [...secrets][0]!;
    expect(winner).toMatch(/^[0-9a-f]{64}$/u);
    expect(outputs.filter((output) => output.source === 'generated')).toHaveLength(1);
    expect(outputs.filter((output) => output.source === 'existing')).toHaveLength(5);
    expect(readFileSync(join(dir, DEFAULT_SECRET_KEY_FILENAME), 'utf8')).toBe(winner);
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

  it('accepts arbitrary non-empty legacy secret strings without silently trimming them', () => {
    const dir = tempDir();
    const loaded = loadOrCreateSecretKey({ dataDir: dir, importKey: 'test-signing-key' });
    expect(loaded.secret).toBe('test-signing-key');
    expect(validateRootSecret('test-signing-key')).toBe('test-signing-key');
    expect(() => validateRootSecret('test-signing-key\n')).toThrow(/newline/u);
    expect(() => validateRootSecret('\uFEFFtest-signing-key')).toThrow(/BOM/u);
  });

  it('refuses to overwrite an existing key on default import unless explicitly allowed', () => {
    const dir = tempDir();
    const first = loadOrCreateSecretKey({ dataDir: dir });
    expect(() => importSecretKey({ dataDir: dir }, 'different-root-secret')).toThrow(/already exists/u);
    expect(loadOrCreateSecretKey({ dataDir: dir }).secret).toBe(first.secret);

    const overwritten = importSecretKey(
      { dataDir: dir, allowOverwrite: true },
      'different-root-secret',
    );
    expect(overwritten.secret).toBe('different-root-secret');
    expect(loadOrCreateSecretKey({ dataDir: dir }).secret).toBe('different-root-secret');
  });

  it('fails closed on BOM/newline inputs on import and key files without altering them', () => {
    const importDir = tempDir();
    expect(() => loadOrCreateSecretKey({ dataDir: importDir, importKey: 'abc\n' })).toThrow(/newline/u);
    expect(() =>
      loadOrCreateSecretKey({ dataDir: importDir, importKey: '\uFEFFabc' }),
    ).toThrow(/BOM/u);
    expect(existsSync(join(importDir, DEFAULT_SECRET_KEY_FILENAME))).toBe(false);

    const newlineDir = tempDir();
    const newlinePath = join(newlineDir, DEFAULT_SECRET_KEY_FILENAME);
    writeFileSync(newlinePath, 'abc\n');
    expect(() => loadOrCreateSecretKey({ dataDir: newlineDir })).toThrow(/newline/u);
    expect(readFileSync(newlinePath, 'utf8')).toBe('abc\n');

    const bomDir = tempDir();
    const bomPath = join(bomDir, DEFAULT_SECRET_KEY_FILENAME);
    writeFileSync(bomPath, '\uFEFFabc');
    expect(() => loadOrCreateSecretKey({ dataDir: bomDir })).toThrow(/BOM/u);
    expect(readFileSync(bomPath, 'utf8')).toBe('\uFEFFabc');
  });

  it('refuses symlink targets without following, chmodding or overwriting them', () => {
    if (process.platform === 'win32') return;
    const dir = tempDir();
    const targetDir = tempDir();
    const targetPath = join(targetDir, 'target.key');
    writeFileSync(targetPath, 'target-secret');
    chmodSync(targetPath, 0o644);
    const keyPath = join(dir, DEFAULT_SECRET_KEY_FILENAME);
    symlinkSync(targetPath, keyPath);

    expect(() => loadOrCreateSecretKey({ dataDir: dir })).toThrow(/symbolic link|symlink/u);
    expect(() => importSecretKey({ dataDir: dir }, 'imported-secret')).toThrow(
      /symbolic link|symlink/u,
    );
    expect(() =>
      loadOrCreateSecretKey({ dataDir: dir, importKey: 'imported-secret', allowOverwrite: true }),
    ).toThrow(/symbolic link|symlink/u);
    expect(readFileSync(targetPath, 'utf8')).toBe('target-secret');
    expect(statSync(targetPath).mode & 0o777).toBe(0o644);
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
    expect(() => loadOrCreateSecretKey({ dataDir: multilineDir })).toThrow(/newline/u);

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
