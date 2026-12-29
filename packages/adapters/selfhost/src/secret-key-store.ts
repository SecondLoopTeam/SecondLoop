import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Root secret persistence for the desktop (no-.env) deployment.
 *
 * The encryption helpers in `credential-crypto.ts` derive purpose-scoped AES-256-GCM subkeys
 * from the deployment's root secret through `deriveSecret(rootSecret, purpose)`. That format
 * is an arbitrary non-empty UTF-8 string, so a generated 32-byte CSPRNG value hex-encoded to
 * 64 characters is byte-for-byte interoperable with an existing
 * `SECONDLOOP_SECRET_KEY` / signing-key value: ciphertext written before the desktop
 * migration decrypts with the imported root and vice versa.
 *
 * The key file is `0600` on POSIX (tightened/verified on every load) and written atomically so
 * a crash can never leave a half-written key that silently encrypts future secrets under a
 * different root.
 */

export const DEFAULT_SECRET_KEY_FILENAME = 'secret.key';
/** Generated root secret bytes (32 bytes => 64 hex characters). */
export const GENERATED_SECRET_KEY_BYTES = 32;
const MAX_SECRET_KEY_LENGTH = 4096;

export interface RootSecretLocationOptions {
  /** Data directory holding the persistent key file. */
  dataDir: string;
  /** Override the file name (defaults to `secret.key`). */
  fileName?: string;
}

export interface LoadRootSecretOptions extends RootSecretLocationOptions {
  /**
   * Explicit legacy root secret to import. When present it is validated and atomically
   * written to the key file (explicit import wins over an existing file).
   */
  importKey?: string;
}

export interface RootSecretResult {
  /** Root secret compatible with `SECONDLOOP_SECRET_KEY` / `deriveSecret`. */
  secret: string;
  /** Absolute or caller-relative path of the persisted key file. */
  keyPath: string;
  /** Where this process obtained the secret from. */
  source: 'existing' | 'generated' | 'imported';
  /** True when this call generated the secret. */
  generated: boolean;
  /** True when this call imported the secret from an explicit legacy value. */
  imported: boolean;
}

function isPosix(): boolean {
  return process.platform !== 'win32';
}

/**
 * Validate a root secret without constraining it beyond what the existing encryption helper
 * accepts (any non-empty single-line UTF-8 string). Trailing CR/LF is tolerated because a key
 * file written by an editor often ends with a newline; embedded control characters, invalid
 * UTF-8, empty values and absurdly large inputs fail closed with a clear source label.
 */
export function validateRootSecret(raw: string, source = 'root secret'): string {
  if (typeof raw !== 'string') {
    throw new Error(`${source} must be a string`);
  }
  const value = raw.replace(/\r?\n$/u, '');
  if (value.length === 0 || value.trim().length === 0) {
    throw new Error(`${source} is empty`);
  }
  if (value.length > MAX_SECRET_KEY_LENGTH) {
    throw new Error(`${source} is too long (${value.length} > ${MAX_SECRET_KEY_LENGTH})`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`${source} contains control characters or multiple lines`);
  }
  return value;
}

export function resolveSecretKeyPath(options: RootSecretLocationOptions): string {
  const fileName = options.fileName ?? DEFAULT_SECRET_KEY_FILENAME;
  if (fileName === '' || fileName.includes('/') || fileName.includes('\\')) {
    throw new Error(`invalid secret key file name ${JSON.stringify(fileName)}`);
  }
  return join(options.dataDir, fileName);
}

function decodeUtf8Strict(bytes: Buffer, keyPath: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Error(`secret key file is corrupted (invalid UTF-8): ${keyPath}`, { cause: error });
  }
}

function assertSafePermissions(keyPath: string): void {
  if (!isPosix()) return;
  // Tighten a loose mode before verifying; a file left world-readable by an editor/copy is
  // repaired rather than allowed to stay exposed. If it still has group/other bits, fail closed.
  chmodSync(keyPath, 0o600);
  const mode = statSync(keyPath).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(
      `secret key file permissions are too open (${mode.toString(8)}): ${keyPath}`,
    );
  }
}

function writeSecretAtomically(keyPath: string, secret: string): void {
  mkdirSync(dirname(keyPath), { recursive: true });
  const tempPath = `${keyPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, 'wx', 0o600);
    writeFileSync(fd, `${secret}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (isPosix()) chmodSync(tempPath, 0o600);
    renameSync(tempPath, keyPath);
    if (isPosix()) chmodSync(keyPath, 0o600);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // best effort
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // temp may not exist
    }
    throw error;
  }
}

function readSecretFile(keyPath: string): string {
  let bytes: Buffer;
  try {
    bytes = readFileSync(keyPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw error;
    throw new Error(
      `unable to read secret key file: ${keyPath} (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
  const decoded = decodeUtf8Strict(bytes, keyPath);
  return validateRootSecret(decoded, `secret key file ${keyPath}`);
}

function generateSecret(): string {
  return randomBytes(GENERATED_SECRET_KEY_BYTES).toString('hex');
}

/**
 * Load the persisted root secret, generating it on first run or importing an explicit old
 * value when `importKey` is supplied.
 */
export function loadOrCreateSecretKey(options: LoadRootSecretOptions): RootSecretResult {
  const keyPath = resolveSecretKeyPath(options);
  if (options.importKey !== undefined) {
    const imported = validateRootSecret(options.importKey, 'imported root secret');
    writeSecretAtomically(keyPath, imported);
    return { secret: imported, keyPath, source: 'imported', generated: false, imported: true };
  }
  try {
    const existing = readSecretFile(keyPath);
    assertSafePermissions(keyPath);
    return { secret: existing, keyPath, source: 'existing', generated: false, imported: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const generated = generateSecret();
  writeSecretAtomically(keyPath, generated);
  assertSafePermissions(keyPath);
  return { secret: generated, keyPath, source: 'generated', generated: true, imported: false };
}

/** Explicitly import an existing root secret into `<dataDir>/secret.key`. */
export function importSecretKey(
  options: RootSecretLocationOptions,
  secret: string,
): RootSecretResult {
  return loadOrCreateSecretKey({ ...options, importKey: secret });
}

/** Test/diagnostic helper: read without generating (missing -> null, corrupt -> throws). */
export function readSecretKey(
  options: RootSecretLocationOptions,
): RootSecretResult | null {
  const keyPath = resolveSecretKeyPath(options);
  try {
    const secret = readSecretFile(keyPath);
    assertSafePermissions(keyPath);
    return { secret, keyPath, source: 'existing', generated: false, imported: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
