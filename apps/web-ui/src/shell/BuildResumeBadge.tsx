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

/** Compact form shown below 1440px so a 14-char name + this badge never squeeze the
 *  workflow switcher. Keeps the 后台建流 prefix; the full sentence stays in the button title. */
export function resumeBadgeCompactLabel(jobs: readonly ActiveBuildJobSummary[]): string | null {
  if (jobs.length === 0) return null;
  return `后台建流 (${String(jobs.length)})`;
}

export function BuildResumeBadge(props: {
  jobs: readonly ActiveBuildJobSummary[];
  onResume(): void;
}) {
  const label = resumeBadgeLabel(props.jobs);
  if (label === null) return null;
  const compact = resumeBadgeCompactLabel(props.jobs) ?? label;
  return (
    <button
      type="button"
      onClick={props.onResume}
      title={`${label}（点击切回后台建流任务）`}
      className="inline-flex min-w-0 shrink-0 items-center gap-1.5 rounded-full border border-warning-soft bg-warning-soft/40 px-2.5 py-1 transition-all hover:bg-warning-soft/70 active:scale-95"
      data-build-resume-badge="true"
    >
      <span className="h-1.5 w-1.5 shrink-0 animate-pulse-dot rounded-full bg-warning" />
      {/* Full sentence only where the bar has room for it; below that a compact 后台建流 (N)
          so a max-length name plus this badge cannot squeeze the workflow switcher. The
          measured bar at 1440 leaves roughly one badge-width of slack, and the full sentence
          is wider than that, so the switch to the long form sits at 1600. */}
      <span className="hidden min-w-0 truncate font-label-sm text-label-sm text-warning-ink min-[1600px]:inline">
        {label}
      </span>
      <span className="min-w-0 truncate font-label-sm text-label-sm text-warning-ink min-[1600px]:hidden">
        {compact}
      </span>
      <Icon name="arrow_forward" size={14} className="shrink-0 text-warning-ink" />
    </button>
  );
}
