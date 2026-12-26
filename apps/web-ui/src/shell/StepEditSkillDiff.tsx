import { useMemo } from 'react';
import type { SkillDiffFile, SkillPackageDiff, SkillVariantSnapshot } from '@secondloop/core';
import { SkillPackageDiffView } from './SkillEvolutionPanel.js';

/**
 * Issue #147 · 单步技能改动统一对比外壳。
 *
 * 「AI 修改步骤」抽屉里承载两类用户单步修改：
 * - B1 主动指令修改（`manual`）：对比区来自 dry-run 的 `fieldChanges`，先投影成 before/after 快照；
 * - B2 按报错修复（`failure_diagnosis`）：来自 `skill_diff_confirm` 交互卡的逐文件摘要。
 *
 * 两者都复用 {@link SkillPackageDiffView} 的增删行级 Diff 底座，外层只负责标注来源徽章，
 * 从而消除「一套红绿行级 Diff、另一套改前/改后纯文本块」的割裂感。来源徽章只用既有
 * Design Token（`accent-soft/accent-ink` 与 `surface-sunken/text-text-secondary`），
 * 明暗双主题对比度均 ≥ 4.5:1。
 */
export type StepEditDiffSource = 'manual' | 'failure_diagnosis';

interface SourceBadge {
  label: string;
  className: string;
}

const SOURCE_BADGE: Record<StepEditDiffSource, SourceBadge> = {
  manual: { label: 'AI 指令修改', className: 'bg-accent-soft text-accent-ink' },
  failure_diagnosis: { label: '按报错修复', className: 'bg-surface-sunken text-text-secondary' },
};

/**
 * The source badge reused by both the diff body and the drawer top bar (Issue #147 P1-5), so a
 * B1 edit that only touches config/model/ports still tells the operator where the change came
 * from even when there is no SKILL.md diff to show.
 */
export function StepEditSourceBadge(props: { source: StepEditDiffSource }) {
  const badge = SOURCE_BADGE[props.source];
  return (
    <span
      data-step-edit-diff-source={props.source}
      className={`inline-flex shrink-0 items-center rounded px-2 py-0.5 font-label-sm text-label-sm font-medium ${badge.className}`}
    >
      {badge.label}
    </span>
  );
}

interface SnapshotPair {
  before: SkillVariantSnapshot;
  after: SkillVariantSnapshot;
  diff: SkillPackageDiff;
}

const EMPTY_SNAPSHOT: SkillVariantSnapshot = { skillMarkdown: '', scripts: {} };
const EMPTY_DIFF: SkillPackageDiff = {
  skillMarkdownChanged: false,
  scripts: { added: [], updated: [], removed: [] },
};

/** The interaction-card contract caps each excerpt at 4000 chars (Issue #147 P1-6). */
const EXCERPT_LIMIT = 4000;

/**
 * Convert a `skill_diff_confirm` card's per-file summaries into the snapshot pair the shared
 * diff base understands. Cards only carry the *changed* files, so the resulting diff names
 * exactly those files; an excerpt is the full body for a small change and a bounded excerpt
 * for a large one (the card caps it at 4000 chars), which is all the read-only confirm needs.
 */
export function cardFilesToSnapshots(files: readonly SkillDiffFile[]): SnapshotPair {
  const beforeScripts: Record<string, string> = {};
  const afterScripts: Record<string, string> = {};
  const scripts: SkillPackageDiff['scripts'] = { added: [], updated: [], removed: [] };
  let beforeMarkdown = '';
  let afterMarkdown = '';
  let skillMarkdownChanged = false;
  for (const file of files) {
    if (file.path === 'SKILL.md') {
      skillMarkdownChanged = true;
      if (file.change !== 'added') beforeMarkdown = file.beforeExcerpt ?? '';
      if (file.change !== 'removed') afterMarkdown = file.afterExcerpt ?? '';
      continue;
    }
    const name = file.path.startsWith('scripts/')
      ? file.path.slice('scripts/'.length)
      : file.path;
    if (file.change === 'added') {
      afterScripts[name] = file.afterExcerpt ?? '';
      scripts.added.push(name);
    } else if (file.change === 'removed') {
      beforeScripts[name] = file.beforeExcerpt ?? '';
      scripts.removed.push(name);
    } else {
      beforeScripts[name] = file.beforeExcerpt ?? '';
      afterScripts[name] = file.afterExcerpt ?? '';
      scripts.updated.push(name);
    }
  }
  return {
    before: { skillMarkdown: beforeMarkdown, scripts: beforeScripts },
    after: { skillMarkdown: afterMarkdown, scripts: afterScripts },
    diff: { skillMarkdownChanged, scripts },
  };
}

/** File paths whose excerpt hit the 4000-char cap, so their diff may be incomplete. */
export function truncatedExcerptPaths(files: readonly SkillDiffFile[]): string[] {
  return files
    .filter(
      (file) =>
        (file.beforeExcerpt?.length ?? 0) >= EXCERPT_LIMIT ||
        (file.afterExcerpt?.length ?? 0) >= EXCERPT_LIMIT,
    )
    .map((file) => file.path);
}

/**
 * Issue #147 P2-3: a discriminated union instead of "guess by `files !== undefined` + cast `diff`".
 * B2 always supplies `files`; B1 supplies snapshots and (optionally) a pre-computed diff. The
 * absence of `diff` no longer masquerades as a `SkillPackageDiff` via an unsafe type assertion.
 */
export type StepEditSkillDiffProps =
  | {
      source: StepEditDiffSource;
      /** B2: the `skill_diff_confirm` card's per-file summaries. */
      files: readonly SkillDiffFile[];
      before?: undefined;
      after?: undefined;
      diff?: undefined;
    }
  | {
      source: StepEditDiffSource;
      /** B1: the pre-change snapshot projected from `fieldChanges`. */
      before?: SkillVariantSnapshot | undefined;
      /** B1: the post-change snapshot projected from `fieldChanges`. */
      after?: SkillVariantSnapshot | undefined;
      /** B1: an optional pre-computed diff (otherwise the pure comparer derives one). */
      diff?: SkillPackageDiff | undefined;
      files?: undefined;
    };

export function StepEditSkillDiff(props: StepEditSkillDiffProps) {
  const isFailure = props.files !== undefined;
  const pair = useMemo<SnapshotPair>(() => {
    if (props.files !== undefined) return cardFilesToSnapshots(props.files);
    return {
      before: props.before ?? EMPTY_SNAPSHOT,
      after: props.after ?? EMPTY_SNAPSHOT,
      diff: props.diff ?? EMPTY_DIFF,
    };
  }, [props.files, props.before, props.after, props.diff]);

  const truncated = isFailure ? truncatedExcerptPaths(props.files) : [];

  return (
    <div
      data-step-edit-skill-diff={props.source}
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-2"
    >
      <div className="flex shrink-0 flex-col gap-1">
        <div className="flex items-center gap-1.5">
          <StepEditSourceBadge source={props.source} />
          <span className="truncate font-label-sm text-label-sm text-text-secondary">
            技能正文 / 脚本改动
          </span>
        </div>
        {isFailure ? (
          <div className="flex flex-col gap-1">
            <span
              data-step-edit-excerpt-note="true"
              className="font-label-sm text-label-sm text-text-secondary"
            >
              差异摘要预览（单文件最多展示 4000 字符）
            </span>
            {truncated.length === 0 ? null : (
              <span
                data-step-edit-excerpt-truncated="true"
                className="break-words rounded bg-stale-soft px-1.5 py-0.5 font-label-sm text-label-sm text-stale-ink"
              >
                以下文件内容可能已截断（仅展示前 4000 字符）：{truncated.join('、')}
              </span>
            )}
          </div>
        ) : null}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <SkillPackageDiffView
          before={pair.before}
          after={pair.after}
          {...(props.files !== undefined ? { diff: pair.diff } : {})}
        />
      </div>
    </div>
  );
}
