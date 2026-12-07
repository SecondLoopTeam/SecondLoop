import { useRef, useState } from 'react';
import type { ArtifactEnvelope, ArtifactPreviewResponse } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { formatBytes } from '@secondloop/ui-canvas';
import { useModalFocusTrap } from './useModalFocusTrap.js';

/**
 * The full-screen image branch review.
 *
 * Three things this modal must not do, each of which the design settled:
 *
 * 1. It does not mix media. An image review shows images; a text review is a separate
 *    modal with a separate body. A shared shell that branched on media would put a
 *    textarea next to a zoom control and make both worse.
 * 2. It does not offer two primary buttons. The primary is "adopt" until a local
 *    replacement exists, and then it becomes "use the replacement" — one button that
 *    changes its label, not two that compete.
 * 3. Replacing is reversible. The AI original is never overwritten, so "restore" is a
 *    delete of the manual row rather than an undo of a write.
 */

export interface ImageReviewModalProps {
  label: string;
  /** Every candidate in this fork, in graph order. */
  candidates: ReadonlyArray<{
    nodeId: string;
    label: string;
    artifact: ArtifactEnvelope | null;
    preview: ArtifactPreviewResponse | null;
    /** True for the one the operator would adopt by default. */
    current: boolean;
  }>;
  /** The node whose manual row the replace/restore buttons act on. */
  activeNodeId: string;
  /** Whether the active node currently has a manual (hand-replaced) artifact. */
  manual: boolean;
  onSelect(nodeId: string): void;
  onApprove(nodeId: string): void;
  onReject(nodeId: string, instruction: string): void;
  onReplace(nodeId: string, file: File): void;
  onRestore(nodeId: string): void;
  onClose(): void;
  busy: boolean;
}

export function ImageReviewModal(props: ImageReviewModalProps) {
  const [zoom, setZoom] = useState(100);
  const [rejectNote, setRejectNote] = useState('');
  const fileInput = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const active = props.candidates.find((candidate) => candidate.nodeId === props.activeNodeId);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/25 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="image-review-title"
        className="flex max-h-full w-full max-w-[1100px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <header className="flex items-start justify-between gap-space-md border-b border-border px-space-xl py-space-lg">
          <div className="flex flex-col gap-1">
            <h1 id="image-review-title" className="font-headline-md text-headline-md text-text-primary">
              {props.label} · 图片分支审校
            </h1>
            <p className="font-body-sm text-body-sm text-text-secondary">
              同一分叉的候选并排对比；可上传本地图片替换当前方案，替换后仍可恢复 AI 原图。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={props.onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="flex min-h-0 flex-1 gap-space-lg overflow-hidden px-space-xl py-space-lg">
          <div className="flex min-h-0 flex-1 gap-space-md overflow-x-auto">
            {props.candidates.map((candidate) => {
              const isActive = candidate.nodeId === props.activeNodeId;
              /*
               * The button's name is spelled out rather than read off its contents: the
               * contents change with preview loading (an unloaded candidate has no image),
               * and a name that says "暂无图片" for a candidate whose image exists is a lie
               * the operator has no way to check.
               */
              const sizeLabel =
                candidate.artifact === null ? '体积未知' : formatBytes(candidate.artifact.sizeBytes);
              return (
                <button
                  key={candidate.nodeId}
                  type="button"
                  aria-label={`${candidate.label}${candidate.current ? '（当前分支）' : ''}，${sizeLabel}`}
                  onClick={() => props.onSelect(candidate.nodeId)}
                  className={`flex min-w-[220px] flex-1 flex-col overflow-hidden rounded-xl border text-left transition-colors ${
                    isActive
                      ? 'border-2 border-accent ring-2 ring-accent/15'
                      : 'border-border hover:border-text-muted'
                  }`}
                >
                  <div className="flex h-8 items-center justify-between border-b border-border/60 bg-surface-sunken/40 px-space-sm">
                    <span className="truncate font-title-md text-title-md text-text-primary">
                      {candidate.label}
                    </span>
                    {candidate.current ? (
                      <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 font-label-sm text-label-sm text-accent">
                        当前
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-1 items-center justify-center overflow-hidden bg-surface-sunken p-2">
                    {candidate.preview === null ? (
                      <span className="font-body-sm text-body-sm text-text-muted">预览未就绪</span>
                    ) : (
                      <img
                        alt=""
                        src={candidate.preview.url}
                        style={{ transform: `scale(${String(zoom / 100)})` }}
                        className="max-h-[46vh] max-w-full object-contain transition-transform"
                      />
                    )}
                  </div>
                  <div className="flex items-center justify-between border-t border-border/60 px-2 py-1 font-label-sm text-label-sm text-text-secondary">
                    <span>{candidate.artifact === null ? '—' : formatBytes(candidate.artifact.sizeBytes)}</span>
                    {candidate.artifact?.origin === 'manual' ? (
                      <span className="rounded bg-accent-soft px-1.5 text-accent">手动改稿</span>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>

          <aside className="w-[240px] shrink-0 space-y-space-md">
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
                className="flex h-7 w-full items-center justify-center gap-1 rounded-lg border border-border bg-surface-raised font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
              >
                <Icon name="upload_file" size={14} className="text-text-secondary" />
                <span>上传本地图片替换</span>
              </button>
              {props.manual ? (
                <button
                  type="button"
                  onClick={() => props.onRestore(props.activeNodeId)}
                  className="mt-1.5 flex h-7 w-full items-center justify-center rounded-lg border border-border bg-surface-raised font-label-md text-label-md text-text-secondary hover:bg-surface-sunken"
                >
                  恢复 AI 原图
                </button>
              ) : null}
            </section>

            <section className="border-t border-border/60 pt-space-md">
              <h3 className="mb-space-sm font-label-sm text-label-sm text-text-secondary">拍板决定</h3>
              <label className="block">
                <span className="mb-1 block font-body-sm text-body-sm text-text-muted">
                  若驳回，填写修改意见供上游重跑参考
                </span>
                <textarea
                  value={rejectNote}
                  onChange={(event) => setRejectNote(event.target.value)}
                  rows={3}
                  placeholder="例如：光线再明亮一些、去掉背景杂物…"
                  className="w-full resize-none rounded-lg border border-border bg-surface-raised p-2 font-body-sm text-body-sm leading-relaxed text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                />
              </label>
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
            </section>
          </aside>
        </div>

        <footer className="flex items-center justify-between border-t border-border bg-surface-sunken/40 px-space-xl py-space-md">
          <button
            type="button"
            onClick={() => props.onReject(props.activeNodeId, rejectNote.trim())}
            disabled={props.busy}
            className="h-8 rounded-lg border border-danger/30 bg-danger-soft/30 px-3 font-label-md text-label-md text-danger hover:bg-danger-soft/60 disabled:opacity-40"
          >
            驳回并重跑上游
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={props.onClose}
              className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => {
                props.onApprove(props.activeNodeId);
                props.onClose();
              }}
              disabled={props.busy}
              className="h-8 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
            >
              {props.manual ? '使用替换图并放行' : '采纳当前方案并放行'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
