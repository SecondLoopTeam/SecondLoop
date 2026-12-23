import { useEffect, useRef } from 'react';
import { Icon } from '../icons/Icon.js';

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
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remainingRef = useRef(dismissMs);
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
    remainingRef.current = dismissMs;
    start();
    return clear;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.restartKey]);

  return (
    <div
      className="pointer-events-none absolute right-4 top-4 z-30"
      data-linked-apply-toast={props.variant === 'linked' ? 'true' : undefined}
      data-field-sync-toast={props.variant === 'field-sync' ? 'true' : undefined}
      role="status"
    >
      <div
        className="pointer-events-auto flex max-w-[600px] items-center gap-2 rounded-lg border border-success/40 bg-surface px-3 py-2 shadow-[0_4px_12px_rgba(15,23,42,0.06)]"
        onMouseEnter={() => {
          remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
          clear();
        }}
        onMouseLeave={() => start()}
      >
        <Icon name="check_circle" size={16} className="shrink-0 text-success" />
        <span className="min-w-0 truncate font-body-sm text-body-sm text-text-primary">
          {props.children}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">{props.actions}</div>
        <button
          type="button"
          onClick={props.onClose}
          aria-label="关闭提示"
          className="ml-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
        >
          <Icon name="close" size={14} />
        </button>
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
      已自动联动更新 {props.artifactCount} 个产物、{props.stepCount} 个下游步骤{scriptSuffix}
    </ActionToastShell>
  );
}

export interface FieldSyncToastProps {
  /** Artifact labels whose declarations were auto-filled. */
  artifactLabels: string[];
  onUndo(): void;
  onClose(): void;
  autoDismissMs?: number;
}

/** The deterministic (0-LLM) field-sync toast for a manual output-field save. */
export function FieldSyncToast(props: FieldSyncToastProps) {
  const names = props.artifactLabels.join('、');
  return (
    <ActionToastShell
      variant="field-sync"
      restartKey={names}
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
      已自动将新增输出字段同步至产物「{names}」
    </ActionToastShell>
  );
}
