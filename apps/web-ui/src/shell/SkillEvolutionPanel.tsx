import { useMemo, useState } from 'react';
import type {
  SkillEvolutionNodeState,
  SkillPackageDiff,
  SkillVariantPackage,
  SkillVariantSnapshot,
} from '@secondloop/core';
import { diffSkillVariants } from '@secondloop/core';
import { diffTextLines } from '../lib/textDiff.js';
import type { TextDiffLine, TextDiffSegment } from '../lib/textDiff.js';
import { Icon } from '../icons/Icon.js';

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
}

type EvolutionAction = 'accept' | 'reject' | 'restore';

const EMPTY_VARIANT: SkillVariantPackage = { skillMarkdown: '', scripts: {} };

export function SkillEvolutionPanel(props: SkillEvolutionPanelProps) {
  const { state } = props;
  const [submitting, setSubmitting] = useState<EvolutionAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = state?.pending;
  const applied = state?.applied;

  if (pending === undefined && applied === undefined) return null;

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

  return (
    <div className="space-y-space-md" data-evolution-panel-root="true">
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
              {submitting === 'restore' ? '恢复中…' : '一键恢复上一版'}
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
              {submitting === 'accept' ? '采纳中…' : '采纳'}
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
              {submitting === 'reject' ? '忽略中…' : '忽略'}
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
