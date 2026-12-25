import { useEffect, useId, useRef, useState } from 'react';
import type { SkillVersionTrialMode } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import type { TrialBlockedReason } from '../lib/evolution-status.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';

/**
 * Issue 110: controlled-trial sizing dialog and the retire-active-version safety confirmation.
 *
 * The trial dialog owns two shapes: the normal form (`shadow` vs `nextN`, sample count,
 * optional item keys and the hard-budget panel) and the fail-closed blocked state showing the
 * concrete intercepted tools/script primitives with a `改为人工晋升` primary action.
 *
 * The retire dialog forces an explicit fallback selection (a historical stable version or
 * restoring the public baseline) before its solid destructive confirm button enables.
 *
 * Both dialogs use the repository's shared modal conventions: Escape closes them (except while
 * a request is in flight), opening focuses the first control, and Tab is trapped inside.
 */

export const TRIAL_DEFAULT_SAMPLE_N = 3;
export const TRIAL_MAX_SAMPLE_N = 10;
export const TRIAL_MIN_SAMPLE_N = 1;

const TRIAL_ESCAPE_SCOPE = 'skill-version-trial-dialog';
const RETIRE_ESCAPE_SCOPE = 'skill-version-retire-dialog';

/** The static hard-budget ceiling shown in the trial dialog (server-enforced). */
export const TRIAL_HARD_BUDGET_LINES = [
  '样本上限：10 次',
  '墙钟上限：10 分钟',
  '单次 Token 上限：120,000',
  '模型调用 ≤ 30 次 · 沙箱 ≤ 300s',
] as const;

export const TRIAL_BUDGET_FOOTNOTE =
  '触发任一上限或超时将后台自动中止并结算，关闭页面同样生效，绝不自动晋升上线。';

export const TRIAL_MODE_DESCRIPTION: Record<SkillVersionTrialMode, string> = {
  shadow: '复用冻结历史输入独立运行，不修改线上草稿与当前生效版本，完成后汇总基线对比。',
  nextN: '在后续真实运行中按名额抽样灰度执行，超 24 小时自动失效，绝不自动晋升。',
};

export const TRIAL_MODE_LABEL: Record<SkillVersionTrialMode, string> = {
  shadow: '影子试跑 (shadow)',
  nextN: '后续 N 次抽样 (nextN)',
};

function clampSampleCount(value: number): number {
  if (!Number.isFinite(value)) return TRIAL_DEFAULT_SAMPLE_N;
  return Math.min(TRIAL_MAX_SAMPLE_N, Math.max(TRIAL_MIN_SAMPLE_N, Math.round(value)));
}

export interface TrialStartRequest {
  mode: SkillVersionTrialMode;
  sampleCount: number;
  /** Optional sample item keys; blank lets the server derive from the latest run. */
  itemKeys?: string[];
}

export interface SkillVersionTrialDialogProps {
  stepName: string;
  /** Short version tag shown in the header badge, e.g. `v1.5`. */
  candidateLabel: string;
  /** Current active version label the candidate is compared against. */
  baselineLabel?: string;
  initialMode?: SkillVersionTrialMode;
  initialSampleCount?: number;
  /** Non-empty switches the dialog into the fail-closed safety-blocked state. */
  blockedReasons?: readonly TrialBlockedReason[];
  submitting?: boolean;
  error?: string | null;
  onStart?(request: TrialStartRequest): void | Promise<void>;
  onManualPromote?(): void | Promise<void>;
  onClose(): void;
  onCancel?: () => void;
}

const REASON_TOKEN_RE =
  /(browser_[A-Za-z0-9_]+|mcp__[A-Za-z0-9_]+|fetch\(|https?:\/\/[^\s，；、]+|node:[a-z]+|child_process|exec\(|spawn\(|WebSocket|curl|wget|eval\(|Function\(|import\()/gu;

/** Extract concrete tool/primitive tokens from a server safety reason (never rely on code). */
export function trialBlockedReasonTokens(reason: TrialBlockedReason): string[] {
  const tokens = new Set<string>(reason.code ?? []);
  for (const match of reason.message.matchAll(REASON_TOKEN_RE)) tokens.add(match[0]);
  return [...tokens];
}

function parseItemKeys(text: string): string[] | undefined {
  const keys = text
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  return keys.length === 0 ? undefined : keys;
}

function useSkillVersionModalEscape(
  scope: string,
  busyRef: { current: boolean },
  onClose: () => void,
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scope)) return;
      event.preventDefault();
      if (!busyRef.current) onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, [scope]);
}

export function SkillVersionTrialDialog(props: SkillVersionTrialDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const [mode, setMode] = useState<SkillVersionTrialMode>(props.initialMode ?? 'shadow');
  const [sampleCount, setSampleCount] = useState<number>(
    clampSampleCount(props.initialSampleCount ?? TRIAL_DEFAULT_SAMPLE_N),
  );
  const [itemKeysText, setItemKeysText] = useState('');
  const blockedReasons = props.blockedReasons ?? [];
  const blocked = blockedReasons.length > 0;
  const busy = props.submitting === true;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useSkillVersionModalEscape(TRIAL_ESCAPE_SCOPE, busyRef, props.onClose);

  const handleStart = (): void => {
    if (busy || blocked) return;
    const itemKeys = parseItemKeys(itemKeysText);
    void props.onStart?.({
      mode,
      sampleCount: clampSampleCount(sampleCount),
      ...(itemKeys === undefined ? {} : { itemKeys }),
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/40 p-4"
      data-skill-version-trial-dialog="true"
      data-trial-dialog-state={blocked ? 'blocked' : 'normal'}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[92vh] w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-border bg-surface-raised shadow-xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border/60 px-5 pb-3 pt-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2
                id={titleId}
                className="font-headline-sm text-headline-sm font-semibold text-text-primary"
              >
                发起受控试跑
              </h2>
              <span className="whitespace-nowrap rounded-lg bg-accent-soft px-2 py-0.5 font-mono-sm text-mono-sm font-medium text-accent-ink">
                {props.candidateLabel} 候选
              </span>
            </div>
            <p className="mt-1 break-words font-body-sm text-body-sm text-text-secondary">
              步骤：{props.stepName}
              {props.baselineLabel === undefined
                ? null
                : ` · 对比基线：${props.baselineLabel}（当前生效）`}
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            data-trial-close="true"
            disabled={busy}
            onClick={props.onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        {blocked ? (
          <>
            <div className="flex flex-col gap-3 px-5 py-3.5">
              <div
                role="alert"
                data-trial-blocked-banner="true"
                className="flex items-center gap-2 rounded-xl bg-danger-soft px-3 py-2 text-danger-ink"
              >
                <Icon name="error" size={18} className="shrink-0" />
                <span className="font-label-md text-label-md font-semibold">
                  当前步骤不可自动试跑（安全阻断）
                </span>
              </div>
              <ul className="flex flex-col gap-1.5 rounded-xl border border-border/60 bg-surface-sunken px-3.5 py-2.5 font-body-sm text-body-sm text-text-primary">
                {blockedReasons.map((reason, index) => {
                  const tokens = trialBlockedReasonTokens(reason);
                  return (
                    <li
                      key={`${String(index)}-${reason.message}`}
                      data-trial-blocked-reason="true"
                      className="flex items-start gap-2"
                    >
                      <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-danger" />
                      <span className="min-w-0 break-words">
                        {reason.message}
                        {tokens.length === 0 ? null : (
                          <span className="mt-1 flex flex-wrap items-center gap-1">
                            {tokens.map((item, tokenIndex) => (
                              <code
                                key={`${String(tokenIndex)}-${item}`}
                                data-trial-blocked-code="true"
                                className="rounded bg-danger-soft px-1 font-mono-sm text-mono-sm text-danger-ink"
                              >
                                {item}
                              </code>
                            ))}
                          </span>
                        )}
                      </span>
                    </li>
                  );
                })}
                <li className="flex items-start gap-2">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-danger" />
                  <span className="break-words">已按 fail-closed 拦截，0 次触发实际运行</span>
                </li>
              </ul>
              <p className="break-words font-body-sm text-body-sm text-text-secondary">
                如需应用此版本，请人工核对改动差异后直接晋升。
              </p>
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-border/60 px-5 py-2.5">
              <button
                type="button"
                data-trial-cancel="true"
                disabled={busy}
                onClick={props.onCancel ?? props.onClose}
                className="h-8 rounded-lg border border-border bg-surface-raised px-3.5 font-label-md text-label-md text-text-primary transition-all hover:bg-surface-sunken disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                关闭
              </button>
              <button
                type="button"
                data-trial-manual-promote="true"
                disabled={busy || props.onManualPromote === undefined}
                onClick={() => void props.onManualPromote?.()}
                className="h-8 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white transition-all hover:bg-accent-solid-hover disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                {busy ? '晋升中…' : '改为人工晋升'}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-col gap-4 overflow-y-auto px-5 py-4">
              <div className="flex flex-col gap-2.5" role="radiogroup" aria-label="试跑模式">
                {(['shadow', 'nextN'] as const).map((option) => {
                  const selected = mode === option;
                  return (
                    <label
                      key={option}
                      data-trial-mode-card={option}
                      data-trial-mode-selected={selected ? 'true' : 'false'}
                      className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-all ${
                        selected
                          ? 'border-accent-solid bg-accent-soft/30'
                          : 'border-border bg-surface-raised hover:bg-surface-sunken/50'
                      }`}
                    >
                      <input
                        type="radio"
                        name="trial_mode"
                        value={option}
                        checked={selected}
                        onChange={() => setMode(option)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-accent-solid"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="font-title-md text-title-md text-text-primary">
                            {TRIAL_MODE_LABEL[option]}
                          </span>
                          {option === 'shadow' ? (
                            <span className="rounded bg-accent-soft px-1.5 py-0.5 font-label-sm text-label-sm text-accent-ink">
                              推荐
                            </span>
                          ) : null}
                        </span>
                        <span className="mt-1 block break-words font-body-sm text-body-sm text-text-secondary">
                          {TRIAL_MODE_DESCRIPTION[option]}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="font-label-md text-label-md text-text-primary">抽样样本数</span>
                  <input
                    type="number"
                    min={TRIAL_MIN_SAMPLE_N}
                    max={TRIAL_MAX_SAMPLE_N}
                    value={sampleCount}
                    data-trial-sample-count="true"
                    onChange={(event) => {
                      setSampleCount(clampSampleCount(Number(event.target.value)));
                    }}
                    className="h-8 rounded-lg border border-border bg-surface-raised px-2.5 font-mono-md text-mono-md text-text-primary outline-none focus:border-accent-solid focus:ring-2 focus:ring-focus-ring/30"
                  />
                  <span className="font-body-sm text-body-sm text-text-secondary">
                    默认 3 次，上限 10 次
                  </span>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-label-md text-label-md text-text-primary">
                    样本项（可选）
                  </span>
                  <input
                    type="text"
                    value={itemKeysText}
                    data-trial-item-keys="true"
                    placeholder="留空则自动从最近运行派生"
                    onChange={(event) => setItemKeysText(event.target.value)}
                    className="h-8 rounded-lg border border-border bg-surface-raised px-2.5 font-body-sm text-body-sm text-text-primary outline-none focus:border-accent-solid focus:ring-2 focus:ring-focus-ring/30"
                  />
                  <span className="font-body-sm text-body-sm text-text-secondary">
                    多个样本项用逗号分隔
                  </span>
                </label>
              </div>

              <div
                data-trial-budget-panel="true"
                className="flex flex-col gap-2 rounded-xl border border-border/60 bg-surface-sunken p-3"
              >
                <div className="flex items-center gap-1.5">
                  <Icon name="verified_user" size={16} className="text-accent-ink" />
                  <span className="font-label-md text-label-md text-text-primary">
                    硬预算与自动止损保护
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 font-mono-sm text-mono-sm text-text-primary">
                  {TRIAL_HARD_BUDGET_LINES.map((line) => (
                    <div key={line} className="flex items-center gap-1.5">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent-solid" />
                      <span>{line}</span>
                    </div>
                  ))}
                </div>
                <p className="break-words font-body-sm text-body-sm text-text-secondary">
                  {TRIAL_BUDGET_FOOTNOTE}
                </p>
              </div>

              {props.error === undefined || props.error === null || props.error === '' ? null : (
                <p
                  role="alert"
                  className="rounded-lg bg-danger-soft px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
                >
                  {props.error}
                </p>
              )}
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-border/60 px-5 py-3">
              <button
                type="button"
                data-trial-cancel="true"
                disabled={busy}
                onClick={props.onCancel ?? props.onClose}
                className="h-8 rounded-lg border border-border bg-surface-raised px-3.5 font-label-md text-label-md text-text-primary transition-all hover:bg-surface-sunken disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                取消
              </button>
              <button
                type="button"
                data-trial-start-submit="true"
                disabled={busy || props.onStart === undefined}
                onClick={handleStart}
                className="h-8 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white transition-all hover:bg-accent-solid-hover disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                {busy ? '正在发起试跑…' : '开始受控试跑'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export const RETIRE_BASELINE_TARGET_ID = '__baseline__';

export interface SkillVersionRetireTarget {
  id: string;
  /** Short version label, e.g. `v1.3`. */
  label: string;
  /** Optional metrics/timestamp line shown under the label. */
  meta?: string;
  recommended?: boolean;
}

export interface SkillVersionRetireSelection {
  /** Present when a historical version was chosen; absent for the public baseline. */
  targetVersionId?: string;
  restoreBase: boolean;
}

export interface SkillVersionRetireDialogProps {
  activeLabel: string;
  targets: readonly SkillVersionRetireTarget[];
  baselineLabel?: string;
  initialTargetId?: string;
  submitting?: boolean;
  error?: string | null;
  onConfirm(selection: SkillVersionRetireSelection): void | Promise<void>;
  onClose(): void;
  onCancel?: () => void;
}

export function SkillVersionRetireDialog(props: SkillVersionRetireDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const defaultTarget =
    props.initialTargetId ??
    props.targets.find((target) => target.recommended === true)?.id ??
    props.targets[0]?.id ??
    RETIRE_BASELINE_TARGET_ID;
  const [selectedId, setSelectedId] = useState<string>(defaultTarget);
  const busy = props.submitting === true;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useSkillVersionModalEscape(RETIRE_ESCAPE_SCOPE, busyRef, props.onClose);
  const selectedIsBaseline = selectedId === RETIRE_BASELINE_TARGET_ID;
  const baselineLabel = props.baselineLabel ?? '恢复公共技能基线';

  const confirm = (): void => {
    if (busy) return;
    if (selectedIsBaseline) {
      void props.onConfirm({ restoreBase: true });
      return;
    }
    void props.onConfirm({ targetVersionId: selectedId, restoreBase: false });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/40 p-4"
      data-skill-version-retire-dialog="true"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[92vh] w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-border bg-surface-raised shadow-xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border/60 px-5 pb-2.5 pt-3.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <h2
              id={titleId}
              className="font-headline-sm text-headline-sm font-semibold text-text-primary"
            >
              停用当前生效版本
            </h2>
            <span className="whitespace-nowrap rounded-lg bg-success-soft px-2 py-0.5 font-mono-sm text-mono-sm font-medium text-success-ink">
              {props.activeLabel} 当前生效
            </span>
          </div>
          <button
            type="button"
            aria-label="关闭"
            disabled={busy}
            onClick={props.onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        <div className="flex flex-col gap-3 overflow-y-auto px-5 py-3.5">
          <div
            data-retire-warning="true"
            className="flex items-center gap-2 rounded-xl bg-warning-soft px-3 py-2 text-warning-ink"
          >
            <Icon name="warning" size={17} className="shrink-0" />
            <span className="break-words font-body-sm text-body-sm font-medium">
              停用当前生效版本必须选择回退目标，以防步骤悬空无可用技能。
            </span>
          </div>

          <div className="flex flex-col gap-2" role="radiogroup" aria-label="停用回退目标">
            {props.targets.map((target) => {
              const selected = selectedId === target.id;
              return (
                <label
                  key={target.id}
                  data-retire-target={target.id}
                  data-retire-target-selected={selected ? 'true' : 'false'}
                  className={`flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2 transition-all ${
                    selected
                      ? 'border-accent-solid bg-accent-soft/20'
                      : 'border-border bg-surface-raised hover:bg-surface-sunken/50'
                  }`}
                >
                  <input
                    type="radio"
                    name="retire_target"
                    value={target.id}
                    checked={selected}
                    onChange={() => setSelectedId(target.id)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-accent-solid"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-label-md text-label-md font-semibold text-text-primary">
                        回退到历史稳定版本 {target.label}
                      </span>
                      {target.recommended === true ? (
                        <span className="rounded bg-accent-soft px-1.5 py-0.5 font-label-sm text-label-sm text-accent-ink">
                          推荐
                        </span>
                      ) : null}
                    </span>
                    {target.meta === undefined ? null : (
                      <span className="mt-0.5 block break-words font-mono-sm text-mono-sm text-text-secondary">
                        {target.meta}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
            <label
              data-retire-target={RETIRE_BASELINE_TARGET_ID}
              data-retire-target-selected={selectedIsBaseline ? 'true' : 'false'}
              className={`flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2 transition-all ${
                selectedIsBaseline
                  ? 'border-accent-solid bg-accent-soft/20'
                  : 'border-border bg-surface-raised hover:bg-surface-sunken/50'
              }`}
            >
              <input
                type="radio"
                name="retire_target"
                value={RETIRE_BASELINE_TARGET_ID}
                checked={selectedIsBaseline}
                onChange={() => setSelectedId(RETIRE_BASELINE_TARGET_ID)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-accent-solid"
              />
              <span className="min-w-0 flex-1">
                <span className="block font-label-md text-label-md font-semibold text-text-primary">
                  {baselineLabel}
                </span>
                <span className="mt-0.5 block break-words font-body-sm text-body-sm text-text-secondary">
                  重置为工作流初始默认技能配置
                </span>
              </span>
            </label>
          </div>

          {props.error === undefined || props.error === null || props.error === '' ? null : (
            <p
              role="alert"
              className="rounded-lg bg-danger-soft px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
            >
              {props.error}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border/60 px-5 py-2.5">
          <button
            type="button"
            data-retire-cancel="true"
            disabled={busy}
            onClick={props.onCancel ?? props.onClose}
            className="h-8 rounded-lg border border-border bg-surface-raised px-3.5 font-label-md text-label-md text-text-primary transition-all hover:bg-surface-sunken disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            取消
          </button>
          <button
            type="button"
            data-retire-confirm="true"
            disabled={busy}
            onClick={confirm}
            className="h-8 rounded-lg bg-danger-solid px-3.5 font-label-md text-label-md text-white transition-all hover:opacity-90 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            {busy ? '停用中…' : '确认停用并回退'}
          </button>
        </div>
      </div>
    </div>
  );
}
