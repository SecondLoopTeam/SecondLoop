/**
 * The right-hand reference column shared by the text and JSON review modals.
 *
 * Two groups: the two-hop upstream artifacts (label + a readable body) and the shared
 * blackboard settings the step reads, plus (Issue #33) a read-only list of the shared
 * material files. Pulled into one component because the text and JSON screens carry the
 * identical column — keeping two copies is how one drifts from the other.
 *
 * An upstream body is drawn by the same shared `ArtifactPreview` the canvas card and the
 * inspector drawer use, at `reference` density: a markdown upstream is typeset (a real table
 * instead of a row of pipes), a JSON one is summarised from its *complete* parsed value
 * (counts and first values, `列表 · 20 项`), and a malformed JSON one degrades to its raw text
 * with the shared fixed notice. Passing the body whole — not the old 240-character cut that
 * sliced a legal upstream document in the middle of a bracket — is what keeps a valid payload
 * from arriving already malformed.
 *
 * The sidebar must never surface a sensitive plaintext: callers pass already-masked
 * `sharedSettings` (a secret shows `••••••••（敏感已隐藏）`), and this component renders the
 * string it is given verbatim.
 */
import { useState } from 'react';
import type { MediaKind } from '@secondloop/core';
import { ArtifactPreview, describeNode } from '@secondloop/ui-canvas';
import type { ArtifactPreviewView } from '@secondloop/ui-canvas';

export interface SharedAssetView {
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  purpose?: string;
  uploaded: boolean;
}

/** One upstream artifact, carried whole: body text, parsed JSON, or a thumbnail. */
export interface UpstreamReferenceView {
  label: string;
  /** The artifact's complete body text; markdown is typeset, plain text is line-clamped. */
  value: string;
  thumbnailUrl?: string;
  /** Which media the artifact is, so the body can pick its readable form. */
  media?: MediaKind;
  /** The complete parsed JSON, never a truncated fragment. */
  json?: unknown;
  /** The upstream body is still being fetched; `value` carries no body yet. */
  loading?: boolean;
  /** The upstream preview request failed; `value` carries no body. */
  error?: string;
}

export interface ReviewReferenceSidebarProps {
  upstream: ReadonlyArray<UpstreamReferenceView>;
  sharedSettings: ReadonlyArray<{ key: string; value: string }>;
  /** Read-only shared material list; omitted by callers that predate Issue #33. */
  sharedAssets?: ReadonlyArray<SharedAssetView>;
}

function formatAssetBytes(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  return `${(kb / 1024).toFixed(kb / 1024 < 10 ? 1 : 0)} MB`;
}

function assetMetaLine(asset: SharedAssetView): string {
  const parts = [asset.mimeType ?? '文件', formatAssetBytes(asset.sizeBytes)].filter(
    (part) => part !== '',
  );
  return parts.join(' · ');
}

/**
 * A one-press copy of a shared-setting value.
 *
 * The shared blackboard carries opaque tokens (`douyinAccount`, an external open id) that an
 * operator needs to paste elsewhere; the copy affordance is the whole reason the long value
 * may wrap instead of being clamped. Clipboard refusal is the browser's call and is a silent
 * no-op, so the button never throws.
 */
function SharedSettingCopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      data-copy-shared-setting="true"
      aria-label={`复制 ${value}`}
      onClick={() => {
        if (typeof navigator === 'undefined') return;
        const clipboard = navigator.clipboard;
        if (clipboard === undefined) return;
        void clipboard.writeText(value).catch(() => undefined);
        setCopied(true);
        globalThis.setTimeout(() => setCopied(false), 1200);
      }}
      className="shrink-0 rounded-[3px] bg-surface px-1 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
    >
      {copied ? '已复制' : '复制'}
    </button>
  );
}

/**
 * The `ArtifactPreviewView` an upstream artifact hands the shared renderer.
 *
 * Only JSON and markdown need a real decision here; every other media is plain prose (an
 * image still gets its thumbnail drawn beside this body by the caller). A JSON artifact is
 * malformed only when an *actual body* arrived and could not be parsed; a body that is
 * still loading or whose request failed is not malformed and must never show the
 * 「JSON 格式异常」notice — those two states are drawn as loading / error instead.
 */
function upstreamPreviewView(entry: UpstreamReferenceView): ArtifactPreviewView {
  const loading = entry.loading === true;
  const base: ArtifactPreviewView = {
    kind: 'text',
    sizeLabel: '',
    loading,
    fromCache: false,
    ...(entry.media === undefined ? {} : { media: entry.media }),
    content: entry.value,
    ...(entry.error === undefined ? {} : { error: entry.error }),
  };
  // 加载中 / 已失败：共享渲染器分别画「读取中」和错误态，不进入 JSON 畸形判定。
  if (loading || entry.error !== undefined) return base;
  if (entry.json !== undefined) {
    return {
      ...base,
      kind: 'json',
      jsonShape: describeNode(entry.json),
      jsonValue: entry.json,
    };
  }
  if (entry.media === 'json' && entry.value.trim() !== '') {
    return { ...base, kind: 'json', jsonInvalid: true };
  }
  return base;
}

export function ReviewReferenceSidebar(props: ReviewReferenceSidebarProps) {
  const sharedAssets = props.sharedAssets ?? [];
  return (
    <aside className="flex h-full w-[35%] flex-col gap-space-lg overflow-y-auto border-l border-border bg-surface-sunken/60 p-space-xl">
      {props.upstream.length === 0 ? null : (
        <section className="space-y-space-sm">
          <h3 className="font-label-md text-label-md text-text-secondary">上游参考资料</h3>
          {props.upstream.map((entry) => (
            <div key={entry.label} className="rounded-xl border border-border/80 bg-surface p-3">
              <div className="flex items-start gap-2.5">
                {entry.thumbnailUrl === undefined ? null : (
                  <img
                    alt=""
                    src={entry.thumbnailUrl}
                    className="h-[74px] w-14 shrink-0 rounded-lg border border-border/60 object-cover"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-title-md text-title-md text-text-primary">
                    {entry.label}
                  </div>
                  <ArtifactPreview view={upstreamPreviewView(entry)} density="reference" />
                </div>
              </div>
            </div>
          ))}
        </section>
      )}

      <section className="space-y-space-sm">
        <h3 className="font-label-md text-label-md text-text-secondary">共享设定</h3>
        <div className="divide-y divide-border/40 overflow-hidden rounded-xl border border-border/80 bg-surface">
          {props.sharedSettings.length === 0 ? (
            <p className="px-3.5 py-2.5 font-body-sm text-body-sm text-text-muted">
              没有共享设定。
            </p>
          ) : (
            props.sharedSettings.map((entry) => (
              <div key={entry.key} className="flex items-start justify-between gap-3 px-3.5 py-2.5">
                <span className="shrink-0 font-body-sm text-body-sm text-text-secondary">
                  {entry.key}
                </span>
                <div className="flex min-w-0 flex-1 items-start justify-end gap-2">
                  <span
                    data-shared-setting-value="true"
                    className="min-w-0 break-all text-left font-body-sm text-body-sm text-text-primary"
                  >
                    {entry.value}
                  </span>
                  <SharedSettingCopyButton value={entry.value} />
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      {sharedAssets.length === 0 ? null : (
        <section className="space-y-space-sm">
          <h3 className="font-label-md text-label-md text-text-secondary">共享素材</h3>
          <div className="divide-y divide-border/40 overflow-hidden rounded-xl border border-border/80 bg-surface">
            {sharedAssets.map((asset) => (
              <div key={asset.name} className="flex items-start justify-between gap-3 px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="truncate font-body-sm text-body-sm text-text-primary">
                    {asset.name}
                  </div>
                  <div className="font-mono-sm text-mono-sm text-text-muted">
                    {assetMetaLine(asset)}
                  </div>
                  {asset.purpose === undefined || asset.purpose === '' ? null : (
                    <div className="mt-0.5 line-clamp-2 font-body-sm text-body-sm text-text-secondary">
                      {asset.purpose}
                    </div>
                  )}
                </div>
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 font-label-sm text-label-sm ${
                    asset.uploaded
                      ? 'bg-success-soft text-success-ink'
                      : 'bg-warning-soft text-warning-ink'
                  }`}
                >
                  {asset.uploaded ? '已上传' : '待上传'}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </aside>
  );
}
