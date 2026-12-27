import { Handle, Position, useUpdateNodeInternals } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import type { SkillEvolutionNodeState } from '@secondloop/core';
import { useCallback, useEffect, useState } from 'react';
import { useCanvasRuntime } from './canvas-context.js';
import type { BranchOutput, StepFlowNode, StepModelBadge } from './graph-to-flow.js';
import { describeSkipReason, formatCost, formatDuration, toolActionSummary } from './run-state.js';
import { StreamProgress } from './StreamProgress.js';
import { ChatTextarea } from './ChatTextarea.js';
import { AiEditBadgeChip } from './ai-edit-badge.js';
import { fieldGapMessage } from './field-focus-copy.js';
import { describeRunError, errorLooksLikeModelConfig } from './error-text.js';
import { stopControlClick } from './card-events.js';
import {
  compactProgressSummary,
  mergeItemProgress,
  progressSegments,
  progressSummary,
} from './concurrency.js';
import { ConcurrencyBadge, useNodeConcurrencyBadge } from './ConcurrencyOverlay.js';
import { CardToolbar } from './card-toolbar.js';
import type { CardToolbarAction } from './card-toolbar.js';
import type { CardMoreMenuItem } from './card-more-menu.js';
import { CardIcon } from './icons.js';
import type { CardIconName } from './icons.js';
import { NODE_ANCHOR_Y } from './node-size.js';

/**
 * A step, drawn as a compact blue capsule (Direction A).
 *
 * The bipartite grammar is now carried by *shape and colour* rather than a badge: a rounded
 * blue capsule with a solid 36px action disc on the left, against the artifact card's sharp
 * white sheet. That is what makes "the thing being judged" and "the thing that made it"
 * never look interchangeable — a step is a soft lozenge, an artifact is a hard rectangle.
 *
 * What it carries is what an operator needs while a run is in flight. The single line under
 * the title says where the definition lives and what it is doing (`公共 · 就绪`,
 * `定制 · 运行中`, `轻量 · 4.2s · $0.01`, `公共 · 执行失败`); the only actions on the card are
 * the ones that cannot wait, and everything else lives in the floating bar above it or in
 * the inspector.
 *
 * `executionTier`, `skillId`, the prompt body, the budget and the raw trace are *not* on the
 * card: the first two are derived from the source it already shows, and the rest are drawer
 * material.
 */

type Status = 'idle' | 'busy' | 'waiting' | 'ok' | 'bad' | 'aborted';

function statusOf(state: string): Status {
  switch (state) {
    case 'running':
      return 'busy';
    case 'waiting_approval':
      return 'waiting';
    case 'succeeded':
      return 'ok';
    case 'failed':
      return 'bad';
    case 'aborted':
      // An operator stop is not a failure: it gets its own state so the card shows 已中止 in a
      // neutral/amber tone rather than a red 执行失败 with a red error box (Issue #25 UX R1).
      return 'aborted';
    default:
      return 'idle';
  }
}

/** The action glyph: a public/derived skill, a light prompt, or a builtin transform. */
function actionIconOf(data: StepFlowNode['data']): CardIconName {
  if (data.lightMode === 'builtin_transform') return 'tune';
  if (data.kind === 'light') return 'bolt';
  // Issue #89: a deterministic MCP step reaches an external service, so it reads as a
  // network/explore verb rather than an AI spark.
  if (data.kind === 'mcp') return 'travel_explore';
  return 'auto_awesome';
}

const BRANCH_PILL: Record<BranchOutput['tone'], string> = {
  success: 'border-success/50 bg-success-soft text-success-ink',
  danger: 'border-danger/50 bg-danger-soft text-danger-ink',
  neutral: 'border-border-step bg-card-artifact text-text-secondary',
};

type EvolutionCardMode = 'evolving' | 'interrupted' | 'failed' | 'pending' | 'applied';

interface EvolutionCardDisplay {
  mode: EvolutionCardMode | null;
  focusRecordId?: string;
  interruption?: { acquiredAt: string; expiredAt: string };
  failedReasonCode?: string;
  failedReasonMessage?: string;
}

function isoTimeMs(iso: string | undefined): number | undefined {
  if (iso === undefined) return undefined;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/**
 * Resolve the card's four-state footer from the newest evolution event (Issue #68 F2c P1-1/P1-5).
 *
 * The old rule let any historical `applied`/`pending` mask a newer failed attempt or a stale
 * claim lease. Timestamps decide instead: a newer failure wins over an older applied
 * proposal, an expired lease only reads as interrupted while nothing settled later, and an
 * active claim still pulses as evolving. `focusRecordId` names the record the footer action
 * opens in the records drawer.
 */
function resolveEvolutionCardDisplay(
  state: SkillEvolutionNodeState | undefined,
): EvolutionCardDisplay {
  if (state === undefined) return { mode: null };
  const running = state.running;
  const interruption = running?.lastInterrupted;
  const latestAttempt = state.latestAttempt;
  const latestAttemptInterrupted =
    latestAttempt?.status === 'failed' && latestAttempt.reasonCode === 'interrupted';
  const activeRunning =
    running !== undefined && interruption === undefined && !latestAttemptInterrupted;
  if (activeRunning) {
    const focusRecordId = running.attemptId !== '' ? running.attemptId : latestAttempt?.id;
    return {
      mode: 'evolving',
      ...(focusRecordId === undefined || focusRecordId === '' ? {} : { focusRecordId }),
    };
  }

  const failedAttempt = latestAttempt?.status === 'failed' ? latestAttempt : undefined;
  // Issue #147 B: only the system's own optimisation is a candidate for 「✨ 已自动优化」.
  // A `step_fix` pending proposal (never produced today, but defensively) must not masquerade
  // as an automatic optimisation, nor may a pending proposal already marked expired.
  const pending =
    state.pending?.origin === 'auto_evolution' && state.pending.expiredReason === undefined
      ? state.pending
      : undefined;
  // Issue #147 P1-1: `applied` must carry an explicit `origin` and only `auto_evolution` may be
  // presented as 「✨ 已自动优化」. Fail closed: a missing origin (legacy/unknown) or any non-auto
  // origin, or a non-auto active version, suppresses the automatic-optimisation badge entirely.
  const appliedIsNonAuto =
    state.applied !== undefined &&
    (state.applied.origin !== 'auto_evolution' ||
      (state.activeVersion !== undefined && state.activeVersion.origin !== 'auto_evolution'));
  const applied = appliedIsNonAuto ? undefined : state.applied;
  type Candidate = { mode: Exclude<EvolutionCardMode, 'evolving'>; ts: number };
  const NEG = Number.NEGATIVE_INFINITY;
  const candidates: Candidate[] = [];

  if (failedAttempt !== undefined) {
    candidates.push({ mode: 'failed', ts: isoTimeMs(failedAttempt.createdAt) ?? NEG });
  }
  if (interruption !== undefined) {
    const interruptedAt =
      isoTimeMs(interruption.expiredAt) ?? isoTimeMs(interruption.acquiredAt) ?? NEG;
    const latestAttemptAt =
      latestAttempt !== undefined && latestAttempt.status !== 'skipped'
        ? (isoTimeMs(latestAttempt.createdAt) ?? NEG)
        : undefined;
    // P1-5: a stale lease must never permanently cover a later settled event.
    if (latestAttemptAt === undefined || interruptedAt > latestAttemptAt) {
      candidates.push({ mode: 'interrupted', ts: interruptedAt });
    }
  }
  if (pending !== undefined) {
    candidates.push({ mode: 'pending', ts: isoTimeMs(pending.createdAt) ?? NEG });
  }
  if (applied !== undefined) {
    candidates.push({ mode: 'applied', ts: isoTimeMs(applied.createdAt) ?? NEG });
  }

  let best: Candidate | undefined;
  for (const candidate of candidates) {
    if (best === undefined || candidate.ts > best.ts) best = candidate;
  }
  if (best === undefined) {
    // A legacy server can still report a running attempt with no active claim; it is not
    // active anymore, so show it as interrupted instead of an endless pulse.
    if (latestAttempt?.status === 'running') {
      return {
        mode: 'interrupted',
        focusRecordId: latestAttempt.id,
        ...(interruption === undefined ? {} : { interruption }),
      };
    }
    return { mode: null };
  }

  const focusRecordId =
    best.mode === 'applied'
      ? applied?.proposalId
      : best.mode === 'pending'
        ? pending?.id
        : best.mode === 'failed'
          ? failedAttempt?.id
          : running !== undefined && running.attemptId !== ''
            ? running.attemptId
            : latestAttempt?.id;
  return {
    mode: best.mode,
    ...(focusRecordId === undefined || focusRecordId === '' ? {} : { focusRecordId }),
    ...(interruption === undefined ? {} : { interruption }),
    ...(failedAttempt?.reasonCode === undefined
      ? {}
      : { failedReasonCode: failedAttempt.reasonCode }),
    ...(failedAttempt?.reasonMessage === undefined
      ? {}
      : { failedReasonMessage: failedAttempt.reasonMessage }),
  };
}

/**
 * Checkpoint payloads can carry raw tool/page text. The card only ever prints one short
 * plain-language sentence; anything long, URL-like or stack-like is left to the detail
 * drawer that the action opens.
 */
const CHECKPOINT_DETAIL_MAX = 32;

function shortCheckpointDetail(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim().replace(/\s+/gu, ' ');
  if (text === '' || text.length > CHECKPOINT_DETAIL_MAX) return undefined;
  if (/https?:\/\//iu.test(text)) return undefined;
  if (/(?:error|exception|traceback|stack|\bat\s+\S+)/iu.test(text)) return undefined;
  return text;
}

export function StepCard(props: NodeProps<StepFlowNode>) {
  const { id, data, selected } = props;
  // While a connection is dragged from another card, this node reports how well it would
  // receive it. A valid/warning hint lights the input port; an incompatible one dims the
  // whole card, so a refusal is visible before the drop.
  const portHint = data.portHint;
  const receivesConnection = portHint === 'valid' || portHint === 'warning';
  const runtime = useCanvasRuntime();
  const { lod, runtimes, streams, highlight } = runtime;
  const node = runtimes[id];
  const stream = streams[id];
  const evolutionState: SkillEvolutionNodeState | undefined = runtime.evolution?.[id];
  // Issue #68 F2c: resolve the footer from the newest evolution event rather than a fixed
  // priority, so a newer failed attempt is not hidden by an older applied proposal and an
  // expired claim lease cannot mask a later settled state.
  const evolutionDisplay = resolveEvolutionCardDisplay(evolutionState);
  const evolutionMode = evolutionDisplay.mode;
  const latestEvolutionAttempt = evolutionState?.latestAttempt;
  const evolutionVisible = evolutionMode !== null;
  const evolutionUnread = (evolutionState?.unreadCount ?? 0) > 0;
  const evolutionFailedReasonCode = evolutionDisplay.failedReasonCode;
  const evolutionFailedReasonMessage = evolutionDisplay.failedReasonMessage;
  const evolutionFailedLabel =
    evolutionFailedReasonCode === 'interrupted' ? '上次优化已中断' : '优化失败';
  const evolutionFailedActionLabel =
    evolutionFailedReasonCode === 'interrupted' ? '查看记录' : '查看原因';
  const openEvolutionRecord = (recordId: string | undefined): void => {
    if (runtime.onOpenEvolutionRecord !== undefined) {
      runtime.onOpenEvolutionRecord({
        nodeId: id,
        ...(recordId === undefined || recordId === '' ? {} : { recordId }),
      });
      return;
    }
    if (runtime.onOpenEvolution !== undefined) runtime.onOpenEvolution(id);
    else runtime.onSelectNode(id);
  };
  const fieldGap = data.typeState === 'warning';
  const mountedMcpServers = data.kind === 'skill' ? (data.mcpServers ?? []) : [];
  const mountedMcpNames = mountedMcpServers.map((server) => server.name);
  const hasMountedMcp = mountedMcpServers.length > 0;
  const mountedMcpVisibleNames = mountedMcpNames.slice(0, 2);
  const mountedMcpOverflow = Math.max(0, mountedMcpNames.length - mountedMcpVisibleNames.length);
  const mountedMcpLabel = `MCP · ${mountedMcpVisibleNames.join(' · ')}${
    mountedMcpOverflow > 0 ? ` +${String(mountedMcpOverflow)}` : ''
  }`;
  const mountedMcpTitle = `MCP · ${mountedMcpNames.join(' · ')}`;
  // The AI single-step edit badge for this node (Issue #82 WP2B). It rides the subtitle/corner
  // and never the card's ring/border/ground, which stay the run state's — so「AI 修改中」can
  // never be mistaken for「运行中」.
  const aiEdit = runtime.aiEditByNode?.[id];
  const runStatus = runtime.runStatus;
  const runtimeSteerVisible =
    lod !== 'overview' &&
    runtime.readOnly !== true &&
    runtime.onRuntimeSteer !== undefined &&
    (runStatus === 'queued' || runStatus === 'running' || runStatus === 'waiting_approval');
  const missingField = (data.inputPorts ?? [])
    .flatMap((port) => Object.keys(port.dataType.requiredFields ?? {}))
    .find((key) => key.trim() !== '');
  // Single-source focus (Issue #83 §1): when the graph promoted this step to the one side a
  // fields warning belongs to, the copy names the upstream source and *every* missing field
  // instead of the old "和上下游不匹配" strip. The producer side carries no `fieldFocus`, so it
  // never reaches here; non-field warnings keep the legacy wording.
  const fieldGapText =
    data.fieldFocus !== undefined
      ? fieldGapMessage(data.fieldFocus)
      : missingField === undefined
        ? '字段缺口：下游需要的字段上游未声明输出 · 点击定位'
        : `字段缺口：下游需要「${missingField}」，上游未声明输出 · 点击定位`;
  const evolutionFooterTone =
    evolutionMode === 'evolving'
      ? 'border-accent/20 bg-accent-soft/50'
      : evolutionMode === 'interrupted'
        ? 'border-border bg-surface-sunken'
        : evolutionMode === 'pending'
          ? 'border-warning/30 bg-warning-soft/70'
          : evolutionMode === 'applied'
            ? 'border-success/25 bg-success-soft/35'
            : 'border-danger/30 bg-danger-soft/70';
  const [steering, setSteering] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);

  const state = node?.state ?? 'queued';
  const status = statusOf(state);
  // Issue #95: read-only failure attribution. `external` (model/network/container) hides the
  // AI-diagnose entry and shows a retry-only prompt; `skill`/`unknown` offers the diagnosis.
  const failureClass = node?.failureClass;
  const externalFailure = failureClass === 'external';
  const canDiagnoseFailure =
    runtime.readOnly !== true &&
    !externalFailure &&
    data.kind === 'skill' &&
    runtime.onDiagnoseFailure !== undefined;
  const pruned = node?.state === 'skipped' || node?.branchOutcome === 'rejected';
  const diffBadge: 'added' | 'modified' | 'removed' | null = data.ghost
    ? 'removed'
    : highlight.addedNodes.some((candidate) => candidate.id === id)
      ? 'added'
      : highlight.modifiedNodeIds.includes(id)
        ? 'modified'
        : null;
  const skillUnavailable = data.skillUnavailable === true;
  // A `request_human_login` checkpoint parks the step until the operator completes a live
  // login. Its payload travels on the stream, so the card can offer the drawer directly.
  const checkpoint = stream?.checkpoint;
  const checkpointKind = checkpoint?.checkpointKind;
  const browserLogin = checkpointKind === 'browser_login';
  const localNetworkAccess = checkpointKind === 'local_network_access';
  const sensitiveAction = checkpointKind === 'sensitive_action';
  const stalled = checkpointKind === 'stalled';
  const operatorTakeover = checkpointKind === 'operator_takeover';
  const hasBrowserCheckpoint = browserLogin || localNetworkAccess || sensitiveAction;
  // A running browser step announces its live session via `browser_session_started`; that is
  // the "即建即见" cue to offer a read-only Live Watch without waiting for a checkpoint.
  const browserSessionId = stream?.browserSessionId;
  const canWatchLive =
    status === 'busy' && browserSessionId !== undefined && runtime.onOpenLiveWatch !== undefined;
  // `origin` is the normalized grant key; rebuild it from host/port when an older payload
  // predates that field so the card still names the exact address being requested.
  const localOrigin =
    checkpoint?.origin ??
    (checkpoint?.host === undefined
      ? undefined
      : `${checkpoint.protocol ?? 'http:'}//${checkpoint.host}${
          checkpoint.port === undefined ? '' : `:${String(checkpoint.port)}`
        }`);
  const loginSite =
    checkpoint?.siteDomain !== undefined && checkpoint.siteDomain.length <= 48
      ? checkpoint.siteDomain
      : undefined;
  const loginDetail = shortCheckpointDetail(checkpoint?.reason);
  const loginSummary =
    loginSite === undefined
      ? `该站点需要登录${loginDetail === undefined ? '，请打开登录窗口完成登录' : `：${loginDetail}`}`
      : `站点：${loginSite} 需要登录${loginDetail === undefined ? '，请打开登录窗口完成登录' : `：${loginDetail}`}`;
  const localAddressRaw =
    localOrigin !== undefined && localOrigin.length <= 48 ? localOrigin : checkpoint?.host;
  const localAddress =
    localAddressRaw === undefined
      ? undefined
      : localAddressRaw.length <= 32
        ? localAddressRaw
        : `${localAddressRaw.slice(0, 31)}…`;
  const localDetail = shortCheckpointDetail(checkpoint?.reason);
  const localSummary = `${localAddress === undefined ? '' : `地址：${localAddress} `}${
    localDetail ?? '该步骤需要访问本地地址，授权后才能继续'
  }`;
  const sensitiveDetail =
    shortCheckpointDetail(checkpoint?.action) ?? shortCheckpointDetail(checkpoint?.reason);
  const sensitiveIntent = shortCheckpointDetail(checkpoint?.intent);
  const sensitiveSummary = `即将执行高危操作：${
    sensitiveDetail ?? '该步骤即将执行不可撤销的操作'
  }${sensitiveIntent === undefined ? '' : `（${sensitiveIntent}）`}`;
  const stallDetail = shortCheckpointDetail(checkpoint?.stallReason);
  const stallSummary = operatorTakeover
    ? (stallDetail ?? '你正在手动操作该网页，完成后交回 AI 继续。')
    : (stallDetail ?? '这一步可能卡住了，需要你来决定怎么继续。');
  // Live first, run view second. The stream only ever carries a step's own events, and the
  // cost lands on the *artifact's* `artifact_ready` — so right after a refresh, when there is
  // no live frame, the number has to come from the run view or the card reads as free.
  const usage = stream?.usage ?? node?.usage;
  /*
   * Duration and cost on one mono line, as the design prints them. Assembled before the JSX
   * because a node reports whatever subset it can: a builtin transform has a duration and no
   * tokens, an agent step has both, and the separator must not double.
   */
  const usageLine = [
    usage?.durationMs === undefined ? null : formatDuration(usage.durationMs),
    usage?.tokens === undefined ? null : `${usage.tokens.toLocaleString()} tok`,
    usage?.estimatedCostUsdMicros === undefined ? null : formatCost(usage.estimatedCostUsdMicros),
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');

  const submitSteer = useCallback(() => {
    const text = instruction.trim();
    if (text.length === 0) return;
    // Runtime short route — works for queued/running/waiting_approval, unlike /steer.
    runtime.onRuntimeSteer?.(id, text);
    setInstruction('');
    setSteering(false);
  }, [id, instruction, runtime]);

  const openInterruption = useCallback(() => {
    if (checkpoint === undefined) return;
    if (runtime.onOpenInterruption !== undefined) {
      runtime.onOpenInterruption(id, checkpoint);
      return;
    }
    runtime.onOpenLogin(id);
  }, [checkpoint, id, runtime]);

  const lastTool = stream?.tools.at(-1);
  const toolLine =
    lastTool === undefined
      ? '正在执行…'
      : toolActionSummary(lastTool.name, lastTool.detail);

  const skipped = node?.skipReason !== undefined;
  const errorText = node?.error === undefined ? undefined : describeRunError(node.error);

  const branchSignature = data.branchOutputs.map((branch) => branch.handleId).join('|');
  // `branchOutputs` is only populated for a real fork (two or more branch out-edges), so a
  // non-empty list *is* the "≥2 多分支输出" that opens the card.
  const forked = data.branchOutputs.length > 0;
  // The card has a compact capsule form (idle/completed) and an opened form (running, failed,
  // forked, or a skipped note). Both keep the capsule family; only the radius tightens from
  // 24px to 20px so the opened card reads as a heavier sibling, not a different object.
  const expandedCard =
    status === 'busy' ||
    status === 'bad' ||
    status === 'aborted' ||
    forked ||
    skipped ||
    errorText !== undefined ||
    hasBrowserCheckpoint ||
    stalled ||
    operatorTakeover ||
    evolutionVisible;

  /*
   * The per-item progress line belongs *inside* the card it describes (Issue #52 stage B).
   * While it was an absolutely positioned box below the step, a wide fan-out step pushed a
   * 190px+ bar across the gap into the artifact card next to it; contained here, the card
   * grows and the layout's measured/estimated size grows with it.
   */
  const mergedProgress = mergeItemProgress(
    runtime.nodeItems?.[id],
    stream,
    runtime.plannedTotalsByNode?.[id],
  );
  const itemProgress = mergedProgress.progress;
  const browserQueueWaiting = mergedProgress.browserQueueWaiting;
  const showItemProgress = itemProgress.total > 0 || itemProgress.waitingBrowser > 0;
  const compactProgress = showItemProgress
    ? compactProgressSummary(itemProgress, mergedProgress.totalKnown)
    : undefined;
  const concurrency = useNodeConcurrencyBadge(
    id,
    runtime.graph,
    runtime.nodeItems,
    runtime.readOnly,
    runtime.plannedTotalsByNode,
  );
  const concurrencyBadge = data.ghost ? null : concurrency.badge;
  // Issue #83 regression: a field-gap warning is a full-width row under the head, so an
  // otherwise-idle/completed step must switch to the vertical card layout. Left in the
  // horizontal `items-center` row it was squeezed into a one-character-wide column and blew
  // the card height past 700px.
  const stacked = expandedCard || showItemProgress || fieldGap || hasMountedMcp;

  /*
   * The single line under the title. It answers "where does this definition live, and what is
   * it doing" in one breath — the source badge and the runtime micro-state fused, so the card
   * no longer needs the corner badge that used to collide with the artifact head.
   */
  const durationPart =
    usage?.durationMs === undefined ? undefined : formatDuration(usage.durationMs);
  const checkpointLabel = browserLogin
    ? '需要登录'
    : localNetworkAccess
      ? '等待本地地址授权'
      : sensitiveAction
        ? '等待高危操作确认'
        : stalled
          ? '需要人工介入'
          : operatorTakeover
            ? '人工接管中'
            : '待确认';
  const baseStatusLabel =
    status === 'bad'
      ? '失败'
      : status === 'aborted'
        ? '已中止'
        : status === 'busy'
          ? browserQueueWaiting
            ? '排队等浏览器'
            : '运行中'
          : status === 'waiting'
            ? checkpointLabel
            : status === 'ok'
              ? '已完成'
              : state === 'skipped'
                ? '已跳过'
                : skillUnavailable
                  ? '技能不可用 · 等待中'
                  : '等待中';
  const visibleStatusLabel =
    status === 'ok' && durationPart !== undefined
      ? `已完成 · ${durationPart}`
      : baseStatusLabel;
  const statusTitle = [baseStatusLabel, usageLine]
    .filter((part) => part !== '')
    .join(' · ');
  const statusClassName =
    status === 'bad'
      ? 'text-danger-ink font-medium'
      : status === 'aborted'
        ? 'text-warning-ink font-medium'
        : status === 'busy'
          ? 'text-accent-ink font-medium'
          : status === 'waiting'
            ? 'text-warning-ink font-medium'
            : status === 'ok'
              ? 'text-text-secondary'
              : skillUnavailable
                ? 'text-danger-ink font-medium'
                : 'text-text-secondary';
  const subtitleMono = status === 'ok' && durationPart !== undefined;

  /*
   * One outline at a time. Selection outranks run state — it is what the operator just did —
   * and run state outranks the type problem, which the edge already draws in full. Selection
   * and running both draw a brand-blue ring; the failed card instead takes the red-tinted
   * capsule ground so the failure reads from the fill, not a hairline. Exactly one border
   * utility is emitted per state, so no two `border`/`border-2` rules fight over the sides.
   */
  const rounding = stacked ? 'rounded-[20px]' : 'rounded-[24px]';
  const bgClass = status === 'bad' ? 'bg-step-fail-bg' : 'bg-card-step';
  const borderClass = selected
    ? 'border-2 border-accent'
    : status === 'bad'
      ? 'border border-step-fail-border'
      : status === 'aborted'
        ? 'border border-warning/50'
        : status === 'waiting'
          ? 'border border-warning/50'
          : skillUnavailable
            ? 'border border-danger/40'
            : 'border border-border-step';
  const ringClass = selected
    ? 'ring-4 ring-accent/15'
    : status === 'busy'
      ? 'ring-2 ring-accent'
      : status === 'waiting'
        ? 'ring-2 ring-warning/60'
        : '';

  const showFloatingBar = lod !== 'overview';
  const steeringOpen = runtimeSteerVisible && steering;
  useEffect(() => {
    if (!runtimeSteerVisible) setSteering(false);
  }, [runtimeSteerVisible]);
  useEffect(() => {
    if (!steeringOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setSteering(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [steeringOpen]);
  const floatingBarVisible =
    selected || steeringOpen || moreOpen
      ? 'opacity-100'
      : 'opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto';

  // Zoomed out, the card is a map pin: disc, title, one subtitle line. Its buttons and
  // micro-metrics belong to the working zoom, not the map.
  const detailed = lod !== 'overview';

  /*
   * React Flow caches each node's handle positions. A card whose handle set or height
   * changed without telling it keeps drawing edges to where a handle used to be, and warns
   * `008` when an edge names a handle it cannot find — which is exactly what a fork whose
   * branch list arrived after the first render would do. The signature covers the handle
   * set; the rest are the state changes that change the card's height.
   */
  const updateNodeInternals = useUpdateNodeInternals();
  useEffect(() => {
    updateNodeInternals(id);
  }, [
    updateNodeInternals,
    id,
    branchSignature,
    lod,
    status,
    skipped,
    checkpointKind,
    usageLine,
    errorText,
    data.label,
    diffBadge,
    skillUnavailable,
    evolutionMode,
    latestEvolutionAttempt?.id,
    evolutionUnread,
    fieldGap,
    showItemProgress,
    browserQueueWaiting,
    hasMountedMcp,
    mountedMcpNames.join('|'),
  ]);

  const iconBg =
    status === 'bad'
      ? 'bg-danger-solid'
      : status === 'ok'
        ? 'bg-step-icon-ok'
        : 'bg-step-icon-bg';

  const detailsAction: CardToolbarAction = {
    key: 'details',
    icon: 'info',
    label: '查看详情',
    onClick: () => runtime.onSelectNode(id),
  };
  const aiEditAction: CardToolbarAction = {
    key: 'ai-edit',
    icon: 'auto_awesome',
    label: 'AI 修改',
    onClick: () => runtime.onOpenAgent(id),
  };
  const rerunSingleAction: CardToolbarAction = {
    key: 'rerun-single',
    icon: 'play_arrow',
    label: '仅重试此步',
    onClick: () => runtime.onRerun(id, 'single'),
  };
  const rerunDownstreamItem: CardMoreMenuItem = {
    key: 'rerun-downstream',
    icon: 'fast_forward',
    label: '重跑下游',
    onClick: () => runtime.onRerun(id, 'downstream'),
  };
  const rerunSingleItem: CardMoreMenuItem = {
    key: 'rerun-single',
    icon: 'play_arrow',
    label: '仅重试此步',
    onClick: () => runtime.onRerun(id, 'single'),
  };
  const aiEditItem: CardMoreMenuItem = {
    key: 'ai-edit',
    icon: 'auto_awesome',
    label: 'AI 修改',
    onClick: () => runtime.onOpenAgent(id),
  };
  const loginItem: CardMoreMenuItem[] = browserLogin
    ? [
        {
          key: 'open-login',
          icon: 'login',
          label: '打开登录窗口',
          onClick: () => runtime.onOpenLogin(id),
        },
      ]
    : [];
  let toolbarActions: CardToolbarAction[] = [];
  let toolbarMoreItems: CardMoreMenuItem[] = [];
  if (runtime.readOnly === true) {
    toolbarActions = [
      detailsAction,
      ...(browserLogin
        ? [
            {
              key: 'open-login',
              icon: 'login' as const,
              label: '打开登录窗口',
              onClick: () => runtime.onOpenLogin(id),
            },
          ]
        : []),
    ];
  } else if (runtimeSteerVisible) {
    toolbarActions = [
      {
        key: 'steer',
        icon: 'bolt',
        label: '临时纠偏',
        title: '仅影响本次运行，不修改流程模板',
        description:
          runStatus === 'waiting_approval'
            ? '该步骤待审批，纠偏将在其继续执行时生效'
            : '仅影响本次运行，不修改流程模板',
        active: steeringOpen,
        onClick: () => {
          setSteering((open) => !open);
          setMoreOpen(false);
        },
      },
      detailsAction,
    ];
    toolbarMoreItems = [aiEditItem, rerunSingleItem, rerunDownstreamItem, ...loginItem];
  } else if (status === 'idle') {
    toolbarActions = [detailsAction, aiEditAction];
    toolbarMoreItems = [rerunSingleItem, rerunDownstreamItem, ...loginItem];
  } else {
    toolbarActions = [detailsAction, rerunSingleAction];
    toolbarMoreItems = [aiEditItem, rerunDownstreamItem, ...loginItem];
  }
  const steeringPanel = steeringOpen ? (
    <div
      data-runtime-steer="true"
      className="floating-shadow w-[216px] max-w-full whitespace-normal rounded-[8px] border border-border-step bg-card-artifact p-1.5"
    >
      <div className="mb-1 flex items-start justify-between gap-2 whitespace-normal">
        <p
          data-runtime-steer-hint="true"
          className="min-w-0 flex-1 whitespace-normal break-words font-label-sm text-label-sm leading-snug text-text-muted"
        >
          {runStatus === 'waiting_approval'
            ? '该步骤待审批，纠偏将在其继续执行时生效'
            : '仅影响本次运行，不修改流程模板'}
        </p>
        <button
          type="button"
          aria-label="关闭临时纠偏"
          title="关闭临时纠偏"
          className="shrink-0 whitespace-nowrap rounded px-1 font-label-sm text-label-sm text-text-muted hover:bg-surface-sunken hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          onClick={() => setSteering(false)}
        >
          关闭
        </button>
      </div>
      <form
        className="flex items-center gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          submitSteer();
        }}
      >
        <ChatTextarea
          value={instruction}
          onChange={setInstruction}
          onSubmit={submitSteer}
          placeholder="只改本次结果：告诉这一步本次要怎么调整"
          ariaLabel="临时纠偏指令"
          maxHeight={72}
          className="min-h-7 min-w-0 flex-1 resize-none whitespace-normal break-words rounded-[4px] border border-border-step bg-card-artifact px-1.5 py-0.5 font-label-sm text-label-sm"
        />
        <button
          type="submit"
          disabled={instruction.trim() === ''}
          className="h-7 shrink-0 whitespace-nowrap rounded-[4px] bg-accent-solid px-2 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover disabled:opacity-40"
        >
          发送纠偏
        </button>
      </form>
    </div>
  ) : undefined;
  return (
    <div className="relative">
      <article
      className={[
        'group relative w-[232px]',
        rounding,
        bgClass,
        borderClass,
        ringClass,
        stacked ? 'flex flex-col gap-2.5 p-3.5' : 'flex min-h-[68px] items-center gap-3 px-3.5 py-2.5',
        pruned ? 'slc-node--pruned' : '',
        data.ghost ? 'slc-node--ghost' : '',
        portHint === 'incompatible' ? 'opacity-60' : '',
      ]
        .filter((name) => name.length > 0)
        .join(' ')}
      data-node-id={id}
      data-node-kind="step"
      data-lod={lod}
      data-type-state={data.typeState}
      {...(skillUnavailable ? { 'data-skill-unavailable': 'true' } : {})}
      aria-label={data.label}
      onClick={stopControlClick}
    >
      {/*
       * The floating action bar.
       *
       * Two layers on purpose: the outer one is a transparent bridge that reaches down to the
       * card's top edge (`pb-2`), the inner one is the visible capsule. Without the bridge the
       * pointer crossed a gap that belonged to neither element, `group-hover` dropped the bar,
       * and it flickered away from under the cursor on the way to a button.
       */}
      {showFloatingBar ? (
        <CardToolbar
          actions={toolbarActions}
          moreItems={toolbarMoreItems}
          moreOpen={moreOpen}
          onMoreOpenChange={(open) => {
            setMoreOpen(open);
            if (open) setSteering(false);
          }}
          moreTriggerId={id}
          visibleClass={floatingBarVisible}
          maxWidthClass="max-w-[232px]"
          panel={steeringPanel}
          ariaLabel="步骤操作"
        />
      ) : null}

      {/* Head: the fixed 36px solid action disc, then two compact lines. */}
      <div
        className={`flex w-full gap-3 ${stacked ? 'items-start' : 'items-center'}`}
      >
        <div
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${
            status === 'aborted' ? 'bg-warning-soft text-warning-ink' : `text-white ${iconBg}`
          } ${status === 'busy' ? 'animate-step-pulse' : ''}`}
        >
          <CardIcon
            name={status === 'bad' ? 'error' : status === 'aborted' ? 'warning' : actionIconOf(data)}
            size={19}
          />
        </div>
        <div className="min-w-0 flex-1 flex flex-col">
          {/*
           * Two lines, wrapped, never a fixed header height: a Chinese step name is often
           * longer than one line, and clipping it at 32px is what made the card unreadable.
           * Past two lines the clamp keeps the card one card tall, and the full name is on
           * the title tooltip.
           */}
          <h3
            className={`min-w-0 break-words font-title-md text-title-md leading-snug text-text-primary ${
              lod === 'overview' ? 'line-clamp-1' : 'line-clamp-2'
            }`}
            title={data.label}
          >
            {data.label}
          </h3>
          <div
            className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1"
            data-step-status-line="true"
          >
            <span
              className={`min-w-[56px] flex-1 truncate ${subtitleMono ? 'font-mono-sm text-mono-sm' : 'font-label-sm text-label-sm'} ${statusClassName}`}
              title={statusTitle}
            >
              {visibleStatusLabel}
            </span>
            {typeof data.modelBadge === 'object' && data.modelBadge !== null ? (
              <ModelBadgeChip badge={data.modelBadge} />
            ) : null}
            {aiEdit === undefined ? null : (
              <AiEditBadgeChip
                badge={aiEdit}
                className="max-w-[112px]"
                onOpen={() => runtime.onOpenAgent(id)}
              />
            )}
            {concurrencyBadge !== null && !showItemProgress ? (
              <ConcurrencyBadge
                badge={concurrencyBadge}
                readOnly={concurrency.readOnly}
                {...(concurrency.onOpenConcurrency === undefined
                  ? {}
                  : { onOpenConcurrency: concurrency.onOpenConcurrency })}
                {...(concurrency.onHoverLane === undefined
                  ? {}
                  : { onHoverLane: concurrency.onHoverLane })}
              />
            ) : null}
          </div>
          {data.kind === 'mcp' && data.mcpToolName !== undefined ? (
            <span
              data-mcp-binding="true"
              data-mcp-server={data.mcpServerId}
              data-mcp-tool={data.mcpToolName}
              title={`${data.mcpServerName ?? data.mcpServerId ?? ''} · ${data.mcpToolName}`}
              className="mt-1 min-w-0 truncate font-mono-sm text-mono-sm text-text-secondary"
            >
              {data.mcpServerName ?? data.mcpServerId} · {data.mcpToolName}
            </span>
          ) : null}
          {diffBadge === null ? null : (
            <span
              className={`mt-1 inline-flex w-fit items-center rounded-[4px] border px-1.5 py-0.5 font-label-sm text-label-sm ${diffBadgeClass(diffBadge)}`}
            >
              {diffBadgeLabel(diffBadge)}
            </span>
          )}
        </div>
      </div>

      {forked ? (
        <div className="flex w-full min-w-0 flex-col items-end gap-1" data-branch-rail="true">
          {data.branchOutputs.map((branch) => (
            <div key={branch.handleId} className="nodrag nopan flex w-full min-w-0 justify-end">
              <div
                className={`inline-flex h-[26px] max-w-full items-center gap-1.5 whitespace-nowrap rounded-full border ${
                  detailed ? 'pl-2.5 pr-2.5' : 'p-1 pr-2.5'
                } ${BRANCH_PILL[branch.tone]}`}
              >
                {detailed ? (
                  <span
                    className="min-w-0 truncate font-label-sm text-label-sm font-medium"
                    title={branch.label}
                  >
                    {branch.label}
                  </span>
                ) : null}
                {/*
                 * A 16px hit area around an 8px dot: the visible mark stays the design's size
                 * while the target the pointer has to hit is large enough to grab. The handle is
                 * static inside this in-flow pill, and `top: auto` clears React Flow's default
                 * percentage anchor.
                 */}
                <Handle
                  type="source"
                  position={Position.Right}
                  id={branch.handleId}
                  style={{ top: 'auto' }}
                  className="!static !m-0 !flex !h-4 !w-4 !min-h-0 !min-w-0 !transform-none !items-center !justify-center !rounded-full !border-0 !bg-transparent"
                >
                  <span
                    className="pointer-events-none h-2 w-2 rounded-full bg-current"
                    aria-hidden="true"
                  />
                </Handle>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {hasMountedMcp ? (
        <div
          data-mcp-servers={mountedMcpNames.join(' · ')}
          className="flex w-full min-w-0 items-center border-t border-border-step/70 pt-2"
        >
          <div
            title={mountedMcpTitle}
            className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border-step/80 bg-card-artifact px-2 py-1 font-label-sm text-label-sm text-accent-ink"
          >
            <CardIcon name="travel_explore" size={13} className="shrink-0" />
            <span className="min-w-0 truncate">{mountedMcpLabel}</span>
          </div>
        </div>
      ) : null}


      {fieldGap ? (
        <button
          type="button"
          data-field-gap-warning="true"
          title={fieldGapText}
          className="nodrag nopan flex w-full min-w-0 flex-row items-start gap-1.5 rounded-[8px] border border-warning/40 bg-warning-soft px-2 py-1 text-left font-label-sm text-label-sm text-warning-ink hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          onClick={() => {
            // Every warning entry converges on the same right-hand alignment drawer.
            if (runtime.onOpenAlignment !== undefined) runtime.onOpenAlignment(id);
            else runtime.onSelectNode(id);
          }}
        >
          <CardIcon name="warning" size={13} className="mt-0.5 shrink-0" />
          <span
            aria-hidden="true"
            className="mt-0.5 shrink-0 font-mono-sm text-mono-sm text-warning-ink"
          >
            →
          </span>
          <span className="line-clamp-2 min-w-0 flex-1 break-words">{fieldGapText}</span>
        </button>
      ) : null}

      {status === 'busy' ? (
        <div className="flex flex-col gap-2">
          {detailed ? (
            <div className="inline-flex max-w-full items-center gap-1 self-start rounded-full border border-border-step bg-card-artifact px-2 py-0.5 font-mono-sm text-mono-sm text-accent-ink">
              <CardIcon name="travel_explore" size={12} />
              <span className="truncate">{toolLine}</span>
            </div>
          ) : null}
          {canWatchLive ? (
            <button
              type="button"
              data-open-live-watch="true"
              className="nodrag nopan flex h-7 w-full items-center justify-center gap-1 rounded-[6px] border border-accent/40 bg-accent-soft/60 font-label-md text-label-md text-accent-ink hover:bg-accent-soft"
              onClick={() => runtime.onOpenLiveWatch?.(id, browserSessionId)}
            >
              <CardIcon name="travel_explore" size={14} />
              观看实时画面
            </button>
          ) : null}
          <StreamProgress
            stream={stream}
            compact={lod === 'standard'}
            maxLines={lod === 'overview' ? 2 : lod === 'detail' ? 5 : 3}
            fade={detailed}
            showTools={false}
          />
          {detailed ? (
            <div className="nodrag nopan flex items-center gap-2 pt-0.5">
              <button
                type="button"
                className="h-7 w-full rounded-[6px] border border-step-fail-border bg-danger-soft font-label-md text-label-md text-danger-ink hover:bg-danger-solid hover:text-white"
                onClick={() => runtime.onAbort(id)}
              >
                中止
              </button>
            </div>
          ) : null}
        </div>
      ) : status === 'bad' ? (
        <div className="flex flex-col gap-2.5">
          <div className="rounded-[8px] border border-step-fail-border bg-danger-soft px-2.5 py-2">
            <p className="line-clamp-3 break-words font-body-sm text-body-sm leading-relaxed text-danger-ink">
              {errorText ?? '这一步没有跑成功，可以重试'}
            </p>
          </div>
          {externalFailure ? (
            <div
              data-step-external-failure="true"
              className="rounded-[8px] border border-warning/40 bg-warning-soft/50 px-2.5 py-1.5"
            >
              <p className="line-clamp-2 break-words font-body-sm text-body-sm leading-relaxed text-warning-ink">
                外部故障，可重试：模型服务/网络/浏览器环境/容器等外部原因，通常无需修改技能。
              </p>
            </div>
          ) : canDiagnoseFailure ? (
            <button
              type="button"
              data-step-diagnose="true"
              onClick={() => runtime.onDiagnoseFailure?.(id)}
              className="nodrag nopan flex h-7 w-full items-center justify-center gap-1 rounded-[6px] bg-accent-solid px-2 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover"
            >
              <CardIcon name="auto_awesome" size={13} />
              按本次报错 AI 诊断修复
            </button>
          ) : null}
          {detailed && runtime.readOnly !== true ? (
            <div className="nodrag nopan flex flex-wrap gap-1">
              <button
                type="button"
                className="flex h-6 flex-1 items-center justify-center gap-1 rounded-[6px] bg-danger-solid px-2 font-label-sm text-label-sm text-white hover:opacity-90"
                onClick={() => runtime.onRerun(id, 'single')}
              >
                <CardIcon name="refresh" size={12} />
                仅重试此步
              </button>
              <button
                type="button"
                className="flex h-6 flex-1 items-center justify-center gap-1 rounded-[6px] border border-step-fail-border bg-card-artifact px-2 font-label-sm text-label-sm text-danger-ink hover:bg-danger-soft"
                onClick={() => runtime.onRerun(id, 'downstream')}
              >
                <CardIcon name="fast_forward" size={12} />
                重跑下游
              </button>
              {errorLooksLikeModelConfig(node?.error ?? '') ? (
                <button
                  type="button"
                  className="flex h-6 items-center justify-center gap-1 rounded-[6px] bg-accent-solid px-2 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover"
                  onClick={() => runtime.onOpenSettings?.()}
                >
                  <CardIcon name="tune" size={12} />
                  去检查模型设置
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : status === 'aborted' ? (
        <div className="flex flex-col gap-2.5" data-step-aborted="true">
          <div className="rounded-[8px] border border-warning/40 bg-warning-soft/50 px-2.5 py-2">
            <p className="break-words font-body-sm text-body-sm leading-relaxed text-warning-ink">
              已中止，可按需重试
            </p>
          </div>
          {detailed && runtime.readOnly !== true ? (
            <div className="nodrag nopan flex flex-wrap gap-1">
              <button
                type="button"
                className="flex h-6 flex-1 items-center justify-center gap-1 rounded-[6px] bg-warning-soft px-2 font-label-sm text-label-sm text-warning-ink hover:opacity-90"
                onClick={() => runtime.onRerun(id, 'single')}
              >
                <CardIcon name="refresh" size={12} />
                仅重试此步
              </button>
              <button
                type="button"
                className="flex h-6 flex-1 items-center justify-center gap-1 rounded-[6px] border border-warning/50 bg-card-artifact px-2 font-label-sm text-label-sm text-warning-ink hover:bg-warning-soft"
                onClick={() => runtime.onRerun(id, 'downstream')}
              >
                <CardIcon name="fast_forward" size={12} />
                重跑下游
              </button>
            </div>
          ) : null}
        </div>
      ) : errorText !== undefined && !skipped ? (
        <p className="line-clamp-3 break-words rounded-[4px] bg-danger-soft px-2 py-1.5 font-body-sm text-body-sm leading-snug text-danger-ink">
          {errorText}
        </p>
      ) : null}

      {browserLogin ? (
        <div className="nodrag nopan rounded-[8px] border border-warning/50 bg-warning-soft/60 px-2.5 py-2">
          <p
            data-checkpoint-summary="true"
            className="line-clamp-3 whitespace-normal break-words font-body-sm text-body-sm leading-snug text-warning-ink"
          >
            {loginSummary}
          </p>
          <button
            type="button"
            className="mt-1.5 flex h-7 w-full items-center justify-center gap-1 whitespace-nowrap rounded-[6px] bg-accent-solid font-label-md text-label-md text-white hover:bg-accent-solid-hover"
            onClick={() => runtime.onOpenLogin(id)}
          >
            <CardIcon name="login" size={14} />
            打开登录窗口
          </button>
        </div>
      ) : null}

      {localNetworkAccess ? (
        <div className="nodrag nopan rounded-[8px] border border-warning/50 bg-warning-soft/60 px-2.5 py-2">
          <p
            data-checkpoint-summary="true"
            className="line-clamp-3 whitespace-normal break-words font-body-sm text-body-sm leading-snug text-warning-ink"
          >
            {localSummary}
          </p>
          <button
            type="button"
            className="mt-1.5 flex h-7 w-full items-center justify-center gap-1 whitespace-nowrap rounded-[6px] bg-accent-solid font-label-md text-label-md text-white hover:bg-accent-solid-hover"
            onClick={openInterruption}
          >
            <CardIcon name="warning" size={14} />
            处理授权
          </button>
        </div>
      ) : null}

      {sensitiveAction ? (
        <div className="nodrag nopan rounded-[8px] border border-warning/50 bg-warning-soft/60 px-2.5 py-2">
          <p
            data-checkpoint-summary="true"
            className="line-clamp-3 whitespace-normal break-words font-body-sm text-body-sm leading-snug text-warning-ink"
          >
            {sensitiveSummary}
          </p>
          <button
            type="button"
            className="mt-1.5 flex h-7 w-full items-center justify-center gap-1 whitespace-nowrap rounded-[6px] bg-accent-solid font-label-md text-label-md text-white hover:bg-accent-solid-hover"
            onClick={openInterruption}
          >
            <CardIcon name="warning" size={14} />
            确认操作
          </button>
        </div>
      ) : null}

      {stalled || operatorTakeover ? (
        <div className="nodrag nopan rounded-[8px] border border-danger/40 bg-danger-soft/60 px-2.5 py-2">
          <p
            data-checkpoint-summary="true"
            className="line-clamp-3 whitespace-normal break-words font-body-sm text-body-sm leading-snug text-danger-ink"
          >
            {stallSummary}
          </p>
          <button
            type="button"
            className="mt-1.5 flex h-7 w-full items-center justify-center gap-1 whitespace-nowrap rounded-[6px] bg-accent-solid font-label-md text-label-md text-white hover:bg-accent-solid-hover"
            onClick={() => runtime.onOpenStalled?.(id, checkpoint!)}
          >
            <CardIcon name="warning" size={14} />
            {operatorTakeover ? '打开接管画面' : '处理'}
          </button>
        </div>
      ) : null}

      {skipped ? (
        <p className="break-words rounded-[4px] border border-dashed border-border-step px-2 py-1 font-body-sm text-body-sm text-text-secondary">
          已跳过：{describeSkipReason(node?.skipReason ?? '')}
        </p>
      ) : null}

      {showItemProgress ? (
        <div
          data-concurrency-progress={id}
          data-concurrency-progress-total={itemProgress.total}
          className="nodrag nopan w-full min-w-0 rounded-[8px] border border-border-step bg-card-artifact px-2 py-1.5"
        >
          {mergedProgress.totalKnown ? (
            <div className="mb-1 flex h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken">
              <div
                className="h-full bg-success"
                style={{ width: `${String(progressSegments(itemProgress).approved)}%` }}
              />
              <div
                className="h-full bg-accent-solid"
                style={{ width: `${String(progressSegments(itemProgress).running)}%` }}
              />
              <div
                className="h-full bg-danger"
                style={{ width: `${String(progressSegments(itemProgress).failed)}%` }}
              />
              <div
                className="h-full bg-warning"
                style={{ width: `${String(progressSegments(itemProgress).takeover)}%` }}
              />
            </div>
          ) : (
            // Unknown plan: never fake percentages from the rows we happen to have.
            <div
              data-concurrency-progress-uncertain="true"
              className="mb-1 h-1.5 w-full rounded-full bg-surface-sunken"
            />
          )}
          <div
            data-concurrency-summary-row="true"
            className="flex min-w-0 items-center justify-between gap-1.5 whitespace-nowrap"
          >
            <p
              data-concurrency-summary="true"
              title={progressSummary(itemProgress, mergedProgress.totalKnown)}
              className="shrink-0 whitespace-nowrap font-mono-sm text-[10px] leading-tight text-text-secondary"
            >
              {compactProgress?.summary}
            </p>
            {concurrencyBadge === null ? null : (
              <ConcurrencyBadge
                badge={concurrencyBadge}
                readOnly={concurrency.readOnly}
                className="ml-auto"
                {...(concurrency.onOpenConcurrency === undefined
                  ? {}
                  : { onOpenConcurrency: concurrency.onOpenConcurrency })}
                {...(concurrency.onHoverLane === undefined
                  ? {}
                  : { onHoverLane: concurrency.onHoverLane })}
              />
            )}
          </div>
          {compactProgress !== undefined && compactProgress.alerts.length > 0 ? (
            <div
              data-concurrency-alerts="true"
              className="mt-1 flex min-w-0 flex-wrap items-center gap-1 whitespace-nowrap"
            >
              {compactProgress.alerts.map((alert) => (
                <span
                  key={alert.kind}
                  data-concurrency-alert={alert.kind}
                  className={`inline-flex h-[18px] shrink-0 items-center whitespace-nowrap rounded-full px-1.5 font-mono-sm text-[10px] font-medium leading-none ${
                    alert.kind === 'failed'
                      ? 'bg-danger-soft text-danger-ink'
                      : 'bg-warning-soft text-warning-ink'
                  }`}
                >
                  {alert.label}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {evolutionVisible ? (
        <div
          className={`-mx-3.5 -mb-3.5 flex min-w-0 flex-row items-center justify-between gap-2 self-stretch overflow-hidden whitespace-nowrap rounded-b-[20px] border-t px-3 py-1.5 ${evolutionFooterTone}`}
          data-evolution-badge-group="true"
        >
          {evolutionMode === 'evolving' ? (
            <div
              data-evolution-badge="evolving"
              className="flex w-full min-w-0 flex-row items-center gap-1.5"
            >
              <span className="relative flex h-2 w-2 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent-solid opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-accent-solid" />
              </span>
              <span className="min-w-0 truncate font-label-sm text-label-sm font-medium text-accent-ink">
                正在后台优化技能…
              </span>
            </div>
          ) : evolutionMode === 'interrupted' ? (
            <div
              data-evolution-badge="interrupted"
              className="flex w-full min-w-0 flex-row items-center justify-between gap-2 overflow-hidden whitespace-nowrap"
            >
              <div className="flex min-w-0 flex-1 flex-row items-center gap-1.5">
                <span
                  className="min-w-0 truncate whitespace-nowrap font-label-sm text-label-sm font-medium text-text-secondary"
                  title={
                    evolutionDisplay.interruption === undefined
                      ? undefined
                      : `中断于 ${evolutionDisplay.interruption.expiredAt}`
                  }
                >
                  上次优化已中断
                </span>
                {evolutionUnread ? (
                  <span
                    data-evolution-unread="true"
                    title="未读"
                    className="h-2 w-2 shrink-0 rounded-full bg-text-muted"
                  />
                ) : null}
              </div>
              <button
                type="button"
                data-evolution-action="view-record"
                className="nodrag nopan shrink-0 whitespace-nowrap rounded px-0.5 font-label-sm text-label-sm font-medium text-text-secondary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                onClick={() => openEvolutionRecord(evolutionDisplay.focusRecordId)}
              >
                查看记录
              </button>
            </div>
          ) : evolutionMode === 'pending' ? (
            <div
              data-evolution-badge="pending"
              className="flex w-full min-w-0 flex-row items-center justify-between gap-2 overflow-hidden whitespace-nowrap"
            >
              <div className="flex min-w-0 flex-1 flex-row items-center gap-1.5">
                <span className="min-w-0 truncate whitespace-nowrap font-label-sm text-label-sm font-medium text-warning-ink">
                  ⚠ 待确认优化
                </span>
                {evolutionUnread ? (
                  <span
                    data-evolution-unread="true"
                    title="未读"
                    className="h-2 w-2 shrink-0 rounded-full bg-warning"
                  />
                ) : null}
              </div>
              <button
                type="button"
                data-evolution-action="review"
                className="nodrag nopan shrink-0 whitespace-nowrap rounded px-0.5 font-label-sm text-label-sm font-medium text-warning-ink underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                onClick={() => openEvolutionRecord(evolutionDisplay.focusRecordId)}
              >
                去核对
              </button>
            </div>
          ) : evolutionMode === 'applied' ? (
            <div
              data-evolution-badge="applied"
              className="flex w-full min-w-0 flex-row items-center justify-between gap-2 overflow-hidden whitespace-nowrap"
            >
              <div className="flex min-w-0 flex-1 flex-row items-center gap-1.5">
                <span className="min-w-0 truncate whitespace-nowrap font-label-sm text-label-sm font-medium text-success-ink">
                  ✨ 已自动优化
                </span>
                {evolutionUnread ? (
                  <span
                    data-evolution-unread="true"
                    title="未读"
                    className="h-2 w-2 shrink-0 rounded-full bg-success"
                  />
                ) : null}
              </div>
              <button
                type="button"
                data-evolution-action="view-diff"
                className="nodrag nopan shrink-0 whitespace-nowrap rounded px-0.5 font-label-sm text-label-sm font-medium text-success-ink underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                onClick={() => openEvolutionRecord(evolutionDisplay.focusRecordId)}
              >
                查看改动
              </button>
            </div>
          ) : (
            <div
              data-evolution-badge="failed"
              className="flex w-full min-w-0 flex-row items-center justify-between gap-2 overflow-hidden whitespace-nowrap"
            >
              <div className="flex min-w-0 flex-1 flex-row items-center gap-1.5">
                <span
                  className="min-w-0 truncate whitespace-nowrap font-label-sm text-label-sm font-medium text-danger-ink"
                  title={
                    evolutionFailedReasonMessage === undefined
                      ? evolutionFailedReasonCode === 'interrupted'
                        ? '优化已中断（后台进程未完成）'
                        : undefined
                      : evolutionFailedReasonMessage
                  }
                >
                  {evolutionFailedLabel}
                </span>
                {evolutionUnread ? (
                  <span
                    data-evolution-unread="true"
                    title="未读"
                    className="h-2 w-2 shrink-0 rounded-full bg-danger"
                  />
                ) : null}
              </div>
              <button
                type="button"
                data-evolution-action="view-reason"
                title={evolutionFailedReasonMessage}
                className="nodrag nopan shrink-0 whitespace-nowrap rounded px-0.5 font-label-sm text-label-sm font-medium text-danger-ink underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                onClick={() => openEvolutionRecord(evolutionDisplay.focusRecordId)}
              >
                {evolutionFailedActionLabel}
              </button>
            </div>
          )}
        </div>
      ) : null}

      </article>

      {/*
       * Handles and the fork rail live beside the bordered article in a borderless relative
       * wrapper, so their `top` is measured from the node's outer top edge — a 1px or 2px
       * card border (or the selected state's wider border) can no longer shift an anchor.
       */}
      <Handle
        type="target"
        position={Position.Left}
        className="!h-2.5 !w-2.5 !border-2 !border-success !bg-surface"
        style={{
          top: NODE_ANCHOR_Y,
          ...(receivesConnection
            ? { boxShadow: '0 0 0 3px var(--sl-success-soft), 0 0 0 1px var(--sl-success)' }
            : {}),
        }}
      />

      {/*
       * The named fork handles.
       *
       * Every handle is mounted, even when the zoom tier hides the label: React Flow resolves
       * an edge's `sourceHandle` against the handles currently in the DOM, so unmounting a
       * pill at overview zoom would make its edge disappear (and warn `008`). At that zoom
       * the pill shrinks to its dot, which is all a map pin needs.
       *
       * The branch rail is an in-flow block below the header (Issue #134), so pills never
       * cover the title or status line. The handles are static inside their 26px pill rows;
       * both zoom tiers reserve the same right padding so the x anchor cannot drift across
       * the LOD threshold, and the pill keeps pointer events so nodrag/nopan still work.
       */}
      {/*
       * The plain right-hand source handle. A fork keeps it as well: an ordinary data edge
       * out of the same step has nowhere else to attach, and the drag-off-a-card gesture
       * starts here. It stays on the same fixed head anchor whether or not the card forks.
       */}
      <Handle
        type="source"
        position={Position.Right}
        style={{ top: NODE_ANCHOR_Y }}
        className="!h-2.5 !w-2.5 !border-2 !border-success !bg-surface"
      />
    </div>
  );
}

/** The diff badge's ground and ink, shared by both card kinds. */
function diffBadgeClass(badge: 'added' | 'modified' | 'removed'): string {
  if (badge === 'added') return 'border-success/30 bg-success-soft text-success-ink';
  if (badge === 'modified') return 'border-warning/40 bg-warning-soft text-warning-ink';
  return 'border-danger/40 bg-danger-soft text-danger-ink';
}

function diffBadgeLabel(badge: 'added' | 'modified' | 'removed'): string {
  if (badge === 'added') return '新增';
  if (badge === 'modified') return '已修改';
  return '将移除';
}

/**
 * The pinned model, on the card's existing status line.
 *
 * One truncated mono chip, sized to the same 14px line box as the subtitle (`leading-[14px]`,
 * no vertical padding or border) so a bound step is never a taller step: the card keeps the
 * canvas density the design asks for. `source` survives only as the one-character mark and
 * the tooltip — an agent's recommendation and the operator's own choice must be told apart
 * at a glance, but neither earns a badge library of its own.
 */
function ModelBadgeChip(props: { badge: StepModelBadge }) {
  const { badge } = props;
  const mark = badge.source === 'agent_recommended' ? '荐' : '选';
  const meaning = badge.source === 'agent_recommended' ? '主 Agent 推荐' : '手动指定';
  return (
    <span
      data-model-badge={badge.source}
      title={`使用模型：${badge.label}（${meaning}）`}
      className="max-w-[96px] shrink-0 truncate rounded-[3px] bg-card-artifact px-1 font-mono-sm text-mono-sm leading-[14px] text-text-secondary"
    >
      <span aria-hidden="true" className="mr-0.5 text-text-muted">
        {mark}·
      </span>
      {badge.label}
    </span>
  );
}

function FloatingAction(props: {
  icon: CardIconName;
  label: string;
  onClick(): void;
}) {
  const { icon, label, onClick } = props;
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded-[4px] px-2 py-0.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
      onClick={onClick}
    >
      <CardIcon name={icon} size={13} />
      {label}
    </button>
  );
}

function FloatingDivider() {
  return <span className="h-3 w-px bg-border-step" aria-hidden="true" />;
}
