import type {
  FieldChange,
  GraphMutation,
  InteractionCardView,
  ScriptsPatch,
  StepEditAbilityLoadedPayload,
  StepEditAppliedPayload,
  StepEditDraftReadyPayload,
  StepEditFailedPayload,
  StepEditGateSummary,
  StepEditHeartbeatPayload,
  StepEditInteractionRequestedPayload,
  StepEditModelNoticePayload,
  StepEditPausedPayload,
  StepEditPhase,
  SkillVariantApplySummary,
  StepEditReasoningDeltaPayload,
  StepEditRepairRoundPayload,
  StepEditStagePayload,
  StepEditStreamEvent,
  TypeDiagnostic,
} from '@secondloop/core';
import type { InteractionCardDisplayStatus } from './interaction-cards/types.js';

/**
 * Step-edit (Issue #82 WP2A) front-end projection.
 *
 * The drawer never renders raw SSE frames. It renders a {@link StepEditView} that a pure
 * reducer ({@link projectStepEditEvent}) folds out of the stream, the same shape
 * `build-progress.ts` uses for #35. Keeping the projection pure is what lets the four states
 * (input / running / preview / recovery), the thinking-vs-heartbeat branch and the empty-change
 * card be unit-tested without an EventSource or a browser.
 *
 * Nothing here invents a fact: there is no percentage and no ETA. Every count, duration and
 * character total is copied straight off a real backend event.
 */

/** The coarse status the drawer routes on. `idle` = the operator has not submitted yet. */
export type StepEditUiStatus =
  | 'idle'
  | 'running'
  /** Issue #95: failure-diagnosis triage in progress (reuses the stage/thinking stream). */
  | 'diagnosing'
  /** Issue #95: a direction card is waiting for the operator (no in-process runner). */
  | 'awaiting_input'
  | 'ready'
  | 'stopped'
  | 'failed'
  | 'paused'
  | 'applied';

/**
 * Issue #95: the outcome of applying a `skill_diff_confirm` card (apply_and_rerun / apply_only).
 * `runId` is present only when a single-step re-run was triggered; `rerunError` is a human
 * sentence when the draft landed but the re-run could not start (draft is NOT rolled back).
 */
export interface StepEditAppliedFixResult {
  revision?: number;
  proposalId?: string;
  runId?: string;
  rerunError?: { message: string };
  /**
   * Issue #147 P1-4: the #146 apply linkage summary, when the backend returns one. The current
   * `step-fix-apply` response omits it (forward-compatible optional), so the B2 path always
   * refreshes evolution state regardless and shows the linkage toast only when present.
   */
  applySummary?: SkillVariantApplySummary;
}

export type StepEditStageKey = 'ability' | 'drafting' | 'validating' | 'ready';

export type StepEditStageStatus = 'pending' | 'active' | 'done' | 'warning';

/** One row of the four-stage timeline. There is deliberately no percentage. */
export interface StepEditStage {
  key: StepEditStageKey;
  label: string;
  status: StepEditStageStatus;
  /** A short honest capsule (e.g. "当前步骤 + 2 个相邻节点 · 6 个技能"). */
  meta?: string;
  /** Real wall-clock spent, only when the backend reports it. */
  durationMs?: number;
}

/** A repair round for the collapsible round log, in the design's plain language. */
export interface StepEditRoundEntry {
  round: number;
  reason: string;
}

/** The full projected view. Every field is derived; none is invented. */
export interface StepEditView {
  graphId: string;
  nodeId: string;
  taskId: string | null;
  status: StepEditUiStatus;
  phase: StepEditPhase;
  /** The operator's original / preserved instruction. Never dropped on failure. */
  instruction: string;
  round: number;

  /** First event wall-clock (ms), so the drawer can tick an honest `mm:ss` locally. */
  startedAt: number | null;
  /** Last heartbeat's elapsed, used as the seed before the local ticker takes over. */
  elapsedMs: number;

  ability: {
    stepCount: number;
    neighborCount: number;
    skillCount: number;
    accountCount: number;
    durationMs: number;
  } | null;

  stages: StepEditStage[];

  reasoning: string;
  reasoningChars: number;
  contentChars: number;

  /** The latest human repair reason from `validation(ok:false)` / `repair_round`. */
  repairReason: string | null;
  /** One entry per failed round, for the collapsible round log. */
  roundLog: StepEditRoundEntry[];

  /** Preview payload from the terminal `draft_ready` (empty array = no substantive change). */
  summary: string;
  mutations: GraphMutation[];
  /** Issue #83 2A: filename-scoped script patches from `draft_ready` (empty when none). */
  scriptsPatches: ScriptsPatch[];

  /**
   * Issue #83 1B: the terminal `applied` payload when an auto-apply batch landed. Non-null
   * only for `status === 'applied'`; it carries the whole linkage batch (summary, mutations,
   * script patches, diff, fieldChanges, affected nodes, undo metadata, model notices).
   */
  applied: StepEditAppliedPayload | null;

  /** Issue #83 2A: structured script-gate failures from validation/paused/failed. */
  gateSummary: StepEditGateSummary | null;
  /** Issue #83 1B/2A: why the task paused (`script_gate` / `revision_conflict` / …). */
  pauseReasonType: StepEditPausedPayload['reasonType'] | null;

  /** Field-level projection from the dry-run mutate call (filled by the hook, not the stream). */
  fieldChanges: FieldChange[];
  diagnostics: TypeDiagnostic[];

  /** Human notices that certain model slots were protected, or model-side fallback notices. */
  modelNotices: string[];

  /** Plain-language failure reason, when `failed`. */
  failedMessage: string | null;

  /**
   * Issue #95: whether the task is a failure diagnosis (from a failed run) or a manual edit.
   * `null` until a task exists. Used to label the drawer and to decide whether a card carries
   * the flow (a diagnosis surfaces a direction card and then a skill diff card).
   */
  triggerKind: 'manual' | 'failure_diagnosis' | null;
  /** The failed run a diagnosis was started from (null for a manual edit). */
  sourceRunId: string | null;
  /** The pending/relevant interaction card (`single_choice` direction or `skill_diff_confirm`). */
  interactionCard: InteractionCardView | null;
  /** The optimistic display state for {@link interactionCard}. */
  interactionCardStatus: InteractionCardDisplayStatus;
  /** Human-readable interaction submit error (never raw JSON/stack); cleared on retry. */
  interactionError: string | null;
  /** The applied result of a `skill_diff_confirm` (drives the applied + restore slot). */
  appliedResult: StepEditAppliedFixResult | null;
  /**
   * Issue #147 A4: a `finalize` (结算) failure after the draft was already applied. Non-null
   * keeps the task alive so the operator can retry settlement without losing the saved canvas
   * change; the drawer renders a visible error with a one-click 「重试结算」 action.
   */
  finalizeError: string | null;
}

const STAGE_ORDER: readonly StepEditStageKey[] = ['ability', 'drafting', 'validating', 'ready'];

export const STAGE_LABELS: Record<StepEditStageKey, string> = {
  ability: '读取步骤上下文与可用能力',
  drafting: 'AI 构思与生成修改方案',
  validating: '规则、契约与连线校验',
  ready: '改动方案就绪',
};

function makeStages(): StepEditStage[] {
  return STAGE_ORDER.map((key, index) => ({
    key,
    label: STAGE_LABELS[key],
    status: index === 0 ? 'active' : 'pending',
  }));
}

/** A brand-new, not-yet-started view (the drawer's input state). */
export function initStepEditView(
  graphId: string,
  nodeId: string,
  instruction = '',
): StepEditView {
  return {
    graphId,
    nodeId,
    taskId: null,
    status: 'idle',
    phase: 'loading_capabilities',
    instruction,
    round: 0,
    startedAt: null,
    elapsedMs: 0,
    ability: null,
    stages: makeStages(),
    reasoning: '',
    reasoningChars: 0,
    contentChars: 0,
    repairReason: null,
    roundLog: [],
    summary: '',
    mutations: [],
    scriptsPatches: [],
    applied: null,
    gateSummary: null,
    pauseReasonType: null,
    fieldChanges: [],
    diagnostics: [],
    modelNotices: [],
    failedMessage: null,
    triggerKind: null,
    sourceRunId: null,
    interactionCard: null,
    interactionCardStatus: 'pending',
    interactionError: null,
    appliedResult: null,
    finalizeError: null,
  };
}

function stageKeyForPhase(phase: StepEditPhase): StepEditStageKey {
  switch (phase) {
    case 'loading_capabilities':
      return 'ability';
    case 'drafting':
      return 'drafting';
    case 'validating':
    case 'repairing':
      return 'validating';
    case 'finalizing':
    case 'ready':
      return 'ready';
    // Terminal/stop phases (the backend tags the terminal event with them, P2-3). A `stage`
    // event never carries these — they arrive as `failed`/`stopped`/`paused` kinds — but the
    // switch must stay exhaustive over `StepEditPhase`, so map them to the validating row.
    case 'failed':
    case 'stopped':
    case 'paused_repair':
      return 'validating';
    // Issue #95 adds `diagnosing` / `awaiting_input`. Both are phase-progress states with no
    // dedicated stage row; keep the exhaustive switch total (the real diagnosis UI is WP5).
    case 'diagnosing':
    case 'awaiting_input':
      return 'validating';
  }
}

/** Move one stage to a status, marking every earlier stage done first (never out of order). */
function setStage(
  stages: StepEditStage[],
  key: StepEditStageKey,
  status: StepEditStageStatus,
  patch: Partial<StepEditStage> = {},
): StepEditStage[] {
  const index = STAGE_ORDER.indexOf(key);
  return stages.map((stage, i) => {
    if (i < index && stage.status !== 'done') {
      return { ...stage, status: 'done' };
    }
    if (i === index) return { ...stage, status, ...patch };
    return stage;
  });
}

function completeAllStages(stages: StepEditStage[]): StepEditStage[] {
  return stages.map((stage) => ({ ...stage, status: 'done' as const }));
}

/** Upsert a failed round into the log, keyed by round, so repair + validation merge to one. */
function upsertRoundLog(
  log: StepEditRoundEntry[],
  round: number,
  reason: string,
  mode: 'addIfMissing' | 'prefer',
): StepEditRoundEntry[] {
  const trimmed = reason.trim();
  if (trimmed === '') return log;
  const index = log.findIndex((entry) => entry.round === round);
  if (index < 0) return [...log, { round, reason: trimmed }];
  if (mode === 'addIfMissing') return log;
  return log.map((entry, i) => (i === index ? { round, reason: trimmed } : entry));
}

function abilityMeta(payload: StepEditAbilityLoadedPayload): string {
  const neighbors =
    payload.neighborCount > 0 ? ` + ${String(payload.neighborCount)} 个相邻节点` : '';
  const accounts =
    payload.accountCount > 0 ? ` · ${String(payload.accountCount)} 个已连账号` : '';
  return `当前步骤${neighbors} · ${String(payload.skillCount)} 个技能${accounts}`;
}

/**
 * Fold one stream event into the next view.
 *
 * Idempotent: a re-delivered frame (an `afterSeq` reconnect can repeat the boundary event)
 * folds to the same state, because every branch assigns rather than appends unboundedly —
 * `reasoning` is the one append, and the SSE hook dedupes by `seq` before it reaches here.
 */
export function projectStepEditEvent(state: StepEditView, event: StepEditStreamEvent): StepEditView {
  // A fresh generation (initial start, retry and continue all re-emit this) restarts the four
  // stages, but keeps the graph/node identity and the operator's instruction text.
  if (
    event.kind === 'stage' &&
    event.phase === 'loading_capabilities' &&
    (event.payload as StepEditStagePayload).status === 'started'
  ) {
    const fresh = initStepEditView(state.graphId, state.nodeId, state.instruction);
    fresh.status = 'running';
    fresh.phase = 'loading_capabilities';
    fresh.startedAt = event.ts;
    return fresh;
  }

  const next: StepEditView = { ...state };
  if (next.status === 'idle') next.status = 'running';
  if (next.startedAt === null) next.startedAt = event.ts;

  switch (event.kind) {
    case 'stage': {
      const payload = event.payload as StepEditStagePayload;
      next.phase = event.phase;
      const key = stageKeyForPhase(event.phase);
      // Issue #95: the diagnosis triage phase reuses the stage stream but has its own status so
      // the drawer can label it 「AI 正在诊断失败原因」 while showing the live thinking text.
      if (payload.status === 'started' && event.phase === 'diagnosing') {
        next.status = 'diagnosing';
      }
      // Issue #95: when triage resolves to 0/1 direction (or degrades) it enters Phase C and
      // emits a non-diagnosing `stage` start; leave `diagnosing` so the drawer stops labelling
      // the drafting/validating work as triage.
      if (
        payload.status === 'started' &&
        event.phase !== 'diagnosing' &&
        state.status === 'diagnosing'
      ) {
        next.status = 'running';
      }
      if (
        payload.status === 'started' &&
        (state.status === 'paused' || state.status === 'stopped' || state.status === 'failed')
      ) {
        next.status = 'running';
      }
      if (payload.status === 'done') {
        next.stages = setStage(state.stages, key, 'done', {
          ...(payload.durationMs === undefined ? {} : { durationMs: payload.durationMs }),
        });
      } else if (payload.status === 'error') {
        next.stages = setStage(state.stages, key, 'warning');
      } else if (next.status === 'running' || next.status === 'diagnosing') {
        next.stages = setStage(state.stages, key, 'active');
      }
      return next;
    }

    case 'ability_loaded': {
      const payload = event.payload as StepEditAbilityLoadedPayload;
      next.ability = { ...payload };
      next.stages = setStage(state.stages, 'ability', 'done', {
        meta: abilityMeta(payload),
        durationMs: payload.durationMs,
      });
      next.phase = 'drafting';
      if (next.status === 'diagnosing') next.status = 'running';
      if (next.status === 'running') {
        next.stages = setStage(next.stages, 'drafting', 'active');
      }
      return next;
    }

    case 'round_started': {
      const round = (event.payload as { round?: number }).round ?? state.round;
      next.round = round;
      next.phase = round > 1 ? 'repairing' : 'drafting';
      if (next.status === 'diagnosing') next.status = 'running';
      if (round > 1) {
        next.stages = setStage(next.stages, 'validating', 'active');
      } else {
        next.stages = setStage(next.stages, 'drafting', 'active');
      }
      return next;
    }

    case 'reasoning_delta': {
      const payload = event.payload as StepEditReasoningDeltaPayload;
      next.reasoning = state.reasoning + payload.text;
      next.reasoningChars = state.reasoningChars + payload.text.length;
      const draftingDone = state.stages.some(
        (stage) => stage.key === 'drafting' && stage.status === 'done',
      );
      if (next.status === 'running' && !draftingDone && state.round < 2) {
        next.stages = setStage(state.stages, 'drafting', 'active');
      }
      return next;
    }

    case 'content_delta': {
      const chars = (event.payload as { chars?: number }).chars ?? 0;
      next.contentChars = state.contentChars + chars;
      return next;
    }

    case 'heartbeat': {
      const payload = event.payload as StepEditHeartbeatPayload;
      next.elapsedMs = Math.max(state.elapsedMs, payload.elapsedMs);
      next.contentChars = Math.max(state.contentChars, payload.contentChars);
      next.reasoningChars = Math.max(state.reasoningChars, payload.reasoningChars);
      return next;
    }

    case 'validation': {
      const payload = event.payload as {
        ok?: boolean;
        issues?: string[];
        reason?: string;
        round?: number;
        gateSummary?: StepEditGateSummary;
      };
      const round = payload.round ?? state.round;
      next.round = Math.max(state.round, round);
      if (payload.gateSummary !== undefined) next.gateSummary = payload.gateSummary;
      if (payload.ok === true) {
        next.stages = setStage(state.stages, 'validating', 'done');
        next.stages = setStage(next.stages, 'ready', 'active');
        next.phase = 'ready';
      } else {
        next.stages = setStage(state.stages, 'validating', 'warning');
        next.phase = 'repairing';
        const reason =
          payload.reason?.trim() || payload.issues?.[0]?.trim() || '校验未通过，正在自动修复';
        next.repairReason = reason;
        next.roundLog = upsertRoundLog(state.roundLog, round, reason, 'addIfMissing');
      }
      return next;
    }

    case 'repair_round': {
      const payload = event.payload as StepEditRepairRoundPayload;
      next.round = Math.max(state.round, payload.round);
      next.phase = 'repairing';
      next.repairReason = payload.reason;
      next.roundLog = upsertRoundLog(state.roundLog, payload.round, payload.reason, 'prefer');
      next.stages = setStage(state.stages, 'validating', 'warning');
      return next;
    }

    case 'draft_ready': {
      const payload = event.payload as StepEditDraftReadyPayload;
      next.status = 'ready';
      next.phase = 'ready';
      next.summary = payload.summary;
      next.mutations = payload.mutations;
      next.scriptsPatches = payload.scriptsPatches ?? [];
      next.stages = completeAllStages(state.stages);
      return next;
    }

    case 'applied': {
      const payload = event.payload as StepEditAppliedPayload;
      next.status = 'applied';
      next.phase = 'ready';
      next.summary = payload.summary;
      next.mutations = payload.mutations;
      next.scriptsPatches = payload.scriptsPatches ?? [];
      next.applied = payload;
      if (payload.fieldChanges !== undefined) next.fieldChanges = payload.fieldChanges;
      next.stages = completeAllStages(state.stages);
      return next;
    }

    case 'paused': {
      const payload = event.payload as StepEditPausedPayload;
      next.status = 'paused';
      next.round = Math.max(state.round, payload.round);
      next.repairReason = payload.reason;
      next.pauseReasonType = payload.reasonType;
      if (payload.gateSummary !== undefined) next.gateSummary = payload.gateSummary;
      next.roundLog = upsertRoundLog(state.roundLog, payload.round, payload.reason, 'addIfMissing');
      next.stages = setStage(state.stages, 'validating', 'warning');
      return next;
    }

    case 'stopped': {
      next.status = 'stopped';
      return next;
    }

    case 'failed': {
      const payload = event.payload as StepEditFailedPayload;
      next.status = 'failed';
      next.failedMessage = payload.message;
      if (payload.gateSummary !== undefined) next.gateSummary = payload.gateSummary;
      return next;
    }

    case 'model_notice': {
      const payload = event.payload as StepEditModelNoticePayload;
      const message = payload.message?.trim();
      if (message === undefined || message === '') return next;
      next.modelNotices = state.modelNotices.includes(message)
        ? state.modelNotices
        : [...state.modelNotices, message];
      return next;
    }

    case 'interaction_requested': {
      // Issue #95: a card was persisted. A direction (`single_choice`) card parks the task in
      // `awaiting_input`; a `skill_diff_confirm` card rides the existing `ready` state. The full
      // card payload is fetched by the hook (the event only carries cardId/kind).
      const payload = event.payload as StepEditInteractionRequestedPayload;
      next.phase = event.phase;
      if (payload.kind === 'single_choice') {
        next.status = 'awaiting_input';
      }
      return next;
    }

    case 'interaction_answered': {
      // Issue #95: the operator answered; Phase C resumes drafting, so leave awaiting_input.
      next.phase = event.phase;
      if (next.status === 'awaiting_input') next.status = 'running';
      return next;
    }

    case 'settled':
    default:
      return next;
  }
}

/** `mm:ss`, locale-free, for the monospace elapsed timer. Never a percentage. */
export function formatClock(elapsedMs: number): string {
  const total = Math.max(0, Math.floor(elapsedMs / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** `0.3s` for a stage's real duration, matching the design's one-decimal capsule. */
export function formatStageDuration(durationMs: number | undefined): string | null {
  if (durationMs === undefined || !Number.isFinite(durationMs)) return null;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

/** A true when the terminal preview carries no substantive change (the gentle info card). */
export function isEmptyChange(view: StepEditView): boolean {
  return view.status === 'ready' && view.mutations.length === 0 && view.scriptsPatches.length === 0;
}
