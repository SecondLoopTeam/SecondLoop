import type { BuildJobUiStatus } from '@secondloop/ui-canvas';

/**
 * The foreground build status pill beside the workflow switcher.
 *
 * Every state carries its own label and semantic tone so the pill always agrees with the
 * card underneath: drafting/running blue 生成中, repairing amber 修复中, paused amber 已暂停,
 * stopped neutral 已停止, failed red 生成失败. Never a percentage, just the phase name.
 */

export interface BuildPillView {
  label: string;
  container: string;
  dot: string;
  text: string;
  pulse: boolean;
}

export function buildStatusPillView(status: BuildJobUiStatus): BuildPillView | null {
  switch (status) {
    case 'running':
      return {
        label: '新建工作流 · 生成中',
        container: 'border-accent-soft bg-accent-soft/50',
        dot: 'bg-accent',
        text: 'text-accent-ink',
        pulse: true,
      };
    case 'repairing':
      return {
        label: '新建工作流 · 修复中',
        container: 'border-warning-soft bg-warning-soft/50',
        dot: 'bg-warning',
        text: 'text-warning-ink',
        pulse: true,
      };
    case 'paused':
      return {
        label: '新建工作流 · 已暂停',
        container: 'border-warning-soft bg-warning-soft/50',
        dot: 'bg-warning',
        text: 'text-warning-ink',
        pulse: false,
      };
    case 'stopped':
      return {
        label: '新建工作流 · 已停止',
        container: 'border-border bg-surface-sunken',
        dot: 'bg-text-muted',
        text: 'text-text-secondary',
        pulse: false,
      };
    case 'failed':
      return {
        label: '新建工作流 · 生成失败',
        container: 'border-danger/40 bg-danger-soft/60',
        dot: 'bg-danger',
        text: 'text-danger-ink',
        pulse: false,
      };
    case 'settled':
      return null;
  }
}

export function BuildStatusPill(props: { status: BuildJobUiStatus }) {
  const view = buildStatusPillView(props.status);
  if (view === null) return null;
  return (
    <div
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 ${view.container}`}
      data-build-status-pill="true"
      data-build-pill-status={props.status}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${view.dot} ${view.pulse ? 'animate-pulse-dot' : ''}`}
      />
      <span className={`whitespace-nowrap font-label-sm text-label-sm ${view.text}`}>
        {view.label}
      </span>
    </div>
  );
}
