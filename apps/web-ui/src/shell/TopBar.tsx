import type { ReactNode } from 'react';
import { Icon } from '../icons/Icon.js';

/**
 * The top bar.
 *
 * One row, 48px, and it holds everything an operator reaches for while a run is on screen.
 * Three rules from the design that this file encodes rather than approximates:
 *
 * 1. Nothing in the bar is a debug readout. No `seq`, no `rev`, no save button — the draft
 *    saves itself, and a revision number would be noise an operator cannot act on.
 * 2. The validation summary is a *summary*: a count per severity that opens the details,
 *    never a list of messages inline.
 * 3. Run and Stop are separate buttons, not a toggle. "Stop" that only appears once a run
 *    starts is a button that is missing exactly when an operator is looking for it.
 *
 * Responsive: the bar keeps its height and lets the secondary cluster scroll horizontally
 * on narrow viewports, rather than clipping controls off the right edge.
 */

export interface TopBarProps {
  workflowName: string;
  runLabel: string;
  runTone: 'idle' | 'busy' | 'waiting' | 'failed';
  warnings: number;
  errors: number;
  pendingApprovals: number;
  /** browser_login checkpoints awaiting a human login (distinct from 待确认 decisions). */
  pendingLogins: number;
  /** local_network_access checkpoints awaiting an allow/deny decision. */
  pendingLocalAccess?: number;
  /** sensitive_action checkpoints awaiting a confirmation. */
  pendingSensitiveActions?: number;
  deliverableCount: number;
  canRun: boolean;
  /** Neutral reason shown on the disabled Run button when the shell (not graph errors) blocks it. */
  runDisabledTitle?: string;
  isRunning: boolean;
  isDark: boolean;
  /** The build status pill + resume badge, when a build job is live (Issue #35). */
  buildSlot?: ReactNode;
  /** Compact trial-run sampling controls beside the run button (Issue #52 stage B). */
  trialSlot?: ReactNode;
  /**
   * The batch-review aggregate (`待确认 n/total`), merged with the step approvals into *one*
   * 「N 处待确认」 entry. Two badges both saying 待确认 is what pushed the bar into overflow
   * and told the operator there were two unrelated kinds of decision to make.
   */
  pendingReview?: { pending: number; total: number } | null;
  /** Opens the batch review console from the merged pending entry. */
  onOpenPendingReview?(): void;
  /** A draft edit that no in-flight run will see; the banner names it. */
  onOpenWorkflowMenu(): void;
  onOpenRunMenu(): void;
  onRun(): void;
  onStop(): void;
  onFocusApprovals(): void;
  /** Opens the unified right-hand 「上下游联动对齐」 drawer from the warning capsule. */
  onOpenAlignment?(): void;
  onTidy(): void;
  /** Dynamic label shared by every tidy entry: 整理所选 when >=2 nodes are selected. */
  tidyLabel?: string;
  /** Tooltip/aria text carrying both Chinese label and its English equivalent. */
  tidyTitle?: string;
  /** Unified disabled guard: snapshot, new draft, or a tidy already in flight. */
  tidyDisabled?: boolean;
  /** True while a tidy layout is running, so the button shows a busy spinner. */
  tidying?: boolean;
  onUndo(): void;
  onRedo(): void;
  canUndo: boolean;
  canRedo: boolean;
  onOpenDeliverables(): void;
  onToggleTheme(): void;
  onOpenSettings(): void;
  /** Decision 1A: compact green-dot 「桌面端」 entry, shown only in the desktop shell. */
  showDesktopButton?: boolean;
  onOpenDesktopManager?(): void;
  /** True when the preload exposes the local migration channel (Issue #206). */
  desktopMigrationAvailable?: boolean;
  /** True while the in-memory migration channel is enabled. */
  migrationChannelActive?: boolean;
  /** True while the migration drawer is open; the top-bar pill hides then. */
  migrationDrawerOpen?: boolean;
  /** Re-opens the migration drawer from the green channel pill. */
  onOpenMigrationDrawer?(): void;
  /** Evolution suggestions entry (Issue #153): the count of pending auto suggestions only. */
  evolutionPendingCount?: number;
  evolutionRunning?: boolean;
  evolutionDrawerOpen?: boolean;
  onOpenEvolutionRecords?(): void;
}

const RUN_TONE_DOT: Record<TopBarProps['runTone'], string> = {
  idle: 'bg-text-muted',
  busy: 'bg-accent animate-pulse',
  waiting: 'bg-warning animate-pulse',
  failed: 'bg-danger',
};

/** The one button shape the bar uses, so a new control cannot invent its own padding. */
function BarButton(props: {
  children: ReactNode;
  onClick(): void;
  title?: string;
  ariaLabel?: string;
  disabled?: boolean;
  busy?: boolean;
  primary?: boolean;
  plain?: boolean;
}) {
  const {
    children,
    onClick,
    title,
    ariaLabel,
    disabled = false,
    busy = false,
    primary = false,
    plain = false,
  } = props;
  const base =
    'flex h-11 min-w-11 items-center justify-center gap-1 rounded-lg px-2 text-xs font-label-md whitespace-nowrap transition-all duration-150 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 md:h-7 md:min-w-0 md:justify-start';
  const look = primary
    ? 'bg-accent-solid text-white hover:bg-accent-solid-hover'
    : plain
      ? 'text-text-secondary hover:bg-surface-sunken hover:text-text-primary'
      : 'border border-border bg-surface text-text-primary hover:bg-surface-sunken';
  return (
    <button
      type="button"
      className={`${base} ${look}`}
      onClick={onClick}
      title={title}
      aria-label={ariaLabel}
      aria-busy={busy ? 'true' : undefined}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

/**
 * Every pending item as one sentence, with exactly one 待确认 token.
 *
 * The batch-review aggregate and the plain step approvals are two views of the same
 * 「待确认」 queue, and the bar used to print both (`3 处待确认` beside `1 处待确认（待审
 * 3/20）`). One entry wins: when a batch review is waiting, it carries the decision with its
 * 待确认 n/total detail; otherwise the step approvals count stands alone. Logins, grants and
 * confirmations keep their own phrases because they are different actions.
 */
function primaryPendingLabel(props: TopBarProps): string {
  const review = props.pendingReview ?? null;
  if (review !== null) return '1 处待确认';
  if (props.pendingApprovals > 0) return `${String(props.pendingApprovals)} 处待确认`;
  return '';
}

/**
 * The detail that follows the primary 待确认 phrase: the 待确认 n/total counts of a batch
 * review, then any other kind of pending action.
 *
 * Rendered behind `min-[1440px]:inline` so a 1280 bar keeps a compact `1 处待确认` badge
 * and its controls fit, while the full sentence still appears where there is room.
 */
function pendingLabelDetail(props: TopBarProps): string {
  const review = props.pendingReview ?? null;
  const parts: string[] = [];
  if (review !== null) parts.push(`（待确认 ${String(review.pending)}/${String(review.total)}）`);
  if (props.pendingLogins > 0) parts.push(`${String(props.pendingLogins)} 处待登录`);
  if ((props.pendingLocalAccess ?? 0) > 0) parts.push(`${String(props.pendingLocalAccess)} 处待授权`);
  if ((props.pendingSensitiveActions ?? 0) > 0) {
    parts.push(`${String(props.pendingSensitiveActions)} 处待确认`);
  }
  return parts.join(' · ');
}

function PendingButton(props: {
  primary: string;
  detail: string;
  review: boolean;
  onPress(): void;
}) {
  return (
    <button
      type="button"
      {...(props.review ? { 'data-pending-review-entry': 'true' } : {})}
      onClick={props.onPress}
      title={props.review ? '打开批量审校台' : '跳转到下一处待处理事项'}
      className="flex h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-warning/40 bg-warning-soft/50 px-2 text-xs font-label-md text-warning-ink transition-all duration-150 hover:bg-warning-soft active:scale-95 md:h-7 md:min-w-0 md:justify-start"
    >
      <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-warning" />
      <span className="hidden whitespace-nowrap sm:inline">
        {props.primary}
        {props.detail === '' ? null : (
          <span className="hidden min-[1440px]:inline">{props.detail}</span>
        )}
      </span>
    </button>
  );
}

export function TopBar(props: TopBarProps) {
  return (
    <header className="sl-topbar sl-app-drag z-40 flex min-h-12 w-full shrink-0 flex-wrap items-center gap-2 border-b border-border bg-surface px-2 py-1 whitespace-nowrap lg:h-12 lg:flex-nowrap lg:py-0">
      <div className="flex w-full min-w-0 flex-nowrap items-center gap-2 md:w-auto md:min-w-0 md:flex-1">
        <div className="flex shrink-0 items-center gap-1.5">
          <span
            role="img"
            title="SecondLoop"
            aria-label="SecondLoop"
            className="flex h-5 w-5 items-center justify-center rounded-lg bg-accent-solid text-white"
          >
            <Icon name="hub" size={14} />
          </span>
          <span className="sl-topbar-brand-text hidden font-headline-sm text-headline-sm font-semibold tracking-tight text-text-primary sm:inline">
            SecondLoop
          </span>
        </div>
        <span className="h-4 w-px shrink-0 bg-border" />
        <button
          type="button"
          onClick={props.onOpenWorkflowMenu}
          className="flex h-11 min-w-0 flex-1 items-center gap-1 rounded-lg border border-border bg-surface px-2 text-xs font-label-md text-text-primary transition-all duration-150 hover:bg-surface-sunken active:scale-95 md:h-7 md:min-w-[64px] md:max-w-[232px] md:flex-initial md:shrink"
        >
          <Icon name="account_tree" size={14} className="text-text-secondary" />
          <span className="min-w-0 max-w-[232px] truncate" title={props.workflowName}>
            {props.workflowName}
          </span>
          <Icon name="expand_more" size={14} className="text-text-secondary" />
        </button>
        {props.buildSlot ?? null}
        <button
          type="button"
          data-run-menu-trigger="true"
          onClick={props.onOpenRunMenu}
          className="flex h-11 min-w-0 max-w-[52%] items-center gap-1.5 rounded-lg border border-border bg-surface px-2 text-xs font-label-md text-text-primary transition-all duration-150 hover:bg-surface-sunken active:scale-95 md:h-7 md:max-w-[128px] md:min-w-[72px] md:shrink-0"
        >
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${RUN_TONE_DOT[props.runTone]}`} />
          <span className="min-w-0 truncate whitespace-nowrap font-mono-md text-xs" title={props.runLabel}>
            {props.runLabel}
          </span>
          <Icon name="expand_more" size={14} className="text-text-secondary" />
        </button>
      </div>

      <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-1.5 overflow-x-auto sl-app-no-drag md:ml-auto md:w-auto md:flex-nowrap md:shrink">
        <button
          type="button"
          data-topbar-alignment="true"
          onClick={() => props.onOpenAlignment?.()}
          title="打开上下游联动对齐"
          aria-label={`上下游联动对齐：${String(props.warnings)} 个告警、${String(props.errors)} 个错误`}
          className="hidden h-7 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-surface-sunken px-2 text-xs font-label-sm transition-colors hover:bg-surface disabled:cursor-default min-[1280px]:flex"
        >
          <span className="flex items-center gap-1 whitespace-nowrap text-warning-ink">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" />
            <span>{props.warnings} 告警</span>
          </span>
          <span className="text-border">·</span>
          <span className="flex items-center gap-1 whitespace-nowrap text-danger-ink">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger" />
            <span>{props.errors} 错误</span>
          </span>
        </button>

        {props.trialSlot ?? null}
        <BarButton
          onClick={props.onRun}
          primary
          disabled={!props.canRun || props.isRunning}
          title={
            props.canRun
              ? '运行整图'
              : (props.runDisabledTitle ?? '存在阻断性错误，先修好连线')
          }
        >
          <Icon name="play_arrow" size={14} filled />
          <span>运行</span>
        </BarButton>
        <BarButton onClick={props.onStop} disabled={!props.isRunning} title="停止正在进行的运行">
          <Icon name="stop" size={14} filled className="text-text-secondary" />
          <span className="hidden sm:inline">停止</span>
        </BarButton>

        {primaryPendingLabel(props) === '' ? null : (
          <PendingButton
            primary={primaryPendingLabel(props)}
            detail={pendingLabelDetail(props)}
            review={props.pendingReview !== null && props.pendingReview !== undefined}
            onPress={
              props.pendingReview !== null && props.pendingReview !== undefined
                ? () => props.onOpenPendingReview?.()
                : props.onFocusApprovals
            }
          />
        )}

        <button
          type="button"
          data-evolution-entry="true"
          data-evolution-active={props.evolutionDrawerOpen === true ? 'true' : 'false'}
          aria-label={
            (props.evolutionPendingCount ?? 0) > 0
              ? `优化建议，${String(props.evolutionPendingCount)} 条待采纳`
              : '优化建议'
          }
          title="打开优化建议"
          onClick={() => props.onOpenEvolutionRecords?.()}
          className={`flex h-11 min-w-11 items-center justify-center gap-1 rounded-lg px-2 text-xs font-label-md whitespace-nowrap transition-all duration-150 active:scale-95 md:h-7 md:min-w-0 md:justify-start ${
            props.evolutionDrawerOpen === true
              ? 'border border-accent/30 bg-accent-soft text-accent-ink'
              : 'border border-border bg-surface text-text-primary hover:bg-surface-sunken'
          }`}
        >
          <Icon name="auto_awesome" size={14} />
          {props.evolutionRunning === true ? (
            <span
              data-evolution-running="true"
              aria-label="正在后台优化技能"
              className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent-solid"
            />
          ) : null}
          <span className="hidden min-[1440px]:inline">优化建议</span>
          {(props.evolutionPendingCount ?? 0) > 0 ? (
            <span
              data-evolution-pending-badge="true"
              className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent-solid px-1 font-label-sm text-label-sm font-semibold text-white"
            >
              {props.evolutionPendingCount}
            </span>
          ) : null}
        </button>

        <span className="mx-0.5 h-4 w-px shrink-0 bg-border" />

        <BarButton
          onClick={props.onTidy}
          disabled={props.tidyDisabled === true || props.tidying === true}
          busy={props.tidying === true}
          title={props.tidyTitle ?? props.tidyLabel ?? '整理画布'}
          ariaLabel={props.tidyTitle ?? props.tidyLabel ?? '整理画布'}
        >
          {props.tidying === true ? (
            <span
              data-tidy-spinner="true"
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-border border-t-accent"
            />
          ) : (
            <Icon name="auto_fix_high" size={14} className="text-text-secondary" />
          )}
          <span className="hidden min-[1440px]:inline">{props.tidyLabel ?? '整理画布'}</span>
        </BarButton>
        <BarButton onClick={props.onUndo} disabled={!props.canUndo} title="撤销上一次修改工作流">
          <Icon name="undo" size={14} className="text-text-secondary" />
          <span className="hidden min-[1600px]:inline">撤销</span>
        </BarButton>
        <BarButton onClick={props.onRedo} disabled={!props.canRedo} title="重做">
          <Icon name="redo" size={14} className="text-text-secondary" />
          <span className="hidden min-[1600px]:inline">重做</span>
        </BarButton>
        <BarButton
          onClick={props.onOpenDeliverables}
          title="交付物清单与一键下载"
          ariaLabel={`交付物清单，共 ${String(props.deliverableCount)} 个`}
        >
          {/* The design gives this button `inventory_2`; `download` was a stand-in before that
              glyph existed in the closed set, and read as "save file" rather than "the box of
              deliverables". */}
          <Icon name="inventory_2" size={14} className="text-text-secondary" />
          {/* One element renders the count once. The old split spans put the number in two
              elements (`交付物 ({count})` and a `lg:hidden` count) and doubled it to
              `交付物 (0)0` at the breakpoint; hiding only the surrounding labels keeps the
              compact number on small screens without ever printing the same number twice. */}
          <span className="whitespace-nowrap">
            <span className="hidden min-[1440px]:inline">交付物 (
            </span>
            {props.deliverableCount}
            <span className="hidden min-[1440px]:inline">)</span>
          </span>
        </BarButton>

        {props.desktopMigrationAvailable === true &&
        props.migrationChannelActive === true &&
        props.migrationDrawerOpen !== true ? (
          <button
            type="button"
            data-topbar-migration-pill="true"
            title="点击查看导入指导或关闭通道，重启软件自动关闭"
            onClick={() => props.onOpenMigrationDrawer?.()}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-success-soft px-2.5 font-label-sm text-label-sm text-success-ink transition-colors hover:bg-success-soft/80 active:scale-95"
          >
            <span className="h-2 w-2 shrink-0 rounded-full bg-success animate-pulse-dot" />
            <span className="whitespace-nowrap">迁移通道已开启</span>
          </button>
        ) : null}

        {props.showDesktopButton === true ? (
          <button
            type="button"
            data-topbar-desktop="true"
            aria-label="打开桌面端管理"
            title="桌面端管理"
            onClick={() => props.onOpenDesktopManager?.()}
            className="sl-topbar-desktop inline-flex h-11 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary transition-all duration-150 hover:bg-surface-sunken active:scale-95 md:h-7"
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
            <span className="sl-topbar-desktop-text whitespace-nowrap">桌面端</span>
          </button>
        ) : null}

        <button
          type="button"
          aria-label={props.isDark ? '切换到明色' : '切换到暗色'}
          onClick={props.onToggleTheme}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-text-secondary transition-all duration-150 hover:bg-surface-sunken hover:text-text-primary active:scale-95 md:h-7 md:w-7"
        >
          <Icon name={props.isDark ? 'light_mode' : 'dark_mode'} size={15} />
        </button>

        <button
          type="button"
          aria-label="设置"
          onClick={props.onOpenSettings}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-text-secondary transition-all duration-150 hover:bg-surface-sunken hover:text-text-primary active:scale-95 md:h-7 md:w-7"
        >
          <Icon name="settings" size={15} />
        </button>
      </div>
    </header>
  );
}
