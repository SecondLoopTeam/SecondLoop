import { useEffect, useRef, type JSX } from 'react';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

/**
 * One confirmation layer for the shell's destructive actions.
 *
 * It replaces the native `window.confirm` / `window.alert`: those block the JS thread, ignore
 * the theme and cannot be styled, and `window.alert` is only an error banner without any
 * action. This modal owns Escape while it is open — it is registered on top of whatever
 * opened it (the settings dialog, a dropdown), so one Escape dismisses just this confirmation
 * and leaves the layer underneath intact.
 */
export interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'default';
  busy?: boolean;
  /** A failure from the confirmed action, shown inside the layer instead of a native alert. */
  error?: string | null;
  onConfirm(): void;
  onCancel(): void;
}

let confirmScopeSeq = 0;

export function ConfirmDialog(props: ConfirmDialogProps): JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  // A per-instance scope id: the confirmation is always the innermost layer, so its Escape
  // never reaches the dialog or menu that opened it.
  const scopeRef = useRef(`confirm-dialog-${(confirmScopeSeq += 1)}`);
  const cancelRef = useRef(props.onCancel);
  cancelRef.current = props.onCancel;
  const busyRef = useRef(props.busy);
  busyRef.current = props.busy;

  useEffect(() => {
    const scope = scopeRef.current;
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scope)) return;
      event.preventDefault();
      if (busyRef.current !== true) cancelRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  const danger = (props.tone ?? 'default') === 'danger';
  const busy = props.busy === true;

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={props.title}
        className="flex w-full max-w-[380px] flex-col gap-space-sm rounded-xl border border-border bg-surface p-space-lg text-center modal-shadow"
      >
        <p className="font-title-md text-title-md text-text-primary">{props.title}</p>
        <p className="font-body-sm text-body-sm text-text-secondary">{props.message}</p>
        {props.error === undefined || props.error === null ? null : (
          <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
            {props.error}
          </p>
        )}
        <div className="mt-1 flex justify-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={props.onCancel}
            className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
          >
            {props.cancelLabel ?? '取消'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={props.onConfirm}
            className={
              danger
                ? 'h-8 rounded-lg bg-danger-solid px-3 font-label-md text-label-md text-white hover:opacity-90 disabled:opacity-40'
                : 'h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40'
            }
          >
            {busy ? '处理中…' : (props.confirmLabel ?? '确定')}
          </button>
        </div>
      </div>
    </div>
  );
}
