import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ArtifactNode,
  ArtifactPreviewResponse,
  BrowserProfileSummary,
  CanvasStreamEvent,
  GraphIR,
  GraphMutation,
  GraphNode,
  LightTransformOp,
  McpServerMount,
  PortSpec,
  RerunScope,
  RunView,
  SkillEvolutionNodeState,
  SkillVersionRestoreEvent,
  SkillVersionView,
  SkillSummary,
  SourceAttachment,
  StepNode,
} from '@secondloop/core';
import {
  MEDIA_EXTENSIONS,
  collectInterpolationReferences,
  isMetaSkill,
  skillDeclaresBrowserTools,
  sourceInputAttachments,
} from '@secondloop/core';
import {
  SOURCE_BADGE,
  ArtifactPreview,
  artifactPreviewView,
  laneForStep,
  canPublish,
  configFields,
  describeRunError,
  errorLooksLikeModelConfig,
  formatBytes,
  parseConfigValue,
  stepSource,
  toolActionSummary,
} from '@secondloop/ui-canvas';
import type { NodeRuntime, NodeStream, SkillAvailability, SkillOption } from '@secondloop/ui-canvas';
import { getNodeTrace, getSkill, operatorToken, parseFailure } from '../api.js';
import type { ItemApprovalBody, NodeItemsResponse, RunNodeItem, SampleTrialResponse } from '../api.js';
import { nodeLogs, nodeScreenshotUrl, nodeToolResultSummary } from '../run-extras.js';
import { StepModelSection } from './model-badge/StepModelSection.js';
import { stepConfig } from './model-badge/catalog.js';
import { RunStepModelUsage } from './run-history-model/RunStepModelUsage.js';
import type { ModelCatalog } from './model-badge/types.js';
import type { RelayPayload } from '../lib/useRelay.js';
import { Icon } from '../icons/Icon.js';
import { Toggle } from './model-center/primitives.js';
import { openSafeUrl } from './safe-url.js';
import { JumpToLatestStrip, useAutoFollowScroll } from '../lib/useAutoFollowScroll.js';
import { FailureRelayPanel } from './FailureRelayPanel.js';
import { ConcurrencyStepPanel } from './NodeConcurrencyPanel.js';
import { StepModifyHistoryPanel } from './StepModifyHistoryPanel.js';
import { alignmentItemSentence, buildAlignmentItems } from './step-edit-alignment.js';
import { PortFieldsEditor } from './PortFieldsEditor.js';
import {
  ENTRY_BIG_EDITOR_ESCAPE_SCOPE,
  isTopEscapeScope,
  pushEscapeScope,
} from './modal-escape-scope.js';
import {
  DEFAULT_TRANSFORM_OP,
  STEP_STATUS_LABEL,
  TRANSFORM_OPS,
  TRANSFORM_OP_LABEL,
  artifactFailureMessage,
  attachmentName,
  buildMcpToolCalls,
  buildTraceTimeline,
  filterTraceEventsForItem,
  consumerStepsOf,
  downstreamArtifactsOf,
  formatDurationZh,
  isArtifact,
  mcpMountStatusView,
  isStep,
  producerStepOf,
  producedArtifactIdsOf,
  stepPurpose,
  stepStatusKey,
  upstreamArtifactsOf,
  usageLine,
  type McpToolCallView,
  type StepStatusKey,
  type TimelineEntry,
  type UsageLike,
} from './node-detail-helpers.js';

/**
 * The unified, single-layer 400px node drawer.
 *
 * One right-hand column, one skeleton. It replaces the old 340px inspector plus the 360px
 * skill drawer that used to sit side by side and squeeze the canvas by 700px, and it folds
 * the trace panel's one useful view (a human timeline) into the step's "执行记录" tab.
 *
 * The caller mounts it as `key={node.id}` so every local form state — the step name, the
 * prompt draft, the skill body, the parameter drafts, the entry text — resets atomically
 * when the operator switches nodes. That is the "zero bleed" contract: no field can carry
 * an old node's value into a new node's drawer.
 */

export type DrawerTab = 'overview' | 'settings' | 'history' | 'versions';

export interface NodeDetailDrawerProps {
  node: GraphNode;
  graph: GraphIR;
  run: RunView | null;
  events: readonly CanvasStreamEvent[];
  runtimes: Readonly<Record<string, NodeRuntime>>;
  streams: Readonly<Record<string, NodeStream>>;
  skills: readonly SkillSummary[];
  skillOptions: readonly SkillOption[];
  /**
   * Which public skills currently exist. Absent or not-yet-loaded never flags a step, so a
   * failed `GET /skills` cannot turn a healthy step into a 技能不可用 alarm.
   */
  skillAvailability?: SkillAvailability;
  browserProfiles: readonly BrowserProfileSummary[];
  previews: Readonly<Record<string, ArtifactPreviewResponse>>;
  previewErrors: Readonly<Record<string, string>>;
  initialTab?: DrawerTab;
  /** Bumped by the shell to re-request `initialTab` even when the tab value is unchanged. */
  initialTabNonce?: number;
  /** A single-node agent turn is in flight. */
  busy?: boolean;
  /** 该节点是否存在不可变 AI 原稿（用于守护「恢复 AI 原稿」入口）。 */
  hasAiOriginal?: boolean;
  error?: string | null;
  notice?: string | null;
  onClose(): void;
  onSelectNode(nodeId: string, tab?: DrawerTab): void;
  onPropose(mutations: GraphMutation[], label: string): void;
  /**
   * Apply a 「设置与指令」 manual edit straight to the canvas — no dry-run, no preview sheet —
   * so it lands in the undo stack as one step. When omitted, callers fall back to `onPropose`.
   */
  onApplyDirect?(mutations: GraphMutation[], label: string): void;
  onOpenReview(nodeId: string): void;
  onOpenLogin(nodeId: string): void;
  /** Opens the read-only Live Watch for a running browser step (Issue #23 WP3). */
  onOpenLiveWatch?(nodeId: string, sessionId: string): void;
  /** Opens the 2A decision window for a `stalled` / `operator_takeover` checkpoint. */
  onOpenStalled?(nodeId: string, checkpoint: NonNullable<NodeStream['checkpoint']>): void;
  /** Opens the unified right-hand 「上下游联动对齐」 drawer for this node's field gap. */
  onOpenAlignment?(nodeId: string): void;
  /** Opens the authorization / confirmation dialog for a browser interruption checkpoint. */
  onOpenInterruption?(nodeId: string, checkpoint: NonNullable<NodeStream['checkpoint']>): void;
  /** Direct shortcut to the model / provider settings dialog, when the shell offers one. */
  onOpenSettings?(): void;
  onCreateProfile(): void;
  onRerun(nodeId: string, scope: RerunScope, revisionInstruction?: string): void;
  /** Human relay: replace a failed step's output with operator-supplied content. */
  onRelay?(nodeId: string, payload: RelayPayload): Promise<void> | void;
  /**
   * Open (or focus) the single-step AI edit drawer for this step (Issue #82 WP2B). Shown as the
   * always-visible「✨ AI 修改此步」button in the drawer header, on every tab.
   */
  onOpenAgent?(nodeId: string): void;
  /**
   * Issue #95: 「按本次报错 AI 诊断并修复」 — start a failure-diagnosis task from the failed run
   * for this step. Optional so a shell that has not wired it hides the entry.
   */
  onDiagnoseFailure?(nodeId: string): void;
  /**
   * Send a temporary, run-scoped correction (「只改本次结果」) through the `/workbench/agent`
   * runtime short route, so it works while queued/running/waiting_approval. Distinct from
   * `onSteer`, which requires an active job.
   */
  onRuntimeSteer?(nodeId: string, instruction: string): void;
  onAbort(nodeId: string): void;
  onLoadPreview(nodeId: string): void;
  onReplaceArtifact(nodeId: string, file: File): void;
  onRestoreArtifact(nodeId: string): void;
  /** Per-node Skill evolution state for the open draft (Issue #42). */
  evolutionState?: SkillEvolutionNodeState;
  /** Issue #153: the node's version timeline for the 修改历史 tab (ascending ordinals + restore events). */
  skillVersions?: readonly SkillVersionView[];
  skillVersionEvents?: readonly SkillVersionRestoreEvent[];
  skillVersionTotal?: number;
  /** Accept a pending evolution suggestion; the shell refreshes canvas + evolution state. */
  onAcceptEvolution?(proposalId: string): Promise<void> | void;
  /** Ignore a pending evolution suggestion. */
  onRejectEvolution?(proposalId: string): Promise<void> | void;
  /** One-click restore of this node's applied evolution variant (single-node, no global undo). */
  onRestoreEvolution?(nodeId: string): Promise<void> | void;
  onUploadSourceAsset(nodeId: string, files: File[]): Promise<void>;
  /**
   * Keys of the current blackboard's sensitive parameters. When a step's prompt/config
   * explicitly references one (`{{param:key}}`), the drawer shows a gentle risk hint. Optional
   * so older callers keep working.
   */
  /**
   * The drawer is describing a frozen historical snapshot, not the live draft (Issue #52
   * P1-4). Every write path is already no-op'd by the shell; the flag additionally shows a
   * read-only banner so the operator understands why the edit controls do nothing.
   */
  readOnly?: boolean;
  secretParamKeys?: readonly string[];
  /** Issue #52 stage B: per-item lists for the concurrency steps, keyed by step node id. */
  itemsByNode?: Readonly<Record<string, NodeItemsResponse>>;
  itemsLoading?: Readonly<Record<string, boolean>>;
  itemsError?: Readonly<Record<string, string | null>>;
  onItemApproval?: (nodeId: string, itemKey: string, body: ItemApprovalBody) => Promise<void> | void;
  onSampleTrial?: (
    nodeId: string,
    body: { itemKey?: string; elementId?: string; patch?: Partial<StepNode> },
  ) => Promise<SampleTrialResponse | null> | void;
  onSetLineage?: (nodeId: string, edgeId: string, lineageInherit: boolean) => Promise<void> | void;
  onRetryFailedItems?: (nodeId: string, itemKeys?: string[]) => Promise<unknown> | void;
  onOpenBatchReview?: (nodeId: string) => void;
  onReloadItems?: (nodeId: string) => void;
  /** Drops back to the editable draft from the read-only historical snapshot banner. */
  onExitSnapshot?: () => void;
  /**
   * The model catalogue the 「使用模型」 section reads (Issue #63, T2-C).
   *
   * `null` with no error means "still loading"; `null` with an error degrades this section to
   * a retry line and leaves every other edit in the drawer working.
   */
  modelCatalog?: ModelCatalog | null;
  modelCatalogError?: string | null;
  onReloadModelCatalog?(): void;
}

export function NodeDetailDrawer(props: NodeDetailDrawerProps) {
  const { node } = props;
  return (
    <aside
      aria-label="节点详情"
      data-node-drawer="true"
      data-node-id={node.id}
      data-node-kind={node.nodeType}
      className="z-30 flex h-full w-[400px] shrink-0 flex-col border-l border-border bg-surface"
    >
      {props.readOnly === true ? (
        <div
          data-readonly-banner="true"
          className="flex items-center gap-1.5 border-b border-warning/30 bg-warning-soft/60 px-3 py-1.5 font-body-sm text-body-sm text-warning-ink"
        >
          <Icon name="history" size={14} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">正在查看历史运行快照（只读）</span>
          <button
            type="button"
            data-exit-snapshot="true"
            onClick={() => props.onExitSnapshot?.()}
            className="shrink-0 rounded-md bg-accent-solid px-2 py-0.5 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
          >
            返回编辑草稿
          </button>
        </div>
      ) : null}
      {node.nodeType === 'step' ? (
        <StepDrawer {...props} node={node} />
      ) : isEntryNode(props.graph, node) ? (
        <EntryDrawer {...props} node={node} />
      ) : (
        <ArtifactDrawer {...props} node={node} />
      )}
    </aside>
  );
}

/** An entry artifact is one with no incoming edge; it is where a run starts. */
export function isEntryNode(graph: GraphIR, node: ArtifactNode): boolean {
  return !graph.edges.some((edge) => edge.target === node.id);
}

/* ------------------------------------------------------------------ *
 * Shared chrome
 * ------------------------------------------------------------------ */

function CloseButton(props: { onClose(): void }) {
  return (
    <button
      type="button"
      aria-label="关闭抽屉"
      onClick={props.onClose}
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
    >
      <Icon name="close" size={18} />
    </button>
  );
}

function Badge(props: { children: React.ReactNode; tone?: 'accent' | 'neutral' | 'success' | 'warning' | 'danger' }) {
  const tone = props.tone ?? 'neutral';
  const cls =
    tone === 'accent'
      ? 'bg-accent-soft text-accent-ink'
      : tone === 'success'
        ? 'bg-success-soft text-success-ink'
        : tone === 'warning'
          ? 'bg-warning-soft text-warning-ink'
          : tone === 'danger'
            ? 'bg-danger-soft text-danger-ink'
            : 'bg-surface-sunken text-text-secondary';
  return (
    <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-label-sm text-label-sm ${cls}`}>
      {props.children}
    </span>
  );
}

const STATUS_TONE: Record<StepStatusKey, 'neutral' | 'accent' | 'success' | 'warning' | 'danger'> = {
  ready: 'neutral',
  running: 'accent',
  waiting_approval: 'warning',
  needs_login: 'warning',
  succeeded: 'success',
  failed: 'danger',
  aborted: 'warning',
  skipped: 'neutral',
};

function StatusPill(props: { status: StepStatusKey }) {
  const tone = STATUS_TONE[props.status];
  const cls =
    tone === 'accent'
      ? 'bg-accent-soft text-accent-ink'
      : tone === 'success'
        ? 'bg-success-soft text-success-ink'
        : tone === 'warning'
          ? 'bg-warning-soft text-warning-ink'
          : tone === 'danger'
            ? 'bg-danger-soft text-danger-ink'
            : 'bg-surface-sunken text-text-secondary';
  const dot =
    tone === 'accent'
      ? 'bg-accent'
      : tone === 'success'
        ? 'bg-success'
        : tone === 'warning'
          ? 'bg-warning'
          : tone === 'danger'
            ? 'bg-danger'
            : 'bg-text-muted';
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-label-sm text-label-sm ${cls}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} aria-hidden="true" />
      {STEP_STATUS_LABEL[props.status]}
    </span>
  );
}

function Tabs(props: { active: DrawerTab; onChange(tab: DrawerTab): void }) {
  const items: { key: DrawerTab; label: string }[] = [
    { key: 'overview', label: '概览与运行' },
    { key: 'settings', label: '设置与指令' },
    { key: 'history', label: '执行记录' },
    { key: 'versions', label: '修改历史' },
  ];
  return (
    <nav
      role="tablist"
      data-drawer-tabs="true"
      className="flex shrink-0 items-center gap-space-lg border-b border-border px-space-lg"
    >
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          role="tab"
          aria-selected={props.active === item.key}
          data-tab={item.key}
          onClick={() => props.onChange(item.key)}
          className={`-mb-px border-b-2 py-2.5 font-label-md text-label-md transition-colors ${
            props.active === item.key
              ? 'border-accent text-accent'
              : 'border-transparent text-text-secondary hover:text-text-primary'
          }`}
        >
          {item.label}
        </button>
      ))}
    </nav>
  );
}

const INPUT_CLASS =
  'h-[30px] w-full rounded-lg border border-text-muted/50 bg-surface-raised px-2.5 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';

const TEXTAREA_CLASS =
  'w-full resize-none rounded-lg border border-text-muted/50 bg-surface-raised p-2.5 font-body-sm text-body-sm leading-relaxed text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';

const PRIMARY_BTN =
  'flex h-8 items-center justify-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40';

const SECONDARY_BTN =
  'flex h-8 items-center justify-center gap-1 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken disabled:opacity-40';

/**
 * A gentle, non-blocking hint when a step explicitly references a sensitive shared parameter.
 *
 * It never forbids the reference; it only tells the operator that the value will be resolved
 * through the controlled channel and scrubbed everywhere, so a needless reference is a risk
 * worth reconsidering. Renders nothing when no secret key is referenced.
 */
function SecretReferenceHint(props: {
  texts: ReadonlyArray<string | undefined>;
  secretKeys: readonly string[];
}) {
  if (props.secretKeys.length === 0) return null;
  const hits = new Set<string>();
  for (const text of props.texts) {
    if (text === undefined || text === '') continue;
    for (const key of collectInterpolationReferences(text).params) {
      if (props.secretKeys.includes(key)) hits.add(key);
    }
  }
  if (hits.size === 0) return null;
  return (
    <p className="mt-1 flex items-start gap-1.5 rounded-lg bg-warning-soft/40 px-2.5 py-1.5 font-body-sm text-body-sm leading-snug text-warning-ink">
      <Icon name="warning" size={13} className="mt-0.5 shrink-0" />
      <span>
        此步骤引用了敏感共享参数（{[...hits].join('、')}）。运行时将以受控方式解析并全程脱敏；请确认确有必要引用，避免把密钥暴露给无关步骤。
      </span>
    </p>
  );
}

/**
 * The drawer's entry to the unified 「上下游联动对齐」 view (Issue #136).
 *
 * The card's compact field-gap strip is the fast path; this is the complete one, naming
 * every missing field for the focused node so the entry survives after the card sheds detail.
 */
function AlignmentEntryCard(props: {
  graph: GraphIR;
  nodeId: string;
  readOnly?: boolean;
  onOpenAlignment?(nodeId: string): void;
}) {
  const items = useMemo(
    () => buildAlignmentItems(props.graph).filter((item) => item.focusNodeId === props.nodeId),
    [props.graph, props.nodeId],
  );
  if (props.onOpenAlignment === undefined || items.length === 0) return null;
  return (
    <div
      data-drawer-alignment-entry="true"
      className="space-y-2 rounded-xl border border-warning/40 bg-warning-soft/50 p-space-md"
    >
      <div className="flex items-center gap-1.5 font-label-md text-label-md text-warning-ink">
        <Icon name="warning" size={15} className="shrink-0" />
        字段缺口
      </div>
      <ul className="space-y-1">
        {items.map((item) => (
          <li
            key={item.key}
            className="break-words font-body-sm text-body-sm leading-snug text-warning-ink"
          >
            {alignmentItemSentence(item)}
          </li>
        ))}
      </ul>
      <button
        type="button"
        data-drawer-alignment-action="true"
        disabled={props.readOnly === true}
        title={props.readOnly === true ? '请先返回编辑草稿' : undefined}
        onClick={() => props.onOpenAlignment?.(props.nodeId)}
        className={`${PRIMARY_BTN} w-full`}
      >
        上下游联动对齐
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Step drawer
 * ------------------------------------------------------------------ */

function stepIcon(node: StepNode) {
  if (node.kind === 'light') return node.lightSpec?.mode === 'builtin_transform' ? 'tune' : 'bolt';
  return 'auto_awesome';
}

/**
 * A prompt for a deleted-skill step converted to light: keep the original objective when the
 * old config carried one, else describe the step by its label, so the new light step is
 * immediately runnable and passes `validateGraph`.
 */
function lightPromptForUnavailable(node: StepNode): string {
  // `stepConfig` reads a missing jsonb `config` as an empty record (Issue #63 R2 P0).
  const objectiveValue = stepConfig(node)['objective'];
  const objective = typeof objectiveValue === 'string' ? objectiveValue.trim() : '';
  if (objective !== '') return objective;
  const label = node.label.trim();
  if (label !== '') return `请完成「${label}」，按上游输入产出结果。`;
  return '请根据上游输入完成本步骤并产出结果。';
}

function StepDrawer(props: NodeDetailDrawerProps & { node: StepNode }) {
  const { node, graph, run, runtimes, streams, skills } = props;
  const [tab, setTab] = useState<DrawerTab>(props.initialTab ?? 'overview');
  // 执行记录 keeps its newest line in view (and gives the scrollbar back the moment the operator
  // scrolls up); switching tab or step re-arms it, which is the "switch resets" contract.
  const historyFollow = useAutoFollowScroll({
    resetKey: `${node.id}:${tab}`,
    enabled: tab === 'history',
  });
  // A card's "查看改动对比" / "查看过程" can request a tab on a drawer already open for this
  // node; without following the request, a new `initialTab` would only apply on remount.
  useEffect(() => {
    if (props.initialTab !== undefined) setTab(props.initialTab);
  }, [props.node.id, props.initialTab, props.initialTabNonce]);

  const runNode = run?.nodes.find((entry) => entry.nodeId === node.id);
  const stream = streams[node.id];
  const loginWaiting = stream?.checkpoint?.checkpointKind === 'browser_login';
  const status = stepStatusKey(runNode?.state, { loginWaiting });
  const usage = stream?.usage ?? runNode?.usage;
  const skill = skills.find((entry) => entry.name === node.skillRef?.skillId);
  const source = stepSource(node, props.skillAvailability);
  const skillUnavailable = source === 'unavailable';

  const convertToLight = (): void => {
    if (props.readOnly === true) return;
    const mutations: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: node.id,
        patch: { lightPrompt: lightPromptForUnavailable(node) },
      },
    ];
    if (props.onApplyDirect !== undefined) props.onApplyDirect(mutations, '转为轻量步骤');
    else props.onPropose(mutations, '转为轻量步骤');
  };

  return (
    <>
      <StepHeader
        node={node}
        source={source}
        status={status}
        onClose={props.onClose}
        onPropose={props.onPropose}
        onOpenAgent={props.onOpenAgent}
        readOnly={props.readOnly}
      />
      {skillUnavailable ? (
        <div
          data-skill-unavailable-notice="true"
          className="mx-space-lg mt-space-md rounded-xl border border-danger/40 bg-danger-soft px-3 py-2.5"
        >
          <div className="flex items-center gap-1.5 font-label-md text-label-md text-danger-ink">
            <Icon name="warning" size={15} />
            技能不可用
          </div>
          <p className="mt-1 break-words font-body-sm text-body-sm leading-snug text-danger-ink">
            技能不可用：步骤引用的技能已不存在或被删除
          </p>
          <button
            type="button"
            className={`${SECONDARY_BTN} mt-2 w-full`}
            disabled={props.readOnly === true}
            onClick={convertToLight}
          >
            转为轻量步骤
          </button>
        </div>
      ) : null}
      <Tabs active={tab} onChange={setTab} />
      {/*
       * The panel is the 执行记录's scroll surface, so the follow-tail hook is attached here
       * rather than inside StepHistory: on the other two tabs it is switched off and the panel
       * behaves exactly as before.
       */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={historyFollow.containerRef}
          className="min-h-0 flex-1 overflow-y-auto p-space-lg"
          data-drawer-panel={tab}
          {...(tab === 'history' ? { 'data-follow-tail': String(historyFollow.following) } : {})}
        >
          {tab === 'overview' ? (
            <StepOverview
              {...props}
              node={node}
              status={status}
              loginWaiting={loginWaiting}
              usage={usage}
              stream={stream}
              runNodeError={runNode?.error}
              runAvailable={run !== null}
            />
          ) : tab === 'settings' ? (
            <StepSettings {...props} node={node} skill={skill} />
          ) : tab === 'versions' ? (
            <StepModifyHistoryPanel
              nodeId={node.id}
              nodeLabel={node.label}
              {...(props.skillVersions === undefined ? {} : { versions: props.skillVersions })}
              {...(props.skillVersionEvents === undefined
                ? {}
                : { events: props.skillVersionEvents })}
              {...(props.skillVersionTotal === undefined
                ? {}
                : { totalVersions: props.skillVersionTotal })}
              {...(props.evolutionState?.activeVersion === undefined
                ? {}
                : { activeVersion: props.evolutionState.activeVersion })}
              hasCustomVariant={Boolean(node.skillRef?.variant)}
              readOnly={props.readOnly === true}
            />
          ) : (
            <StepHistory
              node={node}
              graph={graph}
              run={run}
              liveEvents={props.events}
              items={props.itemsByNode?.[node.id]?.items ?? []}
            />
          )}
        </div>
        {tab === 'history' && historyFollow.showJumpToBottom ? (
          <JumpToLatestStrip onClick={historyFollow.jumpToBottom} onWheel={historyFollow.wheelToScroll} />
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-space-sm border-t border-border bg-surface px-space-lg py-space-md">
        <button
          type="button"
          className={`${PRIMARY_BTN} flex-1`}
          disabled={run === null || props.readOnly === true}
          title={props.readOnly === true ? '请先返回编辑草稿' : undefined}
          onClick={() => props.onRerun(node.id, 'single')}
        >
          单步重跑
        </button>
        <button
          type="button"
          className={`${SECONDARY_BTN} flex-1`}
          disabled={run === null || props.readOnly === true}
          title={props.readOnly === true ? '请先返回编辑草稿' : undefined}
          onClick={() => props.onRerun(node.id, 'downstream')}
        >
          重跑下游
        </button>
      </div>
    </>
  );
}

function StepHeader(props: {
  node: StepNode;
  source: ReturnType<typeof stepSource>;
  status: StepStatusKey;
  onClose(): void;
  onPropose(mutations: GraphMutation[], label: string): void;
  onOpenAgent?(nodeId: string): void;
  readOnly?: boolean;
}) {
  const { node, onPropose } = props;
  const [name, setName] = useState(node.label);
  // A rename from elsewhere (undo/redo, the assistant) must not leave the old text in the box.
  useEffect(() => {
    setName(node.label);
  }, [node.id, node.label]);
  const commit = (): void => {
    const next = name.trim();
    if (next === '' || next === node.label) {
      setName(node.label);
      return;
    }
    onPropose([{ kind: 'updateStep', nodeId: node.id, patch: { label: next } }], '重命名步骤');
  };
  return (
    <div className="shrink-0 border-b border-border/60 px-space-lg pb-space-md pt-space-lg">
      <div className="flex items-start gap-2.5">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
          <Icon name={stepIcon(node)} size={17} />
        </div>
        <div className="min-w-0 flex-1">
          <textarea
            aria-label="步骤名称"
            rows={2}
            value={name}
            readOnly={props.readOnly === true}
            onChange={(event) => {
              if (props.readOnly === true) return;
              setName(event.target.value);
            }}
            onBlur={() => {
              if (props.readOnly === true) {
                setName(node.label);
                return;
              }
              commit();
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
            className="h-[42px] w-full resize-none break-words rounded border border-transparent px-1 py-0.5 font-title-md text-title-md text-text-primary hover:border-border focus:border-accent focus:bg-surface-raised focus:outline-none"
          />
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Badge
              tone={
                props.source === 'light'
                  ? 'neutral'
                  : props.source === 'variant'
                    ? 'accent'
                    : props.source === 'unavailable'
                      ? 'danger'
                      : 'neutral'
              }
            >
              {SOURCE_BADGE[props.source]}
            </Badge>
            <StatusPill status={props.status} />
          </div>
        </div>
        {props.onOpenAgent === undefined || props.readOnly === true ? null : (
          <button
            type="button"
            data-node-header-agent="true"
            title="用 AI 修改此步骤"
            onClick={() => props.onOpenAgent?.(node.id)}
            className="flex h-7 shrink-0 items-center gap-1 rounded-lg border border-accent-solid bg-accent-solid px-2 font-label-sm text-label-sm text-white transition-colors hover:bg-accent-solid-hover"
          >
            <Icon name="auto_awesome" size={14} />
            AI 修改此步
          </button>
        )}
        <CloseButton onClose={props.onClose} />
      </div>
    </div>
  );
}

function StepOverview(
  props: NodeDetailDrawerProps & {
    node: StepNode;
    status: StepStatusKey;
    loginWaiting: boolean;
    usage: UsageLike | undefined;
    stream: NodeStream | undefined;
    runNodeError: string | undefined;
    runAvailable: boolean;
  },
) {
  const { node, graph, status, usage, stream } = props;
  const inputs = upstreamArtifactsOf(graph, node.id);
  const outputs = downstreamArtifactsOf(graph, node.id);
  const [steer, setSteer] = useState('');
  const [revision, setRevision] = useState('');
  const revisionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [rerunSubmitting, setRerunSubmitting] = useState(false);
  // 换到另一步时清空上一份「带意见重试」草稿，避免意见串到别的步骤。
  useEffect(() => {
    setRevision('');
  }, [node.id]);
  useEffect(
    () => () => {
      if (revisionTimer.current !== null) clearTimeout(revisionTimer.current);
    },
    [],
  );
  // 带上意见重试是一个会发新 Run 的操作，双击会并发触发两次；提交后短暂锁住。
  const fireRevisionRerun = (scope: RerunScope): void => {
    const text = revision.trim();
    if (text === '' || props.busy === true || !props.runAvailable || rerunSubmitting) return;
    setRerunSubmitting(true);
    try {
      props.onRerun(node.id, scope, text);
    } finally {
      revisionTimer.current = globalThis.setTimeout(() => setRerunSubmitting(false), 600);
    }
  };
  const skill = props.skills.find((entry) => entry.name === node.skillRef?.skillId);
  const usageText = usageLine(usage);
  // A step's model deltas can be stamped against the artifact it fills, not the step id,
  // so the live transcript is the step's own text plus every artifact it produces.
  const streamText = [
    stream?.text ?? '',
    ...producedArtifactIdsOf(graph, node.id).map((artifactId) => props.streams[artifactId]?.text ?? ''),
  ]
    .join('')
    .trim();

  const sendSteer = (): void => {
    const text = steer.trim();
    if (text === '') return;
    // Runtime short route — works for queued/running/waiting_approval, unlike /steer.
    props.onRuntimeSteer?.(node.id, text);
    setSteer('');
  };

  // 「只改本次结果」is offered whenever a run is active (queued/running/waiting_approval), the
  // same window the old ConverseBlock used, but delivered through /workbench/agent so the
  // queued/waiting_approval cases work instead of 409ing on the active-job /steer route.
  const runStatusForSteer = props.run?.status;
  const runtimeSteerAvailable =
    props.readOnly !== true &&
    props.onRuntimeSteer !== undefined &&
    (runStatusForSteer === 'queued' ||
      runStatusForSteer === 'running' ||
      runStatusForSteer === 'waiting_approval');

  const concurrencyLane = laneForStep(graph, node.id);
  const itemsResponse = props.itemsByNode?.[node.id];

  const runNode = props.run?.nodes.find((entry) => entry.nodeId === node.id);
  // Issue #95: external failures (model/network/container) get a retry-only prompt; skill /
  // unknown failures offer the AI-diagnose entry (only on a `skill` step).
  const externalFailure = runNode?.failureClass === 'external';
  const canDiagnoseFailure =
    props.readOnly !== true &&
    !externalFailure &&
    node.kind === 'skill' &&
    props.onDiagnoseFailure !== undefined;

  return (
    <div className="space-y-space-lg">
      <p
        data-concurrency-intro="true"
        className="font-body-md text-body-md leading-relaxed text-text-secondary"
      >
        {stepPurpose(node, skill)}
      </p>
      {runNode?.modelSnapshot == null ? null : (
        <RunStepModelUsage snapshot={runNode.modelSnapshot} />
      )}

      <AlignmentEntryCard
        graph={graph}
        nodeId={node.id}
        readOnly={props.readOnly === true}
        {...(props.onOpenAlignment === undefined
          ? {}
          : { onOpenAlignment: props.onOpenAlignment })}
      />

      <div className="space-y-space-sm">
        <div className="flex items-start gap-2">
          <span className="w-8 shrink-0 pt-1 font-label-sm text-label-sm text-text-muted">输入</span>
          <div className="flex flex-wrap gap-1.5">
            {inputs.length === 0 ? (
              <span className="font-body-sm text-body-sm text-text-muted">无上游输入</span>
            ) : (
              inputs.map((artifact) => (
                <button
                  key={artifact.id}
                  type="button"
                  data-jump-node={artifact.id}
                  onClick={() => props.onSelectNode(artifact.id)}
                  className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-sunken px-2.5 py-1 font-label-sm text-label-sm text-text-primary transition-colors hover:border-accent hover:text-accent"
                >
                  <Icon name="description" size={13} className="text-text-secondary" />
                  <span className="max-w-[160px] truncate">{artifact.label}</span>
                </button>
              ))
            )}
          </div>
        </div>
        <div className="flex items-start gap-2">
          <span className="w-8 shrink-0 pt-1 font-label-sm text-label-sm text-text-muted">产出</span>
          <div className="flex flex-wrap gap-1.5">
            {outputs.length === 0 ? (
              <span className="font-body-sm text-body-sm text-text-muted">未声明产出</span>
            ) : (
              outputs.map((artifact) => (
                <button
                  key={artifact.id}
                  type="button"
                  data-jump-node={artifact.id}
                  onClick={() => props.onSelectNode(artifact.id)}
                  className="inline-flex items-center gap-1 rounded-full border border-warning/40 bg-warning-soft px-2.5 py-1 font-label-sm text-label-sm text-warning-ink transition-colors hover:border-warning"
                >
                  <Icon name="description" size={13} />
                  <span className="max-w-[160px] truncate">{artifact.label}</span>
                </button>
              ))
            )}
          </div>
        </div>
      </div>

      {concurrencyLane === undefined ? null : (
        <ConcurrencyStepPanel
          graph={graph}
          node={node}
          lane={concurrencyLane}
          runId={props.run?.runId ?? null}
          items={itemsResponse?.items ?? []}
          autoRelease={itemsResponse?.autoRelease}
          {...(itemsResponse?.plannedTotal === undefined
            ? {}
            : { plannedTotal: itemsResponse.plannedTotal })}
          loading={props.itemsLoading?.[node.id] === true}
          error={props.itemsError?.[node.id] ?? null}
          readOnly={props.readOnly === true}
          {...(props.evolutionState === undefined ? {} : { evolutionState: props.evolutionState })}
          onPropose={props.onPropose}
          {...(props.onApplyDirect === undefined ? {} : { onApplyDirect: props.onApplyDirect })}
          {...(props.onItemApproval === undefined
            ? {}
            : { onItemApproval: (itemKey: string, body: ItemApprovalBody) => props.onItemApproval?.(node.id, itemKey, body) })}
          {...(props.onSampleTrial === undefined
            ? {}
            : { onSampleTrial: (body: { itemKey?: string; elementId?: string; patch?: Partial<StepNode> }) => props.onSampleTrial?.(node.id, body) })}
          {...(props.onSetLineage === undefined
            ? {}
            : { onSetLineage: (edgeId: string, lineageInherit: boolean) => props.onSetLineage?.(node.id, edgeId, lineageInherit) })}
          {...(props.onRetryFailedItems === undefined
            ? {}
            : { onRetryFailed: (itemKeys?: string[]) => props.onRetryFailedItems?.(node.id, itemKeys) })}
          {...(props.onOpenBatchReview === undefined
            ? {}
            : { onOpenBatchReview: () => props.onOpenBatchReview?.(node.id) })}
          {...(props.onReloadItems === undefined
            ? {}
            : { onReload: () => props.onReloadItems?.(node.id) })}
          onViewVersions={() => props.onSelectNode(node.id, 'versions')}
        />
      )}

      {status === 'running' &&
      stream?.browserSessionId !== undefined &&
      props.onOpenLiveWatch !== undefined ? (
        <div className="rounded-xl border border-accent/30 bg-accent-soft/40 p-space-md" data-drawer-live-watch="true">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="font-label-md text-label-md text-accent-ink">正在运行浏览器步骤</p>
              <p
                className="mt-0.5 truncate font-body-sm text-body-sm text-text-secondary"
                title={
                  stream?.tools.at(-1) === undefined
                    ? (stream?.browserCurrentUrl ?? '')
                    : toolActionSummary(stream.tools.at(-1)!.name, stream.tools.at(-1)!.detail)
                }
              >
                {stream?.tools.at(-1) === undefined
                  ? '正在执行…'
                  : toolActionSummary(stream.tools.at(-1)!.name, stream.tools.at(-1)!.detail)}
              </p>
            </div>
            <button
              type="button"
              className={`${PRIMARY_BTN} shrink-0`}
              onClick={() => props.onOpenLiveWatch?.(node.id, stream.browserSessionId as string)}
            >
              观看实时画面
            </button>
          </div>
        </div>
      ) : null}

      {stream?.checkpoint?.checkpointKind === 'stalled' ||
      stream?.checkpoint?.checkpointKind === 'operator_takeover' ? (
        <div className="rounded-xl border border-danger/40 bg-danger-soft/60 p-space-md" data-drawer-stalled="true">
          <div className="flex items-center gap-1.5 font-label-md text-label-md text-danger-ink">
            <Icon name="warning" size={15} />
            {stream?.checkpoint?.checkpointKind === 'operator_takeover' ? '人工接管中' : '需要人工介入'}
          </div>
          <p className="mt-1 break-words font-body-sm text-body-sm leading-snug text-text-secondary">
            {stream?.checkpoint?.stallReason ??
              (stream?.checkpoint?.checkpointKind === 'operator_takeover'
                ? '你正在手动操作该网页，完成后交回 AI 继续。'
                : '这一步可能卡住了，需要你来决定怎么继续。')}
          </p>
          {props.onOpenStalled !== undefined && stream?.checkpoint !== undefined ? (
            <button
              type="button"
              className={`${PRIMARY_BTN} mt-2 w-full`}
              onClick={() => props.onOpenStalled?.(node.id, stream.checkpoint as NonNullable<NodeStream['checkpoint']>)}
            >
              {stream.checkpoint.checkpointKind === 'operator_takeover' ? '打开接管画面' : '打开决策窗口'}
            </button>
          ) : null}
        </div>
      ) : null}

      {stream?.checkpoint?.checkpointKind === 'local_network_access' ||
      stream?.checkpoint?.checkpointKind === 'sensitive_action' ? (
        (() => {
          const checkpoint = stream.checkpoint;
          const localAccess = checkpoint.checkpointKind === 'local_network_access';
          const origin =
            checkpoint.origin ??
            (checkpoint.host === undefined
              ? undefined
              : `${checkpoint.protocol ?? 'http:'}//${checkpoint.host}${
                  checkpoint.port === undefined ? '' : `:${String(checkpoint.port)}`
                }`);
          const detail = localAccess
            ? (checkpoint.reason ?? (origin === undefined ? undefined : `目标地址：${origin}`))
            : (checkpoint.action ?? checkpoint.reason ?? checkpoint.intent);
          return (
            <div
              data-drawer-interruption-entry="true"
              className="space-y-2 rounded-xl border border-warning/50 bg-warning-soft/60 p-space-md"
            >
              <div className="flex items-center gap-1.5 font-label-md text-label-md text-warning-ink">
                <Icon name="warning" size={15} className="shrink-0" />
                {localAccess ? '需要本地地址授权' : '需要确认高危操作'}
              </div>
              <p className="break-words font-body-sm text-body-sm leading-snug text-text-secondary">
                {detail ??
                  (localAccess
                    ? '该步骤需要访问本地地址，授权后才能继续。'
                    : '该步骤即将执行不可撤销的操作，确认后才能继续。')}
              </p>
              {props.onOpenInterruption === undefined ? null : (
                <button
                  type="button"
                  data-drawer-interruption-action="true"
                  disabled={props.readOnly === true}
                  title={props.readOnly === true ? '请先返回编辑草稿' : undefined}
                  onClick={() =>
                    props.onOpenInterruption?.(
                      node.id,
                      checkpoint as NonNullable<NodeStream['checkpoint']>,
                    )
                  }
                  className={`${PRIMARY_BTN} w-full`}
                >
                  {localAccess ? '处理授权' : '确认操作'}
                </button>
              )}
            </div>
          );
        })()
      ) : null}

      {status === 'running' ? (
        <div className="overflow-hidden rounded-xl border border-border bg-surface-sunken">
          <div className="flex items-center justify-between border-b border-border px-space-md py-2">
            <span className="flex items-center gap-1.5 font-label-md text-label-md text-text-primary">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-60" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-accent" />
              </span>
              运行输出
            </span>
            <button
              type="button"
              className="font-label-sm text-label-sm text-danger-ink hover:underline"
              onClick={() => props.onAbort(node.id)}
            >
              中止
            </button>
          </div>
          <div
            data-stream-output="true"
            className="max-h-[160px] overflow-y-auto whitespace-pre-wrap break-words p-space-md font-body-sm text-body-sm leading-relaxed text-text-primary"
          >
            {streamText !== '' ? streamText : '正在执行…'}
          </div>
        </div>
      ) : null}

      {runtimeSteerAvailable ? (
        <div
          className="space-y-1.5 rounded-xl border border-border bg-surface-raised p-space-md"
          data-runtime-steer="true"
        >
          <div className="font-label-md text-label-md text-text-primary">向本次运行发送临时纠偏</div>
          <p className="font-label-sm text-label-sm text-text-muted" data-runtime-steer-hint="true">
            {runStatusForSteer === 'waiting_approval'
              ? '该步骤待审批，已发送的纠偏将在其继续执行时生效'
              : '仅影响本次运行，不修改流程模板'}
          </p>
          <div className="flex items-center gap-1.5">
            <input
              value={steer}
              onChange={(event) => setSteer(event.target.value)}
              placeholder="告诉这一步本次要怎么调整"
              className={`${INPUT_CLASS} min-w-0`}
            />
            <button
              type="button"
              className={`${PRIMARY_BTN} shrink-0 whitespace-nowrap`}
              disabled={steer.trim() === ''}
              onClick={sendSteer}
            >
              发送纠偏
            </button>
          </div>
          {props.error === null || props.error === undefined ? null : (
            <p className="break-words rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
              {props.error}
            </p>
          )}
          {props.notice === null || props.notice === undefined ? null : (
            <p className="break-words rounded-lg bg-success-soft/60 px-2.5 py-1.5 font-body-sm text-body-sm text-success-ink">
              {props.notice}
            </p>
          )}
        </div>
      ) : null}

      {status === 'needs_login' ? (
        <div className="rounded-xl border border-warning/40 bg-warning-soft/60 p-space-md">
          <div className="flex items-center gap-1.5 font-label-md text-label-md text-warning-ink">
            <Icon name="verified_user" size={15} />
            需要登录验证
          </div>
          <p className="mt-1 break-words font-body-sm text-body-sm leading-snug text-text-secondary">
            {stream?.checkpoint?.reason ?? '该站点需要登录后才能继续这一步。'}
          </p>
          <button
            type="button"
            className={`${PRIMARY_BTN} mt-2 w-full`}
            onClick={() => props.onOpenLogin(node.id)}
          >
            打开登录窗口
          </button>
        </div>
      ) : null}

      {status === 'failed' ? (
        <div className="space-y-3" data-step-failure="true">
          <div className="space-y-2 rounded-xl border border-danger/30 bg-danger-soft/60 p-space-md">
            <p className="break-words font-body-sm text-body-sm leading-relaxed text-danger-ink">
              {props.runNodeError === undefined ? '这一步没有跑成功，可以重试。' : describeRunError(props.runNodeError)}
            </p>
            {externalFailure ? (
              <p
                data-node-external-failure="true"
                className="break-words rounded-lg border border-warning/40 bg-warning-soft/60 px-2.5 py-1.5 font-body-sm text-body-sm leading-relaxed text-warning-ink"
              >
                外部故障，可重试：模型服务/网络/浏览器环境/容器等外部原因，通常无需修改技能。
              </p>
            ) : canDiagnoseFailure ? (
              <button
                type="button"
                data-node-diagnose="true"
                className={`${PRIMARY_BTN} w-full`}
                onClick={() => props.onDiagnoseFailure?.(node.id)}
              >
                按本次报错 AI 诊断修复
              </button>
            ) : null}
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                className={`${PRIMARY_BTN} flex-1`}
                disabled={!props.runAvailable || props.readOnly === true}
                onClick={() => props.onRerun(node.id, 'single')}
              >
                仅重试此步
              </button>
              <button
                type="button"
                className={`${SECONDARY_BTN} flex-1`}
                disabled={!props.runAvailable || props.readOnly === true}
                onClick={() => props.onRerun(node.id, 'downstream')}
              >
                重跑下游
              </button>
            </div>
            {props.runNodeError !== undefined && errorLooksLikeModelConfig(props.runNodeError) ? (
              <button
                type="button"
                className={`${SECONDARY_BTN} w-full`}
                onClick={() => props.onOpenSettings?.()}
              >
                去检查模型设置
              </button>
            ) : null}
          </div>

          {props.readOnly === true ? null : (
            <>
          <div className="space-y-2 rounded-xl border border-border bg-surface-raised p-space-md" data-rerun-instruction="true">
            <label className="block font-label-md text-label-md text-text-primary">带修改意见重试</label>
            <textarea
              rows={2}
              data-revision-input="true"
              value={revision}
              onChange={(event) => setRevision(event.target.value)}
              placeholder="告诉 AI 怎么调整，例如：语言更口语化、控制在 300 字以内…"
              className={TEXTAREA_CLASS}
            />
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                className={`${PRIMARY_BTN} flex-1`}
                disabled={!props.runAvailable || revision.trim() === '' || props.busy === true || rerunSubmitting}
                onClick={() => fireRevisionRerun('single')}
              >
                带上意见仅重试此步
              </button>
              <button
                type="button"
                className={`${SECONDARY_BTN} flex-1`}
                disabled={!props.runAvailable || revision.trim() === '' || props.busy === true || rerunSubmitting}
                onClick={() => fireRevisionRerun('downstream')}
              >
                带上意见重跑下游
              </button>
            </div>
          </div>

          <FailureRelayPanel
            graph={graph}
            step={node}
            onRelay={props.onRelay}
            runId={props.run?.runId ?? null}
            busy={props.busy}
          />
            </>
          )}
        </div>
      ) : null}

      {status === 'aborted' ? (
        <div
          className="space-y-2 rounded-xl border border-warning/40 bg-warning-soft/50 p-space-md"
          data-step-aborted="true"
        >
          <p className="break-words font-body-sm text-body-sm leading-relaxed text-warning-ink">
            已中止，可按需重试
          </p>
          {props.runNodeError === undefined ? null : (
            <p className="break-words font-label-sm text-label-sm text-text-secondary">
              {describeRunError(props.runNodeError)}
            </p>
          )}
        </div>
      ) : null}

      {(status === 'succeeded' || status === 'aborted' || status === 'failed') &&
      usageText !== '' ? (
        <div
          data-usage-line="true"
          className="flex items-center justify-between rounded-lg bg-surface-sunken px-3 py-2 font-label-sm text-label-sm text-text-secondary"
        >
          <span>{usageText}</span>
          <span className="text-text-muted">最近一次运行</span>
        </div>
      ) : null}

      {status === 'succeeded' && usageText === '' ? (
        <p className="font-body-sm text-body-sm text-text-muted" data-usage-line="true">
          本次运行已完成，暂无耗时与费用统计。
        </p>
      ) : null}
    </div>
  );
}

type UpdateStepMutation = Extract<GraphMutation, { kind: 'updateStep' }>;

type SkillMcpPatchFields = Pick<UpdateStepMutation['patch'], 'mcpServers' | 'allowCache'>;

/**
 * Commit a manual edit through the existing `updateStep` seam (Issue #93). `onApplyDirect`
 * lands it straight in the undo stack; `onPropose` keeps the preview fallback.
 */
function applySkillMcpPatch(
  props: Pick<NodeDetailDrawerProps, 'onApplyDirect' | 'onPropose'>,
  nodeId: string,
  patch: SkillMcpPatchFields,
  label: string,
): void {
  const mutation: UpdateStepMutation = {
    kind: 'updateStep',
    nodeId,
    patch,
  };
  if (props.onApplyDirect !== undefined) props.onApplyDirect([mutation], label);
  else props.onPropose([mutation], label);
}

const MCP_MOUNT_TONE_DOT: Record<ReturnType<typeof mcpMountStatusView>['tone'], string> = {
  success: 'bg-success',
  danger: 'bg-danger',
  muted: 'bg-text-muted',
};

const MCP_MOUNT_TONE_TEXT: Record<ReturnType<typeof mcpMountStatusView>['tone'], string> = {
  success: 'text-success-ink',
  danger: 'text-danger-ink',
  muted: 'text-text-muted',
};

function McpMountCard(props: {
  mounts: readonly McpServerMount[];
  mount: McpServerMount;
  server: McpServerOption | undefined;
  tools: readonly McpToolOption[];
  toolsState: 'loading' | 'ready' | 'error' | undefined;
  toolsError?: string;
  readOnly: boolean;
  onPatch(patch: SkillMcpPatchFields, label: string): void;
}) {
  const { mount, server, tools, toolsState, readOnly, onPatch } = props;
  const [search, setSearch] = useState('');
  const customMode = mount.allowedTools !== undefined;
  const selectedTools = mount.allowedTools ?? [];
  const displayName = server?.name ?? mount.serverId;
  const statusView = mcpMountStatusView(server);
  const query = search.trim().toLowerCase();
  const visibleTools =
    query === ''
      ? tools
      : tools.filter(
          (tool) =>
            tool.name.toLowerCase().includes(query) ||
            (tool.title ?? '').toLowerCase().includes(query) ||
            (tool.description ?? '').toLowerCase().includes(query),
        );
  const patchMount = (nextMount: McpServerMount, label: string): void => {
    if (readOnly) return;
    onPatch(
      {
        mcpServers: props.mounts.map((candidate) =>
          candidate.serverId === mount.serverId ? nextMount : candidate,
        ),
      },
      label,
    );
  };
  const toggleTool = (name: string, checked: boolean): void => {
    const next = checked
      ? selectedTools.includes(name)
        ? selectedTools
        : [...selectedTools, name]
      : selectedTools.filter((item) => item !== name);
    patchMount({ serverId: mount.serverId, allowedTools: next }, '收窄 MCP 工具范围');
  };

  return (
    <div
      data-mcp-mount={mount.serverId}
      className="space-y-2.5 rounded-xl border border-border bg-surface-raised p-space-md"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate font-title-md text-title-md text-text-primary">
            {displayName}
          </span>
          <span
            data-mcp-mount-status={statusView.tone}
            className={`inline-flex shrink-0 items-center gap-1 font-label-sm text-label-sm ${MCP_MOUNT_TONE_TEXT[statusView.tone]}`}
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${MCP_MOUNT_TONE_DOT[statusView.tone]}`}
              aria-hidden="true"
            />
            {statusView.label}
          </span>
        </div>
        <button
          type="button"
          aria-label={`移除 ${displayName}`}
          data-mcp-remove={mount.serverId}
          disabled={readOnly}
          onClick={() =>
            onPatch(
              {
                mcpServers: props.mounts.filter(
                  (candidate) => candidate.serverId !== mount.serverId,
                ),
              },
              '移除 MCP 服务器',
            )
          }
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-danger-ink disabled:opacity-40"
        >
          <Icon name="delete" size={16} />
        </button>
      </div>

      <div className="grid grid-cols-2 gap-0.5 rounded-lg border border-border bg-surface-sunken p-0.5">
        <button
          type="button"
          aria-pressed={!customMode}
          data-mcp-scope="all"
          data-mcp-scope-server={mount.serverId}
          disabled={readOnly}
          onClick={() => {
            if (!customMode) return;
            patchMount({ serverId: mount.serverId }, '切换为全部已启用工具');
          }}
          className={`truncate rounded-md px-1.5 py-1 font-label-sm text-label-sm transition-colors disabled:opacity-40 ${
            !customMode
              ? 'bg-surface-raised text-text-primary shadow-sm'
              : 'text-text-secondary hover:text-text-primary'
          }`}
        >
          {toolsState === 'ready'
            ? `全部已启用工具（共 ${String(tools.length)} 个）`
            : '全部已启用工具'}
        </button>
        <button
          type="button"
          aria-pressed={customMode}
          data-mcp-scope="custom"
          data-mcp-scope-server={mount.serverId}
          disabled={readOnly || (!customMode && toolsState !== 'ready')}
          onClick={() => {
            if (customMode) return;
            patchMount(
              { serverId: mount.serverId, allowedTools: tools.map((tool) => tool.name) },
              '切换为仅限指定工具',
            );
          }}
          className={`truncate rounded-md px-1.5 py-1 font-label-sm text-label-sm transition-colors disabled:opacity-40 ${
            customMode
              ? 'bg-surface-raised text-text-primary shadow-sm'
              : 'text-text-secondary hover:text-text-primary'
          }`}
        >
          {customMode
            ? `仅限指定工具（已选 ${String(selectedTools.length)} / ${String(tools.length)}）`
            : '仅限指定工具'}
        </button>
      </div>

      <p className="font-body-sm text-body-sm text-text-muted">
        {customMode
          ? '仅可调用勾选的工具；未勾选的工具不会暴露给 AI 运行时'
          : 'AI 运行时可按需调用该服务器所有已启用工具'}
      </p>

      {customMode ? (
        <div className="space-y-2" data-mcp-tool-scope-list={mount.serverId}>
          <div className="relative">
            <Icon
              name="hub"
              size={15}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted"
            />
            <input
              type="text"
              aria-label={`搜索 ${displayName} 的工具`}
              data-mcp-tool-search={mount.serverId}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索工具名称…"
              className={`${INPUT_CLASS} pl-8`}
            />
          </div>
          {toolsState === 'loading' ? (
            <p className="font-body-sm text-body-sm text-text-muted">读取工具列表…</p>
          ) : null}
          {toolsState === 'error' ? (
            <p className="font-body-sm text-body-sm text-danger-ink">
              {props.toolsError ?? '读取工具列表失败，请稍后重试。'}
            </p>
          ) : null}
          {toolsState === 'ready' && tools.length === 0 ? (
            <p className="font-body-sm text-body-sm text-text-muted">该服务器暂无已启用的工具。</p>
          ) : null}
          {tools.length > 0 ? (
            <div className="max-h-56 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border">
              {visibleTools.length === 0 ? (
                <p className="px-2.5 py-2 font-body-sm text-body-sm text-text-muted">
                  没有匹配的工具
                </p>
              ) : (
                visibleTools.map((tool) => {
                  const readOnlyTool =
                    tool.readOnlyHint === true && tool.dangerousHint !== true;
                  const checked = selectedTools.includes(tool.name);
                  return (
                    <label
                      key={tool.name}
                      className={`flex cursor-pointer items-center justify-between gap-2 px-2.5 py-2 ${
                        readOnly ? 'cursor-not-allowed opacity-60' : 'hover:bg-surface-sunken/60'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <input
                          type="checkbox"
                          data-mcp-tool-check={`${mount.serverId}:${tool.name}`}
                          aria-label={`选择工具 ${tool.name}`}
                          checked={checked}
                          disabled={readOnly}
                          onChange={(event) => toggleTool(tool.name, event.target.checked)}
                          className="h-3.5 w-3.5 shrink-0 rounded border-border accent-accent"
                        />
                        <span className="min-w-0 truncate font-mono-sm text-mono-sm text-text-primary">
                          {tool.name}
                        </span>
                      </span>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 font-label-sm text-label-sm ${
                          readOnlyTool
                            ? 'bg-surface-sunken text-text-secondary'
                            : 'bg-warning-soft text-warning-ink'
                        }`}
                      >
                        {readOnlyTool ? '只读' : '可能修改数据'}
                      </span>
                    </label>
                  );
                })
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 「设置与指令 · 已挂载 MCP 服务器」 for a skill step (Issue #93).
 *
 * Mounts are read from `node.mcpServers`; the server catalogue is only loaded when there is a
 * mount to show or the operator opens the add picker, so an ordinary skill step never pays
 * for an MCP request. Every edit is one `updateStep` mutation on the top-level field.
 */
function SkillMcpMounts(props: NodeDetailDrawerProps & { node: StepNode }) {
  const { node } = props;
  const mounts = node.mcpServers ?? [];
  const [servers, setServers] = useState<McpServerOption[]>([]);
  const [serversState, setServersState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [serversError, setServersError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [toolsByServer, setToolsByServer] = useState<
    Record<
      string,
      { state: 'loading' | 'ready' | 'error'; tools: McpToolOption[]; error?: string }
    >
  >({});
  const requestedRef = useRef<Set<string>>(new Set());
  const serversRequestedRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const mountedServerIds = mounts.map((mount) => mount.serverId);
  const mountedKey = mountedServerIds.join('|');
  const needsCatalogue = mounts.length > 0 || pickerOpen;

  useEffect(() => {
    if (!needsCatalogue || serversRequestedRef.current) return;
    serversRequestedRef.current = true;
    setServersState('loading');
    setServersError(null);
    mcpGet<{ servers: McpServerOption[] }>('/mcp/servers')
      .then((data) => {
        if (!mountedRef.current) return;
        setServers(data.servers ?? []);
        setServersState('ready');
      })
      .catch((cause: unknown) => {
        if (!mountedRef.current) return;
        setServersState('error');
        setServersError(cause instanceof Error ? cause.message : '读取 MCP 服务器失败');
      });
  }, [needsCatalogue]);

  useEffect(() => {
    for (const serverId of mountedServerIds) {
      const requestKey = `${node.id}:${serverId}`;
      if (requestedRef.current.has(requestKey)) continue;
      requestedRef.current.add(requestKey);
      setToolsByServer((current) => ({
        ...current,
        [serverId]: { state: 'loading', tools: [] },
      }));
      mcpGet<{ tools: McpToolOption[] }>(`/mcp/servers/${encodeURIComponent(serverId)}/tools`)
        .then((data) => {
          if (!mountedRef.current) return;
          setToolsByServer((current) => ({
            ...current,
            [serverId]: {
              state: 'ready',
              tools: (data.tools ?? []).filter((tool) => tool.enabled !== false),
            },
          }));
        })
        .catch((cause: unknown) => {
          if (!mountedRef.current) return;
          setToolsByServer((current) => ({
            ...current,
            [serverId]: {
              state: 'error',
              tools: [],
              error: cause instanceof Error ? cause.message : '读取工具列表失败',
            },
          }));
        });
    }
    // `mountedKey` captures the mounted server ids; `node.id` scopes the request cache.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id, mountedKey]);

  const serverById = useMemo(
    () => new Map(servers.map((server) => [server.id, server])),
    [servers],
  );
  const availableServers = servers.filter(
    (server) =>
      server.enabled !== false &&
      server.status !== 'disabled' &&
      !mounts.some((mount) => mount.serverId === server.id),
  );
  const allowCache = node.allowCache === true;
  const patch = (fields: SkillMcpPatchFields, label: string): void => {
    if (props.readOnly === true) return;
    applySkillMcpPatch(props, node.id, fields, label);
  };

  return (
    <section className="space-y-2.5" data-mcp-mounts="true">
      <div className="flex items-center justify-between gap-2">
        <span className="font-label-md text-label-md font-semibold text-text-primary">
          已挂载 MCP 服务器
        </span>
        <button
          type="button"
          data-mcp-add-open="true"
          disabled={props.readOnly === true}
          onClick={() => setPickerOpen((open) => !open)}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-40"
        >
          + 添加 MCP 服务器
        </button>
      </div>

      {pickerOpen ? (
        <div
          data-mcp-add-picker="true"
          className="space-y-1.5 rounded-xl border border-border bg-surface-raised p-2.5"
        >
          {serversState === 'loading' || serversState === 'idle' ? (
            <p className="font-body-sm text-body-sm text-text-muted">读取 MCP 服务器…</p>
          ) : null}
          {serversState === 'error' ? (
            <p className="font-body-sm text-body-sm text-danger-ink">
              {serversError ?? '读取 MCP 服务器失败'}
            </p>
          ) : null}
          {serversState === 'ready' && availableServers.length === 0 ? (
            <p className="font-body-sm text-body-sm text-text-muted">
              暂无可添加的已启用 MCP 服务器，请先在设置中心启用。
            </p>
          ) : null}
          {serversState === 'ready'
            ? availableServers.map((server) => (
                <button
                  key={server.id}
                  type="button"
                  data-mcp-add-server={server.id}
                  disabled={props.readOnly === true}
                  onClick={() => {
                    patch(
                      { mcpServers: [...mounts, { serverId: server.id }] },
                      '挂载 MCP 服务器',
                    );
                    setPickerOpen(false);
                  }}
                  className="flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-border bg-surface px-2.5 text-left transition-colors hover:bg-surface-sunken disabled:opacity-40"
                >
                  <span className="min-w-0 truncate font-label-md text-label-md text-text-primary">
                    {server.name}
                  </span>
                  <span className="shrink-0 font-label-sm text-label-sm text-accent-ink">
                    + 添加
                  </span>
                </button>
              ))
            : null}
        </div>
      ) : null}

      {mounts.length === 0 ? (
        <div
          data-mcp-mounts-empty="true"
          className="space-y-1 rounded-xl border border-dashed border-border bg-surface-sunken/60 px-3 py-3"
        >
          <p className="font-body-sm text-body-sm text-text-secondary">
            这一步还没有挂载 MCP 服务器。挂载后 AI 可在运行时按需调用服务器工具，不挂载则只执行技能本身。
          </p>
          <p className="font-label-sm text-label-sm text-text-muted">
            点击右上角「+ 添加 MCP 服务器」选择设置中心已启用的服务器。
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {mounts.map((mount) => {
            const toolState = toolsByServer[mount.serverId];
            return (
              <McpMountCard
                key={mount.serverId}
                mounts={mounts}
                mount={mount}
                server={serverById.get(mount.serverId)}
                tools={toolState?.tools ?? []}
                toolsState={toolState?.state}
                {...(toolState?.error === undefined ? {} : { toolsError: toolState.error })}
                readOnly={props.readOnly === true}
                onPatch={patch}
              />
            );
          })}
        </div>
      )}

      <div
        data-mcp-cache-section="true"
        className="space-y-1.5 rounded-xl border border-border bg-surface p-space-md"
      >
        <div className="flex items-center justify-between gap-3">
          <span className="font-label-md text-label-md font-medium text-text-primary">
            允许复用缓存
          </span>
          <span data-mcp-allow-cache="true" className="inline-flex">
            <Toggle
              checked={allowCache}
              onChange={(next) => patch({ allowCache: next }, '切换允许复用缓存')}
              label="允许复用缓存"
              disabled={props.readOnly === true}
            />
          </span>
        </div>
        <p className="font-body-sm text-body-sm leading-relaxed text-text-muted">
          默认每次运行实时调用外部 MCP 工具；调试时可开启以复用上次结果
        </p>
      </div>
    </section>
  );
}

function formatMcpMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${String(Math.round(ms))}ms`;
}

function McpToolCallsSection(props: { calls: readonly McpToolCallView[] }) {
  const { calls } = props;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  if (calls.length === 0) return null;
  const failedCount = calls.filter((call) => call.status === 'failed').length;
  const running = calls.some((call) => call.status === 'running');
  const summaryTone = failedCount > 0 ? 'danger' : running ? 'accent' : 'success';
  const summaryLabel = failedCount > 0 ? '失败' : running ? '执行中' : '成功';
  const summaryClass =
    summaryTone === 'danger'
      ? 'bg-danger-soft text-danger-ink'
      : summaryTone === 'accent'
        ? 'bg-accent-soft text-accent-ink'
        : 'bg-success-soft text-success-ink';
  const summaryDot =
    summaryTone === 'danger'
      ? 'bg-danger'
      : summaryTone === 'accent'
        ? 'bg-accent'
        : 'bg-success';
  const durations = calls
    .map((call) => call.durationMs)
    .filter((value): value is number => value !== undefined);
  const totalDurationMs = durations.reduce((sum, value) => sum + value, 0);
  const toggle = (key: string): void => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <section className="space-y-2.5" data-mcp-tool-calls="true">
      <div
        data-mcp-calls-summary="true"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-sunken px-3 py-2"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-label-sm text-label-sm font-semibold ${summaryClass}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${summaryDot}`} aria-hidden="true" />
            {summaryLabel}
          </span>
          {durations.length === 0 ? null : (
            <>
              <span className="text-text-muted" aria-hidden="true">
                ·
              </span>
              <span className="font-body-sm text-body-sm text-text-primary">
                耗时{' '}
                <span className="font-mono-sm text-mono-sm font-medium">
                  {formatMcpMs(totalDurationMs)}
                </span>
              </span>
            </>
          )}
        </div>
        <span className="font-body-sm text-body-sm text-text-secondary">
          共调用 {String(calls.length)} 次 MCP 工具
        </span>
      </div>

      <div className="space-y-2">
        <h3 className="font-label-md text-label-md font-semibold text-text-primary">
          MCP 工具调用明细（已脱敏）
        </h3>
        <div className="relative pl-4">
          <div
            aria-hidden="true"
            className="absolute bottom-3 left-[5px] top-3 w-[1.5px] bg-border"
          />
          <ol className="space-y-2">
            {calls.map((call) => {
              const open = expanded.has(call.key);
              const durationLabel =
                call.durationMs === undefined ? '' : formatMcpMs(call.durationMs);
              const statusClass =
                call.status === 'failed'
                  ? 'bg-danger-soft text-danger-ink'
                  : call.status === 'running'
                    ? 'bg-accent-soft text-accent-ink'
                    : 'bg-success-soft text-success-ink';
              const statusLabel =
                call.status === 'failed'
                  ? `失败${durationLabel === '' ? '' : ` · ${durationLabel}`}`
                  : call.status === 'running'
                    ? '运行中'
                    : durationLabel === ''
                      ? '成功'
                      : durationLabel;
              const dotClass =
                call.status === 'failed'
                  ? 'bg-danger'
                  : call.status === 'running'
                    ? 'bg-accent'
                    : 'bg-success';
              return (
                <li
                  key={call.key}
                  data-mcp-call={call.toolName}
                  data-mcp-call-status={call.status}
                  className="relative"
                >
                  <span
                    aria-hidden="true"
                    className={`absolute -left-[15px] top-3.5 h-2 w-2 rounded-full ring-2 ring-surface ${dotClass}`}
                  />
                  <div className="overflow-hidden rounded-xl border border-border bg-card-artifact">
                    <button
                      type="button"
                      aria-expanded={open}
                      data-mcp-call-toggle={call.key}
                      onClick={() => toggle(call.key)}
                      className="flex w-full min-w-0 items-center justify-between gap-1.5 px-2.5 py-2.5 text-left transition-colors hover:bg-surface-sunken/60"
                    >
                      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 overflow-hidden">
                        <Icon
                          name={open ? 'expand_more' : 'chevron_right'}
                          size={16}
                          className="shrink-0 text-text-muted"
                        />
                        <span className="shrink-0 rounded border border-border bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
                          {call.serverName}
                        </span>
                        <code
                          title={call.toolName}
                          className="min-w-0 truncate font-mono-sm text-mono-sm font-medium text-text-primary"
                        >
                          {call.toolName}
                        </code>
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 font-label-sm text-label-sm font-medium ${
                            call.readOnly
                              ? 'bg-surface-sunken text-text-secondary'
                              : 'bg-warning-soft text-warning-ink'
                          }`}
                        >
                          {call.readOnly ? '只读' : '可能修改数据'}
                        </span>
                      </span>
                      <span
                        className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 font-mono-sm text-mono-sm font-medium ${statusClass}`}
                      >
                        {statusLabel}
                      </span>
                    </button>
                    {open ? (
                      <div
                        data-mcp-call-panel="true"
                        className="space-y-2 border-t border-border/60 px-3 pb-3 pt-2"
                      >
                        {call.inputSummary === undefined ? null : (
                          <div>
                            <div className="mb-1 font-label-sm text-label-sm text-text-muted">
                              脱敏入参
                            </div>
                            <pre
                              data-mcp-call-input="true"
                              className="overflow-x-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-surface-sunken p-2 font-mono-sm text-mono-sm text-text-primary"
                            >
                              {call.inputSummary}
                            </pre>
                          </div>
                        )}
                        {call.outputSummary === undefined ? null : (
                          <div>
                            <div className="mb-1 font-label-sm text-label-sm text-text-muted">
                              脱敏输出摘要
                            </div>
                            <p className="break-words font-body-sm text-body-sm leading-relaxed text-text-primary">
                              {call.outputSummary}
                            </p>
                          </div>
                        )}
                        {call.status === 'failed' ? (
                          <div
                            data-mcp-call-error="true"
                            className="flex items-start gap-2 rounded-lg bg-danger-soft p-2 font-body-sm text-body-sm leading-relaxed text-danger-ink"
                          >
                            <Icon name="error" size={16} className="mt-0.5 shrink-0" />
                            <p className="min-w-0 break-words">
                              {call.errorMessage ?? 'MCP 工具调用失败，请查看执行日志'}
                            </p>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      </div>
    </section>
  );
}

function StepSettings(props: NodeDetailDrawerProps & { node: StepNode; skill: SkillSummary | undefined }) {
  const { node } = props;
  // A builtin transform runs deterministically, so it has no model block at all
  // (Issue #63, T2-C): the section is absent rather than disabled. A deterministic MCP step
  // (Issue #89) is likewise zero-token, so it also has no model block.
  const builtinTransform = node.kind === 'light' && node.lightSpec?.mode === 'builtin_transform';
  const noModelSection = builtinTransform || node.kind === 'mcp';
  const applySetting = (mutations: GraphMutation[], label: string): void => {
    if (props.readOnly === true) return;
    if (props.onApplyDirect !== undefined) props.onApplyDirect(mutations, label);
    else props.onPropose(mutations, label);
  };
  // Declared-output editing must never drift a private variant's ports (Issue #83 §1): a step
  // with `skillRef.variant` writes the whole variant back with its existing scripts carried
  // forward, so `patch.outputs` cannot leave `node.outputs` and `variant.outputs` disagreeing.
  const saveOutputs = (next: PortSpec[]): void => {
    const variant = node.skillRef?.variant;
    if (variant !== undefined) {
      applySetting(
        [
          {
            kind: 'updateStep',
            nodeId: node.id,
            patch: {
              variant: {
                baseSkillId: variant.baseSkillId,
                baseSkillVersion: variant.baseSkillVersion,
                variantId: variant.variantId,
                skillMarkdown: variant.skillMarkdown,
                scripts: variant.scripts,
                inputs: variant.inputs,
                outputs: next,
              },
            },
          },
        ],
        '更新声明输出字段',
      );
      return;
    }
    applySetting(
      [{ kind: 'updateStep', nodeId: node.id, patch: { outputs: next } }],
      '更新声明输出字段',
    );
  };
  // R2b P2-6: the input side must be variant-safe too, or editing an input field on a variant
  // step drifts `variant.inputs` (read by step-source identity/hash) from `node.inputs`.
  const saveInputs = (next: PortSpec[]): void => {
    const variant = node.skillRef?.variant;
    if (variant !== undefined) {
      applySetting(
        [
          {
            kind: 'updateStep',
            nodeId: node.id,
            patch: {
              variant: {
                baseSkillId: variant.baseSkillId,
                baseSkillVersion: variant.baseSkillVersion,
                variantId: variant.variantId,
                skillMarkdown: variant.skillMarkdown,
                scripts: variant.scripts,
                inputs: next,
                outputs: variant.outputs,
              },
            },
          },
        ],
        '更新期望输入字段',
      );
      return;
    }
    applySetting(
      [{ kind: 'updateStep', nodeId: node.id, patch: { inputs: next } }],
      '更新期望输入字段',
    );
  };
  // The effective (runtime) ports: a private variant's inputs are authoritative, so the editor
  // renders them — writing `patch.inputs` on a variant step would only touch `node.inputs` and
  // leave `variant.inputs` (which step-source identity/hash reads) drifted.
  const inputPorts = node.skillRef?.variant?.inputs ?? node.inputs;
  const outputPorts = node.outputs;
  const portFields =
    inputPorts.length > 0 || outputPorts.length > 0 ? (
      <div className="space-y-space-lg">
        {inputPorts.length > 0 ? (
          <PortFieldsEditor
            ports={inputPorts}
            disabled={props.readOnly === true}
            title="期望输入字段"
            ariaLabel="期望输入字段"
            onChange={(next) => {
              saveInputs(next);
            }}
          />
        ) : null}
        {outputPorts.length > 0 ? (
          <PortFieldsEditor
            ports={outputPorts}
            disabled={props.readOnly === true}
            title="声明输出字段"
            ariaLabel="声明输出字段"
            hint="声明本步骤会产出的字段，下游可据此互补声明；仅修改声明不触发重新运行"
            emptyPortsHint="该步骤没有输出端口"
            onChange={saveOutputs}
          />
        ) : null}
      </div>
    ) : null;
  const settings = node.kind === 'light'
    ? <LightSettings {...props} node={node} />
    : node.kind === 'mcp'
      ? <McpStepSettings {...props} node={node} />
      : <SkillSettings {...props} node={node} />;
  if (noModelSection) {
    return (
      <fieldset
        disabled={props.readOnly === true}
        className="m-0 min-w-0 space-y-space-lg border-0 p-0"
      >
        {portFields}
        {settings}
      </fieldset>
    );
  }
  return (
    <fieldset
      disabled={props.readOnly === true}
      className="m-0 min-w-0 space-y-space-lg border-0 p-0"
    >
      <StepModelSection
        node={node}
        skill={props.skill}
        catalog={props.modelCatalog ?? null}
        error={props.modelCatalogError ?? null}
        skillListLoaded={props.skillAvailability?.loaded === true}
        readOnly={props.readOnly === true}
        onReload={() => props.onReloadModelCatalog?.()}
        onApply={(mutations, label) => {
          if (props.onApplyDirect !== undefined) props.onApplyDirect(mutations, label);
          else props.onPropose(mutations, label);
        }}
      />
      <div className="h-px bg-border/60" aria-hidden="true" />
      {portFields}
      {settings}
    </fieldset>
  );
}

/* ------------------------------------------------------------------ *
 * MCP step configuration (Issue #89)
 * ------------------------------------------------------------------ */

interface McpServerOption {
  id: string;
  name: string;
  description?: string;
  status: string;
  enabled?: boolean;
  authorization?: { status?: string } | null;
  toolCount?: { total?: number; enabled?: number };
}

interface McpToolOption {
  name: string;
  title?: string;
  description?: string;
  readOnlyHint?: boolean;
  dangerousHint?: boolean;
  enabled: boolean;
}

interface McpToolSchemaResponse {
  schema: {
    name: string;
    inputSchema: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  } | null;
}

/** A read-only GET against the control plane, mirroring `api.ts`'s auth + failure shape. */
async function mcpGet<T>(path: string): Promise<T> {
  const token = operatorToken();
  const response = await fetch(`/api${path}`, {
    headers: token.length === 0 ? {} : { authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw await parseFailure(response);
  return (await response.json()) as T;
}

/** The tool's argument keys the server declares (union of schema properties and current args). */
interface McpArgumentField {
  name: string;
  type: string;
  required: boolean;
  description?: string;
}

function mcpArgumentFields(
  inputSchema: Record<string, unknown> | null,
  drafts: Record<string, string>,
): McpArgumentField[] {
  const properties =
    inputSchema !== null && typeof inputSchema['properties'] === 'object' && inputSchema['properties'] !== null
      ? (inputSchema['properties'] as Record<string, unknown>)
      : {};
  const requiredList = Array.isArray(inputSchema?.['required'])
    ? (inputSchema?.['required'] as unknown[]).filter((entry): entry is string => typeof entry === 'string')
    : [];
  const required = new Set(requiredList);
  const names = new Set<string>([...Object.keys(properties), ...Object.keys(drafts)]);
  return [...names].map((name) => {
    const prop = properties[name];
    const record = typeof prop === 'object' && prop !== null ? (prop as Record<string, unknown>) : {};
    return {
      name,
      type: typeof record['type'] === 'string' ? record['type'] : 'string',
      required: required.has(name),
      ...(typeof record['description'] === 'string' ? { description: record['description'] } : {}),
    };
  });
}

/** Render an argument value as the text a mapping input shows. */
function mcpArgumentToDraft(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** The interpolation tokens ({{param:key}} / {{asset:name}} / {{env:KEY}}) a value references. */
function interpolationTokens(text: string): string[] {
  return text.match(/\{\{[^{}]+\}\}/gu) ?? [];
}

/** Convert a mapping input's raw text into a typed argument, honoring schema type + interpolation. */
function mcpDraftToArgument(raw: string, type: string): unknown {
  // An interpolated value is always a string: the runtime substitutes it before the call.
  if (interpolationTokens(raw).length > 0) return raw;
  const trimmed = raw.trim();
  if (type === 'number') {
    if (trimmed === '') return raw;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : raw;
  }
  if (type === 'boolean') {
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    return raw;
  }
  if (type === 'object' || type === 'array') {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

function mcpServerStatusTone(status: string): { dot: string; label: string } {
  if (status === 'ready') return { dot: 'bg-success', label: '已就绪' };
  if (status === 'needs-auth') return { dot: 'bg-warning', label: '授权已过期' };
  return { dot: 'bg-text-muted', label: '已停用' };
}

/**
 * The MCP step configuration form (Issue #89 §4 / S3). Edited locally and committed as one
 * `updateStep` mutation (top-level `StepNode.mcp`, never `config.mcp`) so a save lands as a
 * single undo/audit step. Server + tool are read from the enabled catalogue; the parameter
 * fields follow the selected tool's `inputSchema` and accept `{{param:key}}` / `{{asset:name}}`
 * / `{{env:KEY}}` interpolation.
 */
function McpStepSettings(props: NodeDetailDrawerProps & { node: StepNode }) {
  const { node } = props;
  const bindingSignature = JSON.stringify(node.mcp ?? null);
  const [servers, setServers] = useState<McpServerOption[]>([]);
  const [serversState, setServersState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [serversError, setServersError] = useState<string | null>(null);
  const [serverId, setServerId] = useState(node.mcp?.serverId ?? '');
  const [toolName, setToolName] = useState(node.mcp?.toolName ?? '');
  const [tools, setTools] = useState<McpToolOption[]>([]);
  const [toolsState, setToolsState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [schema, setSchema] = useState<Record<string, unknown> | null>(null);
  const [argDrafts, setArgDrafts] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const [key, value] of Object.entries(node.mcp?.arguments ?? {})) {
      initial[key] = mcpArgumentToDraft(value);
    }
    return initial;
  });
  const [noCache, setNoCache] = useState(node.mcp?.noCache === true);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  // Load the enabled server catalogue once.
  useEffect(() => {
    let active = true;
    setServersState('loading');
    setServersError(null);
    mcpGet<{ servers: McpServerOption[] }>('/mcp/servers?enabledOnly=true')
      .then((data) => {
        if (!active) return;
        setServers(data.servers ?? []);
        setServersState('ready');
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setServersState('error');
        setServersError(cause instanceof Error ? cause.message : '读取 MCP 服务器失败');
      });
    return () => {
      active = false;
    };
  }, []);

  // Follow an external rewrite (undo/redo, the assistant) for this node's binding.
  useEffect(() => {
    setServerId(node.mcp?.serverId ?? '');
    setToolName(node.mcp?.toolName ?? '');
    const next: Record<string, string> = {};
    for (const [key, value] of Object.entries(node.mcp?.arguments ?? {})) {
      next[key] = mcpArgumentToDraft(value);
    }
    setArgDrafts(next);
    setNoCache(node.mcp?.noCache === true);
    setSavedNotice(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id, bindingSignature]);

  // Load the selected server's tools.
  useEffect(() => {
    if (serverId === '') {
      setTools([]);
      setToolsState('idle');
      return;
    }
    let active = true;
    setToolsState('loading');
    mcpGet<{ tools: McpToolOption[] }>(`/mcp/servers/${encodeURIComponent(serverId)}/tools`)
      .then((data) => {
        if (!active) return;
        setTools((data.tools ?? []).filter((tool) => tool.enabled));
        setToolsState('ready');
      })
      .catch(() => {
        if (!active) return;
        setTools([]);
        setToolsState('error');
      });
    return () => {
      active = false;
    };
  }, [serverId]);

  // Load the selected tool's full inputSchema (the field-hint source).
  useEffect(() => {
    if (serverId === '' || toolName === '') {
      setSchema(null);
      return;
    }
    let active = true;
    mcpGet<McpToolSchemaResponse>(
      `/mcp/servers/${encodeURIComponent(serverId)}/tools/${encodeURIComponent(toolName)}/schema`,
    )
      .then((data) => {
        if (!active) return;
        setSchema(data.schema?.inputSchema ?? null);
      })
      .catch(() => {
        if (active) setSchema(null);
      });
    return () => {
      active = false;
    };
  }, [serverId, toolName]);

  const selectedServer = servers.find((server) => server.id === serverId);
  const selectedTool = tools.find((tool) => tool.name === toolName);
  const selectedToolReadOnly =
    selectedTool !== undefined &&
    selectedTool.readOnlyHint === true &&
    selectedTool.dangerousHint !== true;
  const noCacheExplicit = node.mcp?.noCache !== undefined;
  // A read-only tool is about fresh external data, so when the binding did not pin a cache mode
  // yet, derive a readable default from the tool's read/write annotation.
  useEffect(() => {
    if (noCacheExplicit) return;
    const tool = tools.find((candidate) => candidate.name === toolName);
    if (tool !== undefined) setNoCache(tool.readOnlyHint === true);
  }, [tools, toolName, noCacheExplicit]);
  const fields = useMemo(() => mcpArgumentFields(schema, argDrafts), [schema, argDrafts]);
  const canSave = serverId.trim() !== '' && toolName.trim() !== '';

  const changeServer = (next: string): void => {
    setServerId(next);
    // A new server invalidates the old tool; pick the first enabled tool once it loads is not
    // possible synchronously, so clear it and let the operator choose from the new list.
    setToolName('');
    setSchema(null);
    setArgDrafts({});
    setSavedNotice(null);
  };

  const changeTool = (next: string): void => {
    setToolName(next);
    setSavedNotice(null);
    const tool = tools.find((candidate) => candidate.name === next);
    // A read-only tool is about fresh external data, so it defaults to skipping the cache; a
    // tool that may modify data defaults to using it. The default is shown and can be overridden.
    setNoCache(tool?.readOnlyHint === true);
  };

  const applySetting = (mutations: GraphMutation[], label: string): void => {
    if (props.readOnly === true) return;
    if (props.onApplyDirect !== undefined) props.onApplyDirect(mutations, label);
    else props.onPropose(mutations, label);
  };

  const save = (): void => {
    if (!canSave || props.readOnly === true) return;
    const args: Record<string, unknown> = {};
    for (const field of fields) {
      const raw = argDrafts[field.name] ?? '';
      if (raw === '') continue;
      args[field.name] = mcpDraftToArgument(raw, field.type);
    }
    applySetting(
      [
        {
          kind: 'updateStep',
          nodeId: node.id,
          patch: {
            mcp: {
              serverId,
              toolName,
              arguments: args,
              ...(noCache ? { noCache: true } : {}),
            },
          },
        },
      ],
      '配置 MCP 步骤',
    );
    setSavedNotice('已保存 MCP 步骤配置');
  };

  const statusTone = selectedServer === undefined ? null : mcpServerStatusTone(selectedServer.status);

  return (
    <div className="space-y-space-lg" data-mcp-step-settings="true">
      <section className="space-y-1.5">
        <label className="block font-label-md text-label-md text-text-primary">MCP 服务器</label>
        {serversState === 'loading' ? (
          <p className="font-body-sm text-body-sm text-text-muted">读取 MCP 服务器…</p>
        ) : null}
        {serversState === 'error' ? (
          <p className="font-body-sm text-body-sm text-danger-ink">{serversError}</p>
        ) : null}
        {serversState === 'ready' && servers.length === 0 ? (
          <p className="rounded-lg border border-border bg-surface-raised px-2.5 py-2 font-body-sm text-body-sm text-text-muted">
            还没有已启用的 MCP 服务器。请先在设置中心的「MCP 服务器」分区启用一台。
          </p>
        ) : null}
        {servers.length > 0 ? (
          <div className="relative">
            <div className="pointer-events-none absolute left-2.5 top-1/2 flex -translate-y-1/2 items-center gap-1.5">
              <span
                className={`h-2 w-2 rounded-full ${statusTone === null ? 'bg-text-muted' : statusTone.dot}`}
                aria-hidden="true"
              />
            </div>
            <select
              aria-label="MCP 服务器"
              data-mcp-server-select="true"
              value={serverId}
              disabled={props.readOnly === true}
              onChange={(event) => {
                if (props.readOnly === true) return;
                changeServer(event.target.value);
              }}
              className={`${INPUT_CLASS} pl-7`}
            >
              <option value="">选择 MCP 服务器…</option>
              {servers.map((server) => (
                <option key={server.id} value={server.id}>
                  {server.name}（{mcpServerStatusTone(server.status).label}）
                </option>
              ))}
            </select>
          </div>
        ) : null}
      </section>

      <section className="space-y-1.5">
        <label className="block font-label-md text-label-md text-text-primary">调用工具</label>
        {toolsState === 'loading' ? (
          <p className="font-body-sm text-body-sm text-text-muted">读取工具列表…</p>
        ) : null}
        {toolsState === 'error' ? (
          <p className="font-body-sm text-body-sm text-danger-ink">读取工具列表失败，请稍后重试。</p>
        ) : null}
        {toolsState === 'ready' && tools.length === 0 ? (
          <p className="font-body-sm text-body-sm text-text-muted">该服务器没有可用于 AI 的工具。</p>
        ) : null}
        {tools.length > 0 ? (
          <div className="flex items-center gap-2">
            <select
              aria-label="调用工具"
              data-mcp-tool-select="true"
              value={toolName}
              disabled={props.readOnly === true}
              onChange={(event) => {
                if (props.readOnly === true) return;
                changeTool(event.target.value);
              }}
              className={`${INPUT_CLASS} flex-1 font-mono-sm text-mono-sm`}
            >
              <option value="">选择工具…</option>
              {tools.map((tool) => (
                <option key={tool.name} value={tool.name}>
                  {tool.name}
                  {tool.title === undefined ? '' : ` · ${tool.title}`}
                </option>
              ))}
            </select>
            {selectedTool === undefined ? null : (
              <span
                data-mcp-tool-risk="true"
                className={`shrink-0 rounded px-1.5 py-0.5 font-label-sm text-label-sm ${
                  selectedToolReadOnly
                    ? 'bg-surface-sunken text-text-secondary'
                    : 'bg-warning-soft text-warning-ink'
                }`}
              >
                {selectedToolReadOnly ? '只读' : '可能修改数据'}
              </span>
            )}
          </div>
        ) : null}
        {selectedTool?.description === undefined ? null : (
          <p className="break-words font-body-sm text-body-sm leading-snug text-text-muted">
            {selectedTool.description}
          </p>
        )}
      </section>

      <section className="space-y-3 border-t border-border/60 pt-3">
        <div className="flex items-center justify-between">
          <span className="font-label-md text-label-md text-text-primary">参数映射</span>
          <span className="font-label-sm text-label-sm text-text-muted">{fields.length} 个字段</span>
        </div>
        {fields.length === 0 ? (
          <p className="font-body-sm text-body-sm text-text-muted">
            {toolName === '' ? '选择工具后按参数结构填写映射。' : '该工具没有声明参数。'}
          </p>
        ) : null}
        {fields.map((field) => {
          const value = argDrafts[field.name] ?? '';
          const tokens = interpolationTokens(value);
          return (
            <div key={field.name} className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="font-mono-sm text-mono-sm text-text-secondary">{field.name}</label>
                <span
                  className={`font-label-sm text-label-sm ${field.required ? 'text-danger-ink' : 'text-text-muted'}`}
                >
                  {field.required ? '必填' : '可选'}
                </span>
              </div>
              <input
                aria-label={`参数 ${field.name}`}
                data-mcp-arg={field.name}
                value={value}
                disabled={props.readOnly === true}
                onChange={(event) => {
                  if (props.readOnly === true) return;
                  const next = event.target.value;
                  setArgDrafts((current) => ({ ...current, [field.name]: next }));
                  setSavedNotice(null);
                }}
                placeholder={
                  field.type === 'string'
                    ? '文本，或 {{param:key}} / {{asset:name}} / {{env:KEY}}'
                    : `值（${field.type}）`
                }
                className={`${INPUT_CLASS} font-mono-sm text-mono-sm`}
              />
              {tokens.length === 0 ? null : (
                <div className="flex flex-wrap gap-1" data-mcp-arg-tokens={field.name}>
                  {tokens.map((token) =>
                    token.startsWith('{{env:') ? (
                      <span
                        key={token}
                        className="inline-flex items-center gap-1 rounded bg-accent-soft px-1.5 py-0.5 font-mono-sm text-mono-sm text-accent-ink"
                      >
                        <Icon name="hub" size={12} />
                        {token}
                      </span>
                    ) : (
                      <span
                        key={token}
                        className="inline-flex items-center gap-1 rounded bg-surface-sunken px-1.5 py-0.5 font-mono-sm text-mono-sm text-text-secondary"
                      >
                        <Icon name="sync" size={12} />
                        {token}
                      </span>
                    ),
                  )}
                </div>
              )}
              {field.description === undefined ? null : (
                <p className="break-words font-body-sm text-body-sm leading-snug text-text-muted">
                  {field.description}
                </p>
              )}
            </div>
          );
        })}
      </section>

      <section className="flex items-center justify-between gap-3 border-t border-border/60 pt-3">
        <div className="min-w-0">
          <div className="font-label-md text-label-md text-text-primary">跳过缓存</div>
          <div className="font-body-sm text-body-sm text-text-muted">每次实时拉取外部数据</div>
          <p className="mt-0.5 font-label-sm text-label-sm text-text-muted">
            {selectedToolReadOnly
              ? '只读工具默认开启，确保每轮拿到最新数据'
              : '可能修改数据的工具默认关闭'}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={noCache}
          aria-label="跳过缓存"
          data-mcp-nocache-toggle="true"
          disabled={props.readOnly === true}
          onClick={() => {
            if (props.readOnly === true) return;
            setNoCache((current) => !current);
            setSavedNotice(null);
          }}
          className={`flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${
            noCache ? 'justify-end bg-accent-solid' : 'justify-start border border-border bg-surface-sunken'
          }`}
        >
          <span className="h-4 w-4 rounded-full bg-white shadow-sm" />
        </button>
      </section>

      <div className="flex items-center gap-2 border-t border-border/60 pt-3">
        <button
          type="button"
          data-mcp-save="true"
          disabled={!canSave || props.readOnly === true}
          onClick={save}
          className={`${PRIMARY_BTN} flex-1`}
        >
          保存 MCP 配置
        </button>
        {savedNotice === null ? null : (
          <span className="font-label-sm text-label-sm text-success-ink">{savedNotice}</span>
        )}
      </div>
    </div>
  );
}

function LightSettings(props: NodeDetailDrawerProps & { node: StepNode }) {
  const { node, onPropose } = props;
  const mode = node.lightSpec?.mode ?? 'inline_prompt';
  const [prompt, setPrompt] = useState(node.lightSpec?.prompt ?? '');
  // Follow external rewrites (undo/redo, the assistant) for this node's prompt.
  useEffect(() => {
    setPrompt(node.lightSpec?.prompt ?? '');
  }, [node.id, node.lightSpec?.prompt]);
  const op = node.lightSpec?.transformOp ?? DEFAULT_TRANSFORM_OP;

  return (
    <div className="space-y-space-lg">
      <section className="space-y-1.5">
        <label className="block font-label-md text-label-md text-text-primary">处理方式</label>
        <div className="grid grid-cols-2 rounded-lg border border-border bg-surface-sunken p-0.5">
          {(
            [
              ['inline_prompt', '单轮提示词'],
              ['builtin_transform', '内置变换'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              disabled={props.readOnly === true}
              onClick={() => {
                if (props.readOnly === true) return;
                onPropose(
                  value === 'inline_prompt'
                    ? [{ kind: 'updateStep', nodeId: node.id, patch: { lightPrompt: prompt } }]
                    : [{ kind: 'updateStep', nodeId: node.id, patch: { transformOp: op } }],
                  '切换处理方式',
                );
              }}
              className={
                mode === value
                  ? 'h-7 rounded-md bg-surface font-label-md text-label-md text-accent shadow-sm'
                  : 'h-7 rounded-md font-label-md text-label-md text-text-secondary hover:text-text-primary'
              }
            >
              {label}
            </button>
          ))}
        </div>
        <p className="font-body-sm text-body-sm leading-snug text-text-muted">
          单轮提示词用一条轻量指令处理输入；内置变换无需模型，直接做提取字段、合并输入或格式转换。
        </p>
      </section>

      {mode === 'builtin_transform' ? (
        <section className="space-y-1.5">
          <label className="block font-label-md text-label-md text-text-primary">变换类型</label>
          <select
            className={INPUT_CLASS}
            value={TRANSFORM_OP_LABEL[op]}
            disabled={props.readOnly === true}
            onChange={(event) => {
              if (props.readOnly === true) return;
              const next =
                TRANSFORM_OPS.find((value) => TRANSFORM_OP_LABEL[value] === event.target.value) ??
                DEFAULT_TRANSFORM_OP;
              onPropose(
                [{ kind: 'updateStep', nodeId: node.id, patch: { transformOp: next as LightTransformOp } }],
                '修改内置变换',
              );
            }}
          >
            {TRANSFORM_OPS.map((value) => (
              <option key={value} value={TRANSFORM_OP_LABEL[value]}>
                {TRANSFORM_OP_LABEL[value]}
              </option>
            ))}
          </select>
        </section>
      ) : (
        <section className="space-y-1.5">
          <label className="block font-label-md text-label-md text-text-primary">执行提示词</label>
          <textarea
            rows={5}
            value={prompt}
            readOnly={props.readOnly === true}
            onChange={(event) => {
              if (props.readOnly === true) return;
              setPrompt(event.target.value);
            }}
            onBlur={() => {
              if (props.readOnly === true) return;
              if (prompt === (node.lightSpec?.prompt ?? '')) return;
              onPropose([{ kind: 'updateStep', nodeId: node.id, patch: { lightPrompt: prompt } }], '编辑执行提示词');
            }}
            placeholder="这一步要做什么…"
            className={TEXTAREA_CLASS}
          />
          <SecretReferenceHint texts={[prompt]} secretKeys={props.secretParamKeys ?? []} />
        </section>
      )}
    </div>
  );
}

function SkillSettings(props: NodeDetailDrawerProps & { node: StepNode; skill: SkillSummary | undefined }) {
  const { node, onPropose, onApplyDirect, skills } = props;
  const variant = node.skillRef?.variant;
  const unavailable = stepSource(node, props.skillAvailability) === 'unavailable';
  const switchableSkillOptions = props.skillOptions.filter((option) => !isMetaSkill(option));
  const [body, setBody] = useState(variant?.skillMarkdown ?? '');
  const [scripts, setScripts] = useState<Record<string, string>>(() => ({
    ...(variant?.scripts ?? {}),
  }));
  const [selectedScript, setSelectedScript] = useState<string | null>(
    () => Object.keys(variant?.scripts ?? {}).sort()[0] ?? null,
  );
  const [newScriptName, setNewScriptName] = useState('');
  const [scriptError, setScriptError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const skillId = node.skillRef?.skillId;

  // Load the public body when the step has not forked its own copy, so the editor starts
  // from the real instruction instead of an empty box.
  useEffect(() => {
    if (unavailable || variant !== undefined || skillId === undefined) return;
    let active = true;
    setLoading(true);
    setLoadError(null);
    getSkill(skillId)
      .then((detail) => {
        if (active) setBody(detail.body);
      })
      .catch((cause: unknown) => {
        if (active) setLoadError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [unavailable, variant, skillId]);

  // Follow external variant rewrites (accept, restore, undo/redo) without resetting an
  // in-progress local edit: the signature only changes when the applied package changes.
  useEffect(() => {
    if (variant !== undefined) setBody(variant.skillMarkdown);
  }, [node.id, variant?.skillMarkdown]);

  const variantScriptsKey =
    variant?.scripts === undefined
      ? ''
      : JSON.stringify(Object.entries(variant.scripts).sort(([a], [b]) => a.localeCompare(b)));
  useEffect(() => {
    const next = { ...(variant?.scripts ?? {}) };
    setScripts(next);
    setSelectedScript((current) =>
      current !== null && Object.hasOwn(next, current)
        ? current
        : (Object.keys(next).sort()[0] ?? null),
    );
    setScriptError(null);
  }, [node.id, variantScriptsKey]);

  const scriptNames = Object.keys(scripts).sort();

  const addScript = (): void => {
    if (props.readOnly === true) return;
    const name = newScriptName.trim();
    if (name === '') {
      setScriptError('请输入脚本文件名');
      return;
    }
    if (Object.hasOwn(scripts, name)) {
      setScriptError('已有同名脚本，已在列表中选中');
      setSelectedScript(name);
      return;
    }
    setScripts((current) => ({ ...current, [name]: '' }));
    setSelectedScript(name);
    setNewScriptName('');
    setScriptError(null);
  };

  const removeScript = (name: string): void => {
    if (props.readOnly === true) return;
    const remaining = Object.keys(scripts).filter((item) => item !== name).sort();
    setScripts((current) => {
      const next = { ...current };
      delete next[name];
      return next;
    });
    setSelectedScript((current) =>
      current === name ? (remaining[0] ?? null) : current,
    );
    setScriptError(null);
  };

  /**
   * Save the body and the authoritative whole script set together.
   *
   * An existing variant goes through `updateStep` with the FULL variant object: dropping
   * `baseSkillId`/`baseSkillVersion`/`variantId`/`inputs`/`outputs` would corrupt its
   * identity, and omitting `scripts` would clear companion files the operator did not touch.
   * A public-skill step forks a private variant carrying the same complete package.
   */
  const saveVariant = (): void => {
    if (props.readOnly === true) return;
    if (variant !== undefined) {
      onPropose(
        [
          {
            kind: 'updateStep',
            nodeId: node.id,
            patch: {
              variant: {
                baseSkillId: variant.baseSkillId,
                baseSkillVersion: variant.baseSkillVersion,
                variantId: variant.variantId,
                skillMarkdown: body,
                scripts: { ...scripts },
                inputs: variant.inputs,
                outputs: variant.outputs,
              },
            },
          },
        ],
        '保存为本图定制指令',
      );
      return;
    }
    onPropose(
      [
        {
          kind: 'forkSkillVariant',
          nodeId: node.id,
          skillMarkdown: body,
          scripts: { ...scripts },
        },
      ],
      '保存为本图定制指令',
    );
  };

  const fields = configFields(node, props.skill?.configSchema ?? []);
  const initialDrafts = (): Record<string, string> => {
    const initial: Record<string, string> = {};
    for (const field of fields) {
      initial[field.key] = configDraftText(field.value);
    }
    return initial;
  };
  const [drafts, setDrafts] = useState<Record<string, string>>(initialDrafts);
  const [fieldError, setFieldError] = useState<string | null>(null);
  // Which parameter inputs the operator is actively typing into. A dirty field keeps the
  // typed text through an external `node.config` change; every clean field is resynced below.
  const dirtyFieldsRef = useRef<Set<string>>(new Set());
  // Switching this step to a different skill replaces its `configSchema`; stale draft values
  // keyed to the old schema must be dropped in favour of the new skill's values.
  const schemaKey = `${node.id}|${node.skillRef?.skillId ?? ''}|${fields.map((field) => field.key).join(',')}`;
  useEffect(() => {
    dirtyFieldsRef.current = new Set();
    setDrafts(initialDrafts());
    setFieldError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schemaKey]);

  // `node.config` can change from outside this form — an applied agent edit, undo/redo, or a
  // parameter write from another surface. Keep every *clean* (non-editing) input in step with
  // the latest value, so a later blur cannot echo a stale draft back over the fresh value.
  const configValuesKey = fields
    .map((field) => `${field.key}\u0001${configDraftText(field.value)}`)
    .join('\u0000');
  useEffect(() => {
    setDrafts((current) => {
      const next = { ...current };
      for (const field of fields) {
        if (dirtyFieldsRef.current.has(field.key)) continue;
        next[field.key] = configDraftText(field.value);
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configValuesKey]);

  /** 「设置与指令」 manual controls write directly when the shell offers it, else preview. */
  const applySetting = (mutations: GraphMutation[], label: string): void => {
    if (props.readOnly === true) return;
    if (onApplyDirect !== undefined) onApplyDirect(mutations, label);
    else onPropose(mutations, label);
  };

  const commitField = (key: string, type: 'string' | 'number' | 'boolean' | 'array' | 'object'): void => {
    if (props.readOnly === true) return;
    // Only a field the operator actually edited may produce a write. A plain focus/blur must
    // never fire a no-op update that appends a spurious「修改技能参数」history entry.
    if (!dirtyFieldsRef.current.has(key)) return;
    const raw = drafts[key] ?? '';
    const parsed = parseConfigValue(raw, type);
    if (!parsed.ok) {
      setFieldError(`「${key}」的值格式不正确`);
      return;
    }
    setFieldError(null);
    // Commit against the *latest* `node.config`, merging only this one key. Writing the whole
    // draft map back would let a stale field clobber a value another surface just changed.
    const config = stepConfig(node);
    if (configValueEquals(parsed.value, config[key])) {
      dirtyFieldsRef.current.delete(key);
      return;
    }
    const nextConfig = { ...config, [key]: parsed.value };
    dirtyFieldsRef.current.delete(key);
    // A manually typed 技能参数 is a direct write: it goes straight into the undo stack, not
    // through the AI-proposal preview sheet.
    applySetting([{ kind: 'updateStep', nodeId: node.id, patch: { config: nextConfig } }], '修改技能参数');
  };

  const browserCapable = skillDeclaresBrowserTools(props.skill?.allowedTools ?? []);
  const nodeConfig = stepConfig(node);
  const selectedProfile =
    typeof nodeConfig['browserProfileKey'] === 'string'
      ? (nodeConfig['browserProfileKey'] as string)
      : '';
  // A profile the operator saved and later deleted must not leave a blank select: fall back
  // to the anonymous option rather than showing an empty, unselectable value.
  const profileMissing =
    selectedProfile !== '' && !props.browserProfiles.some((profile) => profile.profileKey === selectedProfile);

  return (
    <div className="space-y-space-lg">
      {!unavailable ? (
      <section className="space-y-1.5">
        <div className="flex items-center justify-between">
          <label className="block font-label-md text-label-md text-text-primary">步骤指令（Skill 规范）</label>
          <span className="font-label-sm text-label-sm text-text-muted">
            {variant !== undefined ? '本图定制指令' : '公共技能原文'}
          </span>
        </div>
        {loading ? (
          <p className="font-body-sm text-body-sm text-text-muted">读取技能正文…</p>
        ) : null}
        {loadError === null ? null : (
          <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
            {loadError}
          </p>
        )}
        <textarea
          rows={6}
          data-skill-markdown-editor="true"
          aria-label="Skill 规范正文"
          value={body}
          readOnly={props.readOnly === true}
          onChange={(event) => {
            if (props.readOnly === true) return;
            setBody(event.target.value);
          }}
          placeholder="这一步的指令 / 提示词…"
          className={TEXTAREA_CLASS}
        />
        <SecretReferenceHint
          texts={[body, JSON.stringify(node.config)]}
          secretKeys={props.secretParamKeys ?? []}
        />

        <div
          data-skill-scripts="true"
          className="space-y-1.5 border-t border-border/60 pt-2"
        >
          <div className="flex items-center justify-between gap-2">
            <label className="block font-label-md text-label-md text-text-primary">
              随附脚本
            </label>
            <span className="font-label-sm text-label-sm text-text-muted">
              {scriptNames.length === 0 ? '无脚本' : `${String(scriptNames.length)} 个文件`}
            </span>
          </div>
          <p className="font-body-sm text-body-sm leading-snug text-text-muted">
            随本图定制指令一起保存；可新增、修改或删除脚本文件。
          </p>
          {scriptNames.length === 0 ? (
            <p data-skill-scripts-empty="true" className="font-body-sm text-body-sm text-text-muted">
              暂无脚本文件
            </p>
          ) : (
            <ul className="space-y-1">
              {scriptNames.map((name) => (
                <li key={name} className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-pressed={selectedScript === name}
                    data-script-file={name}
                    onClick={() => setSelectedScript(name)}
                    className={`flex h-7 min-w-0 flex-1 items-center rounded-lg border px-2 text-left font-mono-sm text-mono-sm ${
                      selectedScript === name
                        ? 'border-accent bg-accent-soft/60 text-accent-ink'
                        : 'border-border bg-surface-raised text-text-primary hover:bg-surface-sunken'
                    }`}
                  >
                    <span className="truncate">{name}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`删除脚本 ${name}`}
                    data-script-delete={name}
                    disabled={props.readOnly === true}
                    onClick={() => removeScript(name)}
                    className="flex h-7 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-raised px-2 font-label-sm text-label-sm text-danger-ink hover:bg-danger-soft/50"
                  >
                    删除
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              aria-label="新脚本文件名"
              value={newScriptName}
              disabled={props.readOnly === true}
              onChange={(event) => {
                if (props.readOnly === true) return;
                setNewScriptName(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  addScript();
                }
              }}
              placeholder="新脚本文件名，如 normalize-likes.mjs"
              className={`${INPUT_CLASS} min-w-0 flex-1`}
            />
            <button
              type="button"
              data-script-add="true"
              disabled={props.readOnly === true}
              onClick={addScript}
              className={SECONDARY_BTN}
            >
              新增脚本
            </button>
          </div>
          {scriptError === null ? null : (
            <p role="alert" className="font-label-sm text-label-sm text-danger-ink">
              {scriptError}
            </p>
          )}
          {selectedScript === null ? null : (
            <div className="space-y-1" data-script-editor={selectedScript}>
              <label className="block font-label-sm text-label-sm text-text-secondary">
                脚本正文：{selectedScript}
              </label>
              <textarea
                rows={8}
                aria-label={`脚本正文 ${selectedScript}`}
                value={scripts[selectedScript] ?? ''}
                readOnly={props.readOnly === true}
                onChange={(event) => {
                  if (props.readOnly === true) return;
                  setScripts((current) => ({
                    ...current,
                    [selectedScript]: event.target.value,
                  }));
                }}
                placeholder="脚本内容…"
                className={`${TEXTAREA_CLASS} font-mono-sm text-mono-sm`}
              />
            </div>
          )}
        </div>

        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            className={PRIMARY_BTN}
            disabled={props.readOnly === true}
            onClick={saveVariant}
          >
            保存为本图定制指令
          </button>
          {variant !== undefined ? (
            <button
              type="button"
              className={SECONDARY_BTN}
              disabled={props.readOnly === true}
              onClick={() => {
                if (props.readOnly === true) return;
                onPropose([{ kind: 'updateStep', nodeId: node.id, patch: { variant: null } }], '恢复使用公共原版');
              }}
            >
              恢复使用公共原版
            </button>
          ) : null}
          {canPublish(node) ? (
            <button
              type="button"
              className={SECONDARY_BTN}
              disabled={props.readOnly === true}
              onClick={() => {
                if (props.readOnly === true) return;
                onPropose(
                  [{ kind: 'promoteVariantToSkill', nodeId: node.id, targetSkillId: skillId ?? node.id }],
                  '发布为公共技能',
                );
              }}
            >
              发布为公共技能
            </button>
          ) : null}
        </div>
      </section>
      ) : null}

      <SkillMcpMounts {...props} node={node} />

      <section className="space-y-1.5">
        <label className="block font-label-md text-label-md text-text-primary">更换技能</label>
        <select
          className={INPUT_CLASS}
          value={skillId ?? ''}
          disabled={props.readOnly === true}
          onChange={(event) => {
            if (props.readOnly === true) return;
            onPropose(
              [{ kind: 'updateStep', nodeId: node.id, patch: { skillId: event.target.value } }],
              '更换技能',
            );
          }}
        >
          {skillId !== undefined &&
          !switchableSkillOptions.some((option) => option.skillId === skillId) ? (
            <option value={skillId} disabled>
              {unavailable
                ? `技能不可用（已失效）：${skillId}`
                : `当前技能（不在可选列表）：${skillId}`}
            </option>
          ) : null}
          {switchableSkillOptions.map((option) => (
            <option key={option.skillId} value={option.skillId}>
              {option.name}
              {option.description !== undefined && /[\u4e00-\u9fff]/u.test(option.description)
                ? ` · ${option.description}`
                : ''}
            </option>
          ))}
        </select>
      </section>

      {fields.length === 0 ? null : (
        <section className="space-y-2">
          <label className="block font-label-md text-label-md text-text-primary">技能参数</label>
          {fieldError === null ? null : (
            <p className="font-label-sm text-label-sm text-danger-ink">{fieldError}</p>
          )}
          <div className="space-y-space-sm">
            {fields.map((field) => (
              <div key={field.key} className="flex flex-col gap-0.5">
                <label className="font-label-sm text-label-sm text-text-secondary">{field.label}</label>
                <input
                  className={INPUT_CLASS}
                  value={drafts[field.key] ?? ''}
                  disabled={props.readOnly === true}
                  onChange={(event) => {
                    if (props.readOnly === true) return;
                    dirtyFieldsRef.current.add(field.key);
                    setDrafts((current) => ({ ...current, [field.key]: event.target.value }));
                  }}
                  onBlur={() => commitField(field.key, field.type)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') commitField(field.key, field.type);
                  }}
                />
                {field.description === undefined ? null : (
                  <p className="font-body-sm text-body-sm text-text-muted">{field.description}</p>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {browserCapable ? (
        <section className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="block font-label-md text-label-md text-text-primary">指定登录会话（可选）</label>
            <button
              type="button"
              disabled={props.readOnly === true}
              onClick={() => {
                if (props.readOnly === true) return;
                props.onCreateProfile?.();
              }}
              className="font-label-sm text-label-sm text-accent hover:underline disabled:opacity-50"
            >
              + 新建网站会话
            </button>
          </div>
          <p className="font-body-sm text-body-sm text-text-muted">
            默认按网站自动匹配并复用已记住的登录态；仅需固定使用某个会话时再手动指定。
          </p>
          <select
            className={INPUT_CLASS}
            value={profileMissing ? '' : selectedProfile}
            disabled={props.readOnly === true}
            onChange={(event) => {
              if (props.readOnly === true) return;
              const nextConfig = { ...stepConfig(node) };
              if (event.target.value === '') delete nextConfig['browserProfileKey'];
              else nextConfig['browserProfileKey'] = event.target.value;
              // Switching the session is a manual setting: write it directly (undoable),
              // not through the AI-proposal preview sheet.
              applySetting([{ kind: 'updateStep', nodeId: node.id, patch: { config: nextConfig } }], '选择网站账号');
            }}
          >
            <option value="">自动按网站匹配</option>
            {props.browserProfiles.map((profile) => (
              <option key={profile.id} value={profile.profileKey}>
                {profile.displayName} · {profileStatusLabel(profile.status)}
              </option>
            ))}
          </select>
          {profileMissing ? (
            <p className="font-label-sm text-label-sm text-warning-ink">
              原指定的登录会话已被删除，已回退为自动按网站匹配，请重新选择。
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

/** Render a config value as the text a parameter input shows. */
function configDraftText(value: unknown): string {
  return value === undefined || value === null ? '' : String(value);
}

/**
 * Equality for a parsed config value and the value already in `node.config`. Structural (JSON)
 * comparison handles the array/object fields parsed out of the input; primitives compare fast.
 */
function configValueEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function profileStatusLabel(status: string): string {
  if (status === 'active') return '已登录';
  if (status === 'pending_login') return '需重新登录';
  if (status === 'expired') return '已过期';
  if (status === 'revoked') return '需重新登录';
  return '未登录';
}

function StepHistory(props: {
  node: StepNode;
  graph: GraphIR;
  run: RunView | null;
  liveEvents: readonly CanvasStreamEvent[];
  items?: readonly RunNodeItem[];
}) {
  const { node, graph, run } = props;
  const runId = run?.runId ?? null;
  // Bind the fetched trace to the run it came from. Clearing it immediately on a run switch
  // and filtering by runId prevents a failed new fetch from leaving the previous run's MCP
  // calls on screen (Issue #159 R2 P2-8).
  const [fetched, setFetched] = useState<{
    runId: string;
    events: CanvasStreamEvent[];
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [traceItemKey, setTraceItemKey] = useState('');
  const runNode = run?.nodes.find((entry) => entry.nodeId === node.id);

  // A new run (or node) must not keep a filter key from the previous run, or every new
  // item's events would be hidden (Issue #159 R1).
  useEffect(() => {
    setTraceItemKey('');
  }, [runId, node.id]);

  const producedIds = useMemo(() => producedArtifactIdsOf(graph, node.id), [graph, node.id]);
  const relevantIds = useMemo(() => new Set([node.id, ...producedIds]), [node.id, producedIds]);

  useEffect(() => {
    setFetched(null);
    setError(null);
    if (runId === null) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    getNodeTrace(runId, node.id)
      .then((trace) => {
        if (active) setFetched({ runId, events: trace.events });
      })
      .catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [runId, node.id]);

  const fetchedEvents = useMemo(
    () => (fetched !== null && fetched.runId === runId ? fetched.events : []),
    [fetched, runId],
  );
  const mergedEvents = useMemo(() => {
    const bySeq = new Map<number, CanvasStreamEvent>();
    for (const event of fetchedEvents) bySeq.set(event.seq, event);
    for (const event of props.liveEvents) {
      if (runId !== null && event.runId !== runId) continue;
      if (relevantIds.has(event.nodeId)) bySeq.set(event.seq, event);
    }
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }, [fetchedEvents, props.liveEvents, relevantIds, runId]);
  const itemKeys = useMemo(() => {
    const keys: string[] = [];
    for (const event of mergedEvents) {
      const payloadKey = event.payload?.['itemKey'];
      const key =
        typeof event.itemKey === 'string' && event.itemKey !== ''
          ? event.itemKey
          : typeof payloadKey === 'string' && payloadKey !== ''
            ? payloadKey
            : undefined;
      if (key !== undefined && !keys.includes(key)) keys.push(key);
    }
    return keys;
  }, [mergedEvents]);
  useEffect(() => {
    if (traceItemKey !== '' && !itemKeys.includes(traceItemKey)) setTraceItemKey('');
  }, [itemKeys, traceItemKey]);
  const scopedEvents = useMemo(
    () => filterTraceEventsForItem(mergedEvents, traceItemKey),
    [mergedEvents, traceItemKey],
  );
  const timeline = useMemo(() => buildTraceTimeline(scopedEvents), [scopedEvents]);
  const mcpCalls = useMemo(
    () => buildMcpToolCalls(scopedEvents.filter((event) => event.nodeId === node.id)),
    [scopedEvents, node.id],
  );

  return (
    <div className="flex flex-col gap-3" data-step-process="true">
      {runNode?.modelSnapshot == null ? null : (
        <RunStepModelUsage snapshot={runNode.modelSnapshot} />
      )}
      {itemKeys.length === 0 ? null : (
        <label className="flex items-center gap-2 font-label-sm text-label-sm text-text-secondary">
          <span className="shrink-0">按条目查看</span>
          <select
            data-trace-item-filter="true"
            aria-label="按并发条目过滤执行记录"
            value={traceItemKey}
            onChange={(event) => setTraceItemKey(event.target.value)}
            className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-surface px-2 font-body-sm text-body-sm text-text-primary outline-none focus:border-accent"
          >
            <option value="">全部条目</option>
            {itemKeys.map((key, index) => {
              const itemIndex = props.items?.findIndex((item) => item.itemKey === key) ?? -1;
              const ordinal = itemIndex >= 0 ? itemIndex + 1 : index + 1;
              return (
                <option key={key} value={key}>
                  第 {String(ordinal)} 条
                </option>
              );
            })}
          </select>
        </label>
      )}
      <McpToolCallsSection calls={mcpCalls} />
      <TimelineView loading={loading} error={error} entries={timeline} hasRun={runId !== null} />
      <ProcessLogs
        nodeId={node.id}
        logs={nodeLogs(runNode)}
        toolResultSummary={nodeToolResultSummary(runNode)}
        screenshotUrl={nodeScreenshotUrl(runNode)}
      />
    </div>
  );
}

/**
 * The container's scrubbed output log plus, when the backend returns one, a browser step's
 * key screenshot. Rendered under the human timeline in the 「执行记录」 tab so a failure can
 * be diagnosed from the raw log the operator was previously only able to see in the shell's
 * stdout. Everything has an explicit empty/loading state — never a blank panel.
 */
function ProcessLogs(props: {
  nodeId: string;
  logs: string | undefined;
  toolResultSummary: string | undefined;
  screenshotUrl: string | undefined;
}) {
  return (
    <div className="flex flex-col gap-2 border-t border-border/60 pt-3" data-process-logs="true">
      {props.toolResultSummary === undefined ? null : (
        <details className="rounded-lg border border-border bg-surface-sunken/60" open={false}>
          <summary className="cursor-pointer list-none px-2.5 py-1.5 font-label-md text-label-md text-text-secondary hover:text-text-primary">
            工具结果摘要
          </summary>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words border-t border-border/50 px-2.5 py-2 font-mono-sm text-mono-sm text-text-muted">
            {props.toolResultSummary}
          </pre>
        </details>
      )}
      {props.screenshotUrl === undefined ? null : (
        <figure className="overflow-hidden rounded-lg border border-border bg-surface-sunken">
          <figcaption className="px-2.5 py-1.5 font-label-sm text-label-sm text-text-secondary">
            关键过程截图
          </figcaption>
          <img
            src={props.screenshotUrl}
            alt="步骤关键过程截图"
            loading="lazy"
            className="max-h-64 w-full object-contain"
          />
        </figure>
      )}
      <details className="group rounded-lg border border-border bg-surface-sunken/60" open={false}>
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-2.5 py-1.5 font-label-md text-label-md text-text-secondary">
          <span className="inline-flex items-center gap-1.5">
            <Icon name="description" size={14} />
            <span>容器日志（已脱敏截断）</span>
          </span>
          <Icon name="expand_more" size={14} className="transition-transform group-open:rotate-180" />
        </summary>
        {props.logs === undefined ? (
          <p className="px-2.5 pb-2 font-body-sm text-body-sm text-text-muted">
            这个节点还没有可用的容器日志。
          </p>
        ) : (
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words border-t border-border/50 px-2.5 py-2 font-mono-sm text-mono-sm text-text-primary">
            {props.logs}
          </pre>
        )}
      </details>
    </div>
  );
}

function TimelineView(props: {
  loading: boolean;
  error: string | null;
  entries: readonly TimelineEntry[];
  hasRun: boolean;
}) {
  if (props.loading) {
    return <p className="font-body-sm text-body-sm text-text-muted">正在读取执行记录…</p>;
  }
  if (props.error !== null) {
    return (
      <p className="break-words rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
        {props.error}
      </p>
    );
  }
  if (props.entries.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-1 py-space-xl text-center">
        <Icon name="history" size={22} className="text-text-muted" />
        <p className="font-body-sm text-body-sm text-text-muted">
          {props.hasRun ? '这个节点还没有执行记录。' : '暂无执行记录，运行工作流后可在此查看执行过程'}
        </p>
      </div>
    );
  }
  return (
    <ol className="space-y-2" data-trace-timeline="true">
      {props.entries.map((entry) => (
        <li key={entry.seq} className="flex items-start gap-2">
          <span
            className={`mt-1 h-2 w-2 shrink-0 rounded-full ${
              entry.tone === 'success'
                ? 'bg-success'
                : entry.tone === 'error'
                  ? 'bg-danger'
                  : entry.tone === 'wait'
                    ? 'bg-warning'
                    : 'bg-accent'
            }`}
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <p className="font-body-sm text-body-sm text-text-primary">{entry.title}</p>
            {entry.detail === undefined ? null : (
              <p className="mt-0.5 break-words font-label-sm text-label-sm text-text-muted">
                {entry.detail}
              </p>
            )}
            {entry.toolResultSummary === undefined ? null : (
              <details className="mt-1 rounded border border-border/60 bg-surface-sunken/60">
                <summary className="cursor-pointer list-none px-2 py-1 font-label-sm text-label-sm text-text-secondary hover:text-text-primary">
                  工具结果摘要
                </summary>
                <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words border-t border-border/50 px-2 py-1 font-mono-sm text-mono-sm text-text-muted">
                  {entry.toolResultSummary}
                </pre>
              </details>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

/* ------------------------------------------------------------------ *
 * Artifact drawer
 * ------------------------------------------------------------------ */

function ArtifactDrawer(props: NodeDetailDrawerProps & { node: ArtifactNode }) {
  const { node, graph, run, previews, previewErrors, onLoadPreview } = props;
  const runNode = run?.nodes.find((entry) => entry.nodeId === node.id);
  const failure = artifactFailureMessage(graph, node.id, run);
  const preview = previews[node.id];
  const previewError = previewErrors[node.id];
  // Text / markdown / JSON artifacts have no `artifactUrl` (only binary media do), so the
  // download button falls back to the signed preview URL with `?download=1`, or a Blob of
  // the body that is already on screen. Without this the button stayed disabled for every
  // text-like artifact.
  const previewUrl = preview?.url;
  const producer = producerStepOf(graph, node.id);
  const manual = runNode?.artifact?.origin === 'manual';
  const humanRelay = runNode?.artifact?.origin === 'human_relay';
  // 只有确实存在 AI 原稿行（aiOriginalArtifactId 已定义）才谈得上恢复；接力产物无 AI 行。
  const showRestore = humanRelay !== true && props.hasAiOriginal === true;
  const fromCache = runNode?.fromCache === true;
  const [copied, setCopied] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const wantsPreview = node.dataType.media === 'markdown' || node.dataType.media === 'text' || node.dataType.media === 'json';

  /*
   * Fetch the body at most once per artifact.
   *
   * The preview dispatcher clears the error slot whenever a request starts, so an effect that
   * only guards on "no body and no error yet" keeps seeing an empty slot: every render would
   * fire another fetch, whose dispatch clears the error again, driving React into an infinite
   * "Maximum update depth exceeded" loop the moment the drawer and a review modal are both
   * subscribed to the same preview (the JSON / text branch — a media kind that has no preview
   * of its own never trips it). A ref keyed by run + artifact is the same guard the canvas card
   * uses, and it collapses the fetch to one call per artifact while still letting a manual
   * retry (which calls `onLoadPreview` directly) through.
   */
  const requestedPreview = useRef<string | null>(null);
  useEffect(() => {
    requestedPreview.current = null;
  }, [run?.runId]);
  useEffect(() => {
    if (!wantsPreview) return;
    const artifactId = runNode?.artifact?.artifactId;
    if (artifactId === undefined) return;
    if (preview !== undefined || previewError !== undefined) return;
    const key = `${run?.runId ?? ''}:${artifactId}`;
    if (requestedPreview.current === key) return;
    requestedPreview.current = key;
    onLoadPreview(node.id);
  }, [wantsPreview, runNode?.artifact?.artifactId, preview, previewError, node.id, onLoadPreview, run?.runId]);

  const view = artifactPreviewView({
    media: node.dataType.media,
    sizeBytes: runNode?.artifact?.sizeBytes ?? 0,
    ...(runNode?.artifactUrl === undefined ? {} : { artifactUrl: runNode.artifactUrl }),
    ...(runNode?.downloadUrl === undefined ? {} : { downloadUrl: runNode.downloadUrl }),
    ...(runNode?.artifact?.summary === undefined ? {} : { summary: runNode.artifact.summary }),
    preview: preview ?? null,
    previewError: previewError ?? null,
    loading: wantsPreview && runNode?.artifact !== undefined && preview === undefined && previewError === undefined,
    textLines: 40,
    fromCache,
  });

  // Prefer the backend's save-as URL: it is minted for every artifact kind (not only
  // browser-fetchable media) with `download=1&name=<label>.<ext>`, so a json/markdown/text
  // file saves with a real extension instead of an opaque key. Only when the run view carries
  // no `downloadUrl` do we fall back to the signed preview URL — and even then we append the
  // canonical extension so the fallback is a named file, never a nameless blob.
  const downloadUrl =
    view.downloadUrl ??
    (previewUrl !== undefined && previewUrl !== ''
      ? `${previewUrl}${previewUrl.includes('?') ? '&' : '?'}download=1&name=${encodeURIComponent(
          `${node.label}.${MEDIA_EXTENSIONS[node.dataType.media]}`,
        )}`
      : undefined);

  // The shared `ArtifactPreview` draws a single image, but a `list` / `bundle` product is an
  // album: the old bespoke body showed its first URL, an `alt` of the node label and a
  // 「共 N 张图片」 counter. None of that lives in the shared view, so restore it here from
  // the run node's own data without touching ui-canvas.
  const mediaUrls = runNode?.mediaUrls ?? [];
  const drawerView =
    view.kind === 'image'
      ? {
          ...view,
          fileName: node.label,
          ...(mediaUrls.length > 0 ? { imageUrl: mediaUrls[0] } : {}),
        }
      : view;

  const copy = (): void => {
    const value =
      preview?.text ??
      (preview?.json === undefined ? undefined : JSON.stringify(preview.json, null, 2)) ??
      runNode?.artifact?.summary ??
      '';
    if (value === '') return;
    void navigator.clipboard?.writeText(value).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <>
      <div className="shrink-0 border-b border-border/60 px-space-lg pb-space-md pt-space-lg">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <Icon name="description" size={18} />
            </div>
            <h2 className="min-w-0 break-words font-headline-sm text-headline-sm text-text-primary">{node.label}</h2>
          </div>
          <CloseButton onClose={props.onClose} />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {runNode?.state === 'failed' ? (
            <Badge tone="danger">
              <span className="h-1.5 w-1.5 rounded-full bg-danger" aria-hidden="true" />
              失败
            </Badge>
          ) : null}
          {node.requiresApproval === true ? (
            <Badge tone="warning">
              <span className="h-1.5 w-1.5 rounded-full bg-warning" aria-hidden="true" />
              待确认
            </Badge>
          ) : null}
          {node.deliverable === true ? <Badge tone="accent">最终交付物</Badge> : null}
          {manual ? <Badge tone="neutral">已手动改稿</Badge> : null}
          {humanRelay ? <Badge tone="neutral">已人工接力</Badge> : null}
          {fromCache ? (
            <Badge tone="success">
              <Icon name="bolt" size={12} />
              已复用缓存结果（未重跑）
            </Badge>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-space-md overflow-y-auto px-space-lg py-space-md">
        <AlignmentEntryCard
          graph={graph}
          nodeId={node.id}
          readOnly={props.readOnly === true}
          {...(props.onOpenAlignment === undefined
            ? {}
            : { onOpenAlignment: props.onOpenAlignment })}
        />

        {failure === null ? null : (
          <section
            data-artifact-failure="true"
            className="space-y-2 rounded-xl border border-danger/30 bg-danger-soft/60 p-space-md"
          >
            <p className="break-words font-body-sm text-body-sm leading-relaxed text-danger-ink">{failure.message}</p>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                className={`${PRIMARY_BTN} flex-1`}
                disabled={props.readOnly === true}
                title={props.readOnly === true ? '请先返回编辑草稿' : undefined}
                onClick={() => props.onRerun(node.id, 'single')}
              >
                仅重试此步
              </button>
              <button
                type="button"
                className={`${SECONDARY_BTN} flex-1`}
                disabled={props.readOnly === true}
                title={props.readOnly === true ? '请先返回编辑草稿' : undefined}
                onClick={() => props.onRerun(node.id, 'downstream')}
              >
                重跑下游
              </button>
            </div>
            {failure.modelConfig ? (
              <button
                type="button"
                className={`${SECONDARY_BTN} w-full`}
                onClick={() => props.onOpenSettings?.()}
              >
                去检查模型设置
              </button>
            ) : null}
          </section>
        )}

        {producer === undefined ? null : (
          <div className="flex items-center justify-between rounded-lg border border-border/60 bg-surface px-space-md py-2">
            <span className="min-w-0 truncate font-body-sm text-body-sm text-text-secondary">
              由「{producer.label}」生成
            </span>
            <button
              type="button"
              data-jump-trace={producer.id}
              onClick={() => props.onSelectNode(producer.id, 'history')}
              className="ml-2 flex shrink-0 items-center gap-0.5 font-label-md text-label-md text-accent hover:underline"
            >
              查看过程
              <Icon name="chevron_right" size={15} />
            </button>
          </div>
        )}

        <ArtifactPreview view={drawerView} density="drawer" />
        {drawerView.kind === 'image' && mediaUrls.length > 1 ? (
          <p className="font-label-sm text-label-sm text-text-muted" data-image-count="true">
            共 {mediaUrls.length} 张图片
          </p>
        ) : null}

        <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border bg-surface" data-role-toggles="true">
          <ApprovalToggle
            label="设成审批点（跑完先让我确认）"
            checked={node.requiresApproval === true}
            disabled={props.readOnly === true}
            onChange={() => {
              if (props.readOnly === true) return;
              props.onPropose(
                [
                  {
                    kind: 'setApproval',
                    nodeId: node.id,
                    requiresApproval: node.requiresApproval !== true,
                  },
                ],
                node.requiresApproval === true ? '取消审批点' : '设为审批点',
              );
            }}
          />
          <ApprovalToggle
            label="标成最终交付物"
            checked={node.deliverable === true}
            disabled={props.readOnly === true}
            onChange={() => {
              if (props.readOnly === true) return;
              props.onPropose(
                [
                  {
                    kind: 'setApproval',
                    nodeId: node.id,
                    requiresApproval: node.requiresApproval === true,
                    deliverable: node.deliverable !== true,
                  },
                ],
                node.deliverable === true ? '取消交付物' : '标成最终交付物',
              );
            }}
          />
        </div>
      </div>

      <div className="shrink-0 space-y-space-sm border-t border-border bg-surface px-space-lg py-space-md">
        <button
          type="button"
          className={`${PRIMARY_BTN} w-full`}
          disabled={props.readOnly === true}
          title={props.readOnly === true ? '历史回看为只读' : undefined}
          onClick={() => {
            if (props.readOnly === true) return;
            props.onOpenReview(node.id);
          }}
        >
          <Icon name="fact_check" size={16} />
          展开审校 / 编辑
        </button>
      </div>
      <div className={`grid shrink-0 ${showRestore ? 'grid-cols-4' : 'grid-cols-3'} gap-1.5 border-t border-border px-space-lg py-space-md`} data-artifact-actions="true">
        <button
          type="button"
          onClick={copy}
          className="flex h-7 items-center justify-center rounded-lg border border-border bg-surface-raised font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
        >
          {copied ? '已复制' : '复制'}
        </button>
        <button
          type="button"
          data-download-url={downloadUrl}
          disabled={downloadUrl === undefined && preview?.text === undefined}
          onClick={() => {
            if (downloadUrl !== undefined) {
              openSafeUrl(downloadUrl);
              return;
            }
            if (preview?.text !== undefined) {
              const blob = new Blob([preview.text], { type: 'text/plain;charset=utf-8' });
              const href = URL.createObjectURL(blob);
              const anchor = document.createElement('a');
              anchor.href = href;
              anchor.download = `${node.label}.txt`;
              anchor.click();
              URL.revokeObjectURL(href);
            }
          }}
          className="flex h-7 items-center justify-center rounded-lg border border-border bg-surface-raised font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
        >
          下载
        </button>
        <button
          type="button"
          disabled={runNode?.artifact === undefined || props.readOnly === true}
          onClick={() => {
            if (props.readOnly === true) return;
            fileInput.current?.click();
          }}
          className="flex h-7 items-center justify-center rounded-lg border border-border bg-surface-raised font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
        >
          替换文件
        </button>
        {showRestore ? (
          <button
            type="button"
            disabled={!manual || props.readOnly === true}
            onClick={() => {
              if (props.readOnly === true) return;
              props.onRestoreArtifact(node.id);
            }}
            className="flex h-7 items-center justify-center rounded-lg border border-border bg-surface-raised font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken hover:text-text-primary disabled:opacity-40"
          >
            恢复 AI 原稿
          </button>
        ) : null}
        <input
          ref={fileInput}
          type="file"
          className="hidden"
          data-artifact-replace-input="true"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file !== undefined) props.onReplaceArtifact(node.id, file);
            event.target.value = '';
          }}
        />
      </div>
    </>
  );
}

/** A labelled on/off switch for an artifact's role flags; `setApproval` writes it live. */
function ApprovalToggle(props: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange(): void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      disabled={props.disabled === true}
      onClick={() => {
        if (props.disabled === true) return;
        props.onChange();
      }}
      className="flex w-full items-center justify-between px-space-md py-2.5 text-left hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-50"
    >
      <span className="font-body-md text-body-md text-text-primary">{props.label}</span>
      <span
        className={`flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 ${
          props.checked ? 'justify-end bg-accent-solid' : 'justify-start border border-border bg-surface-sunken'
        }`}
      >
        <span className="h-4 w-4 rounded-full bg-white shadow-sm" />
      </span>
    </button>
  );
}

/* ------------------------------------------------------------------ *
 * Entry drawer
 * ------------------------------------------------------------------ */

function EntryDrawer(props: NodeDetailDrawerProps & { node: ArtifactNode }) {
  const { node, onPropose } = props;
  const attachments = sourceInputAttachments(node.sourceInput);
  const storedText = typeof node.sourceInput?.value === 'string' ? node.sourceInput.value : '';
  const [text, setText] = useState(storedText);
  // External undo/redo or an assistant rewrite of the entry value updates the local box.
  useEffect(() => {
    setText(storedText);
  }, [node.id, storedText]);
  const [dragging, setDragging] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const commitText = (next: string): void => {
    if (props.readOnly === true) return;
    if (next === storedText) return;
    // A value-only patch keeps the attachment list: the mutation is a merge, not an overwrite.
    onPropose([{ kind: 'setSourceInput', nodeId: node.id, value: next }], `编辑入口 ${node.label}`);
  };

  const removeAttachment = (target: SourceAttachment): void => {
    if (props.readOnly === true) return;
    const remaining = attachments.filter((attachment) => attachment.assetUri !== target.assetUri);
    // Sending the remaining list (without a value) removes exactly that file and leaves the
    // text untouched — the two halves of an entry are independent.
    onPropose(
      [{ kind: 'setSourceInput', nodeId: node.id, attachments: remaining }],
      `删除入口附件 ${attachmentName(target)}`,
    );
  };

  const upload = (files: FileList | null): void => {
    if (props.readOnly === true || files === null) return;
    const list = Array.from(files);
    if (list.length > 0) void props.onUploadSourceAsset(node.id, list);
  };

  return (
    <>
      <div className="shrink-0 border-b border-border/60 px-space-lg pb-space-md pt-space-lg">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <Icon name="assignment" size={18} />
            </div>
            <h2 className="min-w-0 break-words font-headline-sm text-headline-sm text-text-primary">{node.label}</h2>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={props.readOnly === true}
              onClick={() => {
                if (props.readOnly === true) return;
                setEditorOpen(true);
              }}
              className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface-raised px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-50"
            >
              <Icon name="edit_document" size={14} />
              放大编辑
            </button>
            <CloseButton onClose={props.onClose} />
          </div>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Badge tone="accent">入口</Badge>
          <Badge tone="neutral">{mediaLabel(node)}</Badge>
          {attachments.length > 0 ? <Badge tone="neutral">附件 {attachments.length}</Badge> : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-space-md overflow-y-auto px-space-lg py-space-md">
        <section className="space-y-1.5">
          <label className="block font-label-md text-label-md text-text-primary">入口文本</label>
          <textarea
            rows={6}
            value={text}
            readOnly={props.readOnly === true}
            onChange={(event) => {
              if (props.readOnly === true) return;
              setText(event.target.value);
            }}
            onBlur={() => commitText(text)}
            placeholder="写一句话，描述你希望产出什么…"
            data-entry-textarea="true"
            className={TEXTAREA_CLASS}
          />
        </section>

        <section className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="block font-label-md text-label-md text-text-primary">附件</label>
            <span className="font-mono-sm text-mono-sm text-text-muted">{attachments.length}</span>
          </div>
          {attachments.length === 0 ? null : (
            <ul className="space-y-1.5" data-entry-attachments="true">
              {attachments.map((attachment) => (
                <li
                  key={attachment.assetUri}
                  className="flex items-center gap-1.5 rounded-lg border border-border bg-surface-raised px-2 py-1.5"
                >
                  <Icon name="description" size={14} className="shrink-0 text-accent" />
                  <span className="min-w-0 flex-1 truncate font-body-sm text-body-sm text-text-primary">
                    {attachmentName(attachment)}
                  </span>
                  <span className="shrink-0 font-mono-sm text-mono-sm text-text-muted">
                    {attachment.sizeBytes === undefined ? '' : formatBytes(attachment.sizeBytes)}
                  </span>
                  <button
                    type="button"
                    aria-label={`删除附件 ${attachmentName(attachment)}`}
                    data-remove-attachment={attachment.assetUri}
                    disabled={props.readOnly === true}
                    onClick={() => removeAttachment(attachment)}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-danger-soft hover:text-danger-ink disabled:opacity-40"
                  >
                    <Icon name="delete" size={13} />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              if (props.readOnly !== true) upload(event.dataTransfer.files);
            }}
            className={`flex flex-col items-center justify-center gap-1 rounded-lg border-2 border-dashed px-3 py-4 text-center ${
              dragging ? 'border-accent bg-accent-soft' : 'border-border'
            }`}
          >
            <Icon name="upload_file" size={18} className="text-text-muted" />
            <p className="font-body-sm text-body-sm text-text-muted">
              拖拽文件到这里，或
              <button
                type="button"
                disabled={props.readOnly === true}
                onClick={() => {
                  if (props.readOnly === true) return;
                  fileInput.current?.click();
                }}
                className="ml-1 text-accent hover:underline disabled:opacity-50"
              >
                点击选择
              </button>
            </p>
            <p className="font-label-sm text-label-sm text-text-muted">支持一次添加多个附件</p>
            <input
              ref={fileInput}
              type="file"
              multiple
              className="hidden"
              data-entry-upload-input="true"
              onChange={(event) => {
                upload(event.target.files);
                event.target.value = '';
              }}
            />
          </div>
        </section>
      </div>

      {editorOpen ? (
        <EntryBigEditor
          initial={text}
          onClose={() => setEditorOpen(false)}
          onSave={(next) => {
            setText(next);
            commitText(next);
            setEditorOpen(false);
          }}
        />
      ) : null}
    </>
  );
}

function mediaLabel(node: ArtifactNode): string {
  const map: Record<string, string> = {
    markdown: '文本',
    text: '文本',
    json: 'JSON',
    image: '图片',
    audio: '音频',
    video: '视频',
    bundle: '文件包',
  };
  return map[node.dataType.media] ?? '文本';
}

function EntryBigEditor(props: { initial: string; onClose(): void; onSave(next: string): void }) {
  const [draft, setDraft] = useState(props.initial);
  const dirty = draft !== props.initial;
  const requestCloseRef = useRef((): void => undefined);
  requestCloseRef.current = (): void => {
    if (dirty && typeof window !== 'undefined' && !window.confirm('有未保存的修改，确定关闭吗？')) return;
    props.onClose();
  };
  const requestClose = useCallback(() => requestCloseRef.current(), []);
  // Registered in the shared LIFO scope so Escape closes only this editor (and never reaches
  // the drawer behind it), and with a proper dependency array rather than re-binding a
  // listener on every render.
  useEffect(() => {
    const release = pushEscapeScope(ENTRY_BIG_EDITOR_ESCAPE_SCOPE);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(ENTRY_BIG_EDITOR_ESCAPE_SCOPE)) return;
      event.preventDefault();
      requestClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, [requestClose]);
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-text-primary/25 p-4" data-entry-big-editor="true">
      <div className="modal-shadow flex max-h-[80vh] w-full max-w-[640px] flex-col rounded-xl border border-border bg-surface">
        <div className="flex items-center justify-between border-b border-border/60 px-space-lg py-space-md">
          <h2 className="font-headline-sm text-headline-sm text-text-primary">放大编辑入口文本</h2>
          <CloseButton onClose={requestClose} />
        </div>
        <div className="min-h-0 flex-1 p-space-lg">
          <textarea
            autoFocus
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            className="h-[48vh] w-full resize-none rounded-lg border border-border bg-surface-raised p-3 font-body-md text-body-md leading-relaxed text-text-primary focus:border-accent focus:outline-none"
          />
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border px-space-lg py-space-md">
          <button type="button" className={SECONDARY_BTN} onClick={requestClose}>
            取消
          </button>
          <button type="button" className={PRIMARY_BTN} onClick={() => props.onSave(draft)}>
            保存
          </button>
        </div>
      </div>
    </div>
  );
}
