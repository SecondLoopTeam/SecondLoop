import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import type { BlackboardSnapshot, BuildJobRecord, GraphIR } from '@secondloop/core';
import {
  createEnvModelCatalog,
  createSelfhostBuildEventBus,
  createSelfhostBuildJobStore,
  registerRunSecret,
  scrubRunText,
  type SelfhostBuildEventBus,
  type SelfhostBuildJobStore,
} from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { createBuildRoutes } from './build-routes.js';
import { runBuildJob } from './build-runner.js';

/**
 * Build-job integration tests (Issue #35 WP-A) against a real Postgres store + event log, with
 * a scripted model gateway. They pin the properties the spec cares most about:
 * - a build event/round-log/draft stream never carries a registered plaintext secret;
 * - an abort leaves no orphan workflow row and lands the job in `stopped`;
 * - the four action routes move the job through `continue` / `retry` / `abandon` / `stop`;
 * - `GET active` carries the (scrubbed) instruction and includes recoverable failed/stopped;
 * - the SSE subscribe-before-replay ordering loses no event emitted mid-replay.
 */

type SqlClient = ReturnType<typeof postgres>;

function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

/** Reuse the authoritative migration DDL instead of hand-copying the table shapes (P2-4). */
async function loadBuildJobDdl(): Promise<string[]> {
  const url = new URL('../../../packages/db/migrations/0010_build_jobs.sql', import.meta.url);
  const raw = await readFile(url, 'utf8');
  // Split only on the breakpoint on its own line: the file's header comment mentions the
  // literal `--> statement-breakpoint`, so a plain split would cut mid-comment.
  return raw
    .split(/\n\s*-->\s*statement-breakpoint\s*\n/u)
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}

async function withDb<T>(
  run: (db: PgDatabase<any>, sql: SqlClient) => Promise<T>,
): Promise<T> {
  const schema = `build_test_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await client.unsafe(`CREATE SCHEMA "${schema}"`);
    await client.unsafe(`SET search_path TO "${schema}"`);
    for (const statement of await loadBuildJobDdl()) await client.unsafe(statement);
    return await run(drizzle(client) as unknown as PgDatabase<any>, client);
  } finally {
    await client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end({ timeout: 5 });
  }
}

const emptyUsage = { promptTokens: 0, completionTokens: 0, sandboxSeconds: 0, modelCalls: 1 };

/** A repeated, invalid proposal that echoes `secret` in a step's config so scrubbing is tested. */
function invalidReplyEchoing(secret: string) {
  return {
    summary: `草稿含 ${secret}`,
    mutations: [
      {
        kind: 'addStep',
        node: {
          id: 'step-scrape',
          nodeType: 'step',
          label: `抓取 ${secret}`,
          kind: 'skill',
          executionTier: 'agentic',
          skillRef: { skillId: 'web-researcher', skillVersion: '1' },
          inputs: [],
          outputs: [
            { slot: 'report', label: '报告', required: true, dataType: { media: 'json', cardinality: 'single' } },
          ],
          config: { objective: `用 token=${secret} 抓取`, browserProfileKey: 'acct' },
          budget: { maxTokens: 4096 },
        },
      },
      {
        kind: 'addArtifact',
        node: { id: 'artifact-report', nodeType: 'artifact', label: '报告', dataType: { media: 'json', cardinality: 'single' } },
      },
      { kind: 'connect', edge: { source: 'step-scrape', target: 'artifact-report', slot: 'report' } },
    ],
  };
}

/** A fully-valid graph that also carries shared settings + a wrong-node-kind setApproval. */
const VALID_REPLY = {
  summary: '搭一条最小流程',
  mutations: [
    {
      kind: 'addArtifact',
      node: {
        id: 'brief',
        nodeType: 'artifact',
        label: '选题',
        dataType: { media: 'markdown', cardinality: 'single' },
        sourceInput: { value: '冷萃咖啡' },
      },
    },
    {
      kind: 'addStep',
      node: {
        id: 'write-note',
        nodeType: 'step',
        label: '写文案',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: { mode: 'inline_prompt', prompt: '把简报写成文案' },
        inputs: [
          { slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
        ],
        outputs: [
          { slot: 'note', label: 'Note', required: true, dataType: { media: 'json', cardinality: 'single' } },
        ],
        config: {},
        budget: { maxTokens: 8192 },
      },
    },
    {
      kind: 'addArtifact',
      node: { id: 'note', nodeType: 'artifact', label: '文案', dataType: { media: 'json', cardinality: 'single' } },
    },
    { kind: 'connect', edge: { source: 'brief', target: 'write-note', slot: 'brief' } },
    { kind: 'connect', edge: { source: 'write-note', target: 'note', slot: 'note' } },
    { kind: 'setBlackboard', entries: { topic: '冷萃' }, params: [{ key: 'tone', secret: false, type: 'string' }] },
    // Wrong node kind (setApproval on a step) — must be skipped, not 500 the build.
    { kind: 'setApproval', nodeId: 'write-note', requiresApproval: true },
  ],
};

interface Harness {
  deps: Dependencies;
  store: SelfhostBuildJobStore;
  bus: SelfhostBuildEventBus;
  created: Array<{ graphId: string; name: string }>;
  saved: Array<{ graphId: string; graph: GraphIR; blackboard: BlackboardSnapshot }>;
  renames: Array<{ graphId: string; expected: string; next: string }>;
}

function makeHarness(
  db: PgDatabase<any>,
  gateway: { invokeFastNode: (params: any) => Promise<any> },
  extra: { credentialResolver?: unknown; catalog?: unknown; skillsRoot?: string } = {},
): Harness {
  const store = createSelfhostBuildJobStore({ db: db as never });
  const bus = createSelfhostBuildEventBus({ db: db as never });
  const created: Array<{ graphId: string; name: string }> = [];
  const saved: Array<{ graphId: string; graph: GraphIR; blackboard: BlackboardSnapshot }> = [];
  const renames: Array<{ graphId: string; expected: string; next: string }> = [];
  const deps = {
    config: {
      workspaceId: 'ws-1',
      actorId: 'operator',
      signingSecret: 'secret',
      skillsRoot: extra.skillsRoot ?? '/tmp/secondloop-test-no-skills',
      llm: { baseUrl: '', apiKey: '', defaultModel: '' },
      imageModel: '',
    },
    auth: {
      verifyRequest: async (req: Request) =>
        req.headers.get('authorization') === 'Bearer test'
          ? { actorId: 'operator', workspaceId: 'ws-1', role: 'operator' }
          : null,
    },
    ...(extra.credentialResolver === undefined
      ? {}
      : { credentialResolver: extra.credentialResolver }),
    ...(extra.catalog === undefined ? {} : { catalog: extra.catalog }),
    buildJobs: store,
    buildEvents: bus,
    llmGateway: gateway,
    workflows: {
      create: async (params: { graphId: string; name: string }) => {
        created.push({ graphId: params.graphId, name: params.name });
      },
      renameIfCurrent: async (
        _workspaceId: string,
        graphId: string,
        expected: string,
        next: string,
      ) => {
        renames.push({ graphId, expected, next });
        return true;
      },
    },
    workbench: {
      save: async (params: { graphId: string; graph: GraphIR; blackboard: BlackboardSnapshot }) => {
        saved.push({ graphId: params.graphId, graph: params.graph, blackboard: params.blackboard });
      },
    },
  } as unknown as Dependencies;
  return { deps, store, bus, created, saved, renames };
}

async function waitFor(
  store: SelfhostBuildJobStore,
  creationId: string,
  predicate: (job: BuildJobRecord) => boolean,
  timeoutMs = 3000,
): Promise<BuildJobRecord> {
  const start = Date.now();
  for (;;) {
    const job = await store.get(creationId);
    if (job !== null && predicate(job)) return job;
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for job state');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function createRequest(path: string, method = 'GET', body?: unknown, token = 'test'): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function readFirstSseFrame(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('no stream body');
  const first = await reader.read();
  await reader.cancel();
  return new TextDecoder().decode(first.value);
}

describe('build jobs — secret scrubbing end to end', () => {
  it('never leaks a registered plaintext into build_events, round_log, last_valid_draft, or the stream', async () => {
    await withDb(async (db, sql) => {
      const SECRET = 'SUPER_SECRET_TOKEN_9x';
      // The reply must pass the provenance gate (known skill) so the round fails validation
      // and still produces a draft snapshot whose scrubbing this test pins.
      const skillsRoot = await mkdtemp(join(tmpdir(), 'sl-build-scrub-skills-'));
      try {
        await mkdir(join(skillsRoot, 'web-researcher'));
        await writeFile(
          join(skillsRoot, 'web-researcher', 'SKILL.md'),
          '---\nname: web-researcher\ndescription: 网页研究\nrole: business\nexecutionTier: agentic\ninputs: []\noutputs:\n  - slot: report\n    label: Report\n    required: true\n    dataType:\n      media: json\n      cardinality: single\nconfigSchema: []\n---\n\n# 研究\n',
        );
        const harness = makeHarness(
          db,
          {
            invokeFastNode: async (params: any) => {
              await params.onReasoning?.(`思考：使用 ${SECRET} 登录`);
              await params.onDelta?.(`草稿 ${SECRET}`);
              return { outputText: JSON.stringify(invalidReplyEchoing(SECRET)), usage: emptyUsage };
            },
          },
          { skillsRoot },
        );
        const job = await harness.store.create({
          workspaceId: 'ws-1',
          graphId: 'g-secret',
          instruction: `用 ${SECRET} 建流`,
          attachments: [],
        });
        registerRunSecret(job.creationId, SECRET);

        // A repeated identical failure pauses on round 2 but has already persisted drafts + events.
        await runBuildJob(harness.deps, job.creationId);
        const paused = await harness.store.get(job.creationId);
        expect(paused?.status).toBe('paused_duplicate');
        expect(paused?.lastValidDraft).not.toBeNull();

        // 1) raw build_events payloads
        const rows = await sql`SELECT payload::text AS payload FROM build_events WHERE creation_id = ${job.creationId}`;
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) expect(String(row.payload)).not.toContain(SECRET);
        expect(rows.some((row) => String(row.payload).includes('***'))).toBe(true);

        // 2) round_log + last_valid_draft on the row
        expect(JSON.stringify(paused?.roundLog)).not.toContain(SECRET);
        expect(JSON.stringify(paused?.lastValidDraft)).not.toContain(SECRET);

        // 3) GET stream — the replayed backlog (scrubbed at write time) has no plaintext.
        const app = createBuildRoutes(harness.deps);
        const streamRes = await app.request(
          new Request(`http://127.0.0.1/build-jobs/${job.creationId}/stream?afterSeq=0&token=test`),
        );
        expect(streamRes.status).toBe(200);
        const streamText = await readFirstSseFrame(streamRes);
        expect(streamText).not.toContain(SECRET);
        harness.bus.closeAll();
      } finally {
        await rm(skillsRoot, { recursive: true, force: true });
      }
    });
  });

  it('scrubs the instruction in GET active even when it carries a registered secret', async () => {
    await withDb(async (db) => {
      const SECRET = 'INSTRUCTION_SECRET_77';
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      const job = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-i',
        instruction: `请用 ${SECRET} 建流`,
        attachments: [],
      });
      registerRunSecret(job.creationId, SECRET);
      await harness.store.updateStatus(job.creationId, 'running');
      expect(scrubRunText(job.creationId, job.instruction)).not.toContain(SECRET);

      const app = createBuildRoutes(harness.deps);
      const res = await app.request(createRequest('/build-jobs?status=active'));
      const text = await res.text();
      expect(text).not.toContain(SECRET);
      harness.bus.closeAll();
    });
  });
});

describe('build jobs — abort leaves no orphan', () => {
  it('stops the job and never writes a workflow when aborted mid-flight', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: (params: any) =>
          new Promise((_resolve, reject) => {
            const fail = (): void => {
              const error = new Error('aborted');
              error.name = 'AbortError';
              reject(error);
            };
            if (params.signal?.aborted === true) {
              fail();
              return;
            }
            params.signal?.addEventListener('abort', fail);
          }),
      });
      const job = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-abort',
        instruction: '写一条笔记',
        attachments: [],
      });

      const running = runBuildJob(harness.deps, job.creationId);
      await new Promise((resolve) => setTimeout(resolve, 80));
      await harness.store.requestAbort(job.creationId);
      await running;

      const stopped = await harness.store.get(job.creationId);
      expect(stopped?.status).toBe('stopped');
      expect(harness.created).toHaveLength(0);
      expect(harness.saved).toHaveLength(0);

      const kinds = (await harness.bus.replayAfterSeq(job.creationId, 0)).map((event) => event.kind);
      expect(kinds).not.toContain('settled');
      expect(kinds).not.toContain('applied');
      expect(kinds).toContain('stopped');
      harness.bus.closeAll();
    });
  });
});

describe('build jobs — completion', () => {
  it('writes the workflow once with the explicit (scrubbed) name, shared settings and attachment assets', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_REPLY), usage: emptyUsage }),
      });
      let creationId = '';
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(
        createRequest('/build-jobs', 'POST', {
          name: '显式工作流名',
          instruction: '写一条冷萃咖啡笔记',
          attachments: [
            { assetUri: 'sl://local/uploads/a/ref.png', name: 'ref.png', mimeType: 'image/png', sizeBytes: 12 },
          ],
        }),
      );
      expect(res.status).toBe(202);
      const body = (await res.json()) as { creationId: string };
      creationId = body.creationId;
      await waitFor(harness.store, creationId, (row) => row.status === 'completed');

      expect(harness.created).toHaveLength(1);
      expect(harness.created[0]?.name).toBe('显式工作流名');
      expect(harness.saved).toHaveLength(1);
      const graph = harness.saved[0]?.graph;
      expect(graph?.nodes.some((node) => node.id === 'write-note')).toBe(true);
      const board = harness.saved[0]?.blackboard as BlackboardSnapshot | undefined;
      expect(board?.entries['topic']).toBe('冷萃');
      const assets = (board as { assets?: Array<{ name?: string }> } | undefined)?.assets ?? [];
      expect(assets.some((asset) => asset.name === 'ref.png')).toBe(true);
      harness.bus.closeAll();
    });
  });
});

describe('build jobs — SSE ordering', () => {
  it('delivers an event emitted during the replay query (subscribe-before-replay, P1-1)', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      const job = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-sse',
        instruction: 'x',
        attachments: [],
      });
      // Emit a live event AFTER the replay snapshot is read but BEFORE the stream starts writing.
      const original = harness.bus.replayAfterSeq.bind(harness.bus);
      (harness.bus as unknown as { replayAfterSeq: typeof original }).replayAfterSeq = async (
        creationId: string,
        afterSeq: number,
      ) => {
        const backlog = await original(creationId, afterSeq);
        await harness.bus.append(creationId, {
          kind: 'stage',
          phase: 'drafting',
          status: 'started',
        });
        return backlog;
      };

      const app = createBuildRoutes(harness.deps);
      const res = await app.request(
        new Request(`http://127.0.0.1/build-jobs/${job.creationId}/stream?afterSeq=0&token=test`),
      );
      expect(res.status).toBe(200);
      const text = await readFirstSseFrame(res);
      expect(text).toContain('drafting');
      harness.bus.closeAll();
    });
  });
});

describe('build jobs — action routes', () => {
  it('POST creates a job and returns 202 with creationId + graphId', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(
        createRequest('/build-jobs', 'POST', { name: 'AI 建流', instruction: '写一条冷萃咖啡笔记' }),
      );
      expect(res.status).toBe(202);
      const body = (await res.json()) as { creationId: string; graphId: string };
      expect(body.creationId).toBeTruthy();
      expect(body.graphId).toBeTruthy();
      const job = await waitFor(harness.store, body.creationId, (row) => row.status === 'failed');
      expect(job.instruction).toContain('冷萃咖啡');
      harness.bus.closeAll();
    });
  });

  it('rejects an empty instruction', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, { invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }) });
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(createRequest('/build-jobs', 'POST', { name: 'x', instruction: '   ' }));
      expect(res.status).toBe(400);
      harness.bus.closeAll();
    });
  });

  it('retry replaces the instruction and restarts from round 0', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, { invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }) });
      const job = await harness.store.create({ workspaceId: 'ws-1', graphId: 'g-retry', instruction: '旧需求', attachments: [] });
      await harness.store.updateStatus(job.creationId, 'failed', { failureReason: 'boom' });

      const app = createBuildRoutes(harness.deps);
      const res = await app.request(
        createRequest(`/build-jobs/${job.creationId}/retry`, 'POST', { instruction: '修改后需求' }),
      );
      expect(res.status).toBe(202);
      const after = await waitFor(harness.store, job.creationId, (row) => row.status === 'failed');
      expect(after.instruction).toBe('修改后需求');
      expect(after.round).toBe(0);
      harness.bus.closeAll();
    });
  });

  it('continue rejects an in-flight job with 409 and only claims a paused one', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, { invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }) });
      const job = await harness.store.create({ workspaceId: 'ws-1', graphId: 'g-cont', instruction: 'x', attachments: [] });
      await harness.store.updateStatus(job.creationId, 'running');
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(createRequest(`/build-jobs/${job.creationId}/continue`, 'POST'));
      expect(res.status).toBe(409);
      harness.bus.closeAll();
    });
  });

  it('stop on a paused job marks it stopped and emits a stopped event', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, { invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }) });
      const job = await harness.store.create({ workspaceId: 'ws-1', graphId: 'g-stop', instruction: 'x', attachments: [] });
      await harness.store.updateStatus(job.creationId, 'paused_max_rounds');
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(createRequest(`/build-jobs/${job.creationId}/stop`, 'POST'));
      expect(res.status).toBe(200);
      const reread = await harness.store.get(job.creationId);
      expect(reread?.status).toBe('stopped');
      const kinds = (await harness.bus.replayAfterSeq(job.creationId, 0)).map((event) => event.kind);
      expect(kinds).toContain('stopped');
      harness.bus.closeAll();
    });
  });

  it('abandon marks the job abandoned', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, { invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }) });
      const job = await harness.store.create({ workspaceId: 'ws-1', graphId: 'g-ab', instruction: 'x', attachments: [] });
      await harness.store.updateStatus(job.creationId, 'paused_max_rounds');
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(createRequest(`/build-jobs/${job.creationId}/abandon`, 'POST'));
      expect(res.status).toBe(200);
      const after = await harness.store.get(job.creationId);
      expect(after?.status).toBe('abandoned');
      harness.bus.closeAll();
    });
  });

  it('returns 404 for an unknown creationId', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, { invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }) });
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(createRequest('/build-jobs/nope/stop', 'POST'));
      expect(res.status).toBe(404);
      harness.bus.closeAll();
    });
  });

  it('enforces the workspace boundary (404 for another workspace\'s job)', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, { invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }) });
      const other = await harness.store.create({
        workspaceId: 'ws-other',
        graphId: 'g-other',
        instruction: 'x',
        attachments: [],
      });
      const app = createBuildRoutes(harness.deps);
      const stopRes = await app.request(createRequest(`/build-jobs/${other.creationId}/stop`, 'POST'));
      expect(stopRes.status).toBe(404);
      const streamRes = await app.request(
        new Request(`http://127.0.0.1/build-jobs/${other.creationId}/stream?afterSeq=0&token=test`),
      );
      expect(streamRes.status).toBe(404);
      harness.bus.closeAll();
    });
  });
});

describe('build jobs — error humanization (P1-5)', () => {
  async function runWithGatewayError(messageText: string): Promise<{ job: BuildJobRecord; failedEvent: any }> {
    let captured: BuildJobRecord | null = null;
    let failedEvent: any = null;
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => {
          throw new Error(messageText);
        },
      });
      const job = await harness.store.create({ workspaceId: 'ws-1', graphId: 'g-err', instruction: 'x', attachments: [] });
      await runBuildJob(harness.deps, job.creationId);
      captured = await harness.store.get(job.creationId);
      const events = await harness.bus.replayAfterSeq(job.creationId, 0);
      failedEvent = events.find((event) => event.kind === 'failed') ?? null;
      harness.bus.closeAll();
    });
    if (captured === null) throw new Error('job missing');
    return { job: captured, failedEvent };
  }

  it('maps an upstream 502 to a controlled Chinese message, never the raw JSON', async () => {
    const { job, failedEvent } = await runWithGatewayError(
      'llm upstream responded 502: {"error":{"message":"服务器繁忙"}}',
    );
    expect(job.status).toBe('failed');
    expect(job.failureReason).toBe('模型服务暂时不可用，请稍后重试');
    expect(job.failureReason ?? '').not.toContain('502');
    expect(job.failureReason ?? '').not.toContain('{');
    expect(failedEvent?.code).toBe('upstream');
    expect(failedEvent?.message).toBe('模型服务暂时不可用，请稍后重试');
  });

  it('maps 429 to a rate-limit message with code rate_limit', async () => {
    const { job, failedEvent } = await runWithGatewayError('llm upstream responded 429: slow down');
    expect(job.failureReason).toBe('模型请求过于频繁（429），请稍后重试');
    expect(failedEvent?.code).toBe('rate_limit');
  });

  it('maps a TimeoutError to a timeout message', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => {
          throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
        },
      });
      const job = await harness.store.create({ workspaceId: 'ws-1', graphId: 'g-to', instruction: 'x', attachments: [] });
      await runBuildJob(harness.deps, job.creationId);
      const reread = await harness.store.get(job.creationId);
      expect(reread?.failureReason).toBe('模型响应超时，请稍后重试');
      const failed = (await harness.bus.replayAfterSeq(job.creationId, 0)).find(
        (event) => event.kind === 'failed',
      );
      expect(failed?.code).toBe('timeout');
      harness.bus.closeAll();
    });
  });
});

describe('build jobs — attachment robustness (P1-6)', () => {
  it('skips malformed attachments and overwrites same-name bytes while keeping one slot', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_REPLY), usage: emptyUsage }),
      });
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(
        createRequest('/build-jobs', 'POST', {
          instruction: '写一条笔记',
          attachments: [
            null,
            {},
            { assetUri: '' },
            { assetUri: 'sl://local/uploads/a/first.png', name: '  a.png  ' },
            { assetUri: 'sl://local/uploads/a/second.png', name: 'a.png' },
          ],
        }),
      );
      const body = (await res.json()) as { creationId: string };
      await waitFor(harness.store, body.creationId, (row) => row.status === 'completed');
      const board = harness.saved[0]?.blackboard as { assets?: Array<{ name?: string; uri?: string }> } | undefined;
      const assets = board?.assets ?? [];
      // Exactly one slot named a.png, holding the latest bytes.
      expect(assets).toHaveLength(1);
      expect(assets[0]?.name).toBe('a.png');
      expect(assets[0]?.uri).toBe('sl://local/uploads/a/second.png');
      harness.bus.closeAll();
    });
  });

  it('ignores a non-array attachments field entirely', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_REPLY), usage: emptyUsage }),
      });
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(
        createRequest('/build-jobs', 'POST', { instruction: 'x', attachments: 'not-an-array' }),
      );
      const body = (await res.json()) as { creationId: string };
      await waitFor(harness.store, body.creationId, (row) => row.status === 'completed');
      const board = harness.saved[0]?.blackboard as { assets?: unknown[] } | undefined;
      expect(board?.assets ?? []).toHaveLength(0);
      harness.bus.closeAll();
    });
  });
});

describe('build jobs — restart recovery event chain (P0-2)', () => {
  it('fails in-flight jobs, appends a failed event for each, keeps the draft, and stays visible in active', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, { invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }) });
      const job = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-recover',
        instruction: '写一条笔记',
        attachments: [],
      });
      await harness.store.updateStatus(job.creationId, 'drafting');
      await harness.store.saveLastValidDraft(
        job.creationId,
        { graph: { graphId: 'g-recover', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 1 }, positions: {} },
        1,
      );

      // Mirror main.ts startup recovery exactly: recoverStale → append failed per id.
      const reason = '服务已重启，建流已中断，可一键重试';
      const recovered = await harness.store.recoverStale(reason, Date.now());
      expect(recovered).toEqual([job.creationId]);
      for (const id of recovered) {
        await harness.bus.append(id, { kind: 'failed', message: reason });
      }

      const row = await harness.store.get(job.creationId);
      expect(row?.status).toBe('failed');
      expect(row?.lastValidDraft?.graph.version).toBe(1);
      const events = await harness.bus.replayAfterSeq(job.creationId, 0);
      expect(events.some((event) => event.kind === 'failed' && event.message === reason)).toBe(true);

      // Protocol #4: the restart-failed job is still recoverable until its TTL expires.
      const app = createBuildRoutes(harness.deps);
      const activeRes = await app.request(createRequest('/build-jobs?status=active'));
      const active = (await activeRes.json()) as Array<{ creationId: string; status: string }>;
      expect(active.some((entry) => entry.creationId === job.creationId && entry.status === 'failed')).toBe(true);
      harness.bus.closeAll();
    });
  });
});

describe('build jobs — protocol #3 stage/round alignment', () => {
  it('retry re-emits loading_capabilities from round 1; continue does not re-emit it and keeps counting rounds', async () => {
    await withDb(async (db) => {
      // --- retry path ---
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_REPLY), usage: emptyUsage }),
      });
      const retryJob = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-r',
        instruction: '旧需求',
        attachments: [],
      });
      await harness.store.updateStatus(retryJob.creationId, 'failed', { failureReason: 'boom' });
      const app = createBuildRoutes(harness.deps);
      await app.request(createRequest(`/build-jobs/${retryJob.creationId}/retry`, 'POST', {}));
      await waitFor(harness.store, retryJob.creationId, (row) => row.status === 'completed');
      const retryEvents = await harness.bus.replayAfterSeq(retryJob.creationId, 0);
      expect(
        retryEvents.some(
          (event) =>
            event.kind === 'stage' &&
            event.phase === 'loading_capabilities' &&
            event.status === 'started',
        ),
      ).toBe(true);
      expect(
        retryEvents.filter((event) => event.kind === 'round_started').map((event) => event.round),
      ).toContain(1);

      // --- continue path ---
      const contJob = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-c',
        instruction: '继续需求',
        attachments: [],
      });
      // A historical loading_capabilities stage from the original creation.
      await harness.bus.append(contJob.creationId, {
        kind: 'stage',
        phase: 'loading_capabilities',
        status: 'started',
      });
      await harness.store.updateStatus(contJob.creationId, 'paused_max_rounds', { round: 2 });
      const contRes = await app.request(createRequest(`/build-jobs/${contJob.creationId}/continue`, 'POST'));
      expect(contRes.status).toBe(202);
      await waitFor(harness.store, contJob.creationId, (row) => row.status === 'completed');
      const contEvents = await harness.bus.replayAfterSeq(contJob.creationId, 0);
      const loadingStarts = contEvents.filter(
        (event) =>
          event.kind === 'stage' &&
          event.phase === 'loading_capabilities' &&
          event.status === 'started',
      );
      // Only the historical one: continue deliberately does not re-emit it.
      expect(loadingStarts).toHaveLength(1);
      // Continue keeps counting 1-based rounds from the paused round (2 → next is 3).
      expect(
        contEvents.filter((event) => event.kind === 'round_started').map((event) => event.round),
      ).toContain(3);
      harness.bus.closeAll();
    });
  });
});

describe('build job store in-process state (R1 P2)', () => {
  it('keeps the controller a fast retry registered when a stale runner releases its own', async () => {
    await withDb(async (db) => {
      const store = createSelfhostBuildJobStore({ db: db as never });
      const stale = new AbortController();
      const fresh = new AbortController();
      store.registerAbortController('job-a', stale);
      // A fast retry replaces the controller before the old runner's `finally` runs.
      store.registerAbortController('job-a', fresh);
      store.releaseAbortController('job-a', stale);
      expect(store.hasActiveController('job-a')).toBe(true);
      store.releaseAbortController('job-a', fresh);
      expect(store.hasActiveController('job-a')).toBe(false);
    });
  });

  it('keeps an explicit display name on pause and uses it when the continued job completes', async () => {
    await withDb(async (db) => {
      let reply: () => Promise<any> = async () => ({
        outputText: JSON.stringify(invalidReplyEchoing('x')),
        usage: emptyUsage,
      });
      const harness = makeHarness(db, { invokeFastNode: () => reply() });
      const job = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-name',
        instruction: '从需求派生名字',
        attachments: [],
      });
      await harness.store.setDisplayName(job.creationId, '显式工作流名');
      await runBuildJob(harness.deps, job.creationId);
      expect((await harness.store.get(job.creationId))?.status).toBe('paused_duplicate');
      // Paused keeps the name so continue can still settle with the operator's explicit title.
      expect(harness.store.getDisplayName(job.creationId)).toBe('显式工作流名');

      reply = async () => ({ outputText: JSON.stringify(VALID_REPLY), usage: emptyUsage });
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(
        createRequest(`/build-jobs/${job.creationId}/continue`, 'POST'),
      );
      expect(res.status).toBe(202);
      await waitFor(harness.store, job.creationId, (row) => row.status === 'completed');
      expect(harness.created.at(-1)?.name).toBe('显式工作流名');
      // Completed is final: the in-process name is dropped with it.
      expect(harness.store.getDisplayName(job.creationId)).toBeUndefined();
      harness.bus.closeAll();
    });
  });
});

describe('build jobs — async naming (Issue #41)', () => {
  /**
   * Issue #62: naming resolves through the catalogue, not the legacy role resolver.
   *
   * The env-only catalogue is exactly the "one channel, no database rows" shape these cases need
   * and keeps the base URL under test control.
   */
  function namingCred(baseUrl: string) {
    return createEnvModelCatalog({
      baseUrl,
      apiKey: 'sk-test',
      model: 'gpt-4o',
      imageModel: '',
    });
  }

  function stubNamingFetch(content: string, delayMs = 0): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return namingSseResponse(content);
      }),
    );
  }

  function namingSseResponse(content: string): Response {
    // The naming call streams through the shared transport, so the stub speaks SSE.
    const frames =
      `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n';
    return new Response(frames, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  async function waitForRename(
    harness: Harness,
    predicate: (rename: { expected: string; next: string }) => boolean,
    timeoutMs = 3000,
  ): Promise<void> {
    const start = Date.now();
    for (;;) {
      if (harness.renames.some(predicate)) return;
      if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for rename');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it('writes the AI name directly when naming resolves before the draft settles (timing A)', async () => {
    stubNamingFetch('「AI 工作流名」');
    try {
      await withDb(async (db) => {
        const harness = makeHarness(
          db,
          { invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_REPLY), usage: emptyUsage }) },
          { catalog: namingCred('https://relay-timing-a.example/v1') },
        );
        const app = createBuildRoutes(harness.deps);
        const res = await app.request(
          createRequest('/build-jobs', 'POST', { instruction: '写一条冷萃咖啡笔记' }),
        );
        const body = (await res.json()) as { creationId: string };
        await waitFor(harness.store, body.creationId, (row) => row.status === 'completed');

        expect(harness.created.at(-1)?.name).toBe('AI 工作流名');
        // Timing A needs no follow-up write.
        expect(harness.renames).toHaveLength(0);
        harness.bus.closeAll();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('writes the placeholder now and renames it after a late naming result (timing B)', async () => {
    // Hold the naming response open until the placeholder write is asserted, instead of using
    // a wall-clock delay that a loaded CI box can outrun (which would turn this into timing A).
    let releaseNaming!: () => void;
    const namingGate = new Promise<void>((resolve) => {
      releaseNaming = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await namingGate;
        return namingSseResponse('迟到 AI 名');
      }),
    );
    try {
      await withDb(async (db) => {
        const harness = makeHarness(
          db,
          { invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_REPLY), usage: emptyUsage }) },
          { catalog: namingCred('https://relay-timing-b.example/v1') },
        );
        const app = createBuildRoutes(harness.deps);
        const res = await app.request(
          createRequest('/build-jobs', 'POST', { instruction: '写一条冷萃咖啡笔记' }),
        );
        const body = (await res.json()) as { creationId: string };
        await waitFor(harness.store, body.creationId, (row) => row.status === 'completed');

        const placeholder = '写一条冷萃咖啡笔记';
        expect(harness.created.at(-1)?.name).toBe(placeholder);
        releaseNaming();
        await waitForRename(harness, (rename) => rename.next === '迟到 AI 名');
        const rename = harness.renames.at(-1);
        // The CAS expected the exact placeholder that was written, so it can only replace an
        // untouched row.
        expect(rename?.expected).toBe(placeholder);
        harness.bus.closeAll();
      });
    } finally {
      releaseNaming();
      vi.unstubAllGlobals();
    }
  });

  it('aborts the naming request when the build fails', async () => {
    let namingSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            namingSignal = init?.signal as AbortSignal | undefined;
            const fail = () =>
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (namingSignal?.aborted === true) fail();
            else namingSignal?.addEventListener('abort', fail, { once: true });
          }),
      ),
    );
    try {
      await withDb(async (db) => {
        const harness = makeHarness(
          db,
          {
            invokeFastNode: async () => {
              await new Promise((resolve) => setTimeout(resolve, 20));
              return { outputText: '', usage: emptyUsage };
            },
          },
          { catalog: namingCred('https://relay-abort-failed.example/v1') },
        );
        const job = await harness.store.create({
          workspaceId: 'ws-1',
          graphId: 'g-abort-naming',
          instruction: '写一条冷萃咖啡笔记',
          attachments: [],
        });

        await runBuildJob(harness.deps, job.creationId, { enableRename: true });

        expect((await harness.store.get(job.creationId))?.status).toBe('failed');
        expect(namingSignal?.aborted).toBe(true);
        harness.bus.closeAll();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('re-checks stop after the naming probe so a stop in the probe window leaves no orphan', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const fail = () =>
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (init?.signal?.aborted === true) fail();
            else init?.signal?.addEventListener('abort', fail, { once: true });
          }),
      ),
    );
    let spy: ReturnType<typeof vi.spyOn> | null = null;
    try {
      await withDb(async (db) => {
        const harness = makeHarness(
          db,
          { invokeFastNode: async () => ({ outputText: JSON.stringify(VALID_REPLY), usage: emptyUsage }) },
          { catalog: namingCred('https://relay-stop-probe.example/v1') },
        );
        const job = await harness.store.create({
          workspaceId: 'ws-1',
          graphId: 'g-stop-probe',
          instruction: '写一条冷萃咖啡笔记',
          attachments: [],
        });
        const originalGetDisplayName = harness.store.getDisplayName.bind(harness.store);
        let stopped = false;
        spy = vi.spyOn(harness.store, 'getDisplayName').mockImplementation((id: string) => {
          const name = originalGetDisplayName(id);
          if (!stopped) {
            stopped = true;
            // The microtask lands while the 0ms naming probe is awaiting the macrotask.
            queueMicrotask(() => {
              void harness.store.requestAbort(job.creationId);
            });
          }
          return name;
        });

        await runBuildJob(harness.deps, job.creationId, { enableRename: true });

        expect(harness.created).toHaveLength(0);
        expect(harness.saved).toHaveLength(0);
        harness.bus.closeAll();
      });
    } finally {
      spy?.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});


describe('build jobs — step provenance (Issue #51)', () => {
  const BASE_SKILL_MARKDOWN = `---
name: browser-agent
description: 通用浏览器能力底板
role: base
allowedTools:
  - browser_goto
  - browser_snapshot
executionTier: agentic
inputs: []
outputs:
  - slot: report
    label: Report
    required: true
    dataType:
      media: json
      cardinality: single
configSchema:
  - key: objective
    label: Objective
    type: string
    required: false
---

# 通用浏览器底板
`;

  const BASE_SKILL_REPLY = {
    summary: '用浏览器底板采集抖音点赞数',
    mutations: [
      {
        kind: 'addArtifact',
        node: {
          id: 'brief',
          nodeType: 'artifact',
          label: '需求',
          dataType: { media: 'markdown', cardinality: 'single' },
          sourceInput: { value: '给定一个抖音账号，抓取主页最近 20 条视频点赞数' },
        },
      },
      {
        kind: 'addStep',
        node: {
          id: 's-browser',
          nodeType: 'step',
          label: '采集抖音点赞数',
          kind: 'skill',
          executionTier: 'agentic',
          skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' },
          inputs: [
            {
              slot: 'brief',
              label: '需求',
              required: true,
              dataType: { media: 'markdown', cardinality: 'single' },
            },
          ],
          outputs: [
            {
              slot: 'report',
              label: '报告',
              required: true,
              dataType: { media: 'json', cardinality: 'single' },
            },
          ],
          config: { objective: '采集抖音主页最近 20 条视频点赞数' },
          budget: { maxTokens: 8192 },
        },
      },
      {
        kind: 'addArtifact',
        node: {
          id: 'report',
          nodeType: 'artifact',
          label: '报告',
          dataType: { media: 'json', cardinality: 'single' },
        },
      },
      { kind: 'connect', edge: { source: 'brief', target: 's-browser', slot: 'brief' } },
      { kind: 'connect', edge: { source: 's-browser', target: 'report', slot: 'report' } },
    ],
  };

  it('persists an auto-derived private variant for a base skill with zero extra model rounds', async () => {
    const skillsRoot = await mkdtemp(join(tmpdir(), 'secondloop-build-skills-'));
    try {
      await mkdir(join(skillsRoot, 'browser-agent'));
      await writeFile(join(skillsRoot, 'browser-agent', 'SKILL.md'), BASE_SKILL_MARKDOWN);
      await withDb(async (db) => {
        let calls = 0;
        const harness = makeHarness(
          db,
          {
            invokeFastNode: async () => {
              calls += 1;
              return { outputText: JSON.stringify(BASE_SKILL_REPLY), usage: emptyUsage };
            },
          },
          { skillsRoot },
        );
        const job = await harness.store.create({
          workspaceId: 'ws-1',
          graphId: 'g-provenance',
          instruction: '给定一个抖音账号，抓取主页最近 20 条视频点赞数',
          attachments: [],
        });
        await runBuildJob(harness.deps, job.creationId);

        const settled = await harness.store.get(job.creationId);
        expect(settled?.status).toBe('completed');
        expect(calls).toBe(1);
        const graph = harness.saved[0]?.graph;
        const step = graph?.nodes.find((node) => node.id === 's-browser');
        expect(step?.nodeType).toBe('step');
        if (step?.nodeType !== 'step') throw new Error('expected step node');
        expect(step.skillRef?.variant?.baseSkillId).toBe('browser-agent');
        expect(step.skillRef?.variant?.skillMarkdown).toContain('browser_goto');
        expect(step.skillRef?.variant?.skillMarkdown).toContain('## 本工作流任务指令');
        expect(settled?.roundLog[0]?.validatorReason).toBeUndefined();
        harness.bus.closeAll();
      });
    } finally {
      await rm(skillsRoot, { recursive: true, force: true });
    }
  });

  it('does not publish draft_ready or persist a last_valid_draft for a provenance-rejected paused build', async () => {
    await withDb(async (db) => {
      const invalidReply = {
        summary: '使用不存在的技能',
        mutations: [
          {
            kind: 'addStep',
            node: {
              id: 's-ghost',
              nodeType: 'step',
              label: '编造步骤',
              kind: 'skill',
              executionTier: 'agentic',
              skillRef: { skillId: 'ghost-skill', skillVersion: '1.0.0' },
              inputs: [],
              outputs: [
                {
                  slot: 'report',
                  label: '报告',
                  required: true,
                  dataType: { media: 'json', cardinality: 'single' },
                },
              ],
              config: {},
              budget: { maxTokens: 4096 },
            },
          },
        ],
      };
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: JSON.stringify(invalidReply), usage: emptyUsage }),
      });
      const job = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-provenance-paused',
        instruction: '给我一个不存在的技能步骤',
        attachments: [],
      });

      await runBuildJob(harness.deps, job.creationId);

      const settled = await harness.store.get(job.creationId);
      expect(settled?.status).toBe('paused_duplicate');
      expect(settled?.lastValidDraft).toBeNull();
      const kinds = (await harness.bus.replayAfterSeq(job.creationId, 0)).map((event) => event.kind);
      expect(kinds).not.toContain('draft_ready');
      expect(kinds).toContain('repair_round');
      expect(harness.saved).toHaveLength(0);
      harness.bus.closeAll();
    });
  });
});
