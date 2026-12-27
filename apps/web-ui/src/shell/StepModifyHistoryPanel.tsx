import { useContext, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import type { SkillVersionRestoreEvent, SkillVersionView } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import {
  SkillPackageDiffView,
  SkillRuleDiff,
  SkillVersionActionsContext,
  VersionOriginBadge,
} from './SkillEvolutionPanel.js';
import type { SkillVersionActions } from './SkillEvolutionPanel.js';
import {
  extractVersionScoreMetrics,
  formatScorePercent,
} from './SkillVersionScoreTable.js';
import { skillVersionSummaryFallback } from '../lib/evolution-status.js';

/**
 * The step drawer's 「修改历史」 tab (Issue #153).
 *
 * It renders one node's stable version timeline in plain operator language: a real ascending
 * version number (`第 N 版`), the human summary as the headline, only `sampleCount > 0` metrics,
 * a single green 「当前使用中」 badge on the live version, and lightweight restore-event rows.
 *
 * Unactivated auto candidates (`candidate` / `trial` / `canary`) never enter this timeline — the
 * backend rejects restoring them and they have not taken effect yet. The live version is pinned
 * to the top so a restore cannot bury it; only stable rows that actually carry a variant package
 * can offer 「恢复到此版本」.
 *
 * Expanding a non-current version shows a clean rule diff (`-`/`+` only, no YAML frontmatter,
 * no `@@` hunk headers) with a two-way toggle — vs the previous visible version (default) or vs
 * the current one — plus a collapsible technical detail that shares the same comparison pair.
 * Both write actions go through {@link ConfirmDialog}.
 */

export interface StepModifyHistoryPanelProps {
  nodeId: string;
  nodeLabel?: string;
  versions?: readonly SkillVersionView[];
  events?: readonly SkillVersionRestoreEvent[];
  totalVersions?: number;
  activeVersion?: SkillVersionView;
  /** Whether the node currently carries a custom variant package (`Boolean(node.skillRef?.variant)`). */
  hasCustomVariant?: boolean;
  readOnly?: boolean;
}

const STABLE_STATUSES: ReadonlySet<SkillVersionView['status']> = new Set([
  'active',
  'retired',
  'rolled_back',
]);

function isStableVersion(version: SkillVersionView): boolean {
  return STABLE_STATUSES.has(version.status);
}

function versionHeading(version: SkillVersionView): string {
  return typeof version.versionNumber === 'number' && Number.isFinite(version.versionNumber)
    ? `第 ${String(version.versionNumber)} 版`
    : '较早版本';
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** A locale-independent timestamp so tests and both themes render the same string. */
export function formatModifyHistoryTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${String(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

type TimelineRow =
  | { kind: 'version'; key: string; createdAt: string; version: SkillVersionView }
  | { kind: 'event'; key: string; createdAt: string; event: SkillVersionRestoreEvent };

type ConfirmState =
  | {
      kind: 'rollback';
      versionId: string;
      label: string;
      submitting: boolean;
      error: string | null;
    }
  | { kind: 'restoreBase'; submitting: boolean; error: string | null };

function eventLabel(event: SkillVersionRestoreEvent): string {
  if (event.kind === 'restored_base') return '恢复为初始默认技能';
  if (typeof event.targetVersionNumber === 'number') {
    return `恢复自第 ${String(event.targetVersionNumber)} 版`;
  }
  return '已恢复到历史版本';
}

export function StepModifyHistoryPanel(props: StepModifyHistoryPanelProps) {
  const actions = useContextActions();
  const rawVersions = useMemo(() => props.versions ?? [], [props.versions]);
  const events = useMemo(() => props.events ?? [], [props.events]);

  // Keep only stable/effective versions, merge by id, and include the live version even when a
  // >50-item page truncated it away.
  const merged = useMemo(() => {
    const byId = new Map<string, SkillVersionView>();
    for (const version of rawVersions) {
      if (!isStableVersion(version)) continue;
      if (!byId.has(version.id)) byId.set(version.id, version);
    }
    if (props.activeVersion !== undefined && !byId.has(props.activeVersion.id)) {
      byId.set(props.activeVersion.id, props.activeVersion);
    }
    return [...byId.values()];
  }, [props.activeVersion, rawVersions]);

  const activeVersion = useMemo(
    () => props.activeVersion ?? merged.find((version) => version.status === 'active'),
    [merged, props.activeVersion],
  );
  const activeResolved = useMemo(
    () =>
      activeVersion === undefined
        ? undefined
        : (merged.find((version) => version.id === activeVersion.id) ?? activeVersion),
    [activeVersion, merged],
  );

  // Ascending stable timeline, used for the real predecessor baseline and for ordinals.
  const chronological = useMemo(
    () =>
      [...merged].sort((left, right) => {
        const leftNumber = left.versionNumber;
        const rightNumber = right.versionNumber;
        if (
          leftNumber !== undefined &&
          rightNumber !== undefined &&
          leftNumber !== rightNumber
        ) {
          return leftNumber - rightNumber;
        }
        const byTime = Date.parse(left.createdAt) - Date.parse(right.createdAt);
        return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
      }),
    [merged],
  );
  const previousById = useMemo(() => {
    const map = new Map<string, SkillVersionView>();
    chronological.forEach((version, index) => {
      if (index > 0) {
        const previous = chronological[index - 1];
        if (previous !== undefined) map.set(version.id, previous);
      }
    });
    return map;
  }, [chronological]);

  // Pin the live version to the very top; everything else (versions + restore events) stays
  // reverse-chronological so a restore never hides the row that is currently in use.
  const rows = useMemo<TimelineRow[]>(() => {
    const list: TimelineRow[] = [];
    const activeId = activeVersion?.id;
    for (const version of merged) {
      if (version.id === activeId) continue;
      list.push({
        kind: 'version',
        key: `version:${version.id}`,
        createdAt: version.createdAt,
        version,
      });
    }
    for (const event of events) {
      list.push({ kind: 'event', key: `event:${event.id}`, createdAt: event.createdAt, event });
    }
    list.sort((left, right) => {
      const byTime = Date.parse(right.createdAt) - Date.parse(left.createdAt);
      if (byTime !== 0) return byTime;
      // Same instant: a version row reads before its restore-event row.
      if (left.kind !== right.kind) return left.kind === 'version' ? -1 : 1;
      return left.key.localeCompare(right.key);
    });
    const activeRow =
      activeId === undefined ? undefined : merged.find((version) => version.id === activeId);
    if (activeRow !== undefined) {
      list.unshift({
        kind: 'version',
        key: `version:${activeRow.id}`,
        createdAt: activeRow.createdAt,
        version: activeRow,
      });
    }
    return list;
  }, [activeVersion, events, merged]);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [diffMode, setDiffMode] = useState<'previous' | 'active'>('previous');
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const busyRef = useRef(false);

  const defaultExpanded = activeVersion?.id ?? chronological[chronological.length - 1]?.id ?? null;

  const showRestoreBase =
    props.hasCustomVariant === true &&
    activeVersion !== undefined &&
    props.readOnly !== true &&
    actions?.onRestoreBase !== undefined;

  // Truncation is judged against the raw server page length (before candidate filtering).
  const rawPageLength = rawVersions.length;
  const totalHint =
    props.totalVersions !== undefined && props.totalVersions > rawPageLength
      ? `共 ${String(props.totalVersions)} 个版本，这里显示最近 ${String(rawPageLength)} 个`
      : null;

  const confirmRollback = (version: SkillVersionView): void => {
    setConfirm({
      kind: 'rollback',
      versionId: version.id,
      label: versionHeading(version),
      submitting: false,
      error: null,
    });
  };

  const runConfirm = async (): Promise<void> => {
    const current = confirm;
    if (current === null || busyRef.current) return;
    busyRef.current = true;
    setConfirm((state) => (state === null ? state : { ...state, submitting: true, error: null }));
    try {
      if (current.kind === 'rollback') {
        await actions?.onRollbackVersion?.(props.nodeId, current.versionId);
      } else if (activeVersion !== undefined) {
        await actions?.onRestoreBase?.(props.nodeId, activeVersion.id);
      }
      setConfirm(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setConfirm((state) =>
        state === null ? state : { ...state, submitting: false, error: message },
      );
    } finally {
      busyRef.current = false;
    }
  };

  if (merged.length === 0 && events.length === 0) {
    return (
      <div data-step-modify-history="true" className="space-y-space-md">
        <p data-modify-history-empty="true" className="font-body-sm text-body-sm text-text-secondary">
          这一步还没有修改历史。
        </p>
      </div>
    );
  }

  const renderVersionDetail = (version: SkillVersionView): JSX.Element => {
    const isActive = activeVersion?.id === version.id;
    const previous = previousById.get(version.id);
    const showDiffToggle = !isActive;
    const effectiveMode: 'previous' | 'active' = isActive ? 'previous' : diffMode;
    const beforeVersion = effectiveMode === 'active' ? version : previous;
    const afterVersion = effectiveMode === 'active' ? activeResolved : version;
    const beforeMarkdown = beforeVersion?.variant?.skillMarkdown ?? '';
    const afterMarkdown = afterVersion?.variant?.skillMarkdown ?? '';
    const hasBaseline =
      effectiveMode === 'active'
        ? activeResolved !== undefined && activeResolved.id !== version.id
        : previous !== undefined;
    const noBaselineText =
      effectiveMode === 'active'
        ? '当前暂无正式生效版本，无法对比。'
        : version.versionNumber === 1
          ? '这是初始版本，没有更早的版本可对比。'
          : '更早的版本尚未加载，无法对比上一版。';

    return (
      <div
        data-version-detail={version.id}
        className="mt-2 space-y-2 rounded-lg border border-border bg-surface p-2"
      >
        {showDiffToggle ? (
          <div
            role="tablist"
            aria-label="对比方式"
            className="flex flex-wrap items-center gap-1.5"
          >
            <button
              type="button"
              role="tab"
              data-diff-mode="previous"
              aria-selected={diffMode === 'previous'}
              onClick={() => setDiffMode('previous')}
              className={
                diffMode === 'previous'
                  ? 'rounded-full bg-accent-solid px-2.5 py-1 font-label-sm text-label-sm font-medium text-white'
                  : 'rounded-full border border-border bg-surface px-2.5 py-1 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken'
              }
            >
              那次改了什么（对比上一版）
            </button>
            <button
              type="button"
              role="tab"
              data-diff-mode="active"
              aria-selected={diffMode === 'active'}
              onClick={() => setDiffMode('active')}
              className={
                diffMode === 'active'
                  ? 'rounded-full bg-accent-solid px-2.5 py-1 font-label-sm text-label-sm font-medium text-white'
                  : 'rounded-full border border-border bg-surface px-2.5 py-1 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken'
              }
            >
              和现在差在哪（对比当前版）
            </button>
          </div>
        ) : (
          <p className="font-label-sm text-label-sm text-success-ink">这是当前使用中的版本</p>
        )}
        {!hasBaseline ? (
          <p
            data-clean-rule-diff="no-baseline"
            className="rounded-lg bg-surface-sunken px-2 py-1.5 font-body-sm text-body-sm text-text-secondary"
          >
            {noBaselineText}
          </p>
        ) : (
          <SkillRuleDiff before={beforeMarkdown} after={afterMarkdown} />
        )}
        <details data-version-technical="true" className="rounded-lg border border-border">
          <summary className="cursor-pointer bg-surface-sunken px-2 py-1 font-label-sm text-label-sm text-text-secondary">
            查看完整原文 / 技术详情
          </summary>
          <div className="space-y-2 p-2">
            {version.variant?.skillMarkdown === undefined ? null : (
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-surface-raised p-2 font-mono-sm text-mono-sm leading-relaxed text-text-primary">
                {version.variant.skillMarkdown}
              </pre>
            )}
            {hasBaseline &&
            beforeVersion?.variant !== undefined &&
            afterVersion?.variant !== undefined ? (
              <SkillPackageDiffView
                before={beforeVersion.variant}
                after={afterVersion.variant}
              />
            ) : null}
          </div>
        </details>
        {!isActive &&
        isStableVersion(version) &&
        version.variant !== undefined &&
        actions?.onRollbackVersion !== undefined ? (
          <div className="flex justify-end">
            <button
              type="button"
              data-version-action="rollback"
              disabled={props.readOnly === true}
              title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
              onClick={() => confirmRollback(version)}
              className="flex h-8 items-center justify-center rounded-lg border border-accent-solid bg-surface-raised px-3 font-label-md text-label-md text-accent-ink transition-all hover:bg-accent-soft/40 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              恢复到此版本
            </button>
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div data-step-modify-history="true" className="space-y-space-md">
      {totalHint === null ? null : (
        <p
          data-modify-history-total-hint="true"
          className="flex items-center gap-1 rounded-lg bg-surface-sunken px-2.5 py-1.5 font-body-sm text-body-sm text-text-secondary"
        >
          <Icon name="info" size={14} className="shrink-0" />
          {totalHint}
        </p>
      )}
      <div data-modify-history-timeline="true" className="space-y-1.5">
        {rows.map((row) => {
          if (row.kind === 'event') {
            return (
              <div
                key={row.key}
                data-version-event={row.event.kind}
                className="flex items-center gap-2 rounded-lg bg-surface-sunken/50 px-2.5 py-1.5 font-body-sm text-body-sm text-text-secondary"
              >
                <Icon name="history" size={14} className="shrink-0" />
                <span className="min-w-0 flex-1 break-words">
                  {eventLabel(row.event)} · {formatModifyHistoryTime(row.event.createdAt)}
                </span>
              </div>
            );
          }
          const { version } = row;
          const isActive = activeVersion?.id === version.id;
          const expanded = expandedId === version.id;
          const summary = version.summary?.trim() ?? '';
          const metrics = extractVersionScoreMetrics(version);
          const showMetrics = metrics !== undefined && metrics.sampleCount > 0;
          return (
            <div
              key={row.key}
              data-version-row={version.id}
              data-version-ordinal={
                version.versionNumber === undefined ? undefined : String(version.versionNumber)
              }
              data-version-active={isActive ? 'true' : 'false'}
              className={`rounded-lg border px-2.5 py-2 transition-colors ${
                isActive ? 'border-success/40 bg-success-soft/25' : 'border-border bg-surface'
              }`}
            >
              <button
                type="button"
                data-version-row-toggle={version.id}
                aria-expanded={expanded}
                onClick={() => {
                  setExpandedId((current) => (current === version.id ? null : version.id));
                  setDiffMode('previous');
                }}
                className="flex w-full flex-wrap items-center justify-between gap-1.5 text-left"
              >
                <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="truncate font-title-md text-title-md text-text-primary">
                    {versionHeading(version)}
                  </span>
                  {version.versionNumber === 1 ? (
                    <span
                      data-version-initial="true"
                      className="shrink-0 rounded bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary"
                    >
                      初始版本
                    </span>
                  ) : null}
                  {isActive ? (
                    <span
                      data-version-current-badge="true"
                      className="shrink-0 rounded bg-success-soft px-1.5 py-0.5 font-label-sm text-label-sm font-medium text-success-ink"
                    >
                      当前使用中
                    </span>
                  ) : null}
                  <VersionOriginBadge origin={version.origin} />
                </span>
                <span className="shrink-0 whitespace-nowrap font-mono-sm text-mono-sm text-text-secondary">
                  {formatModifyHistoryTime(version.createdAt)}
                </span>
              </button>
              <p
                data-version-summary="true"
                className="mt-1 break-words font-body-sm text-body-sm leading-snug text-text-primary"
              >
                {summary !== '' ? summary : skillVersionSummaryFallback(version.origin)}
              </p>
              {showMetrics ? (
                <p
                  data-version-metrics="true"
                  className="mt-1 font-mono-sm text-mono-sm text-text-secondary"
                >
                  已运行 {String(metrics.sampleCount)} 次
                  {metrics.successRate === undefined
                    ? ''
                    : ` · 成功率 ${formatScorePercent(metrics.successRate)}`}
                </p>
              ) : null}
              {expanded ? renderVersionDetail(version) : null}
            </div>
          );
        })}
      </div>
      {showRestoreBase ? (
        <div className="flex justify-end border-t border-border pt-2">
          <button
            type="button"
            data-version-action="restore-base"
            onClick={() => setConfirm({ kind: 'restoreBase', submitting: false, error: null })}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary transition-all hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            <Icon name="history" size={14} />
            恢复为初始默认技能
          </button>
        </div>
      ) : null}
      {confirm === null ? null : (
        <ConfirmDialog
          title={confirm.kind === 'rollback' ? '恢复到此版本' : '恢复为初始默认技能'}
          message={
            confirm.kind === 'rollback'
              ? `将把这一步恢复到 ${confirm.label}，当前使用中的版本会被替换。`
              : '将清空当前自定义版本，恢复为工作流初始默认技能配置。'
          }
          confirmLabel={confirm.kind === 'rollback' ? '恢复到此版本' : '恢复'}
          tone={confirm.kind === 'rollback' ? 'default' : 'danger'}
          busy={confirm.submitting}
          error={confirm.error}
          onConfirm={() => void runConfirm()}
          onCancel={() => {
            if (!confirm.submitting) setConfirm(null);
          }}
        />
      )}
    </div>
  );
}

/** Read the shared version-action wiring from context without threading it through every prop. */
function useContextActions(): SkillVersionActions | undefined {
  return useContext(SkillVersionActionsContext);
}
