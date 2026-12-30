import { createHmac } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { GraphInterpreter } from '@secondloop/core';
import type {
  ArtifactEnvelope,
  ArtifactNode,
  CanvasStreamEvent,
  GraphIR,
  ModelDefaultsView,
  ModelReadiness,
  ModelView,
  ProviderView,
  SkillProcessSummary,
  StepNode,
  UsageReport,
} from '@secondloop/core';
import {
  SANDBOX_SIGNATURE_HEADER,
  clearRunSecrets,
  knownRunSecrets,
  registerRunSecret,
} from '@secondloop/adapters-selfhost';
import {
  approvals,
  artifacts as artifactsTable,
  nodeExecutions,
  runItems,
  runNodeAutoRelease,
  runs,
  workflowRuns,
  workflowWaits,
} from '@secondloop/db/schema';
import { createPgliteDatabaseRuntime } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import {
  abortRunById,
  createApiRoutes,
  finalizeAbortedNode,
  usageFromEvents,
} from './routes.js';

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
  function harness(options?: { invokeFastNode?: (params: { signal?: AbortSignal }) => Promise<unknown> }) {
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

  it('forwards the HTTP request AbortSignal to the agent gateway call', async () => {
    let seenSignal: AbortSignal | undefined;
    const controller = new AbortController();
    let abortedWhenCalled = false;
    const { app } = harness({
      invokeFastNode: async (params: { signal?: AbortSignal }) => {
        seenSignal = params.signal;
        controller.abort();
        abortedWhenCalled = params.signal?.aborted === true;
        return { outputText: '{"summary":"","mutations":[]}' };
      },
    });
    const request = new Request('http://127.0.0.1/workbench/agent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scope: { kind: 'graph' },
        instruction: '加一个封面步骤',
        baseRevision: 1,
        graphId: 'graph-b',
      }),
      signal: controller.signal,
    });

    await app.request(request);

    expect(seenSignal).toBeDefined();
    expect(abortedWhenCalled).toBe(true);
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

  it('accepts a subtree scope with a non-empty root (Issue #83 P2-1)', async () => {
    const { app, loaded } = harness();
    const response = await app.request(
      post('/workbench/agent', {
        scope: { kind: 'subtree', rootNodeId: 'n1', editableNodeIds: [] },
        instruction: '联动修改下游',
        baseRevision: 1,
        graphId: 'graph-b',
      }),
    );
    // Not rejected by the scope whitelist: the request reached the draft.
    expect(response.status).toBe(200);
    expect(loaded).toEqual(['graph-b']);
  });

  it('rejects a subtree scope with an empty/blank rootNodeId (Issue #83 P2-1)', async () => {
    const { app } = harness();
    for (const scope of [
      { kind: 'subtree', rootNodeId: '', editableNodeIds: [] },
      { kind: 'subtree', editableNodeIds: [] },
    ]) {
      const response = await app.request(
        post('/workbench/agent', { scope, instruction: 'x', baseRevision: 1, graphId: 'graph-b' }),
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'scope required' });
    }
  });

  it('returns 400 script_gate_failed with gateSummary when a script fails the static gate (Issue #83 P2-1)', async () => {
    const { app } = harness();
    const response = await app.request(
      post('/workbench/mutations', {
        mutations: [
          { kind: 'forkSkillVariant', nodeId: 's', skillMarkdown: '# body', scripts: { 'a.mjs': 'const broken = ;' } },
        ],
        baseRevision: 1,
        graphId: 'graph-b',
      }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; gateSummary?: { failures?: unknown[] } };
    expect(body.error).toBe('script_gate_failed');
    expect(Array.isArray(body.gateSummary?.failures)).toBe(true);
    expect((body.gateSummary?.failures ?? []).length).toBeGreaterThan(0);
  });

  it('returns 400 for a non-array scriptsPatches payload (Issue #83 P2-1)', async () => {
    const { app } = harness();
    const response = await app.request(
      post('/workbench/mutations', {
        mutations: [],
        scriptsPatches: 'not-an-array',
        baseRevision: 1,
        graphId: 'graph-b',
      }),
    );
    expect(response.status).toBe(400);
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
    scheduler: { kind: 'local', runtime: { send: async () => undefined } },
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
      scheduler: { kind: 'local', runtime: { send: async () => undefined } },
      sandbox: { abortJob: async () => {}, killJob: async () => {} },
      mcpExecution: { closeStdioForRun: vi.fn(async () => {}) },
      durableRunner: { runner: { sendHumanSignal: async () => {} } },
      repository: { getActiveJobId: async () => null },
    } as unknown as Dependencies;
    return { app: createApiRoutes(deps), published, deps };
  }

  it('writes node_aborted for an in-flight step that has no sandbox job', async () => {
    const { app, published, deps } = harness();

    const response = await app.request(
      new Request('http://127.0.0.1/runs/run-abort/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    expect(published).toEqual([{ nodeId: 'write-note', kind: 'node_aborted' }]);
    // Run abort also releases every stdio child owned by this run, even if that runId's
    // per-item active_jobs rows are already gone (review new problem #2).
    expect(deps.mcpExecution?.closeStdioForRun).toHaveBeenCalledWith('run-abort');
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
      auth: { verifyRequest: async () => ({ actorId: 'operator', workspaceId: 'ws-test', role: 'owner' }) },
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
        blackboard: { entries: {}, assetUris: {} },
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

/**
 * Renaming a filled sensitive parameter with an empty value must migrate its vault pointer
 * through `PUT /workbench` and persist it, so the secret does not degrade to 待填写 (P1-1);
 * deleting it must leave no pointer for a reload to resurrect.
 */
describe('PUT /workbench sensitive rename persistence (P1-1)', () => {
  function harness() {
    let stored: {
      graph: unknown;
      blackboard: unknown;
      positions: Record<string, unknown>;
      revision: number;
    } = {
      graph: { graphId: 'graph-a', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 2 },
      blackboard: {
        version: 2,
        contentHash: '',
        entries: {},
        assetUris: {},
        params: [{ key: 'apiKey', secret: true, label: '后台密码' }],
        secretRefs: { apiKey: { vaultId: 'v-old', version: 3, filled: true } },
        assets: [],
      },
      positions: {},
      revision: 1,
    };
    const save = vi.fn(async (params: {
      graph: unknown;
      blackboard: unknown;
      positions: Record<string, unknown>;
      baseRevision?: number;
    }) => {
      if (params.baseRevision !== undefined && params.baseRevision !== stored.revision) {
        return { ok: false as const, revision: stored.revision };
      }
      stored = {
        graph: params.graph,
        blackboard: params.blackboard,
        positions: params.positions,
        revision: stored.revision + 1,
      };
      return { ok: true as const, revision: stored.revision, canUndo: true, canRedo: false };
    });
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: emptyDb(),
      auth: { verifyRequest: async () => ({ actorId: 'operator', workspaceId: 'ws-test', role: 'owner' }) },
      workbench: {
        load: async () => stored,
        save,
        canUndo: async () => true,
        canRedo: async () => false,
      },
      secretVault: {
        describe: async (_workspaceId: string, vaultId: string) =>
          vaultId === 'v-old' ? { vaultId, version: 3, filled: true } : null,
      },
      durableRunner: { runner: { sendHumanSignal: vi.fn() } },
      sandbox: { abortJob: vi.fn(), killJob: vi.fn() },
      repository: { getActiveJobId: async () => null },
    } as unknown as Dependencies;
    return { app: createApiRoutes(deps), stored: () => stored };
  }

  function putRequest(blackboard: unknown): Request {
    return new Request('http://127.0.0.1/workbench', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        graph: { graphId: 'graph-a', version: 1, nodes: [], edges: [] },
        blackboard,
        positions: {},
        baseRevision: 1,
        graphId: 'graph-a',
      }),
    });
  }

  it('persists the migrated pointer under the new key and drops the old one', async () => {
    const { app, stored } = harness();
    const renamed = {
      version: 2,
      contentHash: '',
      entries: {},
      assetUris: {},
      params: [{ key: 'dbKey', secret: true, label: '后台密码' }],
      secretRefs: { dbKey: { vaultId: 'v-old', version: 3, filled: true } },
      assets: [],
    };

    const response = await app.request(putRequest(renamed));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      blackboard: { params: Array<{ key: string }>; secretRefs: Record<string, unknown> };
    };
    expect(body.blackboard.secretRefs).toEqual({
      dbKey: { vaultId: 'v-old', version: 3, filled: true },
    });
    expect(body.blackboard.params.map((param) => param.key)).toEqual(['dbKey']);
    expect(
      (stored().blackboard as { secretRefs: Record<string, unknown> }).secretRefs,
    ).toEqual({ dbKey: { vaultId: 'v-old', version: 3, filled: true } });

    const loaded = await app.request('http://127.0.0.1/workbench?graphId=graph-a');
    const state = (await loaded.json()) as {
      blackboard: { secretRefs: Record<string, unknown>; params: Array<{ key: string }> };
    };
    expect(state.blackboard.secretRefs).toEqual({
      dbKey: { vaultId: 'v-old', version: 3, filled: true },
    });
    expect(state.blackboard.params.map((param) => param.key)).toEqual(['dbKey']);
  });

  it('drops a deleted secret pointer so it does not resurrect on reload', async () => {
    const { app } = harness();
    const deleted = {
      version: 2,
      contentHash: '',
      entries: {},
      assetUris: {},
      params: [],
      secretRefs: {},
      assets: [],
    };

    const response = await app.request(putRequest(deleted));
    expect(response.status).toBe(200);

    const loaded = await app.request('http://127.0.0.1/workbench?graphId=graph-a');
    const state = (await loaded.json()) as {
      blackboard: { params: unknown[]; secretRefs: Record<string, unknown> };
    };
    expect(state.blackboard.params).toEqual([]);
    expect(state.blackboard.secretRefs).toEqual({});
  });
});

/**
 * `buildRunView` has to expose the few extra facts the run-data panel reads: per-node timing,
 * a step's upstream artifact ids, an artifact's producing step, and an entry artifact's
 * source input. They are additive — every existing field keeps its meaning — but a reader
 * cannot reconstruct them from the bare node list, so they are derived here and pinned.
 */
describe('GET /runs/:runId run-data derivations', () => {
  function event(
    seq: number,
    nodeId: string,
    kind: CanvasStreamEvent['kind'],
    ts: number,
    payload: Record<string, unknown> = {},
    attempt = 1,
  ): CanvasStreamEvent {
    return { runId: 'run-1', nodeId, attempt, seq, ts, kind, payload };
  }

  function graph() {
    return {
      graphId: 'g-1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'entry',
          nodeType: 'artifact' as const,
          label: '需求入口',
          dataType: { media: 'text' as const, cardinality: 'single' as const },
          sourceInput: { value: '旧输入' },
        },
        {
          id: 'step-1',
          nodeType: 'step' as const,
          label: '改写',
          kind: 'skill' as const,
          executionTier: 'fast' as const,
          skillRef: { skillId: 'x', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
        {
          id: 'art-1',
          nodeType: 'artifact' as const,
          label: '产物',
          dataType: { media: 'markdown' as const, cardinality: 'single' as const },
        },
      ],
      edges: [
        { id: 'e1', source: 'entry', target: 'step-1', direction: 'artifact_to_step' as const, slot: 'in', kind: 'data' as const },
        { id: 'e2', source: 'step-1', target: 'art-1', direction: 'step_to_artifact' as const, slot: 'out', kind: 'data' as const },
      ],
    };
  }

  function chainFor(rows: unknown[]) {
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => Promise.resolve(rows),
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
    };
    return chain;
  }

  function harness(
    events: CanvasStreamEvent[] = [
      event(1, 'step-1', 'node_started', 1000),
      // An artifact node gets its own timing pair so the derivation can be measured directly.
      event(2, 'art-1', 'node_started', 2000),
      event(3, 'art-1', 'artifact_ready', 7000, { usage: { durationMs: 4800 }, artifactId: 'a1' }),
    ],
    over: {
      status?: string;
      executions?: Array<{ nodeId: string; state: string; attempt?: number }>;
      graph?: unknown;
      artifacts?: unknown[];
      workbench?: unknown;
      baseRunId?: string;
    } = {},
  ) {
    const runRow = {
      id: 'run-1',
      workspaceId: 'ws-test',
      graphId: 'g-1',
      graphVersion: 1,
      status: over.status ?? 'succeeded',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      graphSnapshot: over.graph ?? graph(),
      blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
      ...(over.baseRunId === undefined ? {} : { baseRunId: over.baseRunId }),
    };

    // Only the tables named here have rows; every other read (results, approvals) is empty
    // for this view. `artifacts` is opt-in so a case can give a node a primary product and
    // exercise the URLs derived from it. The `select(fields)` form is `runNumberFor`'s
    // `count(*)`; it goes through a self-join, so give it an `innerJoin` hop before resolving
    // a fixed ordinal. These cases do not assert the ordinal, but the query must not throw.
    const countChain = {
      from: () => countChain,
      innerJoin: () => countChain,
      where: () => Promise.resolve([{ total: 3 }]),
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve([{ total: 3 }]).then(resolve),
    };
    const db = {
      select: (fields?: unknown) => {
        if (fields !== undefined) return countChain;
        return {
          from: (table: unknown) =>
            table === runs
              ? chainFor([runRow])
              : table === nodeExecutions
                ? chainFor(over.executions ?? [])
                : table === artifactsTable
                  ? chainFor(over.artifacts ?? [])
                  : chainFor([]),
        };
      },
    };

    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db,
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: { replayAfterSeq: async () => events },
      storage: { getDownloadUrl: async () => 'http://127.0.0.1/x' },
      ...(over.workbench === undefined ? {} : { workbench: over.workbench }),
    } as unknown as Dependencies;

    return createApiRoutes(deps);
  }

  async function fetchNodes(
    events?: CanvasStreamEvent[],
    over?: Parameters<typeof harness>[1],
  ) {
    const app = harness(events, over);
    const response = await app.request(new Request('http://127.0.0.1/runs/run-1'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { nodes: Array<Record<string, unknown>> };
    return new Map(body.nodes.map((node) => [node['nodeId'] as string, node]));
  }

  async function fetchView(
    events?: CanvasStreamEvent[],
    over?: Parameters<typeof harness>[1],
  ) {
    const app = harness(events, over);
    const response = await app.request(new Request('http://127.0.0.1/runs/run-1'));
    expect(response.status).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  }

  function elementGraph() {
    return {
      graphId: 'g-element',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'list-src',
          nodeType: 'artifact' as const,
          label: '源列表',
          dataType: {
            media: 'json' as const,
            cardinality: 'list' as const,
            elementType: { media: 'json' as const, cardinality: 'single' as const },
          },
        },
        {
          id: 's-elem',
          nodeType: 'step' as const,
          label: '并发处理',
          kind: 'skill' as const,
          executionTier: 'fast' as const,
          skillRef: { skillId: 'x', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
        {
          id: 'a-mid',
          nodeType: 'artifact' as const,
          label: '结果列表',
          dataType: {
            media: 'json' as const,
            cardinality: 'list' as const,
            elementType: { media: 'json' as const, cardinality: 'single' as const },
          },
        },
      ],
      edges: [
        {
          id: 'e-src',
          source: 'list-src',
          target: 's-elem',
          direction: 'artifact_to_step' as const,
          slot: 'item',
          kind: 'data' as const,
          fanout: 'element' as const,
        },
        {
          id: 'e-mid',
          source: 's-elem',
          target: 'a-mid',
          direction: 'step_to_artifact' as const,
          slot: 'out',
          kind: 'data' as const,
        },
      ],
    };
  }

  function itemEvent(
    seq: number,
    nodeId: string,
    kind: CanvasStreamEvent['kind'],
    itemKey: string,
    payload: Record<string, unknown> = {},
  ): CanvasStreamEvent {
    return {
      runId: 'run-1',
      nodeId,
      attempt: 1,
      itemKey,
      seq,
      ts: seq,
      kind,
      payload: { ...payload, itemKey },
    } as CanvasStreamEvent;
  }

  it('names the run by the workflow ordinal `runNumberFor` returns', async () => {
    // The ordinal comes from `runNumberFor` (a SQL count over the whole workflow), not from
    // counting page rows, so the detail view and the history list agree on `Run #N`.
    const view = await fetchView();
    expect(view['runNumber']).toBe(3);
  });

  it('gives a step its upstream artifact ids and its own start time', async () => {
    const nodes = await fetchNodes();
    const step = nodes.get('step-1');
    expect(step?.['nodeType']).toBe('step');
    expect(step?.['inputArtifactNodeIds']).toEqual(['entry']);
    expect(step?.['startedAt']).toBe(new Date(1000).toISOString());
    // No terminal event lands under the step id, so the executed duration comes from usage.
    expect(step?.['finishedAt']).toBeUndefined();
    expect(step?.['durationMs']).toBe(4800);
  });

  it('gives an artifact its producing step and its own elapsed time', async () => {
    const nodes = await fetchNodes();
    const artifact = nodes.get('art-1');
    expect(artifact?.['nodeType']).toBe('artifact');
    expect(artifact?.['producerStepId']).toBe('step-1');
    expect(artifact?.['startedAt']).toBe(new Date(2000).toISOString());
    expect(artifact?.['finishedAt']).toBe(new Date(7000).toISOString());
    expect(artifact?.['durationMs']).toBe(5000);
    // An artifact node never carries the step-only upstream list.
    expect(artifact?.['inputArtifactNodeIds']).toBeUndefined();
  });

  it('marks a downstream artifact definitionStale when its upstream step changed in the draft', async () => {
    const snapshot = graph() as GraphIR;
    const draftGraph: GraphIR = {
      ...snapshot,
      nodes: snapshot.nodes.map((node) =>
        node.id === 'step-1' ? { ...node, config: { objective: 'changed' } } : node,
      ),
    };
    const nodes = await fetchNodes(undefined, {
      workbench: { load: async () => ({ graph: draftGraph }) },
    });
    // step-1 changed -> its produced artifact art-1 is stale; the upstream entry is not.
    expect(nodes.get('art-1')?.['definitionStale']).toBe(true);
    expect(nodes.get('entry')?.['definitionStale']).toBeUndefined();
  });

  it('leaves artifacts unmarked when the draft step definition is unchanged', async () => {
    const nodes = await fetchNodes(undefined, {
      workbench: { load: async () => ({ graph: graph() }) },
    });
    expect(nodes.get('art-1')?.['definitionStale']).toBeUndefined();
  });

  it('derives cacheSourceRunId from the cached artifact row for a cache hit', async () => {
    const nodes = await fetchNodes(
      [
        event(1, 'art-1', 'artifact_ready', 2000, {
          artifactId: 'cached-art-1',
          fromCache: true,
        }),
        event(2, 'art-1', 'artifact_ready', 2100, {
          artifactId: 'cached-art-1',
          fromCache: true,
          sourceRunId: 'run-origin',
        }),
      ],
      {
        artifacts: [
          {
            id: 'cached-art-1',
            workspaceId: 'ws-test',
            runId: 'run-origin',
            nodeId: 'art-1',
            attempt: 1,
            inputHash: 'hash-origin',
            type: 'markdown',
            summary: 'cached',
            storageUri: 'sl://local/cached.md',
            sizeBytes: 12,
            manifestUri: null,
            previewMeta: null,
            origin: 'run',
            itemKey: '',
            items: null,
            partial: false,
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ],
      },
    );
    const artifact = nodes.get('art-1');
    expect(artifact?.['fromCache']).toBe(true);
    expect(artifact?.['cacheSourceRunId']).toBe('run-origin');
  });

  it('does not mark a same-run replay event as fromCache (P0-4)', async () => {
    const nodes = await fetchNodes(
      [
        event(1, 'art-1', 'artifact_ready', 2000, {
          artifactId: 'own-art-1',
          fromCache: true,
          sourceRunId: 'run-1',
        }),
      ],
      {
        artifacts: [
          {
            id: 'own-art-1',
            workspaceId: 'ws-test',
            runId: 'run-1',
            nodeId: 'art-1',
            attempt: 1,
            inputHash: 'hash-own',
            type: 'markdown',
            summary: 'own',
            storageUri: 'sl://local/own.md',
            sizeBytes: 12,
            manifestUri: null,
            previewMeta: null,
            origin: 'run',
            itemKey: '',
            items: null,
            partial: false,
            createdAt: new Date('2026-01-01T00:00:00Z'),
          },
        ],
      },
    );
    const artifact = nodes.get('art-1');
    expect(artifact?.['fromCache']).toBeUndefined();
    expect(artifact?.['cacheSourceRunId']).toBeUndefined();
  });

  it('keeps a retried node’s timing inside the attempt it shows', async () => {
    // Attempt 1 failed; attempt 2 started and has not finished. The last start and the last
    // terminal belong to different attempts, so pairing them blindly produced a `finishedAt`
    // *before* the `startedAt` — the panel drew that as a negative duration.
    const running = await fetchNodes([
      event(1, 'step-1', 'node_started', 1000),
      event(2, 'step-1', 'node_failed', 2000, {}, 1),
      event(3, 'step-1', 'node_started', 5000, {}, 2),
    ]);
    const step = running.get('step-1');
    expect(step?.['attempt']).toBe(2);
    expect(step?.['startedAt']).toBe(new Date(5000).toISOString());
    expect(step?.['finishedAt']).toBeUndefined();

    // Once attempt 2 ends, both ends still come from attempt 2.
    const finished = await fetchNodes([
      event(1, 'step-1', 'node_started', 1000),
      event(2, 'step-1', 'node_failed', 2000, {}, 1),
      event(3, 'step-1', 'node_started', 5000, {}, 2),
      event(4, 'step-1', 'node_failed', 9000, {}, 2),
    ]);
    const done = finished.get('step-1');
    expect(done?.['attempt']).toBe(2);
    expect(done?.['startedAt']).toBe(new Date(5000).toISOString());
    expect(done?.['finishedAt']).toBe(new Date(9000).toISOString());
    expect(done?.['durationMs']).toBe(4000);
  });

  it('carries an entry artifact’s source input and no producing step', async () => {
    const nodes = await fetchNodes();
    const entry = nodes.get('entry');
    expect(entry?.['entrySourceInput']).toEqual({ value: '旧输入' });
    expect(entry?.['producerStepId']).toBeUndefined();
  });

  it('derives an entry artifact as succeeded, never the queued it starts as', async () => {
    // The entry emits no events (no step writes it), so the old derivation read `queued` and
    // the canvas pulsing “等待生成…” forever. It must land on a non-busy state.
    const nodes = await fetchNodes();
    const entry = nodes.get('entry');
    expect(entry?.['state']).toBe('succeeded');
    expect(entry?.['state']).not.toBe('queued');
    expect(entry?.['state']).not.toBe('running');
  });

  it('closes a product card with its failed producing step', async () => {
    // The step's terminal event lands under `step-1`; `art-1` never logs anything. It must
    // borrow the failure and stop spinning instead of sitting at `queued`.
    const nodes = await fetchNodes(
      [
        event(1, 'step-1', 'node_started', 1000),
        event(2, 'step-1', 'node_failed', 2000, { error: 'sandbox exited 1' }),
      ],
      { status: 'failed' },
    );
    expect(nodes.get('art-1')?.['state']).toBe('failed');
    expect(nodes.get('entry')?.['state']).toBe('succeeded');
  });

  it('leaves no card busy once the run is terminal (aborted, no events)', async () => {
    // An abort can catch the run before any wave emits an event. Every node would derive
    // `queued`; the terminal invariant closes them so nothing spins on a dead run.
    const nodes = await fetchNodes([], { status: 'aborted' });
    for (const node of nodes.values()) {
      expect(node['state']).not.toBe('queued');
      expect(node['state']).not.toBe('running');
    }
    expect(nodes.get('entry')?.['state']).toBe('succeeded');
  });

  it('overrides a stale running execution row so a terminal entry does not spin', async () => {
    // Very old rows can carry `node_executions.state = running`; the read-only fallback must
    // not let that overwrite the entry's at-rest derivation.
    const nodes = await fetchNodes(undefined, {
      status: 'succeeded',
      executions: [{ nodeId: 'entry', state: 'running', attempt: 1 }],
    });
    expect(nodes.get('entry')?.['state']).toBe('succeeded');
  });

  it('ignores a loop edge when borrowing a product state from its real producer', async () => {
    // A loop edge points from the checking step back at the artifact to redo, so it is also
    // `step_to_artifact`. Only the `data` edge is the real producer: the skipped producer must
    // win, not the failing loop checker, so the product closes as skipped rather than failed.
    const loopGraph = {
      graphId: 'g-loop',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        { id: 'entry', nodeType: 'artifact', label: '入口', dataType: { media: 'text', cardinality: 'single' }, sourceInput: { value: 'v' } },
        { id: 'step-a', nodeType: 'step', label: 'real', kind: 'skill', executionTier: 'fast', skillRef: { skillId: 'a', skillVersion: '1' }, inputs: [], outputs: [], config: {}, budget: { maxTokens: 1 } },
        { id: 'step-b', nodeType: 'step', label: 'loop', kind: 'skill', executionTier: 'fast', skillRef: { skillId: 'b', skillVersion: '1' }, inputs: [], outputs: [], config: {}, budget: { maxTokens: 1 } },
        { id: 'art', nodeType: 'artifact', label: '产物', dataType: { media: 'markdown', cardinality: 'single' } },
      ],
      edges: [
        { id: 'e1', source: 'entry', target: 'step-a', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
        { id: 'e2', source: 'step-a', target: 'art', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
        { id: 'e3', source: 'step-b', target: 'art', direction: 'step_to_artifact', slot: 'redo', kind: 'loop' },
      ],
    };
    const nodes = await fetchNodes(
      [
        event(1, 'step-a', 'node_started', 1000),
        event(2, 'step-a', 'node_skipped', 2000, { reason: 'not_reachable' }),
        event(3, 'step-b', 'node_started', 3000),
        event(4, 'step-b', 'node_failed', 4000, { error: 'loop check failed' }),
      ],
      { status: 'failed', graph: loopGraph },
    );
    expect(nodes.get('art')?.['state']).toBe('skipped');
    expect(nodes.get('entry')?.['state']).toBe('succeeded');
  });

  it('drops a dead decision on an already-terminal run instead of leaving it waiting', async () => {
    // A checkpoint still unanswered after the run was aborted is a dead wait: the card must
    // take the run outcome and lose its decision prompt, not sit in 待拍板 on a dead run.
    const nodes = await fetchNodes(
      [
        event(1, 'step-1', 'node_started', 1000),
        event(2, 'art-1', 'checkpoint_waiting', 2000),
      ],
      { status: 'aborted' },
    );
    const art = nodes.get('art-1');
    expect(art?.['state']).toBe('aborted');
    expect(art?.['awaitingApproval']).toBeUndefined();
  });

  // AC-4 (Issue #67): every primary artifact kind gets a save-as `downloadUrl`, while the
  // inline `artifactUrl` stays limited to browser-fetchable media. A json/markdown/text
  // product previously had neither — `artifactUrl` was undefined by design for text kinds —
  // so its card download button stayed permanently disabled.
  function primaryRow(
    type: 'json' | 'markdown' | 'text' | 'image' | 'video',
    storageUri = `sl://local/ws/ws-test/runs/run-1/art-1/1/artifact.${type}`,
  ) {
    return {
      id: 'a1',
      runId: 'run-1',
      workspaceId: 'ws-test',
      nodeId: 'art-1',
      attempt: 1,
      inputHash: 'h',
      type,
      summary: '产物',
      storageUri,
      sizeBytes: 12,
      origin: 'run',
      manifestUri: null,
      previewMeta: null,
    };
  }

  const EXT: Record<'json' | 'markdown' | 'text', string> = {
    json: 'json',
    markdown: 'md',
    text: 'txt',
  } as const;

  it.each(['json', 'markdown', 'text'] as const)(
    'gives a %s primary artifact a downloadUrl but no inline artifactUrl',
    async (type) => {
      const nodes = await fetchNodes(undefined, { artifacts: [primaryRow(type)] });
      const art = nodes.get('art-1');
      const url = art?.['downloadUrl'] as string;
      expect(url).toContain('download=1');
      // The name is the node label (`产物`) plus the canonical extension for the kind.
      expect(decodeURIComponent(url)).toContain(`name=产物.${EXT[type]}`);
      // The inline field keeps its old, narrower meaning: absent for text kinds.
      expect(art?.['artifactUrl']).toBeUndefined();
    },
  );

  it.each(['image', 'video'] as const)(
    'gives an %s primary artifact both artifactUrl and downloadUrl',
    async (type) => {
      const nodes = await fetchNodes(undefined, { artifacts: [primaryRow(type)] });
      const art = nodes.get('art-1');
      // Browser-fetchable media still get the inline URL, unchanged.
      expect(art?.['artifactUrl']).toBeDefined();
      const url = art?.['downloadUrl'] as string;
      expect(url).toContain('download=1');
      expect(decodeURIComponent(url)).toContain(`name=产物.${type === 'image' ? 'png' : 'mp4'}`);
    },
  );

  it('leaves downloadUrl undefined for a node with no primary artifact', async () => {
    const nodes = await fetchNodes();
    expect(nodes.get('entry')?.['downloadUrl']).toBeUndefined();
    expect(nodes.get('step-1')?.['downloadUrl']).toBeUndefined();
    expect(nodes.get('art-1')?.['downloadUrl']).toBeUndefined();
  });

  it('keeps a concurrent step/artifact running on an item cache hit and marks no parent cache', async () => {
    const events: CanvasStreamEvent[] = [
      itemEvent(1, 'a-mid', 'artifact_ready', 'e1', {
        fromCache: true,
        artifactId: 'old-item-a',
      }),
      ...Array.from({ length: 6 }, (_, index) =>
        itemEvent(index + 2, 's-elem', 'node_started', `e${String(index + 2)}`),
      ),
    ];
    const itemRow = {
      id: 'old-item-a',
      workspaceId: 'ws-test',
      runId: 'run-1',
      nodeId: 'a-mid',
      attempt: 1,
      inputHash: 'hash-item-e1',
      type: 'json',
      summary: 'item e1',
      storageUri: 'sl://local/ws/ws-test/runs/run-1/a-mid/e1.json',
      sizeBytes: 10,
      manifestUri: null,
      previewMeta: null,
      origin: 'run',
      itemKey: 'e1',
      items: null,
      partial: false,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    const view = await fetchView(events, {
      status: 'queued',
      graph: elementGraph(),
      artifacts: [itemRow],
    });
    expect(view['status']).toBe('running');
    const nodes = new Map(
      (view['nodes'] as Array<Record<string, unknown>>).map((node) => [node['nodeId'], node]),
    );
    expect(nodes.get('s-elem')?.['state']).toBe('running');
    expect(nodes.get('a-mid')?.['state']).toBe('running');
    expect(nodes.get('a-mid')?.['fromCache']).toBeUndefined();
    expect(nodes.get('s-elem')?.['fromCache']).toBeUndefined();
  });

  it('reads the aggregate artifact event, not item hits, for the parent cache flag', async () => {
    const events: CanvasStreamEvent[] = [
      itemEvent(1, 'a-mid', 'artifact_ready', 'e1', { fromCache: true, artifactId: 'old-item-a' }),
      { ...event(2, 'a-mid', 'artifact_ready', 2000, { fromCache: false, artifactId: 'agg-a' }) },
    ];
    const fresh = await fetchView(events, {
      status: 'queued',
      graph: elementGraph(),
      artifacts: [
        {
          id: 'agg-a',
          workspaceId: 'ws-test',
          runId: 'run-1',
          nodeId: 'a-mid',
          attempt: 1,
          inputHash: 'hash-agg',
          type: 'json',
          summary: 'aggregate',
          storageUri: 'sl://local/ws/ws-test/runs/run-1/a-mid/agg.json',
          sizeBytes: 10,
          manifestUri: null,
          previewMeta: null,
          origin: 'run',
          itemKey: '',
          items: null,
          partial: false,
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
    });
    const freshNodes = new Map(
      (fresh['nodes'] as Array<Record<string, unknown>>).map((node) => [node['nodeId'], node]),
    );
    expect(fresh['status']).toBe('succeeded');
    expect(freshNodes.get('a-mid')?.['fromCache']).toBeUndefined();

    const cached = await fetchView(
      [
        itemEvent(1, 'a-mid', 'artifact_ready', 'e1', { fromCache: true, artifactId: 'old-item-a' }),
        event(2, 'a-mid', 'artifact_ready', 2000, {
          fromCache: true,
          artifactId: 'agg-cached',
          sourceRunId: 'run-origin',
        }),
      ],
      { status: 'queued', graph: elementGraph() },
    );
    const cachedNodes = new Map(
      (cached['nodes'] as Array<Record<string, unknown>>).map((node) => [node['nodeId'], node]),
    );
    expect(cached['status']).toBe('succeeded');
    expect(cachedNodes.get('a-mid')?.['fromCache']).toBe(true);
    expect(cachedNodes.get('a-mid')?.['cacheSourceRunId']).toBe('run-origin');
  });

  it('drops a same-run aggregate replay cache hit even after an item cache hit', async () => {
    const view = await fetchView(
      [
        itemEvent(1, 'a-mid', 'artifact_ready', 'e1', { fromCache: true, artifactId: 'old-item-a' }),
        event(2, 'a-mid', 'artifact_ready', 2000, {
          fromCache: true,
          artifactId: 'own-agg',
          sourceRunId: 'run-1',
        }),
      ],
      { status: 'queued', graph: elementGraph() },
    );
    const nodes = new Map(
      (view['nodes'] as Array<Record<string, unknown>>).map((node) => [node['nodeId'], node]),
    );
    expect(nodes.get('a-mid')?.['fromCache']).toBeUndefined();
    expect(nodes.get('a-mid')?.['cacheSourceRunId']).toBeUndefined();
  });

  it('passes through baseRunId for a resumed/derived run (Issue #203)', async () => {
    const view = await fetchView([], { status: 'succeeded', baseRunId: 'run-parent' });
    expect(view['baseRunId']).toBe('run-parent');
  });
});

/**
 * The history switcher and the run detail must read the same run the same way.
 *
 * Both derive the run status rather than reading the stored column, and both used to derive
 * it per node from that node's own events. The interpreter emits a step's terminal event
 * under the *artifact* the step fills, so the detail — which borrows the artifact's state for
 * its producing step — said `succeeded` while the switcher still said `运行中`. The answer to
 * an approval drifted too: a rejection re-opens the checkpoint as the next attempt, and
 * matching decisions by node id alone read the fresh wait as answered.
 *
 * Each case drives both `/runs` and `/runs/:runId` against one stubbed world, so the
 * assertion is about the two routes agreeing as well as about the value itself.
 */
describe('run status across the history list and the detail view', () => {
  type StreamEvent = {
    runId: string;
    nodeId: string;
    attempt: number;
    itemKey?: string;
    seq: number;
    ts: number;
    kind: CanvasStreamEvent['kind'];
    payload: Record<string, unknown>;
  };

  function event(
    seq: number,
    nodeId: string,
    kind: CanvasStreamEvent['kind'],
    attempt = 1,
    payload: Record<string, unknown> = {},
  ): StreamEvent {
    return { runId: 'run-1', nodeId, attempt, seq, ts: seq, kind, payload };
  }

  function stepGraph() {
    return {
      graphId: 'g-1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'step-1',
          nodeType: 'step' as const,
          label: '改写',
          kind: 'skill' as const,
          executionTier: 'fast' as const,
          skillRef: { skillId: 'x', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
        {
          id: 'art-1',
          nodeType: 'artifact' as const,
          label: '产物',
          dataType: { media: 'markdown' as const, cardinality: 'single' as const },
        },
      ],
      edges: [
        { id: 'e1', source: 'step-1', target: 'art-1', direction: 'step_to_artifact' as const, slot: 'out', kind: 'data' as const },
      ],
    };
  }

  function elementGraph() {
    return {
      graphId: 'g-1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        { id: 'list-src', nodeType: 'artifact' as const, label: '源列表', dataType: { media: 'json' as const, cardinality: 'list' as const, elementType: { media: 'json' as const, cardinality: 'single' as const } } },
        { id: 's-elem', nodeType: 'step' as const, label: '并发', kind: 'skill' as const, executionTier: 'fast' as const, skillRef: { skillId: 'x', skillVersion: '1' }, inputs: [], outputs: [], config: {}, budget: { maxTokens: 1 } },
        { id: 'a-mid', nodeType: 'artifact' as const, label: '结果', dataType: { media: 'json' as const, cardinality: 'list' as const, elementType: { media: 'json' as const, cardinality: 'single' as const } } },
      ],
      edges: [
        { id: 'e-src', source: 'list-src', target: 's-elem', direction: 'artifact_to_step' as const, slot: 'item', kind: 'data' as const, fanout: 'element' as const },
        { id: 'e-mid', source: 's-elem', target: 'a-mid', direction: 'step_to_artifact' as const, slot: 'out', kind: 'data' as const },
      ],
    };
  }

  function chainFor(rows: unknown[]) {
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      offset: () => chain,
      // The history list groups insight trigger counts per run (Issue #68); this harness
      // creates no insights, so the group resolves empty.
      groupBy: () => Promise.resolve(rows),
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
    };
    return chain;
  }

  function appFor(options: {
    storedStatus: string;
    events: StreamEvent[];
    approvalRows?: Array<{ nodeId: string; attempt: number; decision: string; itemKey?: string }>;
    graphSnapshot?: unknown;
    artifactRows?: unknown[];
  }) {
    const runRow = {
      id: 'run-1',
      workspaceId: 'ws-test',
      graphId: 'g-1',
      graphVersion: 1,
      status: options.storedStatus,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      graphSnapshot: options.graphSnapshot ?? stepGraph(),
      blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
    };
    const approvalRows = options.approvalRows ?? [];
    // `runNumberFor` is the only read that passes a column map with `total` in it.
    const countChain = {
      from: () => countChain,
      innerJoin: () => countChain,
      where: () => Promise.resolve([{ total: 1 }]),
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve([{ total: 1 }]).then(resolve),
    };
    const db = {
      select: (fields?: Record<string, unknown>) => {
        if (fields !== undefined && 'total' in fields) return countChain;
        // The stalled-run sweep asks for `{ id }`; it must stay empty, or the row under test
        // would be rewritten to `failed` between the two reads.
        if (fields !== undefined) return chainFor([]);
        return {
          from: (table: unknown) =>
            chainFor(
              table === runs
                ? [runRow]
                : table === approvals
                  ? approvalRows
                  : table === artifactsTable
                    ? (options.artifactRows ?? [])
                    : [],
            ),
        };
      },
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    };
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db,
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: { replayAfterSeq: async () => options.events },
      storage: { getDownloadUrl: async () => 'http://127.0.0.1/x' },
    } as unknown as Dependencies;
    return createApiRoutes(deps);
  }

  async function statuses(options: {
    storedStatus: string;
    events: StreamEvent[];
    approvalRows?: Array<{ nodeId: string; attempt: number; decision: string; itemKey?: string }>;
    graphSnapshot?: unknown;
    artifactRows?: unknown[];
  }) {
    const app = appFor(options);
    const detailResponse = await app.request(new Request('http://127.0.0.1/runs/run-1'));
    expect(detailResponse.status).toBe(200);
    const detail = (await detailResponse.json()) as { status: string };

    const historyResponse = await app.request(
      new Request('http://127.0.0.1/runs?graphId=g-1&limit=10'),
    );
    expect(historyResponse.status).toBe(200);
    const history = (await historyResponse.json()) as {
      runs: Array<{ runId: string; status: string; pendingApprovals: number }>;
    };
    expect(history.runs).toHaveLength(1);
    return { detail: detail.status, history: history.runs[0]! };
  }

  it('agrees that a step finished, and so did the run, when only its artifact went terminal', async () => {
    // The step never logs a terminal event of its own; the `artifact_ready` is emitted under
    // `art-1`. The pre-fix history read the step as `running` and the run as 运行中.
    const { detail, history } = await statuses({
      storedStatus: 'queued',
      events: [
        event(1, 'step-1', 'node_queued'),
        event(2, 'step-1', 'node_started'),
        event(3, 'art-1', 'artifact_ready'),
      ],
    });

    expect(history.status).toBe('succeeded');
    expect(detail).toBe(history.status);
    expect(history.pendingApprovals).toBe(0);
  });

  it('agrees a cached concurrent item does not finish the step or run, with no parent cache flag', async () => {
    const events: StreamEvent[] = [
      { runId: 'run-1', nodeId: 'a-mid', attempt: 1, itemKey: 'e1', seq: 1, ts: 1, kind: 'artifact_ready', payload: { fromCache: true, artifactId: 'old-item-a', itemKey: 'e1' } },
      ...Array.from({ length: 6 }, (_, index) => ({
        runId: 'run-1',
        nodeId: 's-elem',
        attempt: 1,
        itemKey: `e${String(index + 2)}`,
        seq: index + 2,
        ts: index + 2,
        kind: 'node_started' as const,
        payload: { itemKey: `e${String(index + 2)}` },
      })),
    ];
    const itemRow = {
      id: 'old-item-a', workspaceId: 'ws-test', runId: 'run-1', nodeId: 'a-mid',
      attempt: 1, inputHash: 'h-item', type: 'json', summary: 'item',
      storageUri: 'sl://local/x.json', sizeBytes: 1, manifestUri: null, previewMeta: null,
      origin: 'run', itemKey: 'e1', items: null, partial: false,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    const app = appFor({
      storedStatus: 'queued',
      events,
      graphSnapshot: elementGraph(),
      artifactRows: [itemRow],
    });
    const detailResponse = await app.request(new Request('http://127.0.0.1/runs/run-1'));
    expect(detailResponse.status).toBe(200);
    const detail = (await detailResponse.json()) as {
      status: string;
      nodes: Array<Record<string, unknown>>;
    };
    const byId = new Map(detail.nodes.map((node) => [node['nodeId'], node]));
    expect(detail.status).toBe('running');
    expect(byId.get('s-elem')?.['state']).toBe('running');
    expect(byId.get('a-mid')?.['state']).toBe('running');
    expect(byId.get('a-mid')?.['fromCache']).toBeUndefined();

    const historyResponse = await app.request(
      new Request('http://127.0.0.1/runs?graphId=g-1&limit=10'),
    );
    expect(historyResponse.status).toBe(200);
    const history = (await historyResponse.json()) as {
      runs: Array<{ status: string; pendingApprovals: number }>;
    };
    expect(history.runs[0]?.status).toBe('running');
    expect(history.runs[0]?.pendingApprovals).toBe(0);
  });

  it('agrees a concurrent item awaiting approval keeps both views waiting and counts every item', async () => {
    const events: StreamEvent[] = [
      { runId: 'run-1', nodeId: 'a-mid', attempt: 1, itemKey: 'e1', seq: 1, ts: 1, kind: 'artifact_ready', payload: { fromCache: false, artifactId: 'fresh-e1', itemKey: 'e1' } },
      { runId: 'run-1', nodeId: 'a-mid', attempt: 1, itemKey: 'e2', seq: 2, ts: 2, kind: 'checkpoint_waiting', payload: { checkpointKind: 'stalled', itemKey: 'e2' } },
      { runId: 'run-1', nodeId: 'a-mid', attempt: 1, itemKey: 'e3', seq: 3, ts: 3, kind: 'checkpoint_waiting', payload: { checkpointKind: 'stalled', itemKey: 'e3' } },
      { runId: 'run-1', nodeId: 's-elem', attempt: 1, itemKey: 'e4', seq: 4, ts: 4, kind: 'node_started', payload: { itemKey: 'e4' } },
    ];
    const { detail, history } = await statuses({
      storedStatus: 'queued',
      events,
      graphSnapshot: elementGraph(),
    });
    expect(detail).toBe('waiting_approval');
    expect(history.status).toBe('waiting_approval');
    expect(history.pendingApprovals).toBe(2);

    const answered = await statuses({
      storedStatus: 'queued',
      events,
      graphSnapshot: elementGraph(),
      approvalRows: [
        { nodeId: 'a-mid', itemKey: 'e2', attempt: 1, decision: 'approve' },
        { nodeId: 'a-mid', itemKey: 'e3', attempt: 1, decision: 'approve' },
      ],
    });
    expect(answered.detail).toBe('running');
    expect(answered.history.status).toBe('running');
    expect(answered.history.pendingApprovals).toBe(0);
  });

  it('agrees a pending wait with a whole aggregate artifact_ready stays waiting in both views', async () => {
    const aggregateRow = {
      id: 'agg-1', workspaceId: 'ws-test', runId: 'run-1', nodeId: 'art-1',
      attempt: 1, inputHash: 'h-agg', type: 'markdown', summary: 'aggregate',
      storageUri: 'sl://local/ws/ws-test/runs/run-1/art-1/agg.md', sizeBytes: 10,
      manifestUri: null, previewMeta: null, origin: 'run', itemKey: '',
      items: null, partial: false, createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    const { detail, history } = await statuses({
      storedStatus: 'running',
      events: [
        event(1, 'art-1', 'checkpoint_waiting', 1, { checkpointKind: 'stalled' }),
        event(2, 'art-1', 'artifact_ready', 1, { fromCache: false, artifactId: 'agg-1' }),
      ],
      graphSnapshot: stepGraph(),
      artifactRows: [aggregateRow],
    });
    expect(detail).toBe('waiting_approval');
    expect(history.status).toBe('waiting_approval');
    expect(history.pendingApprovals).toBe(1);
  });

  it('drops a dead wait after the run is aborted in both detail and history', async () => {
    const { detail, history } = await statuses({
      storedStatus: 'aborted',
      events: [
        event(1, 'step-1', 'node_started', 1),
        event(2, 'art-1', 'checkpoint_waiting', 1, { checkpointKind: 'stalled' }),
      ],
      graphSnapshot: stepGraph(),
    });
    expect(detail).toBe('aborted');
    expect(history.status).toBe('aborted');
    expect(history.pendingApprovals).toBe(0);
  });

  it('agrees a retry after a higher-attempt aggregate keeps detail and history running', async () => {
    const events: StreamEvent[] = [
      { runId: 'run-1', nodeId: 'a-mid', attempt: 3, itemKey: 'e1', seq: 1, ts: 1, kind: 'artifact_ready', payload: { fromCache: false, artifactId: 'a1', itemKey: 'e1' } },
      event(2, 'a-mid', 'artifact_ready', 3, { fromCache: false, artifactId: 'agg' }),
      { runId: 'run-1', nodeId: 's-elem', attempt: 2, itemKey: 'e2', seq: 3, ts: 3, kind: 'node_started', payload: { itemKey: 'e2' } },
    ];
    const { detail, history } = await statuses({
      storedStatus: 'queued',
      events,
      graphSnapshot: elementGraph(),
    });
    expect(detail).toBe('running');
    expect(history.status).toBe('running');
  });

  it('agrees an attempt-1 aggregate closes detail and history after an attempt-2 item failure', async () => {
    const events: StreamEvent[] = [
      { runId: 'run-1', nodeId: 's-elem', attempt: 1, itemKey: 'e1', seq: 1, ts: 1, kind: 'node_started', payload: { itemKey: 'e1' } },
      { runId: 'run-1', nodeId: 'a-mid', attempt: 1, itemKey: 'e1', seq: 2, ts: 2, kind: 'artifact_ready', payload: { fromCache: false, artifactId: 'a1', itemKey: 'e1' } },
      { runId: 'run-1', nodeId: 'a-mid', attempt: 1, itemKey: 'e1', seq: 3, ts: 3, kind: 'checkpoint_waiting', payload: { itemKey: 'e1' } },
      { runId: 'run-1', nodeId: 'a-mid', attempt: 1, itemKey: 'e1', seq: 4, ts: 4, kind: 'node_failed', payload: { reason: 'rejected', itemKey: 'e1' } },
      { runId: 'run-1', nodeId: 's-elem', attempt: 2, itemKey: 'e1', seq: 5, ts: 5, kind: 'node_started', payload: { itemKey: 'e1' } },
      { runId: 'run-1', nodeId: 's-elem', attempt: 2, itemKey: 'e1', seq: 6, ts: 6, kind: 'node_failed', payload: { error: 'boom', itemKey: 'e1' } },
      event(7, 'a-mid', 'artifact_ready', 1, { fromCache: false, artifactId: 'agg', partial: true }),
    ];
    const { detail, history } = await statuses({
      storedStatus: 'queued',
      events,
      graphSnapshot: elementGraph(),
      approvalRows: [{ nodeId: 'a-mid', itemKey: 'e1', attempt: 1, decision: 'reject' }],
    });
    expect(detail).toBe('succeeded');
    expect(history.status).toBe('succeeded');
  });

  it('keeps a human-relayed artifact succeeded when its producer is skipped as relayed', async () => {
    const app = appFor({
      storedStatus: 'queued',
      events: [
        event(1, 'art-1', 'artifact_ready', 1, { fromCache: false, artifactId: 'relay-a' }),
        event(2, 'step-1', 'node_skipped', 1, { reason: 'relayed' }),
      ],
      graphSnapshot: stepGraph(),
    });
    const detailResponse = await app.request(new Request('http://127.0.0.1/runs/run-1'));
    expect(detailResponse.status).toBe(200);
    const detail = (await detailResponse.json()) as {
      status: string;
      nodes: Array<Record<string, unknown>>;
    };
    const byId = new Map(detail.nodes.map((node) => [node['nodeId'], node]));
    expect(byId.get('art-1')?.['state']).toBe('succeeded');
    expect(byId.get('step-1')?.['state']).toBe('skipped');
    expect(detail.status).toBe('succeeded');
  });

  it('agrees a concurrent rejected item retry keeps detail and history running', async () => {
    const events: StreamEvent[] = [
      { runId: 'run-1', nodeId: 's-elem', attempt: 1, itemKey: 'e1', seq: 1, ts: 1, kind: 'node_started', payload: { itemKey: 'e1' } },
      { runId: 'run-1', nodeId: 'a-mid', attempt: 1, itemKey: 'e1', seq: 2, ts: 2, kind: 'artifact_ready', payload: { fromCache: false, artifactId: 'a1', itemKey: 'e1' } },
      { runId: 'run-1', nodeId: 'a-mid', attempt: 1, itemKey: 'e1', seq: 3, ts: 3, kind: 'checkpoint_waiting', payload: { itemKey: 'e1' } },
      { runId: 'run-1', nodeId: 'a-mid', attempt: 1, itemKey: 'e1', seq: 4, ts: 4, kind: 'node_failed', payload: { reason: 'rejected', itemKey: 'e1' } },
      { runId: 'run-1', nodeId: 's-elem', attempt: 2, itemKey: 'e1', seq: 5, ts: 5, kind: 'node_started', payload: { itemKey: 'e1' } },
    ];
    const { detail, history } = await statuses({
      storedStatus: 'queued',
      events,
      graphSnapshot: elementGraph(),
      approvalRows: [{ nodeId: 'a-mid', itemKey: 'e1', attempt: 1, decision: 'reject' }],
    });
    expect(detail).toBe('running');
    expect(history.status).toBe('running');
  });

  it('agrees a concurrent partial failure with a running sibling stays running', async () => {
    const events: StreamEvent[] = [
      { runId: 'run-1', nodeId: 's-elem', attempt: 1, itemKey: 'e1', seq: 1, ts: 1, kind: 'node_started', payload: { itemKey: 'e1' } },
      { runId: 'run-1', nodeId: 's-elem', attempt: 1, itemKey: 'e1', seq: 2, ts: 2, kind: 'node_failed', payload: { error: 'boom', itemKey: 'e1' } },
      { runId: 'run-1', nodeId: 's-elem', attempt: 1, itemKey: 'e2', seq: 3, ts: 3, kind: 'node_started', payload: { itemKey: 'e2' } },
    ];
    const { detail, history } = await statuses({
      storedStatus: 'queued',
      events,
      graphSnapshot: elementGraph(),
    });
    expect(detail).toBe('running');
    expect(history.status).toBe('running');
  });

  it('agrees that a rejected-then-reopened checkpoint still waits, against one pending approval', async () => {
    // Attempt 1 was rejected, so `approvals` holds a row for (art-1, 1); attempt 2 is parked
    // on a new `checkpoint_waiting`. Node-id-only matching read that fresh wait as answered.
    const { detail, history } = await statuses({
      storedStatus: 'running',
      events: [
        event(1, 'step-1', 'node_queued', 1),
        event(2, 'step-1', 'node_started', 1),
        event(3, 'art-1', 'artifact_ready', 1),
        event(4, 'art-1', 'checkpoint_waiting', 1),
        event(5, 'art-1', 'node_failed', 1, { reason: 'rejected' }),
        event(6, 'step-1', 'node_started', 2),
        event(7, 'art-1', 'artifact_ready', 2),
        event(8, 'art-1', 'checkpoint_waiting', 2),
      ],
      approvalRows: [{ nodeId: 'art-1', attempt: 1, decision: 'reject' }],
    });

    expect(history.status).toBe('waiting_approval');
    expect(detail).toBe(history.status);
    // The status and the badge are the same question: a run that waits must count one.
    expect(history.pendingApprovals).toBe(1);
  });
});

/**
 * The canvas restores an edit back to the AI original, so the run view has to name that
 * original. It is derived from the rows already read for the run (no extra query), and only
 * when a real AI row exists — product rule 7 forbids fabricating one from the input hash.
 */
describe('GET /runs/:runId exposes the AI original behind a manual edit', () => {
  function graph() {
    return {
      graphId: 'g-1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'entry',
          nodeType: 'artifact' as const,
          label: '入口',
          dataType: { media: 'text' as const, cardinality: 'single' as const },
          sourceInput: { value: 'v' },
        },
        {
          id: 'step-1',
          nodeType: 'step' as const,
          label: '画图',
          kind: 'skill' as const,
          executionTier: 'fast' as const,
          skillRef: { skillId: 'x', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
        {
          id: 'art-1',
          nodeType: 'artifact' as const,
          label: '产物',
          dataType: { media: 'image' as const, cardinality: 'single' as const },
        },
      ],
      edges: [
        { id: 'e1', source: 'entry', target: 'step-1', direction: 'artifact_to_step' as const, slot: 'in', kind: 'data' as const },
        { id: 'e2', source: 'step-1', target: 'art-1', direction: 'step_to_artifact' as const, slot: 'out', kind: 'data' as const },
      ],
    };
  }

  function makeChain(rows: unknown[]) {
    const c: Record<string, unknown> = {
      from: () => c,
      where: () => c,
      orderBy: () => c,
      limit: () => Promise.resolve(rows),
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
    };
    return c;
  }

  function harness(artifactRows: Array<Record<string, unknown>>) {
    const runRow = {
      id: 'run-1',
      workspaceId: 'ws-test',
      graphId: 'g-1',
      graphVersion: 1,
      status: 'succeeded',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      graphSnapshot: graph(),
      blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
    };
    const countChain: Record<string, unknown> = {
      from: () => countChain,
      innerJoin: () => countChain,
      where: () => Promise.resolve([{ total: 3 }]),
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve([{ total: 3 }]).then(resolve),
    };
    const db = {
      select: (fields?: unknown) => {
        if (fields !== undefined) return countChain;
        return {
          from: (table: unknown) => {
            if (table === runs) return makeChain([runRow]);
            if (table === artifactsTable) return makeChain(artifactRows);
            return makeChain([]);
          },
        };
      },
    };
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db,
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: { replayAfterSeq: async () => [] },
      storage: {
        getDownloadUrl: async (key: string) => `http://127.0.0.1/dl/${key}?sig=1`,
      },
    } as unknown as Dependencies;
    return createApiRoutes(deps);
  }

  function artifactRow(overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      id: 'ai-1',
      workspaceId: 'ws-test',
      runId: 'run-1',
      nodeId: 'art-1',
      attempt: 1,
      inputHash: 'hash',
      type: 'image',
      summary: 'ai draft',
      storageUri: 'sl://local/ai.png',
      sizeBytes: 10,
      manifestUri: null,
      previewMeta: null,
      origin: 'run',
      createdAt: new Date(),
      ...overrides,
    };
  }

  async function artNode(artifactRows: Array<Record<string, unknown>>) {
    const app = harness(artifactRows);
    const response = await app.request(new Request('http://127.0.0.1/runs/run-1'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { nodes: Array<Record<string, unknown>> };
    return body.nodes.find((node) => node['nodeId'] === 'art-1');
  }

  it('names the AI row and a download URL when a manual edit is the shown version', async () => {
    const node = await artNode([
      artifactRow({ id: 'ai-1', origin: 'run', storageUri: 'sl://local/ai.png' }),
      artifactRow({
        id: 'manual-1',
        origin: 'manual',
        storageUri: 'sl://local/manual.png',
        summary: 'edited',
      }),
    ]);

    // The card shows the manual edit...
    expect((node?.['artifact'] as { artifactId: string }).artifactId).toBe('manual-1');
    // ...and points back at the AI original it can be restored to.
    expect(node?.['aiOriginalArtifactId']).toBe('ai-1');
    expect(node?.['aiOriginalArtifactUrl']).toBe('/dl/ai.png?sig=1');
  });

  it('leaves the AI original unset on a pure relay (no AI row to restore to)', async () => {
    const node = await artNode([
      artifactRow({
        id: 'relay-1',
        origin: 'human_relay',
        storageUri: 'sl://local/relay.png',
      }),
    ]);

    expect((node?.['artifact'] as { artifactId: string }).artifactId).toBe('relay-1');
    expect(node?.['aiOriginalArtifactId']).toBeUndefined();
    expect(node?.['aiOriginalArtifactUrl']).toBeUndefined();
  });
});

/**
 * Skip a failed step and continue downstream from an operator-supplied artifact.
 *
 * The step is not required to have produced a (failed) artifact row first: a step that
 * fails before it records anything has no row, and that is exactly when this is needed.
 */
describe('POST /runs/:runId/nodes/:nodeId/relay', () => {
  function graph() {
    return {
      graphId: 'g-1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'a-topic',
          nodeType: 'artifact' as const,
          label: '入口',
          dataType: { media: 'text' as const, cardinality: 'single' as const },
          sourceInput: { value: 'v' },
        },
        {
          id: 's-draft',
          nodeType: 'step' as const,
          label: '写稿',
          kind: 'skill' as const,
          executionTier: 'fast' as const,
          skillRef: { skillId: 'x', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
        {
          id: 'a-draft',
          nodeType: 'artifact' as const,
          label: '草稿',
          dataType: { media: 'markdown' as const, cardinality: 'single' as const },
        },
        {
          id: 's-final',
          nodeType: 'step' as const,
          label: '成稿',
          kind: 'skill' as const,
          executionTier: 'fast' as const,
          skillRef: { skillId: 'y', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
        {
          id: 'a-final',
          nodeType: 'artifact' as const,
          label: '终稿',
          dataType: { media: 'markdown' as const, cardinality: 'single' as const },
        },
        {
          id: 's-multi',
          nodeType: 'step' as const,
          label: '多产出',
          kind: 'skill' as const,
          executionTier: 'fast' as const,
          skillRef: { skillId: 'zz', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
        {
          id: 'a-x',
          nodeType: 'artifact' as const,
          label: '产物X',
          dataType: { media: 'markdown' as const, cardinality: 'single' as const },
        },
        {
          id: 'a-y',
          nodeType: 'artifact' as const,
          label: '产物Y',
          dataType: { media: 'markdown' as const, cardinality: 'single' as const },
        },
      ],
      edges: [
        { id: 'e1', source: 'a-topic', target: 's-draft', direction: 'artifact_to_step' as const, slot: 'in', kind: 'data' as const },
        { id: 'e2', source: 's-draft', target: 'a-draft', direction: 'step_to_artifact' as const, slot: 'out', kind: 'data' as const },
        { id: 'e3', source: 'a-draft', target: 's-final', direction: 'artifact_to_step' as const, slot: 'in', kind: 'data' as const },
        { id: 'e4', source: 's-final', target: 'a-final', direction: 'step_to_artifact' as const, slot: 'out', kind: 'data' as const },
        { id: 'e5', source: 's-multi', target: 'a-x', direction: 'step_to_artifact' as const, slot: 'out', kind: 'data' as const },
        { id: 'e6', source: 's-multi', target: 'a-y', direction: 'step_to_artifact' as const, slot: 'out', kind: 'data' as const },
      ],
    };
  }

  const runRow = {
    id: 'run-1',
    workspaceId: 'ws-test',
    graphId: 'g-1',
    graphVersion: 1,
    status: 'failed',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    graphSnapshot: graph(),
    blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
  };

  function makeChain(rows: unknown[]) {
    const c: Record<string, unknown> = {
      from: () => c,
      innerJoin: () => c,
      where: () => c,
      orderBy: () => c,
      limit: () => Promise.resolve(rows),
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
    };
    return c;
  }

  function makeCountChain() {
    const c: Record<string, unknown> = {
      from: () => c,
      innerJoin: () => c,
      where: () => Promise.resolve([{ total: 1 }]),
      then: (resolve: (value: unknown[]) => unknown) =>
        Promise.resolve([{ total: 1 }]).then(resolve),
    };
    return c;
  }

  function harness(
    opts: {
      missingRun?: boolean;
      triggerError?: Error;
      events?: CanvasStreamEvent[];
      workspaceId?: string;
    } = {},
  ) {
    const inserts: Array<Record<string, unknown>> = [];
    const deletes: Array<Record<string, unknown>> = [];
    const triggerRun = vi.fn(async (_params: Record<string, unknown>) => {
      if (opts.triggerError !== undefined) throw opts.triggerError;
    });

    const db = {
      select: (fields?: unknown) => {
        if (fields !== undefined) return makeCountChain();
        return {
          from: (table: unknown) =>
            table === runs ? makeChain(opts.missingRun ? [] : [runRow]) : makeChain([]),
        };
      },
      insert: (table: unknown) => ({
        values: (values: Record<string, unknown>) => ({
          onConflictDoNothing: async () => {
            inserts.push({ table, ...values });
          },
        }),
      }),
      delete: (table: unknown) => ({
        where: async (condition: unknown) => {
          deletes.push({ table, condition });
        },
      }),
    };

    const deps = {
      config: {
        workspaceId: opts.workspaceId ?? 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db,
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: {
        // Relay only accepts a failed/aborted step (whitelist), so the success cases below need
        // a failed target. Mark both producing steps failed by default; a test that wants a
        // different state passes its own `events` and overrides this.
        replayAfterSeq: async () =>
          opts.events ?? [
            event('s-draft', 'node_failed', { error: 'sandbox died' }),
            event('s-multi', 'node_failed', { error: 'sandbox died' }),
          ],
      },
      storage: {
        getDownloadUrl: async (key: string) => `http://127.0.0.1/dl/${key}?sig=1`,
      },
      durableRunner: { runner: { triggerRun } },
    } as unknown as Dependencies;

    return { app: createApiRoutes(deps), inserts, deletes, triggerRun };
  }

  function event(
    nodeId: string,
    kind: CanvasStreamEvent['kind'],
    payload: Record<string, unknown> = {},
  ): CanvasStreamEvent {
    return {
      runId: 'run-1',
      nodeId,
      attempt: 1,
      seq: 1,
      ts: 0,
      kind,
      payload,
    } as CanvasStreamEvent;
  }

  function relayRequest(
    nodeId: string,
    body: Record<string, unknown> = {
      storageUri: 'sl://local/uploads/ws-test/sub.md',
      type: 'markdown',
      summary: 'operator supplied',
      sizeBytes: 42,
      mimeType: 'text/markdown',
    },
  ): Request {
    return new Request(`http://127.0.0.1/runs/run-1/nodes/${nodeId}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('writes a human_relay row and seeds the producer step, without a failed artifact row', async () => {
    const { app, inserts, deletes, triggerRun } = harness();
    const response = await app.request(relayRequest('a-draft'));

    expect(response.status).toBe(201);
    // Nothing was deleted, so the base run's artifacts are untouched.
    expect(deletes).toHaveLength(0);
    const body = (await response.json()) as { runId: string; status: string };
    expect(typeof body.runId).toBe('string');
    expect(body.status).toBe('queued');

    expect(inserts).toHaveLength(1);
    const row = inserts[0]!;
    expect(row['origin']).toBe('human_relay');
    expect(row['nodeId']).toBe('a-draft');
    expect(row['runId']).toBe(body.runId);
    expect(String(row['inputHash']).startsWith('relay:')).toBe(true);

    expect(triggerRun).toHaveBeenCalledTimes(1);
    const call = triggerRun.mock.calls[0]![0];
    expect(call['runId']).toBe(body.runId);
    expect(call['startNodeIds']).toEqual(['s-draft']);
    expect(call['scope']).toBe('downstream');
    expect(call['baseRunId']).toBe('run-1');
    expect((call['humanRelay'] as { nodeId: string }).nodeId).toBe('a-draft');
  });

  it('honours an explicit artifactNodeId so a multi-output step targets the right node', async () => {
    const { app, inserts, triggerRun } = harness();
    // The URL names the step; the body names which produced artifact failed.
    const response = await app.request(relayRequest('s-draft', {
      storageUri: 'sl://local/uploads/ws-test/sub.md',
      type: 'markdown',
      summary: 'operator supplied',
      sizeBytes: 42,
      mimeType: 'text/markdown',
      artifactNodeId: 'a-draft',
    }));

    expect(response.status).toBe(201);
    expect(inserts[0]!['nodeId']).toBe('a-draft');
    expect(triggerRun.mock.calls[0]![0]['startNodeIds']).toEqual([
      's-draft',
    ]);
  });

  it('resolves a single-output failed step id to its produced artifact node', async () => {
    const { app, inserts, deletes, triggerRun } = harness();
    // The canvas sends the failed *step* id; the route must map it to its output artifact.
    const response = await app.request(relayRequest('s-draft'));

    expect(response.status).toBe(201);
    const body = (await response.json()) as { runId: string };
    // The relay row is written on the produced artifact node, not the step id.
    expect(inserts[0]!['nodeId']).toBe('a-draft');
    expect(String(inserts[0]!['inputHash']).startsWith('relay:')).toBe(true);
    // The new run is seeded at the step (which the interpreter then skips as relayed).
    const call = triggerRun.mock.calls[0]![0];
    expect(call['startNodeIds']).toEqual(['s-draft']);
    expect(call['scope']).toBe('downstream');
    expect(call['baseRunId']).toBe('run-1');
    expect((call['humanRelay'] as { nodeId: string }).nodeId).toBe('a-draft');
    expect(call['runId']).toBe(body.runId);
    // Nothing deleted: the old run's rows are untouched.
    expect(deletes).toHaveLength(0);
  });

  it('requires artifactNodeId for a multi-output step', async () => {
    const { app, triggerRun } = harness();
    const response = await app.request(relayRequest('s-multi'));

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('artifactNodeId');
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('honours artifactNodeId for a multi-output step', async () => {
    const { app, inserts, triggerRun } = harness();
    const response = await app.request(relayRequest('s-multi', {
      storageUri: 'sl://local/uploads/ws-test/sub.md',
      type: 'markdown',
      summary: 'operator supplied',
      sizeBytes: 42,
      mimeType: 'text/markdown',
      artifactNodeId: 'a-x',
    }));

    expect(response.status).toBe(201);
    expect(inserts[0]!['nodeId']).toBe('a-x');
    expect(triggerRun.mock.calls[0]![0]['startNodeIds']).toEqual(['s-multi']);
  });

  it('honours the second product of a multi-output step as the relay target', async () => {
    const { app, inserts, triggerRun } = harness();
    const response = await app.request(relayRequest('s-multi', {
      storageUri: 'sl://local/uploads/ws-test/sub.md',
      type: 'markdown',
      summary: 'operator supplied',
      sizeBytes: 42,
      mimeType: 'text/markdown',
      artifactNodeId: 'a-y',
    }));

    expect(response.status).toBe(201);
    expect(inserts[0]!['nodeId']).toBe('a-y');
    expect(triggerRun.mock.calls[0]![0]['startNodeIds']).toEqual(['s-multi']);
    expect((triggerRun.mock.calls[0]![0]['humanRelay'] as { nodeId: string }).nodeId).toBe('a-y');
  });

  it('rejects a target that is not an artifact node', async () => {
    const { app, triggerRun } = harness();
    const response = await app.request(relayRequest('s-draft', {
      storageUri: 'sl://local/uploads/ws-test/sub.md',
      type: 'markdown',
      summary: 'x',
      sizeBytes: 1,
      mimeType: 'text/markdown',
      artifactNodeId: 's-draft',
    }));

    expect(response.status).toBe(400);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('rejects an artifact with no producing step (an entry)', async () => {
    const { app, triggerRun } = harness();
    const response = await app.request(relayRequest('a-topic'));

    expect(response.status).toBe(400);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('answers 404 for a missing run', async () => {
    const { app, triggerRun } = harness({ missingRun: true });
    const response = await app.request(relayRequest('a-draft'));

    expect(response.status).toBe(404);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('compensates the relay row and the orphan queued run when the trigger fails', async () => {
    const { app, inserts, deletes } = harness({ triggerError: new Error('workflow trigger failed') });
    const response = await app.request(relayRequest('a-draft'));

    expect(response.status).toBe(500);
    // The row was written, then deleted, because the run it belonged to never started.
    expect(inserts).toHaveLength(1);
    // Two compensations: the relay artifact row, and the `queued` run row `triggerRun`
    // inserted before the event send that failed. The second would otherwise leave an
    // orphan run in the history that never ran.
    expect(deletes).toHaveLength(2);
    expect(deletes[0]!['table']).toBe(artifactsTable);
    expect(deletes[1]!['table']).toBe(runs);
  });

  it('rejects an explicit artifactNodeId that does not belong to the addressed node', async () => {
    const { app, inserts, triggerRun } = harness();
    // The URL names s-draft but the body names a-final, which is produced by s-final.
    const response = await app.request(
      relayRequest('s-draft', {
        storageUri: 'sl://local/uploads/ws-test/sub.md',
        type: 'markdown',
        summary: 'operator supplied',
        sizeBytes: 42,
        mimeType: 'text/markdown',
        artifactNodeId: 'a-final',
      }),
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('artifactNodeId');
    expect(inserts).toHaveLength(0);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('accepts relaying a step that actually failed (a node_failed event)', async () => {
    const { app, inserts, triggerRun } = harness({
      events: [event('s-draft', 'node_failed', { error: 'sandbox died' })],
    });
    const response = await app.request(relayRequest('s-draft'));

    expect(response.status).toBe(201);
    expect(inserts).toHaveLength(1);
    expect(triggerRun).toHaveBeenCalledTimes(1);
  });

  it('rejects relaying a step that already succeeded', async () => {
    // a-draft carries an artifact_ready, so s-draft is a succeeded step; relaying it would
    // silently replace a good output.
    const { app, inserts, triggerRun } = harness({
      events: [event('a-draft', 'artifact_ready', { fromCache: false })],
    });
    const response = await app.request(relayRequest('a-draft'));

    expect(response.status).toBe(400);
    expect(inserts).toHaveLength(0);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('rejects relaying a step that is still running', async () => {
    const { app, inserts, triggerRun } = harness({
      events: [event('s-draft', 'node_started', {})],
    });
    const response = await app.request(relayRequest('s-draft'));

    expect(response.status).toBe(400);
    expect(inserts).toHaveLength(0);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('rejects relaying a step that has not produced anything yet (queued)', async () => {
    // No terminal event: the step is still `queued`, so there is nothing to stand in for.
    const { app, inserts, triggerRun } = harness({ events: [] });
    const response = await app.request(relayRequest('s-draft'));

    expect(response.status).toBe(400);
    expect(inserts).toHaveLength(0);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('rejects relaying a branch that was pruned (skipped)', async () => {
    const { app, inserts, triggerRun } = harness({
      events: [event('s-draft', 'node_skipped', { reason: 'branch_not_taken' })],
    });
    const response = await app.request(relayRequest('s-draft'));

    expect(response.status).toBe(400);
    expect(inserts).toHaveLength(0);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('accepts relaying a step that was aborted', async () => {
    const { app, inserts, triggerRun } = harness({
      events: [event('s-draft', 'node_aborted', { reason: 'operator' })],
    });
    const response = await app.request(relayRequest('s-draft'));

    expect(response.status).toBe(201);
    expect(inserts).toHaveLength(1);
    expect(triggerRun).toHaveBeenCalledTimes(1);
  });

  it('rejects a storageUri outside this workspace uploads prefix', async () => {
    const { app, inserts, triggerRun } = harness();
    const response = await app.request(
      relayRequest('a-draft', {
        storageUri: 'sl://local/other-workspace/secret.md',
        type: 'markdown',
        summary: 'x',
        sizeBytes: 1,
        mimeType: 'text/markdown',
      }),
    );

    expect(response.status).toBe(400);
    expect(inserts).toHaveLength(0);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('rejects a non-positive or over-cap sizeBytes', async () => {
    const { app, triggerRun } = harness();
    const tooBig = await app.request(
      relayRequest('a-draft', {
        storageUri: 'sl://local/uploads/ws-test/sub.md',
        type: 'markdown',
        summary: 'x',
        sizeBytes: 64 * 1024 * 1024 + 1,
        mimeType: 'text/markdown',
      }),
    );
    const zero = await app.request(
      relayRequest('a-draft', {
        storageUri: 'sl://local/uploads/ws-test/sub.md',
        type: 'markdown',
        summary: 'x',
        sizeBytes: 0,
        mimeType: 'text/markdown',
      }),
    );

    expect(tooBig.status).toBe(400);
    expect(zero.status).toBe(400);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('rejects a type outside the MediaKind set', async () => {
    const { app, triggerRun } = harness();
    const response = await app.request(
      relayRequest('a-draft', {
        storageUri: 'sl://local/uploads/ws-test/sub.md',
        type: 'not-a-media-kind',
        summary: 'x',
        sizeBytes: 10,
        mimeType: 'text/plain',
      }),
    );

    expect(response.status).toBe(400);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('answers 404 when the run belongs to another workspace', async () => {
    const { app, triggerRun } = harness({ workspaceId: 'some-other-workspace' });
    const response = await app.request(relayRequest('a-draft'));

    expect(response.status).toBe(404);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('accepts a repeated submission as a fresh continuation without touching the base run', async () => {
    const { app, inserts, deletes, triggerRun } = harness();
    const first = await app.request(relayRequest('a-draft'));
    const second = await app.request(relayRequest('a-draft'));

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const firstId = ((await first.json()) as { runId: string }).runId;
    const secondId = ((await second.json()) as { runId: string }).runId;
    // Each request starts its own run; neither deletes from the base run (no compensation).
    expect(firstId).not.toBe(secondId);
    expect(inserts).toHaveLength(2);
    expect(deletes).toHaveLength(0);
    expect(triggerRun).toHaveBeenCalledTimes(2);
  });

  it('drives the new run to success downstream of a step-id relay (integration)', async () => {
    const { app, inserts, deletes, triggerRun } = harness();
    // A single-output failed step is addressed by its *step* id, as the canvas does.
    const response = await app.request(relayRequest('s-draft'));
    expect(response.status).toBe(201);
    expect(deletes).toHaveLength(0); // old run rows untouched

    // The relay row is on the produced artifact node, and the new run is seeded at the step.
    const inserted = inserts[0]!;
    expect(inserted['nodeId']).toBe('a-draft');
    const relayEnvelope: ArtifactEnvelope = {
      artifactId: inserted['id'] as string,
      runId: inserted['runId'] as string,
      nodeId: inserted['nodeId'] as string,
      attempt: inserted['attempt'] as number,
      inputHash: inserted['inputHash'] as string,
      type: inserted['type'] as ArtifactEnvelope['type'],
      summary: inserted['summary'] as string,
      storageUri: inserted['storageUri'] as string,
      sizeBytes: inserted['sizeBytes'] as number,
      origin: inserted['origin'] as ArtifactEnvelope['origin'],
    };
    const call = triggerRun.mock.calls[0]![0];
    expect(call['startNodeIds']).toEqual(['s-draft']);

    // Feed the relay row back through the real interpreter, exactly as loadExistingArtifacts
    // would seed the new run: the failed step is skipped, and the downstream step consumes it.
    const executed: string[] = [];
    const consumed: string[] = [];
    const interpreter = new GraphInterpreter({
      sandbox: {
        dispatchSkillJob: async () => ({ jobId: 'job' }),
        steerRunningJob: async () => {},
        abortJob: async () => {},
        killJob: async () => {},
      },
      eventBus: {
        publish: async () => {},
        replayAfterSeq: async () => [],
        subscribe: async () => () => {},
      },
      repository: {
        transitionNodeStateCas: async () => true,
        saveRunSnapshot: async () => {},
        findCachedArtifactByInputHash: async () => null,
        recordActiveJob: async () => {},
        getActiveJobId: async () => null,
      },
    } as unknown as ConstructorParameters<typeof GraphInterpreter>[0]);

    const result = await interpreter.run({
      runId: call['runId'] as string,
      graph: graph() as unknown as GraphIR,
      blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
      workspaceId: 'ws-test',
      startNodeIds: call['startNodeIds'] as string[],
      scope: 'downstream',
      seedArtifacts: new Map([[relayEnvelope.nodeId, relayEnvelope]]),
      executeNode: async (context) => {
        executed.push(context.planned.node.id);
        if (context.planned.node.id === 's-final') {
          for (const artifact of context.planned.upstreamBySlot.get('in') ?? []) {
            consumed.push(artifact.artifactId);
          }
        }
        return {
          status: 'succeeded',
          artifact: {
            ...relayEnvelope,
            artifactId: `ai-${context.planned.node.id}`,
            nodeId: context.outputArtifact.id,
            inputHash: context.planned.inputHash,
            origin: 'run',
            summary: 'produced',
          },
        };
      },
    });

    // The failed producer never ran; the downstream step did, and read the relay bytes.
    expect(executed).toEqual(['s-final']);
    expect(consumed).toEqual([relayEnvelope.artifactId]);
    expect(result.status).toBe('succeeded');
  });
});

/**
 * Re-run with a correction: the instruction must reach `triggerRun`, and the rerun must clear
 * only a `manual` version of the node so the fresh AI row wins — leaving any `human_relay`
 * version (the sole artifact of a historical relay run) untouched.
 */
describe('POST /runs/:runId/nodes/:nodeId/rerun revisionInstruction', () => {
  function graph() {
    return {
      graphId: 'g-1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        { id: 'a-topic', nodeType: 'artifact' as const, label: '入口', dataType: { media: 'text' as const, cardinality: 'single' as const } },
        { id: 's-draft', nodeType: 'step' as const, label: '写稿', kind: 'skill' as const, executionTier: 'fast' as const, skillRef: { skillId: 'x', skillVersion: '1' }, inputs: [], outputs: [], config: {}, budget: { maxTokens: 1 } },
        { id: 'a-draft', nodeType: 'artifact' as const, label: '草稿', dataType: { media: 'markdown' as const, cardinality: 'single' as const } },
      ],
      edges: [
        { id: 'e1', source: 'a-topic', target: 's-draft', direction: 'artifact_to_step' as const, slot: 'in', kind: 'data' as const },
        { id: 'e2', source: 's-draft', target: 'a-draft', direction: 'step_to_artifact' as const, slot: 'out', kind: 'data' as const },
      ],
    };
  }

  const runRow = {
    id: 'run-1',
    workspaceId: 'ws-test',
    graphId: 'g-1',
    graphVersion: 1,
    status: 'failed',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    graphSnapshot: graph(),
    blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
  };

  function makeChain(rows: unknown[]) {
    const c: Record<string, unknown> = {
      from: () => c,
      where: () => c,
      orderBy: () => c,
      limit: () => Promise.resolve(rows),
      then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
    };
    return c;
  }

  function harness(
    options: {
      draft?: GraphIR | null;
      revision?: number;
      snapshot?: GraphIR;
      skillsRoot?: string;
    } = {},
  ) {
    const deletes: Array<Record<string, unknown>> = [];
    const triggerRun = vi.fn(async (_params: Record<string, unknown>) => {});
    const snapshotRow =
      options.snapshot === undefined ? runRow : { ...runRow, graphSnapshot: options.snapshot };
    const draftGraph = options.draft === undefined ? graph() : options.draft;
    const workbench = {
      load: vi.fn(async () =>
        draftGraph === null
          ? null
          : {
              graph: draftGraph,
              blackboard: snapshotRow.blackboardSnapshot,
              positions: {},
              revision: options.revision ?? 1,
            },
      ),
    };
    const db = {
      select: () => ({ from: (table: unknown) => (table === runs ? makeChain([snapshotRow]) : makeChain([])) }),
      delete: (table: unknown) => ({
        where: async (condition: unknown) => {
          deletes.push({ table, condition });
        },
      }),
    };
    const deps = {
      config: { workspaceId: 'ws-test', signingSecret: 'secret', skillsRoot: options.skillsRoot, llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' }, imageModel: 'gpt-image-2' },
      db,
      workbench,
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      durableRunner: { runner: { triggerRun } },
    } as unknown as Dependencies;
    return { app: createApiRoutes(deps), deletes, triggerRun };
  }

  function rerunRequest(body: Record<string, unknown>): Request {
    return new Request('http://127.0.0.1/runs/run-1/nodes/a-draft/rerun', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function boundValues(node: unknown, out: string[] = []): string[] {
    if (Array.isArray(node)) {
      for (const entry of node) boundValues(entry, out);
      return out;
    }
    if (typeof node === 'string') {
      out.push(node);
      return out;
    }
    if (typeof node === 'object' && node !== null) {
      const chunks = (node as { queryChunks?: unknown }).queryChunks;
      if (chunks !== undefined) boundValues(chunks, out);
      const value = (node as { value?: unknown }).value;
      if (value !== undefined) boundValues(value, out);
    }
    return out;
  }

  it('forwards a trimmed instruction to triggerRun', async () => {
    const { app, triggerRun } = harness();
    const response = await app.request(rerunRequest({ revisionInstruction: '  make it warmer  ' }));

    expect(response.status).toBe(201);
    expect(triggerRun).toHaveBeenCalledTimes(1);
    const call = triggerRun.mock.calls[0]![0];
    expect(call['revisionInstruction']).toBe('make it warmer');
    expect(call['startNodeIds']).toEqual(['s-draft']);
  });

  it('treats a blank instruction as none', async () => {
    const { app, triggerRun } = harness();
    await app.request(rerunRequest({ revisionInstruction: '   ' }));

    const call = triggerRun.mock.calls[0]![0];
    expect(call).not.toHaveProperty('revisionInstruction');
  });

  it('clears only the manual version, leaving a historical relay version untouched', async () => {
    const { app, deletes } = harness();
    await app.request(rerunRequest({}));

    expect(deletes).toHaveLength(1);
    const bound = boundValues(deletes[0]!['condition']);
    // A manual edit is the only version a rerun replaces in place. A `human_relay` row is the
    // sole artifact of a historical relay run, so it must never be deleted here; the
    // interpreter's cross-run `runId` guard is what keeps it from suppressing the fresh AI.
    expect(bound).toContain('manual');
    expect(bound).not.toContain('human_relay');
  });

  it('uses the current draft definition for the target step and carries forceExecuteNodeIds', async () => {
    const draft = graph() as GraphIR;
    const draftNodes = draft.nodes.map((node) =>
      node.id === 's-draft'
        ? {
            ...node,
            label: '写稿（最新草稿）',
            config: { objective: '新版目标' },
            skillRef: {
              skillId: 'x',
              skillVersion: '1',
              variant: {
                baseSkillId: 'x',
                baseSkillVersion: '1',
                variantId: 's-draft-variant',
                skillMarkdown: '# 新版正文',
                inputs: [],
                outputs: [],
                scripts: { 'render.sh': 'echo new' },
              },
            },
          }
        : node,
    );
    const { app, triggerRun } = harness({
      draft: { ...draft, nodes: draftNodes },
      revision: 7,
    });
    const response = await app.request(rerunRequest({ scope: 'downstream' }));

    expect(response.status).toBe(201);
    expect(triggerRun).toHaveBeenCalledTimes(1);
    const call = triggerRun.mock.calls[0]![0] as Record<string, unknown>;
    const graphSnapshot = call['graphSnapshot'] as GraphIR;
    const target = graphSnapshot.nodes.find((node) => node.id === 's-draft');
    expect(target?.nodeType).toBe('step');
    if (target?.nodeType === 'step') {
      expect(target.config).toEqual({ objective: '新版目标' });
      expect(target.skillRef?.variant?.variantId).toBe('s-draft-variant');
      expect(target.skillRef?.variant?.scripts).toEqual({ 'render.sh': 'echo new' });
      expect(target.label).toBe('写稿（最新草稿）');
    }
    // graph_version travels with the snapshot, so `runs.graph_version` agrees with the draft.
    expect(graphSnapshot.version).toBe(7);
    // Upstream/unchanged nodes keep the source run bytes.
    expect(graphSnapshot.nodes.find((node) => node.id === 'a-topic')).toEqual(
      (runRow.graphSnapshot as GraphIR).nodes.find((node) => node.id === 'a-topic'),
    );
    expect(call['forceExecuteNodeIds']).toEqual(['s-draft']);
  });

  it('syncs the same-id downstream artifact dataType from the draft (Issue #83 3A)', async () => {
    const draft = graph() as GraphIR;
    const draftNodes = draft.nodes.map((node) =>
      node.id === 'a-draft' && node.nodeType === 'artifact'
        ? { ...node, dataType: { ...node.dataType, requiredFields: { title: 'string' as const } } }
        : node,
    );
    const { app, triggerRun } = harness({ draft: { ...draft, nodes: draftNodes }, revision: 9 });
    const response = await app.request(rerunRequest({}));
    expect(response.status).toBe(201);
    const call = triggerRun.mock.calls[0]![0] as Record<string, unknown>;
    const graphSnapshot = call['graphSnapshot'] as GraphIR;
    const artifact = graphSnapshot.nodes.find(
      (node): node is ArtifactNode => node.id === 'a-draft' && node.nodeType === 'artifact',
    );
    expect(artifact?.dataType.requiredFields).toEqual({ title: 'string' });
    // No node added or removed — only the artifact's dataType was synced.
    expect(graphSnapshot.nodes.map((node) => node.id).sort()).toEqual(
      (graph() as GraphIR).nodes.map((node) => node.id).sort(),
    );
  });

  it('forces the seeded step on a plain rerun too', async () => {
    const { app, triggerRun } = harness();
    await app.request(rerunRequest({}));
    const call = triggerRun.mock.calls[0]![0] as Record<string, unknown>;
    expect(call['forceExecuteNodeIds']).toEqual(['s-draft']);
  });

  it('does not force an entry artifact id as a step on rerun (P2-4)', async () => {
    const { app, triggerRun } = harness();
    const response = await app.request(
      new Request('http://127.0.0.1/runs/run-1/nodes/a-topic/rerun', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    expect(response.status).toBe(201);
    const call = triggerRun.mock.calls[0]![0] as Record<string, unknown>;
    expect(call['startNodeIds']).toEqual(['a-topic']);
    expect(call['forceExecuteNodeIds']).toEqual([]);
  });

  it('rejects a draft whose step ports no longer match the snapshot edges with 400', async () => {
    const draft = graph() as GraphIR;
    const mutated = draft.nodes.map((node) =>
      node.id === 's-draft'
        ? {
            ...node,
            inputs: [
              {
                slot: 'renamed',
                label: 'renamed',
                required: true,
                dataType: { media: 'text' as const, cardinality: 'single' as const },
              },
            ],
          }
        : node,
    );
    const { app, triggerRun } = harness({ draft: { ...draft, nodes: mutated }, revision: 4 });
    const response = await app.request(rerunRequest({}));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'step_ports_changed',
      message: '步骤端口已变化，请先保存并重跑整图',
    });
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('replaces the target and downstream steps but leaves upstream steps on the snapshot', async () => {
    const base = graph() as GraphIR;
    const upstreamStep = {
      id: 's-prep',
      nodeType: 'step' as const,
      label: '准备',
      kind: 'skill' as const,
      executionTier: 'fast' as const,
      skillRef: { skillId: 'prep', skillVersion: '1' },
      inputs: [],
      outputs: [{ slot: 'prepped', label: 'prepped', required: true, dataType: { media: 'text' as const, cardinality: 'single' as const } }],
      config: { objective: '旧准备' },
    };
    const snapshot: GraphIR = {
      ...base,
      nodes: [
        { id: 'a-prepped', nodeType: 'artifact', label: '准备产物', dataType: { media: 'text', cardinality: 'single' } },
        upstreamStep,
        { id: 'a-prep-in', nodeType: 'artifact', label: '入口', dataType: { media: 'text', cardinality: 'single' } },
        ...base.nodes,
      ],
      edges: [
        ...base.edges,
        { id: 'e-prep-in', source: 'a-prep-in', target: 's-prep', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
        { id: 'e-prep-out', source: 's-prep', target: 'a-prepped', direction: 'step_to_artifact', slot: 'prepped', kind: 'data' },
        { id: 'e-prep-draft', source: 'a-prepped', target: 's-draft', direction: 'artifact_to_step', slot: 'extra', kind: 'data' },
      ],
    };
    // `s-draft` needs the same declared ports as the snapshot for compatibility.
    const withDraft = {
      ...snapshot,
      nodes: snapshot.nodes.map((node) =>
        node.id === 's-draft'
          ? {
              ...node,
              inputs: [{ slot: 'extra', label: 'extra', required: false, dataType: { media: 'text' as const, cardinality: 'single' as const } }],
              outputs: [{ slot: 'out', label: 'out', required: true, dataType: { media: 'markdown' as const, cardinality: 'single' as const } }],
            }
          : node,
      ),
    };
    const baseSnapshot = {
      ...snapshot,
      nodes: snapshot.nodes.map((node) =>
        node.id === 's-draft'
          ? {
              ...node,
              inputs: [{ slot: 'extra', label: 'extra', required: false, dataType: { media: 'text' as const, cardinality: 'single' as const } }],
              outputs: [{ slot: 'out', label: 'out', required: true, dataType: { media: 'markdown' as const, cardinality: 'single' as const } }],
            }
          : node,
      ),
    };
    const draft = {
      ...withDraft,
      nodes: withDraft.nodes.map((node) =>
        node.id === 's-prep'
          ? { ...node, config: { objective: '新准备' } }
          : node.id === 's-draft'
            ? { ...node, config: { objective: '新草稿' } }
            : node,
      ),
    };
    const { app, triggerRun } = harness({ draft, revision: 9, snapshot: baseSnapshot });
    const response = await app.request(rerunRequest({ scope: 'downstream' }));

    expect(response.status).toBe(201);
    const call = triggerRun.mock.calls[0]![0] as Record<string, unknown>;
    const graphSnapshot = call['graphSnapshot'] as GraphIR;
    const prep = graphSnapshot.nodes.find((node) => node.id === 's-prep');
    const target = graphSnapshot.nodes.find((node) => node.id === 's-draft');
    // Upstream step keeps the source run definition; target gets the draft definition.
    expect(prep?.nodeType === 'step' ? prep.config : undefined).toEqual({ objective: '旧准备' });
    expect(target?.nodeType === 'step' ? target.config : undefined).toEqual({ objective: '新草稿' });
    expect(graphSnapshot.version).toBe(9);
  });

  it('derives and forwards imageStepIds so a legacy rerun keeps the image slot (P2-5a)', async () => {
    const skillsRoot = await mkdtemp(join(tmpdir(), 'sl-rerun-skills-'));
    try {
      await mkdir(join(skillsRoot, 'x'), { recursive: true });
      await writeFile(
        join(skillsRoot, 'x', 'SKILL.md'),
        [
          '---',
          'name: x',
          'description: x',
          'executionTier: fast',
          'allowedTools:',
          '  - read_file',
          '  - generate_image',
          '---',
          '',
          '# x',
        ].join('\n'),
        'utf8',
      );
      const { app, triggerRun } = harness({ skillsRoot });
      const response = await app.request(rerunRequest({}));
      expect(response.status).toBe(201);
      const call = triggerRun.mock.calls[0]![0];
      expect(call['imageStepIds']).toEqual(['s-draft']);
    } finally {
      await rm(skillsRoot, { recursive: true, force: true });
    }
  });
});

/**
 * Step-internal control routes (Issue #23 WP2).
 *
 * These are the three HTTP seams the container and the operator use to detect a stall and
 * drive the three decisions without killing the step outright.
 */
describe('step-internal control routes', () => {
  const claims = {
    runId: 'run-c',
    nodeId: 'node-c',
    attempt: 2,
    actorId: 'a',
    budget: {},
    expiresAtSec: 0,
    version: 1,
  };

  function baseDeps(extra: Record<string, unknown>): Dependencies {
    return {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: emptyDb(),
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      ...extra,
    } as unknown as Dependencies;
  }

  it('returns both legacy instructions and typed commands on /internal/control', async () => {
    const deps = baseDeps({
      verifyProxyToken: async () => claims,
      drainSteering: () => ['make it warmer'],
      stepControl: {
        drainCommands: (location: { runId: string; nodeId: string; attempt: number }) => {
          expect(location).toEqual({ runId: 'run-c', nodeId: 'node-c', attempt: 2 });
          return [{ id: 'cmd-1', kind: 'resume' }];
        },
      },
    });
    const app = createApiRoutes(deps);

    const response = await app.request(
      new Request('http://127.0.0.1/internal/control', {
        headers: { authorization: 'Bearer job-token' },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      instructions: ['make it warmer'],
      commands: [{ id: 'cmd-1', kind: 'resume' }],
    });
  });

  it('rejects /internal/control without a valid job token', async () => {
    const app = createApiRoutes(baseDeps({ verifyProxyToken: async () => null }));
    const response = await app.request(
      new Request('http://127.0.0.1/internal/control', { headers: { authorization: 'Bearer bad' } }),
    );
    expect(response.status).toBe(401);
  });

  it('opens a stall checkpoint from /internal/stall using the token location, not the body', async () => {
    const reported: Array<{ location: unknown; report: unknown }> = [];
    const deps = baseDeps({
      verifyProxyToken: async () => claims,
      stepControl: {
        reportStall: async (report: unknown, location: unknown) => {
          reported.push({ report, location });
          return { checkpointId: 'cp-1' };
        },
      },
    });
    const app = createApiRoutes(deps);

    const response = await app.request(
      new Request('http://127.0.0.1/internal/stall', {
        method: 'POST',
        headers: { authorization: 'Bearer job-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          stallReason: '连续 8 次滚动没有变化',
          recentActions: ['browser_scroll', 'browser_scroll'],
          currentUrl: 'https://x/list',
          // A body-supplied runId must be ignored.
          runId: 'attacker',
        }),
      }),
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ checkpointId: 'cp-1' });
    expect(reported[0]?.location).toEqual({ runId: 'run-c', nodeId: 'node-c', attempt: 2 });
    expect(reported[0]?.report).toMatchObject({
      stallReason: '连续 8 次滚动没有变化',
      currentUrl: 'https://x/list',
    });
  });

  it('rejects /internal/stall without a stallReason', async () => {
    const deps = baseDeps({
      verifyProxyToken: async () => claims,
      stepControl: { reportStall: async () => ({ checkpointId: 'x' }) },
    });
    const app = createApiRoutes(deps);
    const response = await app.request(
      new Request('http://127.0.0.1/internal/stall', {
        method: 'POST',
        headers: { authorization: 'Bearer job-token', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    expect(response.status).toBe(400);
  });

  function decisionHarness(runExists = true) {
    const runRow = {
      id: 'run-1',
      workspaceId: 'ws-test',
      graphId: 'g-1',
      graphVersion: 1,
      status: 'running',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      graphSnapshot: { graphId: 'g-1', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 1 },
      blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
    };
    const resolvedRows = (rows: unknown[]) => ({
      from: () => resolvedRows(rows),
      where: () => Promise.resolve(rows),
    });
    const db = {
      // The stalled-decision route now uses the lightweight `runInWorkspace` existence check
      // (a projection + `from(runs) + where + limit`), not `buildRunView`, so the fake only
      // needs to answer that one chain.
      select: () => ({
        from: (table: unknown) =>
          table === runs
            ? { where: () => ({ limit: () => Promise.resolve(runExists ? [runRow] : []) }) }
            : resolvedRows([]),
      }),
    };
    const decide = vi.fn(async () => true);
    const deps = baseDeps({
      db,
      eventBus: { replayAfterSeq: async () => [] },
      storage: { getDownloadUrl: async () => 'http://127.0.0.1/x' },
      stepControl: { decide },
    });
    return { app: createApiRoutes(deps), decide };
  }

  function decisionRequest(runId: string, body: Record<string, unknown>): Request {
    return new Request(`http://127.0.0.1/runs/${runId}/nodes/node-x/stalled-decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('drives a continue decision with a hint through the hub', async () => {
    const { app, decide } = decisionHarness();
    const response = await app.request(
      decisionRequest('run-1', { decision: 'continue', attempt: 2, hint: '换个思路' }),
    );
    expect(response.status).toBe(200);
    expect(decide).toHaveBeenCalledWith({ runId: 'run-1', nodeId: 'node-x', attempt: 2 }, 'continue', '换个思路');
  });

  it('answers 404 for a stalled decision on a missing run', async () => {
    const { app } = decisionHarness(false);
    const response = await app.request(decisionRequest('run-missing', { decision: 'stop', attempt: 1 }));
    expect(response.status).toBe(404);
  });

  it('answers 400 for an unknown decision or a missing attempt', async () => {
    const { app } = decisionHarness();
    const bad = await app.request(decisionRequest('run-1', { decision: 'explode', attempt: 1 }));
    expect(bad.status).toBe(400);
    const noAttempt = await app.request(decisionRequest('run-1', { decision: 'stop' }));
    expect(noAttempt.status).toBe(400);
  });

  it('answers 409 when there is no live stalled checkpoint for the step', async () => {
    const { app, decide } = decisionHarness();
    decide.mockResolvedValueOnce(false);
    const response = await app.request(decisionRequest('run-1', { decision: 'stop', attempt: 1 }));
    expect(response.status).toBe(409);
  });
});

/**
 * Node-level abort must close the loop, not leave it hanging (Issue #25 Cap5).
 *
 * The route used to only kill the container and write `node_aborted`: `killJobById` posts no
 * callback and no `RUN_ABORTED_EVENT` was sent, so `awaitSandboxResult` spun to the node's
 * whole budget while `runs.status` stayed `running`. These pin the missing pieces: a partial
 * usage row is written before the kill, the orchestration is cancelled, the active-job row is
 * cleared, and a second/racing click does nothing.
 */
describe('POST /runs/:runId/nodes/:nodeId/abort (Cap5)', () => {
  function harness(opts?: {
    claim?: boolean;
    runStatus?: string;
    activeJob?: Record<string, unknown> | null;
    activeJobs?: Array<Record<string, unknown>>;
    events?: CanvasStreamEvent[];
    graph?: GraphIR;
    pausedMs?: number;
  }) {
    const claimed = opts?.claim ?? true;
    const runStatus = opts?.runStatus ?? 'running';
    const activeJob =
      opts?.activeJob === undefined
        ? { runId: 'run-1', nodeId: 'n1', attempt: 2, jobId: 'job-9', updatedAt: new Date() }
        : opts.activeJob;
    const activeRows =
      opts?.activeJobs !== undefined
        ? opts.activeJobs
        : activeJob === null
          ? []
          : [activeJob];
    const events = opts?.events ?? [
      { runId: 'run-1', nodeId: 'n1', attempt: 2, seq: 1, ts: 1000, kind: 'node_started', payload: {} },
      { runId: 'run-1', nodeId: 'n1', attempt: 2, seq: 2, ts: 1500, kind: 'tool_start', payload: { toolName: 'browser_click', path: 'e1' } },
    ];
    const published: CanvasStreamEvent[] = [];
    const sent: Array<{ name: string; data: unknown }> = [];
    const sendSandboxResult = vi.fn(async (_body: Record<string, unknown>) => {});
    const abortJob = vi.fn(async () => {});
    const killJob = vi.fn(async () => {});
    const clearedActive: Array<{ runId: string; nodeId: string }> = [];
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
          const rows = isRunLookup
            ? [{ status: runStatus, ...(opts?.graph === undefined ? {} : { graphSnapshot: opts.graph }) }]
            : activeRows;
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
          set: () => ({
            where: () => ({ returning: async () => (claimed ? [{ id: 'run-1' }] : []) }),
          }),
        }),
        delete: () => ({
          where: async () => undefined,
        }),
      },
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: {
        replayAfterSeq: async () => events,
        publish: async (_runId: string, event: CanvasStreamEvent) => {
          published.push(event);
        },
      },
      scheduler: {
        kind: 'local',
        runtime: {
          send: async (message: { name: string; data: unknown }) => {
            sent.push(message);
          },
        },
      },
      sandbox: {
        abortJob,
        killJob,
        pausedMsByRun: () => opts?.pausedMs ?? 0,
      },
      durableRunner: { runner: { sendHumanSignal: async () => {}, sendSandboxResult } },
      repository: {
        getActiveJobId: async () => activeJob?.jobId ?? null,
        clearActiveJob: async (runId: string, nodeId: string) => {
          clearedActive.push({ runId, nodeId });
        },
      },
      browserGateway: undefined,
    } as unknown as Dependencies;
    return {
      app: createApiRoutes(deps),
      published,
      sent,
      sendSandboxResult,
      abortJob,
      killJob,
      clearedActive,
    };
  }

  function request(): Request {
    return new Request('http://127.0.0.1/runs/run-1/nodes/n1/abort', { method: 'POST' });
  }

  it('records the spent work, kills the container, cancels the run, and clears the job', async () => {
    const h = harness();

    const response = await h.app.request(request());

    expect(response.status).toBe(200);
    // The aborted row is written before the kill (no callback follows a kill).
    expect(h.sendSandboxResult).toHaveBeenCalledTimes(1);
    const body = h.sendSandboxResult.mock.calls[0]![0] as unknown as {
      status: string;
      attempt: number;
      idempotencyKey: string;
      usage?: { durationMs?: number };
      error?: string;
    };
    expect(body.status).toBe('aborted');
    expect(body.attempt).toBe(2);
    expect(body.idempotencyKey).toContain('abort');
    expect(body.usage?.durationMs).toBeGreaterThanOrEqual(0);

    expect(h.abortJob).toHaveBeenCalledWith('job-9');
    expect(h.killJob).toHaveBeenCalledWith('job-9');

    // Exactly one terminal event, carrying the same usage, and the orchestration cancel.
    const terminal = h.published.filter((event) => event.kind === 'node_aborted');
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.payload['reason']).toBe('operator_aborted');
    expect(terminal[0]!.payload['usage']).toBeDefined();
    expect(h.sent).toHaveLength(1);
    expect((h.sent[0]!.data as { runId: string }).runId).toBe('run-1');

    expect(h.clearedActive).toEqual([{ runId: 'run-1', nodeId: 'n1' }]);
  });

  it('is idempotent: a second abort on an already-terminal run does nothing', async () => {
    const h = harness({ claim: false, runStatus: 'aborted' });

    const response = await h.app.request(request());

    expect(response.status).toBe(200);
    expect(h.sendSandboxResult).not.toHaveBeenCalled();
    expect(h.abortJob).not.toHaveBeenCalled();
    expect(h.killJob).not.toHaveBeenCalled();
    expect(h.published).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(h.clearedActive).toEqual([]);
  });

  it('degrades abort usage to event reports and keeps duration (no gateway counters)', async () => {
    const now = Date.now();
    const events: CanvasStreamEvent[] = [
      { runId: 'run-1', nodeId: 'n1', attempt: 2, seq: 1, ts: now - 20_000, kind: 'node_started', payload: {} },
    ];
    const h = harness({ events, pausedMs: 12_000 });

    await h.app.request(request());

    const body = h.sendSandboxResult.mock.calls[0]![0] as unknown as {
      usage?: {
        promptTokens: number;
        completionTokens: number;
        modelCalls: number;
        durationMs?: number;
      };
    };
    // No event carried a usage report, so the counters stay zero rather than invented.
    expect(body.usage?.promptTokens).toBe(0);
    expect(body.usage?.completionTokens).toBe(0);
    expect(body.usage?.modelCalls).toBe(0);
    // ~20s elapsed minus 12s paused for a human leaves ~8s.
    expect(body.usage?.durationMs).toBeGreaterThanOrEqual(7_000);
    expect(body.usage?.durationMs).toBeLessThan(10_000);
  });

  it('only stops the target node when siblings are still live: no run status flip, no cancel event', async () => {
    const events: CanvasStreamEvent[] = [
      { runId: 'run-1', nodeId: 'n1', attempt: 2, seq: 1, ts: 1000, kind: 'node_started', payload: {} },
      { runId: 'run-1', nodeId: 'n2', attempt: 1, seq: 2, ts: 1100, kind: 'node_started', payload: {} },
    ];
    const h = harness({
      events,
      activeJobs: [
        { runId: 'run-1', nodeId: 'n1', attempt: 2, jobId: 'job-9', updatedAt: new Date() },
        { runId: 'run-1', nodeId: 'n2', attempt: 1, jobId: 'job-2', updatedAt: new Date() },
      ],
    });

    const response = await h.app.request(request());

    expect(response.status).toBe(200);
    // The sibling's container must not be killed, the run must not be cancelled, and the
    // active marker cleared is only the target's.
    expect(h.abortJob).toHaveBeenCalledTimes(1);
    expect(h.abortJob).toHaveBeenCalledWith('job-9');
    expect(h.killJob).toHaveBeenCalledTimes(1);
    expect(h.sent).toEqual([]);
    expect(h.published.map((event) => `${event.nodeId}:${event.kind}`)).toEqual(['n1:node_aborted']);
    expect(h.clearedActive).toEqual([{ runId: 'run-1', nodeId: 'n1' }]);
  });

  it('aborts only the addressed item, leaving sibling items and the run live', async () => {
    const h = harness({
      activeJobs: [
        {
          runId: 'run-1',
          nodeId: 'n1',
          itemKey: 'e1',
          attempt: 1,
          jobId: 'job-e1',
          updatedAt: new Date(),
        },
        {
          runId: 'run-1',
          nodeId: 'n1',
          itemKey: 'e2',
          attempt: 1,
          jobId: 'job-e2',
          updatedAt: new Date(),
        },
      ],
      events: [
        { runId: 'run-1', nodeId: 'n1', attempt: 1, itemKey: 'e1', seq: 1, ts: 1000, kind: 'node_started', payload: {} },
        { runId: 'run-1', nodeId: 'n1', attempt: 1, itemKey: 'e2', seq: 2, ts: 1000, kind: 'node_started', payload: {} },
      ],
    });

    const response = await h.app.request(
      new Request('http://127.0.0.1/runs/run-1/nodes/n1/abort', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ itemKey: 'e1' }),
      }),
    );

    expect(response.status).toBe(200);
    // Only the item's own container is killed; the sibling and the run stay alive.
    expect(h.abortJob).toHaveBeenCalledTimes(1);
    expect(h.abortJob).toHaveBeenCalledWith('job-e1');
    expect(h.killJob).toHaveBeenCalledTimes(1);
    expect(h.sent).toEqual([]);
    const terminal = h.published.filter((event) => event.kind === 'node_aborted');
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.itemKey).toBe('e1');
    expect(terminal[0]!.payload['itemKey']).toBe('e1');
    expect(h.clearedActive).toEqual([{ runId: 'run-1', nodeId: 'n1' }]);
  });

  it('never overwrites a succeeded step whose artifact_ready landed on the produced artifact', async () => {
    const graph = {
      graphId: 'g-1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'n1',
          nodeType: 'step' as const,
          label: 'step',
          kind: 'skill' as const,
          executionTier: 'agentic' as const,
          skillRef: { skillId: 's', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
        {
          id: 'a1',
          nodeType: 'artifact' as const,
          label: 'out',
          dataType: { media: 'markdown' as const, cardinality: 'single' as const },
        },
      ],
      edges: [
        { id: 'e1', source: 'n1', target: 'a1', direction: 'step_to_artifact' as const, slot: 'out', kind: 'data' as const },
      ],
    } as unknown as GraphIR;
    const events: CanvasStreamEvent[] = [
      { runId: 'run-1', nodeId: 'n1', attempt: 2, seq: 1, ts: 1000, kind: 'node_started', payload: {} },
      { runId: 'run-1', nodeId: 'a1', attempt: 2, seq: 2, ts: 2000, kind: 'artifact_ready', payload: {} },
    ];
    const h = harness({ events, graph, activeJob: null });

    const response = await h.app.request(request());

    expect(response.status).toBe(200);
    expect(h.published).toEqual([]);
    expect(h.sendSandboxResult).not.toHaveBeenCalled();
    expect(h.abortJob).not.toHaveBeenCalled();
    expect(h.clearedActive).toEqual([]);
  });
});

/**
 * A global stop leaves no active-job row behind either (Issue #25 Cap5 #4).
 *
 * The container is killed, so its marker must go in the same pass; a stale row could point a
 * later abort at a job that no longer exists.
 */
describe('POST /runs/:runId/abort finalisation (Cap5)', () => {
  function harness(opts?: {
    claimed?: boolean;
    liveJobs?: Array<Record<string, unknown>>;
    events?: CanvasStreamEvent[];
    pausedMs?: number;
  }) {
    const published: CanvasStreamEvent[] = [];
    const sent: Array<{ name: string; data: unknown }> = [];
    const clearedActive: Array<{ runId: string; nodeId: string }> = [];
    const sendSandboxResult = vi.fn(async (_body: Record<string, unknown>) => {});
    const abortJob = vi.fn(async () => {});
    const killJob = vi.fn(async () => {});
    const liveJobs =
      opts?.liveJobs ?? [
        {
          runId: 'run-1',
          nodeId: 'n1',
          attempt: 1,
          jobId: 'job-1',
          updatedAt: new Date(),
        },
      ];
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
          const rows = isRunLookup ? [{ id: 'run-1', status: 'running' }] : liveJobs;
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
          set: () => ({
            where: () => ({
              returning: async () => (opts?.claimed === false ? [] : [{ id: 'run-1' }]),
            }),
          }),
        }),
      },
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: {
        replayAfterSeq: async () => opts?.events ?? [],
        publish: async (_runId: string, event: CanvasStreamEvent) => {
          published.push(event);
        },
      },
      scheduler: {
        kind: 'local',
        runtime: {
          send: async (message: { name: string; data: unknown }) => {
            sent.push(message);
          },
        },
      },
      sandbox: {
        abortJob,
        killJob,
        pausedMsByRun: () => opts?.pausedMs ?? 0,
      },
      durableRunner: {
        runner: { sendHumanSignal: async () => {}, sendSandboxResult },
      },
      repository: {
        getActiveJobId: async () => 'job-1',
        clearActiveJob: async (runId: string, nodeId: string) => {
          clearedActive.push({ runId, nodeId });
        },
      },
      browserGateway: undefined,
    } as unknown as Dependencies;
    return {
      app: createApiRoutes(deps),
      published,
      sent,
      clearedActive,
      sendSandboxResult,
      abortJob,
      killJob,
    };
  }

  it('deletes the active marker for every live job it stops', async () => {
    const h = harness();

    const response = await h.app.request(
      new Request('http://127.0.0.1/runs/run-1/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    expect(h.clearedActive).toEqual([{ runId: 'run-1', nodeId: 'n1' }]);
    expect(h.published.map((event) => event.kind)).toEqual(['node_aborted']);
  });

  it('writes exact usage, recentActions and paused-adjusted duration for every stopped job', async () => {
    const now = Date.now();
    const events: CanvasStreamEvent[] = [
      { runId: 'run-1', nodeId: 'n1', attempt: 1, seq: 1, ts: now - 15_000, kind: 'node_started', payload: {} },
      { runId: 'run-1', nodeId: 'n1', attempt: 1, seq: 2, ts: now - 14_000, kind: 'tool_start', payload: { toolName: 'browser_click', path: 'e1' } },
    ];
    const h = harness({ events, pausedMs: 5_000 });

    await h.app.request(new Request('http://127.0.0.1/runs/run-1/abort', { method: 'POST' }));

    expect(h.sendSandboxResult).toHaveBeenCalledTimes(1);
    const body = h.sendSandboxResult.mock.calls[0]![0] as unknown as {
      status: string;
      usage?: {
        promptTokens: number;
        completionTokens: number;
        modelCalls: number;
        durationMs?: number;
      };
    };
    expect(body.status).toBe('aborted');
    expect(body.usage?.promptTokens).toBe(0);
    expect(body.usage?.completionTokens).toBe(0);
    expect(body.usage?.modelCalls).toBe(0);
    expect(body.usage?.durationMs).toBeGreaterThanOrEqual(8_000);
    expect(body.usage?.durationMs).toBeLessThan(12_000);

    const terminal = h.published.filter((event) => event.kind === 'node_aborted');
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.payload['recentActions']).toEqual(['browser_click e1']);
    expect(terminal[0]!.payload['usage']).toBeDefined();
    expect(h.abortJob).toHaveBeenCalledWith('job-1');
    expect(h.killJob).toHaveBeenCalledWith('job-1');
    expect(h.sent).toHaveLength(1);
  });

  it('is idempotent: a lost CAS claim does nothing', async () => {
    const h = harness({ claimed: false });

    const response = await h.app.request(
      new Request('http://127.0.0.1/runs/run-1/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    expect(h.sendSandboxResult).not.toHaveBeenCalled();
    expect(h.abortJob).not.toHaveBeenCalled();
    expect(h.published).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(h.clearedActive).toEqual([]);
  });
});

/**
 * Aborting must record the container's SIGTERM-flushed metrics, not the zeroes an empty
 * event log yields (Issue #32). Both the node-level and run-level abort share this path.
 */
describe('abort records SIGTERM-flushed container usage', () => {
  const CONTAINER_USAGE: UsageReport = {
    promptTokens: 2_228_101,
    completionTokens: 44_425,
    sandboxSeconds: 697,
    modelCalls: 58,
    durationMs: 696_958,
  };

  function harness(opts?: {
    activeJob?: Record<string, unknown> | null;
    events?: CanvasStreamEvent[];
    latestEvents?: CanvasStreamEvent[];
    graph?: GraphIR;
    containerUsage?: UsageReport;
  }) {
    const activeJob =
      opts?.activeJob === undefined
        ? { runId: 'run-1', nodeId: 'n1', attempt: 2, jobId: 'job-9', updatedAt: new Date() }
        : opts.activeJob;
    const activeRows = activeJob === null ? [] : [activeJob];
    const events = opts?.events ?? [
      { runId: 'run-1', nodeId: 'n1', attempt: 2, seq: 1, ts: Date.now() - 1000, kind: 'node_started', payload: {} },
    ];
    let replayCount = 0;
    const published: CanvasStreamEvent[] = [];
    const sent: Array<{ name: string; data: unknown }> = [];
    const sendSandboxResult = vi.fn(async (_body: Record<string, unknown>) => {});
    const abortAndReadUsage = vi.fn(async (_jobId: string) => opts?.containerUsage);
    const abortJob = vi.fn(async () => {});
    const killJob = vi.fn(async () => {});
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
          const rows = isRunLookup
            ? [{ id: 'run-1', status: 'running', ...(opts?.graph === undefined ? {} : { graphSnapshot: opts.graph }) }]
            : activeRows;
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
          set: () => ({
            where: () => ({
              returning: async () => [{ id: 'run-1' }],
            }),
          }),
        }),
      },
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: {
        replayAfterSeq: async () => {
          replayCount += 1;
          // The first read is the route's snapshot; a later close-out re-reads to catch a
          // terminal event that landed during the SIGTERM grace.
          return replayCount === 1 ? events : (opts?.latestEvents ?? events);
        },
        publish: async (_runId: string, event: CanvasStreamEvent) => {
          published.push(event);
        },
      },
      scheduler: {
        kind: 'local',
        runtime: {
          send: async (message: { name: string; data: unknown }) => {
            sent.push(message);
          },
        },
      },
      sandbox: {
        abortAndReadUsage,
        abortJob,
        killJob,
        pausedMsByRun: () => 0,
      },
      durableRunner: { runner: { sendHumanSignal: async () => {}, sendSandboxResult } },
      repository: {
        getActiveJobId: async () => activeJob?.jobId ?? null,
        clearActiveJob: async () => {},
      },
      browserGateway: undefined,
    } as unknown as Dependencies;
    return {
      app: createApiRoutes(deps),
      published,
      sent,
      sendSandboxResult,
      abortAndReadUsage,
      abortJob,
      killJob,
      deps,
      events,
    };
  }

  function usageOf(body: unknown): UsageReport | undefined {
    return (body as { usage?: UsageReport }).usage;
  }

  it('node abort: writes container usage to sandbox_results and node_aborted without legacy kill', async () => {
    const h = harness({ containerUsage: CONTAINER_USAGE });

    const response = await h.app.request(
      new Request('http://127.0.0.1/runs/run-1/nodes/n1/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    expect(h.abortAndReadUsage).toHaveBeenCalledWith('job-9');
    expect(h.abortJob).not.toHaveBeenCalled();
    expect(h.killJob).not.toHaveBeenCalled();
    expect(h.sendSandboxResult).toHaveBeenCalledTimes(1);
    expect(usageOf(h.sendSandboxResult.mock.calls[0]![0])).toEqual(CONTAINER_USAGE);
    const terminal = h.published.filter((event) => event.kind === 'node_aborted');
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.payload['usage']).toEqual(CONTAINER_USAGE);
    // The run view reads usage from events; this is the value the drawer would show.
    expect(usageFromEvents(h.published, 'n1', [])).toEqual(CONTAINER_USAGE);
    expect(h.sent).toHaveLength(1);
  });

  it('run abort: writes container usage to sandbox_results and node_aborted without legacy kill', async () => {
    const h = harness({ containerUsage: CONTAINER_USAGE });

    const response = await h.app.request(
      new Request('http://127.0.0.1/runs/run-1/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    expect(h.abortAndReadUsage).toHaveBeenCalledWith('job-9');
    expect(h.abortJob).not.toHaveBeenCalled();
    expect(h.killJob).not.toHaveBeenCalled();
    expect(h.sendSandboxResult).toHaveBeenCalledTimes(1);
    expect(usageOf(h.sendSandboxResult.mock.calls[0]![0])).toEqual(CONTAINER_USAGE);
    const terminal = h.published.filter((event) => event.kind === 'node_aborted');
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.payload['usage']).toEqual(CONTAINER_USAGE);
    expect(usageFromEvents(h.published, 'n1', [])).toEqual(CONTAINER_USAGE);
    expect(h.sent).toHaveLength(1);
  });

  it('falls back to event usage when the container reported no metrics', async () => {
    const h = harness({ containerUsage: undefined });

    const response = await h.app.request(
      new Request('http://127.0.0.1/runs/run-1/nodes/n1/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    expect(h.abortAndReadUsage).toHaveBeenCalledWith('job-9');
    const body = h.sendSandboxResult.mock.calls[0]![0] as unknown as {
      usage?: { promptTokens: number; modelCalls: number; durationMs?: number };
    };
    expect(body.usage?.promptTokens).toBe(0);
    expect(body.usage?.modelCalls).toBe(0);
    expect(body.usage?.durationMs).toBeGreaterThanOrEqual(0);
    // The read-and-abort method already removed the container; no legacy kill runs.
    expect(h.abortJob).not.toHaveBeenCalled();
    expect(h.killJob).not.toHaveBeenCalled();
  });

  it('no job id: falls back without calling the container read and does not error', async () => {
    const h = harness({ activeJob: null });

    const response = await h.app.request(
      new Request('http://127.0.0.1/runs/run-1/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    expect(h.abortAndReadUsage).not.toHaveBeenCalled();
    expect(h.abortJob).not.toHaveBeenCalled();
    expect(h.killJob).not.toHaveBeenCalled();
    expect(h.published.some((event) => event.kind === 'node_aborted')).toBe(true);
  });

  it('does not overwrite a terminal artifact_ready that landed during the abort grace', async () => {
    const graph = {
      graphId: 'g-1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        { id: 'n1', nodeType: 'step' as const, label: 'step', kind: 'skill' as const, executionTier: 'agentic' as const, skillRef: { skillId: 's', skillVersion: '1' }, inputs: [], outputs: [], config: {}, budget: { maxTokens: 1 } },
        { id: 'a1', nodeType: 'artifact' as const, label: 'out', dataType: { media: 'markdown' as const, cardinality: 'single' as const } },
      ],
      edges: [{ id: 'e1', source: 'n1', target: 'a1', direction: 'step_to_artifact' as const, slot: 'out', kind: 'data' as const }],
    } as unknown as GraphIR;
    const staleEvents: CanvasStreamEvent[] = [
      { runId: 'run-1', nodeId: 'n1', attempt: 2, seq: 1, ts: 1000, kind: 'node_started', payload: {} },
    ];
    const latestEvents: CanvasStreamEvent[] = [
      ...staleEvents,
      { runId: 'run-1', nodeId: 'a1', attempt: 2, seq: 2, ts: 2000, kind: 'artifact_ready', payload: {} },
    ];
    const h = harness({ events: staleEvents, latestEvents, graph, containerUsage: undefined });

    const response = await h.app.request(
      new Request('http://127.0.0.1/runs/run-1/nodes/n1/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    // The step already succeeded while the SIGTERM grace ran; no zero-usage node_aborted.
    expect(h.published.filter((event) => event.kind === 'node_aborted')).toEqual([]);
  });

  it('supplements a usage-less node_aborted from the grace window with the real usage', async () => {
    const stale: CanvasStreamEvent[] = [
      { runId: 'run-1', nodeId: 'n1', attempt: 2, seq: 1, ts: 1000, kind: 'node_started', payload: {} },
    ];
    const latestEvents: CanvasStreamEvent[] = [
      ...stale,
      { runId: 'run-1', nodeId: 'n1', attempt: 2, seq: 2, ts: 1500, kind: 'node_aborted', payload: { reason: 'operator_aborted' } },
    ];
    const h = harness({ events: stale, latestEvents, containerUsage: CONTAINER_USAGE });

    const response = await h.app.request(
      new Request('http://127.0.0.1/runs/run-1/nodes/n1/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    const added = h.published.filter((event) => event.kind === 'node_aborted');
    expect(added).toHaveLength(1);
    expect(added[0]!.payload['usage']).toEqual(CONTAINER_USAGE);
    // The final log now carries the real numbers the run view reads.
    expect(usageFromEvents([...latestEvents, ...h.published], 'n1', [])).toEqual(CONTAINER_USAGE);
  });

  it('protects a real artifact_ready from being overwritten by an abort', async () => {
    const successUsage: UsageReport = {
      promptTokens: 100,
      completionTokens: 20,
      sandboxSeconds: 5,
      modelCalls: 2,
      durationMs: 6000,
    };
    const graph = {
      graphId: 'g-1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        { id: 'n1', nodeType: 'step' as const, label: 'step', kind: 'skill' as const, executionTier: 'agentic' as const, skillRef: { skillId: 's', skillVersion: '1' }, inputs: [], outputs: [], config: {}, budget: { maxTokens: 1 } },
        { id: 'a1', nodeType: 'artifact' as const, label: 'out', dataType: { media: 'markdown' as const, cardinality: 'single' as const } },
      ],
      edges: [{ id: 'e1', source: 'n1', target: 'a1', direction: 'step_to_artifact' as const, slot: 'out', kind: 'data' as const }],
    } as unknown as GraphIR;
    const stale: CanvasStreamEvent[] = [
      { runId: 'run-1', nodeId: 'n1', attempt: 2, seq: 1, ts: 1000, kind: 'node_started', payload: {} },
    ];
    const latestEvents: CanvasStreamEvent[] = [
      ...stale,
      { runId: 'run-1', nodeId: 'a1', attempt: 2, seq: 2, ts: 2000, kind: 'artifact_ready', payload: { usage: successUsage } },
    ];
    const h = harness({ events: stale, latestEvents, graph, containerUsage: CONTAINER_USAGE });

    const response = await h.app.request(
      new Request('http://127.0.0.1/runs/run-1/nodes/n1/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    expect(h.published.filter((event) => event.kind === 'node_aborted')).toEqual([]);
    expect(usageFromEvents(latestEvents, 'n1', ['a1'])).toEqual(successUsage);
  });

  it('publishes attempt 2 abort usage even when attempt 1 already recorded usage', async () => {
    const attempt1Usage: UsageReport = {
      promptTokens: 999,
      completionTokens: 111,
      sandboxSeconds: 30,
      modelCalls: 7,
      durationMs: 30_000,
    };
    const stale: CanvasStreamEvent[] = [
      { runId: 'run-1', nodeId: 'n1', attempt: 1, seq: 1, ts: 1000, kind: 'node_started', payload: {} },
      { runId: 'run-1', nodeId: 'a1', attempt: 1, seq: 2, ts: 2000, kind: 'artifact_ready', payload: { usage: attempt1Usage } },
      { runId: 'run-1', nodeId: 'n1', attempt: 2, seq: 3, ts: 3000, kind: 'node_started', payload: {} },
    ];
    const h = harness({ events: stale, latestEvents: stale, containerUsage: CONTAINER_USAGE });

    const response = await h.app.request(
      new Request('http://127.0.0.1/runs/run-1/nodes/n1/abort', { method: 'POST' }),
    );

    expect(response.status).toBe(200);
    const added = h.published.filter((event) => event.kind === 'node_aborted');
    expect(added).toHaveLength(1);
    expect(added[0]!.attempt).toBe(2);
    expect(added[0]!.payload['usage']).toEqual(CONTAINER_USAGE);
    const attempt2Events = [
      ...stale.filter((event) => event.attempt === 2),
      ...h.published,
    ];
    expect(usageFromEvents(attempt2Events, 'n1', [])).toEqual(CONTAINER_USAGE);
    // attempt 1's usage must not leak into attempt 2's read.
    expect(usageFromEvents(attempt2Events, 'n1', [])).not.toEqual(attempt1Usage);
  });

  it('does not repeat a usage-less node_aborted when no usage was read for this attempt', async () => {
    const existingAbort: CanvasStreamEvent = {
      runId: 'run-1',
      nodeId: 'n1',
      attempt: 2,
      seq: 1,
      ts: 1000,
      kind: 'node_aborted',
      payload: { reason: 'operator_aborted' },
    };
    const h = harness({ events: [existingAbort], latestEvents: [existingAbort], activeJob: null });

    await finalizeAbortedNode(h.deps, {
      runId: 'run-1',
      nodeId: 'n1',
      attempt: 2,
      reason: 'operator_aborted',
      error: 'operator aborted',
      releaseReason: 'node_aborted',
      priorEvents: [],
      producedIds: [],
    });

    expect(h.published.filter((event) => event.kind === 'node_aborted')).toEqual([]);
  });

  it('coalesces concurrent close-outs into one usage read and one node_aborted', async () => {
    const h = harness({ containerUsage: CONTAINER_USAGE });
    const params = {
      runId: 'run-1',
      nodeId: 'n1',
      attempt: 2,
      reason: 'operator_aborted',
      error: 'operator aborted',
      releaseReason: 'node_aborted',
      jobId: 'job-9',
      priorEvents: h.events,
      producedIds: [],
    };

    await Promise.all([
      finalizeAbortedNode(h.deps, params),
      finalizeAbortedNode(h.deps, params),
    ]);

    expect(h.abortAndReadUsage).toHaveBeenCalledTimes(1);
    expect(h.sendSandboxResult).toHaveBeenCalledTimes(1);
    expect(usageOf(h.sendSandboxResult.mock.calls[0]![0])).toEqual(CONTAINER_USAGE);
    expect(h.published.filter((event) => event.kind === 'node_aborted')).toHaveLength(1);
  });
});

/**
 * `/internal/agent-event` must accept the `vision_downgraded` kind (Issue #25 Cap1 hand-off).
 *
 * The container reports a real image→text downgrade on the same event channel; if the
 * validator drops it as unknown, the node's execution record can never show the Chinese
 * notice and the downgrade stays silent.
 */
describe('POST /internal/agent-event vision_downgraded', () => {
  it('publishes a redacted reason as a vision_downgraded canvas event', async () => {
    const published: CanvasStreamEvent[] = [];
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) },
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      verifyProxyToken: async () => ({ runId: 'run-1', nodeId: 'n1', attempt: 1 }),
      eventBus: {
        publish: async (_runId: string, event: CanvasStreamEvent) => {
          published.push(event);
        },
      },
      durableRunner: { runner: { sendHumanSignal: async () => {} } },
      sandbox: { abortJob: async () => {}, killJob: async () => {} },
      repository: { getActiveJobId: async () => null },
      scheduler: { kind: 'local', runtime: { send: async () => undefined } },
    } as unknown as Dependencies;

    const app = createApiRoutes(deps);
    const response = await app.request(
      new Request('http://127.0.0.1/internal/agent-event', {
        method: 'POST',
        headers: { authorization: 'Bearer proxy-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          events: [{ kind: 'vision_downgraded', reason: '模型拒绝图片输入，已自动切换纯结构化模式继续' }],
        }),
      }),
    );

    expect(response.status).toBe(202);
    const downgraded = published.filter((event) => event.kind === 'vision_downgraded');
    expect(downgraded).toHaveLength(1);
    expect(downgraded[0]!.payload['reason']).toContain('模型拒绝图片输入');
    expect(downgraded[0]!.runId).toBe('run-1');
    expect(downgraded[0]!.nodeId).toBe('n1');
  });
});

/**
 * `PUT /workbench` validates and normalises before storing (Issue #33).
 *
 * A malformed snapshot (an array where `entries` should be an object) must be rejected with a
 * 400 and never written; a valid one is upgraded to the canonical V2 snapshot, its `version` is
 * bumped past what is stored (monotonic), its `contentHash` is recomputed over the V2 fields, and
 * `secretRefs` — the whole point of WP4's whole-draft sensitive save — are persisted intact.
 */
describe('PUT /workbench blackboard validation + normalisation (Issue #33)', () => {
  function harness() {
    const save = vi.fn(async (_params: { blackboard: Record<string, unknown> }) => ({
      ok: true as const,
      revision: 2,
      canUndo: true,
      canRedo: false,
    }));
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: emptyDb(),
      auth: { verifyRequest: async () => ({ actorId: 'operator', workspaceId: 'ws-test', role: 'owner' }) },
      workbench: {
        save,
        // A stored draft at version 5: the next save must move past it.
        load: async () => ({
          graph: {},
          blackboard: { version: 5, contentHash: 'old', entries: {}, assetUris: {} },
          positions: {},
          revision: 1,
        }),
        canUndo: async () => false,
        canRedo: async () => false,
      },
      durableRunner: { runner: { sendHumanSignal: vi.fn() } },
      sandbox: { abortJob: vi.fn(), killJob: vi.fn() },
      repository: { getActiveJobId: async () => 'job-1' },
    } as unknown as Dependencies;
    return { app: createApiRoutes(deps), save };
  }

  function putRequest(blackboard: unknown): Request {
    return new Request('http://127.0.0.1/workbench', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        graph: { graphId: 'graph-a', version: 1, nodes: [], edges: [] },
        blackboard,
        positions: {},
        baseRevision: 1,
      }),
    });
  }

  it('rejects a malformed blackboard with 400 and never stores it', async () => {
    const { app, save } = harness();
    const response = await app.request(putRequest({ entries: [], assetUris: {} }));
    expect(response.status).toBe(400);
    expect(save).not.toHaveBeenCalled();
  });

  it('persists secretRefs and bumps version + recomputes contentHash for a valid save', async () => {
    const { app, save } = harness();
    const secretRefs = { apiKey: { vaultId: 'v-api', version: 2, filled: true } };
    const response = await app.request(
      putRequest({
        version: 3,
        contentHash: 'stale',
        entries: { brand: 'ACME' },
        assetUris: {},
        params: [
          { key: 'brand', secret: false },
          { key: 'apiKey', secret: true },
        ],
        secretRefs,
        assets: [
          {
            slotId: 'logo',
            name: 'logo.png',
            mimeType: 'image/png',
            sizeBytes: 100,
            uploaded: true,
            uri: 'sl://local/shared/logo.png',
            contentSha256: 'abc123',
          },
        ],
      }),
    );

    expect(response.status).toBe(200);
    expect(save).toHaveBeenCalledTimes(1);
    const stored = save.mock.calls[0]![0].blackboard as Record<string, unknown>;
    // Version is monotonic past the stored 5 (not the client's 3).
    expect(stored['version']).toBe(6);
    // contentHash was recomputed: a 64-hex digest, not the client's stale marker.
    expect(typeof stored['contentHash']).toBe('string');
    expect((stored['contentHash'] as string).length).toBe(64);
    expect(stored['contentHash']).not.toBe('stale');
    // secretRefs survive the save path verbatim.
    expect(stored['secretRefs']).toEqual(secretRefs);

    const body = (await response.json()) as { blackboard: Record<string, unknown> };
    expect(body.blackboard['version']).toBe(6);
    expect(body.blackboard['secretRefs']).toEqual(secretRefs);
    expect(body.blackboard['contentHash']).toBe(stored['contentHash']);
  });
});

/**
 * `GET /runs/:runId/nodes/:nodeId/trace` is a read-side redaction boundary (Issue #33 WP5).
 *
 * Even if a row predates write-side scrubbing, the trace must not hand back a registered secret
 * or a credential-shaped string; ordinary text in the same payload must survive untouched.
 */
describe('GET trace read-side scrubbing (Issue #33 WP5)', () => {
  const SECRET = '{{SECRET_7rtxbq3d}}';

  function harness(events: CanvasStreamEvent[]) {
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => [
                { id: events[0]?.runId ?? 'run-trace-scrub', workspaceId: 'ws-test' },
              ],
            }),
          }),
        }),
      } as unknown,
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: { replayAfterSeq: async () => events },
      durableRunner: { runner: { sendHumanSignal: vi.fn() } },
      sandbox: { abortJob: vi.fn(), killJob: vi.fn() },
      repository: { getActiveJobId: async () => 'job-1' },
    } as unknown as Dependencies;
    return createApiRoutes(deps);
  }

  it('scrubs a registered secret and credential patterns in the trace payload', async () => {
    const runId = 'run-trace-scrub';
    registerRunSecret(runId, SECRET);
    try {
      const events: CanvasStreamEvent[] = [
        {
          runId,
          nodeId: 'node-a',
          attempt: 1,
          seq: 1,
          ts: 1,
          kind: 'tool_update',
          payload: {
            message: `step leaked ${SECRET}`,
            error: 'api_key=abcdef123456',
            ordinary: '普通文案保持不变',
          },
        },
      ];
      const app = harness(events);
      const response = await app.request(
        `http://127.0.0.1/runs/${runId}/nodes/node-a/trace`,
      );
      expect(response.status).toBe(200);
      const body = JSON.stringify(await response.json());
      expect(body).not.toContain(SECRET);
      expect(body).not.toContain('abcdef123456');
      expect(body).toContain('***');
      expect(body).toContain('普通文案保持不变');
    } finally {
      clearRunSecrets(runId);
    }
  });
});

/**
 * Issue #42: the signed sandbox callback must forward the container's `processSummary` into
 * `sendSandboxResult`, which writes `sandbox_results.process_summary` (WP2 -> WP4 seam).
 */
describe('POST /internal/sandbox-callback processSummary (Issue #42)', () => {
  it('forwards processSummary to the durable runner', async () => {
    const sendSandboxResult = vi.fn(async (_body: Record<string, unknown>) => {});
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: emptyDb(),
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      durableRunner: {
        runner: { sendHumanSignal: async () => {}, sendSandboxResult },
      },
      sandbox: { abortJob: async () => {}, killJob: async () => {} },
      repository: { getActiveJobId: async () => null },
      browserGateway: undefined,
    } as unknown as Dependencies;
    const app = createApiRoutes(deps);
    const processSummary: SkillProcessSummary = {
      version: 1,
      steps: [{ kind: 'script', name: 'collect.py', ok: true }],
      retries: 2,
    };
    const payload = {
      runId: 'run-summary',
      nodeId: 'node-summary',
      attempt: 1,
      idempotencyKey: 'sandbox-result:job-summary',
      status: 'succeeded',
      artifacts: [],
      logs: '{"ok":true}',
      processSummary,
    };
    const raw = JSON.stringify(payload);
    const signature = `sha256=${createHmac('sha256', 'secret:run-summary:node-summary:1')
      .update(raw)
      .digest('hex')}`;

    const response = await app.request(
      new Request('http://127.0.0.1/internal/sandbox-callback', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [SANDBOX_SIGNATURE_HEADER]: signature,
        },
        body: raw,
      }),
    );

    expect(response.status).toBe(200);
    expect(sendSandboxResult).toHaveBeenCalledTimes(1);
    const forwarded = sendSandboxResult.mock.calls[0]![0] as unknown as {
      idempotencyKey: string;
      processSummary?: SkillProcessSummary;
    };
    expect(forwarded.idempotencyKey).toBe('sandbox-result:job-summary');
    expect(forwarded.processSummary).toEqual(processSummary);
  });
});

describe('PUT /workbench only gates browser steps whose config changed (R2-P1-2)', () => {
  async function makeSkillsRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'sl-skills-'));
    const dir = join(root, 'browser-agent');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'SKILL.md'),
      ['---', 'name: browser-agent', 'description: test skill', 'allowedTools:', '  - browser_goto', '---', ''].join('\n'),
      'utf8',
    );
    return root;
  }

  function browserStep(config: Record<string, unknown>): Record<string, unknown> {
    return {
      id: 'step-browser',
      nodeType: 'step',
      label: '抓取',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' },
      inputs: [],
      outputs: [
        {
          slot: 'out',
          label: 'Out',
          required: true,
          dataType: { media: 'markdown', cardinality: 'single' },
        },
      ],
      config,
      budget: { maxTokens: 8192 },
    };
  }

  function harnessFor(skillsRoot: string, storedGraph: unknown) {
    const save = vi.fn(async () => ({
      ok: true as const,
      revision: 2,
      canUndo: true,
      canRedo: false,
    }));
    const deps = {
      config: {
        workspaceId: 'ws-test',
        actorId: 'operator',
        signingSecret: 'secret',
        skillsRoot,
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: emptyDb(),
      auth: {
        verifyRequest: async () => ({ actorId: 'operator', workspaceId: 'ws-test', role: 'owner' }),
      },
      workbench: {
        save,
        load: async () => ({
          graph: storedGraph,
          blackboard: { version: 1, entries: {}, assetUris: {} },
          positions: {},
          revision: 1,
        }),
        canUndo: async () => false,
        canRedo: async () => false,
      },
      browserAccount: {
        list: async () => [
          {
            profileKey: 'douyin-main',
            alias: '抖音主号',
            workspaceId: 'ws-test',
            ownerActorId: 'operator',
            domainBindings: ['douyin.com'],
            status: 'active',
            loginMethod: 'managed',
          },
          {
            profileKey: 'douyin-backup',
            alias: '抖音备用',
            workspaceId: 'ws-test',
            ownerActorId: 'operator',
            domainBindings: ['douyin.com'],
            status: 'active',
            loginMethod: 'managed',
          },
        ],
      },
      durableRunner: { runner: { sendHumanSignal: vi.fn() } },
      sandbox: { abortJob: vi.fn(), killJob: vi.fn() },
      repository: { getActiveJobId: async () => null },
    } as unknown as Dependencies;
    return { app: createApiRoutes(deps), save };
  }

  function putRequest(graph: unknown): Request {
    return new Request('http://127.0.0.1/workbench', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        graph,
        blackboard: { entries: {}, assetUris: {} },
        positions: {},
        baseRevision: 1,
        graphId: 'graph-a',
        pushUndo: false,
      }),
    });
  }

  it('allows a layout-only save when an unbound browser step is unchanged', async () => {
    const root = await makeSkillsRoot();
    try {
      const graph = {
        graphId: 'graph-a',
        version: 1,
        nodes: [browserStep({ targetUrl: 'https://www.douyin.com', objective: '抓取' })],
        edges: [],
        blackboardSchemaVersion: 1,
      };
      const { app, save } = harnessFor(root, graph);
      const response = await app.request(putRequest(graph));
      expect(response.status).toBe(200);
      expect(save).toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('still blocks a newly added unbound browser step on a multi-account site', async () => {
    const root = await makeSkillsRoot();
    try {
      const graph = {
        graphId: 'graph-a',
        version: 1,
        nodes: [browserStep({ targetUrl: 'https://www.douyin.com', objective: '抓取' })],
        edges: [],
        blackboardSchemaVersion: 1,
      };
      // The stored draft has no such step, so this PUT adds it and the 3A gate still applies.
      const { app } = harnessFor(root, {
        graphId: 'graph-a',
        version: 1,
        nodes: [],
        edges: [],
        blackboardSchemaVersion: 1,
      });
      const response = await app.request(putRequest(graph));
      expect(response.status).toBe(400);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});


/**
 * Issue #57 R9 P2: a graph PUT must reject a `device.*` profile binding unconditionally.
 * The old 3A gate only ran when the account list was non-empty, so an empty account list made
 * a hand-written/old draft able to store the proxy-managed trust-state key.
 */
describe('PUT /workbench rejects device.* profile bindings (R9 P2)', () => {
  function harness() {
    const save = vi.fn(async () => ({
      ok: true as const,
      revision: 2,
      canUndo: true,
      canRedo: false,
    }));
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: emptyDb(),
      auth: {
        verifyRequest: async () => ({ actorId: 'operator', workspaceId: 'ws-test', role: 'owner' }),
      },
      workbench: {
        save,
        load: async () => ({ graph: {}, blackboard: {}, positions: {}, revision: 1 }),
        canUndo: async () => false,
        canRedo: async () => false,
      },
      // Empty account list: the 3A selection gate is skipped, so only the unconditional check
      // added for R9 can catch the binding.
      browserAccount: { list: async () => [] },
      durableRunner: { runner: { sendHumanSignal: vi.fn() } },
      sandbox: { abortJob: vi.fn(), killJob: vi.fn() },
      repository: { getActiveJobId: async () => null },
    } as unknown as Dependencies;
    return { app: createApiRoutes(deps), save };
  }

  function saveRequest(profileKey: string): Request {
    return new Request('http://127.0.0.1/workbench', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        graph: {
          graphId: 'graph-a',
          version: 1,
          nodes: [
            {
              id: 'step-1',
              nodeType: 'step',
              label: '浏览',
              config: { browserProfileKey: profileKey },
            },
          ],
          edges: [],
        },
        blackboard: { entries: {}, assetUris: {} },
        positions: {},
        baseRevision: 1,
      }),
    });
  }

  it('answers 400 for device.douyin.com even when accounts are empty, and never saves', async () => {
    const { app, save } = harness();
    const response = await app.request(saveRequest('device.douyin.com'));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining('设备信任态由网络代理与反爬分区管理，不能绑定到工作流步骤'),
    });
    expect(save).not.toHaveBeenCalled();
  });

  it('still saves an ordinary profile.* binding (no regression)', async () => {
    const { app, save } = harness();
    const response = await app.request(saveRequest('profile.acc-1'));
    expect(response.status).toBe(200);
    expect(save).toHaveBeenCalledTimes(1);
  });
});

describe('POST /runs model preflight gate (Issue #64)', () => {
  function provider(overrides: Partial<ProviderView> = {}): ProviderView {
    return {
      id: 'p-main',
      name: '主渠道',
      protocol: 'openai',
      baseUrl: 'https://api.example/v1',
      hasApiKey: true,
      enabled: true,
      sortOrder: 0,
      source: 'db',
      modelCounts: { llm: 1, image: 0, tts: 0, asr: 0, video: 0 },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...overrides,
    };
  }

  function model(id: string, overrides: Partial<ModelView> = {}): ModelView {
    return {
      id,
      providerId: 'p-main',
      providerName: '主渠道',
      modelKey: id,
      displayName: id,
      kind: 'llm',
      protocol: 'openai',
      protocolInherited: true,
      capabilities: {
        vision: 'unknown',
        toolCall: true,
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: ['text'],
      },
      defaults: {},
      visionState: 'unknown',
      enabled: true,
      sortOrder: 0,
      source: 'db',
      ...overrides,
    };
  }

  function modelRunGraph(
    opts: {
      stepModels?: StepNode['models'];
      inputMedia?: 'markdown' | 'image';
      outputMedia?: 'markdown' | 'image';
      stepId?: string;
      stepLabel?: string;
      skillRef?: NonNullable<StepNode['skillRef']>;
    } = {},
  ): GraphIR {
    const stepId = opts.stepId ?? 's-write';
    const inputMedia = opts.inputMedia ?? 'markdown';
    const outputMedia = opts.outputMedia ?? 'markdown';
    return {
      graphId: 'g-model',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'a-entry',
          nodeType: 'artifact',
          label: '入口素材',
          dataType: { media: inputMedia, cardinality: 'single' },
        },
        {
          id: stepId,
          nodeType: 'step',
          label: opts.stepLabel ?? '写作步骤',
          kind: 'skill',
          executionTier: 'agentic',
          skillRef: opts.skillRef ?? { skillId: 'writer', skillVersion: '1.0.0' },
          inputs: [
            { slot: 'in', label: 'in', required: true, dataType: { media: inputMedia, cardinality: 'single' } },
          ],
          outputs: [
            { slot: 'out', label: 'out', required: true, dataType: { media: outputMedia, cardinality: 'single' } },
          ],
          config: {},
          budget: { maxTokens: 8192 },
          ...(opts.stepModels === undefined ? {} : { models: opts.stepModels }),
        },
        {
          id: 'a-out',
          nodeType: 'artifact',
          label: '产物',
          dataType: { media: outputMedia, cardinality: 'single' },
        },
      ],
      edges: [
        {
          id: 'e-in',
          source: 'a-entry',
          target: stepId,
          direction: 'artifact_to_step',
          slot: 'in',
          kind: 'data',
        },
        {
          id: 'e-out',
          source: stepId,
          target: 'a-out',
          direction: 'step_to_artifact',
          slot: 'out',
          kind: 'data',
        },
      ],
    };
  }

  function transformGraph(): GraphIR {
    const base = modelRunGraph();
    return {
      ...base,
      nodes: base.nodes.map((node) =>
        node.id === 's-write' && node.nodeType === 'step'
          ? {
              ...node,
              kind: 'light',
              executionTier: 'fast',
              skillRef: undefined,
              lightSpec: { mode: 'builtin_transform', transformOp: 'format_transform' },
            }
          : node,
      ),
    };
  }

  function runHarness(opts: {
    graph: GraphIR;
    models: ModelView[];
    providers?: ProviderView[];
    defaults?: ModelDefaultsView;
    skillsRoot?: string;
    ready?: (refs: string[]) => ModelReadiness[];
  }) {
    const triggerRun = vi.fn(async (_params: Record<string, unknown>) => undefined);
    const save = vi.fn(async () => ({ ok: true as const, revision: 2, canUndo: true, canRedo: false }));
    const mutate = vi.fn(async () => ({}));
    const current = {
      graph: opts.graph,
      blackboard: { version: 1, contentHash: 'bb', entries: {}, assetUris: {} },
      positions: {},
      revision: 1,
      canUndo: false,
      canRedo: false,
    };
    const readyCalls: string[][] = [];
    const catalog = {
      listProviders: async () => opts.providers ?? [provider()],
      listModels: async () => opts.models,
      readDefaults: async () => opts.defaults ?? {},
      ready: async (refs: string[]) => {
        readyCalls.push([...refs]);
        return (opts.ready ?? ((entries: string[]) => entries.map((ref) => ({ ref, ok: true }))))(refs);
      },
    } as unknown as Dependencies['catalog'];
    const deps = {
      config: {
        workspaceId: 'ws-test',
        actorId: 'operator',
        signingSecret: 'secret',
        skillsRoot: opts.skillsRoot,
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: emptyDb(),
      auth: {
        verifyRequest: async () => ({ actorId: 'operator', workspaceId: 'ws-test', role: 'owner' }),
      },
      workbench: {
        load: async () => current,
        canUndo: async () => false,
        canRedo: async () => false,
        save,
        mutate,
      },
      workflows: { latest: async () => null },
      durableRunner: { runner: { triggerRun } },
      catalog,
    } as unknown as Dependencies;
    return { app: createApiRoutes(deps), triggerRun, save, mutate, current, readyCalls };
  }

  function runRequest(body: Record<string, unknown>): Request {
    return new Request('http://127.0.0.1/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function makeSkillsRoot(
    skills: ReadonlyArray<{ dir: string; markdown: string }>,
  ): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'sl-run-skills-'));
    for (const skill of skills) {
      await mkdir(join(root, skill.dir), { recursive: true });
      await writeFile(join(root, skill.dir, 'SKILL.md'), skill.markdown, 'utf8');
    }
    return root;
  }

  const imageModelView = (id: string): ModelView =>
    model(id, {
      kind: 'image',
      capabilities: {
        vision: 'unknown',
        toolCall: false,
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: ['image'],
      },
    });

  it('409 blocks a direct POST when a step binds a deleted model, with Chinese details and alternatives', async () => {
    const { app, triggerRun } = runHarness({
      graph: modelRunGraph({
        stepModels: { llm: { modelId: 'm-gone', source: 'user_selected' } },
      }),
      models: [model('m-ok')],
      defaults: { llmModelId: 'm-ok' },
      ready: (refs) => refs.map((ref) => ({ ref, ok: true })),
    });
    const response = await app.request(runRequest({ graphId: 'g-model' }));
    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      code: string;
      message: string;
      details: { steps: Array<Record<string, unknown>> };
    };
    expect(body.code).toBe('model_preflight_failed');
    expect(body.message).toMatch(/运行前模型体检未通过/u);
    expect(body.message).toContain('写作步骤');
    expect(body.details.steps).toHaveLength(1);
    expect(body.details.steps[0]).toMatchObject({
      stepId: 's-write',
      stepLabel: '写作步骤',
      slot: 'llm',
      modelId: 'm-gone',
      status: 'missing',
    });
    expect(String(body.details.steps[0]?.reason)).toContain('不存在');
    expect(
      (body.details.steps[0]?.alternatives as Array<{ modelId: string }>).map(
        (entry) => entry.modelId,
      ),
    ).toEqual(['m-ok']);
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it.each([
    ['disabled model', 'm-dead', 'disabled', '已停用'],
    ['disabled channel', 'm-provider-off', 'provider_disabled', '已停用'],
    ['channel without key', 'm-nokey', 'provider_incomplete', 'API Key'],
  ] as const)(
    '409 blocks a direct POST when the step model is %s',
    async (_name, modelId, expectedStatus, expectedFragment) => {
      const models = [
        model('m-dead', { enabled: false }),
        model('m-provider-off', { providerId: 'p-off', providerName: '停用渠道' }),
        model('m-nokey'),
        model('m-ok'),
      ];
      const { app, triggerRun } = runHarness({
        graph: modelRunGraph({
          stepModels: { llm: { modelId, source: 'user_selected' } },
        }),
        models,
        providers: [provider(), provider({ id: 'p-off', name: '停用渠道', enabled: false })],
        defaults: { llmModelId: 'm-ok' },
        ready: (refs) =>
          refs.map((ref) => {
            if (ref === 'm-dead') return { ref, ok: false, reason: 'disabled' as const };
            if (ref === 'm-nokey') {
              return {
                ref,
                ok: false,
                reason: 'no_key' as const,
                message: '该渠道还没有配置 API Key。',
              };
            }
            return { ref, ok: true };
          }),
      });
      const response = await app.request(runRequest({ graphId: 'g-model' }));
      expect(response.status).toBe(409);
      const body = (await response.json()) as {
        code: string;
        details: { steps: Array<Record<string, unknown>> };
      };
      expect(body.code).toBe('model_preflight_failed');
      expect(body.details.steps[0]).toMatchObject({ modelId, status: expectedStatus });
      expect(String(body.details.steps[0]?.reason)).toContain(expectedFragment);
      expect(triggerRun).not.toHaveBeenCalled();
    },
  );

  it('409 blocks when the workspace default language model is missing', async () => {
    const { app, triggerRun } = runHarness({
      graph: modelRunGraph(),
      models: [],
      defaults: {},
      ready: () => [],
    });
    const response = await app.request(runRequest({ graphId: 'g-model' }));
    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      code: string;
      details: { steps: Array<Record<string, unknown>> };
    };
    expect(body.code).toBe('model_preflight_failed');
    expect(body.details.steps[0]).toMatchObject({ status: 'missing' });
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('answers 422 with a clear error for malformed or illegal modelOverrides', async () => {
    const cases: Array<{ label: string; body: Record<string, unknown>; fragment: string }> = [
      { label: 'string overrides', body: { modelOverrides: 'bad' }, fragment: 'modelOverrides' },
      { label: 'array overrides', body: { modelOverrides: [] }, fragment: 'modelOverrides' },
      { label: 'null overrides', body: { modelOverrides: null }, fragment: 'modelOverrides' },
      {
        label: 'unknown step',
        body: { modelOverrides: { 's-missing': { llmModelId: 'm-ok' } } },
        fragment: '不存在',
      },
      {
        label: 'non-object step override',
        body: { modelOverrides: { 's-write': 'bad' } },
        fragment: '必须是对象',
      },
      {
        label: 'empty step override',
        body: { modelOverrides: { 's-write': {} } },
        fragment: '至少需要指定',
      },
      {
        label: 'unsupported slot key',
        body: { modelOverrides: { 's-write': { ttsModelId: 'm-ok' } } },
        fragment: '不支持',
      },
      {
        label: 'blank model id',
        body: { modelOverrides: { 's-write': { llmModelId: '  ' } } },
        fragment: '非空字符串',
      },
      {
        label: 'deleted model',
        body: { modelOverrides: { 's-write': { llmModelId: 'm-gone' } } },
        fragment: '不存在',
      },
      {
        label: 'kind mismatch',
        body: { modelOverrides: { 's-write': { llmModelId: 'm-image' } } },
        fragment: '不匹配',
      },
      {
        label: 'disabled model',
        body: { modelOverrides: { 's-write': { llmModelId: 'm-dead' } } },
        fragment: '已停用',
      },
      {
        label: 'model without key',
        body: { modelOverrides: { 's-write': { llmModelId: 'm-nokey' } } },
        fragment: '未就绪',
      },
    ];
    const models = [
      model('m-ok'),
      model('m-image', {
        kind: 'image',
        capabilities: {
          vision: 'unknown',
          toolCall: true,
          reasoning: { supported: false, tiers: [] },
          inputModalities: ['text'],
          outputModalities: ['image'],
        },
      }),
      model('m-dead', { enabled: false }),
      model('m-nokey'),
    ];
    for (const entry of cases) {
      const { app, triggerRun } = runHarness({
        graph: modelRunGraph({
          stepModels: { llm: { modelId: 'm-ok', source: 'user_selected' } },
        }),
        models,
        defaults: { llmModelId: 'm-ok' },
        ready: (refs) =>
          refs.map((ref) => {
            if (ref === 'm-dead') return { ref, ok: false, reason: 'disabled' as const };
            if (ref === 'm-nokey') {
              return { ref, ok: false, reason: 'no_key' as const, message: '该渠道还没有配置 API Key。' };
            }
            return { ref, ok: true };
          }),
      });
      const response = await app.request(
        runRequest({ graphId: 'g-model', ...entry.body }),
      );
      expect(response.status, entry.label).toBe(422);
      const body = (await response.json()) as { message: string };
      expect(body.message, entry.label).toContain(entry.fragment);
      expect(triggerRun, entry.label).not.toHaveBeenCalled();
    }
  });

  it('422 rejects overriding a slot a builtin transform step does not have', async () => {
    const { app, triggerRun } = runHarness({
      graph: transformGraph(),
      models: [model('m-ok')],
      defaults: { llmModelId: 'm-ok' },
      ready: (refs) => refs.map((ref) => ({ ref, ok: true })),
    });
    const response = await app.request(
      runRequest({ graphId: 'g-model', modelOverrides: { 's-write': { llmModelId: 'm-ok' } } }),
    );
    expect(response.status).toBe(422);
    const body = (await response.json()) as { message: string };
    expect(body.message).toContain('没有语言模型槽位');
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('applies a valid modelOverrides only to this run and never rewrites the draft', async () => {
    const graph = modelRunGraph({
      stepModels: { llm: { modelId: 'm-dead', source: 'user_selected' } },
    });
    const before = JSON.stringify(graph);
    const { app, triggerRun, save, mutate, current, readyCalls } = runHarness({
      graph,
      models: [model('m-dead', { enabled: false }), model('m-ok')],
      defaults: { llmModelId: 'm-ok' },
      ready: (refs) =>
        refs.map((ref) => {
          if (ref === 'm-dead') return { ref, ok: false, reason: 'disabled' as const };
          return { ref, ok: true };
        }),
    });
    const response = await app.request(
      runRequest({
        graphId: 'g-model',
        modelOverrides: { 's-write': { llmModelId: 'm-ok' } },
      }),
    );
    expect(response.status).toBe(201);
    expect(triggerRun).toHaveBeenCalledTimes(1);
    const call = triggerRun.mock.calls[0]![0];
    const snapshot = call['graphSnapshot'] as GraphIR;
    const snapshotStep = snapshot.nodes.find((node) => node.id === 's-write');
    expect(
      snapshotStep?.nodeType === 'step' ? snapshotStep.models?.llm?.modelId : undefined,
    ).toBe('m-ok');
    // The saved draft is untouched: no override write-back, no mutation/save record.
    expect(JSON.stringify(current.graph)).toBe(before);
    const draftStep = current.graph.nodes.find((node) => node.id === 's-write');
    expect(
      draftStep?.nodeType === 'step' ? draftStep.models?.llm?.modelId : undefined,
    ).toBe('m-dead');
    expect(save).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
    // Catalogue and readiness were loaded once (no per-step N+1 queries).
    expect(readyCalls).toHaveLength(1);
    expect(readyCalls[0]).toEqual(['m-dead', 'm-ok']);
  });

  it('does not block a vision suggestion when an image-reading step uses a text-only model', async () => {
    const textOnly = model('m-text', {
      visionState: 'false',
      capabilities: {
        vision: 'false',
        toolCall: true,
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: ['text'],
      },
    });
    const { app, triggerRun } = runHarness({
      graph: modelRunGraph({
        inputMedia: 'image',
        stepModels: { llm: { modelId: 'm-text', source: 'user_selected' } },
      }),
      models: [textOnly],
      defaults: { llmModelId: 'm-text' },
      ready: (refs) => refs.map((ref) => ({ ref, ok: true })),
    });
    const response = await app.request(runRequest({ graphId: 'g-model' }));
    expect(response.status).toBe(201);
    expect(triggerRun).toHaveBeenCalledTimes(1);
  });

  const imageWriterSkill = [
    '---',
    'name: image-writer',
    'description: 根据文案生成封面配图',
    'executionTier: agentic',
    'allowedTools:',
    '  - read_file',
    '  - generate_image',
    '---',
    '',
    '# image writer',
  ].join('\n');

  it('409 blocks a skill step whose generate_image grant needs an image model it cannot resolve', async () => {
    const skillsRoot = await makeSkillsRoot([{ dir: 'image-writer', markdown: imageWriterSkill }]);
    try {
      const { app, triggerRun } = runHarness({
        graph: modelRunGraph({ skillRef: { skillId: 'image-writer', skillVersion: '1.0.0' } }),
        models: [model('m-ok'), imageModelView('m-image')],
        // No workspace image default: the skill grant is what makes an image slot mandatory.
        defaults: { llmModelId: 'm-ok' },
        skillsRoot,
        ready: (refs) => refs.map((ref) => ({ ref, ok: true })),
      });
      const response = await app.request(runRequest({ graphId: 'g-model' }));
      expect(response.status).toBe(409);
      const body = (await response.json()) as {
        code: string;
        details: { steps: Array<Record<string, unknown>> };
      };
      expect(body.code).toBe('model_preflight_failed');
      const imageStep = body.details.steps.find((step) => step['slot'] === 'image');
      expect(imageStep).toMatchObject({ stepId: 's-write', slot: 'image', status: 'missing' });
      expect(String(imageStep?.['reason'])).toContain('生图模型');
      expect(
        (imageStep?.['alternatives'] as Array<{ modelId: string }>).map((entry) => entry.modelId),
      ).toEqual(['m-image']);
      expect(triggerRun).not.toHaveBeenCalled();
    } finally {
      await rm(skillsRoot, { recursive: true, force: true });
    }
  });

  it('allows a one-run imageModelId override for a generate_image skill step and freezes it', async () => {
    const skillsRoot = await makeSkillsRoot([{ dir: 'image-writer', markdown: imageWriterSkill }]);
    try {
      const { app, triggerRun } = runHarness({
        graph: modelRunGraph({ skillRef: { skillId: 'image-writer', skillVersion: '1.0.0' } }),
        models: [model('m-ok'), imageModelView('m-image')],
        defaults: { llmModelId: 'm-ok' },
        skillsRoot,
        ready: (refs) => refs.map((ref) => ({ ref, ok: true })),
      });
      const response = await app.request(
        runRequest({
          graphId: 'g-model',
          modelOverrides: { 's-write': { imageModelId: 'm-image' } },
        }),
      );
      expect(response.status).toBe(201);
      expect(triggerRun).toHaveBeenCalledTimes(1);
      const call = triggerRun.mock.calls[0]![0] as Record<string, unknown>;
      // The server tells the snapshot builder which steps need an image slot.
      expect(call['imageStepIds']).toEqual(['s-write']);
      const snapshot = call['graphSnapshot'] as GraphIR;
      const step = snapshot.nodes.find((node) => node.id === 's-write');
      expect(step?.nodeType === 'step' ? step.models?.image?.modelId : undefined).toBe('m-image');
    } finally {
      await rm(skillsRoot, { recursive: true, force: true });
    }
  });

  it('reads generate_image from a private variant frontmatter over the base skill grant', async () => {
    const baseSkill = [
      '---',
      'name: image-writer',
      'description: base',
      'executionTier: agentic',
      'allowedTools:',
      '  - read_file',
      '---',
      '',
      '# base',
    ].join('\n');
    const variantMarkdown = [
      '---',
      'name: image-writer',
      'description: variant',
      'executionTier: agentic',
      'allowedTools:',
      '  - read_file',
      '  - generate_image',
      '---',
      '',
      '# variant',
    ].join('\n');
    const skillsRoot = await makeSkillsRoot([{ dir: 'image-writer', markdown: baseSkill }]);
    try {
      const { app, triggerRun } = runHarness({
        graph: modelRunGraph({
          skillRef: {
            skillId: 'image-writer',
            skillVersion: '1.0.0',
            variant: {
              baseSkillId: 'image-writer',
              baseSkillVersion: '1.0.0',
              variantId: 'v1',
              skillMarkdown: variantMarkdown,
              inputs: [],
              outputs: [],
            },
          },
        }),
        models: [model('m-ok'), imageModelView('m-image')],
        defaults: { llmModelId: 'm-ok' },
        skillsRoot,
        ready: (refs) => refs.map((ref) => ({ ref, ok: true })),
      });
      const response = await app.request(runRequest({ graphId: 'g-model' }));
      expect(response.status).toBe(409);
      const body = (await response.json()) as {
        details: { steps: Array<Record<string, unknown>> };
      };
      expect(body.details.steps.some((step) => step['slot'] === 'image')).toBe(true);
      expect(triggerRun).not.toHaveBeenCalled();
    } finally {
      await rm(skillsRoot, { recursive: true, force: true });
    }
  });

  it('does not block when a private variant narrows the base skill grant to drop generate_image', async () => {
    // Review P2-2(a): the effective grant is the variant's `allowedTools` when it declares one,
    // so dropping `generate_image` from a base that had it must lift the image-slot requirement.
    const baseSkill = [
      '---',
      'name: image-writer',
      'description: base',
      'executionTier: agentic',
      'allowedTools:',
      '  - read_file',
      '  - generate_image',
      '---',
      '',
      '# base',
    ].join('\n');
    const narrowedVariant = [
      '---',
      'name: image-writer',
      'description: narrowed',
      'executionTier: agentic',
      'allowedTools:',
      '  - read_file',
      '---',
      '',
      '# narrowed',
    ].join('\n');
    const skillsRoot = await makeSkillsRoot([{ dir: 'image-writer', markdown: baseSkill }]);
    try {
      const { app, triggerRun } = runHarness({
        graph: modelRunGraph({
          skillRef: {
            skillId: 'image-writer',
            skillVersion: '1.0.0',
            variant: {
              baseSkillId: 'image-writer',
              baseSkillVersion: '1.0.0',
              variantId: 'narrow',
              skillMarkdown: narrowedVariant,
              inputs: [],
              outputs: [],
            },
          },
        }),
        models: [model('m-ok'), imageModelView('m-image')],
        defaults: { llmModelId: 'm-ok' },
        skillsRoot,
        ready: (refs) => refs.map((ref) => ({ ref, ok: true })),
      });
      const response = await app.request(runRequest({ graphId: 'g-model' }));
      expect(response.status).toBe(201);
      expect(triggerRun).toHaveBeenCalledTimes(1);
      const call = triggerRun.mock.calls[0]![0] as Record<string, unknown>;
      expect(call['imageStepIds']).toBeUndefined();
    } finally {
      await rm(skillsRoot, { recursive: true, force: true });
    }
  });

  it('falls back to a base skill grant that includes generate_image when the variant declares none', async () => {
    // Review P2-2(b): a variant without `allowedTools` in frontmatter cannot narrow the grant,
    // so the base's `generate_image` still makes an image slot mandatory (409 here since none resolves).
    const baseSkill = [
      '---',
      'name: image-writer',
      'description: base',
      'executionTier: agentic',
      'allowedTools:',
      '  - read_file',
      '  - generate_image',
      '---',
      '',
      '# base',
    ].join('\n');
    const variantWithoutFrontmatter = '# variant with no frontmatter at all';
    const skillsRoot = await makeSkillsRoot([{ dir: 'image-writer', markdown: baseSkill }]);
    try {
      const { app, triggerRun } = runHarness({
        graph: modelRunGraph({
          skillRef: {
            skillId: 'image-writer',
            skillVersion: '1.0.0',
            variant: {
              baseSkillId: 'image-writer',
              baseSkillVersion: '1.0.0',
              variantId: 'no-frontmatter',
              skillMarkdown: variantWithoutFrontmatter,
              inputs: [],
              outputs: [],
            },
          },
        }),
        models: [model('m-ok'), imageModelView('m-image')],
        defaults: { llmModelId: 'm-ok' },
        skillsRoot,
        ready: (refs) => refs.map((ref) => ({ ref, ok: true })),
      });
      const response = await app.request(runRequest({ graphId: 'g-model' }));
      expect(response.status).toBe(409);
      const body = (await response.json()) as {
        details: { steps: Array<Record<string, unknown>> };
      };
      expect(body.details.steps.some((step) => step['slot'] === 'image')).toBe(true);
      expect(triggerRun).not.toHaveBeenCalled();
    } finally {
      await rm(skillsRoot, { recursive: true, force: true });
    }
  });

  it('does not block a browser-agent step on a text-only model (vision is only a suggestion)', async () => {
    const textOnly = model('m-text', {
      visionState: 'false',
      capabilities: {
        vision: 'false',
        toolCall: true,
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: ['text'],
      },
    });
    const { app, triggerRun } = runHarness({
      graph: modelRunGraph({ skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' } }),
      models: [textOnly],
      defaults: { llmModelId: 'm-text' },
      ready: (refs) => refs.map((ref) => ({ ref, ok: true })),
    });
    const response = await app.request(runRequest({ graphId: 'g-model' }));
    expect(response.status).toBe(201);
    expect(triggerRun).toHaveBeenCalledTimes(1);
  });


describe('GET /runs/:runId/nodes/:nodeId/items — browser queue state derivation (Issue #158)', () => {
  it('derives waitingForBrowser/waitingAhead from replayed payload and clears on acquired', async () => {
    const graph: GraphIR = {
      graphId: 'g-1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 's-a',
          nodeType: 'step',
          label: 'step',
          kind: 'skill',
          executionTier: 'fast',
          skillRef: { skillId: 's', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
        },
        {
          id: 'a-out',
          nodeType: 'artifact',
          label: 'out',
          dataType: { media: 'json', cardinality: 'single' },
        },
      ],
      edges: [
        {
          id: 'e-out',
          source: 's-a',
          target: 'a-out',
          direction: 'step_to_artifact',
          slot: 'out',
          kind: 'data',
        },
      ],
    } as unknown as GraphIR;
    const runRow = {
      id: 'run-q',
      workspaceId: 'ws-test',
      graphId: 'g-1',
      graphVersion: 1,
      status: 'running',
      graphSnapshot: graph,
      blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
    };
    const itemRows = [
      {
        runId: 'run-q',
        nodeId: 's-a',
        itemKey: 'e1',
        lineageId: null,
        attempt: 1,
        state: 'running',
        variantHash: null,
        inputHash: null,
        error: null,
      },
      {
        runId: 'run-q',
        nodeId: 's-a',
        itemKey: 'e2',
        lineageId: null,
        attempt: 1,
        state: 'running',
        variantHash: null,
        inputHash: null,
        error: null,
      },
    ];
    // Simulate event-bus replay: envelope `itemKey` survives, top-level `waitingAhead` does
    // not; only payload.waitingAhead remains (the double-write requirement).
    const replayedEvents = [
      {
        runId: 'run-q',
        nodeId: 's-a',
        itemKey: 'e1',
        attempt: 1,
        seq: 1,
        ts: 1,
        kind: 'browser_queue_waiting',
        payload: { itemKey: 'e1', waitingAhead: 2 },
      },
      {
        runId: 'run-q',
        nodeId: 's-a',
        itemKey: 'e1',
        attempt: 1,
        seq: 2,
        ts: 2,
        kind: 'browser_queue_acquired',
        payload: { itemKey: 'e1' },
      },
      {
        runId: 'run-q',
        nodeId: 's-a',
        itemKey: 'e2',
        attempt: 1,
        seq: 3,
        ts: 3,
        kind: 'browser_queue_waiting',
        payload: { itemKey: 'e2', waitingAhead: 1 },
      },
    ] as unknown as CanvasStreamEvent[];
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: {
        select: () => {
          const chain = {
            from: (table: unknown) => {
              const rows =
                table === runs
                  ? [runRow]
                  : table === runItems
                    ? itemRows
                    : table === runNodeAutoRelease || table === artifactsTable
                      ? []
                      : [];
              const next = {
                from: () => next,
                where: () => next,
                orderBy: () => next,
                limit: () => next,
                then: (resolve: (value: unknown[]) => unknown) =>
                  Promise.resolve(rows).then(resolve),
              };
              return next;
            },
          };
          return chain;
        },
      },
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: { replayAfterSeq: async () => replayedEvents },
      storage: { getDownloadUrl: async () => 'http://127.0.0.1/x' },
    } as unknown as Dependencies;
    const app = createApiRoutes(deps);
    const response = await app.request(
      new Request('http://127.0.0.1/runs/run-q/nodes/s-a/items'),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      items: Array<{
        itemKey: string;
        state: string;
        waitingForBrowser?: boolean;
        waitingAhead?: number;
      }>;
    };
    const byKey = new Map(body.items.map((item) => [item.itemKey, item]));
    expect(byKey.get('e1')?.waitingForBrowser).toBeUndefined();
    expect(byKey.get('e1')?.waitingAhead).toBeUndefined();
    expect(byKey.get('e1')?.state).toBe('running');
    expect(byKey.get('e2')?.waitingForBrowser).toBe(true);
    expect(byKey.get('e2')?.waitingAhead).toBe(1);
    expect(byKey.get('e2')?.state).toBe('running');
  });

  it('does not expand RunItemState when waiting for the browser queue', async () => {
    const app = createApiRoutes({
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: {
        select: () => {
          const chain = {
            from: (table: unknown) => {
              const rows =
                table === runs
                  ? [
                      {
                        id: 'run-q2',
                        workspaceId: 'ws-test',
                        graphId: 'g-1',
                        graphVersion: 1,
                        status: 'running',
                        graphSnapshot: {
                          graphId: 'g-1',
                          version: 1,
                          blackboardSchemaVersion: 1,
                          nodes: [
                            {
                              id: 's-a',
                              nodeType: 'step',
                              label: 'step',
                              kind: 'skill',
                              executionTier: 'fast',
                              skillRef: { skillId: 's', skillVersion: '1' },
                              inputs: [],
                              outputs: [],
                              config: {},
                            },
                          ],
                          edges: [],
                        },
                        blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
                      },
                    ]
                  : table === runItems
                    ? [
                        {
                          runId: 'run-q2',
                          nodeId: 's-a',
                          itemKey: 'e1',
                          lineageId: null,
                          attempt: 1,
                          state: 'running',
                          variantHash: null,
                          inputHash: null,
                          error: null,
                        },
                      ]
                    : [];
              const next = {
                from: () => next,
                where: () => next,
                orderBy: () => next,
                limit: () => next,
                then: (resolve: (value: unknown[]) => unknown) =>
                  Promise.resolve(rows).then(resolve),
              };
              return next;
            },
          };
          return chain;
        },
      },
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: {
        replayAfterSeq: async () => [
          {
            runId: 'run-q2',
            nodeId: 's-a',
            itemKey: 'e1',
            attempt: 1,
            seq: 1,
            ts: 1,
            kind: 'browser_queue_waiting',
            payload: { itemKey: 'e1', waitingAhead: 0 },
          },
        ] as unknown as CanvasStreamEvent[],
      },
    } as unknown as Dependencies);
    const response = await app.request(
      new Request('http://127.0.0.1/runs/run-q2/nodes/s-a/items'),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      items: Array<{ state: string; waitingForBrowser?: boolean; waitingAhead?: number }>;
    };
    expect(body.items[0]).toMatchObject({
      state: 'running',
      waitingForBrowser: true,
      waitingAhead: 0,
    });
    expect(body.items[0]?.state).not.toBe('waiting_for_browser');
  });
  it('does not leak browser waiting state across nodes, attempts or terminal items', async () => {
    const graph = {
      graphId: 'g-1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 's-a',
          nodeType: 'step',
          label: 'step',
          kind: 'skill',
          executionTier: 'fast',
          skillRef: { skillId: 's', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
        },
        {
          id: 's-other',
          nodeType: 'step',
          label: 'other',
          kind: 'skill',
          executionTier: 'fast',
          skillRef: { skillId: 's', skillVersion: '1' },
          inputs: [],
          outputs: [],
          config: {},
        },
        {
          id: 'a-out',
          nodeType: 'artifact',
          label: 'out',
          dataType: { media: 'json', cardinality: 'single' },
        },
      ],
      edges: [
        {
          id: 'e-out',
          source: 's-a',
          target: 'a-out',
          direction: 'step_to_artifact',
          slot: 'out',
          kind: 'data',
        },
      ],
    } as unknown as GraphIR;
    const runRow = {
      id: 'run-q3',
      workspaceId: 'ws-test',
      graphId: 'g-1',
      graphVersion: 1,
      status: 'running',
      graphSnapshot: graph,
      blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
    };
    const itemRows = [
      {
        runId: 'run-q3',
        nodeId: 's-a',
        itemKey: 'e1',
        lineageId: null,
        attempt: 1,
        state: 'succeeded',
        variantHash: null,
        inputHash: null,
        error: null,
      },
      {
        runId: 'run-q3',
        nodeId: 's-a',
        itemKey: 'e2',
        lineageId: null,
        attempt: 1,
        state: 'running',
        variantHash: null,
        inputHash: null,
        error: null,
      },
      {
        runId: 'run-q3',
        nodeId: 's-a',
        itemKey: 'e3',
        lineageId: null,
        attempt: 2,
        state: 'running',
        variantHash: null,
        inputHash: null,
        error: null,
      },
      {
        runId: 'run-q3',
        nodeId: 's-a',
        itemKey: 'e4',
        lineageId: null,
        attempt: 2,
        state: 'running',
        variantHash: null,
        inputHash: null,
        error: null,
      },
    ];
    const replayedEvents = [
      {
        runId: 'run-q3',
        nodeId: 's-a',
        itemKey: 'e1',
        attempt: 1,
        seq: 1,
        ts: 1,
        kind: 'browser_queue_waiting',
        payload: { itemKey: 'e1', waitingAhead: 0 },
      },
      {
        runId: 'run-q3',
        nodeId: 's-other',
        itemKey: 'e2',
        attempt: 1,
        seq: 2,
        ts: 2,
        kind: 'browser_queue_waiting',
        payload: { itemKey: 'e2', waitingAhead: 0 },
      },
      {
        runId: 'run-q3',
        nodeId: 's-a',
        itemKey: 'e3',
        attempt: 1,
        seq: 3,
        ts: 3,
        kind: 'browser_queue_waiting',
        payload: { itemKey: 'e3', waitingAhead: 0 },
      },
      {
        runId: 'run-q3',
        nodeId: 's-a',
        itemKey: 'e4',
        attempt: 2,
        seq: 4,
        ts: 4,
        kind: 'browser_queue_waiting',
        payload: { itemKey: 'e4', waitingAhead: 0 },
      },
      {
        runId: 'run-q3',
        nodeId: 'a-out',
        itemKey: 'e4',
        attempt: 2,
        seq: 5,
        ts: 5,
        kind: 'artifact_ready',
        payload: { itemKey: 'e4' },
      },
    ] as unknown as CanvasStreamEvent[];
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'gpt-image-2',
      },
      db: {
        select: () => {
          const chain = {
            from: (table: unknown) => {
              const rows =
                table === runs
                  ? [runRow]
                  : table === runItems
                    ? itemRows
                    : table === runNodeAutoRelease || table === artifactsTable
                      ? []
                      : [];
              const next = {
                from: () => next,
                where: () => next,
                orderBy: () => next,
                limit: () => next,
                then: (resolve: (value: unknown[]) => unknown) =>
                  Promise.resolve(rows).then(resolve),
              };
              return next;
            },
          };
          return chain;
        },
      },
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: { replayAfterSeq: async () => replayedEvents },
      storage: { getDownloadUrl: async () => 'http://127.0.0.1/x' },
    } as unknown as Dependencies;
    const response = await createApiRoutes(deps).request(
      new Request('http://127.0.0.1/runs/run-q3/nodes/s-a/items'),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      items: Array<{ itemKey: string; waitingForBrowser?: boolean; waitingAhead?: number }>;
    };
    for (const item of body.items) {
      expect(item.waitingForBrowser).toBeUndefined();
      expect(item.waitingAhead).toBeUndefined();
    }
  });
});
});


describe('GET /runs stale queued guard with workflow waits', () => {
  it('atomically preserves waiting, matched/pending, running and concurrent terminal runs while failing unattached stale queued runs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sl-runs-guard-'));
    const database = await createPgliteDatabaseRuntime({ dataDir: dir });
    await database.connect();
    await database.migrate();
    try {
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const snapshot = {
        graphId: 'g-1',
        version: 1,
        blackboardSchemaVersion: 1,
        nodes: [],
        edges: [],
      };
      const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
      await database.db.insert(runs).values([
        {
          id: 'blocked-waiting',
          workspaceId: 'ws-test',
          graphId: 'g-1',
          graphVersion: 1,
          graphSnapshot: snapshot,
          blackboardSnapshot: blackboard,
          status: 'queued',
          createdAt: old,
          updatedAt: old,
        },
        {
          id: 'blocked-matched-pending',
          workspaceId: 'ws-test',
          graphId: 'g-1',
          graphVersion: 1,
          graphSnapshot: snapshot,
          blackboardSnapshot: blackboard,
          status: 'queued',
          createdAt: old,
          updatedAt: old,
        },
        {
          id: 'blocked-running',
          workspaceId: 'ws-test',
          graphId: 'g-1',
          graphVersion: 1,
          graphSnapshot: snapshot,
          blackboardSnapshot: blackboard,
          status: 'queued',
          createdAt: old,
          updatedAt: old,
        },
        {
          id: 'stale-run',
          workspaceId: 'ws-test',
          graphId: 'g-1',
          graphVersion: 1,
          graphSnapshot: snapshot,
          blackboardSnapshot: blackboard,
          status: 'queued',
          createdAt: old,
          updatedAt: old,
        },
        {
          id: 'concurrent-aborted',
          workspaceId: 'ws-test',
          graphId: 'g-1',
          graphVersion: 1,
          graphSnapshot: snapshot,
          blackboardSnapshot: blackboard,
          status: 'queued',
          createdAt: old,
          updatedAt: old,
        },
      ]);
      await database.db.insert(workflowRuns).values([
        {
          id: 'wf-waiting',
          functionId: 'run-fn',
          triggerEventName: 'secondloop/run.requested',
          eventData: { runId: 'blocked-waiting' },
          status: 'waiting',
          nextRunAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: 'wf-matched-pending',
          functionId: 'run-fn',
          triggerEventName: 'secondloop/run.requested',
          eventData: { runId: 'blocked-matched-pending' },
          status: 'pending',
          nextRunAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: 'wf-running',
          functionId: 'run-fn',
          triggerEventName: 'secondloop/run.requested',
          eventData: { runId: 'blocked-running' },
          status: 'running',
          nextRunAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]);
      await database.db.insert(workflowWaits).values([
        {
          runId: 'wf-waiting',
          stepId: 'approval',
          eventName: 'secondloop/approval.submitted',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          status: 'waiting',
          createdAt: new Date(),
        },
        {
          runId: 'wf-matched-pending',
          stepId: 'approval',
          eventName: 'secondloop/approval.submitted',
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          status: 'matched',
          matchedEventId: 'evt-approval',
          matchedEvent: { name: 'secondloop/approval.submitted', data: {} },
          createdAt: new Date(),
        },
      ]);
      const deps = {
        config: { workspaceId: 'ws-test', signingSecret: 'secret' },
        db: database.db,
        auth: { verifyRequest: async () => ({ actorId: 'operator', workspaceId: 'ws-test', role: 'owner' }) },
        eventBus: { replayAfterSeq: async () => [] },
        workflows: { latest: async () => ({ graphId: 'g-1' }) },
      } as unknown as Dependencies;
      const app = createApiRoutes(deps);

      // Race an abort write against the GET guard; whichever transaction runs first, the
      // terminal aborted state must survive.
      const guardPromise = app.request(new Request('http://127.0.0.1/runs?graphId=g-1&limit=10'));
      const abortPromise = database.db
        .update(runs)
        .set({ status: 'aborted', updatedAt: new Date() })
        .where(eq(runs.id, 'concurrent-aborted'));
      const [response] = await Promise.all([guardPromise, abortPromise]);
      expect(response.status).toBe(200);
      const rows = await database.db.select().from(runs);
      const byId = new Map(rows.map((row) => [row.id, row.status]));
      expect(byId.get('blocked-waiting')).toBe('queued');
      expect(byId.get('blocked-matched-pending')).toBe('queued');
      expect(byId.get('blocked-running')).toBe('queued');
      expect(byId.get('concurrent-aborted')).toBe('aborted');
      expect(byId.get('stale-run')).toBe('failed');
    } finally {
      await database.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 30_000);
});


describe('abortRunById shared helper (Issue #203)', () => {
  const STARTED: CanvasStreamEvent = {
    runId: 'run-abort',
    nodeId: 'write-note',
    attempt: 1,
    seq: 1,
    ts: 1,
    kind: 'node_started',
    payload: {},
  };

  function harness(options: {
    status: string;
    returningRows?: unknown[];
    sendError?: Error;
  }) {
    const published: CanvasStreamEvent[] = [];
    const updates: unknown[] = [];
    const send = vi.fn(async () => {
      if (options.sendError !== undefined) throw options.sendError;
    });
    const closeStdioForRun = vi.fn(async () => {});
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
          const rows = isRunLookup
            ? [{ id: 'run-abort', workspaceId: 'ws-test', status: options.status }]
            : [];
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
            if (options.returningRows !== undefined) {
              return {
                where: () =>
                  Object.assign(Promise.resolve(undefined), {
                    returning: async () => options.returningRows,
                  }),
              };
            }
            return { where: async () => undefined };
          },
        }),
      },
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      eventBus: {
        replayAfterSeq: async () => [STARTED],
        publish: async (runId: string, event: CanvasStreamEvent) => {
          published.push({ ...event, runId });
        },
      },
      scheduler: { kind: 'local', runtime: { send } },
      sandbox: { abortJob: async () => {}, killJob: async () => {} },
      mcpExecution: { closeStdioForRun },
      durableRunner: { runner: { sendHumanSignal: async () => {} } },
      repository: { getActiveJobId: async () => null },
    } as unknown as Dependencies;
    return { deps, published, updates, send, closeStdioForRun };
  }

  it('claims and cleans up an active run (events, cancel broadcast, stdio, secrets)', async () => {
    const { deps, published, updates, send, closeStdioForRun } = harness({
      status: 'running',
    });
    clearRunSecrets('run-abort');
    registerRunSecret('run-abort', 'sk-transient');
    expect(knownRunSecrets('run-abort')).toEqual(['sk-transient']);

    const result = await abortRunById(deps, 'run-abort');

    expect(result).toEqual({ ok: true });
    expect(updates).toHaveLength(1);
    expect(published.some((event) => event.kind === 'node_aborted' && event.nodeId === 'write-note'))
      .toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ data: { runId: 'run-abort' } }));
    expect(closeStdioForRun).toHaveBeenCalledWith('run-abort');
    expect(knownRunSecrets('run-abort')).toEqual([]);
  });

  it('verifies the CAS returning branch: a lost race is a no-op without cleanup', async () => {
    const { deps, published, updates, send, closeStdioForRun } = harness({
      status: 'running',
      returningRows: [],
    });
    const result = await abortRunById(deps, 'run-abort');
    expect(result).toEqual({ ok: true });
    expect(updates).toHaveLength(1);
    expect(published).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(closeStdioForRun).not.toHaveBeenCalled();
  });

  it('verifies the CAS returning branch: a won race cleans up normally', async () => {
    const { deps, published, send, closeStdioForRun } = harness({
      status: 'running',
      returningRows: [{ id: 'run-abort' }],
    });
    clearRunSecrets('run-abort');
    registerRunSecret('run-abort', 'sk-winner');

    const result = await abortRunById(deps, 'run-abort');

    expect(result).toEqual({ ok: true });
    expect(published.some((event) => event.kind === 'node_aborted')).toBe(true);
    expect(send).toHaveBeenCalled();
    expect(closeStdioForRun).toHaveBeenCalledWith('run-abort');
    expect(knownRunSecrets('run-abort')).toEqual([]);
  });

  it('still runs stdio + secret cleanup in finally when scheduler.send rejects', async () => {
    const failure = new Error('scheduler offline');
    const { deps, closeStdioForRun } = harness({
      status: 'running',
      sendError: failure,
    });
    clearRunSecrets('run-abort');
    registerRunSecret('run-abort', 'sk-transient-reject');
    expect(knownRunSecrets('run-abort')).toEqual(['sk-transient-reject']);

    await expect(abortRunById(deps, 'run-abort')).rejects.toBe(failure);

    expect(closeStdioForRun).toHaveBeenCalledWith('run-abort');
    expect(knownRunSecrets('run-abort')).toEqual([]);
  });

  it('is idempotent for terminal runs: returns status and mutates/publishes nothing', async () => {
    for (const status of ['succeeded', 'failed', 'aborted'] as const) {
      const { deps, published, updates, send, closeStdioForRun } = harness({ status });
      const result = await abortRunById(deps, 'run-abort');
      expect(result).toEqual({ ok: true, status });
      expect(updates).toHaveLength(0);
      expect(published).toEqual([]);
      expect(send).not.toHaveBeenCalled();
      expect(closeStdioForRun).not.toHaveBeenCalled();
    }
  });

  it('returns null for a missing run (route maps that to 404)', async () => {
    const { deps } = harness({ status: 'running' });
    // Make the lookup return no row.
    (deps.db as unknown as { select: () => unknown }).select = () => {
      const chain = {
        from: () => chain,
        where: () => chain,
        limit: async () => [],
      };
      return chain;
    };
    expect(await abortRunById(deps, 'missing')).toBeNull();
  });
});
