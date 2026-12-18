import { useEffect, useRef, useState } from 'react';
import type { ArtifactEnvelope, ArtifactPreviewResponse } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { formatBytes } from '@secondloop/ui-canvas';
import { ReviewModalShell } from './ReviewModalShell.js';
import { ReviewModalFooter } from './ReviewModalFooter.js';

/**
 * The centered image review.
 *
 * Three image shapes share this modal: a single image, a set of sibling candidates from one
 * upstream step (compared side by side and picked with `branch_select`), and a `list`/album
 * artifact whose `mediaUrls` carry several pictures. The album is the piece the old card got
 * wrong — it only ever showed the first picture, so a step that produced six covers looked
 * like it produced one. The thumbnail strip here browses every one ("第 X / N 张").
 */
export interface ImageReviewModalProps {
  label: string;
  candidates: ReadonlyArray<{
    nodeId: string;
    label: string;
    artifact: ArtifactEnvelope | null;
    preview: ArtifactPreviewResponse | null;
    current: boolean;
  }>;
  activeNodeId: string;
  manual: boolean;
  waitingApproval: boolean;
  /** 该节点是否存在不可变 AI 原稿；接力后手改的产物无原稿，不显示「恢复 AI 原图」。 */
  hasAiOriginal?: boolean;
  sourceLabel?: string;
  onSelect(nodeId: string): void;
  onApprove(nodeId: string): void;
  onReject(nodeId: string, instruction: string): void;
  onReplace(nodeId: string, file: File): void;
  onRestore(nodeId: string): void;
  onClose(): void;
  busy: boolean;
}

/** Every picture in an image artifact, from the album fields when present else the single URL. */
export function albumUrls(preview: ArtifactPreviewResponse | null | undefined): string[] {
  if (preview === null || preview === undefined) return [];
  if (preview.mediaUrls !== undefined && preview.mediaUrls.length > 0) return preview.mediaUrls;
  return preview.url === undefined || preview.url === '' ? [] : [preview.url];
}

export function ImageReviewModal(props: ImageReviewModalProps) {
  const [zoom, setZoom] = useState(100);
  const [index, setIndex] = useState(0);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const active = props.candidates.find((candidate) => candidate.nodeId === props.activeNodeId);
  const album = albumUrls(active?.preview ?? null);

  useEffect(() => {
    setIndex(0);
  }, [props.activeNodeId]);

  const currentImage = album[Math.min(index, album.length - 1)];

  return (
    <ReviewModalShell
      icon="image"
      title={props.label}
      dirty={false}
      onRequestClose={props.onClose}
      maxWidthClass="max-w-[1100px]"
      badges={
        <>
          {props.waitingApproval ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-warning-soft px-2 py-0.5 font-label-sm text-label-sm text-warning-ink">
              <span className="h-1.5 w-1.5 rounded-full bg-warning" />
              待拍板
            </span>
          ) : null}
          {props.manual ? (
            <span className="inline-flex shrink-0 items-center rounded-lg bg-surface-sunken px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
              手动改稿
            </span>
          ) : null}
        </>
      }
      sourceLabel={props.sourceLabel}
      footer={
        <ReviewModalFooter
          waitingApproval={props.waitingApproval}
          busy={props.busy}
          manual={props.manual}
          hasAiOriginal={props.hasAiOriginal === true}
          canSave={false}
          changed={false}
          downloadUrl={active?.preview?.url}
          onApprove={() => {
            props.onApprove(props.activeNodeId);
            props.onClose();
          }}
          onReject={(instruction) => {
            props.onReject(props.activeNodeId, instruction);
            props.onClose();
          }}
          onRestore={() => {
            props.onRestore(props.activeNodeId);
            props.onClose();
          }}
          onClose={props.onClose}
        />
      }
    >
      <main className="flex h-full w-[68%] min-w-0 flex-col overflow-hidden bg-surface-sunken/40">
        {props.candidates.length > 1 ? (
          <div className="flex shrink-0 gap-2 overflow-x-auto border-b border-border px-4 py-2">
            {props.candidates.map((candidate) => {
              const isActive = candidate.nodeId === props.activeNodeId;
              return (
                <button
                  key={candidate.nodeId}
                  type="button"
                  onClick={() => props.onSelect(candidate.nodeId)}
                  className={`flex shrink-0 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors ${
                    isActive ? 'border-accent bg-surface' : 'border-border bg-surface hover:border-text-muted'
                  }`}
                >
                  <span className="max-w-[140px] truncate font-label-sm text-label-sm text-text-primary">
                    {candidate.label}
                  </span>
                  {candidate.current ? (
                    <span className="shrink-0 rounded bg-accent-soft px-1.5 font-label-sm text-label-sm text-accent-ink">
                      当前
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : null}

        <div className="flex flex-1 items-center justify-center overflow-auto p-3">
          {currentImage === undefined ? (
            <span className="font-body-sm text-body-sm text-text-muted">预览未就绪</span>
          ) : (
            <img
              alt={active?.label ?? props.label}
              src={currentImage}
              style={{ transform: `scale(${String(zoom / 100)})`, transformOrigin: 'center' }}
              className="max-h-[52vh] max-w-full object-contain transition-transform"
            />
          )}
        </div>

        {album.length > 1 ? (
          <div className="shrink-0 border-t border-border bg-surface px-3 py-2">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="font-label-sm text-label-sm text-text-secondary">
                第 {index + 1} / {album.length} 张
              </span>
            </div>
            <div className="flex gap-1.5 overflow-x-auto">
              {album.map((url, thumbIndex) => (
                <button
                  key={`${url}-${String(thumbIndex)}`}
                  type="button"
                  aria-label={`查看第 ${thumbIndex + 1} 张`}
                  onClick={() => setIndex(thumbIndex)}
                  className={`h-12 w-12 shrink-0 overflow-hidden rounded-md border ${
                    thumbIndex === index ? 'border-2 border-accent' : 'border-border'
                  }`}
                >
                  <img alt="" src={url} className="h-full w-full object-cover" />
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </main>

      <aside className="flex w-[32%] shrink-0 flex-col gap-space-lg overflow-y-auto border-l border-border bg-surface-sunken/60 p-space-xl">
        <section>
          <h3 className="mb-space-sm font-label-sm text-label-sm text-text-secondary">缩放检查</h3>
          <div className="flex items-center gap-2">
            <input
              type="range"
              min={50}
              max={300}
              value={zoom}
              onChange={(event) => setZoom(Number(event.target.value))}
              className="flex-1"
            />
            <span className="w-10 shrink-0 text-right font-mono-sm text-mono-sm text-text-primary">
              {zoom}%
            </span>
          </div>
        </section>

        <section className="border-t border-border/60 pt-space-md">
          <h3 className="mb-space-sm font-label-sm text-label-sm text-text-secondary">替换与恢复</h3>
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file !== undefined) props.onReplace(props.activeNodeId, file);
              event.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInput.current?.click()}
            className="flex h-8 w-full items-center justify-center gap-1 rounded-lg border border-border bg-surface font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
          >
            <Icon name="upload_file" size={14} className="text-text-secondary" />
            <span>上传本地图片替换</span>
          </button>
          {props.hasAiOriginal === true && props.manual ? (
            <button
              type="button"
              onClick={() => props.onRestore(props.activeNodeId)}
              className="mt-1.5 flex h-8 w-full items-center justify-center rounded-lg border border-border bg-surface font-label-md text-label-md text-text-secondary hover:bg-surface-sunken"
            >
              恢复 AI 原图
            </button>
          ) : null}
        </section>

        <section className="border-t border-border/60 pt-space-md">
          <h3 className="mb-space-sm font-label-sm text-label-sm text-text-secondary">说明</h3>
          <p className="font-body-sm leading-snug text-body-sm text-text-muted">
            {active?.artifact === null
              ? '这个分支还没有产出图片。'
              : props.manual
                ? '当前方案是手动替换图，放行后下游会直接消费这一版。'
                : '采纳后落选分支会折叠为剪枝态，需要时可展开找回。'}
          </p>
          {active?.artifact === null || active?.artifact === undefined ? null : (
            <p className="mt-2 font-mono-sm text-mono-sm text-text-secondary">
              {formatBytes(active.artifact.sizeBytes)}
            </p>
          )}
        </section>
      </aside>
    </ReviewModalShell>
  );
}
