import { useRef } from 'react';
import { Icon } from '../icons/Icon.js';
import { ReviewModalShell } from './ReviewModalShell.js';
import { ReviewModalFooter } from './ReviewModalFooter.js';
import { ReadOnlyNoticeBanner } from './artifact-review/ReadOnlyNoticeBanner.js';
import { FileBundleBody } from './artifact-review/bodies.js';
import { isSafeArtifactUrl, openSafeUrl } from './safe-url.js';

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
  /** 只读查看：展示只读横幅，并禁用替换 / 恢复 / 采纳放行 / 驳回。 */
  readOnly?: boolean;
}

export function FileReviewModal(props: FileReviewModalProps) {
  const readOnly = props.readOnly === true;
  const fileInput = useRef<HTMLInputElement | null>(null);
  const safeUrl = isSafeArtifactUrl(props.url) ? props.url : undefined;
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
          {props.onReplace === undefined || readOnly ? null : (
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
          readOnly={readOnly}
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
      <div className="flex h-full w-full flex-col gap-space-md overflow-hidden bg-surface-sunken/40 p-space-lg">
        {readOnly ? <ReadOnlyNoticeBanner /> : null}
        <div className="min-h-0 flex-1">
          <FileBundleBody
            {...(props.url === undefined ? {} : { url: props.url })}
            fileName={props.fileName}
            {...(props.mimeType === undefined ? {} : { mimeType: props.mimeType })}
            {...(props.sizeLabel === undefined ? {} : { sizeLabel: props.sizeLabel })}
          />
        </div>
      </div>
    </ReviewModalShell>
  );
}
