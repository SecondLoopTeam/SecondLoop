import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  SkillEvolutionNodeState,
  SkillEvolutionRecordView,
  SkillVersionEvent,
  SkillVersionOrigin,
  SkillVersionStatus,
  SkillVersionView,
} from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { SkillPackageDiffView, VersionOriginBadge } from './SkillEvolutionPanel.js';
import {
  EVOLUTION_STATUS_LABEL,
  EVOLUTION_STATUS_TONE,
  SKILL_VERSION_EVENT_LABEL,
  SKILL_VERSION_ORIGIN_FILTER_LABEL,
  SKILL_VERSION_ROLLBACK_ACTOR_LABEL,
  SKILL_VERSION_STATUS_LABEL,
  SKILL_VERSION_STATUS_TONE,
  evolutionAttemptInterrupted,
  evolutionExpiredReason,
  evolutionRecordStatus,
  evolutionRecordSummary,
  evolutionRecordUnread,
  formatSkillVersionLabel,
  skillVersionMatchesOriginFilter,
  skillVersionRollbackActor,
} from '../lib/evolution-status.js';
import type { SkillVersionOriginFilter } from '../lib/evolution-status.js';
import {
  SKILL_VERSION_CONFLICT_MESSAGE,
  isSkillVersionConflict,
} from '../api.js';
import {
  extractVersionScoreMetrics,
  formatScoreDuration,
  formatScorePercent,
} from './SkillVersionScoreTable.js';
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

export type EvolutionFilter = 'all' | 'unread' | 'pending' | 'history' | 'versions';

/** The drawer's filter pills, exactly as the design labels them (add4:377-380). */
const FILTER_LABEL: Record<EvolutionFilter, string> = {
  all: '全部',
  unread: '未读',
  pending: '待确认',
  history: '已忽略·已过期',
  versions: '版本',
};

const FILTERS: readonly EvolutionFilter[] = ['all', 'unread', 'pending', 'history', 'versions'];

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
  /** Initial filter (the rollback toast opens straight onto the version timeline). */
  initialFilter?: EvolutionFilter;
  /** All records of a run to focus on open (from the run-history tag). */
  focusRunId?: string | null;
  onMarkAllRead(): Promise<void> | void;
  onMarkRecordRead?(recordId: string): Promise<void> | void;
  onAccept(proposalId: string): Promise<void> | void;
  onReject(proposalId: string): Promise<void> | void;
  onRestore(nodeId: string): Promise<void> | void;
  /* Issue 110: immutable version timeline view and its action bar. */
  versions?: readonly SkillVersionView[];
  versionEvents?: readonly SkillVersionEvent[];
  /** Explicit unread ids; omitted falls back to the first `unreadCount` rows. */
  versionUnreadIds?: readonly string[];
  onStartTrial?(nodeId: string, versionId: string): Promise<void> | void;
  onPromoteVersion?(nodeId: string, versionId: string): Promise<void> | void;
  onRetireVersion?(nodeId: string, versionId: string): Promise<void> | void;
  onRollbackVersion?(nodeId: string, versionId: string): Promise<void> | void;
  /** Re-read versions/trials after a 409 pointer conflict. */
  onRefreshVersions?(nodeId: string): Promise<void> | void;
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

type ActionKind = 'accept' | 'reject' | 'restore' | 'read' | 'trial' | 'promote' | 'retire' | 'rollback' | 'versionRefresh';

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
  if (filter === 'versions') return false;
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

type VersionRow = {
  key: string;
  nodeId: string;
  label: string;
  status: SkillVersionStatus;
  /** Issue #147: the source origin for the badge + filter (absent on legacy event rows). */
  origin?: SkillVersionOrigin;
  version?: SkillVersionView;
  event?: SkillVersionEvent;
  actor?: 'auto' | 'manual';
  summary: string;
  createdAt: string;
  unread: boolean;
};

function eventReason(event: SkillVersionEvent | undefined): string | undefined {
  const detail = event?.detail;
  if (typeof detail !== 'object' || detail === null) return undefined;
  for (const key of ['reason', 'reasonMessage', 'message', 'summary', 'reasonCode']) {
    const value = detail[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

function versionStatusFromEvent(event: SkillVersionEvent): SkillVersionStatus {
  switch (event.kind) {
    case 'rolled_back':
      return 'rolled_back';
    case 'retired':
      return 'retired';
    case 'promoted':
      return 'active';
    case 'canary_started':
      return 'canary';
    case 'trial_started':
    case 'trial_passed':
    case 'trial_failed':
    case 'degraded':
      return 'candidate';
    default:
      return 'candidate';
  }
}

function VersionRowBadge(props: { status: SkillVersionStatus }) {
  return (
    <span
      data-evolution-version-status-badge={props.status}
      className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 font-label-sm text-label-sm font-medium ${SKILL_VERSION_STATUS_TONE[props.status]}`}
    >
      {SKILL_VERSION_STATUS_LABEL[props.status]}
    </span>
  );
}

export function SkillEvolutionRecordsDrawer(props: SkillEvolutionRecordsDrawerProps) {
  const { records, nodeLabel } = props;
  const [filter, setFilter] = useState<EvolutionFilter>(props.initialFilter ?? 'all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedVersionKey, setSelectedVersionKey] = useState<string | null>(null);
  const [busy, setBusy] = useState<ActionKind | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [versionActionConflict, setVersionActionConflict] = useState(false);

  useEffect(() => {
    setFilter(props.initialFilter ?? 'all');
  }, [props.initialFilter]);

  // P2-4: reset the source filter when the drawer's open target changes, so a reused instance
  // never shows an empty list because of a leftover filter from another node/run.
  useEffect(() => {
    setVersionOriginFilter('all');
  }, [props.focusRecordId, props.focusRunId, props.initialFilter]);

  const stateOf = (record: SkillEvolutionRecordView): SkillEvolutionNodeState | undefined =>
    props.nodeStates?.[record.nodeId];

  const sorted = useMemo(
    () =>
      [...records]
        // Issue #147 B: the automatic-evolution surface never shows a non-auto proposal. The
        // backend already isolates, but this keeps a stray `step_fix` row from ever appearing.
        .filter((record) => record.kind !== 'proposal' || record.origin === 'auto_evolution')
        .sort(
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

  const versionTimeline = useMemo<VersionRow[]>(() => {
    const versions = props.versions ?? [];
    const events = props.versionEvents ?? [];
    const rows: VersionRow[] = [];
    if (versions.length > 0) {
      const sortedVersions = [...versions].sort(
        (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
      );
      for (const version of sortedVersions) {
        const matchingEvents = events
          .filter(
            (event) =>
              event.versionId === version.id ||
              (event.kind === 'rolled_back' && event.baselineVersionId === version.id),
          )
          .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
        const latestEvent = matchingEvents[0];
        // P2-1: the actor belongs to this version row (`rollbackActor`), never to a node-level
        // lastRollback event; an old manual rollback must not inherit a newer auto rollback.
        const explicitActor = skillVersionRollbackActor(version);
        const eventActor =
          latestEvent?.kind === 'rolled_back' && latestEvent.versionId === version.id
            ? latestEvent.actor
            : undefined;
        const actor = explicitActor ?? eventActor;
        const summary =
          version.summary?.trim() !== undefined && version.summary?.trim() !== ''
            ? (version.summary?.trim() as string)
            : eventReason(latestEvent) ??
              (latestEvent === undefined
                ? SKILL_VERSION_STATUS_LABEL[version.status]
                : SKILL_VERSION_EVENT_LABEL[latestEvent.kind]);
        rows.push({
          key: version.id,
          nodeId: version.nodeId,
          label: formatSkillVersionLabel(version),
          status: version.status,
          origin: version.origin,
          version,
          ...(latestEvent === undefined ? {} : { event: latestEvent }),
          ...(actor === undefined ? {} : { actor }),
          summary,
          createdAt: version.createdAt,
          unread: false,
        });
      }
    } else {
      const sortedEvents = [...events].sort(
        (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
      );
      for (const event of sortedEvents) {
        const actor = event.kind === 'rolled_back' ? (event.actor ?? 'auto') : undefined;
        rows.push({
          key: event.id,
          nodeId: event.nodeId,
          label: event.versionId === undefined ? '版本事件' : formatSkillVersionLabel({ id: event.versionId }),
          status: versionStatusFromEvent(event),
          event,
          ...(actor === undefined ? {} : { actor }),
          summary:
            eventReason(event) ??
            SKILL_VERSION_EVENT_LABEL[event.kind],
          createdAt: event.createdAt,
          unread: false,
        });
      }
    }
    const explicit = props.versionUnreadIds;
    if (explicit !== undefined) {
      const unreadSet = new Set(explicit);
      for (const row of rows) row.unread = unreadSet.has(row.key) || unreadSet.has(row.nodeId);
    } else if (props.unreadCount > 0) {
      for (const row of rows.slice(0, Math.min(props.unreadCount, rows.length))) row.unread = true;
    }
    return rows;
  }, [props.unreadCount, props.versionEvents, props.versionUnreadIds, props.versions]);

  // Issue #147: source filter for the version timeline (events rows have no origin → always kept).
  const [versionOriginFilter, setVersionOriginFilter] = useState<SkillVersionOriginFilter>('all');
  const filteredVersionTimeline = useMemo(
    () =>
      versionTimeline.filter((row) =>
        row.origin === undefined ? true : skillVersionMatchesOriginFilter(row.origin, versionOriginFilter),
      ),
    [versionTimeline, versionOriginFilter],
  );
  // The active version the diff is compared against ("该历史版本 vs 当前正式生效版本").
  const activeVersionForDiff = useMemo(
    () => (props.versions ?? []).find((version) => version.status === 'active'),
    [props.versions],
  );

  const selectedVersionRow = useMemo(
    () =>
      filteredVersionTimeline.find((row) => row.key === selectedVersionKey) ??
      filteredVersionTimeline[0] ??
      null,
    [selectedVersionKey, filteredVersionTimeline],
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
    setVersionActionConflict(false);
    try {
      await action();
    } catch (cause) {
      if (isSkillVersionConflict(cause)) {
        setVersionActionConflict(true);
      } else {
        setActionError(cause instanceof Error ? cause.message : String(cause));
      }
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
      className="z-20 flex h-full w-[520px] max-w-[92vw] shrink-0 flex-col border-l border-border bg-surface-raised modal-shadow"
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
          {props.loading !== true && filter === 'versions' && filteredVersionTimeline.length === 0 ? (
            <p
              data-evolution-versions-empty="true"
              className="px-4 py-3 font-body-sm text-body-sm text-text-secondary"
            >
              暂无技能版本记录。
            </p>
          ) : null}
          {props.loading !== true && filter !== 'versions' && visible.length === 0 ? (
            <p data-evolution-records-empty="true" className="px-4 py-3 font-body-sm text-body-sm text-text-muted">
              暂无技能优化记录。
            </p>
          ) : null}
          {filter === 'versions' ? (
            <>
              <div
                role="tablist"
                aria-label="版本来源筛选"
                data-version-origin-filter-group="true"
                className="flex flex-wrap items-center gap-1.5 border-b border-border/60 bg-surface-sunken/20 px-4 py-2"
              >
                {(['all', 'human', 'auto'] as SkillVersionOriginFilter[]).map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="tab"
                    aria-selected={versionOriginFilter === option}
                    data-version-origin-filter={option}
                    onClick={() => setVersionOriginFilter(option)}
                    className={
                      versionOriginFilter === option
                        ? 'rounded-full bg-accent-solid px-2.5 py-1 font-label-sm text-label-sm font-medium text-white'
                        : 'rounded-full border border-border bg-surface px-2.5 py-1 font-label-sm text-label-sm text-text-secondary transition-colors hover:bg-surface-sunken'
                    }
                  >
                    {SKILL_VERSION_ORIGIN_FILTER_LABEL[option]}
                  </button>
                ))}
              </div>
            {(props.versions ?? []).length >= 50 ? (
              <p
                data-version-limit-hint="true"
                className="mx-4 mt-2 flex items-center gap-1 rounded-lg bg-surface-sunken px-2.5 py-1.5 font-body-sm text-body-sm text-text-secondary"
              >
                <Icon name="info" size={14} className="shrink-0" />
                当前最多显示最近 50 条版本记录
              </p>
            ) : null}
            <div data-evolution-version-timeline="true" className="relative px-2 py-1">
              <div className="pointer-events-none absolute bottom-3 left-[19px] top-3 w-px bg-border" />
              {filteredVersionTimeline.map((row) => {
                const isSelected = selectedVersionRow?.key === row.key;
                const rollback = row.status === 'rolled_back' || row.actor !== undefined;
                return (
                  <button
                    key={row.key}
                    type="button"
                    data-evolution-version-row={row.key}
                    data-version-status={row.status}
                    data-version-actor={row.actor}
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => {
                      setSelectedVersionKey(row.key);
                      setActionError(null);
                    }}
                    className={`relative flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors ${
                      isSelected
                        ? 'border-accent-solid/60 border-l-2 border-l-accent-solid bg-accent-soft/25'
                        : 'border-transparent hover:bg-surface-sunken/60'
                    }`}
                  >
                    <span
                      data-version-unread-dot={row.unread ? 'true' : 'false'}
                      title={row.unread ? '未读' : undefined}
                      className={`relative z-10 mt-1.5 h-2 w-2 shrink-0 rounded-full ring-2 ring-surface-raised ${
                        row.unread ? 'bg-accent-solid' : 'bg-border'
                      }`}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="mb-0.5 flex flex-wrap items-center justify-between gap-1.5">
                        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="truncate font-title-md text-title-md text-text-primary">
                            {nodeLabel(row.nodeId)} · {row.label}
                          </span>
                          <VersionRowBadge status={row.status} />
                          {row.origin === undefined ? null : (
                            <VersionOriginBadge origin={row.origin} />
                          )}
                          {row.actor === 'auto' ? (
                            <span
                              data-version-rollback-actor="auto"
                              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-danger/40 bg-surface-raised px-1.5 py-0.5 font-mono-sm text-mono-sm text-danger-ink"
                            >
                              <Icon name="verified_user" size={12} />
                              {SKILL_VERSION_ROLLBACK_ACTOR_LABEL.auto}
                            </span>
                          ) : row.actor === 'manual' ? (
                            <span
                              data-version-rollback-actor="manual"
                              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-warning-soft px-1.5 py-0.5 font-mono-sm text-mono-sm text-warning-ink"
                            >
                              <Icon name="undo" size={12} />
                              {SKILL_VERSION_ROLLBACK_ACTOR_LABEL.manual}
                            </span>
                          ) : null}
                        </span>
                        <span className="shrink-0 whitespace-nowrap font-mono-sm text-mono-sm text-text-secondary">
                          {formatEvolutionTime(row.createdAt)}
                        </span>
                      </span>
                      <span className="block break-words font-body-sm text-body-sm text-text-secondary">
                        {row.summary}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
            </>
          ) : null}
          {filter === 'versions' ? null : visible.map((record) => {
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
        {filter === 'versions' ? (
          selectedVersionRow === null ? (
            <p className="px-4 py-4 font-body-sm text-body-sm text-text-secondary">
              选择一个版本查看详情。
            </p>
          ) : (
            <div
              data-evolution-version-detail="true"
              className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="truncate font-title-md text-title-md text-text-primary">
                    {nodeLabel(selectedVersionRow.nodeId)} · {selectedVersionRow.label}
                  </span>
                  <VersionRowBadge status={selectedVersionRow.status} />
                  {selectedVersionRow.origin === undefined ? null : (
                    <VersionOriginBadge origin={selectedVersionRow.origin} />
                  )}
                  {selectedVersionRow.actor === 'auto' ? (
                    <span className="rounded border border-danger/40 px-1.5 py-0.5 font-mono-sm text-mono-sm text-danger-ink">
                      {SKILL_VERSION_ROLLBACK_ACTOR_LABEL.auto}
                    </span>
                  ) : selectedVersionRow.actor === 'manual' ? (
                    <span className="rounded bg-warning-soft px-1.5 py-0.5 font-mono-sm text-mono-sm text-warning-ink">
                      {SKILL_VERSION_ROLLBACK_ACTOR_LABEL.manual}
                    </span>
                  ) : null}
                </div>
                <span className="whitespace-nowrap font-mono-sm text-mono-sm text-text-secondary">
                  {formatEvolutionTime(selectedVersionRow.createdAt)}
                </span>
              </div>
              <div
                data-version-detail-reason="true"
                className={`rounded-lg border p-2.5 font-body-sm text-body-sm leading-relaxed ${
                  selectedVersionRow.status === 'rolled_back'
                    ? 'border-danger/25 bg-danger-soft/50 text-danger-ink'
                    : 'border-border bg-surface-sunken text-text-secondary'
                }`}
              >
                {selectedVersionRow.status === 'rolled_back'
                  ? `退化触发原因：${
                      eventReason(selectedVersionRow.event) ?? selectedVersionRow.summary
                    }`
                  : selectedVersionRow.summary}
              </div>
              {(() => {
                const version = selectedVersionRow.version;
                if (version === undefined) return null;
                const metrics = extractVersionScoreMetrics(version);
                if (metrics === undefined) return null;
                return (
                  <div
                    data-version-detail-stats="true"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-surface-sunken/60 px-3 py-1.5 font-mono-sm text-mono-sm text-text-secondary"
                  >
                    <span className="font-medium text-text-primary">
                      基线 vs {selectedVersionRow.label}
                    </span>
                    <span>
                      成功率 {formatScorePercent(metrics.successRate)} · 平均耗时{' '}
                      {formatScoreDuration(metrics.avgDurationMs)} · 样本{' '}
                      {String(metrics.sampleCount)} 次
                    </span>
                  </div>
                );
              })()}
              {selectedVersionRow.version?.variant?.skillMarkdown !== undefined &&
              selectedVersionRow.version.variant.skillMarkdown.trim() !== '' ? (
                <div className="overflow-hidden rounded-lg border border-border">
                  <div className="flex items-center justify-between border-b border-border bg-surface-sunken px-2 py-1 font-mono-sm text-mono-sm">
                    <span className="font-medium text-text-primary">SKILL.md</span>
                    <span className="text-text-secondary">版本快照</span>
                  </div>
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words bg-surface-raised p-2 font-mono-sm text-mono-sm leading-relaxed text-text-primary">
                    {selectedVersionRow.version.variant.skillMarkdown}
                  </pre>
                </div>
              ) : null}
              {selectedVersionRow.version === undefined || selectedVersionRow.status === 'active' ? null : (
                <div
                  data-version-diff="true"
                  className="flex min-h-0 flex-col gap-1 rounded-lg border border-border bg-surface p-2"
                >
                  <div className="flex items-center justify-between font-label-sm text-label-sm text-text-secondary">
                    <span>与当前生效版本的内容对比</span>
                    <span className="font-mono-sm">
                      {selectedVersionRow.label} →{' '}
                      {activeVersionForDiff === undefined
                        ? '当前暂无正式生效版本'
                        : formatSkillVersionLabel(activeVersionForDiff)}
                    </span>
                  </div>
                  {activeVersionForDiff === undefined ? (
                    <p
                      data-version-diff-no-active="true"
                      className="break-words rounded bg-surface-sunken px-2 py-1 font-label-sm text-label-sm text-text-secondary"
                    >
                      当前暂无正式生效版本，下方仅展示该历史版本自身内容
                    </p>
                  ) : null}
                  <SkillPackageDiffView
                    before={selectedVersionRow.version.variant}
                    after={activeVersionForDiff?.variant}
                  />
                </div>
              )}
            </div>
          )
        ) : selected === null ? (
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
            {selected.kind === 'proposal' && evolutionExpiredReason(selected) !== null ? (
              <p
                data-evolution-expired-reason="true"
                className="mb-2 rounded-lg bg-surface-sunken px-2 py-1.5 font-body-sm text-body-sm text-text-secondary"
              >
                {evolutionExpiredReason(selected)}
              </p>
            ) : null}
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

        {versionActionConflict ? (
          <div
            data-evolution-version-conflict="true"
            role="alert"
            className="mx-4 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-danger-soft px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Icon name="error" size={15} className="shrink-0" />
              <span className="break-words">{SKILL_VERSION_CONFLICT_MESSAGE}</span>
            </span>
            <button
              type="button"
              data-version-action="refresh"
              disabled={busy !== null || props.onRefreshVersions === undefined}
              onClick={() =>
                void run('versionRefresh', async () => {
                  const nodeId = selectedVersionRow?.nodeId;
                  if (nodeId !== undefined) await props.onRefreshVersions?.(nodeId);
                  setVersionActionConflict(false);
                })
              }
              className="flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              <Icon name="refresh" size={14} />
              {busy === 'versionRefresh' ? '刷新中…' : '刷新状态'}
            </button>
          </div>
        ) : null}

        <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-t border-border bg-surface-sunken/40 px-4">
          {filter === 'versions' ? (
            selectedVersionRow === null ? (
              <span className="font-body-sm text-body-sm text-text-muted">无选中版本</span>
            ) : selectedVersionRow.status === 'active' ? (
              <>
                <span className="min-w-0 truncate font-body-sm text-body-sm text-text-secondary">
                  {props.readOnly === true
                    ? '历史回看为只读，无法修改草稿'
                    : '停用前必须选择回退目标'}
                </span>
                <button
                  type="button"
                  data-version-action="retire"
                  disabled={busy !== null || props.readOnly === true || props.onRetireVersion === undefined}
                  title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
                  onClick={() =>
                    void run('retire', () => props.onRetireVersion?.(selectedVersionRow.nodeId, selectedVersionRow.key))
                  }
                  className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-danger/40 bg-surface-raised px-3 font-label-md text-label-md font-medium text-danger-ink transition-all hover:bg-danger-soft/40 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                >
                  <Icon name="warning" size={15} />
                  <span>{busy === 'retire' ? '停用中…' : '停用当前生效版本'}</span>
                </button>
              </>
            ) : (selectedVersionRow.status === 'candidate' ||
              selectedVersionRow.status === 'trial' ||
              selectedVersionRow.status === 'canary') &&
              selectedVersionRow.origin === 'auto_evolution' ? (
              <>
                <span className="min-w-0 truncate font-body-sm text-body-sm text-text-secondary">
                  {props.readOnly === true
                    ? '历史回看为只读，无法修改草稿'
                    : '候选版本可发起试跑或直接晋升'}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    data-version-action="start-trial"
                    disabled={
                      busy !== null ||
                      props.readOnly === true ||
                      props.onStartTrial === undefined ||
                      selectedVersionRow.status === 'trial'
                    }
                    title={
                      props.readOnly === true
                        ? '历史回看为只读，无法修改草稿'
                        : selectedVersionRow.status === 'trial'
                          ? '试跑进行中'
                          : undefined
                    }
                    onClick={() =>
                      void run('trial', () =>
                        props.onStartTrial?.(selectedVersionRow.nodeId, selectedVersionRow.key),
                      )
                    }
                    className="flex h-8 items-center justify-center rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary transition-all hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                  >
                    {busy === 'trial' ? '发起中…' : '发起试跑'}
                  </button>
                  <button
                    type="button"
                    data-version-action="promote"
                    disabled={
                      busy !== null ||
                      props.readOnly === true ||
                      props.onPromoteVersion === undefined
                    }
                    title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
                    onClick={() =>
                      void run('promote', () =>
                        props.onPromoteVersion?.(selectedVersionRow.nodeId, selectedVersionRow.key),
                      )
                    }
                    className="flex h-8 items-center justify-center rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-all hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                  >
                    {busy === 'promote' ? '晋升中…' : '晋升生效'}
                  </button>
                </div>
              </>
            ) : (
              <>
                <span className="min-w-0 truncate font-body-sm text-body-sm text-text-secondary">
                  {props.readOnly === true
                    ? '历史回看为只读，无法修改草稿'
                    : selectedVersionRow.origin === 'auto_evolution'
                      ? '历史回滚版本可重新试跑或恢复到此版本'
                      : '人工/AI 修改版本，仅可恢复到此版本'}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {selectedVersionRow.origin === 'auto_evolution' ? (
                  <button
                    type="button"
                    data-version-action="start-trial"
                    disabled={
                      busy !== null ||
                      props.readOnly === true ||
                      props.onStartTrial === undefined
                    }
                    title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
                    onClick={() =>
                      void run('trial', () =>
                        props.onStartTrial?.(selectedVersionRow.nodeId, selectedVersionRow.key),
                      )
                    }
                    className="flex h-8 items-center justify-center rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary transition-all hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                  >
                    {busy === 'trial' ? '发起中…' : '发起试跑'}
                  </button>
                  ) : null}
                  <button
                    type="button"
                    data-version-action="rollback-to"
                    disabled={
                      busy !== null ||
                      props.readOnly === true ||
                      props.onRollbackVersion === undefined
                    }
                    title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
                    onClick={() => {
                      if (props.readOnly === true || props.onRollbackVersion === undefined) return;
                      props.onRollbackVersion(
                        selectedVersionRow.nodeId,
                        selectedVersionRow.key,
                      );
                    }}
                    className="flex h-8 items-center justify-center rounded-lg border border-accent-solid bg-surface-raised px-3 font-label-md text-label-md text-accent-ink transition-all hover:bg-accent-soft/40 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                  >
                    {busy === 'rollback' ? '恢复中…' : '恢复到此版本'}
                  </button>
                </div>
              </>
            )
          ) : selected === null ? (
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
                <span>{busy === 'restore' ? '撤回中…' : '撤回本次自动优化'}</span>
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
                  {busy === 'reject' ? '忽略中…' : '忽略建议'}
                </button>
                <button
                  type="button"
                  data-evolution-action="accept"
                  disabled={busy !== null || props.readOnly === true}
                  title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
                  onClick={() => void run('accept', () => props.onAccept(selected.id))}
                  className="flex h-8 items-center justify-center rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
                >
                  {busy === 'accept' ? '采纳中…' : '采纳自动优化'}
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