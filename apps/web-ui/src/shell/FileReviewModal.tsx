import { useRef } from 'react';
import { Icon } from '../icons/Icon.js';
import { ReviewModalShell } from './ReviewModalShell.js';
import { ReviewModalFooter } from './ReviewModalFooter.js';

/**
 * The centered document review for a file artifact (a PDF today).
 *
 * The other media review by content — text by reading, images by looking. A PDF has neither;
 * the honest preview is the browser's own viewer, so the body is a large `<iframe>` and the
 * decision controls are the shared footer. This replaces the old full-screen layout that had a
 * reversed `disabled` flag: it gated 「采纳放行」 on `!completed`, which locked the button in the
 * exact state (a node awaiting approval) where the operator needed it. The shared footer keys
 * the decision on `waitingApproval`, so both 「采纳放行」 and 「打回重做」 are live while waiting.
 */
export interface FileReviewModalProps {
  label: string;
  /** Signed download URL for the file body, already present on every preview. */
  url: string | undefined;
  fileName: string;
  sizeLabel: string | undefined;
  manual: boolean;
  waitingApproval: boolean;
  sourceLabel?: string;
  busy: boolean;
  onApprove(): void;
  onReject(instruction: string): void;
  onReplace?(file: File): void;
  onRestore?(): void;
  onClose(): void;
}

export function FileReviewModal(props: FileReviewModalProps) {
  const fileInput = useRef<HTMLInputElement | null>(null);
  return (
    <ReviewModalShell
      icon="description"
      title={props.label}
      dirty={false}
      onRequestClose={props.onClose}
      ariaLabel={`全屏审校：${props.label}`}
      sourceLabel={props.sourceLabel}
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
      headerActions={
        <>
          <span className="hidden truncate font-body-sm text-body-sm text-text-secondary lg:inline">
            {props.fileName}
            {props.sizeLabel === undefined ? '' : ` · ${props.sizeLabel}`}
          </span>
          {props.url === undefined ? null : (
            <button
              type="button"
              onClick={() => {
                const url = props.url;
                if (url === undefined) return;
                if (!/^\/(?![/\\])/u.test(url) && !/^https?:\/\//iu.test(url)) return;
                globalThis.open(url, '_blank', 'noopener,noreferrer');
              }}
              className="flex h-8 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken"
            >
              <Icon name="download" size={14} />
              下载
            </button>
          )}
          {props.onReplace === undefined ? null : (
            <>
              <input
                ref={fileInput}
                type="file"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file !== undefined) props.onReplace?.(file);
                  event.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                className="flex h-8 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken"
              >
                <Icon name="upload_file" size={14} />
                替换文件
              </button>
            </>
          )}
        </>
      }
      footer={
        <ReviewModalFooter
          waitingApproval={props.waitingApproval}
          busy={props.busy}
          manual={props.manual}
          canSave={false}
          changed={false}
          downloadUrl={props.url}
          onApprove={props.onApprove}
          onReject={props.onReject}
          onSaveAndApprove={undefined}
          onRestore={props.onRestore}
          onClose={props.onClose}
        />
      }
    >
      <div className="h-full w-full overflow-hidden bg-surface-sunken/40 p-space-lg">
        {props.url === undefined ? (
          <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-border font-body-md text-body-md text-text-secondary">
            尚未读取文件正文
          </div>
        ) : (
          <iframe
            title={props.label}
            src={props.url}
            className="h-full w-full rounded-xl border border-border bg-surface"
          />
        )}
      </div>
    </ReviewModalShell>
  );
}
