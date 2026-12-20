import { Icon } from '../icons/Icon.js';

/**
 * The 2B top-bar entry point to a background build job (scene 3).
 *
 * Reads `listActiveBuildJobs` (the badge is not rendered when nothing is active) and names
 * the count in plain Chinese; the trailing arrow is the affordance to switch back. It is kept
 * visually distinct from the canvas-top "未通过最终校验" bar by its icon and its softer ground.
 */

export function BuildResumeBadge(props: { count: number; onResume(): void }) {
  if (props.count <= 0) return null;
  return (
    <button
      type="button"
      onClick={props.onResume}
      title="点击切回后台建流任务"
      className="inline-flex items-center gap-1.5 rounded-full border border-warning-soft bg-warning-soft/40 px-2.5 py-1 transition-all hover:bg-warning-soft/70 active:scale-95"
      data-build-resume-badge="true"
    >
      <span className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-warning" />
      <span className="font-label-sm text-label-sm text-warning-ink">
        后台建流 · {props.count} 个任务进行中/待恢复
      </span>
      <Icon name="arrow_forward" size={14} className="text-warning-ink" />
    </button>
  );
}
