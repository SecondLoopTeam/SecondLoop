import type { ReactNode } from 'react';
import type { BuildJobUiStatus, BuildStage, BuildStageStatus } from '@secondloop/ui-canvas';
import type { TimelineEntry, TimelineTone } from './node-detail-helpers.js';
import { Icon } from '../icons/Icon.js';

/**
 * The four-step build timeline, shared by the centred card, the docked panel and the recovery
 * card.
 *
 * No percentage, no ETA: each step is a real backend phase, drawn with the same data shape
 * the node drawer's execution timeline uses ({@link TimelineEntry}). `variant` only changes
 * the density, never the facts.
 *
 * The presentation follows the three frozen screens:
 * - S1: drafting is the live blue step and its thinking stream nests *inside* step 2;
 * - S2: step 2 turns into a green check "AI 已完成首轮草案 (N 个步骤 · M 条连线)", step 3 is an
 *   amber breathing dot "结构校验与自动修复 · 第 N 轮";
 * - S3: a paused/stopped build turns step 3 into an amber warning "!" with the halted label.
 */

export type BuildTimelineVariant = 'card' | 'dock';

const STAGE_TONE: Record<BuildStageStatus, TimelineTone> = {
  done: 'success',
  active: 'info',
  pending: 'wait',
  error: 'error',
};

/** Fold the projected stages into the shared timeline-entry shape. */
export function stagesToTimelineEntries(stages: readonly BuildStage[]): TimelineEntry[] {
  return stages.map((stage, index) => ({
    seq: index,
    title: stage.label,
    ...(stage.meta === undefined ? {} : { detail: stage.meta }),
    tone: STAGE_TONE[stage.status],
  }));
}

function formatStageDuration(durationMs: number | undefined): string | null {
  if (durationMs === undefined) return null;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

export type StageVisual = 'done' | 'active' | 'active-amber' | 'warning' | 'error' | 'pending';

export interface BuildTimelineContext {
  status: BuildJobUiStatus;
  round: number;
  pauseType: 'duplicate' | 'max_rounds' | null;
}

function resolveVisual(stage: BuildStage, ctx: BuildTimelineContext): StageVisual {
  const stuck = ctx.status === 'paused' || ctx.status === 'stopped' || ctx.status === 'failed';
  if (stage.key === 'validating') {
    if (stage.status === 'done') return 'done';
    if (stuck) return 'warning';
    if (stage.status === 'active') {
      return ctx.status === 'repairing' || ctx.round > 1 ? 'active-amber' : 'active';
    }
    return 'pending';
  }
  if (stage.status === 'done') return 'done';
  if (stage.status === 'error') return 'error';
  if (stage.status === 'active') return 'active';
  return 'pending';
}

function resolveCopy(
  stage: BuildStage,
  visual: StageVisual,
  ctx: BuildTimelineContext,
  stepCount: number,
  edgeCount: number,
): { label: string; meta: string | undefined } {
  if (stage.key === 'drafting' && stage.status === 'done') {
    const meta =
      stepCount > 0 ? `${String(stepCount)} 个步骤 · ${String(edgeCount)} 条连线` : stage.meta;
    return { label: 'AI 已完成首轮草案', meta };
  }
  if (stage.key === 'validating') {
    if (visual === 'warning') {
      if (ctx.status === 'paused' && ctx.pauseType === 'duplicate') {
        return { label: '结构校验与自动修复 · 检测到重复失败已暂停', meta: stage.meta };
      }
      if (ctx.status === 'paused') {
        return {
          label: `结构校验与自动修复 · 已达 ${String(Math.max(ctx.round, 3))} 轮上限`,
          meta: stage.meta,
        };
      }
      if (ctx.status === 'stopped') {
        return { label: '结构校验与自动修复 · 已停止生成', meta: stage.meta };
      }
      if (ctx.status === 'failed') {
        return { label: '结构校验与自动修复 · 生成失败', meta: stage.meta };
      }
      return { label: stage.label, meta: stage.meta };
    }
    if (visual === 'active-amber') {
      return {
        label: `结构校验与自动修复 · 第 ${String(Math.max(ctx.round, 1))} 轮`,
        meta: stage.meta,
      };
    }
  }
  return { label: stage.label, meta: stage.meta };
}

function StageDot(props: { visual: StageVisual; compact: boolean }) {
  const size = props.compact ? 'h-4 w-4' : 'h-[18px] w-[18px]';
  if (props.visual === 'done') {
    return (
      <span
        className={`relative z-10 flex ${size} shrink-0 items-center justify-center rounded-full bg-success-solid text-white`}
      >
        <Icon name="check" size={props.compact ? 11 : 12} />
      </span>
    );
  }
  if (props.visual === 'error') {
    return (
      <span
        className={`relative z-10 flex ${size} shrink-0 items-center justify-center rounded-full bg-danger-solid text-white`}
      >
        <Icon name="close" size={props.compact ? 11 : 12} />
      </span>
    );
  }
  if (props.visual === 'warning') {
    return (
      <span
        className={`relative z-10 flex ${size} shrink-0 items-center justify-center rounded-full bg-warning-soft text-warning-ink`}
      >
        <Icon name="error" size={props.compact ? 12 : 13} />
      </span>
    );
  }
  if (props.visual === 'active' || props.visual === 'active-amber') {
    const amber = props.visual === 'active-amber';
    return (
      <span
        className={`relative z-10 flex ${size} shrink-0 items-center justify-center rounded-full ${
          amber ? 'bg-warning-soft' : 'bg-accent-soft'
        }`}
      >
        <span
          className={`h-2 w-2 animate-pulse-dot rounded-full ${amber ? 'bg-warning' : 'bg-accent'}`}
        />
      </span>
    );
  }
  // Pending: a hollow circle. Must be a block-ish box or width/height collapse to a 1px line.
  return (
    <span
      className={`relative z-10 inline-block ${size} shrink-0 rounded-full border-[1.5px] border-border bg-surface`}
    />
  );
}

export interface BuildStageTimelineProps {
  stages: readonly BuildStage[];
  variant?: BuildTimelineVariant;
  status?: BuildJobUiStatus;
  round?: number;
  pauseType?: 'duplicate' | 'max_rounds' | null;
  stepCount?: number;
  edgeCount?: number;
  /** Nested inside step 2 (drafting) — the S1 thinking stream. */
  thinking?: ReactNode;
}

export function BuildStageTimeline(props: BuildStageTimelineProps) {
  const compact = props.variant === 'dock';
  const ctx: BuildTimelineContext = {
    status: props.status ?? 'running',
    round: props.round ?? 0,
    pauseType: props.pauseType ?? null,
  };
  const stepCount = props.stepCount ?? 0;
  const edgeCount = props.edgeCount ?? 0;

  return (
    <ol className={compact ? 'space-y-3' : 'relative flex flex-col'} data-build-timeline="true">
      {props.stages.map((stage, index) => {
        const isLast = index === props.stages.length - 1;
        const duration = formatStageDuration(stage.durationMs);
        const visual = resolveVisual(stage, ctx);
        const copy = resolveCopy(stage, visual, ctx, stepCount, edgeCount);
        const muted = visual === 'pending';
        const labelTone =
          visual === 'warning'
            ? 'text-warning-ink'
            : muted
              ? 'text-text-muted'
              : 'text-text-primary';
        const isActive = visual === 'active' || visual === 'active-amber';
        return (
          <li
            key={stage.key}
            className={compact ? 'flex items-start gap-2.5' : 'relative flex gap-3.5 pb-5 last:pb-0'}
            data-stage={stage.key}
            data-stage-status={stage.status}
            data-stage-visual={visual}
          >
            {compact ? null : isLast ? null : (
              <div className="absolute bottom-0 left-[8px] top-5 w-px bg-border/70" />
            )}
            <div className="mt-0.5">
              <StageDot visual={visual} compact={compact} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <span
                  className={
                    compact
                      ? `font-label-md text-label-md ${labelTone}`
                      : `font-body-md text-body-md ${labelTone} ${isActive ? 'font-semibold' : 'font-medium'}`
                  }
                >
                  {copy.label}
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  {copy.meta === undefined ? null : (
                    <span className="inline-flex items-center rounded-lg border border-border/50 bg-surface-sunken px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
                      {copy.meta}
                    </span>
                  )}
                  {duration === null ? null : (
                    <span className="font-mono-sm text-mono-sm tabular-nums text-text-secondary">
                      {duration}
                    </span>
                  )}
                </div>
              </div>
              {stage.key === 'drafting' && props.thinking !== undefined && props.thinking !== null ? (
                <div className="mt-2.5">{props.thinking}</div>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
