import { Hono } from 'hono';
import type { BuildStreamEvent, SourceAttachment } from '@secondloop/core';
import { scrubRunText } from '@secondloop/adapters-selfhost';
import { BUILD_JOB_TTL_MS } from '@secondloop/db';
import type { Dependencies } from './deps.js';
import { runBuildJob } from './build-runner.js';

/**
 * The build-job REST + SSE surface (Issue #35 WP-A).
 *
 * A build job is created, runs in the background, and is observed through a replayable
 * event stream — never through the request that created it. `POST /api/build-jobs` returns
 * `202 {creationId, graphId}` immediately and never binds `c.req.raw.signal`, so a browser
 * refresh cannot kill a job. The stream subscribes before replaying so no event is lost in the
 * gap, then replays from `afterSeq` and switches to live fan-out.
 */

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

const TERMINAL_STATUSES = ['completed', 'failed', 'abandoned', 'stopped'];
const IN_FLIGHT_STATUSES = ['queued', 'running', 'drafting', 'repairing'];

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

  /** Load a job enforcing this deployment's workspace boundary (P2-4 multi-tenant isolation). */
  const loadJob = async (creationId: string) => {
    const job = await deps.buildJobs.get(creationId);
    if (job === null || job.workspaceId !== deps.config.workspaceId) return null;
    return job;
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

    // Pass through the operator-supplied name (P1-6); it is scrubbed before it can become a
    // workflow name. The runner derives one from the instruction when this is empty.
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (name !== '') deps.buildJobs.setDisplayName(job.creationId, scrubRunText(job.creationId, name));

    // Kick the run in the background and return at once. Deliberately NOT tied to
    // `c.req.raw.signal`: a refresh aborts that signal, and killing the job would defeat the
    // whole point of a request-independent background task.
    void runBuildJob(deps, job.creationId, { enableRename: true }).catch((error: unknown) => {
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
    const job = await loadJob(creationId);
    // An unknown / cross-workspace id is 404, not a 200 empty long-lived connection (P2-4).
    if (job === null) return c.json({ error: 'not found' }, 404);

    const afterSeq = Number(c.req.query('afterSeq') ?? '0');
    const fromSeq = Number.isFinite(afterSeq) ? afterSeq : 0;

    const encoder = new TextEncoder();
    const buffered: BuildStreamEvent[] = [];
    let live = false;
    let liveWriter: ((event: BuildStreamEvent) => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    // Subscribe BEFORE awaiting the replay (P1-1). Events emitted during the replay query are
    // buffered, then flushed after the backlog using their seq to dedupe.
    const unsubscribe = deps.buildEvents.subscribe(creationId, (event) => {
      if (live) liveWriter?.(event);
      else buffered.push(event);
    });

    let backlog: BuildStreamEvent[];
    try {
      backlog = await deps.buildEvents.replayAfterSeq(creationId, fromSeq);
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

  api.post('/build-jobs/:creationId/stop', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const job = await loadJob(c.req.param('creationId'));
    if (job === null) return c.json({ error: 'not found' }, 404);

    if (TERMINAL_STATUSES.includes(job.status)) {
      return c.json({ ok: true, status: job.status });
    }
    // Abort the live upstream call (if any); the runner turns that into a `stopped` event and
    // its pre-persist guard keeps a killed job from ever writing a workflow row.
    await deps.buildJobs.requestAbort(job.creationId);
    await deps.buildJobs.updateStatus(job.creationId, 'stopped', {
      failureReason: '已手动停止生成',
      expiresAt: Date.now() + BUILD_JOB_TTL_MS,
    });
    // Publish `stopped` here unconditionally (P1-2): a paused job has no in-flight runner to
    // emit it, and an in-flight one may race the abort on its normal-completion path — either
    // way an open SSE client must switch to the stopped state. A duplicate later is harmless
    // (the projection sets status idempotently).
    await deps.buildEvents.append(job.creationId, { kind: 'stopped' }).catch(() => undefined);
    return c.json({ ok: true, status: 'stopped' });
  });

  api.post('/build-jobs/:creationId/continue', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const job = await loadJob(c.req.param('creationId'));
    if (job === null) return c.json({ error: 'not found' }, 404);

    // Atomic claim (P1-2): two concurrent continues cannot both start a runner.
    const claimed = await deps.buildJobs.claimForContinue(job.creationId, Date.now());
    if (claimed === null) {
      const current = await deps.buildJobs.get(job.creationId);
      const status = current?.status;
      if (status !== undefined && IN_FLIGHT_STATUSES.includes(status)) {
        return c.json({ error: '任务正在进行中' }, 409);
      }
      return c.json({ error: '仅可继续已软暂停的建流任务' }, 400);
    }

    const lastValidator = [...claimed.roundLog]
      .reverse()
      .map((entry) => entry.validatorReason)
      .find((reason) => typeof reason === 'string' && reason !== '');
    void runBuildJob(deps, claimed.creationId, {
      initialRound: claimed.round + 1,
      isContinuation: true,
      ...(lastValidator === undefined ? {} : { initialRepair: lastValidator }),
    }).catch(() => undefined);
    return c.json({ creationId: claimed.creationId, graphId: claimed.graphId }, 202);
  });

  api.post('/build-jobs/:creationId/retry', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const job = await loadJob(c.req.param('creationId'));
    if (job === null) return c.json({ error: 'not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as { instruction?: unknown; name?: unknown };
    const newInstruction =
      typeof body.instruction === 'string' && body.instruction.trim() !== ''
        ? body.instruction.trim()
        : undefined;
    const requestedName = typeof body.name === 'string' ? body.name.trim() : '';
    // Only a genuinely changed requirement re-names (Issue #41); an unchanged/absent one keeps
    // the existing name and never spends a naming call.
    const instructionChanged = retryInstructionChanged(newInstruction, job.instruction);
    // Atomic claim (P1-2): retry resets to round 0 with a cleared draft/round log so a stale
    // graph cannot bias the model; a concurrent retry cannot start a second runner.
    const claimed = await deps.buildJobs.claimForRetry(job.creationId, newInstruction, Date.now());
    if (claimed === null) {
      const current = await deps.buildJobs.get(job.creationId);
      const status = current?.status;
      if (status !== undefined && IN_FLIGHT_STATUSES.includes(status)) {
        return c.json({ error: '任务正在进行中，无法重试' }, 409);
      }
      return c.json({ error: '当前任务状态不可重试' }, 400);
    }
    // A changed requirement makes the operator's old explicit name stale; use the client's
    // derived placeholder when it sent one, otherwise drop it so the new instruction drives
    // both the placeholder and the AI rename.
    if (instructionChanged) {
      if (requestedName !== '') {
        deps.buildJobs.setDisplayName(
          job.creationId,
          scrubRunText(job.creationId, requestedName),
        );
      } else {
        deps.buildJobs.clearDisplayName(job.creationId);
      }
    }
    void runBuildJob(deps, claimed.creationId, instructionChanged ? { enableRename: true } : {}).catch(
      () => undefined,
    );
    return c.json({ creationId: claimed.creationId, graphId: claimed.graphId }, 202);
  });

  api.post('/build-jobs/:creationId/abandon', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const job = await loadJob(c.req.param('creationId'));
    if (job === null) return c.json({ error: 'not found' }, 404);

    // Stop any live call, then drop the job: because the draft never became a workflow, there
    // is nothing else to clean up (no orphan).
    await deps.buildJobs.requestAbort(job.creationId);
    await deps.buildJobs.updateStatus(job.creationId, 'abandoned', {
      expiresAt: Date.now() + BUILD_JOB_TTL_MS,
    });
    // Abandoned is final: drop the in-process display name with the job (R1 P2).
    deps.buildJobs.clearDisplayName(job.creationId);
    return c.json({ ok: true, status: 'abandoned' });
  });

  return api;
}

/** A dependency-free UUID; `crypto.randomUUID` is global on Node 22+. */
function randomGraphId(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * Whether a retry request asks for a re-name: only when it carries an instruction that differs
 * from the job's current one. Extracted so the create/continue/retry rule is testable on its own.
 */
export function retryInstructionChanged(
  requested: string | undefined,
  original: string,
): boolean {
  return requested !== undefined && requested !== original;
}
