import { describe, expect, it, vi } from 'vitest';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';

/**
 * A decision or an abort aimed at a run that does not exist must be a 404.
 *
 * Both routes used to answer without ever asking whether the run existed. For approvals
 * that was worse than a wrong status: `approvals` has no foreign key back to `runs`, so the
 * durable runner inserted an orphan row and the caller got a 200 for a run nobody could
 * see. For aborts it was a 409 "node has no running job", which reads as "retry later" for
 * a run that will never exist.
 *
 * These cases drive the real Hono app with a stubbed `db`, so the assertion covers the
 * routing and the guard together — the guard alone is not the fix.
 *
 * The routes are mounted under `/api` by `main.ts`, so the app under test here sees bare
 * `/runs/...` paths. Using `/api/runs/...` would miss the route entirely and get Hono's own
 * "404 Not Found", which passes the status assertion while proving nothing.
 */

/**
 * A `db` whose every `select()` chain resolves to no rows.
 *
 * `buildRunView` is a chain of `select().from().where().limit()` calls, so an empty result
 * at the first hop is exactly "this run does not exist".
 */
function emptyDb() {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => [],
    orderBy: () => chain,
    then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
  };
  return { select: () => chain } as unknown as Dependencies['db'];
}

function harness() {
  const sendHumanSignal = vi.fn(async () => {});
  const abortJob = vi.fn(async () => {});
  const killJob = vi.fn(async () => {});

  const deps = {
    config: { workspaceId: 'ws-test' },
    db: emptyDb(),
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
    durableRunner: { runner: { sendHumanSignal } },
    sandbox: { abortJob, killJob },
    repository: { getActiveJobId: async () => 'job-1' },
  } as unknown as Dependencies;

  return { app: createApiRoutes(deps), sendHumanSignal, abortJob, killJob };
}

function approvalRequest(runId: string): Request {
  return new Request(`http://127.0.0.1/runs/${runId}/approvals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nodeId: 'a-note', attempt: 1, decision: 'approve' }),
  });
}

function abortRequest(runId: string): Request {
  return new Request(`http://127.0.0.1/runs/${runId}/nodes/a-note/abort`, {
    method: 'POST',
  });
}

describe('run-scoped routes on a missing run', () => {
  it('answers 404 for an approval and never signals the durable runner', async () => {
    const { app, sendHumanSignal } = harness();

    const response = await app.request(approvalRequest('run-missing'));

    expect(response.status).toBe(404);
    // The regression is the orphan approval row: a 404 alone would not prove nothing was
    // written, so the signal call count is the real assertion.
    expect(sendHumanSignal).not.toHaveBeenCalled();
  });

  it('answers 404 for an abort rather than 409', async () => {
    const { app, abortJob, killJob } = harness();

    const response = await app.request(abortRequest('run-missing'));

    // 409 is reserved for "the run exists but this node is not running".
    expect(response.status).toBe(404);
    expect(abortJob).not.toHaveBeenCalled();
    expect(killJob).not.toHaveBeenCalled();
  });
});
