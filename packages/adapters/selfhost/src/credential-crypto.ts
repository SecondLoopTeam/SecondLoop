import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { deriveSecret } from './signing.js';

/**
 * At-rest encryption for secrets — provider API keys today, browser login state tomorrow.
 *
 * The key that encrypts is derived from the deployment's root secret, purpose-separated so
 * a value encrypted here cannot be decrypted by anything else that shares the root. The
 * ciphertext is self-describing — `v1:<iv>:<ciphertext>:<authTag>` (or `v2-gz:...` when the
 * plaintext was gzip-compressed first), all base64url — so a future format change can be
 * recognised by prefix rather than guessed from the shape.
 *
 * AES-256-GCM, not AES-CBC: GCM authenticates, so a tampered row fails to decrypt instead
 * of yielding garbage that then gets sent upstream as an API key and surfaces as a 401 that
 * looks like the operator typed it wrong.
 *
 * Two independent blast radii are kept apart on purpose:
 * - `purpose` selects a distinct subkey, so a browser-state ciphertext can never be
 *   decrypted with the provider-credential key (or vice versa).
 * - `aad` (Additional Authenticated Data) is authenticated but not encrypted, which binds a
 *   row's ciphertext to the tenant it belongs to: copying a browser-profile blob onto another
 *   workspace's row makes the GCM tag fail, not silently decrypt into the wrong tenant.
 */

const IV_BYTES = 12;
const KEY_BYTES = 32;
/** Default decompression ceiling: 16 MiB, comfortably above any real login snapshot. */
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** Uncompressed, provider-credential-compatible version tag. */
const PLAIN_PREFIX = 'v1';
/** Gzip-compressed version tag (JSON login state compresses 3–5×). */
const GZIP_PREFIX = 'v2-gz';
/** The historical purpose; keeping it the default keeps provider-credential rows readable. */
const DEFAULT_PURPOSE = 'provider-credentials';

export interface SecretCryptoOptions {
  /** Purpose-separated subkey selector. Defaults to `provider-credentials`. */
  purpose?: string;
  /** Additional authenticated (not encrypted) data. Any change fails decryption. */
  aad?: string;
  /** gzip the plaintext before encrypting. Defaults to false. */
  compress?: boolean;
  /**
   * Ceiling on the decompressed size, in bytes.
   *
   * A few hundred bytes of gzip can expand into gigabytes, so a compressed row is a
   * decompression bomb unless the output is bounded. Defaults to 16 MiB.
   */
  maxOutputLength?: number;
}

function keyFor(rootSecret: string, purpose: string): Buffer {
  // `deriveSecret` returns hex; 64 hex characters are exactly the 32 bytes AES-256 needs.
  return Buffer.from(deriveSecret(rootSecret, purpose), 'hex').subarray(0, KEY_BYTES);
}

/**
 * Encrypt `plaintext` under a purpose-scoped subkey with optional gzip and AAD.
 *
 * The return value is `v1:<iv>:<ct>:<tag>` or `v2-gz:<iv>:<ct>:<tag>` (base64url segments).
 */
export function encryptWithOptions(
  rootSecret: string,
  plaintext: string,
  options: SecretCryptoOptions = {},
): string {
  const purpose = options.purpose ?? DEFAULT_PURPOSE;
  const compress = options.compress === true;
  const payload = compress
    ? gzipSync(Buffer.from(plaintext, 'utf8'))
    : Buffer.from(plaintext, 'utf8');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyFor(rootSecret, purpose), iv);
  if (options.aad !== undefined) cipher.setAAD(Buffer.from(options.aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    compress ? GZIP_PREFIX : PLAIN_PREFIX,
    iv.toString('base64url'),
    ciphertext.toString('base64url'),
    tag.toString('base64url'),
  ].join(':');
}

/**
 * Decrypt a value produced by {@link encryptWithOptions}.
 *
 * A malformed, tampered, wrong-purpose or wrong-AAD value throws rather than returning an
 * empty string: an empty key would be sent upstream and rejected as a 401, which reads as
 * "the operator's key is wrong" when the real fault is a corrupt row.
 */
export function decryptWithOptions(
  rootSecret: string,
  encoded: string,
  options: SecretCryptoOptions = {},
): string {
  const purpose = options.purpose ?? DEFAULT_PURPOSE;
  const parts = encoded.split(':');
  if (parts.length !== 4) {
    throw new Error('stored credential is not a recognised v1 ciphertext');
  }
  const [prefix, iv, ciphertext, tag] = parts as [string, string, string, string];
  let compressed: boolean;
  if (prefix === PLAIN_PREFIX) compressed = false;
  else if (prefix === GZIP_PREFIX) compressed = true;
  else throw new Error('stored credential is not a recognised v1 ciphertext');

  const decipher = createDecipheriv('aes-256-gcm', keyFor(rootSecret, purpose), Buffer.from(iv, 'base64url'));
  if (options.aad !== undefined) decipher.setAAD(Buffer.from(options.aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64url')),
    decipher.final(),
  ]);
  return (
    compressed
      ? gunzipSync(plain, { maxOutputLength: options.maxOutputLength ?? DEFAULT_MAX_OUTPUT_BYTES })
      : plain
  ).toString('utf8');
}

/** Backward-compatible provider-credential helpers (uncompressed `v1`, no AAD). */
export function encryptSecret(rootSecret: string, plaintext: string): string {
  return encryptWithOptions(rootSecret, plaintext, { purpose: DEFAULT_PURPOSE });
}

export function decryptSecret(rootSecret: string, encoded: string): string {
  return decryptWithOptions(rootSecret, encoded, { purpose: DEFAULT_PURPOSE });
}
