import { Hono } from 'hono';
import type { SourceAttachment } from '@secondloop/core';
import { scrubRunText } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { runBuildJob } from './build-runner.js';

/**
 * The build-job REST + SSE surface (Issue #35 WP-A).
 *
 * A build job is created, runs in the background, and is observed through a replayable
 * event stream — never through the request that created it. `POST /api/build-jobs` returns
 * `202 {creationId, graphId}` immediately and never binds `c.req.raw.signal`, so a browser
 * refresh cannot kill a job. The stream replays from `afterSeq` and then subscribes live, the
 * same replay-then-subscribe + 15s keep-alive shape as `/runs/:runId/stream`.
 */

const TTL_MS = 24 * 60 * 60 * 1000;

interface CreateBuildJobBody {
  name?: unknown;
  instruction?: unknown;
  attachments?: unknown;
}

/** The 2B top-bar badge row: enough to render a resume capsule, no sensitive payloads. */
interface ActiveBuildJobView {
  creationId: string;
  graphId: string;
  status: string;
  round: number;
  updatedAt: number;
  /** Original request text, scrubbed — the resume card pre-fills its editable textarea. */
  instruction: string;
}

export function createBuildRoutes(deps: Dependencies): Hono {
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

  api.post('/build-jobs', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json().catch(() => ({}))) as CreateBuildJobBody;
    const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
    if (instruction === '') return c.json({ error: 'instruction required' }, 400);

    const attachments = Array.isArray(body.attachments)
      ? (body.attachments as SourceAttachment[])
      : [];
    const graphId = randomGraphId();

    const job = await deps.buildJobs.create({
      workspaceId: deps.config.workspaceId,
      graphId,
      instruction,
      attachments,
    });

    // Kick the run in the background and return at once. Deliberately NOT tied to
    // `c.req.raw.signal`: a refresh aborts that signal, and killing the job would defeat the
    // whole point of a request-independent background task.
    void runBuildJob(deps, job.creationId).catch((error: unknown) => {
      console.error('[build] runner crashed', {
        creationId: job.creationId,
        error: error instanceof Error ? error.message : String(error),
      });
    });

    return c.json({ creationId: job.creationId, graphId: job.graphId }, 202);
  });

  api.get('/build-jobs', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const jobs = await deps.buildJobs.listActive(deps.config.workspaceId);
    const views: ActiveBuildJobView[] = jobs.map((job) => ({
      creationId: job.creationId,
      graphId: job.graphId,
      status: job.status,
      round: job.round,
      updatedAt: job.updatedAt,
      // Scrub on read: the instruction is user text and must never carry a registered plaintext.
      instruction: scrubRunText(job.creationId, job.instruction),
    }));
    return c.json(views);
  });

  api.get('/build-jobs/:creationId/stream', async (c) => {
    // `EventSource` cannot set an Authorization header, so the operator token arrives as a
    // query parameter (same convention as `/runs/:runId/stream`); a wrong/missing one is 401.
    const token = c.req.query('token') ?? '';
    if (token === '') return c.json({ error: 'unauthorized' }, 401);
    const identity = await deps.auth.verifyRequest(
      new Request(c.req.url, { headers: { authorization: `Bearer ${token}` } }),
    );
    if (identity === null) return c.json({ error: 'unauthorized' }, 401);

    const creationId = c.req.param('creationId');
    const afterSeq = Number(c.req.query('afterSeq') ?? '0');
    const backlog = await deps.buildEvents.replayAfterSeq(
      creationId,
      Number.isFinite(afterSeq) ? afterSeq : 0,
    );

    const encoder = new TextEncoder();
    let unsubscribe: () => void = () => {};
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (event: unknown): void => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        };
        for (const event of backlog) write(event);

        unsubscribe = deps.buildEvents.subscribe(creationId, (event) => {
          try {
            write(event);
          } catch {
            // The client went away between frames; `cancel` handles cleanup.
          }
        });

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

  api.post('/build-jobs/:creationId/stop', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const job = await deps.buildJobs.get(c.req.param('creationId'));
    if (job === null) return c.json({ error: 'not found' }, 404);

    if (['completed', 'failed', 'abandoned', 'stopped'].includes(job.status)) {
      return c.json({ ok: true, status: job.status });
    }
    // Abort the live upstream call (if any); the runner turns that into a `stopped` event and
    // its pre-persist guard keeps a killed job from ever writing a workflow row.
    await deps.buildJobs.requestAbort(job.creationId);
    await deps.buildJobs.updateStatus(job.creationId, 'stopped', {
      failureReason: '已手动停止生成',
      expiresAt: Date.now() + TTL_MS,
    });
    return c.json({ ok: true, status: 'stopped' });
  });

  api.post('/build-jobs/:creationId/continue', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const job = await deps.buildJobs.get(c.req.param('creationId'));
    if (job === null) return c.json({ error: 'not found' }, 404);
    if (job.status !== 'paused_duplicate' && job.status !== 'paused_max_rounds') {
      return c.json({ error: '仅可继续已软暂停的建流任务' }, 400);
    }

    // Continue: keep the last repair reason, keep round numbering, and hand a fresh 3-round
    // budget to a new run. History (`round_log`) is preserved.
    const lastValidator = [...job.roundLog]
      .reverse()
      .map((entry) => entry.validatorReason)
      .find((reason) => typeof reason === 'string' && reason !== '');
    await deps.buildJobs.updateStatus(job.creationId, 'running', {
      failureReason: null,
      expiresAt: null,
    });
    void runBuildJob(deps, job.creationId, {
      initialRound: job.round + 1,
      ...(lastValidator === undefined ? {} : { initialRepair: lastValidator }),
    }).catch(() => undefined);
    return c.json({ creationId: job.creationId, graphId: job.graphId }, 202);
  });

  api.post('/build-jobs/:creationId/retry', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const job = await deps.buildJobs.get(c.req.param('creationId'));
    if (job === null) return c.json({ error: 'not found' }, 404);
    if (['queued', 'running', 'drafting', 'repairing'].includes(job.status)) {
      return c.json({ error: '任务正在进行中，无法重试' }, 409);
    }

    const body = (await c.req.json().catch(() => ({}))) as { instruction?: unknown };
    const newInstruction =
      typeof body.instruction === 'string' && body.instruction.trim() !== ''
        ? body.instruction.trim()
        : undefined;
    // A retry starts clean from round 1: the bad draft and round log are cleared so a stale
    // graph cannot bias the model (`retry` with a new instruction also replaces the request).
    await deps.buildJobs.resetForRetry(job.creationId, newInstruction, Date.now());
    void runBuildJob(deps, job.creationId).catch(() => undefined);
    return c.json({ creationId: job.creationId, graphId: job.graphId }, 202);
  });

  api.post('/build-jobs/:creationId/abandon', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const job = await deps.buildJobs.get(c.req.param('creationId'));
    if (job === null) return c.json({ error: 'not found' }, 404);

    // Stop any live call, then drop the job: because the draft never became a workflow, there
    // is nothing else to clean up (no orphan).
    await deps.buildJobs.requestAbort(job.creationId);
    await deps.buildJobs.updateStatus(job.creationId, 'abandoned', {
      expiresAt: Date.now() + TTL_MS,
    });
    return c.json({ ok: true, status: 'abandoned' });
  });

  return api;
}

/** A dependency-free UUID; `crypto.randomUUID` is global on Node 22+. */
function randomGraphId(): string {
  return globalThis.crypto.randomUUID();
}
