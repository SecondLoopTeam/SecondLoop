import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  SkillEvolutionNodeState,
  SkillEvolutionRecordView,
  SkillVersionView,
} from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { SkillPackageDiffView, SkillRuleDiff } from './SkillEvolutionPanel.js';
import type { SkillVersionTrialSafety } from './SkillEvolutionPanel.js';
import {
  EVOLUTION_STATUS_LABEL,
  EVOLUTION_STATUS_TONE,
  evolutionAttemptInterrupted,
  evolutionExpiredReason,
  evolutionRecordStatus,
  evolutionRecordSummary,
  evolutionRecordUnread,
} from '../lib/evolution-status.js';
import type { EvolutionDisplayStatus } from '../lib/evolution-status.js';
import {
  extractVersionScoreMetrics,
  formatScorePercent,
} from './SkillVersionScoreTable.js';

/**
 * The right-hand 「优化建议」 drawer (Issue #153).
 *
 * This surface is a pure to-do inbox: it lists only live, auto-originated pending suggestions
 * (`status === 'pending' && origin === 'auto_evolution'`) with a one-line reason, a clean rule
 * diff, an optional trial comparison, and the two decisions 采纳建议 / 忽略. Settled records
 * (已采纳 / 已忽略 / 已过期) are tucked into a collapsed 「已处理记录」 archive so they never
 * crowd the first screen; running and failed attempts stay out of the archive.
 *
 * It carries no version timeline and no unread mechanics: those live in the step drawer's
 * 修改历史 tab ( {@link StepModifyHistoryPanel} ). Restoring a version is deliberately NOT a
 * write action here — an applied record links to 修改历史 where the operator picks a version.
 */

export interface SkillEvolutionRecordsDrawerProps {
  records: readonly SkillEvolutionRecordView[];
  /** Per-node state, for the interrupted-lease copy on a `running` attempt row. */
  nodeStates?: Readonly<Record<string, SkillEvolutionNodeState>>;
  /** Issue #153: per-node `/versions` detail pages (with stats), for trial candidate lookup. */
  versionsByNode?: Readonly<Record<string, readonly SkillVersionView[]>>;
  /** Resolve a step node id to its display label. */
  nodeLabel(nodeId: string): string;
  /** Resolve a run id to its 1-based ordinal, when the run list already has it. */
  runNumber?(runId: string): number | undefined;
  /** A record to select on open (from a toast or run-history tag). */
  focusRecordId?: string | null;
  /** All records of a run to focus on open (from the run-history tag). */
  focusRunId?: string | null;
  /** Issue #153: a step to focus on open (preserved from canvas/ toast focus). */
  focusNodeId?: string | null;
  onMarkRecordRead?(recordId: string): Promise<void> | void;
  onAccept(proposalId: string): Promise<void> | void;
  onReject(proposalId: string): Promise<void> | void;
  /** Issue #153 P1-4: safe navigation to the step's 修改历史 tab instead of direct restore. */
  onOpenModifyHistory?(nodeId: string): void;
  /** Issue #153 P1-2: on-demand trial comparison for a safely trial-able pending suggestion. */
  onStartTrial?(nodeId: string, versionId: string): Promise<void> | void;
  /** Last fail-closed trial safety verdict for this node/version, if the server provided one. */
  trialSafety?(nodeId: string, versionId: string): SkillVersionTrialSafety | undefined;
  onClose(): void;
  /** History snapshot replay is inspect-only: decision buttons disable with an explanation. */
  readOnly?: boolean;
}

/** Issue #153 P2-3: only settled outcomes enter 「已处理记录」. */
const TERMINAL_STATUSES: ReadonlySet<EvolutionDisplayStatus> = new Set([
  'applied',
  'rejected',
  'superseded',
  'rolled_back',
]);

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** A locale-independent timestamp so tests and both themes render the same string. */
export function formatEvolutionTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${String(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Display the self-test gate result in Chinese instead of the raw server enum. */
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

function recordRunId(record: SkillEvolutionRecordView): string | undefined {
  return record.kind === 'proposal' ? record.sourceRunId : record.runId;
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

/**
 * Issue #153 P1-2: match a pending proposal's own candidate version exactly by
 * `sourceProposalId`. Never fall back to another proposal's version on the same node.
 */
function candidateVersionOf(
  versions: readonly SkillVersionView[] | undefined,
  proposalId: string,
): SkillVersionView | undefined {
  return versions?.find(
    (version) =>
      version.origin === 'auto_evolution' &&
      version.sourceProposalId === proposalId &&
      (version.status === 'candidate' || version.status === 'trial' || version.status === 'canary'),
  );
}

/** Read the server's trial safety verdict from the node state, when present. */
function stateTrialSafety(
  state: SkillEvolutionNodeState | undefined,
): SkillVersionTrialSafety | undefined {
  const safety = state?.trial?.safety;
  if (typeof safety !== 'object' || safety === null) return undefined;
  const record = safety as Record<string, unknown>;
  if (typeof record['eligible'] !== 'boolean') return undefined;
  const rawReasons = record['reasons'];
  const reasons = Array.isArray(rawReasons)
    ? rawReasons.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : undefined;
  return {
    eligible: record['eligible'],
    ...(reasons === undefined || reasons.length === 0 ? {} : { reasons }),
  };
}

export function SkillEvolutionRecordsDrawer(props: SkillEvolutionRecordsDrawerProps) {
  const { records, nodeLabel } = props;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [processedOpen, setProcessedOpen] = useState(false);
  const [busy, setBusy] = useState<'accept' | 'reject' | 'trial' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const stateOf = (record: SkillEvolutionRecordView): SkillEvolutionNodeState | undefined =>
    props.nodeStates?.[record.nodeId];

  const sorted = useMemo(
    () =>
      [...records]
        .filter((record) => record.kind !== 'proposal' || record.origin === 'auto_evolution')
        .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)),
    [records],
  );

  const pending = useMemo(
    () =>
      sorted.filter(
        (record) =>
          record.kind === 'proposal' &&
          evolutionRecordStatus(record, stateOf(record)) === 'pending',
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sorted, props.nodeStates],
  );
  const processed = useMemo(
    () =>
      sorted.filter((record) => {
        if (pending.includes(record)) return false;
        const status = evolutionRecordStatus(record, stateOf(record));
        return TERMINAL_STATUSES.has(status);
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pending, sorted, props.nodeStates],
  );

  const focusKey = `${props.focusNodeId ?? ''}|${props.focusRecordId ?? ''}|${props.focusRunId ?? ''}`;
  const appliedFocusKeyRef = useRef<string | null>(null);

  const markRecordRead = (record: SkillEvolutionRecordView): void => {
    if (evolutionRecordUnread(record) && props.onMarkRecordRead !== undefined) {
      void Promise.resolve(props.onMarkRecordRead(record.id)).catch(() => undefined);
    }
  };

  useEffect(() => {
    const hasFocusRecord =
      props.focusRecordId !== null && props.focusRecordId !== undefined && props.focusRecordId !== '';
    const hasFocusRun =
      props.focusRunId !== null && props.focusRunId !== undefined && props.focusRunId !== '';
    const hasFocusNode =
      props.focusNodeId !== null && props.focusNodeId !== undefined && props.focusNodeId !== '';
    if ((hasFocusRecord || hasFocusRun || hasFocusNode) && appliedFocusKeyRef.current !== focusKey) {
      const match =
        (hasFocusRecord ? records.find((record) => record.id === props.focusRecordId) : undefined) ??
        (hasFocusRun ? sorted.find((record) => recordRunId(record) === props.focusRunId) : undefined) ??
        (hasFocusNode
          ? (pending.find((record) => record.nodeId === props.focusNodeId) ??
            sorted.find((record) => record.nodeId === props.focusNodeId))
          : undefined);
      if (match !== undefined) {
        appliedFocusKeyRef.current = focusKey;
        setSelectedId(match.id);
        if (processed.some((record) => record.id === match.id)) setProcessedOpen(true);
        markRecordRead(match);
        return;
      }
    } else if (!hasFocusRecord && !hasFocusRun && !hasFocusNode) {
      appliedFocusKeyRef.current = focusKey;
    }
    setSelectedId((current) => {
      if (current !== null && records.some((record) => record.id === current)) return current;
      // Issue #153 P2-3: never auto-select an archived record when pending is empty.
      return pending[0]?.id ?? null;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey, records, sorted, pending, processed, props.focusRecordId, props.focusRunId, props.focusNodeId]);

  const selected = useMemo(
    () => records.find((record) => record.id === selectedId) ?? null,
    [records, selectedId],
  );
  const selectedIsProcessed =
    selected !== null && processed.some((record) => record.id === selected.id);
  // Issue #153 P2-3: when the archive is collapsed, its detail must stay hidden; a focused
  // failed attempt is not part of the archive and still renders independently.
  const visibleSelected = selectedIsProcessed && !processedOpen ? null : selected;

  const selectRecord = (record: SkillEvolutionRecordView): void => {
    appliedFocusKeyRef.current = focusKey;
    setSelectedId(record.id);
    setActionError(null);
    markRecordRead(record);
  };

  const run = async (
    kind: 'accept' | 'reject' | 'trial',
    action: () => Promise<void> | void,
  ): Promise<void> => {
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

  const selectedStatus =
    visibleSelected === null ? null : evolutionRecordStatus(visibleSelected, stateOf(visibleSelected));
  const interruption =
    visibleSelected === null
      ? undefined
      : evolutionAttemptInterrupted(stateOf(visibleSelected), visibleSelected);

  const sourceRunLabel = (record: SkillEvolutionRecordView): string | null => {
    const targetRunId = recordRunId(record);
    if (targetRunId === undefined || targetRunId === '') return null;
    const ordinal = props.runNumber?.(targetRunId);
    if (ordinal !== undefined) return `Run #${String(ordinal)}`;
    return `运行 ${targetRunId.slice(0, 8)}`;
  };

  const attemptMeta = (record: Extract<SkillEvolutionRecordView, { kind: 'attempt' }>): string =>
    [
      `第 ${String(record.attempt)} 次尝试`,
      ...(record.durationMs === undefined ? [] : [`耗时 ${(record.durationMs / 1000).toFixed(1)} 秒`]),
    ].join(' · ');

  const renderRow = (record: SkillEvolutionRecordView, inArchive: boolean) => {
    const status = evolutionRecordStatus(record, stateOf(record));
    const isSelected = record.id === selectedId;
    const summary = evolutionRecordSummary(record);
    return (
      <button
        key={record.id}
        type="button"
        data-evolution-record={record.id}
        data-evolution-record-kind={record.kind}
        data-evolution-record-status={status}
        data-evolution-record-archive={inArchive ? 'true' : 'false'}
        aria-current={isSelected ? 'true' : undefined}
        onClick={() => selectRecord(record)}
        className={`flex w-full items-start gap-2.5 px-4 py-2.5 text-left transition-colors ${
          isSelected
            ? 'border-l-2 border-accent-solid bg-accent-soft/35'
            : 'hover:bg-surface-sunken/60'
        }`}
      >
        <span className="min-w-0 flex-1">
          <span className="mb-0.5 flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <span className="truncate font-title-md text-title-md text-text-primary">
                {nodeLabel(record.nodeId)}
              </span>
              {sourceRunLabel(record) === null ? null : (
                <span className="shrink-0 whitespace-nowrap font-mono-sm text-mono-sm text-text-secondary">
                  · {sourceRunLabel(record)}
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
  };

  const renderSelectedDetail = () => {
    if (visibleSelected === null) {
      return (
        <p className="px-4 py-4 font-body-sm text-body-sm text-text-muted">
          {selectedIsProcessed
            ? '展开「已处理记录」选择一条记录查看。'
            : '选择一条建议查看改动对比。'}
        </p>
      );
    }
    const state = stateOf(visibleSelected);
    const versions = props.versionsByNode?.[visibleSelected.nodeId] ?? state?.versions;
    const candidate =
      visibleSelected.kind === 'proposal'
        ? candidateVersionOf(versions, visibleSelected.id)
        : undefined;
    const metrics = candidate === undefined ? undefined : extractVersionScoreMetrics(candidate);
    const showMetrics = metrics !== undefined && metrics.sampleCount > 0;
    const markdownChanged =
      visibleSelected.kind === 'proposal' &&
      (visibleSelected.skillPackageDiff !== undefined
        ? visibleSelected.skillPackageDiff.skillMarkdownChanged
        : (visibleSelected.previousVariant?.skillMarkdown ?? '') !==
          (visibleSelected.proposedVariant?.skillMarkdown ?? ''));
    const changedScriptFiles =
      visibleSelected.kind === 'proposal'
        ? [
            ...(visibleSelected.skillPackageDiff?.scripts.added ?? []),
            ...(visibleSelected.skillPackageDiff?.scripts.updated ?? []),
            ...(visibleSelected.skillPackageDiff?.scripts.removed ?? []),
          ]
        : [];
    const scriptOnly =
      visibleSelected.kind === 'proposal' && !markdownChanged && changedScriptFiles.length > 0;
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-title-md text-title-md text-text-primary">
              {nodeLabel(visibleSelected.nodeId)}
            </span>
            {selectedStatus === null ? null : <StatusBadge status={selectedStatus} />}
          </div>
          {sourceRunLabel(visibleSelected) === null ? null : (
            <span className="whitespace-nowrap font-mono-sm text-mono-sm text-text-secondary">
              {sourceRunLabel(visibleSelected)}
            </span>
          )}
        </div>
        <p
          data-evolution-detail-summary="true"
          className="mb-2 break-words font-body-sm text-body-sm leading-snug text-text-primary"
        >
          {evolutionRecordSummary(visibleSelected)}
        </p>
        {visibleSelected.kind === 'proposal' &&
        evolutionExpiredReason(visibleSelected) !== null ? (
          <p
            data-evolution-expired-reason="true"
            className="mb-2 rounded-lg bg-surface-sunken px-2 py-1.5 font-body-sm text-body-sm text-text-secondary"
          >
            {evolutionExpiredReason(visibleSelected)}
          </p>
        ) : null}
        {visibleSelected.kind === 'attempt' ? (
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
              {attemptMeta(visibleSelected)}
            </p>
            {visibleSelected.gateStatus === undefined ? null : (
              <p
                data-evolution-gate-status={visibleSelected.gateStatus}
                className="font-body-sm text-body-sm text-text-secondary"
              >
                自测门禁：{formatGateStatus(visibleSelected.gateStatus)}
              </p>
            )}
            <p className="font-body-sm text-body-sm text-text-muted">
              优化尝试为只读记录，可在步骤抽屉的「修改历史」查看版本。
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {scriptOnly ? (
              <>
                <p
                  data-skill-script-only-notice="true"
                  className="rounded-lg bg-surface-sunken px-2 py-1.5 font-body-sm text-body-sm text-text-secondary"
                >
                  规则正文没有变化，本次仅修改了脚本文件：
                  {changedScriptFiles.join('、')}
                </p>
                <details
                  data-skill-script-diff-details="true"
                  className="rounded-lg border border-border"
                >
                  <summary className="cursor-pointer bg-surface-sunken px-2 py-1 font-label-sm text-label-sm text-text-secondary">
                    查看脚本差异
                  </summary>
                  <div className="p-2">
                    <SkillPackageDiffView
                      before={visibleSelected.previousVariant}
                      after={visibleSelected.proposedVariant}
                      diff={visibleSelected.skillPackageDiff}
                    />
                  </div>
                </details>
              </>
            ) : (
              <SkillRuleDiff
                before={visibleSelected.previousVariant?.skillMarkdown ?? ''}
                after={visibleSelected.proposedVariant?.skillMarkdown ?? ''}
              />
            )}
            {showMetrics ? (
              <p
                data-evolution-metrics="true"
                className="rounded-lg bg-surface-sunken/60 px-2.5 py-1.5 font-mono-sm text-mono-sm text-text-secondary"
              >
                实测对比：已运行 {String(metrics.sampleCount)} 次
                {metrics.successRate === undefined
                  ? ''
                  : ` · 成功率 ${formatScorePercent(metrics.successRate)}`}
              </p>
            ) : null}
            {!scriptOnly &&
            (visibleSelected.skillPackageDiff === undefined ||
              (!visibleSelected.skillPackageDiff.skillMarkdownChanged &&
                visibleSelected.skillPackageDiff.scripts.added.length === 0 &&
                visibleSelected.skillPackageDiff.scripts.updated.length === 0 &&
                visibleSelected.skillPackageDiff.scripts.removed.length === 0)) ? null : (
              <p className="font-label-sm text-label-sm text-text-muted">
                规则对比已省略配置头与技术行号，仅显示增删规则正文。
              </p>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderActionBar = () => {
    if (visibleSelected === null) {
      return (
        <span className="font-body-sm text-body-sm text-text-muted">
          {selectedIsProcessed ? '已处理记录已收起' : '无选中建议'}
        </span>
      );
    }
    if (visibleSelected.kind === 'attempt') {
      return (
        <span data-evolution-readonly="true" className="font-body-sm text-body-sm text-text-muted">
          该记录为只读，无可用操作
        </span>
      );
    }
    if (selectedStatus === 'pending') {
      const state = stateOf(visibleSelected);
      const versions = props.versionsByNode?.[visibleSelected.nodeId] ?? state?.versions;
      const candidate = candidateVersionOf(versions, visibleSelected.id);
      const safety =
        candidate === undefined
          ? undefined
          : (props.trialSafety?.(visibleSelected.nodeId, candidate.id) ??
            stateTrialSafety(state));
      const trialBlocked = safety !== undefined && safety.eligible === false;
      const blockedTitle =
        trialBlocked === true
          ? (safety?.reasons ?? []).join('；') || '当前条件不支持自动试跑'
          : undefined;
      return (
        <>
          <span className="min-w-0 truncate font-body-sm text-body-sm text-text-secondary">
            {props.readOnly === true ? '历史回看为只读，无法修改草稿' : '尚未生效，请核对后决定'}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {candidate === undefined || props.onStartTrial === undefined ? null : (
              <button
                type="button"
                data-evolution-action="start-trial"
                disabled={busy !== null || props.readOnly === true || trialBlocked}
                title={
                  props.readOnly === true ? '历史回看为只读，无法修改草稿' : blockedTitle
                }
                onClick={() =>
                  void run('trial', () => props.onStartTrial?.(visibleSelected.nodeId, candidate.id))
                }
                className="flex h-8 items-center justify-center rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
              >
                {busy === 'trial' ? '发起中…' : '试跑对比'}
              </button>
            )}
            <button
              type="button"
              data-evolution-action="reject"
              disabled={busy !== null || props.readOnly === true}
              title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
              onClick={() => void run('reject', () => props.onReject(visibleSelected.id))}
              className="flex h-8 items-center justify-center rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40"
            >
              {busy === 'reject' ? '忽略中…' : '忽略'}
            </button>
            <button
              type="button"
              data-evolution-action="accept"
              disabled={busy !== null || props.readOnly === true}
              title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
              onClick={() => void run('accept', () => props.onAccept(visibleSelected.id))}
              className="flex h-8 items-center justify-center rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
            >
              {busy === 'accept' ? '采纳中…' : '采纳建议'}
            </button>
          </div>
        </>
      );
    }
    if (selectedStatus === 'applied') {
      return (
        <>
          <span className="min-w-0 truncate font-body-sm text-body-sm text-text-secondary">
            {props.readOnly === true
              ? '历史回看为只读，无法修改草稿'
              : '需要回退时，请到「修改历史」选择要恢复的版本'}
          </span>
          <button
            type="button"
            data-evolution-action="open-modify-history"
            disabled={props.onOpenModifyHistory === undefined}
            onClick={() => props.onOpenModifyHistory?.(visibleSelected.nodeId)}
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md font-medium text-text-primary transition-all duration-150 hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:opacity-40"
          >
            <Icon name="history" size={16} />
            <span>查看修改历史</span>
          </button>
        </>
      );
    }
    return (
      <span data-evolution-readonly="true" className="font-body-sm text-body-sm text-text-muted">
        该记录为只读，无可用操作
      </span>
    );
  };

  return (
    <aside
      data-skill-evolution-records-drawer="true"
      aria-label="优化建议"
      className="z-20 flex h-full w-[520px] max-w-[92vw] shrink-0 flex-col border-l border-border bg-surface-raised modal-shadow"
    >
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
        <div className="flex items-center gap-2">
          <h2 className="font-headline-sm text-headline-sm font-semibold text-text-primary">
            优化建议
          </h2>
        </div>
        <button
          type="button"
          aria-label="关闭优化建议"
          title="关闭抽屉"
          onClick={props.onClose}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
        >
          <Icon name="close" size={18} />
        </button>
      </header>

      <div className="flex shrink-0 flex-col border-b border-border">
        <div data-evolution-pending-list="true" className="max-h-[240px] divide-y divide-border/50 overflow-y-auto">
          {pending.length === 0 ? (
            <p
              data-evolution-pending-empty="true"
              className="px-4 py-3 font-body-sm text-body-sm text-text-secondary"
            >
              暂无待处理的优化建议。
            </p>
          ) : (
            pending.map((record) => renderRow(record, false))
          )}
        </div>
        {processed.length === 0 ? null : (
          <details
            data-evolution-processed-section="true"
            open={processedOpen}
            onToggle={(event) => setProcessedOpen((event.currentTarget as HTMLDetailsElement).open)}
            className="border-t border-border/60"
          >
            <summary className="cursor-pointer select-none px-4 py-2 font-label-md text-label-md text-text-secondary">
              已处理记录（{String(processed.length)}）
            </summary>
            {processedOpen ? (
              <div className="max-h-[220px] divide-y divide-border/50 overflow-y-auto">
                {processed.map((record) => renderRow(record, true))}
              </div>
            ) : null}
          </details>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col bg-surface">{renderSelectedDetail()}</div>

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
        {renderActionBar()}
      </div>
    </aside>
  );
}
