import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  FieldChange,
  InteractionAnswerV1,
  PortSpec,
  SkillVariantApplySummary,
  SkillVariantSnapshot,
  StepEditAppliedPayload,
} from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { getWorkbench } from '../api.js';
import { StepEditSkillDiff, StepEditSourceBadge } from './StepEditSkillDiff.js';
import { useStepEditTaskStream } from './useStepEditTaskStream.js';
import { formatClock, formatStageDuration, initStepEditView, isEmptyChange } from './step-edit-types.js';
import type { StepEditAppliedFixResult, StepEditStage, StepEditView } from './step-edit-types.js';
import { InteractionCard } from './interaction-cards/InteractionCard.js';
import { alignmentInstruction, alignmentItemSentence } from './step-edit-alignment.js';
import type { AlignmentItem } from './step-edit-alignment.js';

/**
 * The right-hand 「AI 修改步骤」 drawer (Issue #82 WP2A).
 *
 * A fixed 400px, full-height docked drawer with four states — input, running, preview and
 * recovery — restored pixel-for-pixel from the frozen screens 2/3. It is purely presentational
 * over a {@link StepEditView}: the wrapper `StepEditDrawer` owns the SSE hook and data calls,
 * while `StepEditDrawerView` (exported, testable) renders whatever view it is handed. That split
 * is what lets the four states, the thinking-vs-heartbeat branch, the empty-change card and the
 * 409 recovery all be pinned in unit tests without an EventSource.
 *
 * Red lines honoured here:
 * - no hard-coded colour literals — every ink/fill is a `theme.css` semantic token;
 * - secondary/todo copy uses the semantic muted-ink token, never a literal grey hex or a
 *   parent opacity dim;
 * - solid primary buttons and the ready badge use `bg-accent-solid` + white;
 * - no percentage bar and no ETA anywhere, only real counts and a monospace `mm:ss`.
 */

const DEFAULT_EXAMPLES = [
  '增加反爬重试与 30s 超时',
  '补充提取商品规格与库存字段',
  '输出改用 JSON 数组并去重',
];

export interface StepEditDrawerProps {
  graphId: string;
  nodeId: string;
  nodeLabel: string;
  open: boolean;
  /** `edit` (the #82 single-step flow) or `alignment` (the Issue #83 unified warning entry). */
  mode?: 'edit' | 'alignment';
  /** Prefilled instruction (alignment entries derive one automatically). */
  initialInstruction?: string;
  /** The draft revision to generate against; fetched from the workbench when omitted. */
  baseRevision?: number;
  /** Operator token; the hook defaults to the injected page token. */
  token?: string;
  examples?: string[];
  /** The misaligned field groups the alignment view lists (precomputed from `validateTypes`). */
  alignmentItems?: AlignmentItem[];
  /** The node id the alignment entry focused (from a card click); highlights one row. */
  focusAlignmentNodeId?: string;
  /** Node id → label, used to group the applied-diff view. */
  nodeLabels?: Readonly<Record<string, string>>;
  /** Node id → kind, used to group the applied-diff view into 本步 / 产物 / 下游步骤. */
  nodeKinds?: Readonly<Record<string, string>>;
  /** The edited step's declared ports, shown in the 「字段声明」 tab. */
  nodeInputs?: PortSpec[];
  nodeOutputs?: PortSpec[];
  /** The sync toggle's initial state (defaults on). */
  syncDownstream?: boolean;
  /** A previously applied batch re-opened by 「查看改动」 when no live task is recoverable. */
  appliedSnapshot?: StepEditAppliedPayload | null;
  onClose(): void;
  onOpenNodeDetail(): void;
  /** Called after a manual preview apply (so WP2B can highlight the node and support ⌘Z). */
  onApplied?(applySummary?: SkillVariantApplySummary): void;
  /** Called when an auto-apply batch lands (`applied` event) so the shell reloads + toasts. */
  onAutoApplied?(payload: StepEditAppliedPayload): void;
  /** Issue #95: a diagnosis skill_diff_confirm apply landed; the shell reloads the draft + run. */
  onFixApplied?(result: StepEditAppliedFixResult): void;
  /** Issue #95: 「恢复上一版」 succeeded; the shell reloads the draft. */
  onRestored?(): void;
  /** 「仅同步字段声明」 in alignment mode: compute + write the declaration-only mutations (0 LLM). */
  onFieldSync?(items: AlignmentItem[]): void;
  /** 「重跑下游刷新产物」 in the applied footer. */
  onRerunDownstream?(): void;
  /** 「一键撤销本组联动」 in the applied footer. */
  onUndoLinked?(): void;
  /**
   * Called immediately whenever the task state may have changed (action success or stream
   * transition), so the canvas badge and mini capsule refresh without waiting for the poll.
   */
  onTaskStateChange?(): void;
  /**
   * Issue #120 §2: before the preview dry-run leaves, flush the shell's pending layout
   * debounce and snapshot the canvas. May return the converged revision to use.
   */
  onBeforePreview?(): Promise<number | undefined> | number | undefined;
  /** Issue #120 §2: whether this drawer currently holds a pending preview layout. */
  onLayoutHoldChange?(held: boolean): void;
}

export interface StepEditDrawerViewProps {
  view: StepEditView;
  nodeLabel: string;
  baseRevision: number;
  /** Prefilled instruction for the input state (e.g. an MCP drift re-adapt hint). */
  initialInstruction?: string;
  mode?: 'edit' | 'alignment';
  busy?: boolean;
  actionError?: string | null;
  streamError?: string | null;
  /** Whether the SSE event stream is currently connected; used to warn when it drops. */
  connected?: boolean;
  /** The last apply was refused with a 409 — show the conflict recovery, never overwrite. */
  conflict?: boolean;
  examples?: string[];
  /** Whether 「同步联动下游步骤和产物」 is on (defaults on). */
  syncDownstream?: boolean;
  alignmentItems?: AlignmentItem[];
  focusAlignmentNodeId?: string;
  nodeLabels?: Readonly<Record<string, string>>;
  nodeKinds?: Readonly<Record<string, string>>;
  nodeInputs?: PortSpec[];
  nodeOutputs?: PortSpec[];
  onStart(instruction: string): void;
  /** Start an auto-apply subtree task from the alignment view (✨ AI 自动对齐下游). */
  onStartAlignment?(instruction: string): void;
  /** Write the declaration-only mutations for the given alignment items (0 LLM). */
  onFieldSync?(items: AlignmentItem[]): void;
  onSyncDownstreamChange?(next: boolean): void;
  onRerunDownstream?(): void;
  onUndoLinked?(): void;
  onStop(): void;
  onContinueWith(instruction: string): void;
  onRetry(instruction: string): void;
  /** Conflict recovery: abandon the stale task and regenerate from the edited instruction. */
  onRegenerate(instruction: string): void;
  onDiscard(): void;
  onApply(): void;
  /** Issue #147 A4: retry settling a task whose draft is already applied. */
  onRetryFinalize?(): void;
  onClose(): void;
  onOpenNodeDetail(): void;
  /** Issue #95: submit an interaction card answer (direction card / skill diff card). */
  onRespondInteraction?(cardId: string, answer: InteractionAnswerV1): void | Promise<void>;
  /** Issue #95: skip the interaction card. */
  onSkipInteraction?(cardId: string): void | Promise<void>;
  /** Issue #95: 「恢复上一版」. Returns `false` on failure so the button can stay retryable. */
  onRestorePrevious?(): void | boolean | Promise<void | boolean>;
  /** Issue #95: a card respond/skip request is in flight. */
  interactionBusy?: boolean;
  /** Issue #95: 「恢复上一版」 is in flight. */
  restoring?: boolean;
  /** Issue #95: human restore error (never raw JSON/stack). */
  restoreError?: string | null;
}

// --- shared visual atoms ------------------------------------------------------------------

const ACCENT_TAG = 'bg-accent-soft text-accent-ink';
const SUCCESS_TAG = 'bg-success-soft text-success-ink';
const WARNING_TAG = 'bg-warning-soft text-warning-ink';

function StageDot(props: {
  stage: StepEditStage;
  /** The task is halted (stopped / failed / paused / conflict): never pulse like it is running. */
  halted?: boolean;
  /** Amber for repair-pause / conflict / validating, neutral otherwise. */
  haltedTone?: 'neutral' | 'amber';
}) {
  const { stage, halted = false, haltedTone = 'neutral' } = props;
  if (stage.status === 'done') {
    return (
      <span className="relative z-10 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-success-solid text-white">
        <Icon name="check" size={12} />
      </span>
    );
  }
  if (stage.status === 'warning') {
    return (
      <span className="relative z-10 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-warning-soft text-warning-ink">
        <Icon name="error" size={13} />
      </span>
    );
  }
  if (stage.status === 'active') {
    if (halted) {
      const amber = haltedTone === 'amber';
      return (
        <span
          data-stage-dot-halted="true"
          className={`relative z-10 flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${
            amber ? 'bg-warning-soft' : 'bg-surface-sunken'
          }`}
        >
          <span className={`h-2 w-2 rounded-full ${amber ? 'bg-warning' : 'bg-text-muted'}`} />
        </span>
      );
    }
    const amber = stage.key === 'validating';
    return (
      <span
        className={`relative z-10 flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${
          amber ? 'bg-warning-soft' : 'bg-accent-soft'
        }`}
      >
        <span
          className={`h-2 w-2 animate-pulse-dot rounded-full ${amber ? 'bg-warning' : 'bg-accent'}`}
        />
      </span>
    );
  }
  return (
    <span className="relative z-10 inline-block h-5 w-5 shrink-0 rounded-full border-[1.5px] border-border bg-surface" />
  );
}

/** The validating row's label, with the human repair-round suffix in plain language. */
function stageLabel(stage: StepEditStage, view: StepEditView, conflict: boolean): string {
  if (stage.key === 'validating') {
    if (conflict) return '校验与版本核对 · 检测到画布版本冲突 (409)';
    if (view.status === 'stopped') return '规则、契约与连线校验 · 已停止本次修改';
    if (view.status === 'failed') return '规则、契约与连线校验 · 生成中断';
    if (view.status === 'paused') return '规则、契约与连线校验 · 自动修复已暂停';
    if (stage.status === 'done') return stage.label;
    if (view.round > 1) return `${stage.label} · 第 ${view.round} 轮自动修复`;
  }
  return stage.label;
}

function StepTimeline(props: { view: StepEditView; conflict: boolean; variant: 'full' | 'compact' }) {
  const { view, conflict, variant } = props;
  const halted =
    conflict ||
    view.status === 'stopped' ||
    view.status === 'failed' ||
    view.status === 'paused';
  return (
    <ol
      className={variant === 'compact' ? 'space-y-2' : 'relative flex flex-col'}
      data-step-timeline={variant}
    >
      {view.stages.map((stage, index) => {
        const isLast = index === view.stages.length - 1;
        const duration = formatStageDuration(stage.durationMs);
        const label = stageLabel(stage, view, conflict);
        const muted = stage.status === 'pending';
        const labelTone =
          stage.status === 'warning'
            ? 'text-warning-ink'
            : muted
              ? 'text-text-muted'
              : 'text-text-primary';
        const nestedThinking =
          variant === 'full' && stage.key === 'drafting' && view.status === 'running';
        const repairNote =
          variant === 'full' &&
          stage.key === 'validating' &&
          stage.status === 'warning' &&
          view.status === 'running' &&
          view.repairReason !== null;
        return (
          <li
            key={stage.key}
            className={variant === 'compact' ? 'flex items-center gap-2.5' : 'relative flex gap-3.5 pb-5 last:pb-0'}
            data-stage-key={stage.key}
            data-stage-status={stage.status}
          >
            {variant === 'full' && !isLast ? (
              <div className="absolute bottom-0 left-[9px] top-5 w-px bg-border/70" />
            ) : null}
            <div className={variant === 'full' ? 'mt-0.5' : ''}>
              <StageDot
                stage={stage}
                halted={halted}
                haltedTone={
                  view.status === 'paused' || conflict || stage.key === 'validating'
                    ? 'amber'
                    : 'neutral'
                }
              />
            </div>
            <div className="min-w-0 flex-1">
              <div
                className="flex items-center justify-between gap-2"
                data-stage-header={stage.key}
              >
                <span
                  className={`font-label-md text-label-md ${labelTone} ${
                    stage.status === 'warning' ? 'font-semibold' : ''
                  } ${variant === 'full' && stage.key === 'ability' ? 'whitespace-nowrap' : ''}`}
                >
                  {label}
                </span>
                {variant === 'full' && duration !== null ? (
                  <span className="shrink-0 font-mono-sm text-mono-sm tabular-nums text-text-secondary">
                    {duration}
                  </span>
                ) : null}
              </div>
              {variant === 'full' && stage.meta !== undefined ? (
                <div className="mt-1.5" data-stage-meta-row={stage.key}>
                  <span className="inline-flex items-center rounded-lg border border-border/60 bg-surface-sunken px-2 py-0.5 font-mono-sm text-mono-sm text-text-secondary">
                    {stage.meta}
                  </span>
                </div>
              ) : null}
              {nestedThinking ? (
                <div className="mt-2.5">
                  <ThinkingPanel view={view} />
                </div>
              ) : null}
              {repairNote ? (
                <div className="mt-2.5">
                  <RepairLogPanel view={view} />
                </div>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The stage-2 reasoning panel, or — for a model that emits no reasoning — an honest received-
 * character heartbeat. Never both: a fabricated summary would lie about a non-thinking model.
 */
function ThinkingPanel(props: { view: StepEditView }) {
  const { view } = props;
  const hasReasoning = view.reasoning.trim() !== '';
  const [open, setOpen] = useState(true);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);

  useEffect(() => {
    if (!hasReasoning || !open) return;
    const node = bodyRef.current;
    if (node === null || !stickRef.current) return;
    node.scrollTop = node.scrollHeight;
  }, [view.reasoning, hasReasoning, open]);

  if (!hasReasoning) {
    return (
      <div
        className="flex w-fit items-center gap-2 rounded-lg border border-border/60 bg-surface-sunken px-2.5 py-1 font-mono-sm text-mono-sm text-text-secondary"
        data-step-heartbeat="true"
      >
        <span className="h-1.5 w-1.5 shrink-0 animate-pulse-dot rounded-full bg-accent" />
        <span>
          正在接收修改方案 · 已接收{' '}
          <span className="tabular-nums text-text-primary">{view.contentChars}</span> 字
        </span>
      </div>
    );
  }

  return (
    <div
      className="overflow-hidden rounded-lg border border-border/70 bg-surface-sunken"
      data-step-thinking="true"
    >
      <div className="flex items-center justify-between border-b border-border/50 px-2.5 py-1.5">
        <div className="flex items-center gap-1 text-accent-ink">
          <Icon name="auto_awesome" size={14} />
          <span className="font-label-sm text-label-sm">AI 思考摘要</span>
        </div>
        <button
          type="button"
          className="rounded px-1 font-label-sm text-label-sm text-text-secondary transition-colors hover:text-text-primary"
          onClick={() => setOpen((value) => !value)}
        >
          {open ? '收起' : '展开'}
        </button>
      </div>
      {open ? (
        <div
          ref={bodyRef}
          onScroll={(event) => {
            const node = event.currentTarget;
            stickRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
          }}
          className="max-h-[4.6em] overflow-y-auto whitespace-pre-wrap px-2.5 py-2 font-mono-sm text-mono-sm leading-relaxed text-text-secondary"
        >
          {view.reasoning}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The stage-3 repair note: the human reason as an amber card, with a collapsible per-round log.
 * Only rendered while the task is actively repairing — the recovery states show their own banner.
 */
function RepairLogPanel(props: { view: StepEditView }) {
  const { view } = props;
  const [open, setOpen] = useState(false);
  return (
    <div
      className="flex flex-col gap-1.5 rounded-lg border border-warning-soft bg-warning-soft/40 p-2.5 text-warning-ink"
      data-step-repair-note="true"
    >
      <p className="font-body-sm text-body-sm leading-relaxed">
        {view.repairReason ?? '校验发现问题，正在自动修复…'}
      </p>
      {view.roundLog.length > 0 ? (
        <>
          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            className="w-fit font-label-sm text-label-sm underline-offset-2 hover:underline"
          >
            {open ? '收起' : '查看'}轮次详情
          </button>
          {open ? (
            <ul className="space-y-1 border-l-2 border-warning-soft pl-3 font-body-sm text-body-sm">
              {view.roundLog.map((entry) => (
                <li key={`${String(entry.round)}-${entry.reason}`}>
                  第 {entry.round} 轮：{entry.reason}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

// --- field-diff helpers (preview) ---------------------------------------------------------
function groupByScope(changes: FieldChange[]): Map<string, FieldChange[]> {
  const map = new Map<string, FieldChange[]>();
  for (const change of changes) {
    const list = map.get(change.scope) ?? [];
    list.push(change);
    map.set(change.scope, list);
  }
  return map;
}

/** Rebuild before/after variant snapshots from the instruction+script field changes. */
function instructionSnapshots(changes: FieldChange[]): {
  before: SkillVariantSnapshot;
  after: SkillVariantSnapshot;
} {
  const before: { skillMarkdown: string; scripts: Record<string, string> } = {
    skillMarkdown: '',
    scripts: {},
  };
  const after: { skillMarkdown: string; scripts: Record<string, string> } = {
    skillMarkdown: '',
    scripts: {},
  };
  for (const change of changes) {
    if (change.label.startsWith('指令正文')) {
      before.skillMarkdown = typeof change.before === 'string' ? change.before : '';
      after.skillMarkdown = typeof change.after === 'string' ? change.after : '';
      continue;
    }
    const name = change.label.replace(/^动态脚本\s*/, '').trim();
    if (typeof change.before === 'string') before.scripts[name] = change.before;
    if (typeof change.after === 'string') after.scripts[name] = change.after;
  }
  return { before, after };
}

function summarizeValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value === '' ? '（空）' : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * A port's `dataType` is a `DataTypeSpec` object (`media/cardinality/...`) on the wire, never a
 * bare string — rendering it directly would print `[object Object]`. Show the media kind, or
 * fall back to the JSON summary for an unexpected shape.
 */
function describeDataType(dataType: unknown): string {
  if (dataType === null || dataType === undefined) return '';
  if (typeof dataType === 'string') return dataType;
  if (typeof dataType === 'object') {
    const media = (dataType as { media?: unknown }).media;
    if (typeof media === 'string' && media !== '') return media;
  }
  return summarizeValue(dataType);
}

interface DisplayTag {
  text: string;
  className: string;
}

/** The impact chips above the diff, derived from what actually changed. */
function impactTags(changes: FieldChange[], modelNotices: string[]): DisplayTag[] {
  const tags: DisplayTag[] = [];
  if (changes.some((c) => c.scope === 'variantSource' && c.kind === 'add')) {
    tags.push({ text: '已自动转为本流程定制', className: ACCENT_TAG });
  }
  if (
    modelNotices.length > 0 ||
    changes.some((c) => c.scope === 'models' && c.label.includes('保留你的手动指定模型'))
  ) {
    tags.push({ text: '已保护你的手动指定模型', className: SUCCESS_TAG });
  }
  const edgeCount = changes.filter((c) => c.scope === 'edges').length;
  if (edgeCount > 0) {
    tags.push({ text: `${String(edgeCount)} 处下游连线提示`, className: WARNING_TAG });
  }
  return tags;
}

function PortsBlock(props: { changes: FieldChange[] }) {
  return (
    <section
      className="overflow-hidden rounded-xl border border-border bg-surface"
      data-step-diff-section="ports"
    >
      <div className="border-b border-border bg-surface-sunken px-2.5 py-1.5 font-label-sm text-label-sm font-semibold text-text-primary">
        端口变化
      </div>
      <div className="divide-y divide-border/40 font-mono-sm text-mono-sm">
        {props.changes.map((change, index) => {
          const tone =
            change.kind === 'add'
              ? 'text-success-ink'
              : change.kind === 'remove'
                ? 'text-danger-ink'
                : 'text-warning-ink';
          const prefix = change.kind === 'add' ? '+' : change.kind === 'remove' ? '-' : '~';
          const shape = (change.after ?? change.before) as { label?: string; dataType?: unknown } | null;
          const slot = shape?.label ?? describeDataType(shape?.dataType);
          const dataType = describeDataType(shape?.dataType);
          return (
            <div
              key={`${change.label}-${String(index)}`}
              className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-2.5 py-1.5"
            >
              <span className={`min-w-0 break-words [overflow-wrap:anywhere] ${tone}`}>
                {prefix} {change.label}
                {slot === '' ? '' : ` · ${slot}`}
                {dataType === '' ? '' : ` (${dataType})`}
              </span>
              <span className={`shrink-0 rounded px-1.5 py-0.5 font-label-sm text-label-sm ${WARNING_TAG}`}>
                {change.kind === 'add' ? '新增' : change.kind === 'remove' ? '移除' : '调整'}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Long or multi-line config values would squeeze a side-by-side `旧值 → 新值` row into an
 * unreadable strip — or push it straight past the 400px drawer edge. Past this many characters,
 * or as soon as a value spans lines, the row switches to the stacked 旧值/新值 block below
 * (mirrors HistoryDrawer) so long Prompts, JSON blobs and long URLs/tokens stay fully readable.
 */
const CONFIG_INLINE_MAX_CHARS = 24;

function configChangeNeedsBlock(beforeText: string, afterText: string): boolean {
  return (
    Math.max(beforeText.length, afterText.length) > CONFIG_INLINE_MAX_CHARS ||
    beforeText.includes('\n') ||
    afterText.includes('\n')
  );
}

function ConfigModelsBlock(props: { changes: FieldChange[] }) {
  const config = props.changes.filter((c) => c.scope === 'config');
  const models = props.changes.filter((c) => c.scope === 'models');
  return (
    <section
      className="space-y-2 rounded-xl border border-border bg-surface p-2.5"
      data-step-diff-section="config-models"
    >
      <div className="font-label-sm text-label-sm font-semibold text-text-primary">
        配置参数与模型槽位
      </div>
      {config.map((change, index) => {
        const beforeText = summarizeValue(change.before);
        const afterText = summarizeValue(change.after);
        if (configChangeNeedsBlock(beforeText, afterText)) {
          // Long / multi-line value: stack 旧值 over 新值 so neither is crushed into a strip.
          return (
            <div
              key={`${change.label}-${String(index)}`}
              className="flex flex-col gap-1"
              data-step-config-change={change.kind}
              data-step-config-long="true"
            >
              <span className="min-w-0 break-words font-mono-sm text-mono-sm text-text-secondary [overflow-wrap:anywhere]">
                {change.label}
              </span>
              <div className="flex max-h-[240px] flex-col gap-1 overflow-y-auto rounded-lg border border-border/40 bg-surface-sunken/60 p-2 font-mono-sm text-mono-sm">
                <div className="flex items-start gap-1.5 text-text-secondary">
                  <span className="w-6 shrink-0 font-sans font-label-sm text-label-sm text-text-secondary">
                    旧值
                  </span>
                  <span className="min-w-0 whitespace-pre-wrap break-all">{beforeText}</span>
                </div>
                <div className="flex items-start gap-1.5 text-text-primary">
                  <span className="w-6 shrink-0 font-sans font-label-sm text-label-sm font-medium text-accent">
                    新值
                  </span>
                  <span className="min-w-0 whitespace-pre-wrap break-all font-semibold">{afterText}</span>
                </div>
              </div>
            </div>
          );
        }
        return (
          <div
            key={`${change.label}-${String(index)}`}
            className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 font-mono-sm text-mono-sm tabular-nums"
            data-step-config-change={change.kind}
            data-step-config-long="false"
          >
            <span className="min-w-0 break-words text-text-secondary [overflow-wrap:anywhere]">
              {change.label}
            </span>
            <span className="flex min-w-0 flex-wrap items-baseline justify-end gap-1.5">
              <span className="min-w-0 break-all text-text-muted line-through">{beforeText}</span>
              <span className="text-text-muted">→</span>
              <span className="min-w-0 break-all font-semibold text-text-primary">{afterText}</span>
            </span>
          </div>
        );
      })}
      {models.length > 0 ? (
        <div className="space-y-1.5 border-t border-border/50 pt-1.5">
          {models.map((change, index) => {
            const before = change.before as { modelId?: string; protected?: boolean } | null | undefined;
            const after = change.after as { modelId?: string; protected?: boolean } | null | undefined;
            const protectedModel = after?.protected === true || change.label.includes('保留你的手动指定模型');
            // `null`/`undefined` on one side means the slot had no binding at all; an absent
            // `modelId` means the slot exists but leans on the step's default model.
            const beforeModel = before == null ? null : (before.modelId ?? '默认模型');
            const afterModel = after == null ? null : (after.modelId ?? '默认模型');
            const swapped =
              beforeModel !== null && afterModel !== null && beforeModel !== afterModel;
            return (
              <div
                key={`${change.label}-${String(index)}`}
                className={`flex items-start gap-1.5 font-body-sm text-body-sm ${
                  protectedModel ? 'text-success-ink' : 'text-text-secondary'
                }`}
                data-step-model-change={protectedModel ? 'protected' : 'changed'}
                data-step-model-swap={swapped ? 'true' : 'false'}
              >
                <Icon
                  name={protectedModel ? 'verified_user' : 'tune'}
                  size={14}
                  className="mt-0.5 shrink-0"
                />
                <div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                  {swapped ? (
                    <div className="flex flex-col gap-0.5">
                      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
                        <span className="min-w-0 break-all text-text-muted line-through">
                          {beforeModel}
                        </span>
                        <span className="text-text-muted">→</span>
                        <span className="min-w-0 break-all font-semibold text-text-primary">
                          {afterModel}
                        </span>
                      </span>
                      <span className="break-words text-text-secondary">{change.label}</span>
                    </div>
                  ) : (
                    <span className={after == null ? 'line-through' : undefined}>
                      {afterModel ?? beforeModel ?? '默认模型'} · {change.label}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

function SimpleDiffSection(props: {
  title: string;
  scope: string;
  changes: FieldChange[];
}) {
  return (
    <section
      className="space-y-1.5 rounded-xl border border-border bg-surface p-2.5"
      data-step-diff-section={props.scope}
    >
      <div className="font-label-sm text-label-sm text-text-secondary">{props.title}</div>
      {props.changes.map((change, index) => (
        <div
          key={`${change.label}-${String(index)}`}
          className="flex flex-wrap items-center gap-2 font-body-sm text-body-sm"
        >
          <span className="min-w-0 break-words text-text-secondary [overflow-wrap:anywhere]">
            {change.label}
          </span>
          {change.before === null || change.before === undefined ? null : (
            <span className="min-w-0 break-words text-text-muted line-through [overflow-wrap:anywhere]">
              {summarizeValue(change.before)}
            </span>
          )}
          <span className="text-text-muted">→</span>
          <span className="min-w-0 break-words font-semibold text-text-primary [overflow-wrap:anywhere]">
            {summarizeValue(change.after)}
          </span>
        </div>
      ))}
    </section>
  );
}

function EdgesBlock(props: { changes: FieldChange[] }) {
  return (
    <section
      className="rounded-xl border border-border bg-warning-soft/40 p-2.5"
      data-step-diff-section="edges"
    >
      <div className="mb-1 flex items-center gap-1.5 font-label-sm text-label-sm font-semibold text-warning-ink">
        <Icon name="info" size={14} />
        <span>下游连线与类型诊断</span>
      </div>
      <ul className="space-y-1 font-body-sm text-body-sm text-warning-ink">
        {props.changes.map((change, index) => (
          <li
            key={`${change.label}-${String(index)}`}
            className="break-words [overflow-wrap:anywhere]"
          >
            {change.label}
          </li>
        ))}
      </ul>
    </section>
  );
}

function PreviewBody(props: { view: StepEditView }) {
  const grouped = useMemo(() => groupByScope(props.view.fieldChanges), [props.view.fieldChanges]);
  const name = grouped.get('name') ?? [];
  const instruction = grouped.get('instruction') ?? [];
  const ports = grouped.get('ports') ?? [];
  const configModels = [...(grouped.get('config') ?? []), ...(grouped.get('models') ?? [])];
  const variantSource = grouped.get('variantSource') ?? [];
  const edges = grouped.get('edges') ?? [];
  const tags = impactTags(props.view.fieldChanges, props.view.modelNotices);
  const snapshots = useMemo(() => instructionSnapshots(instruction), [instruction]);

  return (
    <div className="flex flex-col gap-3.5" data-step-preview="true">
      <div className="space-y-2.5 rounded-xl border border-border bg-surface-sunken/60 p-3">
        <p className="break-words font-body-sm text-body-sm leading-relaxed text-text-primary [overflow-wrap:anywhere]">
          {props.view.summary === '' ? 'AI 已生成修改方案。' : props.view.summary}
        </p>
        {tags.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {tags.map((tag) => (
              <span
                key={tag.text}
                className={`rounded px-2 py-0.5 font-label-sm text-label-sm ${tag.className}`}
              >
                {tag.text}
              </span>
            ))}
          </div>
        ) : null}
        {props.view.modelNotices.length > 0 ? (
          <ul data-step-model-notices="true" className="space-y-1">
            {props.view.modelNotices.map((notice) => (
              <li
                key={notice}
                className="flex min-w-0 items-start gap-1 font-body-sm text-body-sm text-success-ink"
              >
                <Icon name="verified_user" size={14} className="mt-0.5 shrink-0" />
                <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{notice}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="flex items-center gap-1.5" data-step-preview-source="true">
        <StepEditSourceBadge
          source={props.view.triggerKind === 'failure_diagnosis' ? 'failure_diagnosis' : 'manual'}
        />
        <span className="font-label-sm text-label-sm text-text-secondary">技能改动来源</span>
      </div>

      {name.length > 0 ? <SimpleDiffSection title="步骤名称" scope="name" changes={name} /> : null}

      {instruction.length > 0 ? (
        <section
          className="overflow-hidden rounded-xl border border-border bg-surface"
          data-step-diff-section="instruction"
        >
          <div className="border-b border-border bg-surface-sunken px-2.5 py-2 font-label-sm text-label-sm font-semibold text-text-primary">
            技能正文 / 脚本
          </div>
          <div className="max-h-[320px] overflow-y-auto p-2">
            <StepEditSkillDiff
              source={props.view.triggerKind === 'failure_diagnosis' ? 'failure_diagnosis' : 'manual'}
              before={snapshots.before}
              after={snapshots.after}
            />
          </div>
        </section>
      ) : null}

      {ports.length > 0 ? <PortsBlock changes={ports} /> : null}
      {configModels.length > 0 ? <ConfigModelsBlock changes={configModels} /> : null}
      {variantSource.length > 0 ? (
        <SimpleDiffSection title="步骤来源" scope="variantSource" changes={variantSource} />
      ) : null}
      {edges.length > 0 ? <EdgesBlock changes={edges} /> : null}
    </div>
  );
}

// --- the drawer body ----------------------------------------------------------------------

type DrawerState =
  | 'input'
  | 'running'
  /** Issue #95: failure-diagnosis triage in progress. */
  | 'diagnosing'
  /** Issue #95: a direction card is waiting for the operator. */
  | 'awaiting_input'
  | 'preview'
  | 'empty'
  | 'stopped'
  | 'failed'
  | 'paused'
  | 'conflict'
  | 'applied';

function resolveState(view: StepEditView, conflict: boolean): DrawerState {
  if (conflict) return 'conflict';
  if (view.status === 'idle') return 'input';
  if (view.status === 'diagnosing') return 'diagnosing';
  if (view.status === 'awaiting_input') return 'awaiting_input';
  if (view.status === 'running') return 'running';
  if (view.status === 'applied') return 'applied';
  if (view.status === 'ready') {
    // A skill diff confirm is a card flow regardless of whether the deterministic diff is empty.
    if (view.interactionCard !== null && view.interactionCard.kind === 'skill_diff_confirm') {
      return 'preview';
    }
    return isEmptyChange(view) ? 'empty' : 'preview';
  }
  return view.status;
}

const STATE_LABEL: Record<DrawerState, string> = {
  input: '输入态',
  running: '进行态',
  diagnosing: '诊断中',
  awaiting_input: '待你选择',
  preview: '预览态',
  empty: '无实质改动',
  stopped: '已停止',
  failed: '已中断',
  paused: '修复暂停',
  conflict: '版本冲突',
  applied: '已联动生效',
};

function formatFailureTone(state: DrawerState): string {
  if (state === 'failed') return 'border-danger/40 bg-danger-soft/50 text-danger-ink';
  return 'border-warning-soft bg-warning-soft/50 text-warning-ink';
}

const BANNER_COPY: Partial<Record<DrawerState, string>> = {
  stopped: '已停止本次修改',
  failed: '本次 AI 修改执行中断，已保留你的原始指令，可直接重试。',
  paused: '自动修复已暂停，已为你保留当前上下文，可继续尝试修复或调整需求后重试。',
  conflict: '你在画布上的最新改动已保存；本次 AI 修改方案基于旧版本已失效，请重新生成。',
  applied: '已自动联动生效，整组改动作为一条撤销快照落盘。',
};

// --- Issue #83 alignment / applied building blocks ---------------------------------------

/** A compact, honest 「同步联动下游」 toggle. Default on; off falls back to #82 single-step. */
function SyncToggle(props: {
  value: boolean;
  onChange?: (next: boolean) => void;
}) {
  const { value, onChange } = props;
  return (
    <label
      data-sync-downstream-toggle="true"
      data-sync-downstream-value={value ? 'on' : 'off'}
      className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-border/70 bg-surface-sunken px-3 py-2"
    >
      <span className="min-w-0">
        <span className="block font-label-md text-label-md text-text-primary">同步联动下游步骤和产物</span>
        <span className="block font-body-sm text-body-sm text-text-muted">
          {value ? '开启：一次性自动联动更新本步、下游产物与步骤（含脚本）' : '关闭：仅修改当前步骤（预览确认后生效）'}
        </span>
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={value}
        aria-label="同步联动下游步骤和产物"
        onClick={() => onChange?.(!value)}
        className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${value ? 'bg-accent-solid' : 'bg-border'}`}
      >
        <span
          className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all ${value ? 'left-[18px]' : 'left-0.5'}`}
        />
      </button>
    </label>
  );
}

/** The 「上下游联动对齐」 list, grouped upstream → target, with the two one-click actions. */
/** The 「上下游联动对齐」 list, grouped upstream → target. Actions live in the fixed footer. */
export function AlignmentListView(props: { items: AlignmentItem[]; focusNodeId?: string }) {
  const { items, focusNodeId } = props;
  const groups = new Map<string, AlignmentItem[]>();
  for (const item of items) {
    const list = groups.get(item.upstreamStepId) ?? [];
    list.push(item);
    groups.set(item.upstreamStepId, list);
  }

  return (
    <div className="flex flex-col gap-3" data-alignment-view="true">
      <div className="space-y-2 rounded-xl border border-warning-soft bg-warning-soft/30 p-3">
        <div className="flex items-center gap-1.5 font-label-md text-label-md text-warning-ink">
          <Icon name="warning" size={16} />
          <span>{items.length === 0 ? '上下游字段已对齐' : `发现 ${String(items.length)} 处上下游未对齐字段`}</span>
        </div>
        {items.length === 0 ? (
          <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
            当前画布没有需要同步的字段缺口，无需处理。
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {[...groups.entries()].map(([upstreamId, group]) => (
              <div key={upstreamId} data-alignment-group={upstreamId}>
                <div className="mb-1 font-label-sm text-label-sm text-text-secondary">
                  上游「{group[0]?.upstreamLabel ?? upstreamId}」
                </div>
                <ul className="space-y-1">
                  {group.map((item) => {
                    const focused = item.focusNodeId === focusNodeId;
                    return (
                      <li
                        key={item.key}
                        data-alignment-item={item.key}
                        data-alignment-focus={focused ? 'true' : undefined}
                        className={`rounded-lg border px-2 py-1.5 ${focused ? 'border-accent/40 bg-accent-soft/40' : 'border-border/60 bg-surface'}`}
                      >
                        <div className="flex items-center gap-1 font-body-sm text-body-sm text-text-primary">
                          <span className="shrink-0 text-text-muted">
                            {item.focusKind === 'artifact' ? '→ 产物' : '→ 下游步骤'}
                          </span>
                          <span className="min-w-0 truncate">{item.downstreamLabel}</span>
                        </div>
                        <div className="mt-0.5 font-mono-sm text-mono-sm text-warning-ink">
                          缺少 {item.missingFields.join('、')}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The two alignment actions, rendered in the drawer's fixed sticky footer (R2b P2-3) — never
 * inside the scroll area, so a long gap list cannot scroll the one-click fixes out of view.
 */
export function AlignmentActions(props: {
  items: AlignmentItem[];
  focusNodeId?: string;
  busy?: boolean;
  onStartAlignment?: (instruction: string) => void;
  onFieldSync?: (items: AlignmentItem[]) => void;
}) {
  const { items, focusNodeId } = props;
  const artifactItems = items.filter((item) => item.focusKind === 'artifact');
  const canFieldSync = artifactItems.length > 0;
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5" data-alignment-actions="true">
      <button
        type="button"
        data-alignment-action="ai"
        disabled={props.busy === true}
        onClick={() => props.onStartAlignment?.(alignmentInstruction(items, focusNodeId))}
        className="flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-accent-solid font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-50"
      >
        <Icon name="auto_awesome" size={16} />
        ✨ AI 自动对齐下游
      </button>
      <button
        type="button"
        data-alignment-action="field-sync"
        disabled={props.busy === true || !canFieldSync}
        title={canFieldSync ? '仅补齐字段声明，不触发任何模型调用' : '当前缺口需要 AI 处理（上游尚未产出这些字段）'}
        onClick={() => props.onFieldSync?.(artifactItems)}
        className="flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-surface font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-50"
      >
        仅同步字段声明
      </button>
      <p className="text-center font-body-sm text-body-sm text-text-muted">
        对齐视图始终联动下游；次操作只补齐字段声明（0 模型调用、一步撤销），不会重新运行
      </p>
    </div>
  );
}

function portFieldSummary(ports: PortSpec[]): Array<{ slot: string; fields: [string, string][] }> {
  return ports.map((port) => ({
    slot: port.slot,
    fields: Object.entries(port.dataType.requiredFields ?? {}),
  }));
}

/** The 「已联动生效 · 改动明细」 body: three lightweight tabs, no stacked duplication. */
function AppliedBody(props: {
  view: StepEditView;
  rootNodeId: string;
  nodeLabels: Readonly<Record<string, string>>;
  nodeKinds: Readonly<Record<string, string>>;
  nodeInputs: PortSpec[];
  nodeOutputs: PortSpec[];
  alignmentItems: AlignmentItem[];
}) {
  const { view } = props;
  const applied = view.applied;
  const [tab, setTab] = useState<'diff' | 'alignment' | 'fields'>('diff');
  const affected = applied?.affectedNodeIds ?? [];
  const rootLabel = props.nodeLabels[props.rootNodeId] ?? '本步骤';
  const artifacts = affected.filter((id) => props.nodeKinds[id] === 'artifact');
  const steps = affected.filter((id) => props.nodeKinds[id] === 'step' && id !== props.rootNodeId);
  const hasScripts = (applied?.scriptsPatches ?? []).length > 0;
  const TABS: Array<{ key: 'diff' | 'alignment' | 'fields'; label: string }> = [
    { key: 'diff', label: '改动明细' },
    { key: 'alignment', label: '上下游对齐' },
    { key: 'fields', label: '字段声明' },
  ];

  return (
    <div className="flex flex-col gap-3" data-step-applied="true">
      <div className="flex items-center gap-1.5 rounded-xl border border-success-soft bg-success-soft/50 px-3 py-2">
        <Icon name="check_circle" size={16} className="shrink-0 text-success-ink" />
        <span className="font-label-md text-label-md text-success-ink">
          已自动生效 · {String(1 + steps.length)} 个步骤 + {String(artifacts.length)} 个产物
        </span>
        {hasScripts ? (
          <span
            data-scripts-gate-passed="true"
            className="ml-auto inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 font-label-sm text-label-sm text-success-ink"
          >
            <Icon name="verified_user" size={12} />
            脚本安检已通过
          </span>
        ) : null}
      </div>

      <div role="tablist" className="flex gap-1 rounded-lg bg-surface-sunken p-0.5" data-step-applied-tabs="true">
        {TABS.map((entry) => (
          <button
            key={entry.key}
            type="button"
            role="tab"
            aria-selected={tab === entry.key}
            data-step-applied-tab={entry.key}
            onClick={() => setTab(entry.key)}
            className={`flex-1 rounded-md px-2 py-1 font-label-md text-label-md transition-colors ${
              tab === entry.key ? 'bg-surface text-text-primary shadow-sm' : 'text-text-secondary hover:text-text-primary'
            }`}
          >
            {entry.label}
          </button>
        ))}
      </div>

      {tab === 'diff' ? (
        <div className="flex flex-col gap-3" data-step-applied-panel="diff">
          <section className="space-y-2 rounded-xl border border-border bg-surface p-3">
            <div className="font-label-md text-label-md font-semibold text-text-primary">
              1. 本步 · {rootLabel}
            </div>
            <p className="font-body-sm text-body-sm leading-relaxed text-text-primary">
              {view.summary === '' ? '已完成本步骤的联动修改。' : view.summary}
            </p>
            {hasScripts ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 font-label-sm text-label-sm text-success-ink">
                <Icon name="verified_user" size={12} /> 脚本安检通过
              </span>
            ) : null}
          </section>
          {view.fieldChanges.length > 0 ? <PreviewBody view={{ ...view, summary: '' }} /> : null}
          {artifacts.length > 0 ? (
            <section className="space-y-1 rounded-xl border border-border bg-surface p-3" data-step-applied-group="artifacts">
              <div className="font-label-md text-label-md font-semibold text-text-primary">2. 中间产物</div>
              <ul className="space-y-1">
                {artifacts.map((id) => (
                  <li key={id} className="flex items-center gap-1 font-body-sm text-body-sm text-text-primary">
                    <Icon name="check" size={13} className="shrink-0 text-success-ink" />
                    <span className="min-w-0 truncate">「{props.nodeLabels[id] ?? id}」字段已补齐</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {steps.length > 0 ? (
            <section className="space-y-1 rounded-xl border border-border bg-surface p-3" data-step-applied-group="steps">
              <div className="font-label-md text-label-md font-semibold text-text-primary">3. 下游步骤</div>
              <ul className="space-y-1">
                {steps.map((id) => (
                  <li key={id} className="flex items-center gap-1 font-body-sm text-body-sm text-text-primary">
                    <Icon name="check" size={13} className="shrink-0 text-success-ink" />
                    <span className="min-w-0 truncate">「{props.nodeLabels[id] ?? id}」输入字段与指令已同步</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      ) : null}

      {tab === 'alignment' ? (
        <div data-step-applied-panel="alignment">
          {props.alignmentItems.length === 0 ? (
            <p className="rounded-lg border border-border bg-surface-sunken px-3 py-2 font-body-sm text-body-sm text-text-secondary">
              当前画布没有未对齐的字段缺口。
            </p>
          ) : (
            <ul className="space-y-1.5">
              {props.alignmentItems.map((item) => (
                <li
                  key={item.key}
                  data-step-applied-alignment={item.key}
                  className="rounded-lg border border-warning-soft bg-warning-soft/30 px-2 py-1.5 font-body-sm text-body-sm text-warning-ink"
                >
                  {alignmentItemSentence(item)}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {tab === 'fields' ? (
        <div className="flex flex-col gap-2" data-step-applied-panel="fields">
          {[
            { title: '声明输出字段', ports: props.nodeOutputs },
            { title: '期望输入字段', ports: props.nodeInputs },
          ].map((group) => (
            <section key={group.title} className="rounded-xl border border-border bg-surface p-3">
              <div className="mb-1.5 font-label-md text-label-md font-semibold text-text-primary">{group.title}</div>
              {group.ports.length === 0 ? (
                <p className="font-body-sm text-body-sm text-text-muted">未声明端口</p>
              ) : (
                <ul className="space-y-1.5">
                  {portFieldSummary(group.ports).map((port) => (
                    <li key={port.slot} className="font-mono-sm text-mono-sm text-text-primary">
                      <span className="text-text-secondary">{port.slot}: </span>
                      {port.fields.length === 0
                        ? '（无字段）'
                        : port.fields.map(([key, kind]) => `${key}: ${kind}`).join('、')}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function isSkillDiffCard(view: StepEditView): boolean {
  return view.interactionCard !== null && view.interactionCard.kind === 'skill_diff_confirm';
}

/**
 * Issue #95: the archived `skill_diff_confirm` apply view — the card's archived row plus the
 * applied result (new run / rerun error) and the single-node 「恢复上一版」 restore slot.
 * The restore slot lives here (outside the card) because WP4's frozen props intentionally keep
 * no restore action on the archive row.
 */
function AppliedFixBody(props: {
  view: StepEditView;
  restoring?: boolean;
  restoreError?: string | null;
  onRestore?(): void | boolean | Promise<void | boolean>;
  onClose(): void;
}) {
  const { view } = props;
  const card = view.interactionCard;
  const result = view.appliedResult;
  const [restoreDone, setRestoreDone] = useState(false);
  if (card === null) return null;
  const runApplied = result?.runId !== undefined && result.runId !== '';
  return (
    <>
      <div className="flex-1 flex-col overflow-y-auto p-4 flex gap-3" data-step-fix-applied="true">
        <InteractionCard
          card={card}
          status={view.interactionCardStatus}
          response={card.response ?? null}
          answerSummary={card.answerSummary ?? null}
          onRespond={() => undefined}
          onSkip={() => undefined}
        />
        <div
          className="space-y-1.5 rounded-xl border border-success/40 bg-success-soft/30 p-3"
          data-step-fix-result="true"
        >
          <div className="flex items-center gap-1.5 font-label-md text-label-md text-success-ink">
            <Icon name="check_circle" size={16} />
            <span>{runApplied ? '已应用并重跑' : '已应用修改'}</span>
          </div>
          {runApplied ? (
            <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
              已触发单步重跑，正在追踪新运行（{result?.runId}）。
            </p>
          ) : null}
          {result?.rerunError ? (
            <p className="font-body-sm text-body-sm leading-relaxed text-warning-ink">
              已应用修改，但重跑启动失败：{result.rerunError.message}，可再次点击重跑重试。
            </p>
          ) : null}
          {!runApplied && !result?.rerunError ? (
            <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
              改动已写入草稿，未触发重跑。
            </p>
          ) : null}
          {restoreDone ? (
            <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
              已恢复到本次修复前的版本。
            </p>
          ) : null}
          {props.restoreError !== null && props.restoreError !== undefined ? (
            <p role="alert" className="font-body-sm text-body-sm leading-relaxed text-danger-ink">
              {props.restoreError}
            </p>
          ) : null}
        </div>
        <p className="font-body-sm text-body-sm leading-relaxed text-text-muted">
          「回退到修改前」将恢复到本次修复前的版本，并覆盖之后对该步骤的手工修改（仅影响本步骤，不影响其他节点）。
        </p>
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-surface px-4 py-3">
        <button
          type="button"
          onClick={props.onClose}
          className="h-8 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken"
        >
          关闭
        </button>
        <button
          type="button"
          data-step-restore="true"
          disabled={props.restoring === true || restoreDone || props.onRestore === undefined}
          onClick={() => {
            void (async () => {
              if (props.onRestore === undefined) return;
              const ok = await props.onRestore();
              if (ok !== false) setRestoreDone(true);
            })();
          }}
          className="h-8 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-50"
        >
          {props.restoring === true ? '恢复中…' : restoreDone ? '已回退' : '回退到修改前'}
        </button>
      </div>
    </>
  );
}

function ContinueDiscussionBox(props: {
  busy: boolean;
  onSubmit(note: string): void;
}) {
  const [note, setNote] = useState('');
  const submit = (): void => {
    const trimmed = note.trim();
    if (trimmed === '' || props.busy) return;
    props.onSubmit(trimmed);
    setNote('');
  };
  return (
    <div
      className="mt-3 space-y-1.5 rounded-xl border border-border bg-surface-sunken/60 p-3"
      data-step-continue-discussion="true"
    >
      <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
        已选择「暂不修改（继续讨论）」。告诉 AI 你想怎么调整，或直接补充你的想法。
      </p>
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          value={note}
          onChange={(event) => setNote(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && note.trim() !== '' && !props.busy) {
              event.preventDefault();
              submit();
            }
          }}
          placeholder="例如：改用翻页兜底策略再试一次…"
          aria-label="继续讨论的补充说明"
          className="h-8 flex-1 rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent-solid focus:outline-none focus:ring-2 focus:ring-accent-solid/15"
        />
        <button
          type="button"
          onClick={submit}
          disabled={props.busy || note.trim() === ''}
          className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-50"
        >
          继续讨论
        </button>
      </div>
    </div>
  );
}

export function StepEditDrawerView(props: StepEditDrawerViewProps) {
  const { view, conflict = false } = props;
  const state = resolveState(view, conflict);
  const examples = props.examples ?? DEFAULT_EXAMPLES;
  const busy = props.busy === true;
  const mode = props.mode ?? 'edit';
  const isAlignment = mode === 'alignment';
  const syncDownstream = props.syncDownstream ?? true;
  const nodeLabels = props.nodeLabels ?? {};
  const nodeKinds = props.nodeKinds ?? {};
  const nodeInputs = props.nodeInputs ?? [];
  const nodeOutputs = props.nodeOutputs ?? [];
  const alignmentItems = props.alignmentItems ?? [];

  // A running task whose event stream dropped looks frozen but is actually retrying; say so
  // instead of leaving the operator thinking it is still progressing.
  const streamWarning =
    view.status === 'running' && (props.streamError !== null && props.streamError !== undefined || props.connected === false)
      ? (props.streamError ?? '事件流已断开，正在重连…')
      : null;

  const [draft, setDraft] = useState(() => props.initialInstruction ?? view.instruction);
  const [editing, setEditing] = useState(false);
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [followUpText, setFollowUpText] = useState('');
  const [appliedFollowUpOpen, setAppliedFollowUpOpen] = useState(false);
  const [appliedFollowUpText, setAppliedFollowUpText] = useState('');
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const summaryRef = useRef<HTMLParagraphElement | null>(null);
  const [summaryOverflow, setSummaryOverflow] = useState(false);

  useEffect(() => {
    // A task's own instruction always wins once it exists; before a task starts, keep the
    // prefill the entry point handed in (MCP drift re-adapt / alignment entries).
    setDraft(view.instruction === '' && props.initialInstruction !== undefined ? props.initialInstruction : view.instruction);
  }, [view.instruction, props.initialInstruction]);

  // Only offer 展开/收起 when the instruction summary actually overflows two lines. Measured
  // from the rendered element (never inferred from a character count); while expanded the
  // control stays visible so it can be collapsed again.
  useEffect(() => {
    if (state !== 'running' || summaryExpanded) return;
    const node = summaryRef.current;
    if (node === null) return;
    setSummaryOverflow(node.scrollHeight > node.clientHeight + 1);
  }, [state, summaryExpanded, view.instruction]);

  // Honest local ticker: the timer advances every second while running, seeded from the last
  // real heartbeat. No percentage, no ETA — just the elapsed wall-clock.
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (view.status !== 'running' || view.startedAt === null) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [view.status, view.startedAt]);
  const elapsedMs =
    view.status === 'running' && view.startedAt !== null
      ? Math.max(view.elapsedMs, nowTick - view.startedAt)
      : view.elapsedMs;

  const submit = (): void => {
    const trimmed = draft.trim();
    if (trimmed === '' || busy) return;
    props.onStart(trimmed);
  };

  const showInput = !isAlignment && (state === 'input' || editing);

  return (
    <aside
      className="flex h-full w-[400px] max-w-full min-w-0 flex-col overflow-hidden border-l border-border bg-surface"
      data-step-edit-drawer="true"
      data-step-edit-state={state}
      aria-label="AI 修改步骤"
    >
      {/* Fixed drawer header: title + open-detail/close on row 1; full step name + source on row 2. */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-border px-4 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="whitespace-nowrap font-title-md text-title-md text-text-primary">
            {isAlignment
              ? '上下游联动对齐'
              : view.triggerKind === 'failure_diagnosis'
                ? '✨ AI 诊断修复步骤'
                : '✨ AI 修改步骤'}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={props.onOpenNodeDetail}
              className="h-7 rounded-lg px-2 font-label-sm text-label-sm text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              查看步骤详情
            </button>
            <button
              type="button"
              onClick={props.onClose}
              title="收起不中断"
              aria-label="收起不中断"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary"
            >
              <Icon name="close" size={18} />
            </button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            data-step-edit-name="true"
            className="max-w-full break-words rounded bg-surface-sunken px-2 py-0.5 font-label-sm text-label-sm text-text-secondary"
          >
            {props.nodeLabel}
          </span>
          {isAlignment ? null : (
            <StepEditSourceBadge
              source={
                view.triggerKind === 'failure_diagnosis' ? 'failure_diagnosis' : 'manual'
              }
            />
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col">
        {/* ------------------------------ INPUT ------------------------------ */}
        {showInput ? (
          <>
            <div className="flex-1 overflow-y-auto p-4">
              <div className="mb-3 flex items-start gap-2 rounded-lg border border-border/60 bg-surface-sunken p-3">
                <Icon name="info" size={16} className="mt-0.5 shrink-0 text-accent-ink" />
                <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
                  默认同步联动下游；关闭后仅修改当前步骤（预览确认后生效）
                </p>
              </div>
              <div className="mb-3">
                <SyncToggle value={syncDownstream} onChange={props.onSyncDownstreamChange} />
              </div>
              <label
                className="mb-1.5 block font-label-md text-label-md text-text-primary"
                htmlFor={`step-edit-instruction-${view.nodeId}`}
              >
                描述你希望如何修改此步骤
              </label>
              <textarea
                id={`step-edit-instruction-${view.nodeId}`}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    submit();
                  }
                }}
                rows={6}
                placeholder="例如：把价格字段统一转为人民币，并增加重试与超时保护…"
                className="w-full resize-none rounded-lg border border-border bg-surface p-3 font-body-md text-body-md leading-relaxed text-text-primary placeholder:text-text-muted focus:border-accent-solid focus:outline-none focus:ring-2 focus:ring-accent-solid/15"
              />
              <div className="mt-1.5 flex justify-end">
                <span className="font-mono-sm text-mono-sm text-text-muted">⌘ + Enter 提交</span>
              </div>
              <div className="mt-4 flex flex-col gap-2">
                <span className="font-label-sm text-label-sm text-text-secondary">快捷指令示例</span>
                <div className="flex flex-wrap gap-2">
                  {examples.map((example) => (
                    <button
                      key={example}
                      type="button"
                      onClick={() => setDraft(example)}
                      className="rounded-lg border border-border/70 bg-surface-sunken px-2.5 py-1.5 text-left font-body-sm text-body-sm text-text-primary transition-colors hover:bg-surface"
                    >
                      {example}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div className="shrink-0 border-t border-border bg-surface p-4">
              <button
                type="button"
                onClick={submit}
                disabled={busy || draft.trim() === ''}
                className="flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-accent-solid font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Icon name="auto_awesome" size={16} />
                开始 AI 修改
              </button>
            </div>
          </>
        ) : null}

        {/* ------------------------------ ALIGNMENT ENTRY (Issue #83) ------------------------------ */}
        {isAlignment && state === 'input' ? (
          <>
            <div className="flex-1 overflow-y-auto p-4">
              <AlignmentListView
                items={alignmentItems}
                {...(props.focusAlignmentNodeId === undefined
                  ? {}
                  : { focusNodeId: props.focusAlignmentNodeId })}
              />
            </div>
            {alignmentItems.length > 0 ? (
              <div
                data-alignment-footer="true"
                className="shrink-0 border-t border-border bg-surface p-4"
              >
                <AlignmentActions
                  items={alignmentItems}
                  {...(props.focusAlignmentNodeId === undefined
                    ? {}
                    : { focusNodeId: props.focusAlignmentNodeId })}
                  busy={busy}
                  {...(props.onStartAlignment === undefined
                    ? {}
                    : { onStartAlignment: props.onStartAlignment })}
                  {...(props.onFieldSync === undefined ? {} : { onFieldSync: props.onFieldSync })}
                />
              </div>
            ) : null}
          </>
        ) : null}

        {/* ------------------------------ RUNNING ------------------------------ */}
        {state === 'running' ? (
          <>
            <div className="flex-1 overflow-y-auto p-4">
              {streamWarning !== null ? (
                <div
                  data-step-stream-warning="true"
                  className="mb-3 flex items-center gap-1.5 rounded-lg border border-warning-soft bg-warning-soft/40 px-2.5 py-1.5 font-label-sm text-label-sm text-warning-ink"
                >
                  <Icon name="info" size={14} />
                  <span>{streamWarning}</span>
                </div>
              ) : null}
              <div className="mb-3 flex flex-col gap-2 rounded-xl border border-border bg-surface-sunken/60 p-3">
                <p
                  ref={summaryRef}
                  data-step-instruction-summary="true"
                  className={`font-body-sm text-body-sm leading-relaxed text-text-primary ${summaryExpanded ? '' : 'line-clamp-2'}`}
                >
                  {view.instruction}
                </p>
                {summaryExpanded || summaryOverflow ? (
                  <button
                    type="button"
                    onClick={() => setSummaryExpanded((value) => !value)}
                    className="w-fit font-label-sm text-label-sm text-accent-ink hover:underline"
                  >
                    {summaryExpanded ? '收起' : '展开'}
                  </button>
                ) : null}
                <div className="flex items-center justify-between border-t border-border/60 pt-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono-md text-mono-md tabular-nums text-text-primary">
                      {formatClock(elapsedMs)}
                    </span>
                    <span className="rounded bg-success-soft px-2 py-0.5 font-label-sm text-label-sm text-success-ink">
                      离开/刷新不中断
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={props.onStop}
                    disabled={busy}
                    className="h-7 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary transition-colors hover:border-danger/40 hover:bg-danger-soft/30 hover:text-danger-ink disabled:opacity-50"
                  >
                    停止修改
                  </button>
                </div>
              </div>
              <StepTimeline view={view} conflict={false} variant="full" />
            </div>
          </>
        ) : null}

        {/* ------------------------------ DIAGNOSING (Issue #95) ------------------------------ */}
        {state === 'diagnosing' ? (
          <div className="flex-1 overflow-y-auto p-4" data-step-diagnosing="true">
            <div className="mb-3 flex items-center gap-2 rounded-xl border border-accent/30 bg-accent-soft/40 p-3">
              <Icon name="auto_awesome" size={16} className="shrink-0 text-accent-ink" />
              <div className="min-w-0">
                <p className="font-body-sm text-body-sm leading-relaxed text-text-primary">
                  AI 正在诊断本次失败原因，识别可修复的方向…
                </p>
                {view.sourceRunId !== null && view.sourceRunId !== '' ? (
                  <p className="mt-0.5 font-mono-sm text-mono-sm text-text-secondary">
                    来源运行：{view.sourceRunId}
                  </p>
                ) : null}
              </div>
            </div>
            <StepTimeline view={view} conflict={false} variant="full" />
            <div className="mt-3">
              <ThinkingPanel view={view} />
            </div>
          </div>
        ) : null}

        {/* ------------------------------ AWAITING INPUT (Issue #95) ------------------------------ */}
        {state === 'awaiting_input' && view.interactionCard !== null ? (
          <div className="flex-1 overflow-y-auto p-4" data-step-awaiting-input="true">
            <div className="mb-3 flex items-center gap-2 rounded-lg border border-warning/40 bg-warning-soft/40 px-3 py-2">
              <Icon name="info" size={16} className="shrink-0 text-warning-ink" />
              <span className="font-label-md text-label-md text-warning-ink">请选择修复方向</span>
            </div>
            <InteractionCard
              card={view.interactionCard}
              status={view.interactionCardStatus}
              response={view.interactionCard.response ?? null}
              answerSummary={view.interactionCard.answerSummary ?? null}
              error={view.interactionError}
              busy={props.interactionBusy === true}
              onRespond={(answer) =>
                props.onRespondInteraction?.(view.interactionCard?.id ?? '', answer)
              }
              onSkip={() => props.onSkipInteraction?.(view.interactionCard?.id ?? '')}
            />
          </div>
        ) : null}

        {/* A refresh can land on `awaiting_input` before the card GET resolves; never blank. */}
        {state === 'awaiting_input' && view.interactionCard === null ? (
          <div className="flex-1 overflow-y-auto p-4" data-step-awaiting-input="true">
            <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
              正在加载交互卡片…
            </p>
          </div>
        ) : null}

        {/* ------------------------------ SKILL DIFF CONFIRM (Issue #95) ------------------------------ */}
        {state === 'preview' && isSkillDiffCard(view) ? (
          <div className="flex-1 overflow-y-auto p-4" data-step-diff-confirm="true">
            <InteractionCard
              card={view.interactionCard as NonNullable<typeof view.interactionCard>}
              status={view.interactionCardStatus}
              response={view.interactionCard?.response ?? null}
              answerSummary={view.interactionCard?.answerSummary ?? null}
              error={view.interactionError}
              busy={props.interactionBusy === true}
              onRespond={(answer) =>
                props.onRespondInteraction?.(view.interactionCard?.id ?? '', answer)
              }
              onSkip={() => props.onSkipInteraction?.(view.interactionCard?.id ?? '')}
            />
            {view.interactionCardStatus === 'answered' ? (
              <ContinueDiscussionBox
                busy={props.interactionBusy === true}
                onSubmit={(note) => props.onContinueWith(note)}
              />
            ) : null}
          </div>
        ) : null}

        {/* ------------------------------ APPLIED FIX (Issue #95) ------------------------------ */}
        {state === 'applied' && isSkillDiffCard(view) ? (
          <AppliedFixBody
            view={view}
            restoring={props.restoring}
            restoreError={props.restoreError}
            onRestore={props.onRestorePrevious}
            onClose={props.onClose}
          />
        ) : null}

        {/* ------------------------------ PREVIEW ------------------------------ */}
        {state === 'preview' && !isSkillDiffCard(view) ? (
          <>
            <div className="flex-1 overflow-y-auto p-4">
              <PreviewBody view={view} />
            </div>
            {followUpOpen ? (
              <div className="shrink-0 space-y-1.5 border-t border-border bg-surface-sunken/60 px-4 py-2.5">
                <label className="block font-label-sm text-label-sm text-text-secondary">
                  基于本轮方案继续微调
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={followUpText}
                    onChange={(event) => setFollowUpText(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && followUpText.trim() !== '' && !busy) {
                        event.preventDefault();
                        props.onContinueWith(followUpText.trim());
                        setFollowUpText('');
                        setFollowUpOpen(false);
                      }
                    }}
                    placeholder="例如：把库存为 0 的商品标记为缺货…"
                    className="h-8 flex-1 rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent-solid focus:outline-none focus:ring-2 focus:ring-accent-solid/15"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (followUpText.trim() === '' || busy) return;
                      props.onContinueWith(followUpText.trim());
                      setFollowUpText('');
                      setFollowUpOpen(false);
                    }}
                    disabled={busy || followUpText.trim() === ''}
                    title="发送微调指令"
                    aria-label="发送微调指令"
                    className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent-solid text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-50"
                  >
                    <Icon name="send" size={16} />
                  </button>
                </div>
              </div>
            ) : null}
            {view.finalizeError !== null ? (
              <div className="shrink-0 space-y-2 border-t border-border bg-surface px-4 py-3">
                <p
                  role="alert"
                  data-step-finalize-error="true"
                  className="flex items-start gap-1.5 rounded-lg border border-danger/30 bg-danger-soft/40 px-2.5 py-1.5 font-body-sm text-body-sm leading-snug text-danger-ink"
                >
                  <Icon name="error" size={15} className="mt-0.5 shrink-0" />
                  <span className="min-w-0 break-words">{view.finalizeError}</span>
                </p>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={props.onClose}
                    disabled={busy}
                    className="h-8 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken disabled:opacity-50"
                  >
                    关闭
                  </button>
                  <button
                    type="button"
                    data-step-finalize-retry="true"
                    onClick={() => props.onRetryFinalize?.()}
                    disabled={busy || props.onRetryFinalize === undefined}
                    className="h-8 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-50"
                  >
                    重试结算
                  </button>
                </div>
              </div>
            ) : (
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-surface px-4 py-3">
              <button
                type="button"
                onClick={props.onDiscard}
                disabled={busy}
                className="h-8 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken disabled:opacity-50"
              >
                放弃本次修改
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setFollowUpOpen((value) => !value)}
                  className="h-8 rounded-lg border border-accent-solid bg-accent-soft/40 px-3 font-label-md text-label-md text-accent-ink transition-colors hover:bg-accent-soft"
                >
                  继续微调
                </button>
                <button
                  type="button"
                  onClick={props.onApply}
                  disabled={busy}
                  className="h-8 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-50"
                >
                  应用本次修改
                </button>
              </div>
            </div>
            )}
          </>
        ) : null}

        {/* ------------------------------ APPLIED (Issue #83 1B) ------------------------------ */}
        {state === 'applied' && !isSkillDiffCard(view) ? (
          <>
            <div className="flex-1 overflow-y-auto p-4">
              <AppliedBody
                view={view}
                rootNodeId={view.nodeId}
                nodeLabels={nodeLabels}
                nodeKinds={nodeKinds}
                nodeInputs={nodeInputs}
                nodeOutputs={nodeOutputs}
                alignmentItems={alignmentItems}
              />
            </div>
            {appliedFollowUpOpen ? (
              <div className="shrink-0 space-y-1.5 border-t border-border bg-surface-sunken/60 px-4 py-2.5">
                <label className="block font-label-sm text-label-sm text-text-secondary">
                  在本轮联动基础上继续微调
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={appliedFollowUpText}
                    onChange={(event) => setAppliedFollowUpText(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && appliedFollowUpText.trim() !== '' && !busy) {
                        event.preventDefault();
                        props.onStart(appliedFollowUpText.trim());
                        setAppliedFollowUpText('');
                        setAppliedFollowUpOpen(false);
                      }
                    }}
                    placeholder="例如：再补充视频作者昵称字段…"
                    className="h-8 flex-1 rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent-solid focus:outline-none focus:ring-2 focus:ring-accent-solid/15"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (appliedFollowUpText.trim() === '' || busy) return;
                      props.onStart(appliedFollowUpText.trim());
                      setAppliedFollowUpText('');
                      setAppliedFollowUpOpen(false);
                    }}
                    disabled={busy || appliedFollowUpText.trim() === ''}
                    title="发送微调指令"
                    aria-label="发送微调指令"
                    className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent-solid text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-50"
                  >
                    <Icon name="send" size={16} />
                  </button>
                </div>
              </div>
            ) : null}
            <div data-step-applied-footer="true" className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-surface px-4 py-3">
              <button
                type="button"
                data-applied-action="rerun-downstream"
                onClick={props.onRerunDownstream}
                disabled={busy}
                className="h-8 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-50"
              >
                重跑下游刷新产物
              </button>
              <button
                type="button"
                data-applied-action="keep"
                onClick={props.onClose}
                disabled={busy}
                className="h-8 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken disabled:opacity-50"
              >
                仅保留修改
              </button>
              <button
                type="button"
                data-applied-action="undo"
                onClick={props.onUndoLinked}
                disabled={busy}
                className="h-8 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-50"
              >
                一键撤销本组联动
              </button>
              <button
                type="button"
                data-applied-action="tweak"
                onClick={() => setAppliedFollowUpOpen((value) => !value)}
                disabled={busy}
                className="h-8 rounded-lg border border-accent-solid bg-accent-soft/40 px-3 font-label-md text-label-md text-accent-ink transition-colors hover:bg-accent-soft disabled:opacity-50"
              >
                继续微调
              </button>
            </div>
          </>
        ) : null}

        {/* ------------------------------ EMPTY CHANGE ------------------------------ */}
        {state === 'empty' ? (
          <>
            <div className="flex-1 overflow-y-auto p-4">
              <div
                className="space-y-2 rounded-xl border border-border bg-surface-sunken/60 p-3"
                data-step-empty="true"
              >
                <div className="flex items-center gap-1.5 font-label-md text-label-md text-success-ink">
                  <Icon name="check_circle" size={16} />
                  <span>当前步骤已满足要求，无需修改</span>
                </div>
                <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
                  {view.summary === '' ? 'AI 没有发现需要改动的地方。' : view.summary}
                </p>
              </div>
              <label
                className="mt-4 mb-1.5 block font-label-sm text-label-sm text-text-secondary"
                htmlFor={`step-edit-empty-instruction-${view.nodeId}`}
              >
                可换个说法再试
              </label>
              <textarea
                id={`step-edit-empty-instruction-${view.nodeId}`}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                rows={4}
                className="w-full resize-none rounded-lg border border-border bg-surface p-2.5 font-body-md text-body-md leading-relaxed text-text-primary focus:border-accent-solid focus:outline-none focus:ring-2 focus:ring-accent-solid/15"
              />
            </div>
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-surface px-4 py-3">
              <button
                type="button"
                onClick={props.onDiscard}
                disabled={busy}
                className="h-8 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken disabled:opacity-50"
              >
                放弃本次修改
              </button>
              <button
                type="button"
                onClick={() => {
                  const trimmed = draft.trim();
                  if (trimmed !== '' && !busy) props.onRetry(trimmed);
                }}
                disabled={busy || draft.trim() === ''}
                className="h-8 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-50"
              >
                换个说法重试
              </button>
            </div>
          </>
        ) : null}

        {/* ------------------------------ RECOVERY (stopped/failed/paused/conflict) ------------------------------ */}
        {state === 'stopped' || state === 'failed' || state === 'paused' || state === 'conflict' ? (
          <>
            <div className="flex-1 overflow-y-auto p-4">
              <div className="mb-3 space-y-2.5 rounded-xl border border-border bg-surface-sunken/50 p-3">
                <div className="font-label-sm text-label-sm uppercase tracking-wider text-text-secondary">
                  执行进度时间线
                </div>
                <StepTimeline view={view} conflict={state === 'conflict'} variant="compact" />
              </div>
              <div
                className={`mb-3 flex items-start gap-2 rounded-xl border p-3 ${formatFailureTone(state)}`}
                data-step-recovery-banner={state}
                data-pause-reason={view.pauseReasonType ?? undefined}
              >
                <Icon
                  name={state === 'failed' ? 'error' : state === 'conflict' ? 'warning' : 'info'}
                  size={18}
                  className="mt-0.5 shrink-0"
                />
                <div className="min-w-0 space-y-1">
                  <p className="font-body-sm text-body-sm leading-relaxed">
                    {view.pauseReasonType === 'revision_conflict'
                      ? '你在画布上的最新改动已保存；本次联动基于旧版本已失效，请重新生成。'
                      : view.pauseReasonType === 'script_gate'
                        ? '本次联动修改的脚本未通过写前安全安检（连续多轮自动修正仍未通过），未写入任何脚本。'
                        : view.pauseReasonType === 'alignment_gate'
                          ? '本次上下游联动修改没有通过字段对齐校验：不能新增字段缺口，也不能靠删除已有字段声明来消除缺口（连续多轮自动修正仍未通过），未写入画布。'
                          : (BANNER_COPY[state] ?? '本次修改未完成。')}
                  </p>
                  {view.gateSummary !== null && view.gateSummary.failures.length > 0 ? (
                    <ul data-step-gate-failures="true" className="space-y-0.5">
                      {view.gateSummary.failures.map((failure, index) => (
                        <li key={`${failure.gate}-${String(index)}`} className="font-body-sm text-body-sm">
                          · {failure.script ?? '脚本'}：{failure.message}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </div>
              <label
                className="mb-1.5 block font-label-md text-label-md font-medium text-text-primary"
                htmlFor={`step-edit-recovery-instruction-${view.nodeId}`}
              >
                已保留你的原始指令（可直接编辑重试）
              </label>
              <textarea
                id={`step-edit-recovery-instruction-${view.nodeId}`}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                rows={4}
                className="w-full resize-none rounded-lg border border-border bg-surface p-2.5 font-body-md text-body-md leading-relaxed text-text-primary focus:border-accent-solid focus:outline-none focus:ring-2 focus:ring-accent-solid/15"
              />
            </div>
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-surface px-4 py-3">
              {isAlignment ? (
                <button
                  type="button"
                  onClick={props.onClose}
                  disabled={busy}
                  className="h-8 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken disabled:opacity-50"
                >
                  关闭
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setEditing(true)}
                  disabled={busy}
                  className="h-8 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken disabled:opacity-50"
                >
                  返回编辑
                </button>
              )}
              <div className="flex items-center gap-2">
                {state === 'paused' ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (!busy) props.onContinueWith('');
                    }}
                    disabled={busy}
                    className="h-8 rounded-lg border border-warning-soft bg-warning-soft/40 px-3 font-label-md text-label-md text-warning-ink transition-colors hover:bg-warning-soft disabled:opacity-50"
                  >
                    继续尝试修复
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => {
                    if (!busy) props.onRetry(view.instruction);
                  }}
                  disabled={busy}
                  className="h-8 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-50"
                >
                  原样重试
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const trimmed = draft.trim();
                    if (busy || trimmed === '') return;
                    if (state === 'conflict') props.onRegenerate(trimmed);
                    else props.onRetry(trimmed);
                  }}
                  disabled={busy || draft.trim() === ''}
                  className="h-8 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-50"
                >
                  {state === 'conflict' ? '重新生成' : '按修改后需求重试'}
                </button>
              </div>
            </div>
          </>
        ) : null}
      </div>

      {props.actionError !== null && props.actionError !== undefined ? (
        <p
          role="alert"
          className="shrink-0 border-t border-border {{SECRET_9x2n6b1a}} px-4 py-2 font-body-sm text-body-sm text-danger-ink"
        >
          {props.actionError}
        </p>
      ) : null}
    </aside>
  );
}

/**
 * Production wrapper: owns the SSE hook, resolves the draft revision and forwards the drawer's
 * actions to it. WP2B mounts this where the four right-hand drawers take turns.
 */
export function StepEditDrawer(props: StepEditDrawerProps) {
  const stream = useStepEditTaskStream({
    graphId: props.graphId,
    nodeId: props.nodeId,
    token: props.token,
    ...(props.onTaskStateChange === undefined
      ? {}
      : { onTaskStateChange: props.onTaskStateChange }),
    ...(props.onBeforePreview === undefined
      ? {}
      : { onBeforePreview: props.onBeforePreview }),
    ...(props.onLayoutHoldChange === undefined
      ? {}
      : { onLayoutHoldChange: props.onLayoutHoldChange }),
  });
  const [revision, setRevision] = useState<number | null>(props.baseRevision ?? null);
  const [syncDownstream, setSyncDownstream] = useState<boolean>(props.syncDownstream ?? true);

  // A closed auto-apply task cannot be resumed from `GET /step-edit-tasks` once it is applied;
  // 「查看改动」 hands the whole batch back so the drawer can still render the applied view.
  const snapshotView = useMemo<StepEditView | null>(() => {
    if (props.appliedSnapshot === undefined || props.appliedSnapshot === null) return null;
    return {
      ...initStepEditView(props.graphId, props.nodeId),
      status: 'applied',
      phase: 'ready',
      applied: props.appliedSnapshot,
      summary: props.appliedSnapshot.summary,
      mutations: props.appliedSnapshot.mutations,
      fieldChanges: props.appliedSnapshot.fieldChanges ?? [],
    };
  }, [props.appliedSnapshot, props.graphId, props.nodeId]);
  const viewToRender =
    snapshotView !== null && stream.view.status === 'idle' ? snapshotView : stream.view;

  // Auto-apply (1B): the moment the runner's `applied` event lands, hand the whole batch to the
  // shell so it reloads the draft, refreshes canUndo and raises the LinkedApplyToast. Keyed by
  // taskId + revision so a re-render cannot fire it twice, and a fresh task fires it once more.
  // WP6 D1: failure-diagnosis `applied` events are emitted by step-fix-apply with `mutations: []`
  // (the draft was already written there). They must NOT route through the #1B linkage reload —
  // that reload would unmount/remount the drawer and wipe the applied result. Only a real
  // linkage batch (non-diagnosis + at least one mutation/script patch) triggers onAutoApplied.
  const appliedNotifiedRef = useRef<string | null>(null);
  useEffect(() => {
    const applied = stream.view.applied;
    if (stream.view.status !== 'applied' || applied === null) return;
    const hasBatch =
      (applied.mutations?.length ?? 0) > 0 || (applied.scriptsPatches?.length ?? 0) > 0;
    const isDiagnosisFix =
      stream.view.triggerKind === 'failure_diagnosis' ||
      stream.view.interactionCard?.kind === 'skill_diff_confirm' ||
      (stream.view.appliedResult !== null && applied.mutations?.length === 0);
    if (!hasBatch || isDiagnosisFix) return;
    const key = `${stream.view.taskId ?? ''}:${String(applied.revision ?? '')}`;
    if (appliedNotifiedRef.current === key) return;
    appliedNotifiedRef.current = key;
    props.onAutoApplied?.(applied);
  }, [
    stream.view.status,
    stream.view.applied,
    stream.view.taskId,
    stream.view.triggerKind,
    stream.view.interactionCard,
    stream.view.appliedResult,
    props,
  ]);

  // Always read the *current* draft revision fresh from the workbench. Never cache it across a
  // task: after the canvas is edited mid-task, a cached value would seed a new task with a
  // stale base and cause a spurious 409. The apply path never uses this — it applies against
  // the revision the proposal was generated from (the task's `baseRevision`).
  const fetchCurrentRevision = async (): Promise<number> => {
    if (props.baseRevision !== undefined) return props.baseRevision;
    const workbench = await getWorkbench(props.graphId);
    setRevision(workbench.revision);
    return workbench.revision;
  };

  useEffect(() => {
    if (!props.open) return;
    void (async () => {
      await fetchCurrentRevision().catch(() => undefined);
      await stream.resume().catch(() => undefined);
    })();
    // Re-run only when the drawer opens for a given step.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, props.graphId, props.nodeId]);

  if (!props.open) return null;

  return (
    <StepEditDrawerView
      view={viewToRender}
      nodeLabel={props.nodeLabel}
      baseRevision={revision ?? 0}
      {...(props.initialInstruction === undefined
        ? {}
        : { initialInstruction: props.initialInstruction })}
      mode={props.mode ?? 'edit'}
      busy={stream.busy}
      actionError={stream.actionError}
      streamError={stream.streamError}
      connected={stream.connected}
      conflict={stream.conflict}
      interactionBusy={stream.interactionBusy}
      restoring={stream.restoring}
      restoreError={stream.restoreError}
      onRespondInteraction={(cardId, answer) => {
        void stream.respondInteraction(cardId, answer).then((result) => {
          if (result !== null) props.onFixApplied?.(result);
        });
      }}
      onSkipInteraction={(cardId) => void stream.skipInteraction(cardId)}
      onRestorePrevious={() =>
        stream.restorePrevious().then((ok) => {
          if (ok) props.onRestored?.();
          return ok;
        })
      }
      examples={props.examples}
      syncDownstream={syncDownstream}
      onSyncDownstreamChange={setSyncDownstream}
      {...(props.alignmentItems === undefined ? {} : { alignmentItems: props.alignmentItems })}
      {...(props.focusAlignmentNodeId === undefined
        ? {}
        : { focusAlignmentNodeId: props.focusAlignmentNodeId })}
      {...(props.nodeLabels === undefined ? {} : { nodeLabels: props.nodeLabels })}
      {...(props.nodeKinds === undefined ? {} : { nodeKinds: props.nodeKinds })}
      {...(props.nodeInputs === undefined ? {} : { nodeInputs: props.nodeInputs })}
      {...(props.nodeOutputs === undefined ? {} : { nodeOutputs: props.nodeOutputs })}
      onStart={(instruction) => {
        void (async () => {
          const base = await fetchCurrentRevision();
          // With the sync toggle on, the task edits the subtree and auto-applies as one undo
          // (1B); off keeps the #82 single-step preview flow.
          await stream.start(instruction, base, {
            syncDownstream,
            autoApply: syncDownstream,
          });
        })();
      }}
      onStartAlignment={(instruction) => {
        void (async () => {
          const base = await fetchCurrentRevision();
          await stream.start(instruction, base, { syncDownstream: true, autoApply: true });
        })();
      }}
      {...(props.onFieldSync === undefined
        ? {}
        : { onFieldSync: (items: AlignmentItem[]) => props.onFieldSync?.(items) })}
      {...(props.onRerunDownstream === undefined
        ? {}
        : { onRerunDownstream: props.onRerunDownstream })}
      {...(props.onUndoLinked === undefined ? {} : { onUndoLinked: props.onUndoLinked })}
      onStop={() => void stream.stop()}
      onContinueWith={(instruction) => void stream.continueWith(instruction)}
      onRetry={(instruction) => void stream.retry(instruction)}
      onRegenerate={(instruction) => {
        void (async () => {
          const base = await fetchCurrentRevision();
          await stream.discard();
          await stream.start(instruction, base, {
            syncDownstream,
            autoApply: syncDownstream,
          });
        })();
      }}
      onDiscard={() => void stream.discard()}
      onApply={() => {
        void (async () => {
          const result = await stream.apply();
          if (!result.ok) return;
          // The draft is saved either way; hand the linkage summary to the shell so it can
          // refresh the state and show the auto-expiry/defrost notice.
          props.onApplied?.(result.applySummary);
          // If the settlement (finalize) failed, keep the drawer open on its retry banner.
          if (result.needsFinalizeRetry === true) return;
          props.onClose();
        })();
      }}
      onRetryFinalize={stream.retryFinalize}
      onClose={props.onClose}
      onOpenNodeDetail={props.onOpenNodeDetail}
    />
  );
}
