import { useEffect, useRef } from 'react';
import type { BuildSettledSummary } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';
import { formatElapsed } from './BuildProgressCard.js';

/**
 * The completion summary toast (micro-state ①).
 *
 * A slim bar at the top-centre of the canvas that names what was built and how long it took,
 * auto-fades after 6 seconds, pauses its countdown while hovered, and closes on the `×`.
 * It never blocks canvas interaction: it is `pointer-events-none` except for its own two
 * controls.
 */

const AUTO_DISMISS_MS = 6000;

export function completionText(summary: BuildSettledSummary): string {
  const repair =
    summary.repairRounds === 0 ? '首次校验通过' : `自动修复 ${String(summary.repairRounds)} 轮`;
  return `工作流已生成并就绪 · ${String(summary.stepCount)} 个步骤 · ${String(summary.edgeCount)} 条连线 · ${repair} · 用时 ${formatElapsed(summary.durationMs)}`;
}

export function BuildCompletionToast(props: {
  summary: BuildSettledSummary;
  /** The settled workflow's formal name, when the refreshed list already has one (Issue #41). */
  workflowName?: string;
  onClose(): void;
}) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const remainingRef = useRef(AUTO_DISMISS_MS);
  const startedAtRef = useRef(0);

  const clear = (): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const start = (): void => {
    clear();
    startedAtRef.current = Date.now();
    timerRef.current = setTimeout(props.onClose, remainingRef.current);
  };

  useEffect(() => {
    start();
    return clear;
    // The toast is mounted once per completion; the timer is set on mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const title =
    props.workflowName === undefined || props.workflowName === ''
      ? '工作流已生成并就绪'
      : `工作流「${props.workflowName}」已生成并就绪`;

  return (
    <div
      className="pointer-events-none absolute left-1/2 top-4 z-30 -translate-x-1/2"
      data-build-toast="true"
    >
      <div
        className="pointer-events-auto flex h-9 items-center gap-2 rounded-lg border bg-surface px-3 shadow-[0_4px_12px_rgba(15,23,42,0.06)]"
        style={{ borderColor: 'color-mix(in srgb, var(--sl-success) 30%, transparent)' }}
        onMouseEnter={() => {
          remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
          clear();
        }}
        onMouseLeave={() => {
          start();
        }}
      >
        <Icon name="check_circle" size={16} className="shrink-0 text-success" />
        <span
          className="whitespace-nowrap font-body-sm text-body-sm text-text-primary"
          title={props.workflowName}
        >
          {title}
        </span>
        <span className="whitespace-nowrap font-mono-sm text-mono-sm tabular-nums text-text-secondary">
          {completionText(props.summary).replace('工作流已生成并就绪 · ', '')}
        </span>
        <button
          type="button"
          onClick={props.onClose}
          aria-label="关闭摘要"
          className="ml-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
        >
          <Icon name="close" size={14} />
        </button>
      </div>
    </div>
  );
}
