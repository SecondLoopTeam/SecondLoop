/**
 * Deterministic, collision-free names for shared settings (Issue #33 P0-4).
 *
 * A shared asset name or sensitive parameter key is arbitrary UTF-8 (the golden scenarios use
 * Chinese names such as `品牌手册.md` and `后台密码`). The old sanitisers replaced every
 * non-ASCII character with `_`, so two equal-length Chinese names collapsed to the same
 * `___` file and the second silently overwrote the first — and a `browser_file_upload` path
 * could never be matched back to its asset.
 *
 * The single source of truth lives here, in pure TypeScript (no Node builtins — see
 * `scripts/check-core-purity.mjs`). Every producer and consumer
 * (`sandbox.ts`, `workspace-input.ts`, `deps.ts`'s `resolveSharedAssetPaths`, `image-tool.ts`)
 * calls these functions, so the file the harness writes is byte-for-byte the file the prompt
 * names and the file the upload/browser/image tools resolve.
 *
 * Naming rule:
 * - a fully ASCII-safe name with no leading-dot trick is returned unchanged, so ordinary names
 *   (`Logo.png`, `apiKey`) keep their familiar form and existing jobs stay stable;
 * - anything lossy (a character had to be replaced, or leading dots stripped) gets a stable
 *   8-hex suffix derived from the *original* string, so two names that sanitise to the same
 *   prefix can never collide.
 */

const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
const SAFE_ENV = /^[A-Z0-9_]+$/;

/**
 * FNV-1a over the UTF-8 bytes, rendered as 8 lowercase hex characters.
 *
 * A cryptographic hash is unnecessary here — the collision set is a handful of names within
 * one workflow — and a synchronous pure implementation keeps these functions usable from the
 * sandbox, the harness and the planner without an async crypto call. 32 bits over a small set
 * is more than enough to make two Chinese names distinct.
 */
export function shortHash(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** The readable ASCII part of a name: non-safe characters collapse to `_`, leading dots go. */
function asciiSlug(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
}

/**
 * A deterministic, path-safe file name for one shared asset (or sensitive file).
 *
 * Safe ASCII names pass through unchanged; a lossy name keeps its readable prefix and gains a
 * `-<hash8>` suffix before the extension, so `品牌图.png` and `封面图.png` stay distinct.
 */
export function sharedAssetFileName(name: string): string {
  const slug = asciiSlug(name);
  const safe = slug === '' ? 'asset' : slug;
  if (SAFE_NAME.test(name) && name === slug && name !== '') return name;
  const dot = safe.lastIndexOf('.');
  const base = dot > 0 ? safe.slice(0, dot) : safe;
  const extension = dot > 0 ? safe.slice(dot) : '';
  return `${base === '' ? 'asset' : base}-${shortHash(name)}${extension}`;
}

/** The file name a controlled sensitive parameter is written to under `input/secrets/`. */
export function secretFileName(key: string): string {
  return sharedAssetFileName(key);
}

/**
 * The env var name a controlled sensitive parameter is delivered under.
 *
 * Safe ASCII keys keep their familiar `SECRET_PARAM_<KEY>` shape; a key whose upper-cased
 * form is not a valid env identifier gains `_<hash8>` so two Chinese keys never share a name.
 */
export function secretParamEnvName(key: string): string {
  const upper = key.toUpperCase();
  const prefix = upper.replace(/[^A-Z0-9]/g, '_');
  const safePrefix = prefix === '' ? 'PARAM' : prefix;
  const lossy = !SAFE_ENV.test(upper) || upper !== prefix;
  return `SECRET_PARAM_${safePrefix}${lossy ? `_${shortHash(key).toUpperCase()}` : ''}`;
}

/**
 * Match a sandbox-side shared file name back to one uploaded asset.
 *
 * Builds the same deterministic name the harness writes from each asset's `name`, and also
 * accepts the slot-id-derived name, so a `browser_file_upload` path maps 1:1 by either key
 * rather than the old reverse-regex guessing that mis-matched `___-2.png`.
 */
export function matchSharedAssetByFileName<T extends { slotId: string; name: string }>(
  assets: readonly T[],
  fileName: string,
): T | undefined {
  for (const asset of assets) {
    if (sharedAssetFileName(asset.name) === fileName) return asset;
  }
  for (const asset of assets) {
    if (sharedAssetFileName(asset.slotId) === fileName) return asset;
  }
  return undefined;
}
