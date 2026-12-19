import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import { submitInterruptionDecision } from '../api.js';
import { describeBrowserError } from './browser-errors.js';
import {
  LOCAL_ACCESS_ESCAPE_SCOPE,
  isTopEscapeScope,
  pushEscapeScope,
} from './modal-escape-scope.js';

/**
 * The confirmation dialog for a `local_network_access` checkpoint.
 *
 * A self-hosted run wants to reach a loopback / LAN origin. The operator sees the exact
 * origin (scheme + host + port), the step that asked for it, and a plain Chinese explanation,
 * then chooses allow once, allow and remember (persisted in settings), or deny.
 */
export interface LocalAccessDialogProps {
  runId: string;
  nodeId: string;
  attempt: number;
  browserSessionId?: string;
  checkpointId?: string;
  /** Normalized origin, e.g. `http://localhost:3000`. */
  origin?: string;
  host?: string;
  port?: number;
  protocol?: string;
  stepLabel?: string;
  reason?: string;
  deadlineAt?: string;
  suspended?: boolean;
  onClose(): void;
  /** Called after the decision is accepted so the shell can refresh run + pending state. */
  onResolved?(): void;
}

function resolveOrigin(props: LocalAccessDialogProps): string {
  if (props.origin !== undefined && props.origin.trim() !== '') return props.origin;
  if (props.host !== undefined && props.host.trim() !== '') {
    return `${props.protocol ?? 'http:'}//${props.host}${
      props.port === undefined ? '' : `:${String(props.port)}`
    }`;
  }
  return '未知地址';
}

function chineseReason(reason: string | undefined): string {
  if (reason !== undefined && reason.trim() !== '' && /[\u4e00-\u9fff]/u.test(reason)) {
    return reason.trim();
  }
  return '该步骤需要访问本机或局域网中的地址，授权后才能继续运行。';
}

export function LocalAccessDialog(props: LocalAccessDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const [busy, setBusy] = useState<'allow_once' | 'allow_remember' | 'deny' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const release = pushEscapeScope(LOCAL_ACCESS_ESCAPE_SCOPE);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(LOCAL_ACCESS_ESCAPE_SCOPE)) return;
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
    async (decision: 'allow_once' | 'allow_remember' | 'deny') => {
      if (props.browserSessionId === undefined) {
        setError('该授权请求缺少浏览器会话信息，请关闭后重试。');
        return;
      }
      setBusy(decision);
      setError(null);
      try {
        await submitInterruptionDecision(props.browserSessionId, {
          checkpointKind: 'local_network_access',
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

  const origin = resolveOrigin(props);
  const working = busy !== null;
  const expired = props.suspended === true;

  return (
    <div className="fixed inset-0 z-[75] flex items-center justify-center bg-text-primary/30 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="本地地址访问授权"
        className="flex w-full max-w-[460px] flex-col gap-space-sm rounded-xl border border-border bg-surface p-space-lg modal-shadow"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-1.5 text-accent">
            <Icon name="network_check" size={18} />
            <h2 className="font-title-md text-title-md text-text-primary">本地地址访问授权</h2>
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
          {chineseReason(props.reason)}
        </p>

        <div className="flex flex-col gap-1 rounded-lg border border-border bg-surface-sunken px-3 py-2">
          <span className="font-label-sm text-label-sm text-text-muted">请求访问的来源地址</span>
          <span className="break-all font-mono-md text-mono-md text-text-primary select-all">
            {origin}
          </span>
          {props.stepLabel === undefined ? null : (
            <span className="font-body-sm text-body-sm text-text-secondary">
              当前步骤：{props.stepLabel}
            </span>
          )}
        </div>

        {expired ? (
          <>
            <p className="rounded-lg bg-warning-soft/60 px-2.5 py-1.5 font-body-sm text-body-sm text-warning-ink">
              该授权请求已超时失效，浏览器会话已恢复运行；如需访问该地址，请重新运行该步骤。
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
            <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
              该地址位于本机或局域网。选择「仅本次允许」只对当前运行有效；选择「允许并记住该地址」后会保存到设置页的「已放行的本地地址」，可随时撤销。
            </p>

            {error === null ? null : (
              <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
                {error}
              </p>
            )}

            <div className="mt-1 flex flex-col gap-2">
              <button
                type="button"
                disabled={working}
                onClick={() => void decide('allow_once')}
                className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
              >
                {busy === 'allow_once' ? '处理中…' : '仅本次允许'}
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={working}
                  onClick={() => void decide('allow_remember')}
                  className="h-8 flex-1 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
                >
                  {busy === 'allow_remember' ? '处理中…' : '允许并记住该地址'}
                </button>
                <button
                  type="button"
                  disabled={working}
                  onClick={() => void decide('deny')}
                  className="h-8 flex-1 rounded-lg border border-danger/40 bg-danger-soft/40 px-3 font-label-md text-label-md text-danger hover:bg-danger-soft disabled:opacity-40"
                >
                  {busy === 'deny' ? '处理中…' : '拒绝访问'}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
