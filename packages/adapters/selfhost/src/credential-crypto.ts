import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { deriveSecret } from './signing.js';

/**
 * At-rest encryption for provider API keys.
 *
 * The key that encrypts is derived from the deployment's root secret, purpose-separated so
 * a value encrypted here cannot be decrypted by anything else that shares the root. The
 * ciphertext is self-describing — `v1:<iv>:<ciphertext>:<authTag>`, all base64url — so a
 * future format change can be recognised by prefix rather than guessed from the shape.
 *
 * AES-256-GCM, not AES-CBC: GCM authenticates, so a tampered row fails to decrypt instead
 * of yielding garbage that then gets sent upstream as an API key and surfaces as a 401 that
 * looks like the operator typed it wrong.
 */

const VERSION = 'v1';
const IV_BYTES = 12;
const KEY_BYTES = 32;

function keyFor(rootSecret: string): Buffer {
  // `deriveSecret` returns hex; 64 hex characters are exactly the 32 bytes AES-256 needs.
  return Buffer.from(deriveSecret(rootSecret, 'provider-credentials'), 'hex').subarray(0, KEY_BYTES);
}

export function encryptSecret(rootSecret: string, plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyFor(rootSecret), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString('base64url'),
    ciphertext.toString('base64url'),
    tag.toString('base64url'),
  ].join(':');
}

/**
 * Decrypt a stored key.
 *
 * A malformed or tampered value throws rather than returning an empty string: an empty key
 * would be sent upstream and rejected as a 401, which reads as "the operator's key is
 * wrong" when the real fault is a corrupt row.
 */
export function decryptSecret(rootSecret: string, encoded: string): string {
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error('stored credential is not a recognised v1 ciphertext');
  }
  const [, iv, ciphertext, tag] = parts as [string, string, string, string];
  const decipher = createDecipheriv('aes-256-gcm', keyFor(rootSecret), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}
