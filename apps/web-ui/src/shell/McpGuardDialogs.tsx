import { useEffect, useRef } from 'react';
import { Icon } from '../icons/Icon.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';
import type { McpServerReferenceView } from './mcp-api.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

/**
 * The three centred guard layers around MCP server delete/disable (Issue #89 WP3):
 * `McpDisableConfirmDialog` (generic disable confirmation), `McpDisableWarningDialog`
 * (the server returned `affectedWorkflows` after a disable) and `McpDeleteBlockedDialog`
 * (the 409 `mcp_server_referenced` rejection). All three reuse the `ModelGuardDialog`
 * geometry/typography, register on the LIFO Escape stack and never offer a force-delete.
 */

let guardScopeSeq = 0;

function useGuardModal(onClose: () => void, busy: boolean) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const scopeRef = useRef(`mcp-guard-${(guardScopeSeq += 1)}`);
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

function WorkflowList({ workflows }: { workflows: McpServerReferenceView[] }) {
  if (workflows.length === 0) return null;
  return (
    <div className="flex flex-col gap-space-sm rounded-xl border border-border bg-surface-sunken p-space-md">
      <div className="flex items-center justify-between gap-2">
        <span className="font-label-sm text-label-sm text-text-secondary">受影响的工作流</span>
        <span className="rounded-lg bg-surface-raised px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
          {workflows.length} 个工作流引用
        </span>
      </div>
      <ul className="flex flex-col gap-1.5">
        {workflows.map((reference) => (
          <li
            key={reference.graphId}
            className="break-words font-body-sm text-body-sm text-text-primary"
          >
            {reference.graphName ?? reference.graphId}
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface McpDisableConfirmDialogProps {
  name: string;
  busy: boolean;
  error: string | null;
  onConfirm(): void;
  onCancel(): void;
}

export function McpDisableConfirmDialog(props: McpDisableConfirmDialogProps) {
  const dialogRef = useGuardModal(props.onCancel, props.busy);

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="mcp-disable-confirm-title"
        className="flex w-full max-w-[460px] flex-col gap-space-md rounded-xl border border-border bg-surface p-space-lg modal-shadow"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-warning-soft/60 text-warning-ink">
            <Icon name="warning" size={20} />
          </div>
          <h2
            id="mcp-disable-confirm-title"
            className="font-headline-sm text-headline-sm text-text-primary"
          >
            确认停用 {props.name}？
          </h2>
        </div>

        <p className="font-body-md text-body-md text-text-secondary">
          停用后，绑定该 MCP 服务器的工作流步骤在重新启用前将无法运行，随时可以再次启用恢复。
        </p>

        {props.error === null ? null : (
          <p
            role="alert"
            aria-live="assertive"
            className="font-body-sm text-body-sm text-danger-ink"
          >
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

export interface McpDisableWarningDialogProps {
  name: string;
  message: string;
  workflows: McpServerReferenceView[];
  onClose(): void;
}

export function McpDisableWarningDialog(props: McpDisableWarningDialogProps) {
  const dialogRef = useGuardModal(props.onClose, false);

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="mcp-disable-warning-title"
        className="flex w-full max-w-[460px] flex-col gap-space-md rounded-xl border border-border bg-surface p-space-lg modal-shadow"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-warning-soft/60 text-warning-ink">
            <Icon name="warning" size={20} />
          </div>
          <h2
            id="mcp-disable-warning-title"
            className="font-headline-sm text-headline-sm text-text-primary"
          >
            已停用 {props.name}
          </h2>
        </div>

        <p className="font-body-md text-body-md text-text-secondary">
          {props.message !== '' ? props.message : '该 MCP 服务器仍被以下工作流引用。'}
        </p>

        <WorkflowList workflows={props.workflows} />

        <p className="rounded-lg bg-surface-sunken px-2.5 py-1.5 font-body-sm text-body-sm text-text-secondary">
          重新启用该服务器后，这些步骤即可继续运行。
        </p>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={props.onClose}
            className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
          >
            知道了
          </button>
        </div>
      </div>
    </div>
  );
}

export interface McpDeleteBlockedDialogProps {
  name: string;
  /** The server's Chinese 409 message, shown verbatim. */
  message: string;
  workflows: McpServerReferenceView[];
  onClose(): void;
}

export function McpDeleteBlockedDialog(props: McpDeleteBlockedDialogProps) {
  const dialogRef = useGuardModal(props.onClose, false);

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="mcp-delete-blocked-title"
        className="flex w-full max-w-[460px] flex-col gap-space-md rounded-xl border border-border bg-surface p-space-lg modal-shadow"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-warning-soft/60 text-warning-ink">
            <Icon name="priority_high" size={20} />
          </div>
          <h2
            id="mcp-delete-blocked-title"
            className="font-headline-sm text-headline-sm text-text-primary"
          >
            无法删除 MCP 服务器 {props.name}
          </h2>
        </div>

        <p className="font-body-md text-body-md text-text-secondary">{props.message}</p>

        <WorkflowList workflows={props.workflows} />

        <p className="rounded-lg bg-surface-sunken px-2.5 py-1.5 font-body-sm text-body-sm text-text-secondary">
          请先在工作流中解除对该 MCP 服务器的绑定，或改为停用后再试。
        </p>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={props.onClose}
            className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
          >
            知道了
          </button>
        </div>
      </div>
    </div>
  );
}
