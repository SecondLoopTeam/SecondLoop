import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import { submitInterruptionDecision } from '../api.js';
import { describeBrowserError } from './browser-errors.js';
import {
  SENSITIVE_ACTION_ESCAPE_SCOPE,
  isTopEscapeScope,
  pushEscapeScope,
} from './modal-escape-scope.js';

/**
 * The confirmation dialog for a `sensitive_action` checkpoint.
 *
 * An irreversible write (publish / send / pay / delete …) is about to run. The operator sees
 * the target site, the action summary and the agent's stated intent, then confirms or cancels;
 * both answers are sent back through the unified interruption-decision API.
 */
export interface SensitiveActionDialogProps {
  runId: string;
  nodeId: string;
  attempt: number;
  browserSessionId?: string;
  checkpointId?: string;
  /** Short action summary, e.g. "点击「确认支付」". */
  action?: string;
  targetSite?: string;
  intent?: string;
  elementSummary?: string;
  siteDomain?: string;
  stepLabel?: string;
  reason?: string;
  deadlineAt?: string;
  suspended?: boolean;
  onClose(): void;
  /** Called after the decision is accepted so the shell can refresh run + pending state. */
  onResolved?(): void;
}

function chineseReason(reason: string | undefined): string {
  if (reason !== undefined && reason.trim() !== '' && /[\u4e00-\u9fff]/u.test(reason)) {
    return reason.trim();
  }
  return '该步骤即将执行一个不可撤销的操作，请确认后再继续。';
}

export function SensitiveActionDialog(props: SensitiveActionDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const [busy, setBusy] = useState<'approve' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const release = pushEscapeScope(SENSITIVE_ACTION_ESCAPE_SCOPE);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(SENSITIVE_ACTION_ESCAPE_SCOPE)) return;
      event.preventDefault();
      if (busyRef.current === null) onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  const decide = useCallback(
    async (decision: 'approve' | 'cancel') => {
      if (props.browserSessionId === undefined) {
        setError('该确认请求缺少浏览器会话信息，请关闭后重试。');
        return;
      }
      setBusy(decision);
      setError(null);
      try {
        await submitInterruptionDecision(props.browserSessionId, {
          checkpointKind: 'sensitive_action',
          decision,
          ...(props.checkpointId === undefined ? {} : { checkpointId: props.checkpointId }),
        });
        props.onResolved?.();
        props.onClose();
      } catch (cause) {
        setError(describeBrowserError(cause));
      } finally {
        setBusy(null);
      }
    },
    [props],
  );

  const targetSite = props.targetSite ?? props.siteDomain;
  const action = props.action ?? chineseReason(props.reason);
  const working = busy !== null;
  const expired = props.suspended === true;

  return (
    <div className="fixed inset-0 z-[75] flex items-center justify-center bg-text-primary/30 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="高危操作确认"
        className="flex w-full max-w-[460px] flex-col gap-space-sm rounded-xl border border-border bg-surface p-space-lg modal-shadow"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-1.5 text-warning-ink">
            <Icon name="warning" size={18} />
            <h2 className="font-title-md text-title-md text-text-primary">确认执行高危操作</h2>
          </div>
          <button
            type="button"
            aria-label="关闭"
            disabled={working}
            onClick={props.onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
          该操作可能无法撤销，请确认目标网站与动作无误后再继续；选择「取消」后本次操作不会执行。
        </p>

        <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface-sunken px-3 py-2">
          {targetSite === undefined ? null : (
            <div className="flex flex-col gap-0.5">
              <span className="font-label-sm text-label-sm text-text-muted">目标网站</span>
              <span className="break-all font-body-sm text-body-sm text-text-primary">
                {targetSite}
              </span>
            </div>
          )}
          <div className="flex flex-col gap-0.5">
            <span className="font-label-sm text-label-sm text-text-muted">动作摘要</span>
            <span className="break-words font-body-sm text-body-sm text-text-primary">
              {action}
            </span>
          </div>
          {props.intent === undefined || props.intent.trim() === '' ? null : (
            <div className="flex flex-col gap-0.5">
              <span className="font-label-sm text-label-sm text-text-muted">操作意图</span>
              <span className="break-words font-body-sm text-body-sm text-text-secondary">
                {props.intent}
              </span>
            </div>
          )}
          {props.elementSummary === undefined || props.elementSummary.trim() === '' ? null : (
            <div className="flex flex-col gap-0.5">
              <span className="font-label-sm text-label-sm text-text-muted">操作对象</span>
              <span className="break-words font-body-sm text-body-sm text-text-secondary">
                {props.elementSummary}
              </span>
            </div>
          )}
          {props.stepLabel === undefined ? null : (
            <span className="font-body-sm text-body-sm text-text-secondary">
              当前步骤：{props.stepLabel}
            </span>
          )}
        </div>

        {expired ? (
          <>
            <p className="rounded-lg bg-warning-soft/60 px-2.5 py-1.5 font-body-sm text-body-sm text-warning-ink">
              该确认请求已超时失效，本次操作不会执行；如需继续，请重新运行该步骤。
            </p>
            <div className="mt-1 flex justify-end">
              <button
                type="button"
                onClick={props.onClose}
                className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
              >
                关闭
              </button>
            </div>
          </>
        ) : (
          <>
            {error === null ? null : (
              <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
                {error}
              </p>
            )}

            <div className="mt-1 flex justify-end gap-2">
              <button
                type="button"
                disabled={working}
                onClick={() => void decide('cancel')}
                className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
              >
                {busy === 'cancel' ? '处理中…' : '取消'}
              </button>
              <button
                type="button"
                disabled={working}
                onClick={() => void decide('approve')}
                className="h-8 rounded-lg bg-danger-solid px-3 font-label-md text-label-md text-white hover:opacity-90 disabled:opacity-40"
              >
                {busy === 'approve' ? '处理中…' : '确认执行'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
