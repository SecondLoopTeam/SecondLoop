import { createContext, useMemo, useState } from 'react';
import type { JSX } from 'react';
import type {
  SkillPackageDiff,
  SkillVariantSnapshot,
  SkillVersionOrigin,
} from '@secondloop/core';
import { diffSkillVariants } from '@secondloop/core';
import { diffTextLines } from '../lib/textDiff.js';
import type { TextDiffLine, TextDiffSegment } from '../lib/textDiff.js';
import {
  SKILL_VERSION_ORIGIN_LABEL,
  SKILL_VERSION_ORIGIN_TONE,
  stripHunkHeaders,
  stripSkillFrontmatter,
} from '../lib/evolution-status.js';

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

/**
 * Issue #153: a clean, human rule diff for the 修改历史 timeline and 优化建议 drawer.
 *
 * It shows only added/removed rule lines with a `-`/`+` sign — no YAML frontmatter header,
 * no `@@ -a,b +c,d @@` hunk headers and no line-number gutter — so the operator reads prose
 * rule changes rather than config or patch noise.
 */
export function SkillRuleDiff(props: { before: string; after: string }): JSX.Element {
  const result = useMemo(
    () =>
      diffTextLines(
        stripHunkHeaders(stripSkillFrontmatter(props.before)),
        stripHunkHeaders(stripSkillFrontmatter(props.after)),
      ),
    [props.after, props.before],
  );
  const changed = result.lines.filter(
    (line) => line.type === 'del' || line.type === 'ins',
  );
  if (changed.length === 0) {
    return (
      <p
        data-skill-rule-diff="empty"
        className="rounded-lg bg-surface-sunken px-2 py-1.5 font-body-sm text-body-sm text-text-secondary"
      >
        规则没有变化
      </p>
    );
  }
  return (
    <div
      data-skill-rule-diff="true"
      className="max-h-64 space-y-0.5 overflow-y-auto rounded-lg border border-border bg-surface p-2 font-mono-sm text-mono-sm leading-relaxed"
    >
      {changed.map((line, index) => (
        <div
          key={`${String(index)}-${line.type}`}
          data-rule-line={line.type}
          className={`flex gap-1 rounded px-1 ${
            line.type === 'del'
              ? 'bg-danger-soft/60 text-danger-ink'
              : 'bg-success-soft/40 text-success-ink'
          }`}
        >
          <span className="shrink-0 select-none font-bold">{line.type === 'del' ? '-' : '+'}</span>
          <span className="whitespace-pre-wrap break-words">{line.text}</span>
        </div>
      ))}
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

/** Shared version-action wiring: App provides it via context so StepModifyHistoryPanel stays lean. */
export interface SkillVersionActions {
  /** Issue #153: restore one historical version (behind ConfirmDialog in the panel). */
  onRollbackVersion?(nodeId: string, versionId: string): Promise<void> | void;
  /** Issue #153: reset the node's active custom variant back to the initial default skill. */
  onRestoreBase?(nodeId: string, activeVersionId: string): Promise<void> | void;
}

export const SkillVersionActionsContext = createContext<SkillVersionActions | undefined>(
  undefined,
);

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
