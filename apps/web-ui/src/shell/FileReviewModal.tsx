import { useRef } from 'react';
import { Icon } from '../icons/Icon.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

/**
 * Full-screen review for a file artifact (a PDF today).
 *
 * The other two modals review by *content*: an image by comparing pictures, a text by
 * reading and editing words. A PDF has neither — the operator's judgement is "does this
 * look right as a document", and the honest way to answer that is the browser's own viewer,
 * not a re-implementation. So this embeds the signed object URL in an `<iframe>` and adds
 * nothing but the decision controls.
 *
 * Before this existed the card still showed a 全屏审校 button for a file artifact, and the
 * dispatcher fell through every branch and returned `null`: the click was swallowed with no
 * modal and no error.
 */
export interface FileReviewModalProps {
  label: string;
  /** Signed download URL for the file body, already present on every preview. */
  url: string | undefined;
  fileName: string;
  sizeLabel: string | undefined;
  manual: boolean;
  completed: boolean;
  busy: boolean;
  onApprove(): void;
  onReject(): void;
  onClose(): void;
}

export function FileReviewModal(props: FileReviewModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={`全屏审校：${props.label}`}
      className="fixed inset-0 z-50 flex flex-col bg-canvas/80 backdrop-blur-sm"
    >
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-border bg-surface-raised px-space-lg">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="picture_as_pdf" size={16} className="shrink-0 text-danger" />
          <span className="truncate font-title-md text-title-md text-text-primary">{props.label}</span>
          <span className="shrink-0 truncate font-body-sm text-body-sm text-text-secondary">
            {props.fileName}
            {props.sizeLabel === undefined ? '' : ` · ${props.sizeLabel}`}
          </span>
          {props.manual ? (
            <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 font-label-sm text-label-sm text-accent">
              手动改稿
            </span>
          ) : null}
        </div>
        <button
          type="button"
          aria-label="关闭"
          onClick={props.onClose}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
        >
          <Icon name="close" size={18} />
        </button>
      </header>

      <div className="min-h-0 flex-1 p-space-lg">
        {props.url === undefined ? (
          <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-border font-body-md text-body-md text-text-secondary">
            尚未读取文件正文
          </div>
        ) : (
          // The browser's built-in viewer: pdf.js in Chrome/Edge, Preview in Safari. `title`
          // is what assistive tech announces for the embed.
          <iframe
            title={props.label}
            src={props.url}
            className="h-full w-full rounded-xl border border-border bg-surface"
          />
        )}
      </div>

      <footer className="flex h-14 shrink-0 items-center justify-end gap-2 border-t border-border bg-surface-raised px-space-lg">
        <button
          type="button"
          disabled={props.busy}
          onClick={props.onReject}
          className="h-8 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
        >
          驳回重跑
        </button>
        <button
          type="button"
          disabled={props.busy || !props.completed}
          onClick={props.onApprove}
          className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
        >
          采纳放行
        </button>
      </footer>
    </div>
  );
}
