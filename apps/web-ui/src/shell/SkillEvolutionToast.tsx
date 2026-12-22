import { useEffect, useRef } from 'react';
import { Icon } from '../icons/Icon.js';
import { EVOLUTION_TOAST_TEXT } from '../lib/evolution-status.js';

/**
 * The in-place Skill evolution toast (Issue #68 D6 / E1).
 *
 * Sits at the top-right of the canvas without blocking interaction, auto-dismisses after six
 * seconds, pauses its countdown while hovered, and closes on the `×`. It follows the same
 * timer pattern as {@link BuildCompletionToast}; the record itself stays in the drawer after
 * the toast is gone.
 */
export const EVOLUTION_TOAST_AUTO_DISMISS_MS = 6000;

export interface SkillEvolutionToastProps {
  stepName: string;
  variant: 'applied' | 'failed';
  /** Opens the diff for the step in the records drawer. */
  onViewDiff(): void;
  /** One-click restore of the step's previous variant (applied toast only). */
  onRestore?(): void;
  /** Opens the failure reason in the records drawer (failed toast only). */
  onViewReason?(): void;
  onClose(): void;
  /** History snapshot replay is inspect-only: restore disables with an explanation. */
  readOnly?: boolean;
}

export function SkillEvolutionToast(props: SkillEvolutionToastProps) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remainingRef = useRef(EVOLUTION_TOAST_AUTO_DISMISS_MS);
  const startedAtRef = useRef(0);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;

  const clear = (): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const start = (): void => {
    clear();
    startedAtRef.current = Date.now();
    timerRef.current = setTimeout(() => onCloseRef.current(), remainingRef.current);
  };

  useEffect(() => {
    // P2-2: a replacement toast must get a full 6 seconds even if React reused the mount
    // (the shell also keys it by kind:node:record); a prop change restarts the countdown.
    remainingRef.current = EVOLUTION_TOAST_AUTO_DISMISS_MS;
    start();
    return clear;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.variant, props.stepName]);

  const applied = props.variant === 'applied';
  const text = applied
    ? EVOLUTION_TOAST_TEXT.applied(props.stepName)
    : EVOLUTION_TOAST_TEXT.failed(props.stepName);

  return (
    <div
      className="pointer-events-none absolute right-4 top-4 z-30"
      data-evolution-toast="true"
      data-evolution-toast-variant={props.variant}
      role="status"
    >
      <div
        className={`pointer-events-auto flex max-w-[520px] items-center gap-2 rounded-lg border bg-surface px-3 py-2 shadow-[0_4px_12px_rgba(15,23,42,0.06)] ${
          applied ? 'border-success/40' : 'border-danger/40'
        }`}
        onMouseEnter={() => {
          remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
          clear();
        }}
        onMouseLeave={() => {
          start();
        }}
      >
        <Icon
          name={applied ? 'check_circle' : 'error'}
          size={16}
          className={`shrink-0 ${applied ? 'text-success' : 'text-danger'}`}
        />
        <span
          className="min-w-0 truncate font-body-sm text-body-sm text-text-primary"
          title={text}
        >
          {text}
        </span>
        {applied ? (
          <>
            <button
              type="button"
              data-evolution-toast-action="view-diff"
              onClick={props.onViewDiff}
              className="shrink-0 whitespace-nowrap rounded-full bg-accent-soft px-2.5 py-1 font-label-sm text-label-sm font-medium text-accent-ink transition-colors hover:bg-accent-soft/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              查看改动
            </button>
            {props.onRestore === undefined ? null : (
              <button
                type="button"
                data-evolution-toast-action="restore"
                disabled={props.readOnly === true}
                title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
                onClick={props.onRestore}
                className="shrink-0 whitespace-nowrap rounded-full border border-border bg-surface px-2.5 py-1 font-label-sm text-label-sm font-medium text-text-primary transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                一键恢复
              </button>
            )}
          </>
        ) : (
          <button
            type="button"
            data-evolution-toast-action="view-reason"
            onClick={props.onViewReason}
            className="shrink-0 whitespace-nowrap rounded-full border border-danger/40 bg-surface px-2.5 py-1 font-label-sm text-label-sm font-medium text-danger-ink transition-colors hover:bg-danger-soft/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            查看原因
          </button>
        )}
        <button
          type="button"
          onClick={props.onClose}
          aria-label="关闭技能优化提醒"
          className="ml-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
        >
          <Icon name="close" size={14} />
        </button>
      </div>
    </div>
  );
}
