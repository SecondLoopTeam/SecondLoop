import { useEffect, useRef, useState } from 'react';
import type { RunHistoryEntry, WorkflowSummary } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { formatRunTime } from './run-time-format.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { isRunFavorite, isRunLocked } from '../run-extras.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';

/**
 * The two dropdowns the top bar opens.
 *
 * Both are anchored menus rather than modals: an operator switches workflow or scrolls back
 * through runs *while keeping the graph in view*, and a modal would take that away for a
 * choice that is cheap to reverse.
 *
 * The run list is grouped by workflow because a run's identity is only meaningful next to
 * the workflow it belongs to — "run 42" alone tells nobody anything.
 */

function MenuShell(props: {
  children: React.ReactNode;
  width: string;
  align?: 'left' | 'right';
  /** Viewport coordinates of the trigger button; when given the menu is fixed there. */
  anchor?: { left: number; bottom: number } | null;
  /** Optional handle to the positioned root so the owner can test clicks against it. */
  rootRef?: React.Ref<HTMLDivElement>;
}) {
  const align = props.align ?? 'left';
  if (props.anchor !== null && props.anchor !== undefined) {
    return (
      <div
        ref={props.rootRef}
        style={{ position: 'fixed', left: props.anchor.left, top: props.anchor.bottom + 4 }}
        className={`sl-app-no-drag z-50 flex max-h-[min(70vh,520px)] flex-col overflow-hidden rounded-xl border border-border bg-surface floating-shadow ${props.width}`}
      >
        {props.children}
      </div>
    );
  }
  return (
    <div
      ref={props.rootRef}
      className={`sl-app-no-drag absolute ${align === 'right' ? 'right-0' : 'left-0'} top-full z-50 mt-1 flex max-h-[min(70vh,520px)] flex-col overflow-hidden rounded-xl border border-border bg-surface floating-shadow ${props.width}`}
    >
      {props.children}
    </div>
  );
}

export interface WorkflowMenuProps {
  workflows: readonly WorkflowSummary[];
  activeGraphId: string | null;
  onSelect(graphId: string): void;
  onCreate(): void;
  onRename(graphId: string, name: string): void;
  onDelete(graphId: string): void;
  /** Download the active workflow's credential-free export; absent hides the entry. */
  onExport?(): void;
  /** Open the local-file import wizard; absent hides the entry. */
  onImport?(): void;
  /** Open the desktop 「从外部助手迁移」 drawer; absent hides the entry (plain Web). */
  onMigrate?(): void;
  onClose(): void;
}

export function WorkflowMenu(props: WorkflowMenuProps) {
  // Inline rename: the name becomes an editable field in the row itself, committed on Enter
  // and abandoned on Escape. Escape also stops here so it never reaches an outer handler.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WorkflowSummary | null>(null);

  const startRename = (workflow: WorkflowSummary) => {
    setRenamingId(workflow.graphId);
    setRenameDraft(workflow.name);
    setRenameError(null);
  };

  const cancelRename = () => {
    setRenamingId(null);
    setRenameError(null);
  };

  const commitRename = (workflow: WorkflowSummary) => {
    const trimmed = renameDraft.trim();
    if (trimmed === '') {
      setRenameError('工作流名称不能为空');
      return;
    }
    setRenamingId(null);
    setRenameError(null);
    // An unchanged name is not a rename: never fire a needless mutation.
    if (trimmed !== workflow.name) props.onRename(workflow.graphId, trimmed);
  };

  return (
    <>
      <MenuShell width="w-[300px]">
        <div className="max-h-[320px] overflow-y-auto p-1">
          {props.workflows.map((workflow) => {
            const active = workflow.graphId === props.activeGraphId;
            const renaming = renamingId === workflow.graphId;
            return (
              <div
                key={workflow.graphId}
                className={`group flex items-center justify-between gap-1 rounded-lg px-2 py-1.5 ${
                  active ? 'bg-accent-soft/50' : 'hover:bg-surface-sunken'
                }`}
              >
                {renaming ? (
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <input
                      autoFocus
                      aria-label={`重命名 ${workflow.name}`}
                      value={renameDraft}
                      onChange={(event) => {
                        setRenameDraft(event.target.value);
                        if (renameError !== null) setRenameError(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          commitRename(workflow);
                        } else if (event.key === 'Escape') {
                          event.preventDefault();
                          event.stopPropagation();
                          cancelRename();
                        }
                      }}
                      className="h-6 min-w-0 rounded-lg border border-accent bg-surface px-2 font-label-md text-label-md text-text-primary focus:outline-none"
                    />
                    {renameError === null ? null : (
                      <span className="font-label-sm text-label-sm text-danger">{renameError}</span>
                    )}
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => props.onSelect(workflow.graphId)}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    <Icon
                      name="account_tree"
                      size={14}
                      className={active ? 'text-accent' : 'text-text-secondary'}
                    />
                    <span
                      title={workflow.name}
                      className={`truncate font-label-md text-label-md ${
                        active ? 'text-accent' : 'text-text-primary'
                      }`}
                    >
                      {workflow.name}
                    </span>
                    {active ? (
                      <Icon name="check" size={14} className="shrink-0 text-accent" />
                    ) : null}
                  </button>
                )}
                {renaming ? null : (
                  <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                    <button
                      type="button"
                      aria-label={`重命名 ${workflow.name}`}
                      onClick={() => startRename(workflow)}
                      className="flex h-5 w-5 items-center justify-center rounded text-text-secondary hover:bg-surface hover:text-text-primary"
                    >
                      <Icon name="edit" size={12} />
                    </button>
                    <button
                      type="button"
                      aria-label={`删除 ${workflow.name}`}
                      disabled={props.workflows.length <= 1}
                      onClick={() => setDeleteTarget(workflow)}
                      className="flex h-5 w-5 items-center justify-center rounded text-text-secondary hover:bg-danger-soft hover:text-danger disabled:opacity-30"
                    >
                      <Icon name="delete" size={12} />
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="border-t border-border/60 p-1">
          <button
            type="button"
            onClick={props.onCreate}
            className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 font-label-md text-label-md text-accent hover:bg-surface-sunken"
          >
            <Icon name="add" size={14} />
            <span>新建工作流</span>
          </button>
          {props.onImport === undefined ? null : (
            <button
              type="button"
              onClick={props.onImport}
              className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              <Icon name="upload_file" size={14} className="text-text-secondary" />
              <span>导入工作流…</span>
            </button>
          )}
          {props.onMigrate === undefined ? null : (
            <button
              type="button"
              data-migration-entry="true"
              onClick={props.onMigrate}
              className="flex w-full items-start gap-space-sm rounded-lg px-space-sm py-space-sm text-left transition-colors hover:bg-surface-sunken"
            >
              <Icon name="arrow_upward" size={14} className="mt-0.5 text-text-secondary" />
              <div className="flex min-w-0 flex-col">
                <span className="font-label-md text-label-md text-text-primary">从外部助手迁移…</span>
                <span className="font-label-sm text-label-sm text-text-muted">
                  让 AI 助手直接把旧流程搬进来
                </span>
              </div>
            </button>
          )}
          {props.onExport === undefined ? null : (
            <button
              type="button"
              onClick={props.onExport}
              disabled={props.activeGraphId === null}
              className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
            >
              <Icon name="download" size={14} className="text-text-secondary" />
              <span>导出当前工作流</span>
            </button>
          )}
        </div>
      </MenuShell>
      {deleteTarget === null ? null : (
        <ConfirmDialog
          title="删除工作流"
          message={`确定要删除工作流「${deleteTarget.name}」吗？删除后无法恢复。`}
          confirmLabel="删除"
          tone="danger"
          onConfirm={() => {
            const target = deleteTarget;
            setDeleteTarget(null);
            props.onDelete(target.graphId);
          }}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </>
  );
}

export interface RunHistoryMenuProps {
  runs: readonly RunHistoryEntry[];
  activeRunId: string | null;
  onSelect(runId: string): void;
  onLoadMore(): void;
  hasMore: boolean;
  onClose(): void;
  /** Toggle the 「收藏锁定」 star; the shell owns the optimistic update + API call. */
  onToggleFavorite?(runId: string, favorite: boolean): void;
  /** Delete one run after the operator confirms; locked runs are refused. */
  onDeleteRun?(runId: string): void;
  /** Viewport coordinates of the run-menu trigger, so the menu left-aligns to it (Issue #68 P2 ②). */
  anchor?: { left: number; bottom: number } | null;
  /** Open the evolution records drawer focused on this run's records. */
  onOpenEvolutionRun?(runId: string): void;
}

const STATUS_DOT: Record<string, string> = {
  succeeded: 'bg-success',
  failed: 'bg-danger',
  running: 'bg-accent animate-pulse',
  queued: 'bg-text-muted',
  aborted: 'bg-text-muted',
  waiting_approval: 'bg-warning animate-pulse',
};

const STATUS_LABEL: Record<string, string> = {
  succeeded: '已完成',
  failed: '失败',
  running: '运行中',
  queued: '等待中',
  aborted: '已中止',
  waiting_approval: '待确认',
};

let runMenuScopeSeq = 0;

export function RunHistoryMenu(props: RunHistoryMenuProps) {
  const [deleteTarget, setDeleteTarget] = useState<RunHistoryEntry | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  // Per-instance scope id: the menu is one layer in the shared LIFO Escape stack.
  const scopeRef = useRef(`run-history-menu-${(runMenuScopeSeq += 1)}`);

  // Close on a pointerdown outside the menu. The trigger counts as "inside": a pointerdown
  // there would otherwise close the menu and the following click would toggle it straight back
  // open (a visible flicker), so its click toggle owns that path. While a delete confirmation
  // is up it owns every click (a full-screen z-[90] layer), so this handler steps aside.
  useEffect(() => {
    if (deleteTarget !== null) return;
    const onPointerDown = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      const root = rootRef.current;
      if (root !== null && root.contains(target)) return;
      if (target instanceof Element && target.closest('[data-run-menu-trigger="true"]') !== null) {
        return;
      }
      onCloseRef.current();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [deleteTarget]);

  // Escape closes the menu, but only while it is the innermost layer: a delete confirmation (or
  // any dialog stacked above) owns Escape first via the shared LIFO scope. preventDefault +
  // stopPropagation keep the key from also reaching window-level handlers (the drawers behind
  // the menu) once the menu has taken it; focus then returns to the trigger so keyboard flow
  // continues where it started.
  //
  // The `defaultPrevented` guard is what stops a single Escape closing TWO surfaces: the
  // CommandPalette's own Escape handler preventDefault()s but keeps bubbling, so without this
  // check the same key would close the palette AND this menu behind it.
  useEffect(() => {
    const scope = scopeRef.current;
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented) return;
      if (!isTopEscapeScope(scope)) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
      document.querySelector<HTMLElement>('[data-run-menu-trigger="true"]')?.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  return (
    <>
    <MenuShell width="w-[360px]" align="right" anchor={props.anchor ?? null} rootRef={rootRef}>
      <div className="max-h-[360px] min-h-0 overflow-y-auto overscroll-contain p-1">
        {props.runs.length === 0 ? (
          <p className="px-2 py-3 font-body-sm text-body-sm text-text-muted">这个工作流还没有运行记录。</p>
        ) : null}
        {props.runs.map((run) => {
          const active = run.runId === props.activeRunId;
          const favorite = isRunFavorite(run);
          const locked = isRunLocked(run);
          return (
            <div
              key={run.runId}
              className={`group flex flex-col gap-1 rounded-lg px-2 py-1.5 ${
                active ? 'bg-accent-soft/50' : 'hover:bg-surface-sunken'
              }`}
              data-run-locked={locked ? 'true' : 'false'}
            >
              <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => props.onSelect(run.runId)}
                className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT[run.status] ?? 'bg-text-muted'}`} />
                    <span className="truncate font-label-md text-label-md text-text-primary">
                      {locked ? '🔒 ' : ''}
                      第 {run.runNumber} 次 · {formatRunTime(run.createdAt)}
                    </span>
                  </div>
                  <span className="shrink-0 font-mono-sm text-mono-sm text-text-muted">
                    {STATUS_LABEL[run.status] ?? run.status}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-1.5 pl-3">
                  <span className="truncate font-body-sm text-body-sm text-text-muted">
                    {run.entrySummary === '' ? '（无入口摘要）' : run.entrySummary}
                  </span>
                  {run.pendingApprovals > 0 &&
                  (run.status === 'waiting_approval' || run.status === 'running' || run.status === 'queued') ? (
                    <span className="shrink-0 rounded bg-warning-soft px-1 font-label-sm text-[10px] text-warning-ink">
                      {run.pendingApprovals} 处待确认
                    </span>
                  ) : null}
                </div>
              </button>
              {props.onToggleFavorite === undefined && props.onDeleteRun === undefined ? null : (
                <div className="flex shrink-0 items-center gap-0.5">
                  {props.onToggleFavorite === undefined ? null : (
                    <button
                      type="button"
                      aria-label={favorite ? '取消收藏锁定' : '收藏锁定'}
                      title={favorite ? '不受自动清理影响' : '收藏锁定，免于自动清理'}
                      onClick={() => props.onToggleFavorite?.(run.runId, !favorite)}
                      className={
                        favorite
                          ? 'inline-flex items-center rounded bg-warning-soft px-1.5 py-0.5 font-label-sm text-label-sm text-warning-ink'
                          : 'inline-flex items-center rounded border border-border bg-surface px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary hover:text-text-primary'
                      }
                    >
                      {favorite ? '⭐ 已收藏锁定' : '☆ 收藏锁定'}
                    </button>
                  )}
                  {props.onDeleteRun === undefined ? null : (
                    <button
                      type="button"
                      aria-label={`删除第 ${run.runNumber} 次运行`}
                      title={locked ? '已收藏锁定的运行不可删除' : '删除本次运行'}
                      disabled={locked}
                      onClick={() => setDeleteTarget(run)}
                      className="flex h-5 w-5 items-center justify-center rounded text-text-secondary hover:bg-danger-soft hover:text-danger disabled:cursor-not-allowed disabled:opacity-30"
                    >
                      <Icon name="delete" size={14} />
                    </button>
                  )}
                </div>
              )}
              </div>
              {(run.evolutionTriggers ?? 0) > 0 ? (
                <button
                  type="button"
                  data-evolution-trigger-tag={run.runId}
                  onClick={() => props.onOpenEvolutionRun?.(run.runId)}
                  className="ml-3 inline-flex w-fit items-center gap-1 whitespace-nowrap rounded-full bg-accent-soft px-2 py-0.5 font-label-sm text-label-sm text-accent-ink transition-colors hover:bg-accent-soft/80"
                >
                  ✨ 触发了 {run.evolutionTriggers} 次技能优化
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      {props.hasMore ? (
        <div className="border-t border-border/60 p-1">
          <button
            type="button"
            onClick={props.onLoadMore}
            className="w-full rounded-lg px-2 py-1.5 font-label-md text-label-md text-accent hover:bg-surface-sunken"
          >
            加载更早的运行
          </button>
        </div>
      ) : null}
    </MenuShell>
    {deleteTarget === null ? null : (
      <ConfirmDialog
        title="删除本次运行"
        message={`确定要删除「第 ${deleteTarget.runNumber} 次」运行吗？删除后将同步清除该次运行的产物与本地沙盒目录，无法恢复。`}
        confirmLabel="删除"
        tone="danger"
        onConfirm={() => {
          const target = deleteTarget;
          setDeleteTarget(null);
          if (target !== null) props.onDeleteRun?.(target.runId);
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    )}
    </>
  );
}
