import { useEffect, useRef } from 'react';
import { Icon } from '../icons/Icon.js';
import {
  EVOLUTION_ROLLBACK_BADGE,
  EVOLUTION_TOAST_TEXT,
} from '../lib/evolution-status.js';

/**
 * The in-place Skill evolution toast (Issue #68 D6 / E1; Issue 110 adds `rolled_back`).
 *
 * Applied/failed toasts sit at the top-right of the canvas, auto-dismiss after six seconds,
 * pause their countdown while hovered, and close on the `×`. A `rolled_back` toast is a
 * persistent `role="alert"` with a red left accent: it never auto-dismisses and waits for an
 * explicit acknowledgement or action.
 */
export const EVOLUTION_TOAST_AUTO_DISMISS_MS = 6000;

export interface SkillEvolutionToastProps {
  stepName: string;
  variant: 'applied' | 'failed' | 'rolled_back';
  /** Opens the diff for the step in the records drawer. */
  onViewDiff(): void;
  /** One-click restore of the step's previous variant (applied toast only). */
  onRestore?(): void;
  /** Opens the failure reason in the records drawer (failed toast only). */
  onViewReason?(): void;
  /** Concise degradation reason shown in the persistent auto-rollback toast. */
  rollbackReason?: string;
  /** Stable version the node was restored to (e.g. `v1.4`). */
  restoredVersionLabel?: string;
  /** Opens the baseline comparison for an auto rollback. */
  onViewBaseline?(): void;
  /** Opens the version timeline for an auto rollback. */
  onViewVersionRecords?(): void;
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
    // A rolled-back alert is persistent: it never schedules an auto-dismiss timer.
    remainingRef.current = EVOLUTION_TOAST_AUTO_DISMISS_MS;
    if (props.variant === 'rolled_back') return clear;
    start();
    return clear;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.variant, props.stepName]);

  const applied = props.variant === 'applied';
  const rolledBack = props.variant === 'rolled_back';
  const text = applied
    ? EVOLUTION_TOAST_TEXT.applied(props.stepName)
    : rolledBack
      ? EVOLUTION_TOAST_TEXT.rolled_back(props.stepName)
      : EVOLUTION_TOAST_TEXT.failed(props.stepName);

  if (rolledBack) {
    const reason = props.rollbackReason?.trim() ?? '';
    const restored = props.restoredVersionLabel?.trim() ?? '';
    const rollbackText =
      reason !== ''
        ? `步骤「${props.stepName}」触发自动回滚：${reason}${restored === '' ? '' : `，已恢复至稳定版 ${restored}`}`
        : restored !== ''
          ? `${text}，已恢复至稳定版 ${restored}`
          : `${text}，请确认当前版本状态`;
    const viewBaseline = props.onViewBaseline ?? props.onViewDiff;
    const viewVersionRecords =
      props.onViewVersionRecords ?? props.onViewReason ?? props.onViewDiff;
    return (
      <div
        className="pointer-events-none absolute right-4 top-4 z-30"
        data-evolution-toast="true"
        data-evolution-toast-variant="rolled_back"
        role="alert"
      >
        <div className="pointer-events-auto flex max-w-[440px] flex-col gap-2 rounded-xl border border-danger/40 border-l-2 border-l-danger bg-surface-raised p-3 shadow-[0_4px_12px_rgba(15,23,42,0.06)]">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Icon name="error" size={18} className="shrink-0 text-danger-ink" />
              <span
                data-evolution-toast-badge="rolled_back"
                className="inline-flex shrink-0 items-center whitespace-nowrap rounded-lg bg-danger-soft px-1.5 py-0.5 font-mono-sm text-mono-sm font-medium text-danger-ink"
              >
                {EVOLUTION_ROLLBACK_BADGE}
              </span>
            </div>
            <button
              type="button"
              onClick={props.onClose}
              aria-label="关闭自动回滚提醒"
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <Icon name="close" size={14} />
            </button>
          </div>
          <p
            data-evolution-toast-reason="true"
            className="break-words font-body-md text-body-md leading-snug text-text-primary"
          >
            {rollbackText}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-evolution-toast-action="view-baseline"
              onClick={viewBaseline}
              className="h-7 rounded-lg bg-accent-solid px-3 font-label-md text-label-md font-medium text-white transition-all hover:bg-accent-solid-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              查看基线对比
            </button>
            <button
              type="button"
              data-evolution-toast-action="view-version-records"
              onClick={viewVersionRecords}
              className="h-7 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md font-medium text-text-primary transition-all hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              查看版本记录
            </button>
          </div>
        </div>
      </div>
    );
  }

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
