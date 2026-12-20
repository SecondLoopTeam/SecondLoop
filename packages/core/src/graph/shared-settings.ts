import type {
  BlackboardSnapshot,
  BlackboardSnapshotV2,
  SecretRef,
  SharedAssetMeta,
  SharedParamMeta,
  SharedParamType,
} from '../contracts/graph.js';
import { SECRET_MASK, normalizeBlackboard, secretParamKeys } from './blackboard.js';
import { computeBlackboardContentHash } from './input-hash.js';

/**
 * Pure aggregation of "shared settings" (Issue #33).
 *
 * Three consumers read this module and must agree byte-for-byte:
 *
 * - the three generation / edit agent chains call {@link buildSharedContextForAgent} to learn
 *   what shared parameters and assets already exist (secret values appear only as key + filled
 *   state, never plaintext);
 * - the workbench persists a batch's `setBlackboard` payload through
 *   {@link mergeSharedSettings}, which is a pure fold so a dry run and a real save compute the
 *   same result;
 * - the pre-flight and review sidebar reuse the same views to render read-only summaries.
 */

/** A shared parameter as surfaced to a model / UI. Secret values are never included. */
export interface SharedParamView {
  key: string;
  label?: string;
  type?: SharedParamType;
  description?: string;
  secret: boolean;
  /** Present only for a non-secret parameter that currently has a value. */
  value?: unknown;
  /** For a secret parameter: whether the vault holds a value (never the value itself). */
  filled?: boolean;
}

/** A shared asset as surfaced to a model / UI. `uri` is the internal key, never `sl://`. */
export interface SharedAssetView {
  slotId: string;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  purpose?: string;
  uploaded: boolean;
  uri?: string;
  contentSha256?: string;
}

export interface SharedAgentContext {
  params: SharedParamView[];
  assets: SharedAssetView[];
  /** Prompt-ready multiline summary of the current shared settings. */
  summary: string;
  /** One-line guidance on the reference syntax to use in prompts/config. */
  usageGuide: string;
}

export interface BuildSharedContextOptions {
  /**
   * Reserved for a future caller that resolves plaintext from the vault. It never causes a
   * plaintext to be read from the snapshot here — the snapshot holds only a `SecretRef` — so
   * both values produce the same non-leaking output; it only tightens the summary wording.
   */
  revealSecrets?: boolean;
}

function toParamView(
  param: SharedParamMeta,
  snapshot: BlackboardSnapshotV2,
): SharedParamView {
  const view: SharedParamView = { key: param.key, secret: param.secret };
  if (param.label !== undefined) view.label = param.label;
  if (param.type !== undefined) view.type = param.type;
  if (param.description !== undefined) view.description = param.description;
  if (param.secret) {
    view.filled = snapshot.secretRefs[param.key]?.filled === true;
  } else if (Object.prototype.hasOwnProperty.call(snapshot.entries, param.key)) {
    view.value = snapshot.entries[param.key];
  }
  return view;
}

function renderSummary(
  params: readonly SharedParamView[],
  assets: readonly SharedAssetView[],
  revealSecrets: boolean,
): string {
  const lines: string[] = [];
  if (params.length === 0) {
    lines.push('共享参数：无');
  } else {
    lines.push('共享参数：');
    for (const param of params) {
      const typeSuffix = param.type !== undefined ? ` <${param.type}>` : '';
      if (param.secret) {
        const state = param.filled === true ? '已填值' : '待填写';
        const shown = revealSecrets ? `${state}（敏感，值受控）` : `${state}（敏感已隐藏）`;
        lines.push(`- ${param.key}${typeSuffix}：${shown}`);
      } else {
        const value = param.value === undefined ? '（待填写）' : JSON.stringify(param.value);
        lines.push(`- ${param.key}${typeSuffix}：${value}`);
      }
    }
  }

  if (assets.length === 0) {
    lines.push('共享素材：无');
  } else {
    lines.push('共享素材：');
    for (const asset of assets) {
      const meta: string[] = [];
      if (asset.mimeType !== undefined) meta.push(asset.mimeType);
      if (asset.sizeBytes !== undefined) meta.push(`${asset.sizeBytes} bytes`);
      if (asset.purpose !== undefined) meta.push(`用途：${asset.purpose}`);
      const descriptor = meta.length > 0 ? ` [${meta.join('，')}]` : '';
      const state = asset.uploaded ? '已上传' : '待上传';
      lines.push(`- ${asset.name}（${state}）${descriptor}`);
    }
  }

  return lines.join('\n');
}

/** Build the agent-facing, non-leaking description of a snapshot's shared settings. */
export function buildSharedContextForAgent(
  snapshot: BlackboardSnapshot,
  options: BuildSharedContextOptions = {},
): SharedAgentContext {
  const normalized = normalizeBlackboard(snapshot);
  const params = normalized.params.map((param) => toParamView(param, normalized));
  const assets: SharedAssetView[] = normalized.assets.map((asset) => ({ ...asset }));
  const summary = renderSummary(params, assets, options.revealSecrets === true);
  const usageGuide =
    '在提示词或配置中用 {{param:key}} 引用共享参数，用 {{asset:name}} 引用共享素材；' +
    '需要输出字面量双花括号时用 \\{{ 转义。敏感参数在提示中只写键名，运行时受控解析。';
  return { params, assets, summary, usageGuide };
}

/** The `setBlackboard` payload shape, mirrored as a plain patch for the pure merge. */
export interface SharedSettingsPatch {
  entries?: Record<string, unknown>;
  assetUris?: Record<string, string>;
  params?: SharedParamMeta[];
  assets?: SharedAssetMeta[];
  assetSlots?: SharedAssetMeta[];
  removeKeys?: string[];
}

/**
 * Fold a shared-settings patch into a snapshot, returning a normalised, re-hashed V2 snapshot.
 *
 * Merge rules:
 * - `entries` merges by key; a secret key that lands in `entries` is rejected by normalisation.
 * - `params` upserts by `key`; `assets`/`assetSlots` upsert by `slotId`.
 * - `removeKeys` drops the key/slotId from entries, params and assets in one operation.
 * - `assetUris` is rebuilt from the surviving uploaded assets (compat view stays in sync).
 *
 * The result's `contentHash` is recomputed over the V2 fields so a caller can persist it
 * directly. `secretRefs` are copied from the base (this fold is not the vault) but a delete
 * or an explicit downgrade is honoured here so a removed sensitive parameter cannot be
 * resurrected by `normalizeBlackboard`: a `removeKeys` key drops its `secretRefs[key]`, and a
 * `params` entry with `secret:false` drops its stale `secretRefs[key]` (downgrade).
 */
export function mergeSharedSettings(
  current: BlackboardSnapshot | undefined,
  patch: SharedSettingsPatch,
): BlackboardSnapshotV2 {
  const base = normalizeBlackboard(current);

  const entries: Record<string, unknown> = { ...base.entries };
  if (patch.entries !== undefined) {
    for (const [key, value] of Object.entries(patch.entries)) entries[key] = value;
  }

  // Secret pointers are owned by the vault endpoints, but this fold still has to *drop* a
  // pointer when its parameter is removed or downgraded to non-sensitive; otherwise the
  // vault pointer survives and `normalizeBlackboard` synthesises the parameter back.
  const secretRefs: Record<string, SecretRef> = { ...base.secretRefs };

  const paramsByKey = new Map<string, SharedParamMeta>(base.params.map((param) => [param.key, param]));
  if (patch.params !== undefined) {
    for (const param of patch.params) {
      paramsByKey.set(param.key, { ...param });
      // An explicit `secret:false` is a downgrade: the value lives in `entries` now, so the
      // old vault pointer must go or the key stays "sensitive" on every later read.
      if (param.secret === false) delete secretRefs[param.key];
    }
  }

  const assetsById = new Map<string, SharedAssetMeta>(base.assets.map((asset) => [asset.slotId, asset]));
  for (const asset of [...(patch.assets ?? []), ...(patch.assetSlots ?? [])]) {
    assetsById.set(asset.slotId, { ...asset });
  }

  if (patch.removeKeys !== undefined) {
    for (const key of patch.removeKeys) {
      delete entries[key];
      paramsByKey.delete(key);
      assetsById.delete(key);
      delete secretRefs[key];
      // A slot may have been added under a different slotId than its readable name; drop by
      // name too so "remove 品牌手册" does not silently keep a same-named slot.
      for (const [slotId, asset] of assetsById) {
        if (asset.name === key) assetsById.delete(slotId);
      }
    }
  }

  const assetUris: Record<string, string> = {};
  for (const asset of assetsById.values()) {
    if (asset.uploaded && asset.uri !== undefined) assetUris[asset.name] = asset.uri;
  }
  if (patch.assetUris !== undefined) {
    for (const [key, uri] of Object.entries(patch.assetUris)) assetUris[key] = uri;
  }

  const mergedRaw: BlackboardSnapshot = {
    version: base.version,
    contentHash: '',
    entries,
    assetUris,
    params: [...paramsByKey.values()],
    secretRefs,
    assets: [...assetsById.values()],
  };
  const normalized = normalizeBlackboard(mergedRaw);
  const contentHash = computeBlackboardContentHash(normalized.entries, normalized.assetUris, {
    params: normalized.params,
    secretRefs: normalized.secretRefs,
    assets: normalized.assets,
  });
  return { ...normalized, contentHash };
}

/** Keys whose secret value is safe to render as the mask (used by review / history views). */
export function maskedSecretKeys(snapshot: BlackboardSnapshot): string[] {
  return [...secretParamKeys(snapshot)];
}

/** The display mask for a sensitive parameter value. */
export function secretMask(): string {
  return SECRET_MASK;
}

/** A metadata-only view of the vault pointers, for read paths that must not decrypt. */
export function describeSecretRefs(snapshot: BlackboardSnapshot): Array<SecretRef & { key: string }> {
  const normalized = normalizeBlackboard(snapshot);
  return Object.entries(normalized.secretRefs).map(([key, ref]) => ({ key, ...ref }));
}
