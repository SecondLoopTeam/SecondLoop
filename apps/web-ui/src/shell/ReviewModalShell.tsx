import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../icons/Icon.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import {
  REVIEW_MODAL_ESCAPE_SCOPE,
  isTopEscapeScope,
  pushEscapeScope,
} from './modal-escape-scope.js';

/**
 * The shared frame every centered review / edit modal is drawn in.
 *
 * The Stitch screens for text, JSON, image, file, audio and video all sit on the same outer
 * object: a 92vh cap, a 1120px width, one 12px-cornered surface, a 14-unit header with the
 * document glyph, the title, the status badges and a hairline source, then a two-column body
 * and one sticky footer. Reproducing that frame six times is how the paddings, radii and
 * badge shapes drift apart; keeping it here means the light and dark screens are the same
 * component and only the body changes with the media.
 *
 * Escape is arbitrated through the shared LIFO scope so this modal out-ranks the top-bar
 * menus. When there is an uncommitted draft the request is *not* a close: it raises the
 * draft guard first, because losing a long rewrite to a stray Escape is the failure this
 * whole surface exists to prevent.
 */
export interface ReviewModalShellProps {
  /** The glyph in the header's document tile. */
  icon: IconName;
  title: string;
  /** Status badges (待拍板 / 已手动改稿) shown after the title. */
  badges?: ReactNode;
  /** The "由「…」生成" hairlines after the title cluster. */
  sourceLabel?: string;
  /** Right-side header controls (read/edit switch, reset) placed before the close button. */
  headerActions?: ReactNode;
  /** True when there are uncommitted local edits that Escape must not silently discard. */
  dirty: boolean;
  /** Actually close the modal (the guard already ran). */
  onRequestClose(): void;
  children: ReactNode;
  /** The sticky bottom bar; every media format passes the shared ReviewModalFooter. */
  footer?: ReactNode;
  /** Accessible name; defaults to the visible title. */
  ariaLabel?: string;
  /** Dialog max-width class; defaults to the design's 1120px. */
  maxWidthClass?: string;
}

export function ReviewModalShell(props: ReviewModalShellProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const [confirming, setConfirming] = useState(false);

  // The guard must read the *current* dirty flag and close callback from inside a mount-only
  // effect: a parent re-render (the five-second runs poll) must not re-run the scope push and
  // lift this modal back above anything nested inside it.
  const dirtyRef = useRef(props.dirty);
  dirtyRef.current = props.dirty;
  const closeRef = useRef(props.onRequestClose);
  closeRef.current = props.onRequestClose;

  const requestClose = useCallback(() => {
    if (dirtyRef.current) {
      setConfirming(true);
      return;
    }
    closeRef.current();
  }, []);

  useEffect(() => {
    const release = pushEscapeScope(REVIEW_MODAL_ESCAPE_SCOPE);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(REVIEW_MODAL_ESCAPE_SCOPE)) return;
      event.preventDefault();
      requestClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, [requestClose]);

  const discardAndClose = useCallback(() => {
    setConfirming(false);
    closeRef.current();
  }, []);

  return (
    <div className="fixed inset-0 z-[65] flex items-center justify-center bg-text-primary/25 p-space-lg backdrop-blur-[3px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={props.ariaLabel ?? props.title}
        className={`relative flex max-h-[92vh] w-full ${props.maxWidthClass ?? 'max-w-[1120px]'} flex-col overflow-hidden rounded-full border border-border bg-surface modal-shadow`}
      >
        <header className="flex h-14 shrink-0 items-center justify-between gap-space-md border-b border-border bg-surface px-space-xl">
          <div className="flex min-w-0 items-center gap-space-md">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft/60 text-accent">
              <Icon name={props.icon} size={18} />
            </span>
            <h1
              className="truncate font-headline-sm text-headline-sm text-text-primary"
              title={props.title}
            >
              {props.title}
            </h1>
            {props.badges}
            {props.sourceLabel === undefined ? null : (
              <>
                <span className="h-3.5 w-px shrink-0 bg-border" aria-hidden="true" />
                <span className="hidden truncate font-body-sm text-body-sm text-text-secondary lg:inline">
                  {props.sourceLabel}
                </span>
              </>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-space-md">
            {props.headerActions}
            <button
              type="button"
              aria-label="关闭"
              onClick={requestClose}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <Icon name="close" size={20} />
            </button>
          </div>
        </header>

        <div className="flex min-h-0 flex-1 overflow-hidden">{props.children}</div>

        {props.footer}

        {confirming ? (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-text-primary/30 p-space-lg backdrop-blur-[2px]">
            <div
              role="alertdialog"
              aria-modal="true"
              aria-label="放弃未保存的修改"
              className="w-full max-w-[360px] rounded-xl border border-border bg-surface p-space-lg text-center modal-shadow"
            >
              <p className="font-title-md text-title-md text-text-primary">
                有未保存的修改，确定放弃并关闭吗？
              </p>
              <p className="mt-1 font-body-sm text-body-sm text-text-secondary">
                关闭后本次改动不会保存，长文改稿将丢失。
              </p>
              <div className="mt-3 flex justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirming(false)}
                  className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                >
                  继续编辑
                </button>
                <button
                  type="button"
                  onClick={discardAndClose}
                  className="h-8 rounded-lg bg-danger-solid px-3 font-label-md text-label-md text-white hover:opacity-90"
                >
                  放弃并关闭
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
