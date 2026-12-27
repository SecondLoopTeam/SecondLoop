import { useEffect, useState } from 'react';
import type { MediaKind } from '@secondloop/core';
import { formatBytes, MarkdownProse } from '@secondloop/ui-canvas';
import { Icon } from '../../icons/Icon.js';
import { isSafeArtifactUrl, openSafeUrl } from '../safe-url.js';
import { isInlinePdf, isSafeMediaUrl } from './media-safety.js';

/**
 * The reusable body renderers every artifact surface draws with (Issue #168, Spec P1).
 *
 * The six review modals used to each paint their own player / canvas / file card / prose
 * column. That is exactly how the "same" body drifts between the single-artifact review and
 * the multi-copy surface. These four components are the single implementation, called by both
 * `ArtifactContentPanel` (the shared dispatcher) and the four non-JSON single-artifact modals.
 * The modals keep their own toolbars, branch switch and write controls; the *body* is shared.
 */

const QUIET_CLASS =
  'h-8 rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken';

/** Readable prose: plain text stays literal / pre-wrapped, markdown is typeset as a document. */
export function MarkdownTextBody(props: { media?: MediaKind; text: string }) {
  if (props.text.trim() === '') {
    return <p className="font-body-sm text-body-sm text-text-muted">这个产物还没有正文。</p>;
  }
  if (props.media === 'text') {
    return (
      <div
        data-plain-text="true"
        className="whitespace-pre-wrap break-words font-body-md text-body-md leading-relaxed text-text-primary"
      >
        {props.text}
      </div>
    );
  }
  return <MarkdownProse content={props.text} density="drawer" />;
}

/**
 * Image body: a zoomable canvas, album thumbnails, an `X / N` counter and a download that
 * follows the *currently selected* picture (not a fixed primary URL). Unsafe URLs (`data:`,
 * `javascript:` …) are filtered out before they can reach an `<img src>`.
 */
export function ImageBody(props: {
  urls: string[];
  label: string;
  showCounter?: boolean;
  /** Changing this (e.g. the active branch node id) snaps the album back to the first picture. */
  resetKey?: string;
  /** Reports the currently selected safe URL so a caller can keep a footer download in sync. */
  onActiveUrlChange?(url: string | undefined): void;
}) {
  const album = props.urls.filter(isSafeMediaUrl);
  const [index, setIndex] = useState(0);
  const [zoom, setZoom] = useState(100);
  // Reset when the branch changes (`resetKey`) or when the album contents change, even if the
  // length stays the same (['a1','a2'] -> ['b1','b2']): comparing only `length` would leave the
  // selection pointing at the previous picture.
  const signature = album.join('\n');
  useEffect(() => setIndex(0), [props.resetKey, signature]);
  const safeIndex = Math.min(index, Math.max(0, album.length - 1));
  const current = album[safeIndex];
  useEffect(() => {
    props.onActiveUrlChange?.(current);
  }, [current, props.onActiveUrlChange]);

  return (
    <div className="flex h-full min-h-0 flex-col gap-2" data-artifact-body="image">
      <div className="flex shrink-0 items-center justify-between gap-2">
        <label className="flex items-center gap-2 font-label-sm text-label-sm text-text-secondary">
          缩放
          <input
            type="range"
            min={50}
            max={300}
            value={zoom}
            aria-label="缩放比例"
            onChange={(event) => setZoom(Number(event.target.value))}
            className="w-40"
          />
          <span className="w-10 text-right font-mono-sm text-mono-sm text-text-primary">{zoom}%</span>
        </label>
        {current === undefined ? null : (
          <button type="button" onClick={() => openSafeUrl(current)} className={`flex items-center gap-1 ${QUIET_CLASS}`}>
            <Icon name="download" size={14} />
            下载
          </button>
        )}
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-xl border border-border bg-surface-sunken/40 p-3">
        {current === undefined ? (
          <span className="font-body-sm text-body-sm text-text-muted">暂无图片</span>
        ) : (
          <img
            alt={props.label}
            src={current}
            style={{ transform: `scale(${String(zoom / 100)})`, transformOrigin: 'center' }}
            className="max-h-[52vh] max-w-full object-contain transition-transform"
          />
        )}
      </div>
      {album.length > 1 ? (
        <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto" data-image-album="true">
          {props.showCounter === true ? (
            <span className="shrink-0 pr-1 font-label-sm text-label-sm text-text-secondary">
              第 {safeIndex + 1} / {album.length} 张
            </span>
          ) : null}
          {album.map((url, thumbIndex) => (
            <button
              key={`${url}-${String(thumbIndex)}`}
              type="button"
              aria-label={`查看第 ${thumbIndex + 1} 张`}
              onClick={() => setIndex(thumbIndex)}
              className={`h-12 w-12 shrink-0 overflow-hidden rounded-md border ${
                thumbIndex === safeIndex ? 'border-2 border-accent' : 'border-border'
              }`}
            >
              <img alt="" src={url} className="h-full w-full object-cover" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Video / audio body: a native player plus an optional download. The stage uses the semantic
 * `bg-live-view-bg` token (a fixed near-black in both themes) and light placeholder copy, so a
 * missing-media hint stays legible on the light theme instead of white-on-white.
 */
export function MediaBody(props: { media: 'video' | 'audio'; url?: string; downloadUrl?: string }) {
  const isVideo = props.media === 'video';
  const safeUrl = isSafeMediaUrl(props.url) ? props.url : undefined;
  const safeDownload = isSafeMediaUrl(props.downloadUrl) ? props.downloadUrl : undefined;
  return (
    <div className="flex h-full min-h-0 flex-col gap-2" data-artifact-body={props.media}>
      <div className="flex shrink-0 items-center justify-end">
        {safeDownload === undefined ? null : (
          <button type="button" onClick={() => openSafeUrl(safeDownload)} className={`flex items-center gap-1 ${QUIET_CLASS}`}>
            <Icon name="download" size={14} />
            下载
          </button>
        )}
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl border border-border bg-live-view-bg">
        {safeUrl === undefined ? (
          <div className="flex h-40 items-center justify-center font-body-md text-body-md text-white/70">
            尚未读取{isVideo ? '视频' : '音频'}正文
          </div>
        ) : isVideo ? (
          <video className="max-h-[52vh] w-full bg-live-view-bg object-contain" src={safeUrl} controls preload="metadata" />
        ) : (
          <div className="flex w-full items-center justify-center bg-surface p-6">
            <audio className="w-full" src={safeUrl} controls preload="metadata" />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * File / bundle body: an inline PDF frame only when the URL is same-origin *and* the MIME is
 * explicitly `application/pdf`; otherwise a download card. An `text/html` upload named `a.pdf`
 * is never framed.
 */
export function FileBundleBody(props: {
  url?: string;
  fileName?: string;
  mimeType?: string;
  sizeLabel?: string;
  sizeBytes?: number;
}) {
  const safeDownload = isSafeArtifactUrl(props.url) ? props.url : undefined;
  const inline = isInlinePdf({ url: props.url, mimeType: props.mimeType, fileName: props.fileName });
  const fileName = props.fileName ?? '文件';
  const sizeLabel = props.sizeLabel ?? (props.sizeBytes === undefined ? undefined : formatBytes(props.sizeBytes));

  return (
    <div className="h-full min-h-0 overflow-hidden" data-artifact-body="file">
      {inline && props.url !== undefined ? (
        <iframe title={fileName} src={props.url} className="h-full w-full rounded-xl border border-border bg-surface" />
      ) : (
        <div className="flex h-full flex-col items-center justify-center gap-space-md rounded-xl border border-dashed border-border p-space-lg text-center">
          <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-surface-sunken text-text-secondary">
            <Icon name="description" size={28} />
          </span>
          <div className="min-w-0">
            <p className="truncate font-title-md text-title-md text-text-primary">{fileName}</p>
            {sizeLabel === undefined ? null : (
              <p className="mt-1 font-body-sm text-body-sm text-text-secondary">{sizeLabel}</p>
            )}
            <p className="mt-1 font-body-sm text-body-sm text-text-muted">出于安全考虑，非 PDF 文件仅供下载查看。</p>
          </div>
          {safeDownload === undefined ? null : (
            <button
              type="button"
              onClick={() => openSafeUrl(safeDownload)}
              className="flex h-9 items-center gap-1.5 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
            >
              <Icon name="download" size={16} />
              下载文件
            </button>
          )}
        </div>
      )}
    </div>
  );
}
