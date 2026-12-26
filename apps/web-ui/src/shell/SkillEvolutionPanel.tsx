import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type {
  SkillEvolutionNodeState,
  SkillPackageDiff,
  SkillVariantPackage,
  SkillVariantSnapshot,
  SkillVersionOrigin,
  SkillVersionStatus,
  SkillVersionView,
} from '@secondloop/core';
import { diffSkillVariants } from '@secondloop/core';
import { diffTextLines } from '../lib/textDiff.js';
import type { TextDiffLine, TextDiffSegment } from '../lib/textDiff.js';
import { Icon } from '../icons/Icon.js';
import { SKILL_VERSION_CONFLICT_MESSAGE, isSkillVersionConflict } from '../api.js';
import {
  formatSkillVersionLabel,
  SKILL_VERSION_ORIGIN_FILTER_LABEL,
  SKILL_VERSION_ORIGIN_LABEL,
  SKILL_VERSION_ORIGIN_TONE,
  SKILL_VERSION_STATUS_LABEL,
  SKILL_VERSION_STATUS_TONE,
  skillVersionMatchesOriginFilter,
  skillVersionOriginGroup,
} from '../lib/evolution-status.js';
import type { SkillVersionOriginFilter, TrialBlockedReason } from '../lib/evolution-status.js';
import {
  SkillVersionScoreTable,
  extractVersionScoreMetrics,
  formatScoreDuration,
  formatScorePercent,
  formatScoreTokens,
} from './SkillVersionScoreTable.js';
import type { SkillVersionScoreMetrics } from './SkillVersionScoreTable.js';

/**
 * One file-level script change in a variant package diff.
 *
 * `before`/`after` are the full UTF-8 source on each side; a missing side is the deleted or
 * newly added file. The row is expandable so an operator can inspect the content change
 * without the whole diff taking over the 400px drawer.
 */
export interface ScriptDiffRow {
  name: string;
  change: 'added' | 'updated' | 'removed';
  before: string | undefined;
  after: string | undefined;
}

/** File-level script rows in the contract's stable added → updated → removed order. */
export function scriptDiffRows(
  before: SkillVariantSnapshot | undefined,
  after: SkillVariantSnapshot | undefined,
  diff: SkillPackageDiff,
): ScriptDiffRow[] {
  const beforeScripts = before?.scripts ?? {};
  const afterScripts = after?.scripts ?? {};
  const rows: ScriptDiffRow[] = [];
  for (const name of diff.scripts.added) {
    rows.push({ name, change: 'added', before: undefined, after: afterScripts[name] ?? '' });
  }
  for (const name of diff.scripts.updated) {
    rows.push({
      name,
      change: 'updated',
      before: beforeScripts[name] ?? '',
      after: afterScripts[name] ?? '',
    });
  }
  for (const name of diff.scripts.removed) {
    rows.push({ name, change: 'removed', before: beforeScripts[name] ?? '', after: undefined });
  }
  return rows;
}

/** Prefer the server's precomputed diff and fall back to the pure local comparer. */
export function resolveSkillPackageDiff(
  before: SkillVariantSnapshot | undefined,
  after: SkillVariantSnapshot | undefined,
  preferred: SkillPackageDiff | undefined,
): SkillPackageDiff {
  return preferred ?? diffSkillVariants(before, after);
}

/** 行级 diff 的 token 强调：删除侧红底、新增侧绿底，未改动的 token 保持正文色。 */
function sideSegments(line: TextDiffLine): TextDiffSegment[] {
  const changed = line.type === 'del' ? 'del' : 'ins';
  return (line.segments ?? []).filter(
    (segment) => segment.type === 'equal' || segment.type === changed,
  );
}

const CHANGE_LABEL: Record<ScriptDiffRow['change'], string> = {
  added: '新增',
  updated: '修改',
  removed: '删除',
};

const CHANGE_BADGE_CLASS: Record<ScriptDiffRow['change'], string> = {
  added: 'bg-success-soft text-success-ink',
  updated: 'bg-warning-soft text-warning-ink',
  removed: 'bg-danger-soft text-danger-ink',
};

/** One file of a variant package diff, as the drawer's file tabs render it. */
export interface SkillDiffFile {
  key: string;
  name: string;
  kind: 'markdown' | 'script';
  change?: ScriptDiffRow['change'];
  before: string;
  after: string;
}

/**
 * The changed files of a variant diff, in the design's tab order: `SKILL.md` first, then the
 * scripts in added → updated → removed order. `SKILL.md` is a tab only when its body changed.
 */
export function skillDiffFiles(
  before: SkillVariantSnapshot | undefined,
  after: SkillVariantSnapshot | undefined,
  diff: SkillPackageDiff,
): SkillDiffFile[] {
  const files: SkillDiffFile[] = [];
  if (diff.skillMarkdownChanged) {
    files.push({
      key: 'SKILL.md',
      name: 'SKILL.md',
      kind: 'markdown',
      before: before?.skillMarkdown ?? '',
      after: after?.skillMarkdown ?? '',
    });
  }
  for (const row of scriptDiffRows(before, after, diff)) {
    files.push({
      key: `scripts/${row.name}`,
      name: row.name,
      kind: 'script',
      change: row.change,
      before: row.before ?? '',
      after: row.after ?? '',
    });
  }
  return files;
}

/** Context lines kept on each side of a hunk (the design shows one; three is the git default). */
export const DIFF_CONTEXT_LINES = 3;

export interface SkillDiffHunk {
  header: string;
  lines: TextDiffLine[];
}

const FUNCTION_SIGNATURE_RE =
  /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/u;
const ARROW_SIGNATURE_RE =
  /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>/u;

/** The nearest enclosing `name(params)` above a hunk, for the design's hunk-header trailer. */
function hunkSection(lines: readonly TextDiffLine[], from: number): string | undefined {
  for (let index = from - 1; index >= 0; index--) {
    const text = (lines[index] as TextDiffLine).text;
    const match = FUNCTION_SIGNATURE_RE.exec(text) ?? ARROW_SIGNATURE_RE.exec(text);
    if (match !== null) return `${match[1] ?? ''}(${match[2] ?? ''})`;
  }
  return undefined;
}

function hunkHeader(
  lines: readonly TextDiffLine[],
  from: number,
  to: number,
  section: string | undefined,
): string {
  const slice = lines.slice(from, to + 1);
  const oldCount = slice.filter((line) => line.oldNumber !== undefined).length;
  const newCount = slice.filter((line) => line.newNumber !== undefined).length;
  const first = lines[from] as TextDiffLine;
  const oldStart = first.oldNumber ?? first.oldCursor + 1;
  const newStart = first.newNumber ?? first.newCursor + 1;
  const range = `@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`;
  return section === undefined ? range : `${range} ${section}`;
}

/**
 * Group the row diff into unified hunk blocks with `@@ -a,b +c,d @@` headers.
 *
 * Unchanged runs longer than `2 * DIFF_CONTEXT_LINES` collapse, so a one-line change in a
 * 400-line script renders as one small hunk instead of the whole file (the design's shape).
 */
export function diffHunks(lines: readonly TextDiffLine[]): SkillDiffHunk[] {
  const changed: number[] = [];
  lines.forEach((line, index) => {
    if (line.type !== 'equal') changed.push(index);
  });
  if (changed.length === 0) return [];
  const groups: Array<[number, number]> = [];
  let start = changed[0] as number;
  let end = start;
  for (const index of changed.slice(1)) {
    if (index - end <= DIFF_CONTEXT_LINES * 2 + 1) {
      end = index;
    } else {
      groups.push([start, end]);
      start = index;
      end = index;
    }
  }
  groups.push([start, end]);
  return groups.map(([first, last]) => {
    const from = Math.max(0, first - DIFF_CONTEXT_LINES);
    const to = Math.min(lines.length - 1, last + DIFF_CONTEXT_LINES);
    return {
      header: hunkHeader(lines, from, to, hunkSection(lines, from)),
      lines: lines.slice(from, to + 1),
    };
  });
}

/** File-type label the design prints on the right of a hunk header. */
export function diffFileLanguage(file: SkillDiffFile): string {
  if (file.kind === 'markdown') return 'MD · UTF-8';
  const extension = file.name.split('.').pop()?.toLowerCase();
  switch (extension) {
    case 'js':
    case 'mjs':
    case 'cjs':
      return 'JS · UTF-8';
    case 'ts':
      return 'TS · UTF-8';
    case 'json':
      return 'JSON · UTF-8';
    case 'sh':
      return 'SH · UTF-8';
    default:
      return 'UTF-8';
  }
}

function lineTone(type: TextDiffLine['type']): string {
  if (type === 'del') return 'bg-danger-soft/70 text-danger-ink';
  if (type === 'ins') return 'bg-success-soft/40 text-success-ink';
  return 'text-text-secondary';
}

function DiffLineRow(props: { line: TextDiffLine }) {
  const { line } = props;
  const sign = line.type === 'del' ? '-' : line.type === 'ins' ? '+' : '';
  const number = line.oldNumber ?? line.newNumber;
  const changed = line.type === 'del' ? 'del' : line.type === 'ins' ? 'ins' : undefined;
  return (
    <div className={`flex px-2 py-0.5 ${lineTone(line.type)}`} data-diff-line={line.type}>
      <span
        data-diff-line-number="true"
        className="w-8 shrink-0 select-none pr-2 text-right text-diff-gutter"
      >
        {number === undefined ? '' : number}
      </span>
      <span className="w-5 shrink-0 select-none text-center font-bold">{sign}</span>
      <span className="whitespace-pre">
        {line.segments === undefined ? (
          line.text
        ) : (
          sideSegments(line).map((segment, index) => (
            <span
              key={`${String(index)}-${segment.type}`}
              className={
                segment.type === changed
                  ? `rounded-[2px] ${changed === 'del' ? 'bg-danger/20' : 'bg-success/20'}`
                  : undefined
              }
            >
              {segment.text}
            </span>
          ))
        )}
      </span>
    </div>
  );
}

function DiffFileCode(props: { file: SkillDiffFile }) {
  const { file } = props;
  const result = useMemo(
    () => diffTextLines(file.before, file.after),
    [file.after, file.before],
  );
  const hunks = useMemo(() => diffHunks(result.lines), [result.lines]);
  return (
    <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
      {result.degraded ? (
        <p
          data-skill-diff-degraded="true"
          className="font-body-sm text-body-sm text-warning-ink"
        >
          内容过长，已按行块展示
        </p>
      ) : null}
      {hunks.length === 0 ? (
        <p className="font-body-sm text-body-sm text-text-muted">没有内容差异</p>
      ) : (
        hunks.map((hunk, index) => (
          <div
            key={`${String(index)}-${hunk.header}`}
            data-skill-diff-hunk="true"
            className="overflow-x-auto rounded-lg border border-border bg-surface"
          >
            <div className="flex items-center justify-between gap-2 border-b border-border bg-surface-sunken/70 px-3 py-1 text-text-secondary">
              <span className="whitespace-nowrap font-mono-sm text-mono-sm">{hunk.header}</span>
              <span className="whitespace-nowrap font-mono-sm text-mono-sm">
                {diffFileLanguage(file)}
              </span>
            </div>
            <div className="divide-y divide-border/20">
              {hunk.lines.map((line, lineIndex) => (
                <DiffLineRow key={`${String(lineIndex)}-${String(line.oldNumber ?? line.newNumber ?? 0)}-${line.type}`} line={line} />
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  );
}

export function SkillPackageDiffView(props: {
  before: SkillVariantSnapshot | undefined;
  after: SkillVariantSnapshot | undefined;
  diff?: SkillPackageDiff | undefined;
  /** The run's frozen variant baseline, when known; noted as 「本次运行实际版本」. */
  baseVariant?: SkillVariantSnapshot | undefined;
}) {
  const resolved = resolveSkillPackageDiff(props.before, props.after, props.diff);
  const files = useMemo(
    () => skillDiffFiles(props.before, props.after, resolved),
    [props.after, props.before, resolved],
  );
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selected =
    files.find((file) => file.key === selectedKey) ?? files[0] ?? null;

  return (
    <div data-skill-package-diff="true" className="flex min-h-0 flex-1 flex-col">
      {props.baseVariant === undefined ? null : (
        <p
          data-evolution-base-variant="true"
          title="本次运行实际版本"
          className="mb-2 rounded-lg border border-border bg-surface-sunken/50 px-2 py-1 font-body-sm text-body-sm text-text-secondary"
        >
          本次运行实际版本（对比基线为生效前草稿）
        </p>
      )}
      {resolved.skillMarkdownChanged ? (
        <span data-skill-markdown-diff="changed" className="sr-only">
          规范正文改动
        </span>
      ) : (
        <p
          data-skill-markdown-diff="unchanged"
          className="mb-2 font-body-sm text-body-sm text-text-muted"
        >
          规范正文未改动
        </p>
      )}
      {files.length === 0 ? (
        <p data-skill-diff-empty="true" className="font-body-sm text-body-sm text-text-muted">
          没有内容差异
        </p>
      ) : (
        <>
          <div
            data-skill-script-diff={files.some((file) => file.kind === 'script') ? 'true' : undefined}
            role="tablist"
            aria-label="变更文件"
            className="mb-2 flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-surface-sunken/30"
          >
            {files.map((file) => {
              const active = file === selected;
              return (
                <button
                  key={file.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-diff-file={file.key}
                  data-script-change={file.change}
                  data-script-name={file.kind === 'script' ? file.name : undefined}
                  onClick={() => setSelectedKey(file.key)}
                  className={`flex shrink-0 flex-nowrap items-center gap-1.5 whitespace-nowrap rounded-t-lg border-b-2 px-2.5 py-1.5 font-label-sm text-label-sm transition-colors ${
                    active
                      ? 'border-accent-solid bg-surface font-semibold text-accent-ink'
                      : 'border-transparent text-text-secondary hover:text-text-primary'
                  }`}
                >
                  {file.kind === 'markdown' ? (
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" />
                  ) : null}
                  <span
                    className={
                      file.kind === 'script'
                        ? 'whitespace-nowrap font-mono-sm text-mono-sm'
                        : 'whitespace-nowrap'
                    }
                  >
                    {file.name}
                  </span>
                  {file.change === undefined ? null : (
                    <span
                      data-script-change-badge={file.change}
                      className={`shrink-0 whitespace-nowrap rounded px-1 py-0.5 font-label-sm text-label-sm ${CHANGE_BADGE_CLASS[file.change]}`}
                    >
                      {CHANGE_LABEL[file.change]}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {selected === null ? null : <DiffFileCode key={selected.key} file={selected} />}
        </>
      )}
    </div>
  );
}

export interface SkillVersionTrialSafety {
  eligible: boolean;
  reasons?: readonly string[];
}

/** Shared version-action wiring: App provides it via context so NodeDetailDrawer stays untouched. */
export interface SkillVersionActions {
  onStartTrial?(nodeId: string, versionId: string): Promise<void> | void;
  onPromoteVersion?(nodeId: string, versionId: string): Promise<void> | void;
  onRetireVersion?(nodeId: string, versionId: string): Promise<void> | void;
  onRollbackVersion?(nodeId: string, versionId: string): Promise<void> | void;
  onRefreshVersions?(nodeId: string): Promise<void> | void;
  trialSafety?(nodeId: string, versionId?: string): SkillVersionTrialSafety | undefined;
  versionScores?(nodeId: string, versionId: string): SkillVersionScoreMetrics | undefined;
}

export const SkillVersionActionsContext = createContext<SkillVersionActions | undefined>(
  undefined,
);

export interface SkillEvolutionPanelProps {
  nodeId: string;
  state: SkillEvolutionNodeState | undefined;
  /** The node's current package, used as the "after" side of an applied comparison. */
  currentVariant?: SkillVariantSnapshot | undefined;
  onAccept?(proposalId: string): Promise<void> | void;
  onReject?(proposalId: string): Promise<void> | void;
  onRestore?(nodeId: string): Promise<void> | void;
  /** History snapshot replay is inspect-only: decisions disable with an explanation. */
  readOnly?: boolean;
  /* Issue 110: immutable version actions; context supplies the same callbacks from App. */
  onStartTrial?(nodeId: string, versionId: string): Promise<void> | void;
  onPromoteVersion?(nodeId: string, versionId: string): Promise<void> | void;
  onRetireVersion?(nodeId: string, versionId: string): Promise<void> | void;
  onRollbackVersion?(nodeId: string, versionId: string): Promise<void> | void;
  onRefreshVersions?(nodeId: string): Promise<void> | void;
  trialSafety?: SkillVersionTrialSafety;
  versionScores?: Readonly<Record<string, SkillVersionScoreMetrics>>;
}

type VersionAction = 'trial' | 'promote' | 'retire' | 'rollback' | 'refresh';

function VersionStatusBadge(props: { status: SkillVersionStatus }) {
  return (
    <span
      data-version-status-badge={props.status}
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-0.5 font-mono-sm text-mono-sm font-medium ${SKILL_VERSION_STATUS_TONE[props.status]}`}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${
          props.status === 'active'
            ? 'bg-success-ink'
            : props.status === 'rolled_back'
              ? 'bg-danger-ink'
              : props.status === 'retired'
                ? 'bg-text-secondary'
                : props.status === 'canary'
                  ? 'bg-warning-ink'
                  : 'bg-accent-ink'
        }`}
      />
      {SKILL_VERSION_STATUS_LABEL[props.status]}
    </span>
  );
}

/** Issue #147: the source-origin badge shown on every version row/card. */
function VersionOriginBadge(props: { origin: SkillVersionOrigin }) {
  return (
    <span
      data-version-origin-badge={props.origin}
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded px-1.5 py-0.5 font-label-sm text-label-sm font-medium ${SKILL_VERSION_ORIGIN_TONE[props.origin]}`}
    >
      {SKILL_VERSION_ORIGIN_LABEL[props.origin]}
    </span>
  );
}

export { VersionOriginBadge };

function trialSafetyFromState(state: SkillEvolutionNodeState | undefined): SkillVersionTrialSafety | undefined {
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

function blockedTrialCopy(safety: SkillVersionTrialSafety): string {
  const reasons = safety.reasons ?? [];
  if (reasons.length > 0) return reasons.join('；');
  return '步骤含浏览器/MCP/外网脚本，不支持自动试跑，请人工审核后晋升';
}

type EvolutionAction = 'accept' | 'reject' | 'restore';

const EMPTY_VARIANT: SkillVariantPackage = { skillMarkdown: '', scripts: {} };

export function SkillEvolutionPanel(props: SkillEvolutionPanelProps) {
  const { state } = props;
  const actions = useContext(SkillVersionActionsContext);
  const [submitting, setSubmitting] = useState<EvolutionAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [versionSubmitting, setVersionSubmitting] = useState<VersionAction | null>(null);
  const [versionError, setVersionError] = useState<string | null>(null);
  const [versionConflict, setVersionConflict] = useState(false);
  // Issue #147: source filter + expanded-history-version selection for the version timeline.
  const [versionOriginFilter, setVersionOriginFilter] = useState<SkillVersionOriginFilter>('all');
  const [expandedVersionId, setExpandedVersionId] = useState<string | null>(null);
  // P2-4: a reused panel instance must not leak the previous node's source filter.
  useEffect(() => {
    setVersionOriginFilter('all');
    setExpandedVersionId(null);
  }, [props.nodeId]);
  // Issue #147 P1-1/P2-2: only a live, auto-originated pending proposal is a real todo.
  const pending =
    state?.pending?.origin === 'auto_evolution' && state.pending.expiredReason === undefined
      ? state.pending
      : undefined;
  const versions = useMemo(() => {
    const list = state?.versions ?? [];
    if (state?.activeVersion === undefined) return list;
    return list.some((version) => version.id === state.activeVersion?.id)
      ? list
      : [state.activeVersion, ...list];
  }, [state?.activeVersion, state?.versions]);
  const activeVersion =
    state?.activeVersion ?? versions.find((version) => version.status === 'active');
  // Issue #147 P1-1: only a state whose applied proposal is explicitly `auto_evolution` AND whose
  // active version is not a manual/AI edit may be painted as 「已自动优化」. Fail closed: a missing
  // origin (legacy/unknown) or any non-auto origin suppresses the green applied panel.
  const appliedSuppressedReason:
    | 'unknown_origin'
    | 'non_auto_applied'
    | 'human_active'
    | null =
    state?.applied === undefined
      ? null
      : state.applied.origin === undefined
        ? 'unknown_origin'
        : state.applied.origin !== 'auto_evolution'
          ? 'non_auto_applied'
          : activeVersion !== undefined && activeVersion.origin !== 'auto_evolution'
            ? 'human_active'
            : null;
  const applied = appliedSuppressedReason === null ? state?.applied : undefined;
  const candidateVersions = versions.filter((version) => version.id !== activeVersion?.id);
  // The source filter only narrows the history cards; the active version card is always shown.
  const filteredCandidateVersions = candidateVersions.filter((version) =>
    skillVersionMatchesOriginFilter(version.origin, versionOriginFilter),
  );
  const trial = state?.trial;
  const hasVersionSection =
    activeVersion !== undefined ||
    versions.length > 0 ||
    trial !== undefined ||
    state?.lastRollback !== undefined;

  const resolveSafety = (versionId?: string): SkillVersionTrialSafety | undefined =>
    props.trialSafety ??
    actions?.trialSafety?.(props.nodeId, versionId) ??
    trialSafetyFromState(state);
  const resolveScore = (version: SkillVersionView): SkillVersionScoreMetrics =>
    props.versionScores?.[version.id] ??
    actions?.versionScores?.(props.nodeId, version.id) ??
    extractVersionScoreMetrics(version) ?? { sampleCount: 0 };

  const hasExplicitCandidate = trial?.candidateVersionId !== undefined;
  const explicitCandidate =
    trial === undefined
      ? undefined
      : versions.find((version) => version.id === trial.candidateVersionId);
  const trialCandidate = hasExplicitCandidate
    ? explicitCandidate?.origin === 'auto_evolution'
      ? explicitCandidate
      : undefined
    : versions.find(
        (version) =>
          version.origin === 'auto_evolution' &&
          (version.status === 'candidate' ||
            version.status === 'trial' ||
            version.status === 'canary'),
      );
  // Issue #147 P1-3: a human baseline must never be compared against an auto candidate. An
  // explicit non-auto baseline invalidates the comparison entirely (no fallback to active).
  const hasExplicitBaseline = trial?.baselineVersionId !== undefined;
  const explicitBaseline =
    trial?.baselineVersionId === undefined
      ? undefined
      : versions.find((version) => version.id === trial.baselineVersionId);
  const trialBaseline = hasExplicitBaseline
    ? explicitBaseline?.origin === 'auto_evolution'
      ? explicitBaseline
      : undefined
    : ((activeVersion?.origin === 'auto_evolution' ? activeVersion : undefined) ??
      versions.find(
        (version) => version.id !== trialCandidate?.id && version.origin === 'auto_evolution',
      ));

  const onStartTrial = props.onStartTrial ?? actions?.onStartTrial;
  const onPromoteVersion = props.onPromoteVersion ?? actions?.onPromoteVersion;
  const onRetireVersion = props.onRetireVersion ?? actions?.onRetireVersion;
  const onRollbackVersion = props.onRollbackVersion ?? actions?.onRollbackVersion;
  const onRefreshVersions = props.onRefreshVersions ?? actions?.onRefreshVersions;

  const runVersionAction = async (
    kind: VersionAction,
    action: (() => void | Promise<void>) | undefined,
  ): Promise<void> => {
    if (action === undefined || versionSubmitting !== null) return;
    setVersionSubmitting(kind);
    setVersionError(null);
    if (kind !== 'refresh') setVersionConflict(false);
    try {
      await action();
      if (kind === 'refresh') setVersionConflict(false);
    } catch (cause) {
      if (isSkillVersionConflict(cause)) {
        setVersionConflict(true);
      } else {
        setVersionError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      setVersionSubmitting(null);
    }
  };

  if (pending === undefined && state?.applied === undefined && !hasVersionSection) return null;

  const runAction = async (kind: EvolutionAction, action: (() => void | Promise<void>) | undefined): Promise<void> => {
    if (action === undefined || submitting !== null) return;
    setSubmitting(kind);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(null);
    }
  };

  const versionCard = (version: SkillVersionView) => {
    const status = version.status;
    const isActive = status === 'active';
    // Issue #147 B2: only the system's own optimisation is a real candidate. A user's manual /
    // AI single-step version (step_edit / step_fix / manual_edit / observed_unattributed) is
    // history, never a promotion/degradation candidate.
    const isAuto = version.origin === 'auto_evolution';
    const canPromote = isAuto && (status === 'candidate' || status === 'trial' || status === 'canary');
    const canRollback = status === 'retired' || status === 'rolled_back' || (!isAuto && !isActive);
    const canTrial = isAuto && !isActive && status !== 'trial';
    const safety = resolveSafety(version.id);
    const metrics = resolveScore(version);
    const metricParts: string[] = [];
    if (metrics.successRate !== undefined) {
      metricParts.push(`成功率 ${formatScorePercent(metrics.successRate)}`);
    }
    if (metrics.avgDurationMs !== undefined) {
      metricParts.push(`耗时 ${formatScoreDuration(metrics.avgDurationMs)}`);
    }
    const tokens =
      metrics.avgTokens ??
      (metrics.avgPromptTokens !== undefined || metrics.avgCompletionTokens !== undefined
        ? (metrics.avgPromptTokens ?? 0) + (metrics.avgCompletionTokens ?? 0)
        : undefined);
    if (tokens !== undefined) {
      metricParts.push(`Token ${formatScoreTokens(tokens)} tok`);
    }
    const trialBlocked = isAuto && !isActive && safety?.eligible === false;
    const disabledBase = versionSubmitting !== null || props.readOnly === true;
    const label = formatSkillVersionLabel(version);
    const isTrialCandidate = trial?.candidateVersionId === version.id;
    const trialSummary =
      trial === undefined || !isTrialCandidate
        ? null
        : `候选优化 · ${trial.mode === 'shadow' ? '影子试跑' : '灰度抽样'} ${String(
            trial.completedSamples,
          )}/${String(trial.targetSamples)} 样本`;
    const readOnlyTitle = props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined;
    const showDetail = expandedVersionId === version.id;
    const diffBase = activeVersion?.variant;
    return (
      <div
        key={version.id}
        data-version-card={status}
        data-version-id={version.id}
        className={`flex flex-col gap-2 rounded-xl border p-space-md ${
          isActive
            ? 'border-border bg-surface-raised'
            : 'border-accent-solid/40 bg-accent-soft/20'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="rounded-lg border border-border/60 bg-surface-raised px-1.5 py-0.5 font-mono-md text-mono-md text-text-primary">
              {label}
            </span>
            <VersionOriginBadge origin={version.origin} />
            <VersionStatusBadge status={status} />
          </div>
          <span className="font-body-sm text-body-sm text-text-secondary">
            {isActive ? '当前生效版本' : status === 'rolled_back' ? '已回滚版本' : '历史版本'}
          </span>
        </div>
        {version.summary === undefined || version.summary.trim() === '' ? null : (
          <p className="break-words font-body-sm text-body-sm leading-snug text-text-primary">
            {version.summary}
          </p>
        )}
        {metricParts.length === 0 ? null : (
          <p
            data-version-metrics="true"
            className="break-words font-mono-sm text-mono-sm text-text-secondary"
          >
            {metricParts.join(' · ')}
          </p>
        )}
        {trialSummary === null ? null : (
          <p
            data-version-trial-progress="true"
            className="font-body-sm text-body-sm text-text-secondary"
          >
            {trialSummary}
          </p>
        )}
        {!trialBlocked ? null : (
          <div
            data-version-trial-blocked="true"
            className="flex items-start gap-1.5 rounded-lg bg-warning-soft p-2 font-body-sm text-body-sm text-warning-ink"
          >
            <Icon name="warning" size={16} className="mt-0.5 shrink-0" />
            <span className="break-words">{blockedTrialCopy(safety)}</span>
          </div>
        )}
        {isActive ? null : (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-version-action="toggle-diff"
            data-version-id={version.id}
            aria-expanded={showDetail}
            onClick={() => setExpandedVersionId((current) => (current === version.id ? null : version.id))}
            className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-sm text-label-sm text-text-secondary transition-colors hover:bg-surface-sunken"
          >
            {showDetail ? '收起对比' : '对比当前生效版本'}
          </button>
        </div>
        )}
        {showDetail && !isActive ? (
          <div
            data-version-diff="true"
            className="space-y-2 rounded-lg border border-border bg-surface p-2"
          >
            <p
              data-version-diff-direction="true"
              className="break-words font-label-sm text-label-sm text-text-secondary"
            >
              {activeVersion === undefined
                ? '当前暂无正式生效版本，下方仅展示该历史版本自身内容'
                : `对比方向：${label}（历史）→ 当前正式生效版本`}
            </p>
            <SkillPackageDiffView before={version.variant} after={diffBase ?? EMPTY_VARIANT} />
            {version.variant?.skillMarkdown !== undefined &&
            version.variant.skillMarkdown.trim() !== '' ? (
              <details className="overflow-hidden rounded-lg border border-border">
                <summary className="cursor-pointer bg-surface-sunken px-2 py-1 font-mono-sm text-mono-sm text-text-secondary">
                  查看完整 SKILL.md 快照
                </summary>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words bg-surface-raised p-2 font-mono-sm text-mono-sm leading-relaxed text-text-primary">
                  {version.variant.skillMarkdown}
                </pre>
              </details>
            ) : null}
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          {isActive ? (
            <button
              type="button"
              data-version-action="retire"
              data-version-id={version.id}
              disabled={disabledBase || onRetireVersion === undefined}
              title={props.readOnly === true ? readOnlyTitle : undefined}
              onClick={() =>
                void runVersionAction(
                  'retire',
                  props.readOnly === true || onRetireVersion === undefined
                    ? undefined
                    : () => onRetireVersion(props.nodeId, version.id),
                )
              }
              className="h-7 rounded-lg border border-danger/40 bg-surface-raised px-2.5 font-label-md text-label-md text-danger-ink transition-all hover:bg-danger-soft/40 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              {versionSubmitting === 'retire' ? '停用中…' : '停用当前生效版本'}
            </button>
          ) : isAuto ? (
            <>
          {canTrial ? (
          <button
            type="button"
            data-version-action="start-trial"
            data-version-id={version.id}
            disabled={disabledBase || !canTrial || trialBlocked || onStartTrial === undefined}
            title={
              props.readOnly === true
                ? readOnlyTitle
                : trialBlocked
                  ? blockedTrialCopy(safety)
                  : undefined
            }
            onClick={() =>
              void runVersionAction(
                'trial',
                props.readOnly === true || !canTrial || trialBlocked || onStartTrial === undefined
                  ? undefined
                  : () => onStartTrial(props.nodeId, version.id),
              )
            }
            className="h-7 rounded-lg bg-accent-solid px-2.5 font-label-md text-label-md text-white transition-all hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            {versionSubmitting === 'trial' ? '发起中…' : '发起试跑'}
          </button>
          ) : null}
          {canPromote ? (
          <button
            type="button"
            data-version-action="promote"
            data-version-id={version.id}
            disabled={disabledBase || !canPromote || onPromoteVersion === undefined}
            title={props.readOnly === true ? readOnlyTitle : undefined}
            onClick={() =>
              void runVersionAction(
                'promote',
                props.readOnly === true || !canPromote || onPromoteVersion === undefined
                  ? undefined
                  : () => onPromoteVersion(props.nodeId, version.id),
              )
            }
            className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary transition-all hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            {versionSubmitting === 'promote' ? '晋升中…' : '晋升生效'}
          </button>
          ) : null}
          <button
            type="button"
            data-version-action="retire"
            data-version-id={version.id}
            disabled={disabledBase || onRetireVersion === undefined}
            title={props.readOnly === true ? readOnlyTitle : undefined}
            onClick={() =>
              void runVersionAction(
                'retire',
                props.readOnly === true || onRetireVersion === undefined
                  ? undefined
                  : () => onRetireVersion(props.nodeId, version.id),
              )
            }
            className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary transition-all hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            {versionSubmitting === 'retire' ? '停用中…' : '停用'}
          </button>
          {canRollback ? (
          <button
            type="button"
            data-version-action="rollback-to"
            data-version-id={version.id}
            disabled={disabledBase || !canRollback || onRollbackVersion === undefined}
            title={props.readOnly === true ? readOnlyTitle : undefined}
            onClick={() => {
              if (props.readOnly === true || !canRollback || onRollbackVersion === undefined) return;
              onRollbackVersion(props.nodeId, version.id);
            }}
            className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary transition-all hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            {versionSubmitting === 'rollback' ? '恢复中…' : '恢复到此版本'}
          </button>
          ) : null}

            </>
          ) : (
          <button
            type="button"
            data-version-action="rollback-to"
            data-version-id={version.id}
            disabled={disabledBase || onRollbackVersion === undefined}
            title={props.readOnly === true ? readOnlyTitle : undefined}
            onClick={() => {
              if (props.readOnly === true || onRollbackVersion === undefined) return;
              onRollbackVersion(props.nodeId, version.id);
            }}
            className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary transition-all hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            {versionSubmitting === 'rollback' ? '恢复中…' : '恢复到此版本'}
          </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-space-md" data-evolution-panel-root="true">
      {!hasVersionSection ? null : (
        <section
          data-evolution-panel="versions"
          aria-label="技能版本"
          className="space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-label-md text-label-md text-text-primary">技能版本</h3>
          </div>
          <div
            role="tablist"
            aria-label="版本来源筛选"
            data-version-origin-filter-group="true"
            className="flex flex-wrap items-center gap-1.5"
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
          {state?.lastRollback === undefined ? null : (
            <div
              data-version-last-rollback={state.lastRollback.actor ?? 'auto'}
              className="flex items-start gap-1.5 rounded-lg bg-danger-soft px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
            >
              <Icon name="history" size={15} className="mt-0.5 shrink-0" />
              <span className="break-words">
                {state.lastRollback.actor === 'manual' ? '人工手动回滚' : '系统自动回滚'}
                ：已恢复到稳定版本
              </span>
            </div>
          )}
          {props.readOnly !== true ? null : (
            <p
              data-version-readonly="true"
              className="flex items-center gap-1 rounded-lg bg-surface-sunken px-2.5 py-1.5 font-body-sm text-body-sm text-text-secondary"
            >
              <Icon name="info" size={14} className="shrink-0" />
              只读态（历史回看不可修改）
            </p>
          )}
          {activeVersion === undefined ? null : versionCard(activeVersion)}
          {filteredCandidateVersions.map((version) => versionCard(version))}
          {versions.length >= 50 ? (
            <p
              data-version-limit-hint="true"
              className="flex items-center gap-1 rounded-lg bg-surface-sunken px-2.5 py-1.5 font-body-sm text-body-sm text-text-secondary"
            >
              <Icon name="info" size={14} className="shrink-0" />
              当前最多显示最近 50 条版本记录
            </p>
          ) : null}
          {trialBaseline === undefined ||
          trialCandidate === undefined ||
          trialCandidate.origin !== 'auto_evolution' ||
          trialBaseline.origin !== 'auto_evolution' ? null : (
            <SkillVersionScoreTable
              baseline={trialBaseline === undefined ? { sampleCount: 0 } : resolveScore(trialBaseline)}
              candidate={
                trialCandidate === undefined ? { sampleCount: 0 } : resolveScore(trialCandidate)
              }
              baselineLabel={
                trialBaseline === undefined ? undefined : formatSkillVersionLabel(trialBaseline)
              }
              candidateLabel={
                trialCandidate === undefined ? undefined : formatSkillVersionLabel(trialCandidate)
              }
            />
          )}
          {versionConflict ? (
            <div
              data-version-conflict="true"
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-danger-soft px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <Icon name="error" size={15} className="shrink-0" />
                <span className="break-words">{SKILL_VERSION_CONFLICT_MESSAGE}</span>
              </span>
              <button
                type="button"
                data-version-action="refresh"
                disabled={versionSubmitting !== null || onRefreshVersions === undefined}
                onClick={() =>
                  void runVersionAction(
                    'refresh',
                    onRefreshVersions === undefined
                      ? undefined
                      : () => onRefreshVersions(props.nodeId),
                  )
                }
                className="flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                <Icon name="refresh" size={14} />
                {versionSubmitting === 'refresh' ? '刷新中…' : '刷新状态'}
              </button>
            </div>
          ) : null}
          {versionError === null ? null : (
            <p
              role="alert"
              data-version-error="true"
              className="rounded-lg bg-danger-soft/70 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
            >
              {versionError}
            </p>
          )}
        </section>
      )}
      {appliedSuppressedReason === null ? null : (
        <p
          data-evolution-applied-hidden={appliedSuppressedReason}
          className="flex items-start gap-1.5 rounded-lg bg-surface-sunken px-2.5 py-1.5 font-body-sm text-body-sm text-text-secondary"
        >
          <Icon name="info" size={14} className="mt-0.5 shrink-0" />
          <span className="break-words">
            {appliedSuppressedReason === 'human_active'
              ? '当前生效版本为人工/AI 修改，已不显示为自动优化结果'
              : appliedSuppressedReason === 'unknown_origin'
                ? '当前版本来源未确认，已不显示为自动优化结果'
                : '该自动优化结果关联的版本来源非自动优化，已不显示为自动优化结果'}
          </span>
        </p>
      )}
      {applied === undefined ? null : (
        <section
          data-evolution-panel="applied"
          aria-label="已自动优化"
          className="space-y-2 rounded-xl border border-success/30 bg-success-soft/35 p-space-md"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5 font-label-md text-label-md text-success-ink">
              <Icon name="auto_awesome" size={14} />
              <span>已自动优化</span>
            </div>
            <button
              type="button"
              data-evolution-action="restore"
              disabled={submitting !== null || props.onRestore === undefined || props.readOnly === true}
              title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
              onClick={() => void runAction('restore', props.onRestore === undefined || props.readOnly === true ? undefined : () => props.onRestore?.(props.nodeId))}
              className="flex h-7 items-center justify-center gap-1 rounded-lg border border-success/40 bg-surface px-2.5 font-label-sm text-label-sm text-success-ink hover:bg-success-soft/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:opacity-40"
            >
              <Icon name="history" size={13} />
              {submitting === 'restore' ? '撤回中…' : '撤回本次自动优化'}
            </button>
          </div>
          <p
            data-evolution-summary="applied"
            className="break-words font-body-sm text-body-sm leading-snug text-text-primary"
          >
            {applied.summary}
          </p>
          <SkillPackageDiffView
            before={applied.previousVariant}
            after={props.currentVariant ?? EMPTY_VARIANT}
          />
        </section>
      )}

      {pending === undefined ? null : (
        <section
          data-evolution-panel="pending"
          aria-label="待查看优化建议"
          className="space-y-2 rounded-xl border border-warning/40 bg-warning-soft/30 p-space-md"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5 font-label-md text-label-md text-warning-ink">
              <Icon name="auto_awesome" size={14} />
              <span>待查看优化建议</span>
            </div>
            <span className="rounded bg-surface/70 px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
              尚未生效
            </span>
          </div>
          <p
            data-evolution-summary="pending"
            className="break-words font-body-sm text-body-sm leading-snug text-text-primary"
          >
            {pending.summary}
          </p>
          <SkillPackageDiffView
            before={pending.previousVariant}
            after={pending.proposedVariant}
            diff={pending.skillPackageDiff}
            baseVariant={pending.baseVariant}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-evolution-action="accept"
              disabled={submitting !== null || props.onAccept === undefined || props.readOnly === true}
              title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
              onClick={() =>
                void runAction(
                  'accept',
                  props.onAccept === undefined || props.readOnly === true
                    ? undefined
                    : () => props.onAccept?.(pending.id),
                )
              }
              className="flex h-7 items-center justify-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:opacity-40"
            >
              {submitting === 'accept' ? '采纳中…' : '采纳自动优化'}
            </button>
            <button
              type="button"
              data-evolution-action="reject"
              disabled={submitting !== null || props.onReject === undefined || props.readOnly === true}
              title={props.readOnly === true ? '历史回看为只读，无法修改草稿' : undefined}
              onClick={() =>
                void runAction(
                  'reject',
                  props.onReject === undefined || props.readOnly === true
                    ? undefined
                    : () => props.onReject?.(pending.id),
                )
              }
              className="flex h-7 items-center justify-center gap-1 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:opacity-40"
            >
              {submitting === 'reject' ? '忽略中…' : '忽略建议'}
            </button>
          </div>
        </section>
      )}

      {error === null ? null : (
        <p
          role="alert"
          className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
        >
          {error}
        </p>
      )}
    </div>
  );
}
