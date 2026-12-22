import { useEffect, useRef } from 'react';
import { Icon } from '../../icons/Icon.js';
import { isTopEscapeScope, pushEscapeScope } from '../modal-escape-scope.js';
import { useModalFocusTrap } from '../useModalFocusTrap.js';
import { Badge } from './primitives.js';

/**
 * The two Issue #64 guard layers that sit around the destructive actions in the model centre.
 *
 * `DisableGuardDialog` is the S3B 「确认停用」 state: disabling is allowed, but the operator is
 * shown the workflows whose next run would need a new model first. It is deliberately not a
 * delete prompt — the confirm button reads 仍要停用, never 删除.
 *
 * `DeleteBlockedDialog` renders the server's `409` model-lifecycle rejections
 * (`model_referenced` / `model_is_default` / `provider_has_models`). It shows the original
 * Chinese `message` verbatim plus the affected workflows/roles/models, and offers only a
 * 「去处理」 shortcut or dismissal — there is no force-delete button by design.
 */

const DEFAULT_ROLE_TEXT: Record<'llm' | 'image', string> = {
  llm: '主 Agent 默认模型',
  image: '默认生图模型',
};

let guardScopeSeq = 0;

/** Focus-trap + Escape-to-close, registered on top of whatever opened the guard layer. */
function useGuardModal(onClose: () => void, busy: boolean) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const scopeRef = useRef(`model-guard-${(guardScopeSeq += 1)}`);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const scope = scopeRef.current;
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scope)) return;
      event.preventDefault();
      if (busyRef.current !== true) closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  return dialogRef;
}

export interface DisableGuardDialogProps {
  /** 模型 or 渠道 — only used to word the title. */
  target: 'model' | 'provider';
  name: string;
  intro: string;
  /** Every workflow that would need a new model on its next run. */
  workflowNames: string[];
  /** Total workflows referencing the target (matches `references.count`). */
  referenceCount: number;
  defaultRoles: ('llm' | 'image')[];
  busy: boolean;
  error: string | null;
  onConfirm(): void;
  onCancel(): void;
}

export function DisableGuardDialog(props: DisableGuardDialogProps) {
  const dialogRef = useGuardModal(props.onCancel, props.busy);
  const title = `确认停用${props.target === 'provider' ? '渠道' : '模型'} ${props.name}？`;

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="model-guard-disable-title"
        className="flex w-full max-w-[460px] flex-col gap-space-md rounded-xl border border-border bg-surface p-space-lg modal-shadow"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-danger-soft/60 text-danger-ink">
            <Icon name="warning" size={20} />
          </div>
          <h2
            id="model-guard-disable-title"
            className="font-headline-sm text-headline-sm text-text-primary"
          >
            {title}
          </h2>
        </div>

        <p className="font-body-md text-body-md text-text-secondary">{props.intro}</p>

        {props.workflowNames.length > 0 ? (
          <div className="flex flex-col gap-space-sm rounded-xl border border-border bg-surface-sunken p-space-md">
            <div className="flex items-center justify-between gap-2">
              <span className="font-label-sm text-label-sm text-text-secondary">
                受影响的工作流
              </span>
              <Badge>{props.referenceCount} 个工作流引用</Badge>
            </div>
            <ul className="flex flex-col gap-1.5">
              {props.workflowNames.map((name) => (
                <li
                  key={name}
                  className="truncate font-body-sm text-body-sm text-text-primary"
                >
                  {name}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {props.defaultRoles.length > 0 ? (
          <div className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning-soft/40 px-3 py-2">
            <Icon name="info" size={16} className="mt-0.5 shrink-0 text-warning-ink" />
            <p className="font-body-sm text-body-sm text-warning-ink">
              同时也是当前「
              {props.defaultRoles.map((role) => DEFAULT_ROLE_TEXT[role]).join('和')}
              」：被引用或作为默认模型时不允许直接删除（服务端 409 拦截），必须先解除引用并切换默认模型后再删除。
            </p>
          </div>
        ) : null}

        {props.error === null ? null : (
          <p role="alert" aria-live="assertive" className="font-body-sm text-body-sm text-danger">
            {props.error}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            disabled={props.busy}
            onClick={props.onCancel}
            className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
          >
            取消
          </button>
          <button
            type="button"
            disabled={props.busy}
            onClick={props.onConfirm}
            className="h-8 rounded-lg bg-danger-solid px-3 font-label-md text-label-md text-white hover:opacity-90 disabled:opacity-40"
          >
            {props.busy ? '处理中…' : '仍要停用'}
          </button>
        </div>
      </div>
    </div>
  );
}

export type DeleteBlockCode = 'model_referenced' | 'model_is_default' | 'provider_has_models';

export interface BlockedModelEntry {
  id: string;
  name: string;
  referenced: boolean;
}

export interface DeleteBlockedDialogProps {
  name: string;
  code: DeleteBlockCode;
  /** The server's Chinese message, shown verbatim. */
  message: string;
  workflowNames: string[];
  defaultRoles: ('llm' | 'image')[];
  /** The channel's models, each flagged when a workflow or default still references it. */
  models: BlockedModelEntry[];
  onClose(): void;
  onResolve?(): void;
}

const BLOCKED_TITLE: Record<DeleteBlockCode, string> = {
  model_referenced: '无法删除被引用的模型',
  model_is_default: '无法删除默认模型',
  provider_has_models: '无法删除渠道',
};

const BLOCKED_HINT: Record<DeleteBlockCode, string> = {
  model_referenced: '请先在工作流中解除对该模型的绑定，或改为停用后再试。',
  model_is_default: '请先在「系统默认模型」中切换默认模型后再删除。',
  provider_has_models: '请先停用并解除引用、或迁移这些模型后再删除渠道。',
};

export function DeleteBlockedDialog(props: DeleteBlockedDialogProps) {
  const dialogRef = useGuardModal(props.onClose, false);
  const title = `${BLOCKED_TITLE[props.code]} ${props.name}`;

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="model-guard-blocked-title"
        className="flex w-full max-w-[460px] flex-col gap-space-md rounded-xl border border-border bg-surface p-space-lg modal-shadow"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-warning-soft/60 text-warning-ink">
            <Icon name="priority_high" size={20} />
          </div>
          <h2
            id="model-guard-blocked-title"
            className="font-headline-sm text-headline-sm text-text-primary"
          >
            {title}
          </h2>
        </div>

        <p className="font-body-md text-body-md text-text-secondary">{props.message}</p>

        {props.workflowNames.length > 0 ? (
          <div className="flex flex-col gap-space-sm rounded-xl border border-border bg-surface-sunken p-space-md">
            <span className="font-label-sm text-label-sm text-text-secondary">受影响的工作流</span>
            <ul className="flex flex-col gap-1.5">
              {props.workflowNames.map((name) => (
                <li
                  key={name}
                  className="truncate font-body-sm text-body-sm text-text-primary"
                >
                  {name}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {props.defaultRoles.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-label-sm text-label-sm text-text-secondary">当前默认角色：</span>
            {props.defaultRoles.map((role) => (
              <Badge key={role} tone="accent">
                {DEFAULT_ROLE_TEXT[role]}
              </Badge>
            ))}
          </div>
        ) : null}

        {props.models.length > 0 ? (
          <div className="flex flex-col gap-space-sm rounded-xl border border-border bg-surface-sunken p-space-md">
            <span className="font-label-sm text-label-sm text-text-secondary">渠道下的模型</span>
            <ul className="flex flex-col gap-1.5">
              {props.models.map((model) => (
                <li key={model.id} className="flex items-center justify-between gap-2">
                  <span className="truncate font-body-sm text-body-sm text-text-primary">
                    {model.name}
                  </span>
                  {model.referenced ? (
                    <Badge tone="warning">被引用</Badge>
                  ) : (
                    <Badge>未引用</Badge>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <p className="rounded-lg bg-surface-sunken px-2.5 py-1.5 font-body-sm text-body-sm text-text-secondary">
          {BLOCKED_HINT[props.code]}
        </p>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={props.onClose}
            className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
          >
            知道了
          </button>
          {props.onResolve === undefined ? null : (
            <button
              type="button"
              onClick={props.onResolve}
              className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
            >
              去处理
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
