import { useState } from 'react';
import type { BuildProgressState } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { BuildStageTimeline } from './BuildStageTimeline.js';
import { ThinkingStream } from './ThinkingStream.js';

/**
 * The centred build card shown in stages 1–2 (reading capabilities, drafting).
 *
 * It is the same object the design fixes: requirement summary at the top (two-line clamp,
 * click to open full text), a `离开页面不中断` badge, a real monospace elapsed timer, a stop
 * button, and the four-step timeline. No percentage bar exists anywhere on it by design.
 */

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = String(Math.floor(total / 60)).padStart(2, '0');
  const seconds = String(total % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

export function BuildProgressCard(props: {
  instruction: string;
  elapsedMs: number;
  progress: BuildProgressState;
  onStop(): void;
}) {
  const [summaryOpen, setSummaryOpen] = useState(false);
  const { progress } = props;

  return (
    <section
      className="w-full max-w-[560px] overflow-hidden rounded-xl border border-border/80 bg-surface shadow-[0_4px_12px_rgba(15,23,42,0.06),0_1px_2px_rgba(15,23,42,0.03)]"
      data-build-card="true"
    >
      <div className="flex items-start justify-between gap-space-lg border-b border-border/60 px-space-xl py-4">
        <div className="flex min-w-0 flex-col gap-2">
          <button
            type="button"
            onClick={() => setSummaryOpen((value) => !value)}
            className={`text-left font-title-md text-title-md leading-snug text-text-primary ${
              summaryOpen ? '' : 'line-clamp-2'
            }`}
            title={props.instruction}
          >
            {props.instruction.trim() === '' ? '（续接的建流任务）' : props.instruction}
          </button>
          <div className="flex items-center">
            <span className="inline-flex items-center gap-1 rounded-lg border border-border/50 bg-surface-sunken px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
              <Icon name="sync" size={13} className="text-text-secondary" />
              <span>离开页面不中断</span>
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-space-md pt-0.5">
          <span
            className="font-mono-md text-mono-md tabular-nums text-text-secondary"
            data-build-elapsed="true"
          >
            {formatElapsed(props.elapsedMs)}
          </span>
          <button
            type="button"
            onClick={props.onStop}
            className="inline-flex h-7 items-center justify-center rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary transition-all duration-150 hover:bg-surface-sunken active:scale-95"
          >
            停止生成
          </button>
        </div>
      </div>

      <div className="px-space-xl py-5">
        <BuildStageTimeline
          stages={progress.stages}
          variant="card"
          status={progress.status}
          round={progress.round}
          pauseType={progress.pauseType}
          stepCount={progress.draftGraph?.nodes.length ?? 0}
          edgeCount={progress.draftGraph?.edges.length ?? 0}
          thinking={
            progress.stages[1]?.status === 'active' ? (
              <ThinkingStream
                reasoning={progress.reasoning}
                contentChars={progress.heartbeat?.contentChars ?? progress.contentChars}
                reasoningChars={progress.reasoningChars}
              />
            ) : null
          }
        />
      </div>
    </section>
  );
}
