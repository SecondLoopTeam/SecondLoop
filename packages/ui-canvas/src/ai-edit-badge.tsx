import type { AiEditBadge } from './canvas-context.js';

/**
 * The single-step AI edit badge (Issue #82 WP2B / 2A).
 *
 * Rendered in a step/artifact card's subtitle or corner. It is deliberately a *chip*, never a
 * ring/border/ground on the card itself: the run state owns those (选中 > 运行态 > 类型告警),
 * and painting an AI state there would make「AI 修改中」look like「运行中」. Every tone is a
 * semantic `theme.css` token — no literal hex, no parent opacity dim.
 */

const TONE: Record<AiEditBadge['state'], string> = {
  // Blue breathing「AI 修改中」— the accent soft ground, accent ink.
  editing: 'bg-accent-soft text-accent-ink border-accent/30',
  // Amber「修复中 · 第 N 轮」— the warning soft ground.
  repairing: 'bg-warning-soft text-warning-ink border-warning/40',
  // Highlighted「修改待确认」— the solid accent with white ink (>= 5.17:1), the one loud state.
  ready: 'bg-accent-solid text-white border-transparent',
  // Gentle「修改未完成」— muted, not alarming.
  incomplete: 'bg-surface-sunken text-text-secondary border-border',
  // Issue #95: amber「待你选择」— a direction card is waiting for the operator.
  awaiting: 'bg-warning-soft text-warning-ink border-warning/40',
};

export function aiEditBadgeLabel(badge: AiEditBadge): string {
  switch (badge.state) {
    case 'editing':
      return '✨ AI 修改中';
    case 'repairing':
      return `✨ 修复中 · 第 ${String(Math.max(badge.round, 1))} 轮`;
    case 'ready':
      return '✨ 修改待确认';
    case 'incomplete':
      return '✨ 修改未完成';
    case 'awaiting':
      return '✨ 待你选择';
  }
}

export function aiEditBadgeClass(badge: AiEditBadge): string {
  return TONE[badge.state];
}

/**
 * A clickable badge. Clicking any state focuses the task's drawer — even「修改未完成」, whose
 * drawer restores the recovery input — so the badge is always a way back, never a dead label.
 */
export function AiEditBadgeChip(props: { badge: AiEditBadge; onOpen(): void; className?: string }) {
  return (
    <button
      type="button"
      data-ai-edit-badge={props.badge.state}
      data-ai-edit-task={props.badge.taskId}
      title={aiEditBadgeLabel(props.badge)}
      onClick={(event) => {
        // A badge lives on a card whose click selects the node; never let the two gestures merge.
        event.stopPropagation();
        props.onOpen();
      }}
      className={`nodrag nopan inline-flex max-w-full shrink-0 items-center overflow-hidden whitespace-nowrap rounded-full border px-1.5 py-0.5 font-label-sm text-label-sm ${
        aiEditBadgeClass(props.badge)
      } ${props.className ?? ''}`}
    >
      <span className="min-w-0 truncate">{aiEditBadgeLabel(props.badge)}</span>
    </button>
  );
}
