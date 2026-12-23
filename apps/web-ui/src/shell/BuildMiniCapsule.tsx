import type { BuildJobUiStatus } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { formatElapsed } from './BuildProgressCard.js';

/**
 * The collapsed single-line progress capsule (micro-state ②).
 *
 * Sits at the canvas floor as a 36px pill: a breathing status dot, the current stage in a
 * few words, the monospace elapsed timer, an expand button, and an independent stop button
 * whose click must not bubble to the expand handler.
 */

const CAPSULE_TONE: Record<BuildJobUiStatus, { dot: string; text: string }> = {
  running: { dot: 'bg-accent', text: 'text-text-primary' },
  repairing: { dot: 'bg-warning', text: 'text-warning-ink' },
  paused: { dot: 'bg-warning', text: 'text-warning-ink' },
  stopped: { dot: 'bg-text-muted', text: 'text-text-secondary' },
  failed: { dot: 'bg-danger', text: 'text-danger-ink' },
  settled: { dot: 'bg-success', text: 'text-text-primary' },
};

export function BuildMiniCapsule(props: {
  status: BuildJobUiStatus;
  stageLabel: string;
  elapsedMs: number;
  /** The stop control's label; single-step edit capsules say 「停止修改」. */
  stopLabel?: string;
  onExpand(): void;
  onStop(): void;
}) {
  const tone = CAPSULE_TONE[props.status];
  const stopLabel = props.stopLabel ?? '停止生成';
  return (
    <div
      className="flex h-9 max-w-[340px] items-center gap-2 rounded-lg border border-border bg-surface px-3 shadow-[0_4px_12px_rgba(15,23,42,0.06)]"
      data-build-capsule="true"
    >
      <span className={`h-2 w-2 shrink-0 animate-pulse-dot rounded-full ${tone.dot}`} />
      <span className={`min-w-0 flex-1 truncate font-label-md text-label-md ${tone.text}`}>
        {props.stageLabel}
      </span>
      <span className="shrink-0 font-mono-md text-mono-md tabular-nums text-text-secondary">
        {formatElapsed(props.elapsedMs)}
      </span>
      <button
        type="button"
        onClick={props.onExpand}
        title="展开进度浮窗"
        aria-label="展开进度浮窗"
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
      >
        <Icon name="expand_more" size={16} />
      </button>
      <button
        type="button"
        onClick={(event) => {
          // Independent stop: never let the click reach the expand handler behind it.
          event.stopPropagation();
          props.onStop();
        }}
        title={stopLabel}
        aria-label={stopLabel}
        className="flex h-6 shrink-0 items-center gap-1 rounded-lg px-1 text-text-secondary transition-colors hover:bg-danger-soft hover:text-danger-ink"
      >
        <Icon name="stop" size={14} filled />
        <span className="font-label-sm text-label-sm">{stopLabel}</span>
      </button>
    </div>
  );
}
