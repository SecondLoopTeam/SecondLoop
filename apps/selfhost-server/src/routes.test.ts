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
    // `createApiRoutes` registers every module at construction, so the credential routes
    // read `config.llm` and `config.imageModel` even though these tests never call them.
    config: {
      workspaceId: 'ws-test',
      signingSecret: 'secret',
      llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
      imageModel: 'gpt-image-2',
    },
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


/**
 * `GET /workbench?graphId=` must answer about the workflow it was *told* about.
 *
 * It used to ignore the parameter and return the most recently updated workflow. Switching
 * to another workflow and refreshing therefore handed back the first one, and the canvas
 * then edited a draft the operator was not looking at — silently, because the response is
 * shaped exactly like the expected one.
 *
 * The assertion is on which draft was *read*, not on the body: an implementation that
 * ignored the parameter would still return a well-formed state.
 */
describe('GET /workbench', () => {
  function harness() {
    const loaded: string[] = [];
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: emptyDb(),
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      workflows: {
        latest: async () => ({ graphId: 'graph-most-recent' }),
        list: async () => [],
        get: async () => null,
        create: async () => {},
        rename: async () => {},
        remove: async () => {},
      },
      workbench: {
        load: async (_workspaceId: string, graphId: string) => {
          loaded.push(graphId);
          return {
            graph: { graphId, version: 1, nodes: [], edges: [], blackboardSchemaVersion: 1 },
            blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' },
            positions: {},
            revision: 1,
          };
        },
        canUndo: async () => false,
        canRedo: async () => false,
        save: async () => {},
      },
      durableRunner: { runner: { sendHumanSignal: async () => {} } },
      sandbox: { abortJob: async () => {}, killJob: async () => {} },
      repository: { getActiveJobId: async () => null },
    } as unknown as Dependencies;

    return { app: createApiRoutes(deps), loaded };
  }

  it('reads the draft named by ?graphId rather than the most recent one', async () => {
    const { app, loaded } = harness();

    const response = await app.request('http://127.0.0.1/workbench?graphId=graph-b');

    expect(response.status).toBe(200);
    expect(loaded).toEqual(['graph-b']);
  });

  it('falls back to the most recently updated workflow when none is named', async () => {
    const { app, loaded } = harness();

    const response = await app.request('http://127.0.0.1/workbench');

    expect(response.status).toBe(200);
    expect(loaded).toEqual(['graph-most-recent']);
  });
});


/**
 * Every draft-writing route has to name the workflow it writes.
 *
 * `GET /workbench` was fixed first, but the write paths resolve their own workflow and they
 * resolved "the most recently updated one" whenever the request said nothing. So an operator
 * who switched to workflow B and then applied an edit, undid one, redid one, or asked the
 * agent for a change silently wrote workflow A — the response is shaped exactly like a
 * correct one, so nothing on screen says it went elsewhere.
 *
 * The assertion is which draft was *read*, because a body-only assertion passes just as well
 * for the buggy version.
 */
describe('draft-writing routes', () => {
  function harness(options?: { invokeFastNode?: () => Promise<unknown> }) {
    const loaded: string[] = [];
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
        skillsRoot: '/nonexistent-skills-root',
      },
      db: emptyDb(),
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      llmGateway: {
        invokeFastNode:
          options?.invokeFastNode ?? (async () => ({ outputText: '{"summary":"","mutations":[]}' })),
      },
      workflows: {
        latest: async () => ({ graphId: 'graph-most-recent' }),
        list: async () => [],
        get: async () => null,
        create: async () => {},
        rename: async () => {},
        remove: async () => {},
      },
      workbench: {
        load: async (_workspaceId: string, graphId: string) => {
          loaded.push(graphId);
          return {
            graph: {
              graphId,
              version: 1,
              nodes: [],
              edges: [],
              blackboardSchemaVersion: 1,
            },
            blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' },
            positions: {},
            revision: 1,
          };
        },
        canUndo: async () => false,
        canRedo: async () => false,
        save: async () => {},
        // "Nothing to redo" is the refusal shape; the route turns it into a 409, which is
        // all this test needs.
        redo: async () => ({ ok: false, revision: 1 }),
        undo: async () => ({ ok: false, revision: 1 }),
      },
      durableRunner: { runner: { sendHumanSignal: async () => {} } },
      sandbox: { abortJob: async () => {}, killJob: async () => {} },
      repository: { getActiveJobId: async () => null },
    } as unknown as Dependencies;

    return { app: createApiRoutes(deps), loaded };
  }

  const post = (path: string, body: unknown): Request =>
    new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('applies a mutation batch to the workflow the request named', async () => {
    const { app, loaded } = harness();

    await app.request(post('/workbench/mutations', { mutations: [], baseRevision: 1, graphId: 'graph-b' }));

    expect(loaded).toEqual(['graph-b']);
  });

  it('moves the redo cursor of the workflow the request named', async () => {
    const { app, loaded } = harness();

    await app.request(post('/workbench/redo', { baseRevision: 1, graphId: 'graph-b' }));

    expect(loaded).toEqual(['graph-b']);
  });

  it('moves the undo cursor of the workflow the request named', async () => {
    const { app, loaded } = harness();

    await app.request(post('/workbench/undo', { baseRevision: 1, graphId: 'graph-b' }));

    expect(loaded).toEqual(['graph-b']);
  });

  it('asks the agent about the workflow the request named', async () => {
    const { app, loaded } = harness();

    await app.request(
      post('/workbench/agent', {
        scope: { kind: 'graph' },
        instruction: '加一个封面步骤',
        baseRevision: 1,
        graphId: 'graph-b',
      }),
    );

    expect(loaded).toEqual(['graph-b']);
  });

  /**
   * `scope` is the request's authority, not a hint.
   *
   * The conflict pass reads `scope.kind` directly, so an omitted scope used to escape as a
   * 500 from inside the proposal — a blank-canvas "generate from one sentence" call that
   * forgot the field looked like a server bug instead of a malformed request. It must be
   * refused before the model is ever asked.
   */
  it('refuses a request with no scope instead of proposing against the whole graph', async () => {
    const { app, loaded } = harness();

    const response = await app.request(
      post('/workbench/agent', {
        instruction: '加一个封面步骤',
        baseRevision: 1,
        graphId: 'graph-b',
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'scope required' });
    // Nothing was read: the request never reached the draft, so no model call was paid for.
    expect(loaded).toEqual([]);
  });

  it('returns a pure-Chinese message for a 5xx, never the raw upstream body', async () => {
    const { app } = harness({
      invokeFastNode: async () => {
        throw new Error('llm upstream responded 500: {"error":"stub upstream failure"}');
      },
    });

    const response = await app.request(
      post('/workbench/agent', {
        scope: { kind: 'graph' },
        instruction: '加一个封面步骤',
        baseRevision: 1,
        graphId: 'graph-b',
      }),
    );

    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string; message: string };
    expect(body.error).toBe('agent_failed');
    expect(body.message).toMatch(/暂时不可用|稍后重试/u);
    // The old behaviour leaked the English message and the JSON body verbatim.
    expect(body.message).not.toMatch(/llm upstream|Internal Server|APICallError|\{/u);
  });
});


/**
 * Aborting a run must leave no node claiming to still be working.
 *
 * `cancelOn` halts the orchestration without running any handler, so the terminal event has
 * to be written by the abort route itself. It wrote one per `active_jobs` row — but only a
 * sandbox-dispatched step has such a row. A *light* step runs in process and records
 * nothing there, so after a global stop its card kept pulsing `running` on a run whose
 * badge already read `aborted`. The container was gone; the canvas said it was busy.
 *
 * The assertion is the published event, not the status code: a 200 with a still-running
 * node is exactly the shape of the bug.
 */
/**
 * A run that has already reached a terminal status.
 *
 * The `update` spy is the point: an implementation that does not guard will still answer
 * 200, so the assertion has to be that no status write happened at all.
 */
function terminalHarness(status: 'succeeded' | 'failed' | 'aborted') {
  const published: Array<{ nodeId: string; kind: string }> = [];
  const updates: unknown[] = [];
  let selectCount = 0;
  const deps = {
    config: {
      workspaceId: 'ws-test',
      signingSecret: 'secret',
      llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
      imageModel: 'gpt-image-2',
    },
    db: {
      select: () => {
        const isRunLookup = selectCount === 0;
        selectCount += 1;
        const rows = isRunLookup ? [{ id: 'run-done', status }] : [];
        const sub = {
          from: () => sub,
          where: () => sub,
          limit: async () => rows,
          orderBy: () => sub,
          then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
        };
        return sub;
      },
      update: () => ({
        set: (values: unknown) => {
          updates.push(values);
          return { where: async () => undefined };
        },
      }),
    },
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
    eventBus: {
      replayAfterSeq: async () => [],
      publish: async (_runId: string, event: { nodeId: string; kind: string }) => {
        published.push({ nodeId: event.nodeId, kind: event.kind });
      },
    },
    inngest: { send: async () => undefined },
    sandbox: { abortJob: async () => {}, killJob: async () => {} },
    durableRunner: { runner: { sendHumanSignal: async () => {} } },
    repository: { getActiveJobId: async () => null },
  } as unknown as Dependencies;
  return { app: createApiRoutes(deps), published, updates };
}

describe('POST /runs/:runId/abort', () => {
  const STARTED = {
    runId: 'run-abort',
    nodeId: 'write-note',
    attempt: 1,
    seq: 1,
    ts: 1,
    kind: 'node_started' as const,
    payload: {},
  };

  function harness() {
    const published: Array<{ nodeId: string; kind: string }> = [];
    // The route issues exactly two selects: the run lookup (needs a row) and the
    // `active_jobs` lookup (needs none — that is the light-step case under test). Counting
    // calls is what tells them apart; the table object has no usable name at runtime.
    let selectCount = 0;
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: {
        select: () => {
          const isRunLookup = selectCount === 0;
          selectCount += 1;
          const rows = isRunLookup ? [{ id: 'run-abort' }] : [];
          const sub = {
            from: () => sub,
            where: () => sub,
            limit: async () => rows,
            orderBy: () => sub,
            then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
          };
          return sub;
        },
        update: () => ({ set: () => ({ where: async () => undefined }) }),
      },
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: {
        replayAfterSeq: async () => [STARTED],
        publish: async (_runId: string, event: { nodeId: string; kind: string }) => {
          published.push({ nodeId: event.nodeId, kind: event.kind });
        },
      },
      inngest: { send: async () => undefined },
      sandbox: { abortJob: async () => {}, killJob: async () => {} },
      durableRunner: { runner: { sendHumanSignal: async () => {} } },
      repository: { getActiveJobId: async () => null },
    } as unknown as Dependencies;
    return { app: createApiRoutes(deps), published };
  }

  it('writes node_aborted for an in-flight step that has no sandbox job', async () => {
    const { app, published } = harness();

    const response = await app.request(
      new Request('http://127.0.0.1/runs/run-abort/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    expect(published).toEqual([{ nodeId: 'write-note', kind: 'node_aborted' }]);
  });

  /**
   * A finished run keeps the status it earned.
   *
   * Aborting a live run is idempotent, but a run that already ended is a record. Rewriting
   * `failed` to `aborted` erased why it failed — the canvas stopped showing the upstream
   * error and the history claimed a human stopped it. Observed against a real run whose
   * cover step had failed on an upstream 554: one POST to `/abort` turned the badge from
   * `failed` to `aborted` with the error still on the node.
   */
  it('leaves an already-failed run labelled failed', async () => {
    const { app, published } = terminalHarness('failed');

    const response = await app.request(
      new Request('http://127.0.0.1/runs/run-done/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, status: 'failed' });
    // Nothing was stopped, so nothing may be published: an `node_aborted` event here would
    // overwrite a node's real terminal state.
    expect(published).toEqual([]);
  });

  it('leaves an already-succeeded run labelled succeeded', async () => {
    const { app } = terminalHarness('succeeded');

    const response = await app.request(
      new Request('http://127.0.0.1/runs/run-done/abort', { method: 'POST' }),
    );

    await expect(response.json()).resolves.toEqual({ ok: true, status: 'succeeded' });
  });
});

/**
 * The layout flush must not cost an undo step.
 *
 * A card drag saves positions through the same `PUT /workbench` as a graph edit, and the
 * plan is explicit that it must not enter the undo stack: otherwise nudging a card once
 * means the operator's next Undo press undoes the nudge instead of their edit. The store
 * already honours `pushUndo: false`; what these cases pin is that the *route* passes the
 * client's flag through instead of hard-coding `true`, which is what it used to do.
 */
describe('PUT /workbench pushUndo passthrough', () => {
  function recordingHarness() {
    const save = vi.fn(async (params: { pushUndo?: boolean }) => ({
      ok: true as const,
      revision: 2,
      canUndo: true,
      canRedo: false,
      pushUndo: params.pushUndo,
    }));
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: emptyDb(),
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      workbench: {
        save,
        load: async () => ({ graph: {}, blackboard: {}, positions: {}, revision: 1 }),
        canUndo: async () => false,
        canRedo: async () => false,
      },
      durableRunner: { runner: { sendHumanSignal: vi.fn() } },
      sandbox: { abortJob: vi.fn(), killJob: vi.fn() },
      repository: { getActiveJobId: async () => 'job-1' },
    } as unknown as Dependencies;
    return { app: createApiRoutes(deps), save };
  }

  function saveRequest(body: Record<string, unknown>): Request {
    return new Request('http://127.0.0.1/workbench', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        graph: { graphId: 'graph-a', version: 1, nodes: [], edges: [] },
        blackboard: { entries: [], assetUris: [] },
        positions: {},
        baseRevision: 1,
        ...body,
      }),
    });
  }

  it('passes pushUndo:false through, so a layout flush adds no undo step', async () => {
    const { app, save } = recordingHarness();

    const response = await app.request(saveRequest({ pushUndo: false }));

    expect(response.status).toBe(200);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ pushUndo: false }));
  });

  it('defaults to an undoable save when the client omits the flag', async () => {
    const { app, save } = recordingHarness();

    await app.request(saveRequest({}));

    expect(save).toHaveBeenCalledWith(expect.objectContaining({ pushUndo: true }));
  });
});
