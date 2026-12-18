import { useRef } from 'react';
import { Icon } from '../icons/Icon.js';
import { ReviewModalShell } from './ReviewModalShell.js';
import { ReviewModalFooter } from './ReviewModalFooter.js';

/**
 * The centered audio / video review.
 *
 * Before this existed, an audio or video artifact had no review modal at all: the dispatcher
 * fell through and returned `null`, so every entry point — the card body, the floating 全屏审校,
 * the approval row's 审校, and the drawer's 展开审校 — was a dead click. This gives both media a
 * real surface: a native player with full transport (progress, volume, mute, and fullscreen for
 * video), a replace/restore path, and the shared approval footer.
 */
export interface MediaReviewModalProps {
  label: string;
  media: 'audio' | 'video';
  /** Signed URL for the media body. */
  url: string | undefined;
  fileName?: string;
  sizeLabel?: string;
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

export function MediaReviewModal(props: MediaReviewModalProps) {
  const fileInput = useRef<HTMLInputElement | null>(null);
  const isVideo = props.media === 'video';
  const accept = isVideo ? 'video/*' : 'audio/*';

  return (
    <ReviewModalShell
      icon="play_arrow"
      title={props.label}
      dirty={false}
      onRequestClose={props.onClose}
      ariaLabel={`${isVideo ? '视频' : '音频'}审校：${props.label}`}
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
      headerActions={
        <>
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
                accept={accept}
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
                替换{isVideo ? '视频' : '音频'}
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
          downloadUrl={props.url}
          onApprove={() => {
            props.onApprove();
            props.onClose();
          }}
          onReject={(instruction) => {
            props.onReject(instruction);
            props.onClose();
          }}
          onRestore={props.onRestore}
          onClose={props.onClose}
        />
      }
    >
      <div className="flex h-full w-full flex-col overflow-y-auto bg-surface-sunken/40 p-space-xl">
        <div className="mx-auto flex w-full max-w-[860px] flex-col gap-space-md">
          <div className="flex items-center gap-2.5 rounded-xl border border-border/80 bg-surface px-3.5 py-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft/60 text-accent">
              <Icon name="play_arrow" size={18} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate font-title-md text-title-md text-text-primary">
                {props.fileName ?? props.label}
              </div>
              {props.sizeLabel === undefined ? null : (
                <div className="font-body-sm text-body-sm text-text-secondary">{props.sizeLabel}</div>
              )}
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-border bg-black">
            {props.url === undefined ? (
              <div className="flex h-40 items-center justify-center font-body-md text-body-md text-text-secondary">
                尚未读取{isVideo ? '视频' : '音频'}正文
              </div>
            ) : isVideo ? (
              <video
                className="max-h-[52vh] w-full bg-black object-contain"
                src={props.url}
                controls
                preload="metadata"
              />
            ) : (
              <div className="flex items-center justify-center bg-surface p-6">
                <audio className="w-full" src={props.url} controls preload="metadata" />
              </div>
            )}
          </div>

          {props.onRestore === undefined || !props.manual || props.hasAiOriginal !== true ? null : (
            <button
              type="button"
              onClick={props.onRestore}
              className="self-start rounded-lg border border-border bg-surface px-3 py-1.5 font-label-md text-label-md text-text-secondary hover:bg-surface-sunken"
            >
              恢复 AI 原稿
            </button>
          )}
        </div>
      </div>
    </ReviewModalShell>
  );
}
