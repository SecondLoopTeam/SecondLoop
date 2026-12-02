import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * HMAC helpers shared by the storage URLs, the callback POSTs and the sandbox proxy
 * token.
 *
 * `deriveSecret` is not decoration: the deployment has exactly one root secret, and
 * without purpose separation a signed upload URL would also verify as a callback
 * signature. Deriving a per-purpose subkey keeps the three trust domains apart while
 * still letting the operator rotate one value.
 */

export function hmacSha256Hex(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function hmacSha256Base64Url(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

/** Purpose-separated subkey of the deployment's root secret. */
export function deriveSecret(rootSecret: string, purpose: string): string {
  return hmacSha256Hex(rootSecret, `secondloop/selfhost/${purpose}/v1`);
}

/** Constant-time text comparison; lengths leak, contents do not. */
export function equalText(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
