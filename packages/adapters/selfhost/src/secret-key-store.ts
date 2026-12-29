import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Root secret persistence for the desktop (no-.env) deployment.
 *
 * The encryption helpers in `credential-crypto.ts` derive purpose-scoped AES-256-GCM subkeys
 * from the deployment's root secret through `deriveSecret(rootSecret, purpose)`. That format
 * is an arbitrary non-empty single-line UTF-8 string, so a generated 32-byte CSPRNG value
 * hex-encoded to 64 characters is byte-for-byte interoperable with an existing legacy root
 * secret: ciphertext written before the desktop migration decrypts with the imported root and
 * vice versa.
 *
 * The key file is `0600` on POSIX (tightened/verified on an opened regular-file descriptor,
 * never through a symlink path) and published without ever overwriting an existing file:
 * generation first writes a private temp file and publishes it with an exclusive hard link;
 * a concurrent double-start loser re-reads the winner's key. Explicit import refuses to
 * replace an existing key unless `allowOverwrite` is requested.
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
   * Explicit legacy root secret to import. By default the import fails closed if the key file
   * already exists; set `allowOverwrite` to intentionally replace it.
   */
  importKey?: string;
  /** Explicitly allow an import to replace an existing regular key file. */
  allowOverwrite?: boolean;
}

export interface RootSecretResult {
  /** Root secret compatible with the legacy root-secret env value / `deriveSecret`. */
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

function symlinkError(keyPath: string): Error {
  return new Error(`secret key path must not be a symbolic link: ${keyPath}`);
}

function notRegularFileError(keyPath: string): Error {
  return new Error(`secret key path is not a regular file: ${keyPath}`);
}

/**
 * Validate a root secret strictly. Existing crypto helpers accept any non-empty string, but a
 * persisted/imported secret must not silently change through trimming: BOM and CR/LF are
 * rejected explicitly rather than stripped or treated as an editor artifact. Control
 * characters, empty values and absurdly large inputs fail closed with a clear source label.
 */
export function validateRootSecret(raw: string, source = 'root secret'): string {
  if (typeof raw !== 'string') {
    throw new Error(`${source} must be a string`);
  }
  const value = raw;
  if (value.includes('\uFEFF')) {
    throw new Error(`${source} must not contain a UTF-8 BOM`);
  }
  if (value.includes('\n') || value.includes('\r')) {
    throw new Error(`${source} must not contain newline characters`);
  }
  if (value.length === 0 || value.trim().length === 0) {
    throw new Error(`${source} is empty`);
  }
  if (value.length > MAX_SECRET_KEY_LENGTH) {
    throw new Error(`${source} is too long (${value.length} > ${MAX_SECRET_KEY_LENGTH})`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`${source} contains control characters`);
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
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw new Error(`secret key file is corrupted (invalid UTF-8): ${keyPath}`, { cause: error });
  }
}

/**
 * Reject symlinks (and non-regular files) without following them. This is checked before any
 * operation and repeated on the opened descriptor where the platform can enforce `O_NOFOLLOW`.
 */
function assertNotSymlink(keyPath: string): void {
  let stat;
  try {
    stat = lstatSync(keyPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink()) throw symlinkError(keyPath);
  if (!stat.isFile()) throw notRegularFileError(keyPath);
}

function openSecretReadFd(keyPath: string): number {
  assertNotSymlink(keyPath);
  const noFollow =
    isPosix() ? ((constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0) : 0;
  let fd: number;
  try {
    fd = openSync(keyPath, constants.O_RDONLY | noFollow);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw error;
    if (code === 'ELOOP') throw symlinkError(keyPath);
    throw new Error(
      `unable to read secret key file: ${keyPath} (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw notRegularFileError(keyPath);
    if (isPosix()) {
      // Self-heal a loose mode only after lstat rejected symlinks, open used O_NOFOLLOW, and
      // fstat confirmed this descriptor is a regular file. fchmod operates on that verified
      // descriptor, so a path swap cannot redirect the chmod to a different target.
      fchmodSync(fd, 0o600);
      const mode = fstatSync(fd).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        throw new Error(
          `secret key file permissions are too open (${mode.toString(8)}): ${keyPath}`,
        );
      }
    }
    return fd;
  } catch (error) {
    try {
      closeSync(fd);
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        'failed to validate secret key file descriptor and close it',
      );
    }
    throw error;
  }
}

function readSecretFile(keyPath: string): string {
  const fd = openSecretReadFd(keyPath);
  try {
    const bytes = readFileSync(fd);
    const decoded = decodeUtf8Strict(bytes, keyPath);
    return validateRootSecret(decoded, `secret key file ${keyPath}`);
  } finally {
    closeSync(fd);
  }
}

function verifyPublishedPermissions(keyPath: string): void {
  const stat = lstatSync(keyPath);
  if (stat.isSymbolicLink()) throw symlinkError(keyPath);
  if (!stat.isFile()) throw notRegularFileError(keyPath);
  if (isPosix() && (stat.mode & 0o777) !== 0o600) {
    throw new Error(
      `secret key file permissions are not 0600 (${(stat.mode & 0o777).toString(8)}): ${keyPath}`,
    );
  }
}

/**
 * Write the exact secret (no trailing newline) into a private temp file in the destination
 * directory with mode 0600 from creation. Returns the temp path; caller publishes/unlinks it.
 */
function createTempSecretFile(keyPath: string, secret: string): string {
  mkdirSync(dirname(keyPath), { recursive: true });
  const tempPath = `${keyPath}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`;
  let fd: number | undefined;
  let ownsTempFile = false;
  try {
    fd = openSync(tempPath, 'wx', 0o600);
    // Only after this exclusive create succeeded do we own `tempPath` and may remove it on
    // failure. If openSync itself fails (EEXIST/EACCES/...), the path belongs to someone else
    // or never existed, so it must never be unlinked.
    ownsTempFile = true;
    writeFileSync(fd, secret, 'utf8');
    fsyncSync(fd);
    if (isPosix()) fchmodSync(fd, 0o600);
    closeSync(fd);
    fd = undefined;
    const stat = lstatSync(tempPath);
    if (!stat.isFile() || (isPosix() && (stat.mode & 0o777) !== 0o600)) {
      throw new Error(`temporary secret key file has unsafe type or permissions: ${tempPath}`);
    }
    return tempPath;
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (closeError) {
        cleanupErrors.push(closeError);
      }
    }
    if (ownsTempFile) {
      try {
        removeOwnedTempFile(tempPath);
      } catch (unlinkError) {
        cleanupErrors.push(unlinkError);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        `failed to create temporary secret key file and clean up: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    throw error;
  }
}

/** Remove a temp path this process exclusively created; only ENOENT is ignored. */
function removeOwnedTempFile(tempPath: string): void {
  try {
    unlinkSync(tempPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

/** Publish a temp file only if `keyPath` does not exist yet (`link` is exclusive). */
function writeSecretExclusive(keyPath: string, secret: string): 'created' | 'exists' {
  const tempPath = createTempSecretFile(keyPath, secret);
  try {
    try {
      linkSync(tempPath, keyPath);
      return 'created';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return 'exists';
      throw new Error(
        `unable to publish secret key file: ${keyPath} (${error instanceof Error ? error.message : String(error)})`,
        { cause: error },
      );
    }
  } finally {
    removeOwnedTempFile(tempPath);
  }
}

/** Atomically replace an existing regular key file after the symlink guard passed. */
function writeSecretOverwrite(keyPath: string, secret: string): void {
  assertNotSymlink(keyPath);
  const tempPath = createTempSecretFile(keyPath, secret);
  try {
    renameSync(tempPath, keyPath);
  } finally {
    removeOwnedTempFile(tempPath);
  }
  verifyPublishedPermissions(keyPath);
}

function targetState(keyPath: string): 'missing' | 'regular' {
  let stat;
  try {
    stat = lstatSync(keyPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
  if (stat.isSymbolicLink()) throw symlinkError(keyPath);
  if (!stat.isFile()) throw notRegularFileError(keyPath);
  return 'regular';
}

function generateSecret(): string {
  return randomBytes(GENERATED_SECRET_KEY_BYTES).toString('hex');
}

function existingResult(keyPath: string, source: 'existing' | 'imported'): RootSecretResult {
  const secret = readSecretFile(keyPath);
  return {
    secret,
    keyPath,
    source,
    generated: false,
    imported: source === 'imported',
  };
}

/**
 * Load the persisted root secret, generating it on first run or importing an explicit legacy
 * value when `importKey` is supplied.
 */
export function loadOrCreateSecretKey(options: LoadRootSecretOptions): RootSecretResult {
  const keyPath = resolveSecretKeyPath(options);
  if (options.importKey !== undefined) {
    const imported = validateRootSecret(options.importKey, 'imported root secret');
    let state = targetState(keyPath);
    if (state === 'regular' && options.allowOverwrite !== true) {
      throw new Error(
        `secret key file already exists at ${keyPath}; refusing to overwrite without allowOverwrite`,
      );
    }
    if (state === 'regular') {
      writeSecretOverwrite(keyPath, imported);
    } else {
      const published = writeSecretExclusive(keyPath, imported);
      if (published === 'exists') {
        state = targetState(keyPath);
        if (state !== 'regular' || options.allowOverwrite !== true) {
          throw new Error(
            `secret key file already exists at ${keyPath}; refusing to overwrite without allowOverwrite`,
          );
        }
        writeSecretOverwrite(keyPath, imported);
      } else {
        verifyPublishedPermissions(keyPath);
      }
    }
    return { secret: imported, keyPath, source: 'imported', generated: false, imported: true };
  }

  try {
    return existingResult(keyPath, 'existing');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const generated = generateSecret();
  const published = writeSecretExclusive(keyPath, generated);
  if (published === 'created') {
    verifyPublishedPermissions(keyPath);
    return { secret: generated, keyPath, source: 'generated', generated: true, imported: false };
  }
  // Another process won the first-start race. Read the winner's file through the same
  // symlink/permission/encoding checks and return the same root secret.
  return existingResult(keyPath, 'existing');
}

/** Explicitly import an existing root secret into `<dataDir>/secret.key`. */
export function importSecretKey(
  options: RootSecretLocationOptions & { allowOverwrite?: boolean },
  secret: string,
): RootSecretResult {
  return loadOrCreateSecretKey({
    ...options,
    importKey: secret,
    ...(options.allowOverwrite === undefined ? {} : { allowOverwrite: options.allowOverwrite }),
  });
}

/** Test/diagnostic helper: read without generating (missing -> null, corrupt -> throws). */
export function readSecretKey(
  options: RootSecretLocationOptions,
): RootSecretResult | null {
  const keyPath = resolveSecretKeyPath(options);
  try {
    return existingResult(keyPath, 'existing');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
