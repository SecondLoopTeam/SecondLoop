import { useEffect, useState } from 'react';
import type { BuildJobUiStatus, BuildProgressState } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { BuildStageTimeline } from './BuildStageTimeline.js';
import { humanizeValidationReason, nodeLabelsFromGraph } from './build-humanize.js';

/**
 * The "keep the scene" recovery card (2B), shared by the soft-pause, manual-stop and failure
 * states.
 *
 * It explains the interruption in plain language (never a raw 502 or a JSON stack), keeps a
 * prefilled editable requirement box so the operator does not retype, and shows the right
 * action set per state: a soft-pause offers "继续尝试修复" alongside "原样重试"; a stop or a
 * failure offers only "原样重试". Every state offers "按修改后需求重新生成" and a quiet
 * "放弃草稿并返回空工作台".
 */

export function recoveryHeading(
  status: BuildJobUiStatus,
  pauseType: 'duplicate' | 'max_rounds' | null,
  round: number,
): string {
  if (status === 'paused') {
    if (pauseType === 'duplicate') return '自动修复已暂停 · 检测到重复失败原因';
    return `自动修复已暂停 · 第 ${String(Math.max(round, 3))} 轮仍存在配置冲突`;
  }
  if (status === 'stopped') return '已手动停止生成';
  if (status === 'failed') return '生成已中断';
  return '建流已暂停';
}

export function recoveryDescription(
  status: BuildJobUiStatus,
  pauseType: 'duplicate' | 'max_rounds' | null,
  failedMessage: string | null,
): string {
  if (status === 'paused') {
    if (pauseType === 'duplicate') {
      return '相邻两轮返回了完全相同的失败原因或变更集合，为避免空耗已自动暂停，并为你保留了当前草稿现场。';
    }
    return '连续多轮校验仍未通过，已为你保留当前草稿现场，可继续修复、原样重试或补充说明后重新生成。';
  }
  if (status === 'stopped') {
    return '已按你的要求中止正在进行的模型调用，未定型的草稿不会产生孤儿工作流，现场已保留可随时恢复。';
  }
  if (status === 'failed') {
    return failedMessage !== null && failedMessage.trim() !== ''
      ? `生成过程中断：${failedMessage}。已保留最后一次有效草稿，修好配置后可直接重试。`
      : '生成过程中断（网络或上游模型异常），已保留最后一次有效草稿，可原样重试或补充说明后重新生成。';
  }
  return '建流任务当前不可继续。';
}

/** Trim the edited request; an empty box must never overwrite the stored instruction. */
export function resolveRegenerateInstruction(edited: string): string | null {
  const trimmed = edited.trim();
  return trimmed === '' ? null : trimmed;
}

export function BuildRecoveryCard(props: {
  status: BuildJobUiStatus;
  pauseType: 'duplicate' | 'max_rounds' | null;
  instruction: string;
  failedMessage: string | null;
  progress: BuildProgressState;
  onContinue?: () => void;
  onRetry(): void;
  onRegenerate(instruction: string): void;
  onAbandon(): void;
}) {
  const [edited, setEdited] = useState(props.instruction);
  const [roundLogOpen, setRoundLogOpen] = useState(false);
  // Resuming another job (or regenerating with a new request) changes `instruction` while the
  // card stays mounted if the key did not change; keep the editable box in step so the operator
  // never gets a stale prefilled request.
  useEffect(() => {
    setEdited(props.instruction);
  }, [props.instruction]);
  const showContinue = props.status === 'paused' && props.onContinue !== undefined;
  const nodeLabels = nodeLabelsFromGraph(props.progress.draftGraph);
  const failedMessage =
    props.failedMessage === null
      ? null
      : humanizeValidationReason(props.failedMessage, nodeLabels);
  const regenerateInstruction = resolveRegenerateInstruction(edited);

  return (
    <section
      className="w-[520px] max-w-[calc(100%-2rem)] rounded-xl border border-border bg-surface p-5 shadow-[0_8px_30px_rgba(19,27,46,0.08)]"
      data-build-recovery="true"
      data-recovery-status={props.status}
    >
      <div className="flex items-start gap-3">
        <div
          className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
            props.status === 'failed'
              ? 'border-danger/40 bg-danger-soft/60'
              : 'border-warning-soft bg-warning-soft/60'
          }`}
        >
          <Icon
            name={props.status === 'failed' ? 'error' : 'warning'}
            size={18}
            className={props.status === 'failed' ? 'text-danger-ink' : 'text-warning-ink'}
          />
        </div>
        <div className="flex flex-col gap-1">
          <h1 className="font-headline-sm text-headline-sm text-text-primary">
            {recoveryHeading(props.status, props.pauseType, props.progress.round)}
          </h1>
          <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
            {recoveryDescription(props.status, props.pauseType, failedMessage)}
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-2.5 rounded-lg border border-border/60 bg-surface-sunken/60 p-3">
        <BuildStageTimeline
          stages={props.progress.stages}
          variant="dock"
          status={props.status}
          round={props.progress.round}
          pauseType={props.pauseType}
          stepCount={props.progress.draftGraph?.nodes.length ?? 0}
          edgeCount={props.progress.draftGraph?.edges.length ?? 0}
        />
        {props.progress.roundLog.length > 0 ? (
          <div className="border-t border-border/50 pt-2">
            <button
              type="button"
              onClick={() => setRoundLogOpen((value) => !value)}
              className="flex items-center gap-0.5 font-label-sm text-label-sm text-accent hover:underline"
            >
              <span>
                {roundLogOpen ? '收起' : '展开'} {props.progress.roundLog.length} 轮修复记录
              </span>
              <Icon
                name="expand_more"
                size={14}
                className="transition-transform duration-150"
                style={roundLogOpen ? { transform: 'rotate(180deg)' } : undefined}
              />
            </button>
            {roundLogOpen ? (
              <div className="mt-2.5 space-y-1.5 border-l-2 border-warning-soft pl-4 font-body-sm text-body-sm text-text-secondary">
                {props.progress.roundLog.map((entry) => (
                  <div key={`${String(entry.round)}-${entry.reason}`} className="flex items-start justify-between gap-2">
                    <span>第 {entry.round} 轮：{humanizeValidationReason(entry.reason, nodeLabels)}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="mt-4 flex flex-col gap-1.5">
        <label
          className="font-label-md text-label-md text-text-primary"
          htmlFor="build-recovery-instruction"
        >
          微调需求（可选）
        </label>
        <textarea
          id="build-recovery-instruction"
          value={edited}
          onChange={(event) => setEdited(event.target.value)}
          rows={2}
          className="w-full resize-none rounded-lg border border-border bg-surface px-3 py-2 font-body-md text-body-md text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
        />
        <span className="font-label-sm text-label-sm text-text-secondary">
          {regenerateInstruction === null
            ? '修改后的需求不能为空；如需保持原需求可直接点「原样重试」'
            : '可补充字段或格式要求，无需重新输入'}
        </span>
      </div>

      <div className="mt-4 flex items-center justify-between gap-2 border-t border-border/60 pt-2">
        <button
          type="button"
          onClick={props.onAbandon}
          className="whitespace-nowrap font-label-md text-label-md text-text-secondary transition-colors hover:text-text-primary"
        >
          放弃草稿并返回空工作台
        </button>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={regenerateInstruction === null}
            onClick={() => {
              if (regenerateInstruction === null) return;
              props.onRegenerate(regenerateInstruction);
            }}
            className="h-8 whitespace-nowrap rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
          >
            按修改后需求重新生成
          </button>
          {showContinue ? (
            <button
              type="button"
              onClick={props.onContinue}
              className="h-8 whitespace-nowrap rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken active:scale-95"
            >
              继续尝试修复
            </button>
          ) : null}
          <button
            type="button"
            onClick={props.onRetry}
            className="h-8 whitespace-nowrap rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover active:scale-95"
          >
            原样重试
          </button>
        </div>
      </div>
    </section>
  );
}
