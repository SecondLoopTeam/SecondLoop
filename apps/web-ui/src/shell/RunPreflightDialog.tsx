import type { PreflightAction, PreflightItem, PreflightReport } from '@secondloop/core';
import { useEffect, useRef, useState, type JSX } from 'react';
import { Icon } from '../icons/Icon.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import { ModelReplaceSection } from './model-replace-dialog/ModelReplaceSection.js';
import {
  collectModelAffectedSteps,
  isModelReplaceBlock,
  modelChoiceKey,
  resolveModelChoice,
} from './model-replace-dialog/model-preflight.js';
import type { ModelReplacementDecision } from './model-replace-dialog/model-preflight.js';

/**
 * The pre-run check dialog.
 *
 * A blocking item is not the operator's call: the footer only points them back to the
 * canvas or settings. When there is nothing blocking, the reminder is theirs to skip, so
 * the dialog offers "忽略提醒，仍然运行" with a cancel next to it.
 *
 * Model blocks with affected steps render the S3A replacement rows in place: choose a
 * same-kind alternative per step, then either apply it to this run only (unchecked, the
 * default) or save it back into the workflow (checked) before starting.
 */

export interface RunPreflightDialogProps {
  report: PreflightReport;
  onAction?(item: PreflightItem, action: PreflightAction): void;
  onRunAnyway(): void;
  onClose(): void;
  /**
   * Jump to the first missing shared-parameter / pending-asset row (2A, Issue #33).
   * Shown as 「前往补齐」 when the report carries `suggest:shared:*` items.
   */
  onGoFill?(): void;
  /** Confirm the model replacements and start the run (or write them back when checked). */
  onConfirmModelReplacements?(decision: ModelReplacementDecision): void;
  /** Issue #89: jump to the MCP settings section (optionally focused on one server). */
  onOpenMcp?(item: PreflightItem, serverId?: string): void;
  /** Issue #89: launch the #82 single-step AI re-adapt flow with a prefilled drift hint. */
  onAdaptMcpStep?(item: PreflightItem, nodeId: string, prefill: string): void;
  /** Issue #89: locate the drifting step's drawer so the operator can adjust by hand. */
  onManualFixMcp?(item: PreflightItem, nodeId: string): void;
  starting?: boolean;
  /** A server rejection (e.g. a 422 after an alternative was just disabled) to show in-dialog. */
  error?: string | null;
}

const PREFLIGHT_ESCAPE_SCOPE = 'run-preflight-dialog';

const ACTION_LABELS: Record<PreflightAction['kind'], string> = {
  focus: '画布定位',
  'open-models': '去配模型',
  'open-accounts': '去登录',
  'open-proxy': '去配代理',
  'retry-skills': '重新检查',
  'open-mcp': '去设置中心修复',
  'adapt-mcp-step': '让 AI 一键适配此步骤',
};

interface PreflightGroupProps {
  tone: 'block' | 'suggest';
  title: string;
  groupKey?: string;
  items: readonly PreflightItem[];
  onAction?(item: PreflightItem, action: PreflightAction): void;
  /** MCP availability block: jump straight to the MCP settings section / the affected server. */
  onOpenMcp?(item: PreflightItem, serverId?: string): void;
  /** MCP destructive drift: launch the #82 single-step AI re-adapt flow with a prefilled hint. */
  onAdaptMcpStep?(item: PreflightItem, nodeId: string, prefill: string): void;
  /** MCP destructive drift: locate the step's drawer so the operator can adjust by hand. */
  onManualFixMcp?(item: PreflightItem, nodeId: string): void;
}

/**
 * Merge a server-side 409 `mcp_preflight_failed` item list into the current preflight report.
 *
 * Appends only new ids, so re-clicking 运行 after a partial fix updates rather than duplicates
 * the same block. Works from `null` too, which is the normal case (the client preflight passed
 * but the server probe caught an unreachable server).
 */
export function mergeMcpPreflightFailure(
  current: PreflightReport | null,
  items: readonly PreflightItem[],
): PreflightReport {
  const base: PreflightReport = current ?? { blocks: [], suggestions: [], blockedEdgeIds: [] };
  const seen = new Set(
    [...base.blocks, ...base.suggestions].map((entry) => entry.id),
  );
  const nextBlocks = [...base.blocks];
  const nextSuggestions = [...base.suggestions];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    if (item.severity === 'suggest') nextSuggestions.push(item);
    else nextBlocks.push(item);
  }
  return {
    ...base,
    blocks: nextBlocks,
    suggestions: nextSuggestions,
  };
}

/** A prefill instruction for the AI re-adapt flow, built from the drift finding. */
export function buildMcpAdaptPrefill(item: PreflightItem): string {
  return [
    `外部 MCP 工具结构已变化：${item.title}。`,
    item.message,
    '请让这一步重新适配参数映射：保留仍然存在的已映射字段，补齐新增的必填参数，并与当前工具的 inputSchema 对齐；不确定的字段标注清楚。',
  ]
    .filter((part) => part.trim() !== '')
    .join('\n');
}

function PreflightGroup(props: PreflightGroupProps): JSX.Element {
  const block = props.tone === 'block';
  return (
    <section {...(props.groupKey === undefined ? {} : { 'data-preflight-group': props.groupKey })}>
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
          // Issue #89: MCP items get their own S3 layout — an availability block jumps to the
          // settings centre, a destructive-drift block offers AI re-adapt + manual adjust.
          if (action?.kind === 'adapt-mcp-step' && item.category === 'mcp') {
            return (
              <li
                key={item.id}
                data-mcp-preflight-item="adapt"
                className={`flex flex-col gap-3 rounded-xl border-l-[3px] px-space-md py-2.5 ${
                  block ? 'border-danger bg-danger-soft/30' : 'border-warning bg-warning-soft/30'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="break-words font-label-md text-label-md font-semibold text-text-primary">
                      {item.title}
                    </span>
                    <span className="rounded bg-danger-soft px-1.5 py-0.5 font-label-sm text-label-sm text-danger-ink">
                      破坏性变更
                    </span>
                  </div>
                  <div className="mt-0.5 break-words font-body-sm text-body-sm text-text-secondary">
                    {item.message}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    data-mcp-preflight-manual="true"
                    onClick={() => {
                      if (props.onManualFixMcp !== undefined) {
                        props.onManualFixMcp(item, action.nodeId);
                        return;
                      }
                      props.onAction?.(item, { kind: 'focus', nodeId: action.nodeId, edgeIds: [] });
                    }}
                    className="h-8 shrink-0 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                  >
                    手动调整
                  </button>
                  <button
                    type="button"
                    data-mcp-preflight-adapt="true"
                    onClick={() => {
                      if (props.onAdaptMcpStep !== undefined) {
                        props.onAdaptMcpStep(item, action.nodeId, buildMcpAdaptPrefill(item));
                        return;
                      }
                      props.onAction?.(item, action);
                    }}
                    className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
                  >
                    <Icon name="auto_fix_high" size={15} />
                    让 AI 一键适配此步骤
                  </button>
                </div>
              </li>
            );
          }
          if (action?.kind === 'open-mcp' && item.category === 'mcp') {
            const labels = buildMcpOpenLabel(item);
            return (
              <li
                key={item.id}
                data-mcp-preflight-item="open"
                className={`flex items-center justify-between gap-space-md rounded-xl border-l-[3px] px-space-md py-2.5 ${
                  block ? 'border-danger bg-danger-soft/30' : 'border-warning bg-warning-soft/30'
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
                <button
                  type="button"
                  data-mcp-preflight-open="true"
                  onClick={() => {
                    if (props.onOpenMcp !== undefined) {
                      props.onOpenMcp(item, action.serverId);
                      return;
                    }
                    props.onAction?.(item, action);
                  }}
                  className="h-7 shrink-0 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                >
                  {labels}
                </button>
              </li>
            );
          }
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
              {action === undefined || props.onAction === undefined ? null : (
                <button
                  type="button"
                  onClick={() => props.onAction?.(item, action)}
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

/** The MCP availability button reads "重新授权" for an OAuth-expired block, else "修复". */
function buildMcpOpenLabel(item: PreflightItem): string {
  return /授权|OAuth|过期/iu.test(`${item.title} ${item.message}`)
    ? '去设置中心重新授权'
    : '去设置中心修复';
}

function RunPreflightDialogContent(props: RunPreflightDialogProps): JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);

  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;

  const [selectedModelIds, setSelectedModelIds] = useState<Record<string, string>>({});
  const [saveAsDefault, setSaveAsDefault] = useState(false);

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
  const modelBlocks = blocks.filter(isModelReplaceBlock);
  const genericBlocks = blocks.filter((item) => !isModelReplaceBlock(item));
  const mcpBlocks = genericBlocks.filter((item) => item.category === 'mcp');
  const otherGenericBlocks = genericBlocks.filter((item) => item.category !== 'mcp');
  const modelSteps = collectModelAffectedSteps(modelBlocks);
  const resolvedModelIds: Record<string, string> = {};
  let modelChoicesComplete = modelSteps.length > 0;
  for (const step of modelSteps) {
    const choice = resolveModelChoice(step, selectedModelIds);
    if (choice === undefined) {
      modelChoicesComplete = false;
    } else {
      resolvedModelIds[modelChoiceKey(step.stepId, step.slot)] = choice;
    }
  }
  const hasSharedSuggestions = suggestions.some((item) => item.id.startsWith('suggest:shared:'));
  const onlyModelBlocks = modelBlocks.length > 0 && genericBlocks.length === 0;
  const modelSettingsLinkItem =
    modelBlocks.find((item) => item.action?.kind === 'open-models') ?? modelBlocks[0];
  const subtitle =
    blocks.length > 0
      ? `发现 ${blocks.length} 项阻断问题${
          suggestions.length > 0 ? `、${suggestions.length} 项提醒` : ''
        }，修复后即可顺畅运行`
      : `发现 ${suggestions.length} 项提醒`;

  const confirmModelReplacements = (): void => {
    if (!modelChoicesComplete || props.onConfirmModelReplacements === undefined) return;
    props.onConfirmModelReplacements({
      steps: modelSteps,
      selectedModelIds: resolvedModelIds,
      saveAsDefault,
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/25 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="run-preflight-title"
        className="flex w-full max-w-[620px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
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
          {props.error === undefined || props.error === null || props.error === '' ? null : (
            <p
              role="alert"
              data-preflight-error="true"
              className="rounded-lg border border-danger/40 bg-danger-soft/50 px-3 py-2 font-body-sm text-body-sm text-danger-ink"
            >
              {props.error}
            </p>
          )}
          {modelBlocks.length > 0 ? (
            <ModelReplaceSection
              steps={modelSteps}
              selectedModelIds={resolvedModelIds}
              onSelect={(stepId, slot, modelId) =>
                setSelectedModelIds((current) => ({
                  ...current,
                  [modelChoiceKey(stepId, slot)]: modelId,
                }))
              }
              saveAsDefault={saveAsDefault}
              onToggleSaveAsDefault={setSaveAsDefault}
              disabled={props.starting === true}
            />
          ) : null}
          {otherGenericBlocks.length > 0 ? (
            <PreflightGroup
              tone="block"
              title="必须解决（阻断运行）"
              groupKey="generic"
              items={otherGenericBlocks}
              onAction={props.onAction}
              {...(props.onOpenMcp === undefined ? {} : { onOpenMcp: props.onOpenMcp })}
              {...(props.onAdaptMcpStep === undefined ? {} : { onAdaptMcpStep: props.onAdaptMcpStep })}
              {...(props.onManualFixMcp === undefined ? {} : { onManualFixMcp: props.onManualFixMcp })}
            />
          ) : null}
          {mcpBlocks.length > 0 ? (
            <PreflightGroup
              tone="block"
              title="MCP 服务器（阻断运行）"
              groupKey="mcp"
              items={mcpBlocks}
              onAction={props.onAction}
              {...(props.onOpenMcp === undefined ? {} : { onOpenMcp: props.onOpenMcp })}
              {...(props.onAdaptMcpStep === undefined ? {} : { onAdaptMcpStep: props.onAdaptMcpStep })}
              {...(props.onManualFixMcp === undefined ? {} : { onManualFixMcp: props.onManualFixMcp })}
            />
          ) : null}
          {suggestions.length > 0 ? (
            <PreflightGroup
              tone="suggest"
              title="建议检查（不阻断）"
              items={suggestions}
              onAction={props.onAction}
              {...(props.onOpenMcp === undefined ? {} : { onOpenMcp: props.onOpenMcp })}
              {...(props.onAdaptMcpStep === undefined ? {} : { onAdaptMcpStep: props.onAdaptMcpStep })}
              {...(props.onManualFixMcp === undefined ? {} : { onManualFixMcp: props.onManualFixMcp })}
            />
          ) : null}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border bg-surface-sunken/40 px-space-xl py-space-md">
          {onlyModelBlocks ? (
            <>
              {props.onAction === undefined || modelSettingsLinkItem === undefined ? null : (
                <button
                  type="button"
                  onClick={() => props.onAction?.(modelSettingsLinkItem, { kind: 'open-models' })}
                  className="mr-auto font-label-md text-label-md text-accent hover:underline"
                >
                  前往设置中心管理模型
                </button>
              )}
              <button
                type="button"
                onClick={props.onClose}
                className="h-8 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
              >
                取消
              </button>
              <button
                type="button"
                onClick={confirmModelReplacements}
                disabled={
                  props.starting === true ||
                  !modelChoicesComplete ||
                  props.onConfirmModelReplacements === undefined
                }
                className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
              >
                {props.starting ? '启动中…' : '替换并开始运行'}
              </button>
            </>
          ) : blocks.length > 0 ? (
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
  if (
    props.report.blocks.length === 0 &&
    props.report.suggestions.length === 0 &&
    (props.error === undefined || props.error === null || props.error === '')
  ) {
    return null;
  }
  return <RunPreflightDialogContent {...props} />;
}
