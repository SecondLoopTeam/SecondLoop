import { Hono } from 'hono';
import type { StepEditFinalizeApplySummary, StepEditStreamEvent, StepEditTask } from '@secondloop/core';
import { scrubRunText } from '@secondloop/adapters-selfhost';
import {
  STEP_EDIT_ACTIVE_STATUSES,
  STEP_EDIT_TASK_TTL_MS,
  expireCardsForTask,
  findLiveInteractionCardForConversation,
} from '@secondloop/db';
import type { Dependencies } from './deps.js';
import { runStepEditJob } from './step-edit-runner.js';
import { FAILURE_DIAGNOSIS_INSTRUCTION, collectFailureEvidence } from './step-diagnosis.js';
import { latestAppliedSkillEvolutionProposal } from './skill-evolve-guard.js';
import { loadSkillVersionPointer } from './skill-evolve-runtime.js';

/**
 * Issue #146: the truthful linkage a `finalize(applied)` can report. The variant and its
 * `expiredProposalIds`/`cancelledTrialIds`/`unfrozen` linkage are applied at preview time, not at
 * finalize, so those counters are not re-observable here. We therefore return ONLY the version we
 * can verify from the live pointer — never synthesize `[]`/`false`. Omitted when no pointer/active
 * row exists.
 */
async function finalizeApplySummary(
  deps: Dependencies,
  task: Pick<StepEditTask, 'graphId' | 'nodeId'>,
): Promise<StepEditFinalizeApplySummary | undefined> {
  try {
    const pointer = await loadSkillVersionPointer(deps.db, {
      workspaceId: deps.config.workspaceId,
      graphId: task.graphId,
      nodeId: task.nodeId,
    });
    if (pointer === null || pointer.activeVersionId === null) return undefined;
    return { newActiveVersionId: pointer.activeVersionId };
  } catch {
    return undefined;
  }
}

/**
 * The single-step edit REST + SSE surface (Issue #82 WP1).
 *
 * A task is created, runs in the background, and is observed through a replayable event stream —
 * never through the request that created it. `POST /api/step-edit-tasks` returns `202 {taskId}`
 * immediately and never binds `c.req.raw.signal`, so closing the drawer or refreshing the page
 * cannot kill it. The stream subscribes before replaying so no event is lost in the gap.
 */

interface CreateStepEditTaskBody {
  graphId?: unknown;
  nodeId?: unknown;
  instruction?: unknown;
  baseRevision?: unknown;
  /** Issue #83 1B: subtree linkage edit (default false = #82 single node). */
  syncDownstream?: unknown;
  /** Issue #83 1B: auto-apply a clean batch (default false = #82 preview). */
  autoApply?: unknown;
  /** Issue #95: failure-diagnosis entry — carries the failed run id. */
  diagnose?: unknown;
}

/**
 * The statuses `POST /stop` cannot (and must not) change — already permanently settled. Any other
 * status (including `ready`, `paused_repair`, `queued`, `stopping`) is stoppable. `ready` used to be
 * listed here, which made stopping a preview a silent no-op that leaked the `(graph, node)` slot
 * (P1-1).
 */
const UNSTOPPABLE_STATUSES: readonly string[] = ['stopped', 'failed', 'applied', 'abandoned', 'expired'];

/** A lite row for the badge / mini-capsule / refresh-recovery list — no draft payload. */
interface StepEditTaskListView {
  id: string;
  graphId: string;
  nodeId: string;
  status: string;
  round: number;
  baseRevision: number;
  instruction: string;
  /** Issue #83 1B flags, echoed so the drawer can restore the right mode after a refresh. */
  syncDownstream: boolean;
  autoApply: boolean;
  errorCode: string | null;
  /** Issue #95: task origin + failure-diagnosis source run. */
  triggerKind: 'manual' | 'failure_diagnosis';
  sourceRunId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** The full task view (draft + summary) for restoring a preview after a refresh. */
interface StepEditTaskDetailView extends StepEditTaskListView {
  lastValidDraft: unknown;
  /** Issue #83 2A: filename-scoped script patches for the pending preview. */
  lastValidScriptsPatches: unknown;
  prevDraftSummary: unknown;
  /** Issue #95: the live pending card id (direction or skill-diff), so a refresh restores it. */
  interactionCardId?: string | null;
  /**
   * Issue #95 WP6 D1: rebuild an applied skill-fix panel after a drawer remount/refresh from
   * persisted rows (task status + applied card + latest applied proposal), never local state.
   */
  appliedFix?: {
    interactionCardId: string;
    revision?: number;
    proposalId?: string;
    runId?: string;
  } | null;
}

export function createStepEditRoutes(deps: Dependencies): Hono {
  const api = new Hono();

  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    return { identity, response: null };
  };

  /** Postgres unique-violation code, whether drizzle wraps the driver error or not. */
  const isUniqueViolation = (error: unknown): boolean => {
    if (typeof error !== 'object' || error === null) return false;
    const direct = (error as { code?: unknown }).code;
    if (direct === '23505') return true;
    const cause = (error as { cause?: { code?: unknown } }).cause;
    return cause !== undefined && cause !== null && cause.code === '23505';
  };

  /** Load a task enforcing this deployment's workspace boundary. */
  const loadTask = async (id: string): Promise<StepEditTask | null> => {
    const task = await deps.stepEditTasks.load(id);
    if (task === null || task.workspaceId !== deps.config.workspaceId) return null;
    return task;
  };

  /**
   * Issue #83 P2-5: a retry/continue regenerates against the current draft, so point the task's
   * CAS baseline at the latest revision now. Otherwise the model would run a full round and only
   * then hit a needless 409 on the stale baseRevision. Returns the (possibly updated) task.
   */
  const refreshClaimBaseRevision = async (claimed: StepEditTask): Promise<StepEditTask | null> => {
    const draft = await deps.workbench.load(deps.config.workspaceId, claimed.graphId).catch(() => null);
    if (draft === null || draft.revision === claimed.baseRevision) return claimed;
    // R3-P2-1: guarded by the claimed status. A concurrent `/stop` or `/finalize(discard)` that
    // moved the row while we loaded the draft must win — never resurrect a terminal task just to
    // update its CAS baseline.
    const updated = await deps.stepEditTasks.updateStatusIf(claimed.id, claimed.status, [claimed.status], {
      baseRevision: draft.revision,
    });
    if (!updated) return null;
    return { ...claimed, baseRevision: draft.revision };
  };

  const toList = (task: StepEditTask): StepEditTaskListView => ({
    id: task.id,
    graphId: task.graphId,
    nodeId: task.nodeId,
    status: task.status,
    round: task.round,
    baseRevision: task.baseRevision,
    // Scrub on read: the instruction is user text and must never carry a registered plaintext.
    instruction: scrubRunText(task.id, task.instruction),
    syncDownstream: task.syncDownstream,
    autoApply: task.autoApply,
    errorCode: task.errorCode,
    triggerKind: task.triggerKind ?? 'manual',
    sourceRunId: task.sourceRunId ?? null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  });

  const toDetail = (task: StepEditTask): StepEditTaskDetailView => ({
    ...toList(task),
    lastValidDraft: task.lastValidDraft,
    lastValidScriptsPatches: task.lastValidScriptsPatches,
    prevDraftSummary: task.prevDraftSummary,
  });

  api.post('/step-edit-tasks', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json().catch(() => ({}))) as CreateStepEditTaskBody;
    const graphId = typeof body.graphId === 'string' ? body.graphId.trim() : '';
    const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : '';
    const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
    const inputBaseRevision =
      typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
        ? body.baseRevision
        : Number.NaN;
    const syncDownstream = body.syncDownstream === true;
    const autoApply = body.autoApply === true;
    if (graphId === '' || nodeId === '') return c.json({ error: 'graphId and nodeId required' }, 400);
    if (body.syncDownstream !== undefined && typeof body.syncDownstream !== 'boolean') {
      return c.json({ error: 'syncDownstream must be a boolean' }, 400);
    }
    if (body.autoApply !== undefined && typeof body.autoApply !== 'boolean') {
      return c.json({ error: 'autoApply must be a boolean' }, 400);
    }

    // Issue #95: parse the optional failure-diagnosis directive. A diagnosis task needs no user
    // instruction (the server supplies the fixed Chinese one) but requires a failed-run id.
    const diagnoseRaw = body.diagnose;
    const isDiagnose = diagnoseRaw !== undefined && diagnoseRaw !== null;
    let diagnoseRunId = '';
    if (isDiagnose) {
      if (typeof diagnoseRaw !== 'object' || Array.isArray(diagnoseRaw)) {
        return c.json({ error: 'diagnose must be an object' }, 400);
      }
      const rawRunId = (diagnoseRaw as { runId?: unknown }).runId;
      if (typeof rawRunId !== 'string' || rawRunId.trim() === '') {
        return c.json({ error: 'diagnose.runId required' }, 400);
      }
      diagnoseRunId = rawRunId.trim();
    }
    if (!isDiagnose && instruction === '') return c.json({ error: 'instruction required' }, 400);
    if (!isDiagnose && !Number.isInteger(inputBaseRevision)) {
      return c.json({ error: 'baseRevision required' }, 400);
    }

    let effectiveInstruction = instruction;
    let effectiveBaseRevision = inputBaseRevision;
    let triggerKind: 'manual' | 'failure_diagnosis' = 'manual';
    let sourceRunId: string | undefined;
    let sourceAttempt: number | undefined;

    if (isDiagnose) {
      const workspaceId = deps.config.workspaceId;
      const draft = await deps.workbench.load(workspaceId, graphId).catch(() => null);
      if (draft === null) return c.json({ error: 'node_not_found', message: '当前工作流草稿不存在' }, 404);
      const node = draft.graph.nodes.find((candidate) => candidate.id === nodeId);
      if (node === undefined) return c.json({ error: 'node_not_found' }, 404);
      if (node.nodeType !== 'step' || node.kind !== 'skill') {
        return c.json(
          { error: 'step_kind_not_diagnosable', message: '仅技能步骤支持按报错诊断修复' },
          422,
        );
      }
      const evidence = await collectFailureEvidence(deps, {
        workspaceId,
        graphId,
        nodeId,
        runId: diagnoseRunId,
      }).catch(() => null);
      if (evidence === null) return c.json({ error: 'run_not_found' }, 404);
      if (evidence.failureClass === 'external') {
        return c.json(
          {
            error: 'external_failure_not_diagnosable',
            message: '这是模型/网络/容器等外部故障，通常不需要修改技能，请先重试该步骤',
          },
          422,
        );
      }
      triggerKind = 'failure_diagnosis';
      sourceRunId = diagnoseRunId;
      sourceAttempt = evidence.attempt ?? undefined;
      effectiveInstruction = FAILURE_DIAGNOSIS_INSTRUCTION;
      if (!Number.isInteger(effectiveBaseRevision)) effectiveBaseRevision = draft.revision;
    }

    // Idempotent focus: one active task per (graph, node). A `failure_diagnosis` request focuses an
    // existing diagnosis task, but a *manual* try-again/re-edit task must not be silently reused as
    // if it were a diagnosis (P2-9) — tell the operator to finish or stop it first.
    const existing = await deps.stepEditTasks.loadActiveByNode(
      deps.config.workspaceId,
      graphId,
      nodeId,
    );
    if (existing !== null) {
      if (isDiagnose && existing.triggerKind !== 'failure_diagnosis') {
        return c.json(
          {
            error: 'node_busy',
            message: '该步骤已有进行中的修改任务，请先完成或停止后再按报错诊断',
            taskId: existing.id,
          },
          409,
        );
      }
      return c.json({ taskId: existing.id, status: existing.status }, 202);
    }

    let task: StepEditTask;
    try {
      task = await deps.stepEditTasks.create({
        workspaceId: deps.config.workspaceId,
        graphId,
        nodeId,
        instruction: effectiveInstruction,
        baseRevision: effectiveBaseRevision,
        syncDownstream,
        autoApply,
        ...(triggerKind === 'manual' ? {} : { triggerKind }),
        ...(sourceRunId === undefined ? {} : { sourceRunId }),
        ...(sourceAttempt === undefined ? {} : { sourceAttempt }),
      });
    } catch (error: unknown) {
      // A concurrent create won the partial-unique-index race: focus its task instead of erroring.
      if (isUniqueViolation(error)) {
        const racer = await deps.stepEditTasks.loadActiveByNode(
          deps.config.workspaceId,
          graphId,
          nodeId,
        );
        if (racer !== null) return c.json({ taskId: racer.id, status: racer.status }, 202);
      }
      throw error;
    }

    // Kick the run in the background and return at once. Deliberately NOT tied to
    // `c.req.raw.signal`: a refresh aborts that signal, killing a request-independent task.
    void runStepEditJob({ task, deps }).catch((error: unknown) => {
      console.error('[step-edit] runner crashed', {
        taskId: task.id,
        error: error instanceof Error ? error.message : String(error),
      });
    });

    return c.json({ taskId: task.id }, 202);
  });

  api.get('/step-edit-tasks', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const graphId = (c.req.query('graphId') ?? '').trim();
    if (graphId === '') return c.json({ error: 'graphId required' }, 400);
    const includeAppliedRaw = (c.req.query('includeApplied') ?? '').trim();
    const includeApplied = includeAppliedRaw === '1' || includeAppliedRaw === 'true';
    const tasks = await deps.stepEditTasks.listActiveByGraph(
      deps.config.workspaceId,
      graphId,
      includeApplied ? { includeApplied: true } : undefined,
    );
    return c.json(tasks.map(toList));
  });

  api.get('/step-edit-tasks/:id', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const task = await loadTask(c.req.param('id'));
    if (task === null) return c.json({ error: 'not found' }, 404);
    // Issue #95: surface the live pending card id so a refreshed drawer can re-open it.
    // P0-3 (WP6 D3): the card row carries the step's `node_id`; passing it is required or the
    // COALESCE comparison in the DB helper always misses and `interactionCardId` is null.
    const card = await findLiveInteractionCardForConversation(
      deps.db,
      deps.config.workspaceId,
      task.graphId,
      'step_edit',
      task.id,
      task.nodeId,
    ).catch(() => null);
    // Issue #95 WP6 D1: rebuild the applied fix panel from persisted rows after a remount.
    let appliedFix: StepEditTaskDetailView['appliedFix'] = null;
    if (task.status === 'applied') {
      const cards =
        (await deps.interactionCards
          ?.list({
            workspaceId: deps.config.workspaceId,
            taskId: task.id,
            status: 'all',
          })
          .catch(() => [])) ?? [];
      const appliedCard =
        cards.find((entry) => entry.kind === 'skill_diff_confirm' && entry.status === 'applied') ??
        cards.find((entry) => entry.status === 'applied') ??
        null;
      const appliedProposal = await latestAppliedSkillEvolutionProposal(
        deps,
        deps.config.workspaceId,
        task.graphId,
        task.nodeId,
      ).catch(() => null);
      const proposalMatches =
        appliedCard !== null &&
        (appliedCard.proposalId === null ||
          (appliedProposal !== null && appliedProposal.id === appliedCard.proposalId));
      if (appliedCard !== null && proposalMatches) {
        const revision = appliedCard.appliedRevision ?? (appliedProposal === null ? null : appliedProposal.preChangeRevision + 1);
        appliedFix = {
          interactionCardId: appliedCard.id,
          ...(revision === null ? {} : { revision }),
          ...(appliedProposal === null ? {} : { proposalId: appliedProposal.id }),
          ...(appliedCard.rerunId === null ? {} : { runId: appliedCard.rerunId }),
        };
      }
    }
    return c.json({
      ...toDetail(task),
      interactionCardId: card === null ? null : card.id,
      appliedFix,
    });
  });

  api.get('/step-edit-tasks/:id/stream', async (c) => {
    // `EventSource` cannot set an Authorization header, so the operator token arrives as a query
    // parameter (same convention as `/runs/:runId/stream` and `/build-jobs/:id/stream`).
    const token = c.req.query('token') ?? '';
    if (token === '') return c.json({ error: 'unauthorized' }, 401);
    const identity = await deps.auth.verifyRequest(
      new Request(c.req.url, { headers: { authorization: `Bearer ${token}` } }),
    );
    if (identity === null) return c.json({ error: 'unauthorized' }, 401);

    const task = await loadTask(c.req.param('id'));
    if (task === null) return c.json({ error: 'not found' }, 404);

    const afterSeq = Number(c.req.query('afterSeq') ?? '0');
    const fromSeq = Number.isFinite(afterSeq) ? afterSeq : 0;

    const encoder = new TextEncoder();
    const buffered: StepEditStreamEvent[] = [];
    let live = false;
    let liveWriter: ((event: StepEditStreamEvent) => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    // Subscribe BEFORE awaiting the replay so events emitted during the replay query are buffered
    // and flushed after the backlog using their seq to dedupe.
    const unsubscribe = deps.stepEditEvents.subscribe(task.id, (event) => {
      if (live) liveWriter?.(event);
      else buffered.push(event);
    });

    let backlog: StepEditStreamEvent[];
    try {
      backlog = await deps.stepEditEvents.replayAfterSeq(task.id, fromSeq);
    } catch (error) {
      unsubscribe();
      throw error;
    }

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (event: unknown): void => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          } catch {
            // The client went away between frames; `cancel` handles cleanup.
          }
        };
        let maxSeq = fromSeq;
        for (const event of backlog) {
          write(event);
          if (event.seq > maxSeq) maxSeq = event.seq;
        }
        buffered.sort((a, b) => a.seq - b.seq);
        for (const event of buffered) {
          if (event.seq > maxSeq) {
            write(event);
            maxSeq = event.seq;
          }
        }
        buffered.length = 0;
        liveWriter = write;
        live = true;

        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': keep-alive\n\n'));
          } catch {
            // Ignore: the stream is already closing.
          }
        }, 15_000);
      },
      cancel() {
        unsubscribe();
        if (heartbeat !== null) clearInterval(heartbeat);
      },
    });

    return new Response(body, {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      },
    });
  });

  api.post('/step-edit-tasks/:id/stop', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const task = await loadTask(c.req.param('id'));
    if (task === null) return c.json({ error: 'not found' }, 404);

    // Already permanently settled: report the REAL status instead of lying `stopped` (P1-1).
    if (UNSTOPPABLE_STATUSES.includes(task.status)) {
      return c.json({ ok: true, status: task.status });
    }

    // Abort the live upstream call (if any); the runner turns that into a `stopped` event.
    await deps.stepEditTasks.requestStop(task.id);
    // P2-2: a stop prevents the pending interaction card from ever being answered again — expire it
    // so a refreshed drawer's `GET /:id` no longer surfaces a dead `interactionCardId`.
    await expireCardsForTask(deps.db, task.id, Date.now()).catch(() => undefined);

    if (deps.stepEditTasks.hasActiveController(task.id)) {
      // A live runner owns the terminal transition, so we only move it to `stopping` from an
      // in-flight state. If it already settled between the check and this write, the conditional
      // update is a no-op and we return the real status rather than resurrecting it (P0-2).
      const moved = await deps.stepEditTasks.updateStatusIf(task.id, 'stopping', ['queued', 'running']);
      const current = moved ? null : await deps.stepEditTasks.load(task.id);
      return c.json({ ok: true, status: moved ? 'stopping' : (current?.status ?? task.status) });
    }

    // No live runner (a `ready` preview, a `paused_repair`, or a queued task whose runner never
    // started): settle it directly and release the single-active slot. Conditional so an already
    // terminal row is never rewritten.
    const settled = await deps.stepEditTasks.updateStatusIf(
      task.id,
      'stopped',
      STEP_EDIT_ACTIVE_STATUSES,
      { expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS },
    );
    if (settled) {
      await deps.stepEditEvents
        .append(task.id, { kind: 'stopped', phase: 'stopped', payload: {} })
        .catch(() => undefined);
      return c.json({ ok: true, status: 'stopped' });
    }
    const current = await deps.stepEditTasks.load(task.id);
    return c.json({ ok: true, status: current?.status ?? task.status });
  });

  api.post('/step-edit-tasks/:id/continue', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const task = await loadTask(c.req.param('id'));
    if (task === null) return c.json({ error: 'not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as { instruction?: unknown };
    const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
    // A `paused_repair` task may be resumed with no new instruction (just "try to repair again")
    // using the recorded pause reason as the initial repair hint; a `ready` continue still needs
    // the next round's instruction (P1-2).
    const wasPaused = task.status === 'paused_repair';
    if (instruction === '' && !wasPaused) return c.json({ error: 'instruction required' }, 400);

    // Atomic claim: two concurrent continues cannot both start a runner. For a `ready` continue the
    // claim APPENDS the new instruction to the persisted one so the first round's request survives;
    // for a paused resume with no new instruction it keeps the existing accumulated instruction.
    const claimed = await deps.stepEditTasks.claimForContinue(
      task.id,
      instruction === '' ? undefined : instruction,
    );
    if (claimed === null) {
      const current = await deps.stepEditTasks.load(task.id);
      if (
        current !== null &&
        (current.status === 'running' || current.status === 'queued' || current.status === 'stopping')
      ) {
        return c.json({ error: '任务正在进行中' }, 409);
      }
      return c.json({ error: '仅可继续已就绪或已暂停的修改任务' }, 400);
    }

    const claimedWithRevision = await refreshClaimBaseRevision(claimed);
    if (claimedWithRevision === null) {
      return c.json({ error: '任务状态已变化，请刷新后重试' }, 409);
    }
    // On a paused resume, seed the first round's repair hint from the recorded pause reason.
    const initialRepair = wasPaused ? (task.prevDraftSummary?.summary ?? task.instruction) : undefined;
    void runStepEditJob({
      task: claimedWithRevision,
      deps,
      ...(initialRepair === undefined || initialRepair === '' ? {} : { initialRepair }),
    }).catch(() => undefined);
    return c.json({ taskId: claimedWithRevision.id }, 202);
  });

  api.post('/step-edit-tasks/:id/retry', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const task = await loadTask(c.req.param('id'));
    if (task === null) return c.json({ error: 'not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as { instruction?: unknown };
    const instruction =
      typeof body.instruction === 'string' && body.instruction.trim() !== ''
        ? body.instruction.trim()
        : undefined;

    // Atomic claim: retry resets round 0 with a cleared draft so a stale graph cannot bias the
    // model; a concurrent retry cannot start a second runner. If another task already occupies
    // this (graph, node) active slot the partial unique index throws 23505 — surface it as a 409
    // with the live task id instead of an uncaught 500 (P1-3).
    let claimed: StepEditTask | null;
    try {
      claimed = await deps.stepEditTasks.claimForRetry(task.id, instruction);
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        const active = await deps.stepEditTasks.loadActiveByNode(
          deps.config.workspaceId,
          task.graphId,
          task.nodeId,
        );
        return c.json(
          { error: '该步骤已有进行中的修改任务，无法重试', ...(active === null ? {} : { taskId: active.id }) },
          409,
        );
      }
      throw error;
    }
    if (claimed === null) {
      const current = await deps.stepEditTasks.load(task.id);
      if (
        current !== null &&
        (current.status === 'running' || current.status === 'queued' || current.status === 'stopping')
      ) {
        return c.json({ error: '任务正在进行中，无法重试' }, 409);
      }
      return c.json({ error: '当前任务状态不可重试' }, 400);
    }

    const claimedWithRevision = await refreshClaimBaseRevision(claimed);
    if (claimedWithRevision === null) {
      return c.json({ error: '任务状态已变化，请刷新后重试' }, 409);
    }
    void runStepEditJob({ task: claimedWithRevision, deps }).catch(() => undefined);
    return c.json({ taskId: claimedWithRevision.id }, 202);
  });

  api.post('/step-edit-tasks/:id/finalize', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const task = await loadTask(c.req.param('id'));
    if (task === null) return c.json({ error: 'not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as { outcome?: unknown };
    if (body.outcome !== 'applied' && body.outcome !== 'discard') {
      return c.json({ error: "outcome must be 'applied' or 'discard'" }, 400);
    }

    // `applied` / `abandoned` are BOTH outside the partial-unique-index statuses, so either one
    // releases the (graph, node) active slot — a refresh can no longer resurrect the old preview.
    if (body.outcome === 'applied') {
      // Issue #146: `applied` finalize is homomorphic idempotent. A repeat on an already-applied
      // task returns 200 with the current settled state instead of a 409 conflict, so a retried
      // request (lost response / double click) never surfaces a false error.
      if (task.status === 'applied') {
        const summary = await finalizeApplySummary(deps, task);
        return c.json({
          ok: true,
          status: 'applied',
          alreadyApplied: true,
          ...(summary === undefined ? {} : { applySummary: summary }),
        });
      }
      // Only a `ready` preview may be applied; a concurrent stop/discard/resume must not be
      // overwritten. Conditional so a terminal row is never resurrected (P0-3).
      const applied = await deps.stepEditTasks.updateStatusIf(task.id, 'applied', ['ready'], {
        expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS,
      });
      if (!applied) {
        const current = await deps.stepEditTasks.load(task.id);
        // A concurrent finalize that won the race also settles `applied`; treat it as the same
        // idempotent success rather than a conflict.
        if (current?.status === 'applied') {
          const summary = await finalizeApplySummary(deps, task);
          return c.json({
            ok: true,
            status: 'applied',
            alreadyApplied: true,
            ...(summary === undefined ? {} : { applySummary: summary }),
          });
        }
        return c.json({ error: '仅可从已就绪的预览应用', status: current?.status ?? task.status }, 409);
      }
      await deps.stepEditEvents
        .append(task.id, { kind: 'settled', phase: 'ready', payload: { reason: 'applied' } })
        .catch(() => undefined);
      await expireCardsForTask(deps.db, task.id, Date.now()).catch(() => undefined);
      const summary = await finalizeApplySummary(deps, task);
      return c.json({
        ok: true,
        status: 'applied',
        ...(summary === undefined ? {} : { applySummary: summary }),
      });
    }

    // `discard` MUST abort any in-flight run first, otherwise the runner keeps streaming and its
    // late callbacks would resurrect the abandoned task or collide with the unique index (P0-3).
    await deps.stepEditTasks.requestStop(task.id);
    await deps.stepEditTasks.updateStatusIf(task.id, 'abandoned', STEP_EDIT_ACTIVE_STATUSES, {
      expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS,
    });
    await expireCardsForTask(deps.db, task.id, Date.now()).catch(() => undefined);
    return c.json({ ok: true, status: 'abandoned' });
  });

  return api;
}
