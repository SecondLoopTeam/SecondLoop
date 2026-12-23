import { useEffect, useMemo, useRef, useState } from 'react';
import type { FieldChange, SkillVariantSnapshot } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import { getWorkbench } from '../api.js';
import { SkillPackageDiffView } from './SkillEvolutionPanel.js';
import { useStepEditTaskStream } from './useStepEditTaskStream.js';
import { formatClock, formatStageDuration, isEmptyChange } from './step-edit-types.js';
import type { StepEditStage, StepEditView } from './step-edit-types.js';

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
  /** The draft revision to generate against; fetched from the workbench when omitted. */
  baseRevision?: number;
  /** Operator token; the hook defaults to the injected page token. */
  token?: string;
  examples?: string[];
  onClose(): void;
  onOpenNodeDetail(): void;
  /** Called after a successful canvas apply, so WP2B can highlight the node and support ⌘Z. */
  onApplied?(): void;
  /**
   * Called immediately whenever the task state may have changed (action success or stream
   * transition), so the canvas badge and mini capsule refresh without waiting for the poll.
   */
  onTaskStateChange?(): void;
}

export interface StepEditDrawerViewProps {
  view: StepEditView;
  nodeLabel: string;
  baseRevision: number;
  busy?: boolean;
  actionError?: string | null;
  streamError?: string | null;
  /** Whether the SSE event stream is currently connected; used to warn when it drops. */
  connected?: boolean;
  /** The last apply was refused with a 409 — show the conflict recovery, never overwrite. */
  conflict?: boolean;
  examples?: string[];
  onStart(instruction: string): void;
  onStop(): void;
  onContinueWith(instruction: string): void;
  onRetry(instruction: string): void;
  /** Conflict recovery: abandon the stale task and regenerate from the edited instruction. */
  onRegenerate(instruction: string): void;
  onDiscard(): void;
  onApply(): void;
  onClose(): void;
  onOpenNodeDetail(): void;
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
      <span className="relative z-10 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-success text-white">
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
              className="flex items-center justify-between px-2.5 py-1.5"
            >
              <span className={tone}>
                {prefix} {change.label}
                {slot === '' ? '' : ` · ${slot}`}
                {dataType === '' ? '' : ` (${dataType})`}
              </span>
              <span className={`rounded px-1.5 py-0.5 font-label-sm text-label-sm ${WARNING_TAG}`}>
                {change.kind === 'add' ? '新增' : change.kind === 'remove' ? '移除' : '调整'}
              </span>
            </div>
          );
        })}
      </div>
    </section>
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
      {config.map((change, index) => (
        <div
          key={`${change.label}-${String(index)}`}
          className="flex items-center justify-between font-mono-sm text-mono-sm tabular-nums"
        >
          <span className="text-text-secondary">{change.label}</span>
          <div className="flex items-center gap-1.5">
            <span className="text-text-muted line-through">{summarizeValue(change.before)}</span>
            <span className="text-text-muted">→</span>
            <span className="font-semibold text-text-primary">{summarizeValue(change.after)}</span>
          </div>
        </div>
      ))}
      {models.length > 0 ? (
        <div className="space-y-1.5 border-t border-border/50 pt-1.5">
          {models.map((change, index) => {
            const after = change.after as { modelId?: string; protected?: boolean } | null;
            const protectedModel = after?.protected === true || change.label.includes('保留你的手动指定模型');
            return (
              <div
                key={`${change.label}-${String(index)}`}
                className={`flex items-center gap-1.5 font-body-sm text-body-sm ${
                  protectedModel ? 'text-success-ink' : 'text-text-secondary'
                }`}
                data-step-model-change={protectedModel ? 'protected' : 'changed'}
              >
                <Icon name={protectedModel ? 'verified_user' : 'tune'} size={14} />
                <span>
                  {after?.modelId ?? '默认模型'} · {change.label}
                </span>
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
          <span className="text-text-secondary">{change.label}</span>
          {change.before === null || change.before === undefined ? null : (
            <span className="text-text-muted line-through">{summarizeValue(change.before)}</span>
          )}
          <span className="text-text-muted">→</span>
          <span className="font-semibold text-text-primary">{summarizeValue(change.after)}</span>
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
          <li key={`${change.label}-${String(index)}`}>{change.label}</li>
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
        <p className="font-body-sm text-body-sm leading-relaxed text-text-primary">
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
                className="flex items-start gap-1 font-body-sm text-body-sm text-success-ink"
              >
                <Icon name="verified_user" size={14} className="mt-0.5 shrink-0" />
                <span>{notice}</span>
              </li>
            ))}
          </ul>
        ) : null}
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
            <SkillPackageDiffView before={snapshots.before} after={snapshots.after} />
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

type DrawerState = 'input' | 'running' | 'preview' | 'empty' | 'stopped' | 'failed' | 'paused' | 'conflict';

function resolveState(view: StepEditView, conflict: boolean): DrawerState {
  if (conflict) return 'conflict';
  if (view.status === 'idle') return 'input';
  if (view.status === 'running') return 'running';
  if (view.status === 'ready') return isEmptyChange(view) ? 'empty' : 'preview';
  return view.status;
}

const STATE_LABEL: Record<DrawerState, string> = {
  input: '输入态',
  running: '进行态',
  preview: '预览态',
  empty: '无实质改动',
  stopped: '已停止',
  failed: '已中断',
  paused: '修复暂停',
  conflict: '版本冲突',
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
};

export function StepEditDrawerView(props: StepEditDrawerViewProps) {
  const { view, conflict = false } = props;
  const state = resolveState(view, conflict);
  const examples = props.examples ?? DEFAULT_EXAMPLES;
  const busy = props.busy === true;

  // A running task whose event stream dropped looks frozen but is actually retrying; say so
  // instead of leaving the operator thinking it is still progressing.
  const streamWarning =
    view.status === 'running' && (props.streamError !== null && props.streamError !== undefined || props.connected === false)
      ? (props.streamError ?? '事件流已断开，正在重连…')
      : null;

  const [draft, setDraft] = useState(view.instruction);
  const [editing, setEditing] = useState(false);
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [followUpText, setFollowUpText] = useState('');
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const summaryRef = useRef<HTMLParagraphElement | null>(null);
  const [summaryOverflow, setSummaryOverflow] = useState(false);

  useEffect(() => {
    setDraft(view.instruction);
  }, [view.instruction]);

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

  const showInput = state === 'input' || editing;

  return (
    <aside
      className="flex h-full w-[400px] shrink-0 flex-col overflow-hidden border-l border-border bg-surface"
      data-step-edit-drawer="true"
      data-step-edit-state={state}
      aria-label="AI 修改步骤"
    >
      {/* Fixed drawer header: locked step capsule, open-detail, close. */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="whitespace-nowrap font-title-md text-title-md text-text-primary">
            ✨ AI 修改步骤
          </span>
          <span className="truncate rounded bg-surface-sunken px-2 py-0.5 font-label-sm text-label-sm text-text-secondary">
            {props.nodeLabel}
          </span>
        </div>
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

      <div className="flex min-h-0 flex-1 flex-col">
        {/* ------------------------------ INPUT ------------------------------ */}
        {showInput ? (
          <>
            <div className="flex-1 overflow-y-auto p-4">
              <div className="mb-3 flex items-start gap-2 rounded-lg border border-border/60 bg-surface-sunken p-3">
                <Icon name="info" size={16} className="mt-0.5 shrink-0 text-accent-ink" />
                <p className="font-body-sm text-body-sm leading-relaxed text-text-secondary">
                  仅修改当前步骤；如影响下游连线将在预览中标出
                </p>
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

        {/* ------------------------------ PREVIEW ------------------------------ */}
        {state === 'preview' ? (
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
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-surface px-4 py-3">
              <button
                type="button"
                onClick={props.onDiscard}
                disabled={busy}
                className="h-8 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken disabled:opacity-50"
              >
                放弃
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
                  应用到画布
                </button>
              </div>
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
                放弃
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
              >
                <Icon
                  name={state === 'failed' ? 'error' : state === 'conflict' ? 'warning' : 'info'}
                  size={18}
                  className="mt-0.5 shrink-0"
                />
                <p className="font-body-sm text-body-sm leading-relaxed">
                  {BANNER_COPY[state] ?? '本次修改未完成。'}
                </p>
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
              <button
                type="button"
                onClick={() => setEditing(true)}
                disabled={busy}
                className="h-8 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken disabled:opacity-50"
              >
                返回编辑
              </button>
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
  });
  const [revision, setRevision] = useState<number | null>(props.baseRevision ?? null);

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
      view={stream.view}
      nodeLabel={props.nodeLabel}
      baseRevision={revision ?? 0}
      busy={stream.busy}
      actionError={stream.actionError}
      streamError={stream.streamError}
      connected={stream.connected}
      conflict={stream.conflict}
      examples={props.examples}
      onStart={(instruction) => {
        void (async () => {
          const base = await fetchCurrentRevision();
          await stream.start(instruction, base);
        })();
      }}
      onStop={() => void stream.stop()}
      onContinueWith={(instruction) => void stream.continueWith(instruction)}
      onRetry={(instruction) => void stream.retry(instruction)}
      onRegenerate={(instruction) => {
        void (async () => {
          const base = await fetchCurrentRevision();
          await stream.discard();
          await stream.start(instruction, base);
        })();
      }}
      onDiscard={() => void stream.discard()}
      onApply={() => {
        void (async () => {
          const applied = await stream.apply();
          if (applied) {
            props.onApplied?.();
            props.onClose();
          }
        })();
      }}
      onClose={props.onClose}
      onOpenNodeDetail={props.onOpenNodeDetail}
    />
  );
}
