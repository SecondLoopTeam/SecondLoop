import { useEffect, useMemo, useRef, useState } from 'react';
import type { SkillEvolutionNodeState, SkillEvolutionRecordView } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { SkillPackageDiffView } from './SkillEvolutionPanel.js';
import {
  EVOLUTION_STATUS_LABEL,
  EVOLUTION_STATUS_TONE,
  evolutionAttemptInterrupted,
  evolutionRecordStatus,
  evolutionRecordSummary,
  evolutionRecordUnread,
} from '../lib/evolution-status.js';
import type { EvolutionDisplayStatus } from '../lib/evolution-status.js';

/**
 * The right-hand 「技能优化记录」 drawer (Issue #68 D6 / E2, F2 rework).
 *
 * Lists every merged evolution record of the active draft newest-first
 * (`SkillEvolutionRecordView`: a proposal in any status, or a `failed`/`running` attempt)
 * with its status badge, source run tag and unread dot; clicking a row shows either the
 * precise package diff (baseline is always the real pre-apply draft `previousVariant`) or
 * the attempt's plain-language failure/interruption detail. The fixed bottom action bar
 * only offers decisions on proposals — an attempt row is read-only.
 */

export type EvolutionFilter = 'all' | 'unread' | 'pending' | 'history';

/** The drawer's filter pills, exactly as the design labels them (add4:377-380). */
const FILTER_LABEL: Record<EvolutionFilter, string> = {
  all: '全部',
  unread: '未读',
  pending: '待确认',
  history: '已忽略·已过期',
};

const FILTERS: readonly EvolutionFilter[] = ['all', 'unread', 'pending', 'history'];

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** A locale-independent timestamp so tests and both themes render the same string. */
export function formatEvolutionTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${String(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatAttemptDuration(durationMs: number | undefined): string | null {
  if (durationMs === undefined || !Number.isFinite(durationMs)) return null;
  return `${(durationMs / 1000).toFixed(1)} 秒`;
}

export interface SkillEvolutionRecordsDrawerProps {
  records: readonly SkillEvolutionRecordView[];
  /** Per-node state, for the interrupted-lease copy on a `running` attempt row. */
  nodeStates?: Readonly<Record<string, SkillEvolutionNodeState>>;
  unreadCount: number;
  loading?: boolean;
  error?: string | null;
  /** Resolve a step node id to its display label. */
  nodeLabel(nodeId: string): string;
  /** Resolve a run id to its 1-based ordinal, when the run list already has it. */
  runNumber?(runId: string): number | undefined;
  /** A record to select on open (from a toast or run-history tag). */
  focusRecordId?: string | null;
  /** All records of a run to focus on open (from the run-history tag). */
  focusRunId?: string | null;
  onMarkAllRead(): Promise<void> | void;
  onMarkRecordRead?(recordId: string): Promise<void> | void;
  onAccept(proposalId: string): Promise<void> | void;
  onReject(proposalId: string): Promise<void> | void;
  onRestore(nodeId: string): Promise<void> | void;
  onClose(): void;
  /** History snapshot replay is inspect-only: decision buttons disable with an explanation. */
  readOnly?: boolean;
}

/** Display the self-test gate result in Chinese instead of the raw server enum (P2-5). */
export function formatGateStatus(status: string): string {
  switch (status) {
    case 'passed':
      return '通过';
    case 'failed':
      return '未通过';
    case 'degraded':
      return '已降级';
    case 'skipped':
      return '已跳过';
    default:
      return status;
  }
}

type ActionKind = 'accept' | 'reject' | 'restore' | 'read';

/**
 * The run a record came from: a proposal joins its source run through `sourceRunId`, while an
 * attempt row carries the run directly in `runId`. The run tag and the run-history focus
 * share this one accessor so a failed attempt (which has no proposal row) is still found when
 * the drawer is opened from 「✨ 触发了 N 次技能优化」.
 */
function recordRunId(record: SkillEvolutionRecordView): string | undefined {
  return record.kind === 'proposal' ? record.sourceRunId : record.runId;
}

function matchesFilter(
  record: SkillEvolutionRecordView,
  filter: EvolutionFilter,
  nodeState: SkillEvolutionNodeState | undefined,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'unread') return evolutionRecordUnread(record);
  const status = evolutionRecordStatus(record, nodeState);
  if (filter === 'pending') return status === 'pending';
  return status === 'rejected' || status === 'superseded' || status === 'rolled_back';
}

function StatusBadge(props: { status: EvolutionDisplayStatus }) {
  return (
    <span
      data-evolution-status-badge={props.status}
      className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 font-label-sm text-label-sm font-medium ${EVOLUTION_STATUS_TONE[props.status]}`}
    >
      {EVOLUTION_STATUS_LABEL[props.status]}
    </span>
  );
}

export function SkillEvolutionRecordsDrawer(props: SkillEvolutionRecordsDrawerProps) {
  const { records, nodeLabel } = props;
  const [filter, setFilter] = useState<EvolutionFilter>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState<ActionKind | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const stateOf = (record: SkillEvolutionRecordView): SkillEvolutionNodeState | undefined =>
    props.nodeStates?.[record.nodeId];

  const sorted = useMemo(
    () =>
      [...records].sort(
        (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
      ),
    [records],
  );

  const visible = useMemo(
    () => sorted.filter((record) => matchesFilter(record, filter, stateOf(record))),
    // `nodeStates` participates through `stateOf`; the drawer is remounted/refreshed by the
    // shell, so the sorted list is the only real input here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sorted, filter, props.nodeStates],
  );

  const focusKey = `${props.focusRecordId ?? ''}|${props.focusRunId ?? ''}`;
  const appliedFocusKeyRef = useRef<string | null>(null);

  const markRecordRead = (record: SkillEvolutionRecordView): void => {
    if (evolutionRecordUnread(record) && props.onMarkRecordRead !== undefined) {
      void Promise.resolve(props.onMarkRecordRead(record.id)).catch(() => undefined);
    }
  };

  // P1-3: consume a focus request once. Polling or mark-read reloads replace the records
  // array; without this guard they kept snapping the selection back to the focus row.
  useEffect(() => {
    const hasFocusRecord =
      props.focusRecordId !== null &&
      props.focusRecordId !== undefined &&
      props.focusRecordId !== '';
    const hasFocusRun =
      props.focusRunId !== null && props.focusRunId !== undefined && props.focusRunId !== '';
    if (hasFocusRecord || hasFocusRun) {
      if (appliedFocusKeyRef.current === focusKey) {
        setSelectedId((current) => {
          if (current !== null && records.some((record) => record.id === current)) return current;
          return sorted[0]?.id ?? null;
        });
        return;
      }
      let match: SkillEvolutionRecordView | undefined;
      if (hasFocusRecord) {
        match = records.find((record) => record.id === props.focusRecordId);
      }
      if (match === undefined && hasFocusRun) {
        match = sorted.find((record) => recordRunId(record) === props.focusRunId);
      }
      if (match !== undefined) {
        appliedFocusKeyRef.current = focusKey;
        setSelectedId(match.id);
        // The focused row's detail is now on screen, which is exactly when an unread record
        // may be marked read (P1-2).
        markRecordRead(match);
        return;
      }
      // Focus target not loaded yet: keep any current/default selection, but leave the key
      // unconsumed so it can apply when the record arrives.
    } else {
      appliedFocusKeyRef.current = focusKey;
    }
    setSelectedId((current) => {
      if (current !== null && records.some((record) => record.id === current)) return current;
      return sorted[0]?.id ?? null;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey, records, sorted, props.focusRecordId, props.focusRunId]);

  const selected = useMemo(
    () =>
      visible.find((record) => record.id === selectedId) ??
      sorted.find((record) => record.id === selectedId) ??
      null,
    [selectedId, sorted, visible],
  );

  const sourceRunLabel = (record: SkillEvolutionRecordView): string | null => {
    const targetRunId = recordRunId(record);
    if (targetRunId === undefined || targetRunId === '') return null;
    const ordinal = props.runNumber?.(targetRunId);
    if (ordinal !== undefined) return `Run #${String(ordinal)}`;
    return `运行 ${targetRunId.slice(0, 8)}`;
  };

  const run = async (kind: ActionKind, action: () => Promise<void> | void): Promise<void> => {
    if (busy !== null) return;
    setBusy(kind);
    setActionError(null);
    try {
      await action();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const selectRecord = (record: SkillEvolutionRecordView): void => {
    // A manual click consumes the pending focus request so a later records refresh cannot
    // pull the selection back to the originally focused row.
    appliedFocusKeyRef.current = focusKey;
    setSelectedId(record.id);
    setActionError(null);
    markRecordRead(record);
  };

  const selectedStatus = selected === null ? null : evolutionRecordStatus(selected, stateOf(selected));

  const interruption = selected === null ? undefined : evolutionAttemptInterrupted(stateOf(selected), selected);

  const rowSummary = (record: SkillEvolutionRecordView): string => {
    if (evolutionAttemptInterrupted(stateOf(record), record) !== undefined) {
      return '上次优化已中断';
    }
    return evolutionRecordSummary(record);
  };

  const attemptMeta = (record: SkillEvolutionRecordView): string[] => {
    if (record.kind !== 'attempt') return [];
    const parts: string[] = [`第 ${String(record.attempt)} 次尝试`];
    const duration = formatAttemptDuration(record.durationMs);
    if (duration !== null) parts.push(`耗时 ${duration}`);
    if (record.rounds !== undefined) parts.push(`自动修复 ${String(record.rounds)} 轮`);
    if (record.finishedAt !== undefined) parts.push(`结束于 ${formatEvolutionTime(record.finishedAt)}`);
    return parts;
  };

  return (
    <aside
      data-skill-evolution-records-drawer="true"
      aria-label="技能优化记录"
      className="z-20 flex h-full w-[520px] max-w-[92vw] shrink-0 flex-col border-l border-border bg-surface-raised shadow-[-4px_0_16px_rgba(15,23,42,0.05)]"
    >
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
        <div className="flex items-center gap-2">
          <h2 className="font-headline-sm text-headline-sm font-semibold text-text-primary">
            技能优化记录
          </h2>
          <span
            data-evolution-unread-count="true"
            className="rounded-full bg-accent-soft px-2 py-0.5 font-label-sm text-label-sm font-semibold text-accent-ink"
          >
            {String(props.unreadCount)} 条未读
          </span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-evolution-action="mark-all-read"
            disabled={props.unreadCount === 0 || busy !== null}
            onClick={() => void run('read', () => props.onMarkAllRead())}
            className="flex items-center gap-1 rounded-lg px-2 py-1 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Icon name="check_circle" size={15} />
            <span>全部标为已读</span>
          </button>
          <button
            type="button"
            aria-label="关闭技能优化记录"
            title="关闭抽屉"
            onClick={props.onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
          >
            <Icon name="close" size={18} />
          </button>
        </div>
      </header>

      <div className="flex shrink-0 flex-col border-b border-border">
        <div
          role="tablist"
          aria-label="状态筛选"
          className="flex flex-wrap items-center gap-1.5 border-b border-border/60 bg-surface-sunken/40 px-4 py-2"
        >
          {FILTERS.map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={filter === item}
              data-evolution-filter={item}
              onClick={() => setFilter(item)}
              className={
                filter === item
                  ? 'rounded-full bg-accent-solid px-2.5 py-1 font-label-sm text-label-sm font-medium text-white'
                  : 'rounded-full border border-border bg-surface px-2.5 py-1 font-label-sm text-label-sm text-text-secondary transition-colors hover:bg-surface-sunken'
              }
            >
              {FILTER_LABEL[item]}
            </button>
          ))}
        </div>

        <div className="max-h-[290px] divide-y divide-border/50 overflow-y-auto">
          {props.loading === true ? (
            <p className="px-4 py-3 font-body-sm text-body-sm text-text-muted">正在加载记录…</p>
          ) : null}
          {props.loading !== true && props.error !== null && props.error !== undefined ? (
            <p role="alert" className="px-4 py-3 font-body-sm text-body-sm text-danger-ink">
              {props.error}
            </p>
          ) : null}
          {props.loading !== true && visible.length === 0 ? (
            <p data-evolution-records-empty="true" className="px-4 py-3 font-body-sm text-body-sm text-text-muted">
              暂无技能优化记录。
            </p>
          ) : null}
          {visible.map((record) => {
            const status = evolutionRecordStatus(record, stateOf(record));
            const unread = evolutionRecordUnread(record);
            const isSelected = record.id === selectedId;
            const summary = rowSummary(record);
            const runLabel = sourceRunLabel(record);
            return (
              <button
                key={record.id}
                type="button"
                data-evolution-record={record.id}
                data-evolution-record-kind={record.kind}
                data-evolution-record-status={status}
                aria-current={isSelected ? 'true' : undefined}
                onClick={() => selectRecord(record)}
                className={`flex w-full items-start gap-2.5 px-4 py-2.5 text-left transition-colors ${
                  isSelected
                    ? 'border-l-2 border-accent-solid bg-accent-soft/35'
                    : unread
                      ? 'border-l-2 border-accent-solid/50 bg-accent-soft/25 hover:bg-accent-soft/40'
                      : 'hover:bg-surface-sunken/60'
                }`}
              >
                <span
                  data-evolution-unread-dot={unread ? 'true' : 'false'}
                  title={unread ? '未读' : undefined}
                  className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${
                    unread ? 'bg-accent-solid' : 'bg-transparent'
                  }`}
                />
                <span className="min-w-0 flex-1">
                  <span className="mb-0.5 flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 truncate">
                      <span className="truncate font-title-md text-title-md text-text-primary">
                        {nodeLabel(record.nodeId)}
                      </span>
                      {runLabel === null ? null : (
                        <span className="shrink-0 whitespace-nowrap font-mono-sm text-mono-sm text-text-secondary">
                          · {runLabel}
                        </span>
                      )}
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <StatusBadge status={status} />
                      <span className="whitespace-nowrap font-body-sm text-body-sm text-text-secondary">
                        {formatEvolutionTime(record.createdAt)}
                      </span>
                    </span>
                  </span>
                  <span
                    data-evolution-record-summary="true"
                    title={summary}
                    className="block truncate font-body-sm text-body-sm text-text-secondary"
                  >
                    {summary}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col bg-surface">
        {selected === null ? (
          <p className="px-4 py-4 font-body-sm text-body-sm text-text-muted">
            选择一条记录查看改动对比。
          </p>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 py-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-title-md text-title-md text-text-primary">
                  {nodeLabel(selected.nodeId)}
                </span>
                {selectedStatus === null ? null : <StatusBadge status={selectedStatus} />}
              </div>
              {sourceRunLabel(selected) === null ? null : (
                <span className="whitespace-nowrap font-mono-sm text-mono-sm text-text-secondary">
                  {sourceRunLabel(selected)}
                </span>
              )}
            </div>
            <p
              data-evolution-detail-summary="true"
              className="mb-2 break-words font-body-sm text-body-sm leading-snug text-text-primary"
            >
              {rowSummary(selected)}
            </p>
            {selected.kind === 'attempt' ? (
              <div data-evolution-attempt-detail="true" className="space-y-2">
                {interruption === undefined ? null : (
                  <p
                    data-evolution-interrupted="true"
                    className="rounded-lg border border-border bg-surface-sunken/60 px-2 py-1.5 font-body-sm text-body-sm text-text-secondary"
                  >
                    上次优化已中断（{formatEvolutionTime(interruption.acquiredAt)}）
                  </p>
                )}
                <p className="font-body-sm text-body-sm text-text-secondary">
                  {attemptMeta(selected).join(' · ')}
                </p>
                {selected.gateStatus === undefined ? null : (
                  <p
                    data-evolution-gate-status={selected.gateStatus}
                    className="font-body-sm text-body-sm text-text-secondary"
                  >
                    自测门禁：{formatGateStatus(selected.gateStatus)}
                  </p>
                )}
                <p className="font-body-sm text-body-sm text-text-muted">
                  优化尝试为只读记录，可在步骤抽屉中查看当前技能配置。
                </p>
              </div>
            ) : (
              <SkillPackageDiffView
                before={selected.previousVariant}
                after={selected.proposedVariant}
                diff={selected.skillPackageDiff}
                baseVariant={selected.baseVariant}
              />
            )}
          </div>
        )}

        {actionError === null ? null : (
          <p
            role="alert"
            data-evolution-drawer-error="true"
            className="mx-4 mb-2 rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
          >
            {actionError}
          </p>
        )}

        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-t border-border bg-surface-sunken/40 px-4">
          {selected === null ? (
            <span className="font-body-sm text-body-sm text-text-muted">无选中记录</span>
          ) : selected.kind === 'attempt' ? (
            <span data-evolution-readonly="true" className="font-body-sm text-body-sm text-text-muted">
              该记录为只读，无可用操作
            </span>
          ) : selectedStatus === 'applied' ? (
            <>
              <span className="min-w-0 truncate font-body-sm text-body-sm text-text-secondary">
                {props.readOnly === true
                  ? '历史回看为只读，无法修改草稿'
                  : '单节点回退不影响工作流其他步骤'}
              </span>
              <button
                type="button"
                data-evolution-action="restore"
                disabled={busy !== null || props.readOnly === true}
                title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
                onClick={() => void run('restore', () => props.onRestore(selected.nodeId))}
                className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md font-medium text-text-primary transition-all duration-150 hover:border-danger hover:bg-danger-soft/40 active:scale-95 disabled:opacity-40"
              >
                <Icon name="undo" size={16} />
                <span>{busy === 'restore' ? '恢复中…' : '一键恢复上一版'}</span>
              </button>
            </>
          ) : selectedStatus === 'pending' ? (
            <>
              <span className="min-w-0 truncate font-body-sm text-body-sm text-text-secondary">
                {props.readOnly === true
                  ? '历史回看为只读，无法修改草稿'
                  : '尚未生效，请核对后决定'}
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  data-evolution-action="reject"
                  disabled={busy !== null || props.readOnly === true}
                  title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
                  onClick={() => void run('reject', () => props.onReject(selected.id))}
                  className="flex h-8 items-center justify-center rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
                >
                  {busy === 'reject' ? '忽略中…' : '忽略'}
                </button>
                <button
                  type="button"
                  data-evolution-action="accept"
                  disabled={busy !== null || props.readOnly === true}
                  title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
                  onClick={() => void run('accept', () => props.onAccept(selected.id))}
                  className="flex h-8 items-center justify-center rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
                >
                  {busy === 'accept' ? '采纳中…' : '采纳'}
                </button>
              </div>
            </>
          ) : (
            <span data-evolution-readonly="true" className="font-body-sm text-body-sm text-text-muted">
              该记录为只读，无可用操作
            </span>
          )}
        </div>
      </div>
    </aside>
  );
}