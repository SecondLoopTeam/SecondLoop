import type { FocusEvent } from 'react';
import type { EnvironmentVariableMeta } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { EyeIcon, EyeOffIcon, LockIcon } from './env-icons.js';
import { formatFullTime, formatRelativeTime, scopeSourceLabel } from './env-utils.js';

export interface EnvVariableCardProps {
  variable: EnvironmentVariableMeta;
  /** Plaintext only while the eye toggle is active; `null` keeps the card masked. */
  revealedValue: string | null;
  revealBusy: boolean;
  onToggleReveal(variable: EnvironmentVariableMeta): void;
  onHideReveal(): void;
  onEdit(variable: EnvironmentVariableMeta): void;
  onHistory(variable: EnvironmentVariableMeta): void;
  onDelete(variable: EnvironmentVariableMeta): void;
}

const ACTION_BUTTON =
  'h-7 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40';

/**
 * One row of the environment-variable list.
 *
 * A secret's plaintext exists only in `revealedValue`, which the parent drops on blur,
 * on a second eye click and whenever the list refreshes. When it is `null` the DOM never
 * carries the secret — the value box only renders the fixed mask.
 */
export function EnvVariableCard(props: EnvVariableCardProps) {
  const { variable } = props;
  const pending = variable.status === 'pending' || !variable.filled;
  const isSecret = variable.kind === 'secret';
  const referenced = variable.referencedWorkflows ?? [];
  const referenceText =
    referenced.length > 0
      ? `${String(referenced.length)} 个工作流使用`
      : '未被工作流引用';
  const referenceTitle =
    referenced.length > 0
      ? `受影响工作流：${referenced.map((workflow) => workflow.name).join('、')}`
      : '当前没有工作流引用该变量';
  const relativeTime = formatRelativeTime(variable.updatedAt);
  const fullTime = formatFullTime(variable.updatedAt);
  const revealed = isSecret && props.revealedValue !== null;
  const workflowName =
    variable.updatedBy.workflowId === undefined
      ? undefined
      : referenced.find((workflow) => workflow.id === variable.updatedBy.workflowId)?.name ??
        variable.updatedBy.workflowId;

  const handleValueBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      props.onHideReveal();
    }
  };

  return (
    <li
      data-env-key={variable.key}
      data-env-kind={variable.kind}
      className="flex flex-wrap items-start justify-between gap-4 rounded-lg border border-border/60 bg-surface px-4 py-3 transition-colors hover:border-border"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="break-all font-mono-md text-mono-md font-semibold text-text-primary">
            {variable.key}
          </span>
          {isSecret ? (
            <span className="inline-flex h-5 items-center gap-1 rounded-lg bg-accent-soft/70 px-1.5 font-label-sm text-label-sm text-accent-ink">
              <LockIcon size={12} />
              <span>敏感</span>
            </span>
          ) : (
            <span className="inline-flex h-5 items-center rounded-lg bg-surface-sunken px-1.5 font-label-sm text-label-sm text-text-secondary">
              普通
            </span>
          )}
          {variable.description === undefined || variable.description === '' ? null : (
            <>
              <span className="text-text-secondary" aria-hidden="true">
                ·
              </span>
              <span className="break-words font-body-sm text-body-sm text-text-secondary">
                {variable.description}
              </span>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          {pending ? (
            <div className="inline-flex h-6 items-center gap-2 rounded-lg border border-warning/40 bg-warning-soft/60 px-2 font-label-sm text-label-sm text-warning-ink">
              <span>待填写</span>
              <button
                type="button"
                data-env-action="fill"
                onClick={() => props.onEdit(variable)}
                className="font-semibold underline underline-offset-2 hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
              >
                立即补填
              </button>
            </div>
          ) : isSecret ? (
            <div
              data-env-secret-revealed={revealed ? 'true' : undefined}
              className="inline-flex min-h-6 items-center gap-1.5 rounded-lg border border-border/50 bg-surface-sunken px-2 text-body-sm text-body-sm text-text-primary"
              onBlur={handleValueBlur}
            >
              <span className="font-label-sm text-label-sm text-text-secondary">值</span>
              {revealed ? (
                <span
                  data-env-secret-visible="true"
                  className="break-all font-mono-sm text-mono-sm text-text-primary"
                >
                  {props.revealedValue}
                </span>
              ) : (
                <span
                  data-env-secret-masked="true"
                  className="font-mono-sm text-mono-sm tracking-wider text-text-primary"
                >
                  ••••••••
                </span>
              )}
              <button
                type="button"
                data-env-action="reveal"
                aria-label={revealed ? `隐藏 ${variable.key} 的敏感值` : `显示 ${variable.key} 的敏感值`}
                aria-pressed={revealed}
                title={revealed ? '隐藏敏感值' : '临时显示敏感值'}
                disabled={props.revealBusy}
                onClick={() => props.onToggleReveal(variable)}
                className="ml-1 inline-flex h-5 w-5 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
              >
                {revealed ? <EyeOffIcon size={15} /> : <EyeIcon size={15} />}
              </button>
            </div>
          ) : (
            <div className="inline-flex min-h-6 items-center gap-1.5 rounded-lg border border-border/50 bg-surface-sunken px-2 text-body-sm text-body-sm text-text-primary">
              <span className="font-label-sm text-label-sm text-text-secondary">值</span>
              <span className="break-all font-mono-sm text-mono-sm text-text-primary">
                {variable.plainValue === undefined || variable.plainValue === ''
                  ? '（空）'
                  : variable.plainValue}
              </span>
            </div>
          )}

          <span
            className="font-body-sm text-body-sm text-text-secondary"
            title={referenceTitle}
          >
            {referenceText}
          </span>
          {isSecret && !pending ? (
            <span className="font-body-sm text-body-sm text-text-secondary">已加密保存</span>
          ) : null}
          <span className="inline-flex h-5 items-center rounded-lg bg-surface-sunken px-1.5 font-label-sm text-label-sm text-text-secondary">
            {scopeSourceLabel(variable.scope)}
          </span>
          {variable.updatedBy.type === 'agent' ? (
            <span
              className="inline-flex h-5 items-center gap-1 rounded-lg bg-accent-soft/60 px-1.5 font-label-sm text-label-sm text-accent-ink"
              title={
                workflowName === undefined
                  ? `Agent 更新于 ${fullTime}`
                  : `工作流「${workflowName}」的 Agent 更新于 ${fullTime}`
              }
            >
              <Icon name="smart_toy" size={12} />
              <span>Agent 自动更新 · {relativeTime}</span>
            </span>
          ) : (
            <span
              className="font-body-sm text-body-sm text-text-secondary"
              title={`用户更新于 ${fullTime}`}
            >
              用户更新于 {relativeTime}
            </span>
          )}
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
        {pending ? (
          <button
            type="button"
            data-env-action="fill"
            onClick={() => props.onEdit(variable)}
            className="h-7 rounded-lg px-2.5 font-label-md text-label-md font-semibold text-accent transition-colors hover:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
          >
            补填
          </button>
        ) : (
          <>
            <button
              type="button"
              data-env-action="edit"
              onClick={() => props.onEdit(variable)}
              className={ACTION_BUTTON}
            >
              编辑
            </button>
            <button
              type="button"
              data-env-action="history"
              onClick={() => props.onHistory(variable)}
              className={ACTION_BUTTON}
            >
              历史
            </button>
          </>
        )}
        <button
          type="button"
          data-env-action="delete"
          onClick={() => props.onDelete(variable)}
          className="h-7 rounded-lg px-2.5 font-label-md text-label-md text-danger transition-colors hover:bg-danger-soft/40 focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
        >
          删除
        </button>
      </div>
    </li>
  );
}
