import { useState } from 'react';
import type { BuildProgressState } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { BuildStageTimeline } from './BuildStageTimeline.js';
import { BuildMiniCapsule } from './BuildMiniCapsule.js';
import { formatElapsed } from './BuildProgressCard.js';
import { humanizeValidationReason, nodeLabelsFromGraph } from './build-humanize.js';

/**
 * The docked progress panel (stage 3) that frees the canvas for the draft preview.
 *
 * A ~350px panel at the bottom-left: a status header, the compact four-step timeline, the
 * human-readable repair reason when one exists, and a collapsible round log. It folds into
 * {@link BuildMiniCapsule} so the operator can inspect the whole dashed draft unobstructed.
 */

function activeStageKey(progress: BuildProgressState): string {
  const active = progress.stages.find((stage) => stage.status === 'active');
  if (active !== undefined) return active.key;
  const pending = progress.stages.find((stage) => stage.status === 'pending');
  if (pending !== undefined) return pending.key;
  return 'finalizing';
}

export function dockTitle(progress: BuildProgressState): string {
  if (progress.status === 'paused') return '已暂停 · 待恢复';
  if (progress.status === 'stopped') return '已手动停止';
  if (progress.status === 'failed') return '生成失败';
  if (progress.status === 'repairing') return `自动修复中 · 第 ${String(Math.max(progress.round, 1))} 轮`;
  return '正在生成';
}

/** A few words for the collapsed capsule; the full timeline lives in the expanded dock. */
export function dockStageLabel(progress: BuildProgressState): string {
  if (progress.status === 'paused') return '待恢复';
  if (progress.status === 'stopped') return '已停止';
  if (progress.status === 'failed') return '生成失败';
  if (progress.status === 'repairing') return `第 ${String(Math.max(progress.round, 1))} 轮修复中`;
  switch (activeStageKey(progress)) {
    case 'ability':
      return '读取可用能力';
    case 'drafting':
      return 'AI 起草中';
    case 'validating':
      return '结构校验中';
    case 'finalizing':
      return '正在定型';
    default:
      return '正在生成';
  }
}

export function BuildProgressDock(props: {
  progress: BuildProgressState;
  elapsedMs: number;
  collapsed: boolean;
  onToggleCollapse(): void;
  onStop(): void;
}) {
  const [roundLogOpen, setRoundLogOpen] = useState(false);
  const { progress } = props;

  if (props.collapsed) {
    return (
      <BuildMiniCapsule
        status={progress.status}
        stageLabel={dockStageLabel(progress)}
        elapsedMs={props.elapsedMs}
        onExpand={props.onToggleCollapse}
        onStop={props.onStop}
      />
    );
  }

  const repairing = progress.status === 'repairing';
  const nodeLabels = nodeLabelsFromGraph(progress.draftGraph);
  const repairReasonText =
    progress.repairReason === null
      ? null
      : humanizeValidationReason(progress.repairReason, nodeLabels);

  return (
    <aside
      className="w-[350px] overflow-hidden rounded-xl border border-border bg-surface shadow-[0_4px_12px_rgba(15,23,42,0.06)]"
      data-build-dock="true"
    >
      <div className="flex items-center justify-between border-b border-border/60 px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <span
            className={`h-2 w-2 animate-pulse-dot rounded-full ${
              repairing ? 'bg-warning' : 'bg-accent'
            }`}
          />
          <span className="font-title-md text-title-md text-text-primary">
            {dockTitle(progress)}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <span className="font-mono-md text-mono-md tabular-nums text-text-secondary">
            {formatElapsed(props.elapsedMs)}
          </span>
          <button
            type="button"
            onClick={props.onToggleCollapse}
            title="折叠为迷你胶囊"
            aria-label="折叠为迷你胶囊"
            className="flex h-6 w-6 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="chevron_right" size={16} />
          </button>
          <button
            type="button"
            onClick={props.onStop}
            className="rounded-lg border border-border bg-surface px-2 py-0.5 font-label-sm text-label-sm text-text-primary transition-colors hover:border-danger/30 hover:bg-danger-soft hover:text-danger-ink"
          >
            停止生成
          </button>
        </div>
      </div>

      <div className="space-y-3 p-3.5">
        <BuildStageTimeline
          stages={progress.stages}
          variant="dock"
          status={progress.status}
          round={progress.round}
          pauseType={progress.pauseType}
          stepCount={progress.draftGraph?.nodes.length ?? 0}
          edgeCount={progress.draftGraph?.edges.length ?? 0}
        />

        {repairing && repairReasonText !== null && repairReasonText !== '' ? (
          <div className="rounded-lg border border-warning/30 bg-warning/15 p-2.5 font-body-sm text-body-sm leading-relaxed text-warning-ink">
            {repairReasonText}
          </div>
        ) : null}

        {progress.roundLog.length > 0 ? (
          <div>
            <button
              type="button"
              onClick={() => setRoundLogOpen((value) => !value)}
              className="mt-1.5 flex items-center gap-1 font-label-sm text-label-sm text-text-secondary transition-colors hover:text-text-primary"
            >
              <span>查看思考与轮次详情</span>
              <Icon
                name="expand_more"
                size={14}
                className="transition-transform duration-150"
                style={roundLogOpen ? { transform: 'rotate(180deg)' } : undefined}
              />
            </button>
            {roundLogOpen ? (
              <div className="mt-1.5 space-y-1 border-l-2 border-border/60 pl-2 font-body-sm text-body-sm text-text-secondary">
                {progress.roundLog.map((entry) => (
                  <div key={`${String(entry.round)}-${entry.reason}`}>
                    · 第 {entry.round} 轮：{humanizeValidationReason(entry.reason, nodeLabels)}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </aside>
  );
}
