import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NodeItemsResponse, ItemApprovalBody, RunNodeItem } from '../api.js';

type PropsResponse = NodeItemsResponse | undefined;
import {
  REVIEW_FILTERS,
  autoReleaseOf,
  failedItemKeys,
  filterLabel,
  filterReviewItems,
  itemMetaLine,
  itemPreviewText,
  itemStateLabel,
  itemTitle,
  itemUiState,
  itemsOf,
  readyItemKeys,
  reviewAggregate,
  reviewFilterCounts,
} from '../lib/reviewItems.js';
import type { ReviewFilter } from '../lib/reviewItems.js';
import { Icon } from '../icons/Icon.js';

/**
 * The full-screen streaming batch review console & concurrency progress matrix (Issue #52
 * stage B, screen `5fbdf5b1553e4defa551ad8185aefb0a`).
 *
 * Left: item list with six filter states. Right: preview + light edit. Bottom: the streaming
 * action bar (adopt & release / reject & rerun / exclude / release all ready / auto-release).
 * The progress matrix slides in from the right for per-row status, duration, cost, preview,
 * single retry and one-click retry of only the failed items.
 *
 * Keyboard: ↑/↓ switch, Enter adopt & advance, R reject, Del exclude. Shortcuts stand down
 * while a text field has focus so typing never fires an approval.
 */

export interface BatchReviewConsoleProps {
  nodeId: string;
  nodeLabel: string;
  runId: string | null;
  response: NodeItemsResponse | undefined;
  loading?: boolean;
  error?: string | null;
  /** The selected run's status, so a retry that started a fresh child run reads as loading. */
  runStatus?: string | null;
  onClose(): void;
  onReload?(): void;
  onItemApproval(itemKey: string, body: ItemApprovalBody): Promise<void> | void;
  onBatchApproval(body: { action: 'adopt' | 'exclude'; itemKeys?: string[] }): Promise<void> | void;
  onSetAutoRelease(enabled: boolean): Promise<void> | void;
  onRetryFailed(itemKeys?: string[]): Promise<unknown> | void;
  onOpenAgent?(itemKey: string): void;
}

type EditMode = 'readable' | 'raw';

function stateToneClass(state: ReturnType<typeof itemUiState>): string {
  switch (state) {
    case 'approved':
      return 'bg-success-soft text-success-ink';
    case 'excluded':
      return 'bg-surface-sunken text-excluded-ink';
    case 'failed':
      return 'bg-danger-soft text-danger-ink';
    case 'takeover':
      return 'bg-warning-soft text-warning-ink';
    case 'running':
      return 'bg-accent-soft text-accent-ink';
    default:
      return 'bg-surface-sunken text-text-secondary';
  }
}

function StatePill(props: { item: RunNodeItem }) {
  const state = itemUiState(props.item);
  if (state === 'takeover') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-1.5 py-0.5 font-label-sm text-label-sm text-warning-ink">
        去接管
      </span>
    );
  }
  return (
    <span
      data-item-state={state}
      className={`inline-flex items-center rounded-full px-1.5 py-0.5 font-label-sm text-label-sm ${stateToneClass(state)}`}
    >
      {itemStateLabel(state)}
    </span>
  );
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

export function BatchReviewConsole(props: BatchReviewConsoleProps) {
  const [items, setItems] = useState<RunNodeItem[]>(() => itemsOf(props.response));
  const [autoRelease, setAutoRelease] = useState<boolean>(() => autoReleaseOf(props.response));
  const [filter, setFilter] = useState<ReviewFilter>('all');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editMode, setEditMode] = useState<EditMode>('readable');
  const [editedContent, setEditedContent] = useState('');
  const [rejectOpen, setRejectOpen] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [matrixOpen, setMatrixOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  /*
   * 「一键仅重试失败项」starts a fresh child run and the shell follows it, so for a moment the
   * selected run's item list is legitimately empty. Calling that 「还没有产出条目」 is wrong —
   * the work is queued — and it was the false-empty state the audit caught. The flag keeps
   * the loading copy up until the child run either writes items or settles.
   */
  const [retrying, setRetrying] = useState(false);
  const sawActiveRunRef = useRef(false);
  /** The response the retry was started against, so its own list cannot clear the state. */
  const retryResponseRef = useRef<PropsResponse>(undefined);
  const rejectInputRef = useRef<HTMLTextAreaElement | null>(null);

  // Sync from the server response whenever it changes; optimistic local updates are
  // overwritten by the fresh read after each action, which is the truth.
  useEffect(() => {
    setItems(itemsOf(props.response));
    setAutoRelease(autoReleaseOf(props.response));
  }, [props.response]);

  const runActive =
    props.runStatus === 'queued' ||
    props.runStatus === 'running' ||
    props.runStatus === 'waiting_approval';
  const liveItemCount = itemsOf(props.response).length;
  useEffect(() => {
    if (!retrying) {
      sawActiveRunRef.current = false;
      return;
    }
    // The run switch has not happened yet: this is still the list the retry was started from.
    if (props.response === retryResponseRef.current) return;
    if (runActive) sawActiveRunRef.current = true;
    if (liveItemCount > 0 || (props.error !== null && props.error !== undefined)) {
      setRetrying(false);
      return;
    }
    // The child run finished without producing a single item: the honest answer is the real
    // empty state, not a retry spinner that never ends.
    if (sawActiveRunRef.current && props.loading !== true && !runActive) setRetrying(false);
  }, [retrying, props.response, liveItemCount, runActive, props.loading, props.error]);

  const counts = useMemo(() => reviewFilterCounts(items), [items]);
  const visible = useMemo(() => filterReviewItems(items, filter), [items, filter]);
  const selected = useMemo(
    () => visible.find((item) => item.itemKey === selectedKey) ?? visible[0],
    [visible, selectedKey],
  );
  const selectedIndex = selected === undefined ? -1 : items.indexOf(selected);
  const aggregate = useMemo(() => reviewAggregate(items), [items]);
  const readyCount = useMemo(() => readyItemKeys(items).length, [items]);
  const failedCount = useMemo(() => failedItemKeys(items).length, [items]);

  useEffect(() => {
    setEditedContent(selected?.preview?.text ?? '');
    setRejectOpen(false);
    setInstruction('');
  }, [selected?.itemKey, selected?.preview?.text]);

  const patchItem = useCallback((itemKey: string, patch: Partial<RunNodeItem>) => {
    setItems((current) =>
      current.map((item) => (item.itemKey === itemKey ? { ...item, ...patch } : item)),
    );
  }, []);

  const advanceFrom = useCallback(
    (itemKey: string) => {
      const list = filterReviewItems(items, filter);
      const index = list.findIndex((item) => item.itemKey === itemKey);
      const next = list[index + 1] ?? list[index - 1] ?? list.find((item) => item.itemKey !== itemKey);
      setSelectedKey(next?.itemKey ?? null);
    },
    [items, filter],
  );

  const report = useCallback((cause: unknown) => {
    setActionError(cause instanceof Error ? cause.message : String(cause));
  }, []);

  const adoptCurrent = useCallback(async () => {
    if (selected === undefined || busy) return;
    const original = selected.preview?.text ?? '';
    const edited = editedContent !== original && editedContent.trim() !== '';
    const body: ItemApprovalBody = edited
      ? { action: 'adjust', editedContent }
      : { action: 'adopt' };
    patchItem(selected.itemKey, { state: 'approved' });
    const key = selected.itemKey;
    setBusy(true);
    setActionError(null);
    try {
      await props.onItemApproval(key, body);
      advanceFrom(key);
    } catch (cause) {
      patchItem(key, { state: selected.state });
      report(cause);
    } finally {
      setBusy(false);
    }
  }, [selected, editedContent, busy, patchItem, props, advanceFrom, report]);

  const excludeCurrent = useCallback(async () => {
    if (selected === undefined || busy) return;
    const key = selected.itemKey;
    const previous = selected.state;
    patchItem(key, { state: 'excluded' });
    setBusy(true);
    setActionError(null);
    try {
      await props.onItemApproval(key, { action: 'exclude' });
      advanceFrom(key);
    } catch (cause) {
      patchItem(key, { state: previous });
      report(cause);
    } finally {
      setBusy(false);
    }
  }, [selected, busy, patchItem, props, advanceFrom, report]);

  const submitReject = useCallback(async () => {
    if (selected === undefined || busy) return;
    const key = selected.itemKey;
    const previous = selected.state;
    patchItem(key, { state: 'failed', error: instruction.trim() || undefined });
    setBusy(true);
    setActionError(null);
    try {
      await props.onItemApproval(key, {
        action: 'reject',
        ...(instruction.trim() === '' ? {} : { instruction: instruction.trim() }),
      });
      setRejectOpen(false);
      setInstruction('');
      advanceFrom(key);
    } catch (cause) {
      patchItem(key, { state: previous });
      report(cause);
    } finally {
      setBusy(false);
    }
  }, [selected, busy, patchItem, instruction, props, advanceFrom, report]);

  const openReject = useCallback(() => {
    if (selected === undefined) return;
    setRejectOpen(true);
    // Focus after the textarea mounts.
    setTimeout(() => rejectInputRef.current?.focus(), 0);
  }, [selected]);

  const retryOne = useCallback(
    async (itemKey: string) => {
      patchItem(itemKey, { state: 'running' });
      setActionError(null);
      try {
        await props.onRetryFailed([itemKey]);
      } catch (cause) {
        report(cause);
      }
    },
    [patchItem, props, report],
  );

  const retryFailed = useCallback(async () => {
    if (failedCount === 0) return;
    setActionError(null);
    retryResponseRef.current = props.response;
    setRetrying(true);
    try {
      await props.onRetryFailed();
    } catch (cause) {
      setRetrying(false);
      report(cause);
    }
  }, [failedCount, props, report]);

  const releaseAllReady = useCallback(async () => {
    const keys = readyItemKeys(items);
    if (keys.length === 0) return;
    setItems((current) =>
      current.map((item) => (keys.includes(item.itemKey) ? { ...item, state: 'approved' } : item)),
    );
    setActionError(null);
    try {
      await props.onBatchApproval({ action: 'adopt', itemKeys: keys });
    } catch (cause) {
      report(cause);
    }
  }, [items, props, report]);

  const toggleAutoRelease = useCallback(
    async (enabled: boolean) => {
      setAutoRelease(enabled);
      setActionError(null);
      try {
        await props.onSetAutoRelease(enabled);
      } catch (cause) {
        setAutoRelease(!enabled);
        report(cause);
      }
    },
    [props, report],
  );

  const moveSelection = useCallback(
    (delta: number) => {
      if (visible.length === 0) return;
      const current = selected === undefined ? 0 : visible.indexOf(selected);
      const nextIndex = Math.min(visible.length - 1, Math.max(0, current + delta));
      const next = visible[nextIndex];
      if (next !== undefined) setSelectedKey(next.itemKey);
    },
    [visible, selected],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveSelection(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveSelection(-1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        void adoptCurrent();
      } else if (event.key === 'r' || event.key === 'R') {
        event.preventDefault();
        openReject();
      } else if (event.key === 'Delete') {
        event.preventDefault();
        void excludeCurrent();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        if (matrixOpen) setMatrixOpen(false);
        else if (rejectOpen) setRejectOpen(false);
        else props.onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [moveSelection, adoptCurrent, openReject, excludeCurrent, matrixOpen, rejectOpen, props]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="批量审校台"
      data-batch-review-console="true"
      data-node-id={props.nodeId}
      className="fixed inset-0 z-[100] flex flex-col bg-surface text-text-primary"
    >
      {/* Top bar */}
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-surface px-space-lg py-2">
        <button
          type="button"
          aria-label="关闭批量审校台"
          data-close-console="true"
          onClick={props.onClose}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
        >
          <Icon name="close" size={18} />
        </button>
        <div className="flex min-w-0 flex-1 flex-col">
          <h1 className="truncate font-title-md text-title-md text-text-primary">
            {props.nodeLabel} · 批量审校
          </h1>
          <p
            data-review-aggregate="true"
            className="truncate font-label-sm text-label-sm text-text-secondary"
          >
            {aggregate.text}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <div
            role="group"
            aria-label="预览编辑模式"
            className="flex items-center gap-0.5 rounded-lg border border-border bg-surface-sunken p-0.5"
          >
            <button
              type="button"
              data-edit-mode="readable"
              aria-pressed={editMode === 'readable'}
              onClick={() => setEditMode('readable')}
              className={`h-6 rounded px-2 font-label-sm text-label-sm ${
                editMode === 'readable'
                  ? 'bg-surface font-semibold text-selected-ink'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              可读排版
            </button>
            <button
              type="button"
              data-edit-mode="raw"
              aria-pressed={editMode === 'raw'}
              onClick={() => setEditMode('raw')}
              className={`h-6 rounded px-2 font-label-sm text-label-sm ${
                editMode === 'raw'
                  ? 'bg-surface font-semibold text-selected-ink'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              原文编辑
            </button>
          </div>
          <button
            type="button"
            data-open-agent="true"
            disabled={selected === undefined || props.onOpenAgent === undefined}
            onClick={() => {
              if (selected !== undefined) props.onOpenAgent?.(selected.itemKey);
            }}
            className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-50"
          >
            <Icon name="smart_toy" size={14} />
            查看此条 Agent 实时过程 / 网页接管
          </button>
          {failedCount > 0 ? (
            <button
              type="button"
              data-retry-failed="true"
              onClick={() => void retryFailed()}
              disabled={retrying}
              className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-50"
            >
              <Icon name="refresh" size={14} />
              {retrying ? '正在重试失败项…' : `一键仅重试失败的 ${String(failedCount)} 条`}
            </button>
          ) : null}
          <button
            type="button"
            data-toggle-matrix="true"
            aria-pressed={matrixOpen}
            onClick={() => setMatrixOpen((open) => !open)}
            className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
          >
            <Icon name="view_agenda" size={14} />
            进度矩阵
          </button>
        </div>
      </header>

      {props.error !== null && props.error !== undefined ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-danger/30 bg-danger-soft/40 px-space-lg py-1.5 font-body-sm text-body-sm text-danger-ink">
          <span className="min-w-0 break-words">条目读取失败：{props.error}</span>
          <button type="button" onClick={() => props.onReload?.()} className="shrink-0 underline">
            重试
          </button>
        </div>
      ) : null}
      {actionError === null ? null : (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-danger/30 bg-danger-soft/40 px-space-lg py-1.5 font-body-sm text-body-sm text-danger-ink">
          <span className="min-w-0 break-words">操作失败：{actionError}</span>
          <button type="button" onClick={() => setActionError(null)} className="shrink-0 underline">
            关闭
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* Left: item list + filters */}
        <aside className="flex w-[300px] shrink-0 flex-col border-r border-border bg-surface-sunken/40">
          <div
            data-review-filters="true"
            className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1.5"
          >
            {REVIEW_FILTERS.map((def) => {
              const active = filter === def.id;
              return (
                <button
                  key={def.id}
                  type="button"
                  data-review-filter={def.id}
                  aria-pressed={active}
                  onClick={() => setFilter(def.id)}
                  className={`h-6 rounded-full px-1.5 font-label-sm text-label-sm transition-colors ${
                    active
                      ? 'bg-selected-bg font-semibold text-selected-ink'
                      : 'text-text-secondary hover:text-text-primary'
                  }`}
                >
                  {filterLabel(def, counts[def.id])}
                </button>
              );
            })}
          </div>
          <ul className="min-h-0 flex-1 overflow-y-auto p-1.5" data-review-item-list="true">
            {props.loading === true && items.length === 0 ? (
              <li className="px-2 py-3 font-body-sm text-body-sm text-text-muted">
                正在读取条目清单…
              </li>
            ) : retrying && items.length === 0 ? (
              <li
                data-review-retrying="true"
                className="flex items-center gap-1.5 px-2 py-3 font-body-sm text-body-sm text-accent-ink"
              >
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
                正在重试失败项…
              </li>
            ) : visible.length === 0 ? (
              <li
                data-review-empty="true"
                className="px-2 py-3 font-body-sm text-body-sm text-text-muted"
              >
                {items.length === 0 ? '这个节点还没有产出条目。' : '这个筛选下没有条目。'}
              </li>
            ) : (
              visible.map((item) => {
                const state = itemUiState(item);
                const index = items.indexOf(item);
                const active = selected?.itemKey === item.itemKey;
                const meta = itemMetaLine(item);
                return (
                  <li key={item.itemKey}>
                    {/*
                     * A row is a selectable surface, not a button: it contains its own retry
                     * button, and a <button> inside a <button> is invalid HTML that React
                     * reports as a hydration error on every open. `role="button"` with the
                     * two keys a button answers keeps the row fully keyboard-operable.
                     */}
                    <div
                      role="button"
                      tabIndex={0}
                      data-review-row={item.itemKey}
                      data-row-state={state}
                      aria-current={active ? 'true' : undefined}
                      onClick={() => setSelectedKey(item.itemKey)}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter' && event.key !== ' ') return;
                        event.preventDefault();
                        setSelectedKey(item.itemKey);
                      }}
                      className={`flex w-full cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        active ? 'bg-selected-bg' : 'hover:bg-surface-sunken'
                      }`}
                    >
                      <span
                        className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono-sm text-mono-sm ${
                          active ? 'bg-surface text-selected-ink' : 'bg-surface text-text-secondary'
                        }`}
                      >
                        {index + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span
                          className={`block truncate font-label-md text-label-md ${
                            state === 'excluded'
                              ? 'text-excluded-ink line-through'
                              : 'text-text-primary'
                          }`}
                          title={itemTitle(item, index)}
                        >
                          {itemTitle(item, index)}
                        </span>
                        <span className="mt-0.5 flex items-center gap-1.5">
                          {meta === '' ? null : (
                            <span className="font-mono-sm text-[10px] leading-tight text-text-secondary">
                              {meta}
                            </span>
                          )}
                          {state === 'failed' ? (
                            <button
                              type="button"
                              data-row-retry={item.itemKey}
                              title="单条重试"
                              onClick={(event) => {
                                event.stopPropagation();
                                void retryOne(item.itemKey);
                              }}
                              className="inline-flex h-4 w-4 items-center justify-center rounded text-danger-ink hover:bg-danger-soft"
                            >
                              <Icon name="refresh" size={11} />
                            </button>
                          ) : null}
                        </span>
                      </span>
                      <StatePill item={item} />
                    </div>
                  </li>
                );
              })
            )}
          </ul>
        </aside>

        {/* Right: preview + light edit */}
        <section className="flex min-w-0 flex-1 flex-col bg-surface">
          {selected === undefined ? (
            <div className="flex flex-1 items-center justify-center px-space-xl text-center font-body-sm text-body-sm text-text-muted">
              选择左侧任意条目查看预览
            </div>
          ) : (
            <>
              <div className="flex shrink-0 items-center gap-2 border-b border-border px-space-lg py-2">
                <span className="min-w-0 truncate font-title-md text-title-md text-text-primary">
                  #{selectedIndex >= 0 ? selectedIndex + 1 : 1} {itemTitle(selected, selectedIndex)}
                </span>
                <StatePill item={selected} />
                {selected.preview?.url === undefined || selected.preview.url === '' ? null : (
                  <a
                    href={selected.preview.url}
                    target="_blank"
                    rel="noreferrer"
                    className="min-w-0 truncate font-mono-sm text-mono-sm text-accent-ink hover:underline"
                  >
                    {selected.preview.url}
                  </a>
                )}
                <span className="ml-auto flex shrink-0 items-center gap-2 font-label-sm text-label-sm text-text-secondary">
                  {selected.durationMs === undefined ? null : (
                    <span>
                      耗时 {(selected.durationMs / 1000).toFixed(1)}s
                    </span>
                  )}
                  {selected.variantHash === undefined ? null : (
                    <span>Skill: {selected.variantHash}（热继承）</span>
                  )}
                </span>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-space-lg py-space-md">
                {selected.preview?.kind === 'image' &&
                selected.preview.url !== undefined &&
                selected.preview.url !== '' ? (
                  <img
                    src={selected.preview.url}
                    alt={itemTitle(selected, selectedIndex)}
                    className="mb-3 max-h-72 rounded-lg border border-border object-contain"
                  />
                ) : null}
                {selected.preview?.kind === 'video' &&
                selected.preview.url !== undefined &&
                selected.preview.url !== '' ? (
                  <video
                    src={selected.preview.url}
                    controls
                    className="mb-3 max-h-72 w-full rounded-lg border border-border bg-black"
                  />
                ) : null}
                {editMode === 'readable' ? (
                  <div
                    data-review-preview="readable"
                    className="space-y-2 font-body-md text-body-md leading-relaxed text-text-primary"
                  >
                    {itemPreviewText(selected) === '' ? (
                      <p className="text-text-muted">这一条还没有可预览的正文。</p>
                    ) : (
                      itemPreviewText(selected)
                        .split(/\n+/)
                        .map((paragraph, index) => (
                          <p
                            key={`${String(index)}-${paragraph.slice(0, 12)}`}
                            className="break-words"
                          >
                            {paragraph}
                          </p>
                        ))
                    )}
                    <button
                      type="button"
                      data-switch-raw-edit="true"
                      onClick={() => setEditMode('raw')}
                      className="font-label-sm text-label-sm text-accent-ink hover:underline"
                    >
                      点击任意文本即可就地轻改
                    </button>
                  </div>
                ) : (
                  <textarea
                    data-review-editor="true"
                    aria-label="条目原文编辑"
                    rows={14}
                    value={editedContent}
                    onChange={(event) => setEditedContent(event.target.value)}
                    className="min-h-[280px] w-full resize-y rounded-lg border border-border bg-surface-raised px-3 py-2 font-body-md text-body-md leading-relaxed text-text-primary outline-none focus:border-accent focus:ring-2 focus:ring-accent/15"
                  />
                )}

                {selected.error === undefined || selected.error === '' ? null : (
                  <p className="mt-3 rounded-lg border border-danger/30 bg-danger-soft/40 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
                    失败原因：{selected.error}
                  </p>
                )}

                <details className="mt-4 rounded-lg border border-border bg-surface-sunken/50">
                  <summary className="flex cursor-pointer list-none items-center justify-between px-2.5 py-1.5 font-label-md text-label-md text-text-secondary hover:text-text-primary">
                    <span>上游源视频信息</span>
                    <Icon name="chevron_right" size={14} />
                  </summary>
                  <div className="border-t border-border/60 px-2.5 py-2 font-body-sm text-body-sm text-text-secondary">
                    {selected.elementId === undefined
                      ? '这一条没有可追溯的上游条目。'
                      : `源自上游条目：${selected.elementId}`}
                  </div>
                </details>
              </div>
            </>
          )}

          {rejectOpen ? (
            <div
              data-reject-panel="true"
              className="shrink-0 space-y-1.5 border-t border-border bg-warning-soft/30 px-space-lg py-2"
            >
              <label className="block font-label-md text-label-md text-text-primary">
                驳回重跑此条（带纠偏指令）
              </label>
              <textarea
                ref={rejectInputRef}
                rows={2}
                aria-label="纠偏指令"
                data-reject-instruction="true"
                value={instruction}
                onChange={(event) => setInstruction(event.target.value)}
                placeholder="告诉这一步这一条要怎么改，例如：忽略广告评论，只保留真实体验…"
                className="w-full rounded-lg border border-border bg-surface px-2.5 py-1.5 font-body-sm text-body-sm text-text-primary outline-none focus:border-accent"
              />
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-confirm-reject="true"
                  disabled={busy}
                  onClick={() => void submitReject()}
                  className="flex h-7 items-center rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-50"
                >
                  确认驳回重跑
                </button>
                <button
                  type="button"
                  onClick={() => setRejectOpen(false)}
                  className="flex h-7 items-center rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                >
                  取消
                </button>
              </div>
            </div>
          ) : null}

          {/* Bottom streaming action bar */}
          <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-surface px-space-lg py-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-release-all-ready="true"
                disabled={readyCount === 0 || busy}
                onClick={() => void releaseAllReady()}
                className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-50"
              >
                放行当前全部已就绪项（{readyCount} 条）
              </button>
              <label className="inline-flex cursor-pointer select-none items-center gap-1.5 font-label-sm text-label-sm text-text-secondary">
                <input
                  type="checkbox"
                  data-auto-release-toggle="true"
                  aria-label="本节点后续新产出自动放行"
                  checked={autoRelease}
                  onChange={(event) => void toggleAutoRelease(event.target.checked)}
                  className="h-3.5 w-3.5"
                />
                <span>本节点后续新产出自动放行</span>
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="hidden font-label-sm text-label-sm text-text-muted lg:inline">
                ↑/↓ 切换 · Enter 放行并切下一条
              </span>
              <button
                type="button"
                data-exclude-item="true"
                disabled={selected === undefined || busy}
                onClick={() => void excludeCurrent()}
                className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-danger-ink hover:bg-danger-soft/40 disabled:opacity-50"
              >
                剔除此条 (Del)
              </button>
              <button
                type="button"
                data-reject-item="true"
                disabled={selected === undefined || busy}
                onClick={openReject}
                className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-50"
              >
                驳回重跑此条 (R)
              </button>
              <button
                type="button"
                data-adjust-release="true"
                disabled={
                  selected === undefined ||
                  busy ||
                  editedContent === (selected.preview?.text ?? '')
                }
                onClick={() => void adoptCurrent()}
                className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-50"
              >
                单条微调放行
              </button>
              <button
                type="button"
                data-adopt-item="true"
                disabled={selected === undefined || busy}
                onClick={() => void adoptCurrent()}
                className="flex h-7 items-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Icon name="check" size={14} />
                采纳并放行 (Enter)
              </button>
            </div>
          </footer>
        </section>

        {/* Progress matrix drawer */}
        {matrixOpen ? (
          <aside
            data-progress-matrix="true"
            aria-label="并发进度矩阵"
            className="flex w-[400px] shrink-0 flex-col border-l border-border bg-surface"
          >
            <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-space-lg py-2">
              <span className="font-title-md text-title-md text-text-primary">并发进度矩阵</span>
              <div className="flex items-center gap-1.5">
                {failedCount > 0 ? (
                  <button
                    type="button"
                    data-matrix-retry-failed="true"
                    disabled={retrying}
                    onClick={() => void retryFailed()}
                    className="flex h-6 items-center gap-1 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                  >
                    <Icon name="refresh" size={12} />
                    {retrying ? '正在重试失败项…' : '一键仅重试失败项'}
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label="关闭进度矩阵"
                  onClick={() => setMatrixOpen(false)}
                  className="flex h-6 w-6 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken"
                >
                  <Icon name="close" size={15} />
                </button>
              </div>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="font-label-sm text-label-sm text-text-secondary">
                    <th className="px-1.5 py-1">#</th>
                    <th className="px-1.5 py-1">状态</th>
                    <th className="px-1.5 py-1">耗时</th>
                    <th className="px-1.5 py-1">费用/tokens</th>
                    <th className="px-1.5 py-1">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item, index) => {
                    const state = itemUiState(item);
                    return (
                      <tr
                        key={item.itemKey}
                        data-matrix-row={item.itemKey}
                        data-row-state={state}
                        className="border-t border-border/60 align-top"
                      >
                        <td className="px-1.5 py-1.5 font-mono-sm text-mono-sm text-text-secondary">
                          {index + 1}
                        </td>
                        <td className="px-1.5 py-1.5">
                          <div className="flex flex-col gap-0.5">
                            <StatePill item={item} />
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedKey(item.itemKey);
                                setMatrixOpen(false);
                              }}
                              className="max-w-[120px] truncate text-left font-label-sm text-label-sm text-text-primary hover:underline"
                              title={itemTitle(item, index)}
                            >
                              {itemTitle(item, index)}
                            </button>
                            <span className="max-w-[120px] truncate font-label-sm text-label-sm text-text-muted">
                              {itemPreviewText(item) || '（无预览）'}
                            </span>
                          </div>
                        </td>
                        <td className="px-1.5 py-1.5 font-mono-sm text-mono-sm text-text-secondary">
                          {item.durationMs === undefined
                            ? '—'
                            : `${(item.durationMs / 1000).toFixed(1)}s`}
                        </td>
                        <td className="px-1.5 py-1.5 font-mono-sm text-mono-sm text-text-secondary">
                          {item.tokens === undefined ? '—' : `${item.tokens.toLocaleString()} tok`}
                        </td>
                        <td className="px-1.5 py-1.5">
                          <button
                            type="button"
                            data-matrix-retry={item.itemKey}
                            title="单条重试"
                            onClick={() => void retryOne(item.itemKey)}
                            className="inline-flex h-6 items-center gap-1 rounded border border-border bg-surface px-1.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                          >
                            <Icon name="refresh" size={12} />
                            重试
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {items.length === 0 ? (
                <p
                  {...(retrying ? { 'data-review-retrying': 'true' } : {})}
                  className={`px-2 py-3 font-body-sm text-body-sm ${retrying ? 'text-accent-ink' : 'text-text-muted'}`}
                >
                  {retrying ? '正在重试失败项…' : '还没有可展示的进度条目。'}
                </p>
              ) : null}
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
