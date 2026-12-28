import type { BrokenLink, LinkingAction, LinkingActionKind } from '@secondloop/ui-canvas';
import { linkingMutation } from '@secondloop/ui-canvas';
import { Icon } from '../icons/Icon.js';

/**
 * The connection-warning overlay.
 *
 * The canvas already refuses an incompatible drop, but a warning is not a refusal: the
 * edge exists, the run will start, and a field the downstream step needs is simply not
 * there. Leaving that as a red border asks the operator to work out what to change.
 *
 * The repairs are not invented here — `analyzeLinking` already computes them with their
 * reasons, and `linkingMutation` already knows which ones are a single mutation. This
 * panel is the missing *entry point*: until it existed nothing in the UI called
 * `analyzeLinking`, so a warned edge offered no action at all.
 */

/** The design's labels, matched to the action kinds the linker produces. */
const ACTION_LABEL: Partial<Record<LinkingActionKind, string>> = {
  agent_adapt: '一键 Agent 适配',
  replace_skill: '换技能',
  sync_neighbour_type: '同步改类型',
  disconnect: '断开',
  escalate_tier: '提升执行档位',
  insert_adapter: '插入转换步骤',
};

/** Design order: the one-button fix first, the destructive one last. */
const ACTION_ORDER: LinkingActionKind[] = [
  'agent_adapt',
  'replace_skill',
  'sync_neighbour_type',
  'insert_adapter',
  'escalate_tier',
  'disconnect',
];

export interface EdgeWarningPanelProps {
  link: BrokenLink;
  busy?: boolean;
  onAction(action: LinkingAction): void;
  /**
   * Hand the broken edge to the workflow agent with a pre-filled Chinese repair instruction.
   *
   * The panel used to render four actions (`agent_adapt`, `replace_skill`, `escalate_tier`,
   * `insert_adapter`) that only closed it — every one of them needs a proposal the agent
   * must make, so a button that fired nothing was a lie. They collapse into this one honest
   * handoff; the two quick repairs below are the only actions the client can perform itself.
   */
  onAskAgent(instruction: string): void;
  /**
   * Open the unified right-hand 「上下游联动对齐」 drawer (Issue #83 §1). This is now the main
   * path; the quick repair buttons below remain a secondary handoff.
   */
  onOpenAlignment?(): void;
  onClose(): void;
}

export function EdgeWarningPanel(props: EdgeWarningPanelProps) {
  const { link } = props;
  // Only the actions that map to a real mutation survive: `disconnect` and
  // `sync_neighbour_type`. The rest become the single "交给助手修复" handoff.
  const ordered = [...link.actions]
    .filter((action) => linkingMutation(action) !== null)
    .sort((a, b) => ACTION_ORDER.indexOf(a.kind) - ACTION_ORDER.indexOf(b.kind));
  const repairInstruction = `这条连线有问题：${link.message}。请帮我修复，让上游产出的类型能满足下游步骤需要的字段（可以给我一个私有的技能变体或调整端口），不要改动公共技能。`;

  return (
    <aside
      role="dialog"
      aria-label="连线告警"
      className="w-[300px] max-w-full rounded-xl border border-warning/40 bg-surface-raised shadow-lg"
    >
      <header className="flex items-start justify-between gap-2 border-b border-border/60 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-start gap-1.5">
          <Icon name="warning" size={15} className="mt-0.5 shrink-0 text-warning-ink" />
          <div className="min-w-0">
            <h2 className="font-label-md text-label-md text-text-primary">连线告警</h2>
            <p className="mt-0.5 break-words font-body-sm text-body-sm leading-snug text-text-secondary">
              {link.message}
            </p>
          </div>
        </div>
        <button
          type="button"
          aria-label="关闭"
          onClick={props.onClose}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-text-muted hover:bg-surface-sunken hover:text-text-primary"
        >
          <Icon name="close" size={14} />
        </button>
      </header>

      <div className="flex flex-col gap-1 p-2">
        {props.onOpenAlignment === undefined ? null : (
          <button
            type="button"
            disabled={props.busy === true}
            onClick={props.onOpenAlignment}
            className="flex items-center gap-1.5 rounded-lg bg-accent-solid px-2 py-1.5 text-left font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
          >
            <Icon name="auto_fix_high" size={14} className="shrink-0" />
            <span className="min-w-0 break-words text-left">上下游联动对齐</span>
          </button>
        )}
        {ordered.map((action) => {
          const label = ACTION_LABEL[action.kind] ?? action.label;
          const destructive = action.kind === 'disconnect';
          return (
            <button
              key={`${action.kind}:${action.edgeId}`}
              type="button"
              disabled={props.busy === true}
              title={action.reason}
              onClick={() => props.onAction(action)}
              className={
                destructive
                  ? 'flex items-center gap-1.5 rounded-lg border border-danger/30 bg-danger-soft/30 px-2 py-1.5 text-left font-label-md text-label-md text-danger-ink hover:bg-danger-soft/60 disabled:opacity-40'
                  : 'flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2 py-1.5 text-left font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40'
              }
            >
              <Icon name={iconFor(action.kind)} size={14} className="shrink-0" />
              <span className="min-w-0 break-words text-left">{label}</span>
            </button>
          );
        })}
        <button
          type="button"
          disabled={props.busy === true}
          onClick={() => props.onAskAgent(repairInstruction)}
          className="flex items-center gap-1.5 rounded-lg bg-accent-solid px-2 py-1.5 text-left font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
        >
          <Icon name="auto_fix_high" size={14} className="shrink-0" />
          <span className="min-w-0 break-words text-left">交给助手修复</span>
        </button>
      </div>
    </aside>
  );
}

function iconFor(
  kind: LinkingActionKind,
): 'auto_fix_high' | 'compare' | 'refresh' | 'content_cut' | 'upgrade' {
  switch (kind) {
    case 'agent_adapt':
      return 'auto_fix_high';
    case 'sync_neighbour_type':
      return 'refresh';
    case 'insert_adapter':
      return 'upgrade';
    case 'disconnect':
      return 'content_cut';
    default:
      return 'compare';
  }
}
