import { useRef, useState } from 'react';
import type { ArtifactEnvelope, ArtifactPreviewResponse } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { formatBytes } from '@secondloop/ui-canvas';
import { ReviewModalShell } from './ReviewModalShell.js';
import { ReviewModalFooter } from './ReviewModalFooter.js';
import { ReadOnlyNoticeBanner } from './artifact-review/ReadOnlyNoticeBanner.js';
import { ImageBody } from './artifact-review/bodies.js';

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
  /** 只读查看：展示只读横幅，并禁用选分支 / 替换 / 恢复 / 采纳放行 / 驳回。 */
  readOnly?: boolean;
}

/** Every picture in an image artifact, from the album fields when present else the single URL. */
export function albumUrls(preview: ArtifactPreviewResponse | null | undefined): string[] {
  if (preview === null || preview === undefined) return [];
  if (preview.mediaUrls !== undefined && preview.mediaUrls.length > 0) return preview.mediaUrls;
  return preview.url === undefined || preview.url === '' ? [] : [preview.url];
}

export function ImageReviewModal(props: ImageReviewModalProps) {
  const readOnly = props.readOnly === true;
  const fileInput = useRef<HTMLInputElement | null>(null);

  const active = props.candidates.find((candidate) => candidate.nodeId === props.activeNodeId);
  const album = albumUrls(active?.preview ?? null);
  // Mirror the album's currently selected URL so the footer download follows the same picture
  // as the body download. `ImageBody` is the single source of truth: it reports the first
  // picture on mount (and on every album/branch change) via `onActiveUrlChange`, so there is
  // no parent effect to race it. Only when the album is genuinely empty do we fall back to the
  // preview's primary URL.
  const [activeUrl, setActiveUrl] = useState<string | undefined>(undefined);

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
              待确认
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
          readOnly={readOnly}
          waitingApproval={props.waitingApproval}
          busy={props.busy}
          manual={props.manual}
          hasAiOriginal={props.hasAiOriginal === true}
          canSave={false}
          changed={false}
          downloadUrl={activeUrl ?? (album.length === 0 ? active?.preview?.url : undefined)}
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
        {readOnly ? (
          <div className="shrink-0 px-4 pt-3">
            <ReadOnlyNoticeBanner />
          </div>
        ) : null}
        {props.candidates.length > 1 ? (
          <div className="flex shrink-0 gap-2 overflow-x-auto border-b border-border px-4 py-2">
            {props.candidates.map((candidate) => {
              const isActive = candidate.nodeId === props.activeNodeId;
              return (
                <button
                  key={candidate.nodeId}
                  type="button"
                  disabled={readOnly}
                  onClick={() => props.onSelect(candidate.nodeId)}
                  className={`flex shrink-0 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors disabled:opacity-50 ${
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

        <div className="min-h-0 flex-1 p-3">
          <ImageBody
            urls={album}
            label={active?.label ?? props.label}
            showCounter
            resetKey={props.activeNodeId}
            onActiveUrlChange={setActiveUrl}
          />
        </div>
      </main>

      <aside className="flex w-[32%] shrink-0 flex-col gap-space-lg overflow-y-auto border-l border-border bg-surface-sunken/60 p-space-xl">
        <section>
          <h3 className="mb-space-sm font-label-sm text-label-sm text-text-secondary">替换与恢复</h3>
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            disabled={readOnly}
            className="hidden"
            onChange={(event) => {
              if (readOnly) return;
              const file = event.target.files?.[0];
              if (file !== undefined) props.onReplace(props.activeNodeId, file);
              event.target.value = '';
            }}
          />
          <button
            type="button"
            disabled={readOnly}
            onClick={() => fileInput.current?.click()}
            className="flex h-8 w-full items-center justify-center gap-1 rounded-lg border border-border bg-surface font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
          >
            <Icon name="upload_file" size={14} className="text-text-secondary" />
            <span>上传本地图片替换</span>
          </button>
          {props.hasAiOriginal === true && props.manual && !readOnly ? (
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
