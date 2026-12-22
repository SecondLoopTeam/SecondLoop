import {
  formatSessionTemplate,
  rendezvousPick,
  stickyKeyMaterial,
  type StickyKeyDeriver,
  type StickyKeyMaterialParams,
} from '@secondloop/core';
import { deriveSecret, hmacSha256Hex } from './signing.js';

/**
 * Deterministic proxy sticky-session derivation (Issue #57 M4a).
 *
 * This is the **only** new adapter module allowed to touch HMAC key material; per the spec,
 * `stickyKey = HMAC-SHA256(deriveSecret(root, 'proxy-sticky'), stickyKeyMaterial(...))`. The
 * pre-image assembly and the Rendezvous pick are pure functions in `@secondloop/core`; the key
 * derivation (a `node:crypto` operation, delegated to `signing.ts`) lives here so a cloud adapter
 * can swap in KMS without the upper layers changing.
 *
 * The derived `stickyKey` is opaque: it is never returned to a UI or persisted outside the
 * `proxy_bindings` table. For a static pool it is the Rendezvous hashing key; for a dynamic
 * template pool its first 16 hex chars fill the `{session}` placeholder.
 */

/** Purpose subkey label — distinct from every other derived secret. */
const STICKY_PURPOSE = 'proxy-sticky';

export interface ProxyStickyOptions {
  /** Deployment root secret; the `proxy-sticky` subkey is derived from it. */
  rootSecret: string;
}

export interface ProxySticky extends StickyKeyDeriver {
  /** Derive the sticky key for one (workspace, subject, pool, window) tuple. */
  stickyKey(params: StickyKeyMaterialParams): Promise<string>;
  /** The `{session}` replacement value for a dynamic template pool: `hex(stickyKey)[:16]`. */
  sessionValue(stickyKey: string): string;
  /** Rendezvous (HRW) pick over the healthy node ids for a static pool. */
  pickNode(nodeIds: readonly string[], stickyKey: string): string | null;
  /** Substitute `{session}` in a username template. */
  formatUsername(template: string, session: string): string;
}

export function createProxySticky(options: ProxyStickyOptions): ProxySticky {
  const key = deriveSecret(options.rootSecret, STICKY_PURPOSE);
  return {
    async derive(material: string): Promise<string> {
      return hmacSha256Hex(key, material);
    },
    async stickyKey(params: StickyKeyMaterialParams): Promise<string> {
      return hmacSha256Hex(key, stickyKeyMaterial(params));
    },
    sessionValue(stickyKey: string): string {
      return stickyKey.slice(0, 16);
    },
    pickNode(nodeIds: readonly string[], stickyKey: string): string | null {
      return rendezvousPick(nodeIds, stickyKey);
    },
    formatUsername(template: string, session: string): string {
      return formatSessionTemplate(template, session);
    },
  };
}
