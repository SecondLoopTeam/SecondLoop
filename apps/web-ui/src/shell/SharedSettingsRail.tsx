import type {
  BlackboardSnapshot,
  BlackboardSnapshotV2,
  SharedAssetMeta,
  SharedParamMeta,
} from '@secondloop/core';
import { normalizeBlackboard, SECRET_MASK } from '@secondloop/core';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';

/**
 * The shared settings rail.
 *
 * Collapsed by default — that is a subtraction rule, not a preference: it holds cross-step
 * material that an operator looks at occasionally, while the graph is what they look at
 * constantly. The trigger sits at the canvas's top-left and carries the entry count, so the
 * rail's contents are never a surprise.
 *
 * Two sections, and the split matters. *Shared parameters* are values every step reads;
 * *shared material* is files. They are separated because a file needs a size and a replace
 * action while a value needs an editor, and mixing them would give both the wrong controls.
 * Storage paths are never shown: an operator names a file, not a protocol URI.
 *
 * Issue #33 V2 extends both. A parameter now carries a readable value, a "待填写" empty
 * state and a **sensitive** flag; a sensitive value is masked by default and only ever shown
 * through the transient reveal toggle — its plaintext is written straight to the vault, never
 * to `entries`. A shared asset carries a readable name / size / purpose and may be a
 * **pending slot** (`uploaded:false`) rendered as a dashed "上传文件" card that turns into a
 * ready asset once a file is chosen.
 */

export interface SharedAssetUploadOptions {
  /** Replace this existing slot's file (same slotId/name, new URI + hash). */
  replaceSlotId?: string;
  /** Fill this pending slot rather than creating a new one. */
  slotId?: string;
  name?: string;
  purpose?: string;
  mimeType?: string;
}

export interface SharedSettingsRailProps {
  blackboard: BlackboardSnapshot;
  onChange(next: BlackboardSnapshot): void;
  /** The number of parameters plus assets, for the collapsed trigger. */
  count: number;
  expanded: boolean;
  onToggle(): void;
  /** Upload one or more files, optionally into a specific / replacement slot. */
  onUploadAssets(files: File[], options?: SharedAssetUploadOptions): void;
  /** Fetch a sensitive value's plaintext on demand for the transient eye toggle. */
  onRevealSecret(key: string): Promise<string>;
  /** Persist a sensitive value to the vault, then point `secretRefs` at it. */
  onSaveSecret(key: string, value: string, previousKey?: string): Promise<void>;
  /** Rename a sensitive parameter without re-entering its value (migrates the vault pointer). */
  onRenameSecret?(oldKey: string, newKey: string): Promise<void>;
  /** The parameter key or asset slot id the "前往补齐" jump wants pulsed into view. */
  highlightKey?: string;
  /** Bumped on each jump so re-clicking the same target re-triggers the pulse. */
  highlightNonce?: number;
  /**
   * The shell is replaying a frozen history snapshot (Issue #52 P1-2). Every write callback is
   * replaced by a no-op and the edit/upload/secret controls are disabled, so the rail can be
   * inspected but cannot mutate the current draft.
   */
  readOnly?: boolean;
}

/* ------------------------------------------------------------------ *
 * Pure edit helpers (unit-tested without a DOM)
 * ------------------------------------------------------------------ */

function formatValue(value: unknown): string {
  if (typeof value === 'string') return value;
  const encoded: string | undefined = JSON.stringify(value);
  return encoded === undefined ? String(value) : encoded;
}

export function formatBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
}

function upsertParamMeta(params: SharedParamMeta[], meta: SharedParamMeta): SharedParamMeta[] {
  const index = params.findIndex((candidate) => candidate.key === meta.key);
  if (index === -1) return [...params, meta];
  const next = [...params];
  next[index] = { ...next[index], ...meta };
  return next;
}

/**
 * Merge one non-sensitive parameter into the snapshot (optionally renaming an existing key).
 *
 * The value lands in `entries`; a sensitive flag is never set here — that path is
 * {@link withSecretPlaceholder} / the vault save so a plaintext can never slip into `entries`.
 */
export function withParam(
  base: BlackboardSnapshot,
  options: { key: string; value: unknown; previousKey?: string },
): BlackboardSnapshotV2 {
  const snapshot = normalizeBlackboard(base);
  const entries = { ...snapshot.entries };
  const secretRefs = { ...snapshot.secretRefs };
  let params = [...snapshot.params];
  const { key, value, previousKey } = options;

  let inheritedMeta: SharedParamMeta | undefined;
  if (previousKey !== undefined && previousKey !== key) {
    inheritedMeta = params.find((param) => param.key === previousKey);
    delete entries[previousKey];
    delete secretRefs[previousKey];
    params = params.filter((param) => param.key !== previousKey);
  }
  entries[key] = value;
  delete secretRefs[key];
  params = upsertParamMeta(params, { ...(inheritedMeta ?? {}), key, secret: false });
  return { ...snapshot, entries, params, secretRefs };
}

/**
 * Rename a sensitive parameter in place, migrating its vault pointer and metadata (P1-1).
 *
 * The original `{vaultId, version, filled}` moves to the new key and the old key is dropped,
 * so a filled secret keeps its value when only the key changes (the placeholder promises
 * "输入新值（留空则保留）"). A brand-new pointer is minted only when the old key had none.
 * Callers persist the result through `PUT /workbench`, the path that carries `secretRefs`.
 */
export function withRenamedSecret(
  base: BlackboardSnapshot,
  options: { oldKey: string; newKey: string; vaultId: string },
): BlackboardSnapshotV2 {
  const snapshot = normalizeBlackboard(base);
  const { oldKey, newKey, vaultId } = options;
  if (oldKey === newKey) return snapshot;
  const entries = { ...snapshot.entries };
  const secretRefs = { ...snapshot.secretRefs };
  const previousRef = secretRefs[oldKey];
  const oldParam = snapshot.params.find((param) => param.key === oldKey);
  delete entries[oldKey];
  delete entries[newKey];
  delete secretRefs[oldKey];
  delete secretRefs[newKey];
  secretRefs[newKey] =
    previousRef !== undefined ? { ...previousRef } : { vaultId, version: 0, filled: false };
  const renamed: SharedParamMeta = { ...(oldParam ?? {}), key: newKey, secret: true };
  const params: SharedParamMeta[] = [];
  let placed = false;
  for (const param of snapshot.params) {
    if (param.key === oldKey) {
      if (!placed) {
        params.push(renamed);
        placed = true;
      }
      continue;
    }
    if (param.key === newKey) continue;
    params.push(param);
  }
  if (!placed) params.push(renamed);
  return { ...snapshot, entries, params, secretRefs };
}

/**
 * Register a sensitive parameter with only its metadata + an (unfilled) vault pointer.
 *
 * An existing pointer keeps its version; a brand-new one starts `filled:false` so the runtime
 * and pre-flight read it as "待填写" until {@link onSaveSecret} bumps it. Renaming an existing
 * sensitive parameter migrates its pointer and metadata instead of minting an empty one.
 */
export function withSecretPlaceholder(
  base: BlackboardSnapshot,
  key: string,
  vaultId: string,
  previousKey?: string,
): BlackboardSnapshotV2 {
  if (previousKey !== undefined && previousKey !== key) {
    return withRenamedSecret(base, { oldKey: previousKey, newKey: key, vaultId });
  }
  const snapshot = normalizeBlackboard(base);
  const entries = { ...snapshot.entries };
  const secretRefs = { ...snapshot.secretRefs };
  let params = [...snapshot.params];

  // A secret's plaintext never rides in `entries`, even if a value was there before.
  delete entries[key];
  params = upsertParamMeta(params, { key, secret: true });
  if (secretRefs[key] === undefined) {
    secretRefs[key] = { vaultId, version: 0, filled: false };
  }
  return { ...snapshot, entries, params, secretRefs };
}

export function withoutParam(base: BlackboardSnapshot, key: string): BlackboardSnapshotV2 {
  const snapshot = normalizeBlackboard(base);
  const entries = { ...snapshot.entries };
  const secretRefs = { ...snapshot.secretRefs };
  delete entries[key];
  delete secretRefs[key];
  return {
    ...snapshot,
    entries,
    params: snapshot.params.filter((param) => param.key !== key),
    secretRefs,
  };
}

/** Add a dashed pending slot the operator (or a future AI flow) can fill later. */
export function withPendingAsset(
  base: BlackboardSnapshot,
  options: { slotId: string; name: string; purpose?: string; mimeType?: string },
): BlackboardSnapshotV2 {
  const snapshot = normalizeBlackboard(base);
  if (snapshot.assets.some((asset) => asset.slotId === options.slotId)) return snapshot;
  const asset: SharedAssetMeta = {
    slotId: options.slotId,
    name: options.name,
    uploaded: false,
    ...(options.purpose === undefined || options.purpose === '' ? {} : { purpose: options.purpose }),
    ...(options.mimeType === undefined ? {} : { mimeType: options.mimeType }),
  };
  return { ...snapshot, assets: [...snapshot.assets, asset] };
}

/** Remove an asset from the draft only; the underlying bytes are left for a later sweep. */
export function withoutAsset(base: BlackboardSnapshot, slotId: string): BlackboardSnapshotV2 {
  const snapshot = normalizeBlackboard(base);
  const target = snapshot.assets.find((asset) => asset.slotId === slotId);
  const assets = snapshot.assets.filter((asset) => asset.slotId !== slotId);
  const assetUris = { ...snapshot.assetUris };
  if (target !== undefined) {
    delete assetUris[target.name];
    delete assetUris[target.slotId];
    for (const [name, uri] of Object.entries(assetUris)) {
      if (target.uri !== undefined && uri === target.uri) delete assetUris[name];
    }
  }
  return { ...snapshot, assets, assetUris };
}

function secretOf(snapshot: BlackboardSnapshot, key: string): boolean {
  if (Object.prototype.hasOwnProperty.call(snapshot.secretRefs ?? {}, key)) return true;
  return snapshot.params?.some((param) => param.key === key && param.secret) === true;
}

/* ------------------------------------------------------------------ *
 * Component
 * ------------------------------------------------------------------ */

export function SharedSettingsRail(props: SharedSettingsRailProps) {
  const { expanded, onToggle } = props;
  const readOnly = props.readOnly === true;
  // No-op every write path when replaying a frozen history snapshot (Issue #52 P1-2): even a
  // control that somehow escapes the disabled state below cannot touch the current draft.
  const onChange: SharedSettingsRailProps['onChange'] = readOnly
    ? () => undefined
    : props.onChange;
  const onUploadAssets: SharedSettingsRailProps['onUploadAssets'] = readOnly
    ? () => undefined
    : props.onUploadAssets;
  const onSaveSecret: SharedSettingsRailProps['onSaveSecret'] = readOnly
    ? async () => undefined
    : props.onSaveSecret;
  const onRenameSecret = readOnly ? undefined : props.onRenameSecret;
  const snapshot = normalizeBlackboard(props.blackboard);
  const params = snapshot.params;
  const assets = snapshot.assets;
  // Uploaded files first, pending dashed slots after them (spec §5②: a pending slot always
  // renders below the ready material, and shows alone when nothing is uploaded yet).
  const orderedAssets = [...assets].sort((a, b) =>
    a.uploaded === b.uploaded ? 0 : a.uploaded ? -1 : 1,
  );
  const entries = snapshot.entries;

  // The raw text of each row is local truth: re-deriving it from the parsed value on every
  // keystroke would rewrite `1.` into `1` and move the caret out from under the operator.
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editKey, setEditKey] = useState('');
  const [editValue, setEditValue] = useState('');
  const [editSecret, setEditSecret] = useState(false);

  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');
  const [newSecret, setNewSecret] = useState(false);

  const [slotName, setSlotName] = useState('');
  const [slotPurpose, setSlotPurpose] = useState('');
  const [addingSlot, setAddingSlot] = useState(false);

  // Plaintext of sensitive values revealed via the eye toggle, keyed by parameter key. It is
  // transient by construction: any edit start / hide / blur clears the entry, so the
  // plaintext never outlives the interaction that asked for it.
  const [revealed, setRevealed] = useState<Record<string, string>>({});

  const [pulseKey, setPulseKey] = useState<string | null>(null);
  const pulseElRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (props.highlightKey === undefined) return;
    setPulseKey(props.highlightKey);
    const target = pulseElRef.current;
    if (target !== null && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    const timer = setTimeout(() => setPulseKey(null), 3000);
    return () => clearTimeout(timer);
  }, [props.highlightKey, props.highlightNonce]);

  const randomVaultId = (): string =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `vault-${String(Date.now())}`;

  const randomSlotId = (): string =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `slot-${crypto.randomUUID()}`
      : `slot-${String(Date.now())}`;

  const startEdit = (key: string) => {
    const secret = secretOf(snapshot, key);
    setEditingKey(key);
    setEditKey(key);
    // A secret's plaintext is not loaded into the edit box; leaving it blank keeps the
    // current vault value, typing a new one replaces it.
    setEditValue(secret ? '' : formatValue(entries[key]));
    setEditSecret(secret);
    setRevealed({});
  };

  const cancelEdit = () => {
    setEditingKey(null);
    setRevealed({});
  };

  const saveEdit = (originalKey: string) => {
    const targetKey = editKey.trim() === '' ? originalKey : editKey.trim();
    const existingSecret = secretOf(snapshot, originalKey);
    if (editSecret) {
      const existingPlain = typeof entries[originalKey] === 'string' ? (entries[originalKey] as string) : '';
      const valueToSave = editValue.trim() === '' ? existingPlain : editValue;
      if (valueToSave === '') {
        if (existingSecret && targetKey !== originalKey) {
          // Rename only: migrate the vault pointer instead of dropping the filled secret.
          if (onRenameSecret !== undefined) {
            void onRenameSecret(originalKey, targetKey);
          } else {
            onChange(
              withRenamedSecret(snapshot, {
                oldKey: originalKey,
                newKey: targetKey,
                vaultId: randomVaultId(),
              }),
            );
          }
        } else {
          onChange(withSecretPlaceholder(snapshot, targetKey, randomVaultId(), originalKey));
        }
      } else {
        void onSaveSecret(targetKey, valueToSave, originalKey);
      }
    } else {
      // Toggling a secret back to a normal value is only possible with a typed replacement;
      // without one we keep it masked rather than fabricate a plaintext.
      if (existingSecret && editValue.trim() === '') {
        cancelEdit();
        return;
      }
      const value = parseValue(editValue);
      onChange(withParam(snapshot, { key: targetKey, value, previousKey: originalKey }));
    }
    cancelEdit();
  };

  const submitNew = () => {
    const key = newKey.trim();
    if (key === '') return;
    if (newSecret) {
      if (newValue.trim() === '') {
        onChange(withSecretPlaceholder(snapshot, key, randomVaultId()));
      } else {
        void onSaveSecret(key, newValue);
      }
    } else {
      onChange(withParam(snapshot, { key, value: parseValue(newValue) }));
    }
    setNewKey('');
    setNewValue('');
    setNewSecret(false);
  };

  const toggleReveal = (key: string, trigger?: HTMLElement | null) => {
    if (revealed[key] !== undefined) {
      setRevealed((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
      return;
    }
    void props.onRevealSecret(key).then((value) => {
      setRevealed((current) => ({ ...current, [key]: value }));
      // macOS Safari does not focus a clicked button, so clicking outside would never fire
      // the card's onBlur. Focus the card (tabIndex=-1) so blur re-hiding works everywhere.
      trigger?.closest<HTMLElement>('[data-rail-key]')?.focus();
    });
  };

  const pickFiles = (
    multiple: boolean,
    onFiles: (files: File[]) => void,
  ): void => {
    const input = document.createElement('input');
    input.type = 'file';
    if (multiple) input.multiple = true;
    input.onchange = () => {
      const files = Array.from(input.files ?? []);
      if (files.length > 0) onFiles(files);
    };
    input.click();
  };

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={onToggle}
        className="absolute left-3 top-3 z-30 flex h-11 items-center gap-1.5 rounded-lg border border-border bg-surface px-2 text-xs font-label-md text-text-primary floating-shadow transition-all duration-150 hover:bg-surface-sunken active:scale-95 md:h-7"
      >
        <Icon name="dashboard" size={15} className="text-text-secondary" />
        <span>共享设定 · {props.count}</span>
        <Icon name="chevron_right" size={14} className="text-text-secondary" />
      </button>
    );
  }

  const highlight = (key: string): string =>
    pulseKey === key ? 'ring-2 ring-warning animate-pulse' : '';

  return (
    <aside className="z-20 flex h-full w-[260px] shrink-0 flex-col border-r border-border bg-surface">
      <div className="border-b border-border/60 px-space-md py-space-sm">
        <div className="flex items-center justify-between">
          <span className="font-title-md text-title-md text-text-primary">共享设定</span>
          <button
            type="button"
            aria-label="收起"
            onClick={onToggle}
            className="flex h-6 w-6 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken"
          >
            <Icon name="chevron_left" size={16} />
          </button>
        </div>
        <p className="mt-1 font-body-sm text-body-sm leading-snug text-text-secondary">
          跨步骤共享的全局参数与参考素材（区别于每次运行的入口输入）
        </p>
      </div>

      {readOnly ? (
        <div
          data-readonly-banner="true"
          className="flex items-center gap-1.5 border-b border-warning/30 bg-warning-soft/60 px-space-md py-1.5 font-body-sm text-body-sm text-warning-ink"
        >
          <Icon name="history" size={14} className="shrink-0" />
          历史回看：共享设定为只读，无法修改
        </div>
      ) : null}

      <fieldset
        disabled={readOnly}
        aria-label="共享设定内容"
        className="m-0 min-w-0 flex-1 space-y-space-lg overflow-y-auto border-0 p-space-md"
      >
        <section>
          <div className="mb-space-sm flex items-center justify-between">
            <span className="font-label-sm text-label-sm text-text-secondary">共享参数</span>
            <span className="font-mono-sm text-mono-sm text-text-muted">{params.length}</span>
          </div>
          <div className="space-y-space-sm">
            {params.map((param) => {
              const key = param.key;
              const secret = param.secret || secretOf(snapshot, key);
              const secretFilled = snapshot.secretRefs[key]?.filled === true;
              const rawValue = entries[key];
              const empty = rawValue === undefined || rawValue === '';
              const editing = editingKey === key;
              return (
                <div
                  key={key}
                  data-rail-key={`param:${key}`}
                  tabIndex={-1}
                  ref={(el) => {
                    if (props.highlightKey === key) pulseElRef.current = el;
                  }}
                  // Spec §1.5①: a revealed sensitive value re-hides the moment focus leaves
                  // the card (tabbing away, clicking elsewhere), not only on the eye toggle.
                  onBlur={(event) => {
                    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                    setRevealed((current) => {
                      if (current[key] === undefined) return current;
                      const next = { ...current };
                      delete next[key];
                      return next;
                    });
                  }}
                  className={`group rounded-lg border border-border bg-surface p-space-sm transition-colors hover:bg-surface-sunken/50 ${highlight(key)}`}
                >
                  {editing ? (
                    <div className="space-y-1.5">
                      <input
                        autoFocus
                        aria-label="参数名"
                        defaultValue={editKey}
                        onChange={(event) => setEditKey(event.target.value)}
                        className="w-full rounded border border-border bg-surface-raised px-1.5 py-1 font-label-md text-label-md text-text-primary focus:border-accent focus:outline-none"
                      />
                      {editSecret ? (
                        <div className="flex items-center gap-1.5 rounded bg-surface-sunken px-1.5 py-1 font-body-sm text-body-sm text-text-secondary">
                          <Icon name="verified_user" size={13} className="text-warning-ink" />
                          <input
                            type="password"
                            aria-label="参数值"
                            placeholder={secret ? '输入新值（留空则保留）' : '敏感值'}
                            value={editValue}
                            onChange={(event) => setEditValue(event.target.value)}
                            className="min-w-0 flex-1 bg-transparent text-text-primary focus:outline-none"
                          />
                        </div>
                      ) : (
                        <input
                          aria-label="参数值"
                          placeholder="待填写"
                          value={editValue}
                          onChange={(event) => setEditValue(event.target.value)}
                          className="w-full rounded border border-border bg-surface-raised px-1.5 py-1 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none"
                        />
                      )}
                      <label className="flex items-center gap-1.5 font-body-sm text-body-sm text-text-secondary">
                        <input
                          type="checkbox"
                          checked={editSecret}
                          onChange={(event) => setEditSecret(event.target.checked)}
                          className="accent-accent-solid"
                        />
                        设为敏感信息
                      </label>
                      <div className="flex justify-end gap-1">
                        <button
                          type="button"
                          onClick={cancelEdit}
                          className="h-6 rounded border border-border px-2 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          onClick={() => saveEdit(key)}
                          className="h-6 rounded bg-accent-solid px-2 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover"
                        >
                          保存
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="mb-1 flex items-center justify-between">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="break-all font-label-md text-label-md font-medium text-text-primary">
                            {key}
                          </span>
                          {secret ? (
                            <span
                              className="flex shrink-0 items-center gap-0.5 rounded bg-warning-soft px-1 font-label-sm text-label-sm text-warning-ink"
                              aria-label="敏感信息"
                            >
                              <Icon name="verified_user" size={11} />
                              敏感
                            </span>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5 opacity-70 group-hover:opacity-100">
                          {secret ? (
                            <button
                              type="button"
                              disabled={!secretFilled}
                              aria-label={`${revealed[key] === undefined ? '显示' : '隐藏'} ${key}`}
                              onClick={(event) => toggleReveal(key, event.currentTarget)}
                              className={`flex h-5 items-center justify-center rounded px-1 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken ${secretFilled ? '' : 'cursor-not-allowed opacity-40 hover:bg-transparent'}`}
                            >
                              {revealed[key] === undefined ? '显示' : '隐藏'}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            aria-label={`编辑 ${key}`}
                            onClick={() => startEdit(key)}
                            className="flex h-5 w-5 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken"
                          >
                            <Icon name="edit" size={13} />
                          </button>
                          <button
                            type="button"
                            aria-label={`删除 ${key}`}
                            onClick={() => onChange(withoutParam(snapshot, key))}
                            className="flex h-5 w-5 items-center justify-center rounded text-text-secondary hover:bg-danger-soft hover:text-danger"
                          >
                            <Icon name="delete" size={13} />
                          </button>
                        </div>
                      </div>
                      <div
                        className={`break-words rounded px-1.5 py-1 font-body-sm text-body-sm ${
                          secret && secretFilled
                            ? 'bg-warning-soft/30 font-mono-sm text-text-primary'
                            : secret || empty
                              ? 'bg-surface-sunken text-text-muted'
                              : 'bg-surface-sunken text-text-primary'
                        }`}
                      >
                        {secret
                          ? secretFilled
                            ? (revealed[key] ?? SECRET_MASK)
                            : '待填写'
                          : empty
                            ? '待填写'
                            : formatValue(rawValue)}
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>

          <form
            className="mt-space-sm space-y-1.5 rounded-lg border border-dashed border-border p-space-sm"
            onSubmit={(event) => {
              event.preventDefault();
              submitNew();
            }}
          >
            <div className="flex items-center gap-1">
              <input
                value={newKey}
                onChange={(event) => setNewKey(event.target.value)}
                placeholder="参数名"
                aria-label="新参数名"
                className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-transparent px-2 font-label-md text-label-md text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
              />
            </div>
            <div className="flex items-center gap-1">
              <input
                value={newValue}
                onChange={(event) => setNewValue(event.target.value)}
                type={newSecret ? 'password' : 'text'}
                placeholder="参数值（可留空待填写）"
                aria-label="新参数值"
                className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-transparent px-2 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
              />
            </div>
            <label className="flex items-center gap-1.5 font-body-sm text-body-sm text-text-secondary">
              <input
                type="checkbox"
                checked={newSecret}
                onChange={(event) => setNewSecret(event.target.checked)}
                className="accent-accent-solid"
              />
              设为敏感信息
            </label>
            <button
              type="submit"
              className="flex h-7 w-full items-center justify-center gap-1 rounded-lg border border-dashed border-border font-label-md text-label-md text-text-secondary hover:border-accent hover:text-accent"
            >
              + 新增参数
            </button>
          </form>
        </section>

        <section className="border-t border-border/60 pt-space-sm">
          <div className="mb-space-sm flex items-center justify-between">
            <span className="font-label-sm text-label-sm text-text-secondary">共享素材</span>
            <span className="font-mono-sm text-mono-sm text-text-muted">{assets.length}</span>
          </div>
          <div className="space-y-space-sm">
            {orderedAssets.map((asset) => (
              <div
                key={asset.slotId}
                data-rail-key={`asset:${asset.slotId}`}
                ref={(el) => {
                  if (props.highlightKey === asset.slotId) pulseElRef.current = el;
                }}
                className={`group rounded-lg p-space-sm transition-colors ${
                  asset.uploaded
                    ? `border border-border bg-surface hover:bg-surface-sunken/50 ${highlight(asset.slotId)}`
                    : `border-2 border-dashed border-warning bg-warning-soft/20 ${highlight(asset.slotId)}`
                }`}
              >
                <div className="mb-1 flex items-center justify-between gap-1">
                  <div className="flex min-w-0 items-center gap-1">
                    <Icon
                      name={asset.uploaded ? 'description' : 'upload_file'}
                      size={14}
                      className={asset.uploaded ? 'text-text-secondary' : 'text-warning-ink'}
                    />
                    <span className="truncate font-label-md text-label-md font-medium text-text-primary">
                      {asset.name}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5 opacity-70 group-hover:opacity-100">
                    {asset.uploaded ? (
                      <button
                        type="button"
                        aria-label={`替换 ${asset.name}`}
                        onClick={() =>
                          pickFiles(false, (files) => {
                            const file = files[0];
                            if (file !== undefined) {
                              onUploadAssets([file], {
                                replaceSlotId: asset.slotId,
                                name: asset.name,
                                purpose: asset.purpose,
                              });
                            }
                          })
                        }
                        className="flex h-5 w-5 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken"
                      >
                        <Icon name="sync" size={13} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      aria-label={`删除素材 ${asset.name}`}
                      onClick={() => onChange(withoutAsset(snapshot, asset.slotId))}
                      className="flex h-5 w-5 items-center justify-center rounded text-text-secondary hover:bg-danger-soft hover:text-danger"
                    >
                      <Icon name="delete" size={13} />
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-body-sm text-body-sm text-text-secondary">
                  {asset.uploaded ? (
                    <>
                      <span className="font-mono-sm text-mono-sm text-text-muted">
                        {asset.mimeType ?? '文件'}
                      </span>
                      {formatBytes(asset.sizeBytes) === '' ? null : (
                        <span className="font-mono-sm text-mono-sm text-text-muted">
                          {formatBytes(asset.sizeBytes)}
                        </span>
                      )}
                    </>
                  ) : (
                    <span className="text-warning-ink">待上传</span>
                  )}
                  {asset.purpose === undefined || asset.purpose === '' ? null : (
                    <span className="min-w-0 truncate">{asset.purpose}</span>
                  )}
                </div>
                {asset.uploaded ? null : (
                  <button
                    type="button"
                    onClick={() =>
                      pickFiles(false, (files) => {
                        const file = files[0];
                        if (file !== undefined) {
                          onUploadAssets([file], {
                            slotId: asset.slotId,
                            name: asset.name,
                            purpose: asset.purpose,
                          });
                        }
                      })
                    }
                    className="mt-1.5 flex h-7 w-full items-center justify-center gap-1 rounded-lg border border-dashed border-warning font-label-md text-label-md text-warning-ink hover:bg-warning-soft"
                  >
                    <Icon name="upload_file" size={13} />
                    上传文件
                  </button>
                )}
              </div>
            ))}
          </div>

          {addingSlot ? (
            <div className="mt-space-sm space-y-1.5 rounded-lg border border-dashed border-border p-space-sm">
              <input
                value={slotName}
                onChange={(event) => setSlotName(event.target.value)}
                placeholder="素材名称（如 品牌手册）"
                aria-label="新素材位名称"
                className="h-7 w-full rounded-lg border border-border bg-transparent px-2 font-label-md text-label-md text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
              />
              <input
                value={slotPurpose}
                onChange={(event) => setSlotPurpose(event.target.value)}
                placeholder="用途说明（可选）"
                aria-label="新素材位用途"
                className="h-7 w-full rounded-lg border border-border bg-transparent px-2 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
              />
              <div className="flex justify-end gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setAddingSlot(false);
                    setSlotName('');
                    setSlotPurpose('');
                  }}
                  className="h-6 rounded border border-border px-2 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const name = slotName.trim();
                    if (name === '') return;
                    onChange(
                      withPendingAsset(snapshot, {
                        slotId: randomSlotId(),
                        name,
                        purpose: slotPurpose.trim(),
                      }),
                    );
                    setAddingSlot(false);
                    setSlotName('');
                    setSlotPurpose('');
                  }}
                  className="h-6 rounded bg-accent-solid px-2 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover"
                >
                  新建素材位
                </button>
              </div>
            </div>
          ) : null}

          <div className="mt-space-sm flex gap-1">
            <button
              type="button"
              onClick={() => pickFiles(true, (files) => onUploadAssets(files))}
              className="flex h-7 flex-1 items-center justify-center gap-1 rounded-lg border border-dashed border-border font-label-md text-label-md text-text-secondary transition-colors hover:border-accent hover:bg-surface-sunken hover:text-accent"
            >
              <Icon name="upload_file" size={13} />+ 上传（可多选）
            </button>
            <button
              type="button"
              onClick={() => setAddingSlot(true)}
              className="flex h-7 shrink-0 items-center justify-center gap-1 rounded-lg border border-dashed border-border px-2 font-label-md text-label-md text-text-secondary transition-colors hover:border-accent hover:bg-surface-sunken hover:text-accent"
            >
              + 待上传位
            </button>
          </div>
        </section>
      </fieldset>
    </aside>
  );
}

function parseValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    // Prose is a string, not a parse failure.
    return raw;
  }
}
