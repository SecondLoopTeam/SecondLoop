import { describe, expect, it } from 'vitest';
import {
  decryptSecret,
  decryptWithOptions,
  encryptSecret,
  encryptWithOptions,
} from '../src/credential-crypto.js';

/**
 * At-rest encryption of provider API keys.
 *
 * The key point of these tests is not that AES works — Node does that — but the three
 * properties the credential store relies on and nothing else asserts: a value survives a
 * round trip, a tampered ciphertext fails loudly instead of decrypting to garbage (which
 * would be sent upstream and read as an operator typo), and two encryptions of the same
 * plaintext differ (a fixed IV would leak that two roles share a key).
 */

describe('credential-crypto', () => {
  const ROOT = 'root-secret-for-tests';

  it('round-trips a key unchanged', () => {
    const plaintext = 'sk-proj-abc123:with/symbols+and=padding';
    expect(decryptSecret(ROOT, encryptSecret(ROOT, plaintext))).toBe(plaintext);
  });

  it('produces a fresh ciphertext for the same plaintext', () => {
    const a = encryptSecret(ROOT, 'same-key');
    const b = encryptSecret(ROOT, 'same-key');
    expect(a).not.toBe(b);
  });

  it('rejects a tampered ciphertext rather than returning garbage', () => {
    const encoded = encryptSecret(ROOT, 'original-key');
    const parts = encoded.split(':');
    // Flip one character of the ciphertext segment (index 2 in v1:iv:ct:tag).
    const ct = parts[2]!;
    const flipped = (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1);
    parts[2] = flipped;
    expect(() => decryptSecret(ROOT, parts.join(':'))).toThrow();
  });

  it('rejects a wrong root secret', () => {
    const encoded = encryptSecret(ROOT, 'secret');
    expect(() => decryptSecret('a-different-root', encoded)).toThrow();
  });

  it('rejects a value that is not a v1 ciphertext', () => {
    expect(() => decryptSecret(ROOT, 'not-a-ciphertext')).toThrow(/v1 ciphertext/u);
  });

  /**
   * A few hundred bytes of gzip expand into gigabytes. `gunzipSync` without a ceiling turned
   * a compressed row into a decompression bomb; the limit is what makes the row's own size cap
   * mean anything.
   */
  it('refuses a compressed plaintext that expands past the output ceiling', () => {
    const bomb = 'a'.repeat(4 * 1024 * 1024);
    const encoded = encryptWithOptions(ROOT, bomb, { purpose: 'test', compress: true });
    expect(() =>
      decryptWithOptions(ROOT, encoded, { purpose: 'test', maxOutputLength: 64 * 1024 }),
    ).toThrow();
    // The same value still round-trips under the default ceiling.
    expect(decryptWithOptions(ROOT, encoded, { purpose: 'test' })).toHaveLength(bomb.length);
  });
});
