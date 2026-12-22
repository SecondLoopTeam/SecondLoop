import { useMemo, useState } from 'react';
import type {
  SkillEvolutionNodeState,
  SkillPackageDiff,
  SkillVariantPackage,
  SkillVariantSnapshot,
} from '@secondloop/core';
import { diffSkillVariants } from '@secondloop/core';
import { diffText } from '../lib/textDiff.js';
import type { TextDiffSegment } from '../lib/textDiff.js';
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

function segmentClass(type: TextDiffSegment['type']): string | undefined {
  if (type === 'del') return 'rounded-[3px] bg-danger-soft text-danger-ink line-through';
  if (type === 'ins') return 'rounded-[3px] bg-success-soft text-success-ink';
  return undefined;
}

function DiffSegments(props: { segments: readonly TextDiffSegment[] }) {
  return (
    <>
      {props.segments.map((segment, index) => (
        <span key={`${String(index)}-${segment.type}`} className={segmentClass(segment.type)}>
          {segment.text}
        </span>
      ))}
    </>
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

function ScriptDiffDetails(props: { row: ScriptDiffRow }) {
  const { row } = props;
  const updatedDiff =
    row.change === 'updated' ? diffText(row.before ?? '', row.after ?? '') : null;
  return (
    <details
      data-script-change={row.change}
      data-script-name={row.name}
      className="rounded-lg border border-border bg-surface-sunken/50 px-2 py-1.5"
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 font-label-md text-label-md text-text-primary">
        <span className="min-w-0 flex-1 truncate font-mono-sm text-mono-sm">{row.name}</span>
        <span
          data-script-change-badge={row.change}
          className={`shrink-0 rounded px-1.5 py-0.5 font-label-sm text-label-sm ${CHANGE_BADGE_CLASS[row.change]}`}
        >
          {CHANGE_LABEL[row.change]}
        </span>
      </summary>
      {updatedDiff?.degraded === true ? (
        <p
          data-skill-diff-degraded="true"
          className="mt-1.5 font-body-sm text-body-sm text-warning-ink"
        >
          内容过长，已按行块展示
        </p>
      ) : null}
      <div className="mt-1.5 max-h-[180px] overflow-x-auto overflow-y-auto rounded-md border border-border/70 bg-surface p-2">
        {updatedDiff !== null ? (
          <pre className="whitespace-pre-wrap break-words font-mono-sm text-mono-sm leading-relaxed text-text-primary">
            <DiffSegments segments={updatedDiff.segments} />
          </pre>
        ) : (
          <pre
            className={`whitespace-pre-wrap break-words font-mono-sm text-mono-sm leading-relaxed ${
              row.change === 'added' ? 'text-success-ink' : 'text-danger-ink'
            }`}
          >
            {(row.change === 'added' ? row.after : row.before) ?? ''}
          </pre>
        )}
      </div>
    </details>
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
  const beforeMarkdown = props.before?.skillMarkdown ?? '';
  const afterMarkdown = props.after?.skillMarkdown ?? '';
  const markdownDiff = useMemo(
    () => (resolved.skillMarkdownChanged ? diffText(beforeMarkdown, afterMarkdown) : null),
    [afterMarkdown, beforeMarkdown, resolved.skillMarkdownChanged],
  );
  const scriptRows = useMemo(
    () => scriptDiffRows(props.before, props.after, resolved),
    [props.after, props.before, resolved],
  );
  const hasScriptChanges = scriptRows.length > 0;

  return (
    <div data-skill-package-diff="true" className="space-y-2">
      {props.baseVariant === undefined ? null : (
        <p
          data-evolution-base-variant="true"
          title="本次运行实际版本"
          className="rounded-lg border border-border bg-surface-sunken/50 px-2 py-1 font-body-sm text-body-sm text-text-secondary"
        >
          本次运行实际版本（对比基线为生效前草稿）
        </p>
      )}
      {markdownDiff === null ? (
        <p
          data-skill-markdown-diff="unchanged"
          className="font-body-sm text-body-sm text-text-muted"
        >
          规范正文未改动
        </p>
      ) : (
        <details
          open
          data-skill-markdown-diff="changed"
          className="rounded-lg border border-border bg-surface-sunken/50 px-2 py-1.5"
        >
          <summary className="cursor-pointer whitespace-nowrap font-label-md text-label-md text-text-primary">
            规范正文改动（共 {String(markdownDiff.count)} 处）
          </summary>
          {markdownDiff.degraded ? (
            <p
              data-skill-diff-degraded="true"
              className="mt-1.5 font-body-sm text-body-sm text-warning-ink"
            >
              内容过长，已按行块展示
            </p>
          ) : null}
          <div className="mt-1.5 max-h-[220px] overflow-x-auto overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border/70 bg-surface p-2 font-body-sm text-body-sm leading-relaxed text-text-primary">
            <DiffSegments segments={markdownDiff.segments} />
          </div>
        </details>
      )}

      {hasScriptChanges ? (
        <div data-skill-script-diff="true" className="space-y-1.5">
          <p className="font-label-md text-label-md text-text-secondary">
            随附脚本改动（{String(scriptRows.length)} 个文件）
          </p>
          <ul className="space-y-1.5">
            {scriptRows.map((row) => (
              <li key={`${row.change}-${row.name}`}>
                <ScriptDiffDetails row={row} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {markdownDiff === null && !hasScriptChanges ? (
        <p data-skill-diff-empty="true" className="font-body-sm text-body-sm text-text-muted">
          没有内容差异
        </p>
      ) : null}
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
          className="space-y-2 rounded-xl border border-accent/30 bg-accent-soft/30 p-space-md"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5 font-label-md text-label-md text-accent-ink">
              <Icon name="auto_awesome" size={14} />
              <span>已自动优化</span>
            </div>
            <button
              type="button"
              data-evolution-action="restore"
              disabled={submitting !== null || props.onRestore === undefined}
              onClick={() => void runAction('restore', props.onRestore === undefined ? undefined : () => props.onRestore?.(props.nodeId))}
              className="flex h-7 items-center justify-center gap-1 rounded-lg border border-accent/40 bg-surface px-2.5 font-label-sm text-label-sm text-accent-ink hover:bg-accent-soft/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:opacity-40"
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
              disabled={submitting !== null || props.onAccept === undefined}
              onClick={() =>
                void runAction(
                  'accept',
                  props.onAccept === undefined ? undefined : () => props.onAccept?.(pending.id),
                )
              }
              className="flex h-7 items-center justify-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:opacity-40"
            >
              {submitting === 'accept' ? '采纳中…' : '采纳'}
            </button>
            <button
              type="button"
              data-evolution-action="reject"
              disabled={submitting !== null || props.onReject === undefined}
              onClick={() =>
                void runAction(
                  'reject',
                  props.onReject === undefined ? undefined : () => props.onReject?.(pending.id),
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
