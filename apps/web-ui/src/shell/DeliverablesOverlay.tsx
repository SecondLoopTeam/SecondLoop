import { useEffect, useRef } from 'react';
import type { DeliverableEntry } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import { formatBytes } from '@secondloop/ui-canvas';

/**
 * The deliverables overlay.
 *
 * A read-only receipt of what a run produced, plus the ways to take it away: copy the text,
 * open one file, or take all of them as one archive.
 *
 * "预览" opens the file rather than rendering it in the overlay: the card already shows the
 * artifact, and a second rendering of the same image would only be a place for the two to
 * disagree. Opening the signed URL in a tab keeps one rendering.
 *
 * The row order is the graph's own order, not alphabetical: a deliverable list that
 * reshuffles when a step is renamed is a list an operator has to re-read every time.
 */

export interface DeliverablesOverlayProps {
  runLabel: string;
  deliverables: readonly DeliverableEntry[];
  onDownloadOne(deliverable: DeliverableEntry): void;
  /** Opens the artifact in a tab, which is what the design's "预览" button does. */
  onPreviewOne(deliverable: DeliverableEntry): void;
  /** Copies the artifact body; text deliverables only, so it is omitted for images. */
  onCopyOne(deliverable: DeliverableEntry): void;
  onDownloadZip(): void;
  onClose(): void;
}

export function DeliverablesOverlay(props: DeliverablesOverlayProps) {
  // Same rule as every other modal in the workbench: Esc closes it. Without this the drawer
  // was the one overlay a keyboard operator could not dismiss.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [props.onClose]);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/20 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="deliverables-title"
        className="flex max-h-full w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <header className="flex items-start justify-between gap-space-md border-b border-border px-space-xl py-space-lg">
          <div className="flex flex-col gap-1">
            <h1 id="deliverables-title" className="font-headline-md text-headline-md text-text-primary">
              交付物 · {props.runLabel}
            </h1>
            <p className="font-body-sm text-body-sm text-text-secondary">
              只列本次运行产出的交付物；手动改稿的版本会覆盖同名项。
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

        <div className="flex-1 overflow-y-auto px-space-xl py-space-lg">
          {props.deliverables.length === 0 ? (
            <p className="font-body-sm text-body-sm text-text-muted">
              这次运行还没有交付物。把某个产物标为交付物，或等运行产出后再来看。
            </p>
          ) : (
            <ul className="space-y-1.5">
              {props.deliverables.map((entry) => (
                <li
                  key={entry.artifactId}
                  className="flex items-center justify-between gap-space-sm rounded-lg border border-border/60 bg-surface-raised px-space-sm py-2"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Icon
                      name={entry.mimeType.startsWith('image/') ? 'image' : 'description'}
                      size={15}
                      className="shrink-0 text-text-secondary"
                    />
                    <div className="min-w-0">
                      <div className="truncate font-label-md text-label-md text-text-primary">
                        {entry.name}
                      </div>
                      <div className="truncate font-mono-sm text-mono-sm text-text-muted">
                        {entry.mimeType} · {formatBytes(entry.sizeBytes)}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {entry.mimeType.startsWith('image/') ? (
                      <button
                        type="button"
                        onClick={() => props.onPreviewOne(entry)}
                        className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                      >
                        <Icon name="image" size={13} className="text-text-secondary" />
                        <span>预览</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => props.onCopyOne(entry)}
                        className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                      >
                        <Icon name="content_copy" size={13} className="text-text-secondary" />
                        <span>复制</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => props.onDownloadOne(entry)}
                      className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                    >
                      <Icon name="download" size={13} className="text-text-secondary" />
                      <span>下载</span>
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <footer className="flex items-center justify-between border-t border-border bg-surface-sunken/40 px-space-xl py-space-md">
          <span className="font-body-sm text-body-sm text-text-secondary">
            共 {props.deliverables.length} 项
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={props.onClose}
              className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              关闭
            </button>
            <button
              type="button"
              onClick={props.onDownloadZip}
              disabled={props.deliverables.length === 0}
              className="flex h-8 items-center gap-1.5 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
            >
              <Icon name="download" size={14} />
              <span>一键下载全部（ZIP）</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
