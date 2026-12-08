import { useEffect, useRef } from 'react';
import { Icon } from '../icons/Icon.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

/**
 * The pre-run gate.
 *
 * `blocked` and `warn` are different outcomes and must not share a dialog. A warning is the
 * operator's call, so it offers "仍然运行". An `incompatible` connection is not a call: the
 * plan treats it as a hard block, so offering the same button would invite a request the
 * server refuses — or one it accepts and then runs against an input the step cannot read.
 *
 * The hard-block dialog therefore has no override at all. Its only action points at the
 * canvas, because that is where the fix is.
 */

export interface RunGateDialogProps {
  gate: { kind: 'blocked' | 'warn'; reasons: string[] };
  starting: boolean;
  onRunAnyway(): void;
  onShowOnCanvas(): void;
  onCancel(): void;
}

export function RunGateDialog(props: RunGateDialogProps) {
  // Esc cancels, like every other modal here. A keyboard operator who could open this
  // dialog from 运行 but not dismiss it was stuck behind it.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') props.onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [props.onCancel]);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);

  const blocked = props.gate.kind === 'blocked';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/20 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="run-gate-title"
        className="w-full max-w-[460px] overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <header className="flex items-start gap-2 border-b border-border px-space-lg py-space-md">
          <Icon
            name={blocked ? 'error' : 'warning'}
            size={18}
            className={blocked ? 'shrink-0 text-danger' : 'shrink-0 text-warning'}
          />
          <div>
            <h1 id="run-gate-title" className="font-title-md text-title-md text-text-primary">
              {blocked ? '这张图现在还不能运行' : '这张图会带着告警运行'}
            </h1>
            <p className="mt-0.5 font-body-sm text-body-sm text-text-secondary">
              {blocked
                ? '存在阻断性问题，先修好再运行。'
                : '这些不会阻止运行，但会影响产出质量。'}
            </p>
          </div>
        </header>

        <ul className="max-h-[220px] space-y-1 overflow-y-auto px-space-lg py-space-md">
          {props.gate.reasons.map((reason) => (
            <li
              key={reason}
              className={`rounded-lg px-2 py-1.5 font-body-sm leading-snug text-body-sm ${
                blocked ? 'bg-danger-soft/40 text-danger' : 'bg-warning-soft/40 text-warning'
              }`}
            >
              {reason}
            </li>
          ))}
        </ul>

        <footer className="flex items-center justify-end gap-2 border-t border-border bg-surface-sunken/40 px-space-lg py-space-md">
          {blocked ? (
            <button
              type="button"
              onClick={props.onShowOnCanvas}
              className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
            >
              在画布上指给我看
            </button>
          ) : (
            <button
              type="button"
              onClick={props.onRunAnyway}
              disabled={props.starting}
              className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
            >
              {props.starting ? '启动中…' : '仍然运行'}
            </button>
          )}
          <button
            type="button"
            onClick={props.onCancel}
            className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
          >
            取消
          </button>
        </footer>
      </div>
    </div>
  );
}
