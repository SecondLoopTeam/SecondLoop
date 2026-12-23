import { Hono } from 'hono';
import type { StepEditStreamEvent, StepEditTask } from '@secondloop/core';
import { scrubRunText } from '@secondloop/adapters-selfhost';
import { STEP_EDIT_TASK_TTL_MS } from '@secondloop/db';
import type { Dependencies } from './deps.js';
import { runStepEditJob } from './step-edit-runner.js';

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
}

const TERMINAL_STATUSES = ['ready', 'stopped', 'failed', 'applied', 'abandoned', 'expired'];

/** A lite row for the badge / mini-capsule / refresh-recovery list — no draft payload. */
interface StepEditTaskListView {
  id: string;
  graphId: string;
  nodeId: string;
  status: string;
  round: number;
  baseRevision: number;
  instruction: string;
  errorCode: string | null;
  updatedAt: number;
}

/** The full task view (draft + summary) for restoring a preview after a refresh. */
interface StepEditTaskDetailView extends StepEditTaskListView {
  lastValidDraft: unknown;
  prevDraftSummary: unknown;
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

  /** Load a task enforcing this deployment's workspace boundary. */
  const loadTask = async (id: string): Promise<StepEditTask | null> => {
    const task = await deps.stepEditTasks.load(id);
    if (task === null || task.workspaceId !== deps.config.workspaceId) return null;
    return task;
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
    errorCode: task.errorCode,
    updatedAt: task.updatedAt,
  });

  const toDetail = (task: StepEditTask): StepEditTaskDetailView => ({
    ...toList(task),
    lastValidDraft: task.lastValidDraft,
    prevDraftSummary: task.prevDraftSummary,
  });

  api.post('/step-edit-tasks', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json().catch(() => ({}))) as CreateStepEditTaskBody;
    const graphId = typeof body.graphId === 'string' ? body.graphId.trim() : '';
    const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : '';
    const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
    const baseRevision =
      typeof body.baseRevision === 'number' && Number.isInteger(body.baseRevision)
        ? body.baseRevision
        : Number.NaN;
    if (graphId === '' || nodeId === '') return c.json({ error: 'graphId and nodeId required' }, 400);
    if (instruction === '') return c.json({ error: 'instruction required' }, 400);
    if (!Number.isInteger(baseRevision)) return c.json({ error: 'baseRevision required' }, 400);

    // Idempotent focus (never a 409): one active task per (graph, node) — reuse the running one.
    const existing = await deps.stepEditTasks.loadActiveByNode(graphId, nodeId);
    if (existing !== null) return c.json({ taskId: existing.id, status: existing.status }, 202);

    let task: StepEditTask;
    try {
      task = await deps.stepEditTasks.create({
        workspaceId: deps.config.workspaceId,
        graphId,
        nodeId,
        instruction,
        baseRevision,
      });
    } catch (error: unknown) {
      // A concurrent create won the partial-unique-index race: focus its task instead of erroring.
      const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
      if (code === '23505') {
        const racer = await deps.stepEditTasks.loadActiveByNode(graphId, nodeId);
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
    const tasks = await deps.stepEditTasks.listActiveByGraph(graphId);
    return c.json(tasks.map(toList));
  });

  api.get('/step-edit-tasks/:id', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const task = await loadTask(c.req.param('id'));
    if (task === null) return c.json({ error: 'not found' }, 404);
    return c.json(toDetail(task));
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

    // Abort the live upstream call (if any); the runner turns that into a `stopped` event.
    await deps.stepEditTasks.requestStop(task.id);
    if (deps.stepEditTasks.hasActiveController(task.id)) {
      await deps.stepEditTasks.updateStatus(task.id, 'stopping', {});
      return c.json({ ok: true, status: 'stopping' });
    }
    // No live runner (a `ready` preview, or a queued task whose runner never started):
    // settle it directly so nothing is left hanging.
    if (!TERMINAL_STATUSES.includes(task.status)) {
      await deps.stepEditEvents
        .append(task.id, { kind: 'stopped', phase: 'ready', payload: {} })
        .catch(() => undefined);
      await deps.stepEditTasks.updateStatus(task.id, 'stopped', {
        expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS,
      });
    }
    return c.json({ ok: true, status: 'stopped' });
  });

  api.post('/step-edit-tasks/:id/continue', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const task = await loadTask(c.req.param('id'));
    if (task === null) return c.json({ error: 'not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as { instruction?: unknown };
    const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
    if (instruction === '') return c.json({ error: 'instruction required' }, 400);

    // Atomic claim: two concurrent continues cannot both start a runner.
    const claimed = await deps.stepEditTasks.claimForContinue(task.id, instruction);
    if (claimed === null) {
      const current = await deps.stepEditTasks.load(task.id);
      if (current !== null && (current.status === 'running' || current.status === 'queued' || current.status === 'stopping')) {
        return c.json({ error: '任务正在进行中' }, 409);
      }
      return c.json({ error: '仅可继续已就绪的修改任务' }, 400);
    }

    void runStepEditJob({ task: claimed, deps }).catch(() => undefined);
    return c.json({ taskId: claimed.id }, 202);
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
    // model; a concurrent retry cannot start a second runner.
    const claimed = await deps.stepEditTasks.claimForRetry(task.id, instruction);
    if (claimed === null) {
      const current = await deps.stepEditTasks.load(task.id);
      if (current !== null && (current.status === 'running' || current.status === 'queued' || current.status === 'stopping')) {
        return c.json({ error: '任务正在进行中，无法重试' }, 409);
      }
      return c.json({ error: '当前任务状态不可重试' }, 400);
    }

    void runStepEditJob({ task: claimed, deps }).catch(() => undefined);
    return c.json({ taskId: claimed.id }, 202);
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
      await deps.stepEditTasks.updateStatus(task.id, 'applied', {
        expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS,
      });
      await deps.stepEditEvents
        .append(task.id, { kind: 'settled', phase: 'ready', payload: { reason: 'applied' } })
        .catch(() => undefined);
      return c.json({ ok: true, status: 'applied' });
    }

    await deps.stepEditTasks.updateStatus(task.id, 'abandoned', {
      expiresAt: Date.now() + STEP_EDIT_TASK_TTL_MS,
    });
    return c.json({ ok: true, status: 'abandoned' });
  });

  return api;
}
