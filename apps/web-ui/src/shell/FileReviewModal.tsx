import { useRef } from 'react';
import { Icon } from '../icons/Icon.js';
import { ReviewModalShell } from './ReviewModalShell.js';
import { ReviewModalFooter } from './ReviewModalFooter.js';
import { isInlineRenderableFile, isSafeArtifactUrl, openSafeUrl } from './safe-url.js';

/**
 * The centered document review for a file artifact (a PDF today).
 *
 * Only a PDF is framed inline: the browser's PDF viewer runs no script, so a same-origin iframe
 * is safe. Every other upload — an HTML page, an SVG, an unknown binary — is shown as a file
 * information card with an explicit download button, because framing arbitrary uploaded content
 * from the same origin as the SPA is a storage-XSS hole. This replaces the old full-screen
 * layout that had a reversed `disabled` flag locking 「采纳放行」 in the waiting state.
 */
export interface FileReviewModalProps {
  label: string;
  /** Signed download URL for the file body, already present on every preview. */
  url: string | undefined;
  fileName: string;
  sizeLabel: string | undefined;
  /** The document's MIME type, when the preview carries it; drives the inline-PDF decision. */
  mimeType?: string;
  manual: boolean;
  waitingApproval: boolean;
  /** 该节点是否存在不可变 AI 原稿；接力后手改的产物无原稿，不显示「恢复 AI 原稿」。 */
  hasAiOriginal?: boolean;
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
  const safeUrl = isSafeArtifactUrl(props.url) ? props.url : undefined;
  const inline = safeUrl !== undefined && isInlineRenderableFile(props.mimeType, props.fileName);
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
          {safeUrl === undefined ? null : (
            <button
              type="button"
              onClick={() => openSafeUrl(safeUrl)}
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
          hasAiOriginal={props.hasAiOriginal === true}
          canSave={false}
          changed={false}
          {...(safeUrl === undefined ? {} : { downloadUrl: safeUrl })}
          onApprove={() => {
            props.onApprove();
            props.onClose();
          }}
          onReject={(instruction) => {
            props.onReject(instruction);
            props.onClose();
          }}
          onSaveAndApprove={undefined}
          onRestore={props.onRestore}
          onClose={props.onClose}
        />
      }
    >
      <div className="h-full w-full overflow-hidden bg-surface-sunken/40 p-space-lg">
        {inline && safeUrl !== undefined ? (
          <iframe
            title={props.label}
            src={safeUrl}
            className="h-full w-full rounded-xl border border-border bg-surface"
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-space-md rounded-xl border border-dashed border-border p-space-lg text-center">
            <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-surface-sunken text-text-secondary">
              <Icon name="description" size={28} />
            </span>
            <div className="min-w-0">
              <p className="truncate font-title-md text-title-md text-text-primary">{props.fileName}</p>
              <p className="mt-1 font-body-sm text-body-sm text-text-secondary">
                {props.sizeLabel === undefined ? '此文件不支持在应用内预览' : props.sizeLabel}
              </p>
              {inline ? null : (
                <p className="mt-1 font-body-sm text-body-sm text-text-muted">
                  出于安全考虑，非 PDF 文件仅供下载查看。
                </p>
              )}
            </div>
            {safeUrl === undefined ? null : (
              <button
                type="button"
                onClick={() => openSafeUrl(safeUrl)}
                className="flex h-9 items-center gap-1.5 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
              >
                <Icon name="download" size={16} />
                下载文件
              </button>
            )}
          </div>
        )}
      </div>
    </ReviewModalShell>
  );
}
