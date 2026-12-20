import type { BuildJobUiStatus } from '@secondloop/ui-canvas';

/**
 * The little status pill beside the workflow switcher while a build job is live.
 *
 * Blue while generating, amber while repairing the structure — never a percentage, just the
 * phase name. It is a read-out, not a control.
 */

export function BuildStatusPill(props: { status: BuildJobUiStatus }) {
  if (props.status === 'settled') return null;
  const repairing = props.status === 'repairing';
  const label = repairing ? '新建工作流 · 修复中' : '新建工作流 · 生成中';
  return (
    <div
      className={
        repairing
          ? 'inline-flex items-center gap-1.5 rounded-full border border-warning-soft bg-warning-soft/50 px-2.5 py-0.5'
          : 'inline-flex items-center gap-1.5 rounded-full border border-accent-soft bg-accent-soft/50 px-2.5 py-0.5'
      }
      data-build-status-pill="true"
    >
      <span
        className={`h-1.5 w-1.5 animate-pulse-dot rounded-full ${repairing ? 'bg-warning' : 'bg-accent'}`}
      />
      <span
        className={`font-label-sm text-label-sm ${repairing ? 'text-warning-ink' : 'text-accent-ink'}`}
      >
        {label}
      </span>
    </div>
  );
}
