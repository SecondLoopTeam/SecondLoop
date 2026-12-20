import type { BuildStage, BuildStageStatus } from '@secondloop/ui-canvas';
import type { TimelineEntry, TimelineTone } from './node-detail-helpers.js';
import { Icon } from '../icons/Icon.js';

/**
 * The four-step build timeline, shared by the centred card and the docked panel.
 *
 * No percentage, no ETA: each step is a real backend phase, drawn with the same data shape
 * the node drawer's execution timeline uses ({@link TimelineEntry}) so the two read as the
 * same object in two places. `variant` only changes the density, never the facts.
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
  if (durationMs < 1000) return `${(durationMs / 1000).toFixed(1)}s`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function StageDot(props: { status: BuildStageStatus; compact: boolean }) {
  const size = props.compact ? 'h-4 w-4' : 'h-[18px] w-[18px]';
  if (props.status === 'done') {
    return (
      <span
        className={`relative z-10 flex ${size} shrink-0 items-center justify-center rounded-full bg-success text-white`}
      >
        <Icon name="check" size={props.compact ? 11 : 12} />
      </span>
    );
  }
  if (props.status === 'error') {
    return (
      <span
        className={`relative z-10 flex ${size} shrink-0 items-center justify-center rounded-full bg-danger text-white`}
      >
        <Icon name="close" size={props.compact ? 11 : 12} />
      </span>
    );
  }
  if (props.status === 'active') {
    return (
      <span
        className={`relative z-10 flex ${size} shrink-0 items-center justify-center rounded-full bg-accent-soft`}
      >
        <span className="h-2 w-2 animate-pulse-dot rounded-full bg-accent" />
      </span>
    );
  }
  return (
    <span
      className={`relative z-10 ${size} shrink-0 rounded-full border-[1.5px] border-border bg-surface`}
    />
  );
}

export function BuildStageTimeline(props: {
  stages: readonly BuildStage[];
  variant?: BuildTimelineVariant;
}) {
  const compact = props.variant === 'dock';
  return (
    <ol className={compact ? 'space-y-3' : 'relative flex flex-col'} data-build-timeline="true">
      {props.stages.map((stage, index) => {
        const isLast = index === props.stages.length - 1;
        const duration = formatStageDuration(stage.durationMs);
        const pending = stage.status === 'pending';
        return (
          <li
            key={stage.key}
            className={compact ? 'flex items-start gap-2.5' : 'relative flex gap-3.5 pb-5 last:pb-0'}
            data-stage={stage.key}
            data-stage-status={stage.status}
          >
            {compact ? null : isLast ? null : (
              <div className="absolute bottom-0 left-[8px] top-5 w-px bg-border/70" />
            )}
            <div className={compact ? 'mt-0.5' : 'mt-0.5'}>
              <StageDot status={stage.status} compact={compact} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <span
                  className={
                    compact
                      ? `font-label-md text-label-md ${pending ? 'text-text-muted' : 'text-text-primary'}`
                      : `font-body-md text-body-md ${pending ? 'text-text-muted' : 'text-text-primary'} ${
                          stage.status === 'active' ? 'font-semibold' : 'font-medium'
                        }`
                  }
                >
                  {stage.label}
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  {stage.meta === undefined ? null : (
                    <span className="inline-flex items-center rounded-lg border border-border/50 bg-surface-sunken px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
                      {stage.meta}
                    </span>
                  )}
                  {duration === null ? null : (
                    <span className="font-mono-sm text-mono-sm tabular-nums text-text-secondary">
                      {duration}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
