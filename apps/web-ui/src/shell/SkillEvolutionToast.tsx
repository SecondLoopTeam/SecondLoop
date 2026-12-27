import { Icon } from '../icons/Icon.js';
import {
  EVOLUTION_ROLLBACK_BADGE,
  EVOLUTION_TOAST_TEXT,
} from '../lib/evolution-status.js';
import { usePausableDismissTimer } from './NotificationQueue.js';

/**
 * The in-place Skill evolution toast (Issue #68 D6 / E1; Issue 110 adds `rolled_back`).
 *
 * Mounted inside {@link NotificationQueue} at the top-right of the canvas. Every variant is
 * one short sentence plus its action entry: applied/failed auto-dismiss after six seconds,
 * pause their countdown while hovered or while the queue is paused behind the run-history
 * menu, and close on the `×`. A `rolled_back` toast is a persistent `role="alert"` with a red
 * left accent: it never auto-dismisses, and its single 查看原因 action opens the records
 * drawer where the full rollback reason lives.
 */
export const EVOLUTION_TOAST_AUTO_DISMISS_MS = 6000;

export interface SkillEvolutionToastProps {
  stepName: string;
  variant: 'applied' | 'failed' | 'rolled_back' | 'restored';
  /** Opens the diff for the step in the records drawer. */
  onViewDiff(): void;
  /** One-click restore of the step's previous variant (applied toast only). */
  onRestore?(): void;
  /** Opens the failure reason in the records drawer (failed toast). */
  onViewReason?(): void;
  /** Concise degradation reason, kept as tooltip context for the rollback alert. */
  rollbackReason?: string;
  /** Stable version the node was restored to (e.g. `v1.4`). */
  restoredVersionLabel?: string;
  /** Kept for callers that still pass the baseline shortcut. */
  onViewBaseline?(): void;
  /** Opens the step's 修改历史 tab (rolled_back toast; Issue #153). */
  onViewVersionRecords?(): void;
  onClose(): void;
  /** History snapshot replay is inspect-only: restore disables with an explanation. */
  readOnly?: boolean;
}

export function SkillEvolutionToast(props: SkillEvolutionToastProps) {
  const rolledBack = props.variant === 'rolled_back';
  const timer = usePausableDismissTimer({
    durationMs: EVOLUTION_TOAST_AUTO_DISMISS_MS,
    restartKey: `${props.variant}:${props.stepName}`,
    enabled: !rolledBack,
    onExpire: props.onClose,
  });

  const applied = props.variant === 'applied';
  const restored = props.variant === 'restored';
  const success = applied || restored;
  const restoredLabel = props.restoredVersionLabel?.trim() ?? '';
  const restoredText =
    restoredLabel === ''
      ? '已恢复完成'
      : restoredLabel === '初始默认技能'
        ? '已恢复为初始默认技能'
        : `已恢复至${restoredLabel}`;
  const text = applied
    ? EVOLUTION_TOAST_TEXT.applied(props.stepName)
    : rolledBack
      ? EVOLUTION_TOAST_TEXT.rolled_back(props.stepName)
      : restored
        ? restoredText
        : EVOLUTION_TOAST_TEXT.failed(props.stepName);

  if (rolledBack) {
    const restored = props.restoredVersionLabel?.trim() ?? '';
    const rollbackTitle =
      restored === ''
        ? `已自动回滚：步骤「${props.stepName}」已恢复至稳定版`
        : `已自动回滚：步骤「${props.stepName}」已恢复至稳定版 ${restored}`;
    // Issue #153: a rollback alert opens the step's 修改历史 (where the restored version and
    // restore events live), never the empty-focus suggestions inbox.
    const viewReason =
      props.onViewVersionRecords ?? props.onViewReason ?? props.onViewBaseline ?? props.onViewDiff;
    return (
      <div
        className="pointer-events-none max-w-full"
        data-evolution-toast="true"
        data-evolution-toast-variant="rolled_back"
        role="alert"
      >
        <div className="pointer-events-auto flex max-w-[min(440px,calc(100vw-2rem))] flex-col gap-2 rounded-xl border border-danger/40 border-l-2 border-l-danger bg-surface-raised p-3 shadow-[0_4px_12px_rgba(15,23,42,0.06)]">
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
            {rollbackTitle}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-evolution-toast-action="view-reason"
              onClick={viewReason}
              className="h-7 rounded-lg bg-accent-solid px-3 font-label-md text-label-md font-medium text-white transition-all hover:bg-accent-solid-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              查看原因
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="pointer-events-none max-w-full"
      data-evolution-toast="true"
      data-evolution-toast-variant={props.variant}
      role="status"
    >
      <div
        className={`pointer-events-auto flex max-w-[min(520px,calc(100vw-2rem))] items-center gap-2 rounded-lg border bg-surface px-3 py-2 shadow-[0_4px_12px_rgba(15,23,42,0.06)] ${
          success ? 'border-success/40' : 'border-danger/40'
        }`}
        onMouseEnter={timer.onMouseEnter}
        onMouseLeave={timer.onMouseLeave}
      >
        <Icon
          name={success ? 'check_circle' : 'error'}
          size={16}
          className={`shrink-0 ${success ? 'text-success' : 'text-danger-ink'}`}
        />
        <span
          className="min-w-0 break-words font-body-sm text-body-sm text-text-primary"
          title={text}
        >
          {text}
        </span>
        {restored ? null : applied ? (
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
