import { Icon } from '../icons/Icon.js';
import type { ActiveBuildJobSummary } from '../api.js';

/**
 * The 2B top-bar entry point to background build jobs (scene 3).
 *
 * Reads `listActiveBuildJobs`, which already returns every recoverable job (running, paused,
 * failed, stopped). The count is the returned entries and the wording distinguishes the two
 * real states — `进行中` for an in-flight build, `待恢复` for one waiting on the operator — so
 * the badge reads honestly instead of always saying "进行中/待恢复". It is kept visually
 * distinct from the canvas-top "未通过最终校验" bar by its icon and softer ground.
 */

const IN_PROGRESS: ReadonlySet<ActiveBuildJobSummary['status']> = new Set([
  'queued',
  'running',
  'drafting',
  'repairing',
]);

/** Plain Chinese count phrase for the mixed/single cases the badge can show. */
export function resumeBadgeLabel(jobs: readonly ActiveBuildJobSummary[]): string | null {
  const total = jobs.length;
  if (total === 0) return null;
  let inProgress = 0;
  for (const job of jobs) if (IN_PROGRESS.has(job.status)) inProgress += 1;
  const recoverable = total - inProgress;
  if (inProgress > 0 && recoverable > 0) {
    return `后台建流 · ${String(total)} 个任务进行中/待恢复`;
  }
  if (recoverable > 0) {
    return `后台建流 · ${String(recoverable)} 个任务待恢复`;
  }
  return `后台建流 · ${String(inProgress)} 个任务进行中`;
}

export function BuildResumeBadge(props: {
  jobs: readonly ActiveBuildJobSummary[];
  onResume(): void;
}) {
  const label = resumeBadgeLabel(props.jobs);
  if (label === null) return null;
  return (
    <button
      type="button"
      onClick={props.onResume}
      title="点击切回后台建流任务"
      className="inline-flex min-w-0 shrink-0 items-center gap-1.5 rounded-full border border-warning-soft bg-warning-soft/40 px-2.5 py-1 transition-all hover:bg-warning-soft/70 active:scale-95"
      data-build-resume-badge="true"
    >
      <span className="h-1.5 w-1.5 shrink-0 animate-pulse-dot rounded-full bg-warning" />
      <span className="min-w-0 truncate font-label-sm text-label-sm text-warning-ink">{label}</span>
      <Icon name="arrow_forward" size={14} className="shrink-0 text-warning-ink" />
    </button>
  );
}
