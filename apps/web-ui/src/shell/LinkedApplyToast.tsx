import { Icon } from '../icons/Icon.js';
import { usePausableDismissTimer } from './NotificationQueue.js';

/**
 * Issue #83 1B/2A: the top-right, action-bearing light toast.
 *
 * The 1B auto-apply must never be announced with a no-action toast: the operator has to be
 * able to open the diff, re-run downstream or undo the whole batch from the same place the
 * change is announced. This mirrors {@link SkillEvolutionToast}'s timer pattern (top-right,
 * non-blocking, auto-dismiss, pause on hover, close on the ×) but carries three real actions.
 * The record itself survives auto-dismiss via the drawer / history.
 */
export const LINKED_APPLY_TOAST_AUTO_DISMISS_MS = 8000;

interface ActionToastShellProps {
  variant: 'linked' | 'field-sync';
  children: React.ReactNode;
  actions: React.ReactNode;
  autoDismissMs?: number;
  onClose(): void;
  restartKey: string;
}

function ActionToastShell(props: ActionToastShellProps) {
  const dismissMs = props.autoDismissMs ?? LINKED_APPLY_TOAST_AUTO_DISMISS_MS;
  const timer = usePausableDismissTimer({
    durationMs: dismissMs,
    restartKey: props.restartKey,
    enabled: true,
    onExpire: props.onClose,
  });

  return (
    <div
      className="pointer-events-none max-w-full"
      data-linked-apply-toast={props.variant === 'linked' ? 'true' : undefined}
      data-field-sync-toast={props.variant === 'field-sync' ? 'true' : undefined}
      role="status"
    >
      <div
        className="pointer-events-auto flex w-full max-w-[min(320px,calc(100vw-2rem))] min-w-0 flex-col gap-2 rounded-lg border border-success/40 bg-surface px-3 py-2 shadow-[0_4px_12px_rgba(15,23,42,0.06)]"
        onMouseEnter={timer.onMouseEnter}
        onMouseLeave={timer.onMouseLeave}
      >
        <div className="flex min-w-0 items-start gap-2">
          <Icon name="check_circle" size={16} className="mt-0.5 shrink-0 text-success" />
          <span className="min-w-0 flex-1 break-words font-body-sm text-body-sm text-text-primary">
            {props.children}
          </span>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="关闭提示"
            className="ml-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">{props.actions}</div>
      </div>
    </div>
  );
}

const ACTION_BTN =
  'shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 font-label-sm text-label-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring';

export interface LinkedApplyToastProps {
  artifactCount: number;
  /** Downstream steps updated (excluding the edited root step). */
  stepCount: number;
  hasScriptUpdates: boolean;
  onViewChanges(): void;
  onRerunDownstream(): void;
  onUndo(): void;
  onClose(): void;
  autoDismissMs?: number;
}

export function LinkedApplyToast(props: LinkedApplyToastProps) {
  const scriptSuffix = props.hasScriptUpdates ? '（含脚本更新）' : '';
  return (
    <ActionToastShell
      variant="linked"
      restartKey={`${String(props.artifactCount)}:${String(props.stepCount)}:${String(props.hasScriptUpdates)}`}
      {...(props.autoDismissMs === undefined ? {} : { autoDismissMs: props.autoDismissMs })}
      onClose={props.onClose}
      actions={
        <>
          <button
            type="button"
            data-linked-toast-action="view-changes"
            onClick={props.onViewChanges}
            className={`${ACTION_BTN} bg-accent-soft text-accent-ink hover:bg-accent-soft/80`}
          >
            查看改动
          </button>
          <button
            type="button"
            data-linked-toast-action="rerun-downstream"
            onClick={props.onRerunDownstream}
            className={`${ACTION_BTN} border border-border bg-surface text-text-primary hover:bg-surface-sunken`}
          >
            重跑下游
          </button>
          <button
            type="button"
            data-linked-toast-action="undo"
            onClick={props.onUndo}
            className={`${ACTION_BTN} border border-border bg-surface text-text-primary hover:bg-surface-sunken`}
          >
            一键撤销
          </button>
        </>
      }
    >
      已联动更新 {props.artifactCount} 个产物、{props.stepCount} 个步骤{scriptSuffix}
    </ActionToastShell>
  );
}

export interface FieldSyncToastProps {
  /** Monotonic event id from the caller; a new id restarts the countdown even for same-shape batches. */
  eventId?: number | string;
  /** Artifact labels whose declarations were auto-filled. */
  artifactLabels: string[];
  onUndo(): void;
  onClose(): void;
  autoDismissMs?: number;
}

/** The deterministic (0-LLM) field-sync toast for a manual output-field save. */
export function FieldSyncToast(props: FieldSyncToastProps) {
  const restartKey =
    props.eventId !== undefined
      ? `event:${String(props.eventId)}`
      : `${String(props.artifactLabels.length)}:${props.artifactLabels[0] ?? ''}:${
          props.artifactLabels[props.artifactLabels.length - 1] ?? ''
        }`;
  return (
    <ActionToastShell
      variant="field-sync"
      restartKey={restartKey}
      {...(props.autoDismissMs === undefined ? {} : { autoDismissMs: props.autoDismissMs })}
      onClose={props.onClose}
      actions={
        <button
          type="button"
          data-field-sync-toast-action="undo"
          onClick={props.onUndo}
          className={`${ACTION_BTN} border border-border bg-surface text-text-primary hover:bg-surface-sunken`}
        >
          撤销
        </button>
      }
    >
      已同步 {props.artifactLabels.length} 个产物的字段声明
    </ActionToastShell>
  );
}
