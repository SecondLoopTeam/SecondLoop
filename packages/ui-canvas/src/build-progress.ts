import { applyMutationsLenient } from '@secondloop/core';
import type {
  BuildPhase,
  BuildStreamEvent,
  GraphIR,
  GraphMutation,
} from '@secondloop/core';

/**
 * The build job as the UI needs it, projected from the raw event stream.
 *
 * This is a pure reducer: `projectBuildEvent(state, event)` folds one {@link BuildStreamEvent}
 * into the next state, and nothing here touches the DOM, a timer, or the network. Keeping the
 * projection pure is what lets the six observable facts the card shows — the stage timeline,
 * the reasoning text, the received-character heartbeat, the accumulating draft graph, the
 * validation conflicts, and the settled/failed/paused outcome — be unit-tested without a
 * browser, and what makes `afterSeq` replay idempotent (a re-delivered event folds to the
 * same state as its first delivery).
 */

/** The coarse status the workspace routes on: running/repairing show progress, the rest recovery. */
export type BuildJobUiStatus =
  | 'running'
  | 'repairing'
  | 'paused'
  | 'stopped'
  | 'failed'
  | 'settled';

export type BuildStageKey = 'ability' | 'drafting' | 'validating' | 'finalizing';

export type BuildStageStatus = 'pending' | 'active' | 'done' | 'error';

/** One step of the four-step timeline. There is deliberately no percentage: stages are facts. */
export interface BuildStage {
  key: BuildStageKey;
  label: string;
  status: BuildStageStatus;
  /** A short capsule appended to the label (e.g. "6 个技能 · 2 个已连账号"). */
  meta?: string;
  /** Real wall-clock spent in this stage, when the backend reports it. */
  durationMs?: number;
}

/** The success summary the completion toast shows. */
export interface BuildSettledSummary {
  graphId: string;
  stepCount: number;
  edgeCount: number;
  repairRounds: number;
  durationMs: number;
}

/** The full projected state. Every field is derived from events; none is invented. */
export interface BuildProgressState {
  graphId: string;
  phase: BuildPhase;
  status: BuildJobUiStatus;
  pauseType: 'duplicate' | 'max_rounds' | null;
  round: number;
  ability: { skillCount: number; accountCount: number; durationMs: number } | null;
  stages: BuildStage[];
  reasoning: string;
  contentChars: number;
  reasoningChars: number;
  heartbeat: { elapsedMs: number; contentChars: number; reasoningChars: number; idleMs: number } | null;
  /**
   * The graph drawn from every `draft_ready` batch so far. Accumulated with
   * {@link applyMutationsLenient} so a progressive draft (nodes appear batch by batch) grows
   * instead of flickering, and so a replayed batch is a no-op rather than a duplicate.
   */
  draftGraph: GraphIR | null;
  applied: { graphId: string; stepCount: number; edgeCount: number } | null;
  validation: { round: number; ok: boolean; conflicts: string[]; reason?: string } | null;
  /** The latest human-readable repair reason from `repair_round`. */
  repairReason: string | null;
  /** One entry per repair round, for the collapsible round log. */
  roundLog: Array<{ round: number; reason: string }>;
  /** First event wall-clock, so elapsed time can be measured honestly. */
  startedAt: number | null;
  lastTs: number | null;
  settled: BuildSettledSummary | null;
  failed: { message: string; code?: string } | null;
}

const STAGE_ORDER: readonly BuildStageKey[] = ['ability', 'drafting', 'validating', 'finalizing'];

const STAGE_LABELS: Record<BuildStageKey, string> = {
  ability: '已读取可用能力',
  drafting: 'AI 正在构思并起草工作流',
  validating: '结构校验与自动修复',
  finalizing: '确认定型并打开画布',
};

function makeStages(activeKey: BuildStageKey = 'ability'): BuildStage[] {
  return STAGE_ORDER.map((key) => ({
    key,
    label: STAGE_LABELS[key],
    status: key === activeKey ? 'active' : 'pending',
  }));
}

/** A brand-new projection: nothing has happened yet, "read capabilities" is the live step. */
export function initBuildProgress(graphId: string): BuildProgressState {
  return {
    graphId,
    phase: 'loading_capabilities',
    status: 'running',
    pauseType: null,
    round: 0,
    ability: null,
    stages: makeStages('ability'),
    reasoning: '',
    contentChars: 0,
    reasoningChars: 0,
    heartbeat: null,
    draftGraph: null,
    applied: null,
    validation: null,
    repairReason: null,
    roundLog: [],
    startedAt: null,
    lastTs: null,
    settled: null,
    failed: null,
  };
}

function stageKeyForPhase(phase: BuildPhase): BuildStageKey {
  switch (phase) {
    case 'loading_capabilities':
      return 'ability';
    case 'drafting':
      return 'drafting';
    case 'validating':
    case 'repairing':
      return 'validating';
    case 'finalizing':
    case 'done':
      return 'finalizing';
  }
}

/**
 * Move a stage to a status, marking every earlier stage done first.
 *
 * This is what keeps the timeline honest: a stage cannot be active while an earlier stage is
 * still pending, because the backend never emits them out of order.
 */
function setStage(
  stages: BuildStage[],
  key: BuildStageKey,
  status: BuildStageStatus,
  patch: Partial<BuildStage> = {},
): BuildStage[] {
  const index = STAGE_ORDER.indexOf(key);
  return stages.map((stage, i) => {
    if (i < index && stage.status !== 'done' && stage.status !== 'error') {
      return { ...stage, status: 'done' };
    }
    if (i === index) return { ...stage, status, ...patch };
    return stage;
  });
}

function completeAllStages(stages: BuildStage[]): BuildStage[] {
  return stages.map((stage) => (stage.status === 'error' ? stage : { ...stage, status: 'done' }));
}

function emptyGraph(graphId: string): GraphIR {
  return { graphId, version: 0, nodes: [], edges: [], blackboardSchemaVersion: 0 };
}

/**
 * Fold one `draft_ready` batch onto the running draft.
 *
 * The batch is filtered so a replayed or retried batch (same node/edge ids) is a no-op
 * instead of throwing "node already exists" out of the reducer. If the filtered batch still
 * cannot apply on the running graph, it is treated as a fresh full draft against an empty
 * graph; if even that fails the previous draft is kept rather than blanking the canvas.
 */
function applyDraftBatch(
  graphId: string,
  current: GraphIR | null,
  mutations: readonly GraphMutation[],
): GraphIR | null {
  const base = current ?? emptyGraph(graphId);
  const nodeIds = new Set(base.nodes.map((node) => node.id));
  const edgeIds = new Set(base.edges.map((edge) => edge.id));
  const filtered = mutations.filter((mutation) => {
    if (mutation.kind === 'addArtifact' || mutation.kind === 'addStep') {
      return !nodeIds.has(mutation.node.id);
    }
    if (mutation.kind === 'connect') {
      const id = mutation.edge.id;
      return id === undefined ? true : !edgeIds.has(id);
    }
    return true;
  });
  try {
    return applyMutationsLenient(base, filtered, { validate: false }).graph;
  } catch {
    try {
      return applyMutationsLenient(emptyGraph(graphId), mutations, { validate: false }).graph;
    } catch {
      return current;
    }
  }
}

function appendRoundLog(
  log: Array<{ round: number; reason: string }>,
  round: number,
  reason: string,
): Array<{ round: number; reason: string }> {
  if (reason.trim() === '') return log;
  const last = log[log.length - 1];
  if (last !== undefined && last.round === round && last.reason === reason) return log;
  return [...log, { round, reason }];
}

/**
 * Fold one streamed event into the projection.
 *
 * Idempotent by construction: re-delivering an event (an `afterSeq` reconnect can re-send the
 * boundary frame) yields the same state, because every branch sets a value rather than
 * appending unboundedly — reasoning is the one exception and is deduped by the seq filter in
 * the hook, which never hands the reducer a frame it has already applied.
 */
export function projectBuildEvent(
  state: BuildProgressState,
  event: BuildStreamEvent,
): BuildProgressState {
  const next: BuildProgressState = { ...state, lastTs: event.ts };
  if (next.startedAt === null) next.startedAt = event.ts;

  switch (event.kind) {
    case 'stage': {
      next.phase = event.phase;
      const key = stageKeyForPhase(event.phase);
      // A `started` stage after a pause/stop/failure means the operator resumed the job, so
      // the projection leaves the recovery state and follows the live phases again.
      if (
        event.status === 'started' &&
        (state.status === 'paused' || state.status === 'stopped' || state.status === 'failed')
      ) {
        next.status = 'running';
      }
      if (event.phase === 'done') {
        next.stages = completeAllStages(state.stages);
        next.status = state.status === 'settled' ? 'settled' : next.status;
      } else if (event.status === 'done') {
        next.stages = setStage(state.stages, key, 'done', {
          ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
        });
      } else if (event.status === 'error') {
        next.stages = setStage(state.stages, key, 'error');
      } else if (next.status !== 'paused' && next.status !== 'stopped' && next.status !== 'failed') {
        next.stages = setStage(state.stages, key, 'active');
      }
      return next;
    }

    case 'ability_loaded': {
      next.ability = {
        skillCount: event.skillCount,
        accountCount: event.accountCount,
        durationMs: event.durationMs,
      };
      next.stages = setStage(state.stages, 'ability', 'done', {
        meta: `${String(event.skillCount)} 个技能 · ${String(event.accountCount)} 个已连账号`,
        durationMs: event.durationMs,
      });
      next.phase = 'drafting';
      if (next.status === 'running') {
        next.stages = setStage(next.stages, 'drafting', 'active');
      }
      return next;
    }

    case 'round_started': {
      next.round = event.round;
      next.phase = event.round > 1 ? 'repairing' : 'drafting';
      if (state.status !== 'settled') {
        // A new round (including one opened by `continue`/`retry`) always leaves recovery.
        next.status = event.round > 1 ? 'repairing' : 'running';
      }
      if (event.round > 1) {
        next.stages = setStage(state.stages, 'validating', 'active');
      }
      return next;
    }

    case 'reasoning_delta': {
      next.reasoning = state.reasoning + event.text;
      next.reasoningChars = state.reasoningChars + event.text.length;
      if (state.status !== 'paused' && state.status !== 'stopped' && state.status !== 'failed') {
        next.stages = setStage(state.stages, 'drafting', 'active');
      }
      return next;
    }

    case 'content_delta': {
      next.contentChars = state.contentChars + event.chars;
      return next;
    }

    case 'heartbeat': {
      next.heartbeat = {
        elapsedMs: event.elapsedMs,
        contentChars: event.contentChars,
        reasoningChars: event.reasoningChars,
        idleMs: event.idleMs,
      };
      next.contentChars = Math.max(state.contentChars, event.contentChars);
      next.reasoningChars = Math.max(state.reasoningChars, event.reasoningChars);
      return next;
    }

    case 'draft_ready': {
      next.round = event.round;
      next.draftGraph = applyDraftBatch(next.graphId, state.draftGraph, event.mutations);
      next.phase = 'validating';
      next.stages = setStage(state.stages, 'drafting', 'done');
      next.stages = setStage(next.stages, 'validating', 'active');
      if (state.status !== 'settled') {
        next.status = event.round > 1 ? 'repairing' : 'running';
      }
      return next;
    }

    case 'validation': {
      next.validation = {
        round: event.round,
        ok: event.ok,
        conflicts: event.conflicts,
        ...(event.reason === undefined ? {} : { reason: event.reason }),
      };
      next.round = event.round;
      if (event.ok) {
        next.stages = setStage(state.stages, 'validating', 'done');
        if (state.status !== 'settled') next.status = 'running';
      } else {
        next.stages = setStage(state.stages, 'validating', 'active');
        next.status = 'repairing';
      }
      return next;
    }

    case 'repair_round': {
      next.round = event.round;
      next.phase = 'repairing';
      next.repairReason = event.reason;
      next.roundLog = appendRoundLog(state.roundLog, event.round, event.reason);
      next.stages = setStage(state.stages, 'validating', 'active');
      next.status = 'repairing';
      return next;
    }

    case 'applied': {
      next.applied = {
        graphId: event.graphId,
        stepCount: event.stepCount,
        edgeCount: event.edgeCount,
      };
      next.phase = 'finalizing';
      next.stages = setStage(state.stages, 'validating', 'done');
      next.stages = setStage(next.stages, 'finalizing', 'active');
      return next;
    }

    case 'settled': {
      next.status = 'settled';
      next.phase = 'done';
      next.round = event.repairRounds;
      next.stages = completeAllStages(state.stages);
      next.settled = {
        graphId: event.graphId,
        stepCount: event.stepCount,
        edgeCount: event.edgeCount,
        repairRounds: event.repairRounds,
        durationMs: event.durationMs,
      };
      return next;
    }

    case 'paused': {
      next.status = 'paused';
      next.pauseType = event.reasonType;
      next.round = event.round;
      next.repairReason = event.reason;
      return next;
    }

    case 'stopped': {
      next.status = 'stopped';
      next.pauseType = null;
      return next;
    }

    case 'failed': {
      next.status = 'failed';
      next.failed = {
        message: event.message,
        ...(event.code === undefined ? {} : { code: event.code }),
      };
      return next;
    }
  }
}
