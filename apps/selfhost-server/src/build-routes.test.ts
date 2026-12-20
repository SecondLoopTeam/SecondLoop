import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import type { BuildJobRecord, GraphIR } from '@secondloop/core';
import {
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
 * - `GET active` carries the (scrubbed) instruction the 2B resume card pre-fills.
 */

const DDL = [
  `CREATE TABLE "build_jobs" (
    "creation_id" text NOT NULL,
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "instruction" text NOT NULL,
    "attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "status" text DEFAULT 'queued' NOT NULL,
    "round" integer DEFAULT 0 NOT NULL,
    "seq" bigint DEFAULT 0 NOT NULL,
    "last_valid_draft" jsonb,
    "round_log" jsonb DEFAULT '[]'::jsonb NOT NULL,
    "failure_reason" text,
    "created_at" bigint NOT NULL,
    "updated_at" bigint NOT NULL,
    "expires_at" bigint,
    CONSTRAINT "build_jobs_creation_id_pk" PRIMARY KEY("creation_id")
  )`,
  `CREATE INDEX "build_jobs_ws_status_idx" ON "build_jobs" USING btree ("workspace_id","status","updated_at")`,
  `CREATE INDEX "build_jobs_expires_idx" ON "build_jobs" USING btree ("expires_at")`,
  `CREATE TABLE "build_events" (
    "creation_id" text NOT NULL,
    "seq" bigint NOT NULL,
    "ts" bigint NOT NULL,
    "phase" text NOT NULL,
    "kind" text NOT NULL,
    "payload" jsonb NOT NULL,
    CONSTRAINT "build_events_creation_id_seq_pk" PRIMARY KEY("creation_id","seq")
  )`,
];

type SqlClient = ReturnType<typeof postgres>;

function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

async function withDb<T>(
  run: (db: PgDatabase<any>, sql: SqlClient) => Promise<T>,
): Promise<T> {
  const schema = `build_test_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await client.unsafe(`CREATE SCHEMA "${schema}"`);
    await client.unsafe(`SET search_path TO "${schema}"`);
    for (const statement of DDL) await client.unsafe(statement);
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

interface Harness {
  deps: Dependencies;
  store: SelfhostBuildJobStore;
  bus: SelfhostBuildEventBus;
  created: Array<{ graphId: string; name: string }>;
  saved: Array<{ graphId: string; graph: GraphIR }>;
}

function makeHarness(
  db: PgDatabase<any>,
  gateway: { invokeFastNode: (params: any) => Promise<any> },
): Harness {
  const store = createSelfhostBuildJobStore({ db: db as never });
  const bus = createSelfhostBuildEventBus({ db: db as never });
  const created: Array<{ graphId: string; name: string }> = [];
  const saved: Array<{ graphId: string; graph: GraphIR }> = [];
  const deps = {
    config: {
      workspaceId: 'ws-1',
      actorId: 'operator',
      signingSecret: 'secret',
      skillsRoot: '/tmp/secondloop-test-no-skills',
      llm: { baseUrl: '', apiKey: '', defaultModel: '' },
      imageModel: '',
    },
    auth: {
      verifyRequest: async (req: Request) =>
        req.headers.get('authorization') === 'Bearer test'
          ? { actorId: 'operator', workspaceId: 'ws-1', role: 'operator' }
          : null,
    },
    buildJobs: store,
    buildEvents: bus,
    llmGateway: gateway,
    workflows: {
      create: async (params: { graphId: string; name: string }) => {
        created.push({ graphId: params.graphId, name: params.name });
      },
    },
    workbench: {
      save: async (params: { graphId: string; graph: GraphIR }) => {
        saved.push({ graphId: params.graphId, graph: params.graph });
      },
    },
  } as unknown as Dependencies;
  return { deps, store, bus, created, saved };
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

describe('build jobs — secret scrubbing end to end', () => {
  it('never leaks a registered plaintext into build_events, round_log, last_valid_draft, or the stream/active responses', async () => {
    await withDb(async (db, sql) => {
      const SECRET = 'SUPER_SECRET_TOKEN_9x';
      const harness = makeHarness(db, {
        invokeFastNode: async (params: any) => {
          await params.onReasoning?.(`思考：使用 ${SECRET} 登录`);
          await params.onDelta?.(`草稿 ${SECRET}`);
          return { outputText: JSON.stringify(invalidReplyEchoing(SECRET)), usage: emptyUsage };
        },
      });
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
      // ...and something was actually redacted.
      expect(rows.some((row) => String(row.payload).includes('***'))).toBe(true);

      // 2) round_log + last_valid_draft on the row
      expect(JSON.stringify(paused?.roundLog)).not.toContain(SECRET);
      expect(JSON.stringify(paused?.lastValidDraft)).not.toContain(SECRET);

      // 3) GET active (instruction scrubbed)
      const app = createBuildRoutes(harness.deps);
      const activeRes = await app.request(createRequest('/build-jobs?status=active'));
      const activeText = await activeRes.text();
      expect(activeRes.status).toBe(200);
      expect(activeText).not.toContain(SECRET);
      expect(activeText).toContain(job.creationId);

      // 4) GET stream — read the replayed backlog then cancel.
      const streamRes = await app.request(
        new Request(`http://127.0.0.1/build-jobs/${job.creationId}/stream?afterSeq=0&token=test`),
      );
      expect(streamRes.status).toBe(200);
      const reader = streamRes.body?.getReader();
      expect(reader).toBeDefined();
      const first = await reader!.read();
      const streamText = new TextDecoder().decode(first.value);
      await reader!.cancel();
      expect(streamText).not.toContain(SECRET);
      harness.bus.closeAll();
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
      // Let the runner reach the in-flight model call, then abort it.
      await new Promise((resolve) => setTimeout(resolve, 80));
      await harness.store.requestAbort(job.creationId);
      await running;

      const stopped = await harness.store.get(job.creationId);
      expect(stopped?.status).toBe('stopped');
      expect(harness.created).toHaveLength(0);
      expect(harness.saved).toHaveLength(0);

      const kinds = (
        await harness.bus.replayAfterSeq(job.creationId, 0)
      ).map((event) => event.kind);
      expect(kinds).not.toContain('settled');
      expect(kinds).not.toContain('applied');
      harness.bus.closeAll();
    });
  });

  it('the stop route aborts a paused job and returns it to stopped', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      const job = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-stop',
        instruction: '写一条笔记',
        attachments: [],
      });
      await harness.store.updateStatus(job.creationId, 'paused_max_rounds');
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(createRequest(`/build-jobs/${job.creationId}/stop`, 'POST'));
      expect(res.status).toBe(200);
      const reread = await harness.store.get(job.creationId);
      expect(reread?.status).toBe('stopped');
      harness.bus.closeAll();
    });
  });
});

describe('build jobs — action routes', () => {
  it('POST creates a job and returns 202 with creationId + graphId', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        // An empty reply fails fast, so the background run settles without a long wait.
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
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(createRequest('/build-jobs', 'POST', { name: 'x', instruction: '   ' }));
      expect(res.status).toBe(400);
      harness.bus.closeAll();
    });
  });

  it('retry replaces the instruction and restarts from round 1', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      const job = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-retry',
        instruction: '旧需求',
        attachments: [],
      });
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

  it('continue only applies to a soft-paused job', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      const job = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-cont',
        instruction: 'x',
        attachments: [],
      });
      await harness.store.updateStatus(job.creationId, 'running');
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(createRequest(`/build-jobs/${job.creationId}/continue`, 'POST'));
      expect(res.status).toBe(400);
      harness.bus.closeAll();
    });
  });

  it('abandon marks the job abandoned', async () => {
    await withDb(async (db) => {
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      const job = await harness.store.create({
        workspaceId: 'ws-1',
        graphId: 'g-ab',
        instruction: 'x',
        attachments: [],
      });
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
      const harness = makeHarness(db, {
        invokeFastNode: async () => ({ outputText: '', usage: emptyUsage }),
      });
      const app = createBuildRoutes(harness.deps);
      const res = await app.request(createRequest('/build-jobs/nope/stop', 'POST'));
      expect(res.status).toBe(404);
      harness.bus.closeAll();
    });
  });
});
