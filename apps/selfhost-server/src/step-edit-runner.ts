import type {
  BuildPhase,
  GraphIR,
  GraphMutation,
  StepEditEventKind,
  StepEditPhase,
  StepEditTask,
} from '@secondloop/core';
import { scrubRunText, scrubRunValue } from '@secondloop/adapters-selfhost';
import { STEP_EDIT_TASK_TTL_MS } from '@secondloop/db';
import { humanizeAgentError } from './agent-chat.js';
import { loadAgentModelContext, runBuildAgent } from './agent.js';
import { listSkillCatalog } from './skills.js';
import {
  loadEnvironmentAndAccountSummaries,
  readBrowserProfiles,
} from './workbench-routes.js';
import type { Dependencies } from './deps.js';

/**
 * The single-step edit runner (Issue #82 WP1).
 *
 * A request-independent background task, aligned with {@link runBuildJob} (#35): once
 * `POST /api/step-edit-tasks` kicks it, the request has already returned, so a drawer close or a
 * browser refresh cannot orphan it. It loads the current draft, runs the SAME pausable
 * {@link runBuildAgent} at `node` scope (so the whole `stripAgentModelSlots` /
 * `resolveAgentModelMutations` / `enforceStepProvenance` protection chain already applies inside
 * the loop), maps every real callback to a persisted event, and NEVER writes `workflows` /
 * `workbench_drafts` — at `ready` it only publishes the cleaned proposal for the operator to
 * preview and apply (through the agent-origin gate in `mutateDraft`).
 */

const TERMINAL_STATUSES = ['ready', 'stopped', 'failed', 'applied', 'abandoned', 'expired'];

/** Active statuses a runner may settle a stop from (never overwrite a terminal row — P0-3). */
const RUNNING_STATUSES = ['queued', 'running', 'paused_repair', 'stopping'] as const;

export interface RunStepEditJobParams {
  task: StepEditTask;
  deps: Dependencies;
  /** Caller-owned cancellation (tests may force-abort); the runner also owns its own controller. */
  signal?: AbortSignal;
  /**
   * Seed the first round's repair hint (P1-2). Set when resuming a `paused_repair` task so the model
   * is asked to fix the recorded failure instead of starting blind.
   */
  initialRepair?: string;
}

/** The number of nodes directly connected to `nodeId` (either direction) — the "相邻节点" count. */
function neighborCount(graph: GraphIR, nodeId: string): number {
  const neighbors = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.source === nodeId) neighbors.add(edge.target);
    else if (edge.target === nodeId) neighbors.add(edge.source);
  }
  return neighbors.size;
}

/** Map a build-agent stage phase onto the step-edit phase vocabulary (`done` → `ready`). */
function phaseForStage(phase: BuildPhase): StepEditPhase {
  return phase === 'done' ? 'ready' : phase;
}

/**
 * Run one single-step edit task to a terminal state.
 *
 * Every event/status write is guarded against an operator stop that landed while the model was
 * finishing, so a late callback can never resurrect a stopped task. Terminal states expire after
 * 24h (`STEP_EDIT_TASK_TTL_MS`); `paused_repair` and `ready` keep NO TTL (recoverable).
 */
export async function runStepEditJob(params: RunStepEditJobParams): Promise<void> {
  const { deps } = params;
  const taskId = params.task.id;

  // Atomic re-entry guard: a second runner for the same task (a double continue/retry) must not
  // overwrite this run's AbortController. The store claims the task before kicking us.
  if (deps.stepEditTasks.hasActiveController(taskId)) return;

  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort(params.signal?.reason);
  if (params.signal !== undefined) {
    if (params.signal.aborted) controller.abort(params.signal.reason);
    else params.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  deps.stepEditTasks.registerAbortController(taskId, controller);

  const task = await deps.stepEditTasks.load(taskId);
  if (task === null || TERMINAL_STATUSES.includes(task.status)) {
    deps.stepEditTasks.releaseAbortController(taskId, controller);
    return;
  }

  const aborted = (): boolean =>
    controller.signal.aborted || deps.stepEditTasks.wasStopRequested(taskId);

  const emit = async (
    kind: StepEditEventKind,
    phase: StepEditPhase,
    payload: unknown,
  ): Promise<number> => {
    // Late streaming events after a stop are dropped; the explicit `stopped` terminal event is
    // the only thing that still goes out (published on the stop path directly).
    if (aborted() && kind !== 'stopped') return 0;
    return deps.stepEditEvents.append(taskId, { kind, phase, payload });
  };

  const failTask = async (code: string, message: string): Promise<void> => {
    // Never let a late failure overwrite a task the operator already applied / abandoned / stopped.
    const settled = await deps.stepEditTasks.updateStatusIfActive(taskId, 'failed', {
      round: task.round,
      errorCode: code,
      expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS,
    });
    if (!settled) return;
    await emit('failed', 'failed', { code, message: scrubRunText(taskId, message) }).catch(
      () => undefined,
    );
  };

  // Settle a stopped task exactly once: publish the terminal `stopped` and mark it stopped with a
  // TTL. Used by the early-abort path (a stop that lands before the first round) and by the
  // post-run / catch abort paths, so no abort leaves a task stuck `queued`/`running`.
  const finalizeStopped = async (): Promise<void> => {
    // Guarded: a concurrent `finalize(discard)` may already have set `abandoned`, or the operator
    // may already have stopped it — do not overwrite a terminal row (P0-3).
    const settled = await deps.stepEditTasks.updateStatusIf(taskId, 'stopped', RUNNING_STATUSES, {
      round: task.round,
      errorCode: null,
      expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS,
    });
    if (!settled) return;
    await emit('stopped', 'stopped', {}).catch(() => undefined);
  };

  let contentChars = 0;
  let reasoningChars = 0;
  let lastActivityAt = Date.now();
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const startedAt = Date.now();
  // P2-2: content deltas are accumulated and flushed at most every ~200ms (mirroring
  // build-runner) instead of one INSERT per token. Heartbeat counters stay exact.
  let pendingContentChars = 0;
  let lastContentEmitAt = Date.now();
  const flushContentDelta = async (): Promise<void> => {
    if (pendingContentChars <= 0) return;
    const chars = pendingContentChars;
    pendingContentChars = 0;
    lastContentEmitAt = Date.now();
    if (aborted()) return;
    await emit('content_delta', 'drafting', { chars });
  };

  try {
    if (aborted()) {
      await finalizeStopped();
      return;
    }

    const draft = await deps.workbench.load(deps.config.workspaceId, task.graphId);
    if (draft === null) {
      await failTask('draft_missing', '当前工作流草稿不存在，请重新打开工作流后再试。');
      return;
    }
    const targetNode = draft.graph.nodes.find((node) => node.id === task.nodeId);
    if (targetNode === undefined) {
      await failTask('node_missing', '这条工作流里已找不到要修改的步骤，可能已被删除。');
      return;
    }

    await deps.stepEditTasks.updateStatusIfActive(taskId, 'running', {
      errorCode: null,
      expiresAt: null,
    });

    // --- Phase 1: read context + available capabilities (honest counts) ---
    await emit('stage', 'loading_capabilities', { status: 'started' });
    const capStart = Date.now();
    const [catalog, profiles, envAccount, agentModels] = await Promise.all([
      listSkillCatalog(deps.config.skillsRoot),
      readBrowserProfiles(deps),
      loadEnvironmentAndAccountSummaries(deps),
      loadAgentModelContext(deps.catalog),
    ]);
    const { skills, provenanceSkills } = catalog;
    const capDuration = Date.now() - capStart;
    await emit('ability_loaded', 'loading_capabilities', {
      stepCount: 1,
      neighborCount: neighborCount(draft.graph, task.nodeId),
      skillCount: skills.length,
      accountCount: profiles.length,
      durationMs: capDuration,
    });
    await emit('stage', 'loading_capabilities', { status: 'done', durationMs: capDuration });

    // --- Heartbeat: 2s real-activity pulse, never a fake percentage/ETA ---
    heartbeat = setInterval(() => {
      if (aborted()) return;
      void deps.stepEditEvents
        .append(taskId, {
          kind: 'heartbeat',
          phase: 'drafting',
          payload: {
            elapsedMs: Date.now() - startedAt,
            contentChars,
            reasoningChars,
            idleMs: Date.now() - lastActivityAt,
          },
        })
        .catch(() => undefined);
    }, 2000);
    if (typeof heartbeat === 'object' && heartbeat !== null && 'unref' in heartbeat) {
      (heartbeat as { unref?: () => void }).unref?.();
    }

    const initialRound = task.round + 1;
    const initialRepair = params.initialRepair;
    // On a paused resume the stored summary is the pause reason (fed via `initialRepair`), so do
    // not also inject it as the "previous draft summary" — otherwise the model anchors on the error.
    const previousDraftSummary = initialRepair === undefined ? task.prevDraftSummary?.summary : undefined;
    let latestDraftMutations: GraphMutation[] = [];

    const result = await runBuildAgent({
      llmGateway: deps.llmGateway,
      config: deps.config,
      graph: draft.graph,
      blackboard: draft.blackboard,
      skills,
      provenanceSkills,
      instruction: task.instruction,
      scope: { kind: 'node', nodeId: task.nodeId, mode: 'design' },
      browserProfiles: profiles,
      ...(envAccount.environment === undefined ? {} : { environment: envAccount.environment }),
      ...(envAccount.accounts === undefined ? {} : { accounts: envAccount.accounts }),
      modelContext: agentModels,
      signal: controller.signal,
      initialRound,
      // Issue #82 P1-5: the single-step runner enforces the same `allowMeta: false` the apply path
      // (`mutateDraft`) does, so a proposal that merely mentions authoring never diverges from apply.
      allowMeta: false,
      ...(initialRepair === undefined || initialRepair === ''
        ? {}
        : { initialRepair: scrubRunText(taskId, initialRepair) }),
      ...(previousDraftSummary === undefined || previousDraftSummary === ''
        ? {}
        : { previousDraftSummary: scrubRunText(taskId, previousDraftSummary) }),
      onRoundStarted: async (round) => {
        if (aborted()) return;
        await deps.stepEditTasks.updateStatusIfActive(taskId, 'running', { round });
        await emit('round_started', 'drafting', { round });
      },
      onStage: async (phase, status, detail, durationMs) => {
        if (aborted()) return;
        await emit('stage', phaseForStage(phase), {
          status,
          ...(detail === undefined ? {} : { detail: scrubRunText(taskId, detail) }),
          ...(durationMs === undefined ? {} : { durationMs }),
        });
      },
      onReasoning: async (text) => {
        if (aborted()) return;
        reasoningChars += text.length;
        lastActivityAt = Date.now();
        await emit('reasoning_delta', 'drafting', { text: scrubRunText(taskId, text) });
      },
      onDelta: async (chars) => {
        if (aborted()) return;
        contentChars += chars;
        pendingContentChars += chars;
        lastActivityAt = Date.now();
        if (Date.now() - lastContentEmitAt >= 200) await flushContentDelta();
      },
      onDraft: async (mutations, round) => {
        if (aborted()) return;
        // Keep the (already model-slot-cleaned + provenance-gated) batch; the terminal
        // `draft_ready` publishes it once validation has actually passed.
        latestDraftMutations = mutations;
        void round;
      },
      onValidation: async (round, ok, conflicts, reason) => {
        if (aborted()) return;
        await flushContentDelta();
        await emit('validation', 'validating', {
          ok,
          issues: conflicts.map((conflict) => scrubRunText(taskId, conflict)),
          ...(reason === undefined ? {} : { reason: scrubRunText(taskId, reason) }),
          round,
        });
      },
      onRepairRound: async (round, reason) => {
        if (aborted()) return;
        await emit('repair_round', 'repairing', { round, reason: scrubRunText(taskId, reason) });
      },
      onModelNotice: async (notice) => {
        if (aborted()) return;
        await emit('model_notice', 'drafting', { message: scrubRunText(taskId, notice) });
      },
    });

    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    // Flush any residual content received after the last throttled tick (P2-2).
    await flushContentDelta();

    // --- Terminal handling ---
    if (aborted()) {
      await finalizeStopped();
      return;
    }

    if (result.status === 'completed') {
      const mutations = result.finalMutations ?? latestDraftMutations;
      const summary = result.summary ?? '';
      await finishReady(deps, taskId, {
        mutations,
        summary,
        round: result.rounds,
        instruction: task.instruction,
      });
      return;
    }

    // An empty "no change" reply is a valid, gentle outcome — not a failure. The model answered
    // "nothing to change"; the UI shows a soft info card and keeps the operator's input.
    if (result.status === 'failed' && result.failureKind === 'no_mutations') {
      await finishReady(deps, taskId, {
        mutations: [],
        summary: result.summary ?? '当前步骤已满足要求，无需修改。',
        round: result.rounds,
        instruction: task.instruction,
      });
      return;
    }

    if (result.status === 'paused_duplicate' || result.status === 'paused_max_rounds') {
      const reasonType = result.status === 'paused_duplicate' ? 'duplicate' : 'max_rounds';
      const reason =
        result.failureReason ??
        (reasonType === 'duplicate'
          ? '检测到相邻轮次重复的修复方案，已暂停以免空耗轮次；可继续尝试修复或调整需求后重试。'
          : '连续多轮自动修复仍未通过校验，已暂停；可继续尝试修复或调整需求后重试。');
      // P1-5: only ever persist the ALREADY-GATED draft (`latestDraftMutations`, set from
      // `onDraft` after `enforceStepProvenance` + `resolveAgentModelMutations`).
      // `result.finalMutations` on a duplicate pause is the raw `sanitized` batch that never went
      // through those gates, so writing it would poison `last_valid_draft`.
      const pausedDraft = scrubRunValue(taskId, latestDraftMutations) as GraphMutation[];
      // Guarded: do not resurrect a task a concurrent stop/discard already settled (P0-3).
      const paused = await deps.stepEditTasks.updateStatusIfActive(taskId, 'paused_repair', {
        round: result.rounds,
        lastValidDraft: pausedDraft,
        prevDraftSummary: {
          round: result.rounds,
          summary: scrubRunText(taskId, reason),
          instruction: task.instruction,
        },
        errorCode: null,
        expiresAt: null,
      });
      if (!paused) return;
      await emit('paused', 'paused_repair', {
        round: result.rounds,
        reasonType,
        reason: scrubRunText(taskId, reason),
      });
      return;
    }

    // result.status === 'failed' — a controlled Chinese reason from the agent.
    const message = result.failureReason ?? '修改失败，请调整需求后重试。';
    await failTask(result.failureKind ?? 'failed', message);
  } catch (error: unknown) {
    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    if (controller.signal.aborted) {
      const current = await deps.stepEditTasks.load(taskId).catch(() => null);
      const abandoned = current !== null && current.status === 'abandoned';
      if (!abandoned) await finalizeStopped();
      return;
    }
    const failureMessage = humanizeAgentError(error);
    await failTask('failed', failureMessage).catch(() => undefined);
  } finally {
    if (heartbeat !== null) clearInterval(heartbeat);
    if (params.signal !== undefined) params.signal.removeEventListener('abort', onExternalAbort);
    deps.stepEditTasks.releaseAbortController(taskId, controller);
  }
}

/**
 * Persist a successful cycle: publish the terminal `draft_ready`, store the (scrubbed) draft +
 * summary for the preview / continue, and mark the task `ready`. The task never writes the draft.
 */
async function finishReady(
  deps: Dependencies,
  taskId: string,
  outcome: {
    mutations: GraphMutation[];
    summary: string;
    round: number;
    instruction: string;
  },
): Promise<void> {
  // A `finalize`/stop that landed while the model was finishing must win: never resurrect a
  // preview for a task the operator already applied / abandoned / stopped. The guarded update is
  // the atomic form of that check (P0-3).
  const current = await deps.stepEditTasks.load(taskId).catch(() => null);
  if (
    current === null ||
    ['applied', 'abandoned', 'expired', 'stopped', 'failed'].includes(current.status)
  ) {
    return;
  }
  const safeMutations = scrubRunValue(taskId, outcome.mutations) as GraphMutation[];
  const summary = scrubRunText(taskId, outcome.summary);
  const ready = await deps.stepEditTasks.updateStatusIfActive(taskId, 'ready', {
    round: outcome.round,
    lastValidDraft: safeMutations,
    prevDraftSummary: { round: outcome.round, summary, instruction: outcome.instruction },
    errorCode: null,
    // `ready` keeps NO TTL: it is a recoverable pending preview (refresh must resurrect it).
    expiresAt: null,
  });
  if (!ready) return;
  await deps.stepEditEvents.append(taskId, {
    kind: 'draft_ready',
    phase: 'ready',
    payload: { mutations: safeMutations, summary },
  });
}
