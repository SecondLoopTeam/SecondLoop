import type { PreflightAction, PreflightItem, PreflightReport } from '@secondloop/core';
import { useEffect, useRef, type JSX } from 'react';
import { Icon } from '../icons/Icon.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

/**
 * The pre-run check dialog.
 *
 * A blocking item is not the operator's call: the footer only points them back to the
 * canvas or settings. When there is nothing blocking, the reminder is theirs to skip, so
 * the dialog offers "忽略提醒，仍然运行" with a cancel next to it.
 */

export interface RunPreflightDialogProps {
  report: PreflightReport;
  onAction(item: PreflightItem, action: PreflightAction): void;
  onRunAnyway(): void;
  onClose(): void;
  /**
   * Jump to the first missing shared-parameter / pending-asset row (2A, Issue #33).
   * Shown as 「前往补齐」 when the report carries `suggest:shared:*` items.
   */
  onGoFill?(): void;
  starting?: boolean;
}

const PREFLIGHT_ESCAPE_SCOPE = 'run-preflight-dialog';

const ACTION_LABELS: Record<PreflightAction['kind'], string> = {
  focus: '画布定位',
  'open-models': '去配模型',
  'open-accounts': '去登录',
  'open-proxy': '去配代理',
  'retry-skills': '重新检查',
};

interface PreflightGroupProps {
  tone: 'block' | 'suggest';
  title: string;
  items: readonly PreflightItem[];
  onAction(item: PreflightItem, action: PreflightAction): void;
}

function PreflightGroup(props: PreflightGroupProps): JSX.Element {
  const block = props.tone === 'block';
  return (
    <section>
      <div className="mb-space-sm flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={`h-4 w-[3px] shrink-0 rounded-full ${
              block ? 'bg-danger' : 'bg-warning'
            }`}
          />
          <h2 className="break-words font-title-md text-title-md text-text-primary">
            {props.title}
          </h2>
        </div>
        <span
          className={`shrink-0 rounded-lg px-2 py-0.5 font-label-sm text-label-sm ${
            block ? 'bg-danger-soft text-danger-ink' : 'bg-warning-soft text-warning-ink'
          }`}
        >
          {props.items.length} 项
        </span>
      </div>
      <ul className="space-y-space-sm">
        {props.items.map((item) => {
          const action = item.action;
          return (
            <li
              key={item.id}
              className={`flex items-center justify-between gap-space-md rounded-xl border-l-[3px] px-space-md py-2.5 ${
                block
                  ? 'border-danger bg-danger-soft/30'
                  : 'border-warning bg-warning-soft/30'
              }`}
            >
              <div className="min-w-0">
                <div className="break-words font-label-md text-label-md font-semibold text-text-primary">
                  {item.title}
                </div>
                <div className="mt-0.5 break-words font-body-sm text-body-sm text-text-secondary">
                  {item.message}
                </div>
              </div>
              {action === undefined ? null : (
                <button
                  type="button"
                  onClick={() => props.onAction(item, action)}
                  className="h-7 shrink-0 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                >
                  {ACTION_LABELS[action.kind]}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function RunPreflightDialogContent(props: RunPreflightDialogProps): JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);

  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;

  useEffect(() => {
    const release = pushEscapeScope(PREFLIGHT_ESCAPE_SCOPE);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(PREFLIGHT_ESCAPE_SCOPE)) return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  const blocks = props.report.blocks;
  const suggestions = props.report.suggestions;
  const hasSharedSuggestions = suggestions.some((item) => item.id.startsWith('suggest:shared:'));
  const subtitle =
    blocks.length > 0
      ? `发现 ${blocks.length} 项阻断问题${
          suggestions.length > 0 ? `、${suggestions.length} 项提醒` : ''
        }，修复后即可顺畅运行`
      : `发现 ${suggestions.length} 项提醒`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/25 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="run-preflight-title"
        className="flex w-full max-w-[540px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <header className="flex items-start justify-between gap-space-md border-b border-border px-space-xl pb-space-lg pt-space-xl">
          <div className="min-w-0">
            <h1
              id="run-preflight-title"
              className="font-headline-md text-headline-md text-text-primary"
            >
              运行前检查
            </h1>
            <p className="mt-1 break-words font-body-md text-body-md text-text-secondary">
              {subtitle}
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={props.onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={20} />
          </button>
        </header>

        <div className="max-h-[calc(100vh-240px)] space-y-space-lg overflow-y-auto overflow-x-hidden px-space-xl py-space-lg">
          {blocks.length > 0 ? (
            <PreflightGroup
              tone="block"
              title="必须解决（阻断运行）"
              items={blocks}
              onAction={props.onAction}
            />
          ) : null}
          {suggestions.length > 0 ? (
            <PreflightGroup
              tone="suggest"
              title="建议检查（不阻断）"
              items={suggestions}
              onAction={props.onAction}
            />
          ) : null}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border bg-surface-sunken/40 px-space-xl py-space-md">
          {blocks.length > 0 ? (
            <button
              type="button"
              onClick={props.onClose}
              className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
            >
              我知道了，先去处理
            </button>
          ) : (
            <>
              {hasSharedSuggestions && props.onGoFill !== undefined ? (
                <button
                  type="button"
                  onClick={props.onGoFill}
                  className="h-8 rounded-lg border border-warning bg-warning-soft px-3 font-label-md text-label-md text-warning-ink hover:bg-warning-soft/70"
                >
                  前往补齐
                </button>
              ) : null}
              <button
                type="button"
                onClick={props.onClose}
                className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
              >
                取消
              </button>
              <button
                type="button"
                onClick={props.onRunAnyway}
                disabled={props.starting}
                className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
              >
                {props.starting ? '启动中…' : '忽略提醒，仍然运行'}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}

export function RunPreflightDialog(props: RunPreflightDialogProps): JSX.Element | null {
  if (props.report.blocks.length === 0 && props.report.suggestions.length === 0) return null;
  return <RunPreflightDialogContent {...props} />;
}
