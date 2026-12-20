import type {
  BlackboardSnapshot,
  BlackboardSnapshotV2,
  SecretRef,
  SharedAssetMeta,
  SharedParamMeta,
} from '../contracts/graph.js';

/**
 * Read-time normalisation of the workflow blackboard (Issue #33 V2).
 *
 * The V2 snapshot keeps v1's `entries` (non-sensitive values) and `assetUris` (uploaded-asset
 * compat view) and adds `params` (metadata), `secretRefs` (encrypted-pointer versions) and
 * `assets` (readable asset metadata incl. not-yet-uploaded slots). Every read / hash / sandbox
 * write / API entry point normalises first, so an old draft, template or fixture with only
 * `{ entries, assetUris }` reads back as a well-formed V2 snapshot with **zero migration**.
 *
 * `normalizeBlackboard` is pure and idempotent: `normalize(normalize(x))` deep-equals
 * `normalize(x)`.
 */

/** Visual mask for a sensitive value in any operator-facing surface. */
export const SECRET_MASK = '••••••••';
/** Mask plus the explanatory suffix used in review / history sidebars. */
export const SECRET_MASK_LABEL = '••••••••（敏感已隐藏）';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isParamType(value: unknown): value is 'string' | 'number' | 'boolean' | 'json' {
  return value === 'string' || value === 'number' || value === 'boolean' || value === 'json';
}

function normalizeParam(raw: Record<string, unknown>, key: string): SharedParamMeta {
  const meta: SharedParamMeta = { key, secret: raw.secret === true };
  if (typeof raw.label === 'string' && raw.label !== '') meta.label = raw.label;
  if (isParamType(raw.type)) meta.type = raw.type;
  if (typeof raw.description === 'string' && raw.description !== '') {
    meta.description = raw.description;
  }
  return meta;
}

function normalizeAsset(raw: Record<string, unknown>, slotId: string): SharedAssetMeta {
  const name = typeof raw.name === 'string' && raw.name !== '' ? raw.name : slotId;
  const asset: SharedAssetMeta = { slotId, name, uploaded: raw.uploaded === true };
  if (typeof raw.mimeType === 'string' && raw.mimeType !== '') asset.mimeType = raw.mimeType;
  if (typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes)) {
    asset.sizeBytes = raw.sizeBytes;
  }
  if (typeof raw.purpose === 'string' && raw.purpose !== '') asset.purpose = raw.purpose;
  if (typeof raw.uri === 'string' && raw.uri !== '') asset.uri = raw.uri;
  if (typeof raw.contentSha256 === 'string' && raw.contentSha256 !== '') {
    asset.contentSha256 = raw.contentSha256;
  }
  return asset;
}

/**
 * Normalise any raw blackboard value (a v1 snapshot, a v2 snapshot, or junk from jsonb) into a
 * fully-populated {@link BlackboardSnapshotV2}.
 */
export function normalizeBlackboard(raw: unknown): BlackboardSnapshotV2 {
  const record = isRecord(raw) ? raw : {};

  const entries: Record<string, unknown> = {};
  if (isRecord(record.entries)) {
    for (const [key, value] of Object.entries(record.entries)) entries[key] = value;
  }

  const assetUris: Record<string, string> = {};
  if (isRecord(record.assetUris)) {
    for (const [key, value] of Object.entries(record.assetUris)) {
      if (typeof value === 'string') assetUris[key] = value;
    }
  }

  const version =
    typeof record.version === 'number' && Number.isFinite(record.version) ? record.version : 1;

  // Params: honour explicitly declared metadata first, keeping first-seen order and dropping
  // duplicate keys. Then synthesise a non-secret param for every leftover entry key, and a
  // secret param for every secretRef that has no metadata yet — so v1 drafts (entries only)
  // and half-written v2 drafts both read back complete.
  const params: SharedParamMeta[] = [];
  const seenParamKeys = new Set<string>();
  // Keys a draft explicitly declares as non-sensitive. A stale vault pointer for one of
  // these is a downgrade in flight: the value now lives in `entries`, so the pointer must not
  // survive to make `normalizeBlackboard` treat the key as sensitive again.
  const declaredNonSecret = new Set<string>();
  if (Array.isArray(record.params)) {
    for (const candidate of record.params) {
      if (!isRecord(candidate)) continue;
      const key = typeof candidate.key === 'string' ? candidate.key : '';
      if (key === '' || seenParamKeys.has(key)) continue;
      seenParamKeys.add(key);
      const meta = normalizeParam(candidate, key);
      if (!meta.secret) declaredNonSecret.add(key);
      params.push(meta);
    }
  }

  const secretRefs: Record<string, SecretRef> = {};
  if (isRecord(record.secretRefs)) {
    for (const [key, candidate] of Object.entries(record.secretRefs)) {
      if (key === '' || !isRecord(candidate)) continue;
      const vaultId =
        typeof candidate.vaultId === 'string' && candidate.vaultId !== ''
          ? candidate.vaultId
          : key;
      const refVersion =
        typeof candidate.version === 'number' && Number.isFinite(candidate.version)
          ? candidate.version
          : 0;
      secretRefs[key] = { vaultId, version: refVersion, filled: candidate.filled === true };
    }
  }

  // Drop a stale pointer for a key the draft explicitly declares non-sensitive (a downgrade),
  // so "敏感切非敏感" cannot leave the key sensitive on the next read.
  for (const key of declaredNonSecret) delete secretRefs[key];

  for (const key of Object.keys(entries)) {
    if (seenParamKeys.has(key)) continue;
    seenParamKeys.add(key);
    params.push({ key, secret: false });
  }
  for (const key of Object.keys(secretRefs)) {
    if (seenParamKeys.has(key)) continue;
    seenParamKeys.add(key);
    params.push({ key, secret: true });
  }

  // A secret's plaintext must never round-trip through `entries`. If a buggy/legacy writer put
  // one there, drop it: the vault (`secretRefs`) is the single source of truth for its value.
  for (const param of params) {
    if (param.secret) delete entries[param.key];
  }

  // Assets: explicit metadata first (deduped by slotId), then legacy `assetUris` folded in as
  // uploaded assets with no size / hash. A legacy uri that matches an existing slot just fills
  // its `uri` in, so the compat view and the metadata list never disagree.
  const assets: SharedAssetMeta[] = [];
  const seenAssetIds = new Set<string>();
  if (Array.isArray(record.assets)) {
    for (const candidate of record.assets) {
      if (!isRecord(candidate)) continue;
      const slotId = typeof candidate.slotId === 'string' ? candidate.slotId : '';
      if (slotId === '' || seenAssetIds.has(slotId)) continue;
      seenAssetIds.add(slotId);
      assets.push(normalizeAsset(candidate, slotId));
    }
  }
  for (const [name, uri] of Object.entries(assetUris)) {
    const existing = assets.find(
      (asset) => asset.slotId === name || asset.name === name || asset.uri === uri,
    );
    if (existing !== undefined) {
      if (existing.uri === undefined) existing.uri = uri;
      continue;
    }
    seenAssetIds.add(name);
    assets.push({ slotId: name, name, uploaded: true, uri });
  }

  const contentHash = typeof record.contentHash === 'string' ? record.contentHash : '';

  return { version, contentHash, entries, assetUris, params, secretRefs, assets };
}

/** Whether the named parameter is sensitive, by metadata or by having a vault secret. */
export function isSecretKey(snapshot: BlackboardSnapshot, key: string): boolean {
  if (snapshot.secretRefs !== undefined && Object.prototype.hasOwnProperty.call(snapshot.secretRefs, key)) {
    return true;
  }
  const param = snapshot.params?.find((candidate) => candidate.key === key);
  return param?.secret === true;
}

/** Every key that is sensitive in a snapshot (metadata and/or a live vault pointer). */
export function secretParamKeys(snapshot: BlackboardSnapshot): Set<string> {
  const keys = new Set<string>();
  for (const param of snapshot.params ?? []) if (param.secret) keys.add(param.key);
  if (snapshot.secretRefs !== undefined) {
    for (const key of Object.keys(snapshot.secretRefs)) keys.add(key);
  }
  return keys;
}

/**
 * Return a normalised copy of `snapshot` whose `entries` have every sensitive value masked.
 *
 * Defence in depth for read paths that must never surface a plaintext (review sidebar, run
 * history, export). A correctly-written snapshot never stores a secret in `entries` in the
 * first place; this guarantees the boundary even if one slipped through.
 */
export function maskSensitive(snapshot: BlackboardSnapshot): BlackboardSnapshotV2 {
  const normalized = normalizeBlackboard(snapshot);
  const secretKeys = secretParamKeys(normalized);
  const maskedEntries: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(normalized.entries)) {
    maskedEntries[key] = secretKeys.has(key) ? SECRET_MASK : value;
  }
  return { ...normalized, entries: maskedEntries };
}
