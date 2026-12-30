import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EnvironmentVersionConflictError,
  createPgliteDatabaseRuntime,
  registerRunSecret,
  type DatabaseRuntime,
} from '@secondloop/adapters-selfhost';
import type {
  EnvironmentVariableMeta,
  EnvironmentStorePort,
  GraphIR,
  BlackboardSnapshot,
  CanvasStreamEvent,
} from '@secondloop/core';
import { runs, type WorkflowRow } from '@secondloop/db';
import { eq } from 'drizzle-orm';
import type { Dependencies } from './deps.js';
import { createMigrationChannel } from './migration-channel.js';
import { createMigrationRoutes } from './migration-routes.js';
import { createMigrationController } from './main.js';
import { createDesktopConfig } from './desktop-config.js';
import { startControlPlaneServer } from './main.js';
import { defaultSchedulerFactory } from './factories/scheduler.js';
import { defaultSandboxFactory } from './factories/sandbox.js';
import { defaultBrowserFactory } from './factories/browser.js';
import { buildWorkflowExportV2 } from './workflow-export.js';

const PORT = 43177;
const BASE_URL = `http://127.0.0.1:${String(PORT)}`;

let runtime: DatabaseRuntime;
let tempRoot: string;
let skillsRoot: string;

beforeAll(async () => {
  runtime = await createPgliteDatabaseRuntime({ dataDir: 'memory://' });
  await runtime.migrate();
  tempRoot = mkdtempSync(join(tmpdir(), 'migration-routes-'));
  skillsRoot = join(tempRoot, 'skills');
  mkdirSync(join(skillsRoot, 'demo-skill'), { recursive: true });
  writeFileSync(
    join(skillsRoot, 'demo-skill', 'SKILL.md'),
    [
      '---',
      'name: demo-skill',
      'description: Demo migration skill',
      'role: business',
      'executionTier: fast',
      'allowedTools:',
      '  - read_file',
      'inputs: []',
      'outputs: []',
      '---',
      '',
      '# Demo skill',
      '',
      'Skill body for migration tests.',
    ].join('\n'),
  );
});

afterAll(async () => {
  await runtime.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

class MemoryEnvironmentStore {
  readonly rows = new Map<string, EnvironmentVariableMeta>();
  readonly secretValues = new Map<string, string>();

  async list(): Promise<EnvironmentVariableMeta[]> {
    return [...this.rows.values()].map((row) => ({ ...row }));
  }

  async describe(key: string): Promise<EnvironmentVariableMeta | null> {
    const row = this.rows.get(key);
    return row === undefined ? null : { ...row };
  }

  async put(params: {
    key: string;
    kind: 'plain' | 'secret';
    value?: string;
    plainValue?: string;
    status?: 'ready' | 'pending';
    description?: string;
    source?: unknown;
    expectedVersion?: number;
  }): Promise<EnvironmentVariableMeta> {
    const existing = this.rows.get(params.key);
    if (existing !== undefined && params.expectedVersion !== undefined && existing.version !== params.expectedVersion) {
      throw new EnvironmentVersionConflictError(params.key, params.expectedVersion, existing.version);
    }
    const now = new Date().toISOString();
    const version = existing === undefined ? 1 : existing.version + 1;
    const secret = params.kind === 'secret';
    if (secret && params.value !== undefined) this.secretValues.set(params.key, params.value);
    const row: EnvironmentVariableMeta = {
      key: params.key,
      kind: params.kind,
      filled: secret ? params.status !== 'pending' && params.value !== undefined : false,
      status: params.status ?? 'ready',
      ...(secret ? {} : { plainValue: params.plainValue ?? params.value ?? '' }),
      ...(params.description === undefined ? {} : { description: params.description }),
      version,
      updatedAt: now,
    } as EnvironmentVariableMeta;
    this.rows.set(params.key, row);
    return { ...row };
  }

  async remove(): Promise<void> {}
  async resolveForRun(): Promise<Record<string, string>> {
    return {};
  }
  async resolveForNode(): Promise<Record<string, string>> {
    return {};
  }
  async listUsages(): Promise<unknown[]> {
    return [];
  }
}

function simpleGraph(graphId: string): GraphIR {
  return {
    graphId,
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'brief',
        nodeType: 'artifact',
        label: '简报',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
      {
        id: 'write',
        nodeType: 'step',
        label: '写文案',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: { mode: 'inline_prompt', prompt: '写一段文案' },
        inputs: [
          {
            slot: 'brief',
            label: 'Brief',
            required: true,
            dataType: { media: 'markdown', cardinality: 'single' },
          },
        ],
        outputs: [
          {
            slot: 'out',
            label: 'Out',
            required: true,
            dataType: { media: 'markdown', cardinality: 'single' },
          },
        ],
      },
      {
        id: 'out',
        nodeType: 'artifact',
        label: '结果',
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    ],
    edges: [
      {
        id: 'e1',
        source: 'brief',
        target: 'write',
        direction: 'artifact_to_step',
        slot: 'brief',
        kind: 'data',
      },
      {
        id: 'e2',
        source: 'write',
        target: 'out',
        direction: 'step_to_artifact',
        slot: 'out',
        kind: 'data',
      },
    ],
  } as GraphIR;
}

function graphWithEnv(graphId: string, envKey: string): GraphIR {
  const graph = simpleGraph(graphId);
  const step = graph.nodes.find((node) => node.id === 'write');
  if (step !== undefined && step.nodeType === 'step') {
    (step as unknown as { config: Record<string, unknown> }).config = {
      envBindings: { [envKey]: { kind: 'secret', ref: envKey } },
    };
  }
  return graph;
}

function graphWithTwoSteps(graphId: string): GraphIR {
  const graph = simpleGraph(graphId);
  graph.nodes.push(
    {
      id: 'write-2',
      nodeType: 'step',
      label: '写第二段',
      kind: 'light',
      executionTier: 'fast',
      lightSpec: { mode: 'inline_prompt', prompt: '再写一段' },
      inputs: [],
      outputs: [],
    } as unknown as GraphIR['nodes'][number],
  );
  return graph;
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function graphWithEntry(graphId: string): GraphIR {
  const graph = simpleGraph(graphId);
  const brief = graph.nodes.find((node) => node.id === 'brief');
  if (brief !== undefined && brief.nodeType === 'artifact') {
    (brief as unknown as { sourceInput: { value: string } }).sourceInput = { value: '入口主题' };
  }
  return graph;
}

function graphWithMcp(graphId: string): GraphIR {
  const graph = simpleGraph(graphId);
  const step = graph.nodes.find((node) => node.id === 'write');
  if (step !== undefined && step.nodeType === 'step') {
    const mutable = step as unknown as Record<string, unknown>;
    mutable.kind = 'mcp';
    mutable.mcp = { serverId: 'srv-1', toolName: 'list', arguments: {} };
    delete mutable.lightSpec;
  }
  return graph;
}

interface HarnessOptions {
  environment?: MemoryEnvironmentStore;
  drafts?: Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>;
  events?: Map<string, CanvasStreamEvent[]>;
  catalog?: unknown;
  browserPage?: unknown;
  mcpServers?: unknown;
  testHooks?: {
    onLoad?: () => Promise<void>;
    onPutObject?: () => Promise<void>;
    onTriggerRun?: () => Promise<void>;
  };
}

function emptyBlackboard(): BlackboardSnapshot {
  return {
    version: 2,
    contentHash: '',
    entries: {},
    assetUris: {},
    params: [],
    secretRefs: {},
    assets: [],
  };
}

function harness(options: HarnessOptions = {}) {
  const workspaceId = 'ws-migration-test';
  const environment = options.environment ?? new MemoryEnvironmentStore();
  const drafts = options.drafts ?? new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
  const workflowRows: WorkflowRow[] = [];
  const events = options.events ?? new Map<string, CanvasStreamEvent[]>();
  const triggered: Array<{ runId: string; graphSnapshot: GraphIR }> = [];
  const abortCalls: string[] = [];
  const db = runtime.db as unknown as Dependencies['db'];

  const deps = {
    config: {
      workspaceId,
      signingSecret: 'migration-test-signing-secret',
      skillsRoot,
      dataDir: join(tempRoot, 'data'),
      actorId: 'operator',
    },
    auth: {
      verifyRequest: async () => {
        throw new Error('migration routes must not call requireIdentity');
      },
    },
    db,
    environment: environment as unknown as EnvironmentStorePort,
    workflows: {
      async list() {
        return workflowRows;
      },
      async latest() {
        return workflowRows[0] ?? null;
      },
      async create(params: { graphId: string; name: string }) {
        const now = new Date();
        workflowRows.unshift({
          workspaceId,
          graphId: params.graphId,
          name: params.name,
          createdAt: now,
          updatedAt: now,
          nodeCount: 0,
        } as WorkflowRow);
      },
      async get(_workspaceId: string, graphId: string) {
        return workflowRows.find((row) => row.graphId === graphId) ?? null;
      },
      async rename(_workspaceId: string, graphId: string, name: string) {
        const row = workflowRows.find((candidate) => candidate.graphId === graphId);
        if (row !== undefined) row.name = name;
      },
      async remove(_workspaceId: string, graphId: string) {
        const index = workflowRows.findIndex((row) => row.graphId === graphId);
        if (index >= 0) workflowRows.splice(index, 1);
      },
    },
    workbench: {
      async load(_workspaceId: string, graphId: string) {
        await options.testHooks?.onLoad?.();
        return drafts.get(graphId) ?? null;
      },
      async save(params: {
        graphId: string;
        graph: GraphIR;
        blackboard: BlackboardSnapshot;
        positions: Record<string, { x: number; y: number }>;
        baseRevision?: number;
      }) {
        const existing = drafts.get(params.graphId);
        if (params.baseRevision !== undefined && existing !== undefined && existing.revision !== params.baseRevision) {
          return { ok: false, revision: existing.revision, canUndo: false, canRedo: false };
        }
        const revision = existing === undefined ? 1 : existing.revision + 1;
        drafts.set(params.graphId, {
          graph: params.graph,
          blackboard: params.blackboard,
          positions: params.positions,
          revision,
        });
        return { ok: true, revision, canUndo: false, canRedo: false };
      },
      async canUndo() {
        return false;
      },
      async canRedo() {
        return false;
      },
    },
    eventBus: {
      async replayAfterSeq(runId: string, afterSeq: number) {
        return (events.get(runId) ?? []).filter((event) => event.seq > afterSeq);
      },
      async publish(runId: string, event: CanvasStreamEvent) {
        const list = events.get(runId) ?? [];
        list.push({ ...event, seq: list.length + 1 });
        events.set(runId, list);
      },
      subscribe() {
        return () => undefined;
      },
    },
    durableRunner: {
      runner: {
        async triggerRun(params: { runId: string; graphSnapshot: GraphIR }) {
          await options.testHooks?.onTriggerRun?.();
          triggered.push({ runId: params.runId, graphSnapshot: params.graphSnapshot });
          await db.insert(runs).values({
            id: params.runId,
            workspaceId,
            graphId: params.graphSnapshot.graphId,
            graphVersion: 1,
            graphSnapshot: params.graphSnapshot,
            blackboardSnapshot: emptyBlackboard(),
            status: 'queued',
            createdAt: new Date(),
            updatedAt: new Date(),
          });
        },
        async sendHumanSignal() {},
        async sendSandboxResult() {},
      },
    },
    storage: {
      async putObject(key: string) {
        await options.testHooks?.onPutObject?.();
        return `sl://local/${key}`;
      },
      async getObject() {
        return null;
      },
      async deleteObject() {},
    },
    recordArtifact: async () => undefined,
    browserAccount:
      options.browserPage ??
      ({
        async list() {
          return [];
        },
      } as unknown),
    mcpServerStore:
      options.mcpServers ??
      ({
        async list() {
          return [];
        },
        async describe() {
          return null;
        },
      } as unknown),
    mcpCatalog: {
      async listTools() {
        return [];
      },
    },
    catalog: options.catalog,
    repository: {
      async getActiveJobId() {
        return null;
      },
      async clearActiveJob() {},
    },
    sandbox: {
      async abortJob() {},
      async killJob() {},
    },
  } as unknown as Dependencies;

  const channel = createMigrationChannel({
    port: PORT,
    abortRun: async (runId) => {
      abortCalls.push(runId);
    },
  });
  const app = new Hono();
  app.route('/api/migration', createMigrationRoutes(deps, channel, { getPort: () => PORT }));

  async function call(
    token: string | null,
    method: string,
    path: string,
    rawOptions: {
      body?: unknown;
      rawBody?: string;
      rawBytes?: Uint8Array;
      headers?: Record<string, string>;
      noContentType?: boolean;
      origin?: string | null;
    } | Record<string, unknown> = {},
  ) {
    const optionKeys = new Set([
      'body',
      'rawBody',
      'rawBytes',
      'headers',
      'noContentType',
      'origin',
    ]);
    const rawKeys = Object.keys(rawOptions);
    const options = rawKeys.some((key) => optionKeys.has(key))
      ? (rawOptions as {
          body?: unknown;
          rawBody?: string;
          rawBytes?: Uint8Array;
          headers?: Record<string, string>;
          noContentType?: boolean;
          origin?: string | null;
        })
      : rawKeys.length === 0 || method === 'GET' || method === 'HEAD'
        ? {}
        : { body: rawOptions };
    const headers = new Headers();
    headers.set('host', `127.0.0.1:${String(PORT)}`);
    headers.set('origin', options.origin === undefined ? BASE_URL : options.origin ?? '');
    if (options.origin === null) headers.delete('origin');
    if (token !== null) headers.set('authorization', `Bearer ${token}`);
    if (
      options.rawBody !== undefined ||
      options.rawBytes !== undefined ||
      options.body !== undefined
    ) {
      if (!options.noContentType) headers.set('content-type', 'application/json');
      if (options.rawBody === undefined && options.rawBytes === undefined) {
        headers.set('content-type', 'application/json');
      }
    }
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      if (value === '') headers.delete(key);
      else headers.set(key, value);
    }
    const raw =
      options.rawBytes !== undefined
        ? options.rawBytes
        : options.rawBody !== undefined
          ? options.rawBody
          : options.body === undefined
            ? undefined
            : JSON.stringify(options.body);
    const request = new Request(`${BASE_URL}/api/migration${path}`, {
      method,
      headers,
      ...(raw === undefined ? {} : { body: raw as never }),
    });
    const response = await app.fetch(request);
    const text = await response.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = text === '' ? null : (JSON.parse(text) as Record<string, unknown>);
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, text, json };
  }

  return {
    deps,
    channel,
    app,
    environment,
    drafts,
    events,
    triggered,
    abortCalls,
    call,
    db,
  };
}

function startChannel(channel: ReturnType<typeof createMigrationChannel>, scope: Parameters<typeof channel.start>[0]) {
  const started = channel.start(scope);
  return { token: started.token, started };
}

describe('migration channel lifecycle, status redaction and token semantics', () => {
  it('never exposes the token or signing secret in status and bounds recent activity', async () => {
    const h = harness();
    const { token, started } = startChannel(h.channel, { mode: 'create_only' });
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(token).not.toBe('migration-test-signing-secret');
    expect(JSON.stringify(started.status)).not.toContain(token);
    expect(started.guideText).toContain(BASE_URL);
    expect(started.guideText).not.toContain(token);
    const status = h.channel.getStatus();
    expect(status.enabled).toBe(true);
    expect(status.baseUrl).toBe(BASE_URL);
    expect(status.port).toBe(PORT);
    expect(status.trialCircuitOpen).toBe(false);
    expect('token' in status).toBe(false);
    expect(JSON.stringify(status)).not.toContain(token);
    for (let i = 0; i < 35; i += 1) {
      h.channel.recordActivity('trial_step', `activity-${String(i)}`);
    }
    const bounded = h.channel.getStatus();
    expect(bounded.recentActivities.length).toBe(30);
    expect(bounded.recentActivities[0]?.message).toBe('activity-5');
    expect(bounded.recentActivities[29]?.message).toBe('activity-34');
    await h.channel.stop();
    expect(h.channel.getStatus().enabled).toBe(false);
    expect(h.channel.verifyToken(token)).toBe(false);
  });

  it('rejects ?token= query auth and constant-time verifies the Authorization header', async () => {
    const h = harness();
    const { token } = startChannel(h.channel, { mode: 'create_only' });
    const query = await h.call(token, 'GET', `/guide?token=${encodeURIComponent(token)}`);
    expect(query.status).toBe(401);
    expect(query.json?.code).toBe('unauthorized');
    const missing = await h.call(null, 'GET', '/guide');
    expect(missing.status).toBe(401);
    const wrong = await h.call('migration-test-signing-secret', 'GET', '/guide');
    expect(wrong.status).toBe(401);
    const ok = await h.call(token, 'GET', '/guide');
    expect(ok.status).toBe(200);
  });
});

describe('migration route network and body boundaries', () => {
  it('enforces Host, Origin, bearer auth and non-loopback port binding', async () => {
    const h = harness();
    const { token } = startChannel(h.channel, { mode: 'create_only' });
    expect(h.channel.verifyToken(token)).toBe(true);

    const wrongHost = await h.call(token, 'GET', '/guide', {
      headers: { host: `localhost:${String(PORT)}` },
    });
    expect(wrongHost.status).toBe(403);
    expect(wrongHost.json?.code).toBe('forbidden_host');

    const wrongOrigin = await h.call(token, 'GET', '/guide', {
      headers: { origin: 'http://evil.example' },
    });
    expect(wrongOrigin.status).toBe(403);
    expect(wrongOrigin.json?.code).toBe('forbidden_origin');

    const noOrigin = await h.call(token, 'GET', '/guide', { origin: null });
    expect(noOrigin.status).toBe(200);

    const nonLoopback = harness();
    const ch = createMigrationChannel({ port: null });
    const app = createMigrationRoutes(nonLoopback.deps, ch, { getPort: () => 0 });
    ch.start({ mode: 'create_only' });
    const res = await app.fetch(
      new Request(`${BASE_URL}/api/migration/guide`, {
        headers: {
          host: `127.0.0.1:${String(PORT)}`,
          authorization: `Bearer ${ch.token}`,
        },
      }),
    );
    expect(res.status).toBe(403);
    expect((await res.json()) as { code: string }).toMatchObject({ code: 'forbidden_host' });
    await ch.stop();
  });

  it('rejects non-JSON, malformed JSON, UTF-8 BOM JSON and non-object bodies', async () => {
    const h = harness();
    const { token } = startChannel(h.channel, { mode: 'create_only' });
    const notJson = await h.call(token, 'POST', '/secrets/import-value', {
      rawBody: 'targetKey=X&value=Y',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(notJson.status).toBe(415);
    expect(notJson.json?.code).toBe('unsupported_media_type');

    const malformed = await h.call(token, 'POST', '/secrets/import-value', {
      rawBody: '{"targetKey":',
    });
    expect(malformed.status).toBe(400);
    expect(malformed.json?.code).toBe('invalid_json');
    expect(typeof malformed.json?.hint).toBe('string');

    const bom = await h.call(token, 'POST', '/secrets/import-value', {
      rawBody: '\uFEFF{"targetKey":"BOM_KEY","value":"v"}',
    });
    expect(bom.status).toBe(400);
    expect(bom.json?.code).toBe('invalid_json');
    expect(String(bom.json?.hint)).toContain('BOM');

    const arrayBody = await h.call(token, 'POST', '/secrets/import-value', {
      body: [],
    });
    expect(arrayBody.status).toBe(400);
    expect(arrayBody.json?.code).toBe('invalid_request');

    const invalidUtf8 = await h.call(token, 'POST', '/secrets/import-value', {
      rawBytes: new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x3a, 0x31, 0x7d]),
    });
    expect(invalidUtf8.status).toBe(400);
    expect(invalidUtf8.json?.code).toBe('invalid_json');
    expect(String(invalidUtf8.json?.message)).toContain('UTF-8');
    expect(String(invalidUtf8.json?.hint)).toMatch(/[\u4e00-\u9fff]/);
  });

  it('returns 404 for forbidden / unknown routes and never exposes reveal endpoints', async () => {
    const h = harness();
    const { token } = startChannel(h.channel, { mode: 'create_only' });
    const probes: Array<[string, string]> = [
      ['DELETE', '/workflows/g-one'],
      ['DELETE', '/models'],
      ['PUT', '/workflows/g-one'],
      ['POST', '/skills'],
      ['POST', '/mcp/servers'],
      ['POST', '/browser/accounts'],
      ['POST', '/secrets/reveal'],
      ['GET', '/environment-variables/SECRET_KEY/reveal'],
      ['GET', '/environment-variables/SECRET_KEY'],
      ['GET', '/login-state'],
      ['POST', '/proxy/nodes'],
      ['GET', '/nope'],
    ];
    for (const [method, path] of probes) {
      const res = await h.call(token, method, path, method === 'GET' ? {} : { body: {} });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.json?.code).toBe('not_found');
    }
  });
});

describe('migration scope, guide, metadata and approvals', () => {
  it('serves a complete shell/PowerShell guide without the token', async () => {
    const h = harness();
    const { token } = startChannel(h.channel, { mode: 'create_only' });
    const res = await h.call(token, 'GET', '/guide');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.json).toMatchObject({ baseUrl: BASE_URL, port: PORT, scope: { mode: 'create_only' } });
    expect(res.text).toContain(BASE_URL);
    expect(res.text).toContain('--data-binary @body.json');
    expect(res.text).toContain('Invoke-RestMethod');
    expect(res.text).toContain('curl.exe');
    expect(res.text).toContain('$ENV_VAR');
    expect(res.text).toContain('$env:ENV_VAR');
    expect(res.text).toContain('$secret = $env:ENV_VAR');
    expect(res.text).not.toContain('$secret = $ENV_VAR');
    expect(res.text).toContain('/api/migration/secrets/import-value');
    expect(res.text).toContain('missing_env_bindings');
    expect(res.text).toContain('trial_circuit_open');
    expect(res.text).toContain('mcp_preflight_failed');
    const guideText = String(res.json?.guide ?? '');
    expect(guideText).toContain('"export"');
    expect(guideText).toContain('"baseRevision"');
    expect(guideText).toContain('"mutations"');
    expect(guideText).toContain('"graphId"');
    expect(guideText).toContain('"dryRun"');
    expect(guideText).toContain('POST /api/migration/workflows/import');
    expect(guideText).toContain('POST /api/migration/workbench/mutations');
    expect(guideText).toContain('POST /api/migration/runs');
    expect(guideText).toContain('端到端可执行闭环样例');
    expect(guideText).toContain('pendingCheckpoints');
    expect(guideText).toContain('expectedVersion: 0');
    expect(guideText).toContain('version');
    expect(guideText).not.toContain(token);
    const endpoints = res.json?.endpoints as Array<{ path: string }>;
    expect(endpoints.some((entry) => entry.path === '/api/migration/environment-variables')).toBe(true);
    expect(endpoints.some((entry) => entry.path === '/api/migration/secrets/import-file')).toBe(true);
  });

  it('enforces scope on workbench, runs, mutations and imports; allows new workflow creation', async () => {
    const h = harness();
    const draftMap = h.drafts;
    draftMap.set('g-outside', {
      graph: simpleGraph('g-outside'),
      blackboard: emptyBlackboard(),
      positions: {},
      revision: 1,
    });
    const { token } = startChannel(h.channel, { mode: 'locked_workflow', graphId: 'g-outside' });
    const workbenchOutside = await h.call(token, 'GET', '/workbench?graphId=g-other');
    expect(workbenchOutside.status).toBe(403);
    expect(workbenchOutside.json?.code).toBe('scope_forbidden');

    const runOutside = await h.call(token, 'POST', '/runs', { graphId: 'g-other' });
    expect(runOutside.status).toBe(403);
    expect(runOutside.json?.code).toBe('scope_forbidden');

    const mutationOutside = await h.call(token, 'POST', '/workbench/mutations', {
      graphId: 'g-other',
      baseRevision: 1,
      mutations: [],
    });
    expect(mutationOutside.status).toBe(403);
    expect(mutationOutside.json?.code).toBe('scope_forbidden');

    const insertRun = await h.db
      .insert(runs)
      .values({
        id: `run-outside-${randomUUID()}`,
        workspaceId: 'ws-migration-test',
        graphId: 'g-other',
        graphVersion: 1,
        graphSnapshot: simpleGraph('g-other'),
        blackboardSnapshot: emptyBlackboard(),
        status: 'succeeded',
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning({ id: runs.id });
    const outsideRunId = insertRun[0]!.id;
    const getRunOutside = await h.call(token, 'GET', `/runs/${outsideRunId}`);
    expect(getRunOutside.status).toBe(403);
    expect(getRunOutside.json?.code).toBe('scope_forbidden');

    const workbenchInside = await h.call(token, 'GET', '/workbench?graphId=g-outside');
    expect(workbenchInside.status).toBe(200);
    expect(workbenchInside.json?.revision).toBe(1);

    const create = await h.call(token, 'POST', '/workflows', { name: '新建迁移工作流' });
    expect(create.status).toBe(201);
    const graphId = String(create.json?.graphId);
    expect(h.channel.allowsGraph(graphId)).toBe(true);
    expect(h.channel.isCreatedByChannel(graphId)).toBe(true);
    const workbenchCreated = await h.call(token, 'GET', `/workbench?graphId=${graphId}`);
    expect(workbenchCreated.status).toBe(200);
    const listed = await h.call(token, 'GET', '/workflows');
    expect(listed.status).toBe(200);
    const workflows = listed.json?.workflows as Array<{ graphId: string }>;
    expect(workflows.some((entry) => entry.graphId === graphId)).toBe(true);
    expect(workflows.some((entry) => entry.graphId === 'g-other')).toBe(false);
  });

  it('strips plaintext from environment metadata and lists models/skills/accounts/mcp safely', async () => {
    const env = new MemoryEnvironmentStore();
    await env.put({
      key: 'PLAIN_VISIBLE',
      kind: 'plain',
      value: 'plain-value-123',
      status: 'ready',
      source: { type: 'user', actorId: 'operator' },
    });
    await env.put({
      key: 'SECRET_META',
      kind: 'secret',
      value: 'secret-value-456',
      status: 'ready',
      source: { type: 'user', actorId: 'operator' },
    });
    const h = harness({
      environment: env,
      browserPage: {
        async list() {
          return [
            {
              profileKey: 'site.example.com',
              alias: '测试账号',
              description: '迁移测试账号',
              domainBindings: ['example.com'],
              status: 'active',
              legacyAuto: false,
              cookies: 'secret-cookie-value',
              loginState: 'fake-cookie-value',
            },
          ];
        },
      },
      mcpServers: {
        async list() {
          return [
            {
              id: 'mcp-1',
              name: '本地 MCP',
              description: '本地测试 MCP',
              scope: 'workspace',
              enabled: true,
              version: 1,
              config: {
                transport: 'http',
                url: 'http://127.0.0.1:9999',
                headers: { Authorization: 'Bearer server-secret' },
              },
            },
          ];
        },
        async describe() {
          return {
            id: 'mcp-1',
            name: '本地 MCP',
            description: '本地测试 MCP',
            scope: 'workspace',
            enabled: true,
            version: 1,
            config: {
              transport: 'http',
              url: 'http://127.0.0.1:9999',
              headers: { Authorization: 'Bearer server-secret' },
            },
          };
        },
      },
    });
    const { token } = startChannel(h.channel, { mode: 'create_only' });
    const envRes = await h.call(token, 'GET', '/environment-variables');
    expect(envRes.status).toBe(200);
    expect(envRes.headers.get('cache-control')).toContain('no-store');
    expect(envRes.text).not.toContain('plain-value-123');
    expect(envRes.text).not.toContain('secret-value-456');
    const vars = envRes.json?.variables as Array<Record<string, unknown>>;
    expect(vars.find((v) => v.key === 'SECRET_META')).toMatchObject({
      kind: 'secret',
      filled: true,
      version: 1,
    });
    expect(vars.find((v) => v.key === 'PLAIN_VISIBLE')).toMatchObject({
      kind: 'plain',
      version: 1,
    });
    expect(JSON.stringify(vars)).not.toContain('plainValue');

    const skillsRes = await h.call(token, 'GET', '/skills');
    expect(skillsRes.status).toBe(200);
    expect(skillsRes.text).toContain('demo-skill');
    const skillRes = await h.call(token, 'GET', '/skills/demo-skill');
    expect(skillRes.status).toBe(200);
    expect(JSON.stringify(skillRes.json)).toContain('Skill body for migration tests.');

    const accountsRes = await h.call(token, 'GET', '/browser/accounts');
    expect(accountsRes.status).toBe(200);
    expect(accountsRes.text).not.toContain('secret-cookie-value');

    const mcpRes = await h.call(token, 'GET', '/mcp/servers');
    expect(mcpRes.status).toBe(200);
    expect(mcpRes.text).not.toContain('server-secret');
    const mcpToolsRes = await h.call(token, 'GET', '/mcp/servers/mcp-1/tools');
    expect(mcpToolsRes.status).toBe(200);
  });
});

describe('migration secret blind import HTTP contract', () => {
  it('imports values/files/placeholders with zero plaintext echo and no-store headers', async () => {
    const env = new MemoryEnvironmentStore();
    const h = harness({ environment: env });
    const { token } = startChannel(h.channel, { mode: 'create_only' });
    const rawSecret = `route-secret-${randomUUID()}`;

    const imported = await h.call(token, 'POST', '/secrets/import-value', {
      body: { targetKey: 'ROUTE_SECRET', value: rawSecret },
    });
    expect(imported.status).toBe(200);
    expect(imported.headers.get('cache-control')).toContain('no-store');
    expect(imported.text).not.toContain(rawSecret);
    expect(imported.json).toEqual({
      targetKey: 'ROUTE_SECRET',
      kind: 'secret',
      status: 'ready',
      filled: true,
    });
    expect(env.secretValues.get('ROUTE_SECRET')).toBe(rawSecret);

    const overwrite = await h.call(token, 'POST', '/secrets/import-value', {
      body: { targetKey: 'ROUTE_SECRET', value: 'replacement-secret' },
    });
    expect(overwrite.status).toBe(409);
    expect(overwrite.json?.code).toBe('secret_already_filled');
    expect(overwrite.text).not.toContain('replacement-secret');
    expect(overwrite.headers.get('cache-control')).toContain('no-store');

    const overwriteMissingVersion = await h.call(token, 'POST', '/secrets/import-value', {
      body: { targetKey: 'ROUTE_SECRET', value: 'replacement-secret', allowOverwrite: true },
    });
    expect(overwriteMissingVersion.status).toBe(400);
    expect(overwriteMissingVersion.json?.code).toBe('expected_version_required');

    const overwriteStale = await h.call(token, 'POST', '/secrets/import-value', {
      body: {
        targetKey: 'ROUTE_SECRET',
        value: 'replacement-secret',
        allowOverwrite: true,
        expectedVersion: 99,
      },
    });
    expect(overwriteStale.status).toBe(409);
    expect(overwriteStale.json?.code).toBe('version_conflict');
    expect(overwriteStale.text).not.toContain('replacement-secret');

    const overwriteOk = await h.call(token, 'POST', '/secrets/import-value', {
      body: {
        targetKey: 'ROUTE_SECRET',
        value: 'replacement-secret',
        allowOverwrite: true,
        expectedVersion: 1,
      },
    });
    expect(overwriteOk.status).toBe(200);
    expect(overwriteOk.text).not.toContain('replacement-secret');

    const fileSecret = `file-secret-${randomUUID()}`;
    const filePath = join(tempRoot, `import-${randomUUID()}.env`);
    writeFileSync(filePath, `ROUTE_FILE_KEY=${fileSecret}\n`);
    const importedFile = await h.call(token, 'POST', '/secrets/import-file', {
      body: { filePath },
    });
    expect(importedFile.status).toBe(200);
    expect(importedFile.headers.get('cache-control')).toContain('no-store');
    expect(importedFile.text).not.toContain(fileSecret);
    expect(importedFile.text).toContain('ROUTE_FILE_KEY');

    const malformedSecret = `malformed-secret-${randomUUID()}`;
    const malformedPath = join(tempRoot, `bad-${randomUUID()}.env`);
    writeFileSync(malformedPath, `NOT A VALID LINE ${malformedSecret}\n`);
    const malformed = await h.call(token, 'POST', '/secrets/import-file', {
      body: { filePath: malformedPath },
    });
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get('cache-control')).toContain('no-store');
    expect(malformed.text).not.toContain(malformedSecret);
    expect(malformed.json).toMatchObject({
      code: 'invalid_format',
      lineNumber: 1,
      error: 'invalid_format',
      detail: { code: 'invalid_format', lineNumber: 1 },
    });

    const placeholders = await h.call(token, 'POST', '/secrets/placeholders', {
      body: { keys: ['ROUTE_PLACEHOLDER'] },
    });
    expect(placeholders.status).toBe(200);
    expect(placeholders.text).not.toContain('ROUTE_PLACEHOLDER_SECRET');
    const results = placeholders.json?.results as Array<Record<string, unknown>>;
    expect(results[0]).toMatchObject({
      targetKey: 'ROUTE_PLACEHOLDER',
      kind: 'secret',
      status: 'pending',
      filled: false,
    });
  });
});

describe('migration trial runs, missing env, approvals and child chains', () => {
  it('blocks a missing secret with 409, imports it, then starts a trial run', async () => {
    const env = new MemoryEnvironmentStore();
    const drafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    drafts.set('g-trial', {
      graph: graphWithEnv('g-trial', 'FEISHU_APP_SECRET'),
      blackboard: emptyBlackboard(),
      positions: {},
      revision: 1,
    });
    const h = harness({ environment: env, drafts });
    const { token } = startChannel(h.channel, { mode: 'locked_workflow', graphId: 'g-trial' });

    const blocked = await h.call(token, 'POST', '/runs', { graphId: 'g-trial' });
    expect(blocked.status).toBe(409);
    expect(blocked.json?.code).toBe('missing_env_bindings');
    const gaps = blocked.json?.gaps as Array<{ key: string; nodeId: string }>;
    expect(gaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'FEISHU_APP_SECRET', nodeId: 'write' }),
      ]),
    );
    expect(h.triggered.length).toBe(0);

    const secret = `trial-secret-${randomUUID()}`;
    const imported = await h.call(token, 'POST', '/secrets/import-value', {
      body: { targetKey: 'FEISHU_APP_SECRET', value: secret },
    });
    expect(imported.status).toBe(200);
    expect(imported.text).not.toContain(secret);

    const started = await h.call(token, 'POST', '/runs', { graphId: 'g-trial' });
    expect(started.status).toBe(201);
    expect(started.json?.status).toBe('queued');
    const runId = String(started.json?.runId);
    expect(h.triggered.length).toBe(1);
    expect(h.triggered[0]?.runId).toBe(runId);
    const status = h.channel.getStatus();
    expect(status.trialAttempts).toBe(1);
    expect(status.activeTrialCount).toBe(1);
    expect(status.recentActivities.some((item) => item.kind === 'secret_imported')).toBe(true);

    const view = await h.call(token, 'GET', `/runs/${runId}`);
    expect(view.status).toBe(200);
    expect(view.json).toMatchObject({
      runId,
      graphId: 'g-trial',
      status: 'queued',
      chain: { rootRunId: runId, latestRunId: runId },
    });
    expect(Array.isArray(view.json?.nodes)).toBe(true);
    expect(Array.isArray(view.json?.artifacts)).toBe(true);
    expect(Array.isArray(view.json?.pendingCheckpoints)).toBe(true);
    expect(Array.isArray(view.json?.trace)).toBe(true);

    const missingDraft = harness();
    const missing = startChannel(missingDraft.channel, { mode: 'locked_workflow', graphId: 'g-missing' });
    missingDraft.drafts.set('g-missing', {
      graph: simpleGraph('g-missing'),
      blackboard: emptyBlackboard(),
      positions: {},
      revision: 1,
    });
    const missingRun = await missingDraft.call(missing.token, 'POST', '/runs', { graphId: 'g-missing' });
    expect(missingRun.status).toBe(201);
    await missingDraft.channel.stop();
  });

  it('surfaces stalled and operator_takeover checkpoints with scrubbed reasons', async () => {
    const graph = graphWithTwoSteps('g-wait');
    const events = new Map<string, CanvasStreamEvent[]>();
    const runId = `run-wait-${randomUUID()}`;
    const secret = `checkpoint-secret-${randomUUID()}`;
    events.set(runId, [
      { type: 'node_started', runId, seq: 1, nodeId: 'write', attempt: 1, timestamp: 1, payload: {} },
      {
        kind: 'checkpoint_waiting',
        runId,
        seq: 2,
        nodeId: 'write',
        attempt: 1,
        ts: 2,
        payload: {
          checkpointKind: 'stalled',
          reason: `卡住了 ${secret}`,
          hint: `请检查 ${secret}`,
        },
      },
      { type: 'node_started', runId, seq: 3, nodeId: 'write-2', attempt: 1, timestamp: 3, payload: {} },
      {
        kind: 'checkpoint_waiting',
        runId,
        seq: 4,
        nodeId: 'write-2',
        attempt: 1,
        ts: 4,
        payload: { checkpointKind: 'operator_takeover', reason: '需要人工接管' },
      },
    ] as unknown as CanvasStreamEvent[]);
    registerRunSecret(runId, secret);
    const drafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    drafts.set('g-wait', { graph, blackboard: emptyBlackboard(), positions: {}, revision: 1 });
    const h = harness({ drafts, events });
    await h.db.insert(runs).values({
      id: runId,
      workspaceId: 'ws-migration-test',
      graphId: 'g-wait',
      graphVersion: 1,
      graphSnapshot: graph,
      blackboardSnapshot: emptyBlackboard(),
      status: 'running',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const { token } = startChannel(h.channel, { mode: 'locked_workflow', graphId: 'g-wait' });
    const view = await h.call(token, 'GET', `/runs/${runId}`);
    expect(view.status).toBe(200);
    expect(view.text).not.toContain(secret);
    expect(view.json?.status).toBe('waiting_approval');
    const checkpoints = view.json?.pendingCheckpoints as Array<Record<string, unknown>>;
    expect(checkpoints).toHaveLength(2);
    const kinds = checkpoints.map((item) => item.checkpointKind);
    expect(kinds).toEqual(expect.arrayContaining(['stalled', 'operator_takeover']));
    const stalled = checkpoints.find((item) => item.checkpointKind === 'stalled');
    expect(String(stalled?.reason)).not.toContain(secret);
    expect(String(stalled?.reason)).toContain('***');
  });

  it('tracks a browser_login child run in the chain and aborts parent plus child on channel stop', async () => {
    const graph = simpleGraph('g-chain');
    const drafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    drafts.set('g-chain', { graph, blackboard: emptyBlackboard(), positions: {}, revision: 1 });
    const h = harness({ drafts });
    const { token } = startChannel(h.channel, { mode: 'locked_workflow', graphId: 'g-chain' });
    const started = await h.call(token, 'POST', '/runs', { graphId: 'g-chain' });
    expect(started.status).toBe(201);
    const rootRunId = String(started.json?.runId);

    const childRunId = `run-child-${randomUUID()}`;
    await h.db.insert(runs).values({
      id: childRunId,
      workspaceId: 'ws-migration-test',
      graphId: 'g-chain',
      graphVersion: 1,
      graphSnapshot: graph,
      blackboardSnapshot: emptyBlackboard(),
      baseRunId: rootRunId,
      status: 'running',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const child = await h.call(token, 'GET', `/runs/${rootRunId}`);
    expect(child.status).toBe(200);
    expect(child.json?.chain).toMatchObject({
      rootRunId,
      latestRunId: childRunId,
      chainRunIds: [rootRunId, childRunId],
    });
    expect(h.channel.activeRunIds()).toEqual(expect.arrayContaining([rootRunId, childRunId]));
    await h.channel.stop();
    expect(h.abortCalls).toEqual(expect.arrayContaining([rootRunId, childRunId]));
    expect(h.channel.activeRunIds()).toEqual([]);

    const stale = await h.call(token, 'GET', `/runs/${rootRunId}`);
    expect(stale.status).toBe(401);
  });

  it('opens the trial circuit breaker after 5 consecutive failures, enforces concurrency 2, and resets', async () => {
    const graph = simpleGraph('g-circuit');
    const drafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    drafts.set('g-circuit', { graph, blackboard: emptyBlackboard(), positions: {}, revision: 1 });
    const h = harness({ drafts });
    const { token } = startChannel(h.channel, { mode: 'locked_workflow', graphId: 'g-circuit' });

    for (let i = 0; i < 5; i += 1) {
      const started = await h.call(token, 'POST', '/runs', { graphId: 'g-circuit' });
      expect(started.status).toBe(201);
      const runId = String(started.json?.runId);
      await h.db.update(runs).set({ status: 'failed' }).where(eq(runs.id, runId));
      const failedView = await h.call(token, 'GET', `/runs/${runId}`);
      expect(failedView.status).toBe(200);
      expect(failedView.json?.status).toBe('failed');
    }
    const openStatus = h.channel.getStatus();
    expect(openStatus.trialCircuitOpen).toBe(true);
    expect(openStatus.consecutiveFailures).toBe(5);
    expect(openStatus.activeTrialCount).toBe(0);

    const blocked = await h.call(token, 'POST', '/runs', { graphId: 'g-circuit' });
    expect(blocked.status).toBe(429);
    expect(blocked.json?.code).toBe('trial_circuit_open');
    expect(String(blocked.json?.message)).toMatch(/[\u4e00-\u9fff]/);
    expect(h.triggered.length).toBe(5);

    const reset = h.channel.resetTrialCircuitBreaker();
    expect(reset.trialCircuitOpen).toBe(false);
    const first = await h.call(token, 'POST', '/runs', { graphId: 'g-circuit' });
    expect(first.status).toBe(201);
    const second = await h.call(token, 'POST', '/runs', { graphId: 'g-circuit' });
    expect(second.status).toBe(201);
    expect(h.channel.getStatus().activeTrialCount).toBe(2);
    const concurrent = await h.call(token, 'POST', '/runs', { graphId: 'g-circuit' });
    expect(concurrent.status).toBe(429);
    expect(concurrent.json?.code).toBe('trial_circuit_open');
    expect(String(concurrent.json?.message)).toContain('并发');
    await h.channel.stop();
  });
});

describe('migration main-process controller with clipboard import', () => {
  it('imports clipboard secrets through the controller without any HTTP clipboard route', async () => {
    const h = harness();
    const channel = createMigrationChannel({ port: PORT });
    const deps = {
      ...h.deps,
      config: {
        ...(h.deps.config as unknown as Record<string, unknown>),
      },
    } as unknown as Dependencies;
    const clipboardSecret = `clipboard-${randomUUID()}`;
    const controller = createMigrationController({
      channel,
      deps,
      getPort: () => PORT,
      readClipboardText: () => clipboardSecret,
    });
    const started = controller.start({ mode: 'create_only' });
    expect(JSON.stringify(started.status)).not.toContain(channel.token);
    expect(started.guideText).toContain(BASE_URL);
    expect(started.guideText).not.toContain(channel.token ?? '');
    expect(JSON.stringify(controller.getStatus())).not.toContain(channel.token);

    const result = await controller.importSecretFromClipboard({
      targetKey: 'CLIPBOARD_KEY',
    });
    expect(result).toMatchObject({
      targetKey: 'CLIPBOARD_KEY',
      kind: 'secret',
      status: 'ready',
      filled: true,
      clipboardStillContainsSecret: true,
    });
    expect(JSON.stringify(result)).not.toContain(clipboardSecret);
    expect(h.environment.secretValues.get('CLIPBOARD_KEY')).toBe(clipboardSecret);

    await expect(
      controller.importSecretFromClipboard({
        targetKey: 'CLIPBOARD_KEY',
      }),
    ).rejects.toMatchObject({ code: 'secret_already_filled' });

    await controller.stop();
    expect(controller.getStatus().enabled).toBe(false);
    expect(channel.verifyToken(channel.token ?? '')).toBe(false);
  });
});


describe('migration workbench mutations and workflow import gates', () => {
  it('supports dryRun preview, baseRevision CAS conflict and apply with draft_updated tracking', async () => {
    const drafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    drafts.set('g-mut', {
      graph: simpleGraph('g-mut'),
      blackboard: emptyBlackboard(),
      positions: {},
      revision: 1,
    });
    const h = harness({ drafts });
    const { token } = startChannel(h.channel, { mode: 'locked_workflow', graphId: 'g-mut' });

    const preview = await h.call(token, 'POST', '/workbench/mutations', {
      body: { graphId: 'g-mut', baseRevision: 1, mutations: [], dryRun: true },
    });
    expect(preview.status).toBe(200);
    expect(preview.json?.graph).toBeTruthy();
    expect(preview.json?.blackboard).toBeTruthy();
    expect(Array.isArray(preview.json?.diagnostics)).toBe(true);
    expect(h.drafts.get('g-mut')?.revision).toBe(1);

    const conflict = await h.call(token, 'POST', '/workbench/mutations', {
      body: { graphId: 'g-mut', baseRevision: 9, mutations: [], dryRun: true },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json?.code).toBe('version_conflict');
    expect(conflict.json?.currentRevision).toBe(1);

    const applied = await h.call(token, 'POST', '/workbench/mutations', {
      body: { graphId: 'g-mut', baseRevision: 1, mutations: [] },
    });
    expect(applied.status).toBe(200);
    expect(applied.json?.revision).toBe(2);
    expect(h.drafts.get('g-mut')?.revision).toBe(2);
    expect(h.channel.getStatus().recentActivities.some((item) => item.kind === 'draft_updated')).toBe(true);
  });

  it('imports formatVersion 2 workflows with dryRun preview and full static gates', async () => {
    const h = harness();
    const { token } = startChannel(h.channel, { mode: 'create_only' });
    const exported = buildWorkflowExportV2({
      name: '迁移导入流程',
      graph: simpleGraph('source-graph'),
      blackboard: emptyBlackboard(),
      catalogModels: [],
      catalogProviders: [],
    });

    const dryRun = await h.call(token, 'POST', '/workflows/import', {
      body: { export: exported, dryRun: true },
    });
    expect(dryRun.status).toBe(200);
    expect(dryRun.json?.dryRun).toBe(true);
    expect(dryRun.json?.name).toBe('迁移导入流程');
    expect(typeof dryRun.json?.graphId).toBe('string');
    expect(h.channel.isCreatedByChannel(String(dryRun.json?.graphId))).toBe(false);

    const invalidShape = await h.call(token, 'POST', '/workflows/import', {
      body: { export: { graph: { nodes: 'not-an-array' } }, dryRun: true },
    });
    expect(invalidShape.status).toBe(400);
    expect(typeof invalidShape.json?.code).toBe('string');

    const imported = await h.call(token, 'POST', '/workflows/import', {
      body: { export: exported },
    });
    expect(imported.status).toBe(201);
    const graphId = String(imported.json?.graphId);
    expect(h.channel.isCreatedByChannel(graphId)).toBe(true);
    expect(h.channel.allowsGraph(graphId)).toBe(true);
    const draft = await h.call(token, 'GET', `/workbench?graphId=${graphId}`);
    expect(draft.status).toBe(200);
    expect((draft.json?.graph as GraphIR).graphId).toBe(graphId);
  });

  it('validates script and credential payload gates on workflow import', async () => {
    const h = harness();
    const { token } = startChannel(h.channel, { mode: 'create_only' });
    const exported = buildWorkflowExportV2({
      name: '带凭据流程',
      graph: simpleGraph('source-graph'),
      blackboard: emptyBlackboard(),
      catalogModels: [],
      catalogProviders: [],
    });
    const withCredential = {
      ...exported,
      graph: {
        ...exported.graph,
        nodes: exported.graph.nodes.map((node) =>
          node.nodeType === 'step'
            ? { ...node, config: { ...(node.config ?? {}), apiKey: 'hardcoded-secret-value' } }
            : node,
        ),
      },
    };
    const rejected = await h.call(token, 'POST', '/workflows/import', {
      body: { export: withCredential, dryRun: true },
    });
    expect(rejected.status).toBe(400);
    expect(rejected.json?.code).toBe('invalid_request');
    expect(rejected.text).not.toContain('hardcoded-secret-value');
  });
});

describe('migration run abort and preflight', () => {
  it('aborts a scope-checked run through abortRunById and records the outcome', async () => {
    const drafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    drafts.set('g-abort', {
      graph: simpleGraph('g-abort'),
      blackboard: emptyBlackboard(),
      positions: {},
      revision: 1,
    });
    const h = harness({ drafts });
    const { token } = startChannel(h.channel, { mode: 'locked_workflow', graphId: 'g-abort' });
    const started = await h.call(token, 'POST', '/runs', { graphId: 'g-abort' });
    expect(started.status).toBe(201);
    const runId = String(started.json?.runId);
    const aborted = await h.call(token, 'POST', `/runs/${runId}/abort`, { body: {} });
    expect(aborted.status).toBe(200);
    expect(aborted.json?.ok).toBe(true);
    const row = await h.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId));
    expect(row[0]?.status).toBe('aborted');
    const status = h.channel.getStatus();
    expect(status.activeTrialCount).toBe(0);
    expect(status.recentActivities.some((item) => item.kind === 'trial_failed')).toBe(true);
  });

  it('blocks a run when the model catalogue reports a missing required model', async () => {
    const drafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    drafts.set('g-model', {
      graph: simpleGraph('g-model'),
      blackboard: emptyBlackboard(),
      positions: {},
      revision: 1,
    });
    const h = harness({
      drafts,
      catalog: {
        async listModels() {
          return [];
        },
        async listProviders() {
          return [];
        },
        async readDefaults() {
          return null;
        },
        async ready() {
          return [];
        },
      },
    });
    const { token } = startChannel(h.channel, { mode: 'locked_workflow', graphId: 'g-model' });
    const blocked = await h.call(token, 'POST', '/runs', { graphId: 'g-model' });
    expect(blocked.status).toBe(409);
    expect(blocked.json?.code).toBe('model_not_ready');
    expect(h.triggered.length).toBe(0);
    expect(h.channel.getStatus().trialAttempts).toBe(0);
  });
});


describe('migration channel through the real control-plane mount', () => {
  it('serves loopback-only routes, rejects secret.key as token, and stops old tokens', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'migration-main-'));
    const webRoot = join(dataDir, 'web');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(join(webRoot, 'index.html'), '<html><head></head><body>desktop</body></html>');
    const config = await createDesktopConfig({
      dataDir,
      storageRoot: join(dataDir, 'storage'),
      workdirRoot: join(dataDir, 'workdirs'),
      skillsRoot: join(dataDir, 'skills'),
      webRoot,
      port: 0,
    });
    const clipboardSecret = `main-clipboard-${randomUUID()}`;
    const events: unknown[] = [];
    const started = await startControlPlaneServer({
      config,
      factories: {
        scheduler: (cfg, context) => defaultSchedulerFactory(cfg, context),
        sandbox: (context) => defaultSandboxFactory(context),
        browser: (context) => defaultBrowserFactory(context),
      },
      onMigrationEvent: (event) => events.push(event),
      readClipboardText: () => clipboardSecret,
    });
    try {
      const channelStart = started.migration.start({ mode: 'create_only' });
      expect(channelStart.guideText).toContain(started.url);
      expect(channelStart.guideText).not.toContain(channelStart.token);
      expect(JSON.stringify(channelStart.status)).not.toContain(channelStart.token);
      expect(JSON.stringify(channelStart.status)).not.toContain(config.signingSecret);

      const forged = await fetch(`${started.url}/api/migration/guide`, {
        headers: { authorization: `Bearer ${config.signingSecret}` },
      });
      expect(forged.status).toBe(401);

      const guide = await fetch(`${started.url}/api/migration/guide`, {
        headers: { authorization: `Bearer ${channelStart.token}` },
      });
      expect(guide.status).toBe(200);
      expect(guide.headers.get('cache-control')).toContain('no-store');
      expect(await guide.text()).toContain(started.url);

      const clip = await started.migration.importSecretFromClipboard({ targetKey: 'MAIN_CLIP_KEY' });
      expect(JSON.stringify(clip)).not.toContain(clipboardSecret);
      expect(clip).toMatchObject({
        targetKey: 'MAIN_CLIP_KEY',
        kind: 'secret',
        status: 'ready',
        filled: true,
        clipboardStillContainsSecret: true,
      });
      expect(events.some((event) => (event as { kind?: string }).kind === 'secret_imported')).toBe(true);

      const stopped = await started.migration.stop();
      expect(stopped.enabled).toBe(false);
      const stale = await fetch(`${started.url}/api/migration/guide`, {
        headers: { authorization: `Bearer ${channelStart.token}` },
      });
      expect(stale.status).toBe(401);
    } finally {
      await started.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});


describe('migration R1 rework regressions', () => {
  it('returns 404 for /api/migration and subpaths in real non-loopback server mode', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'migration-nonloopback-'));
    const webRoot = join(dataDir, 'web');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(join(webRoot, 'index.html'), '<html><head></head><body>non-loopback</body></html>');
    const desktop = await createDesktopConfig({
      dataDir,
      storageRoot: join(dataDir, 'storage'),
      workdirRoot: join(dataDir, 'workdirs'),
      skillsRoot: join(dataDir, 'skills'),
      webRoot,
      port: 0,
    });
    const config = { ...desktop, host: '0.0.0.0', desktop: undefined };
    const started = await startControlPlaneServer({
      config: config as never,
      hostname: '0.0.0.0',
      factories: {
        scheduler: (cfg, context) => defaultSchedulerFactory(cfg, context),
        sandbox: (context) => defaultSandboxFactory(context),
        browser: (context) => defaultBrowserFactory(context),
      },
    });
    try {
      const base = `http://127.0.0.1:${String(started.port)}`;
      for (const path of ['/api/migration', '/api/migration/guide', '/api/migration/secrets/import-value']) {
        const response = await fetch(`${base}${path}`);
        expect(response.status, path).toBe(404);
        const body = (await response.json()) as { code?: string };
        expect(body.code).toBe('not_found');
      }
      const post = await fetch(`${base}/api/migration/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(post.status).toBe(404);
    } finally {
      await started.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('stop aborts resumed child runs discovered from the run table without GET polling', async () => {
    const graph = simpleGraph('g-stop-child');
    const drafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    drafts.set('g-stop-child', { graph, blackboard: emptyBlackboard(), positions: {}, revision: 1 });
    const h = harness({ drafts });
    const { token } = startChannel(h.channel, { mode: 'locked_workflow', graphId: 'g-stop-child' });
    const started = await h.call(token, 'POST', '/runs', { graphId: 'g-stop-child' });
    expect(started.status).toBe(201);
    const rootRunId = String(started.json?.runId);
    const childRunId = `run-resume-child-${randomUUID()}`;
    const grandchildRunId = `run-resume-grandchild-${randomUUID()}`;
    await h.db.insert(runs).values([
      {
        id: childRunId,
        workspaceId: 'ws-migration-test',
        graphId: 'g-stop-child',
        graphVersion: 1,
        graphSnapshot: graph,
        blackboardSnapshot: emptyBlackboard(),
        baseRunId: rootRunId,
        status: 'running',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: grandchildRunId,
        workspaceId: 'ws-migration-test',
        graphId: 'g-stop-child',
        graphVersion: 1,
        graphSnapshot: graph,
        blackboardSnapshot: emptyBlackboard(),
        baseRunId: childRunId,
        status: 'waiting_approval',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    // Deliberately do not call GET /runs/:runId before stopping the channel.
    await h.channel.stop();
    expect(h.abortCalls).toEqual(expect.arrayContaining([rootRunId, childRunId, grandchildRunId]));
    expect(h.channel.activeRunIds()).toEqual([]);
    expect(h.channel.getStatus().activeTrialCount).toBe(0);
  });

  it('blocks preflight/seed/trigger races with generation fencing and aborts a late trigger row', async () => {
    // 1) stop during preflight
    const preDrafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    preDrafts.set('g-pre', { graph: simpleGraph('g-pre'), blackboard: emptyBlackboard(), positions: {}, revision: 1 });
    const loadEntered = deferred();
    const loadRelease = deferred();
    const pre = harness({
      drafts: preDrafts,
      testHooks: {
        onLoad: async () => {
          loadEntered.resolve();
          await loadRelease.promise;
        },
      },
    });
    const preToken = startChannel(pre.channel, { mode: 'locked_workflow', graphId: 'g-pre' }).token;
    const preRequest = pre.call(preToken, 'POST', '/runs', { graphId: 'g-pre' });
    await loadEntered.promise;
    await pre.channel.stop();
    loadRelease.resolve();
    const preResponse = await preRequest;
    expect(preResponse.status).toBe(401);
    expect(preResponse.json?.code).toBe('unauthorized');
    expect(pre.triggered).toEqual([]);
    expect(pre.channel.getStatus().activeTrialCount).toBe(0);
    expect(pre.channel.getStatus().trialAttempts).toBe(0);

    // 2) stop during seed (after beginTrial, before triggerRun)
    const seedDrafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    seedDrafts.set('g-seed', { graph: graphWithEntry('g-seed'), blackboard: emptyBlackboard(), positions: {}, revision: 1 });
    const putEntered = deferred();
    const putRelease = deferred();
    const seed = harness({
      drafts: seedDrafts,
      testHooks: {
        onPutObject: async () => {
          putEntered.resolve();
          await putRelease.promise;
        },
      },
    });
    const seedToken = startChannel(seed.channel, { mode: 'locked_workflow', graphId: 'g-seed' }).token;
    const seedRequest = seed.call(seedToken, 'POST', '/runs', { graphId: 'g-seed' });
    await putEntered.promise;
    expect(seed.channel.getStatus().activeTrialCount).toBe(1);
    await seed.channel.stop();
    putRelease.resolve();
    const seedResponse = await seedRequest;
    expect(seedResponse.status).toBe(401);
    expect(seedResponse.json?.code).toBe('unauthorized');
    expect(seed.triggered).toEqual([]);
    expect(seed.channel.getStatus().activeTrialCount).toBe(0);
    expect(seed.channel.activeRunIds()).toEqual([]);

    // 3) stop during triggerRun after reservation, then trigger returns runId
    const triggerDrafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    triggerDrafts.set('g-trigger', { graph: simpleGraph('g-trigger'), blackboard: emptyBlackboard(), positions: {}, revision: 1 });
    const triggerEntered = deferred();
    const triggerRelease = deferred();
    const trigger = harness({
      drafts: triggerDrafts,
      testHooks: {
        onTriggerRun: async () => {
          triggerEntered.resolve();
          await triggerRelease.promise;
        },
      },
    });
    const triggerToken = startChannel(trigger.channel, { mode: 'locked_workflow', graphId: 'g-trigger' }).token;
    const triggerRequest = trigger.call(triggerToken, 'POST', '/runs', { graphId: 'g-trigger' });
    await triggerEntered.promise;
    const reservedRunId = trigger.channel.activeRunIds()[0];
    expect(reservedRunId).toBeTruthy();
    await trigger.channel.stop();
    expect(trigger.channel.getStatus().activeTrialCount).toBe(0);
    triggerRelease.resolve();
    const triggerResponse = await triggerRequest;
    expect(triggerResponse.status).toBe(401);
    expect(triggerResponse.json?.code).toBe('unauthorized');
    expect(trigger.channel.getStatus().activeTrialCount).toBe(0);
    expect(trigger.channel.activeRunIds()).toEqual([]);
    expect(trigger.abortCalls).toContain(reservedRunId);
    const rows = await trigger.db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, String(reservedRunId)));
    expect(rows[0]?.status).toBe('aborted');
  });

  it('enforces concurrency 2 under Promise.all racing requests and total 20 trial limit', async () => {
    const raceDrafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    raceDrafts.set('g-race', { graph: simpleGraph('g-race'), blackboard: emptyBlackboard(), positions: {}, revision: 1 });
    const race = harness({ drafts: raceDrafts });
    const raceToken = startChannel(race.channel, { mode: 'locked_workflow', graphId: 'g-race' }).token;
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => race.call(raceToken, 'POST', '/runs', { graphId: 'g-race' })),
    );
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([
      201, 201, 429, 429, 429,
    ]);
    expect(race.triggered).toHaveLength(2);
    expect(race.channel.getStatus().activeTrialCount).toBe(2);
    for (const blocked of responses.filter((response) => response.status === 429)) {
      expect(blocked.json?.code).toBe('trial_circuit_open');
      expect(String(blocked.json?.message)).toContain('并发');
    }
    await race.channel.stop();

    const totalDrafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    totalDrafts.set('g-total', { graph: simpleGraph('g-total'), blackboard: emptyBlackboard(), positions: {}, revision: 1 });
    const total = harness({ drafts: totalDrafts });
    const totalToken = startChannel(total.channel, { mode: 'locked_workflow', graphId: 'g-total' }).token;
    for (let index = 0; index < 20; index += 1) {
      const started = await total.call(totalToken, 'POST', '/runs', { graphId: 'g-total' });
      expect(started.status).toBe(201);
      const runId = String(started.json?.runId);
      await total.db.update(runs).set({ status: 'succeeded' }).where(eq(runs.id, runId));
      const view = await total.call(totalToken, 'GET', `/runs/${runId}`);
      expect(view.status).toBe(200);
      expect(view.json?.status).toBe('succeeded');
    }
    expect(total.channel.getStatus().trialAttempts).toBe(20);
    expect(total.channel.getStatus().trialCircuitOpen).toBe(true);
    const capped = await total.call(totalToken, 'POST', '/runs', { graphId: 'g-total' });
    expect(capped.status).toBe(429);
    expect(capped.json?.code).toBe('trial_circuit_open');
    expect(total.triggered).toHaveLength(20);
    await total.channel.stop();
  });

  it('filters chains by graphId/root, keeps active descendants after terminal parents, and counts slots per root', async () => {
    const graph = simpleGraph('g-chain-root');
    const drafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    drafts.set('g-chain-root', { graph, blackboard: emptyBlackboard(), positions: {}, revision: 1 });
    const h = harness({ drafts });
    const { token } = startChannel(h.channel, { mode: 'locked_workflow', graphId: 'g-chain-root' });
    const started = await h.call(token, 'POST', '/runs', { graphId: 'g-chain-root' });
    expect(started.status).toBe(201);
    const rootRunId = String(started.json?.runId);
    const childRunId = `child-${randomUUID()}`;
    const grandchildRunId = `grandchild-${randomUUID()}`;
    const foreignGraphChild = `foreign-graph-${randomUUID()}`;
    const otherRoot = `other-root-${randomUUID()}`;
    const otherRootChild = `other-root-child-${randomUUID()}`;
    const now = new Date();
    await h.db.insert(runs).values([
      {
        id: childRunId,
        workspaceId: 'ws-migration-test',
        graphId: 'g-chain-root',
        graphVersion: 1,
        graphSnapshot: graph,
        blackboardSnapshot: emptyBlackboard(),
        baseRunId: rootRunId,
        status: 'failed',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: grandchildRunId,
        workspaceId: 'ws-migration-test',
        graphId: 'g-chain-root',
        graphVersion: 1,
        graphSnapshot: graph,
        blackboardSnapshot: emptyBlackboard(),
        baseRunId: childRunId,
        status: 'running',
        createdAt: new Date(now.getTime() + 1),
        updatedAt: new Date(now.getTime() + 1),
      },
      {
        id: foreignGraphChild,
        workspaceId: 'ws-migration-test',
        graphId: 'g-foreign',
        graphVersion: 1,
        graphSnapshot: simpleGraph('g-foreign'),
        blackboardSnapshot: emptyBlackboard(),
        baseRunId: rootRunId,
        status: 'running',
        createdAt: new Date(now.getTime() + 2),
        updatedAt: new Date(now.getTime() + 2),
      },
      {
        id: otherRoot,
        workspaceId: 'ws-migration-test',
        graphId: 'g-chain-root',
        graphVersion: 1,
        graphSnapshot: graph,
        blackboardSnapshot: emptyBlackboard(),
        status: 'running',
        createdAt: new Date(now.getTime() + 3),
        updatedAt: new Date(now.getTime() + 3),
      },
      {
        id: otherRootChild,
        workspaceId: 'ws-migration-test',
        graphId: 'g-chain-root',
        graphVersion: 1,
        graphSnapshot: graph,
        blackboardSnapshot: emptyBlackboard(),
        baseRunId: otherRoot,
        status: 'running',
        createdAt: new Date(now.getTime() + 4),
        updatedAt: new Date(now.getTime() + 4),
      },
    ]);
    await h.db.update(runs).set({ status: 'failed' }).where(eq(runs.id, rootRunId));
    const view = await h.call(token, 'GET', `/runs/${rootRunId}`);
    expect(view.status).toBe(200);
    expect(view.json?.chain).toMatchObject({
      rootRunId,
      latestRunId: grandchildRunId,
      chainRunIds: [rootRunId, childRunId, grandchildRunId],
    });
    expect(JSON.stringify(view.json?.chain)).not.toContain(foreignGraphChild);
    expect(JSON.stringify(view.json?.chain)).not.toContain(otherRootChild);
    // Terminal root + terminal intermediate must not clear the active grandchild.
    expect(h.channel.activeRunIds()).toEqual([grandchildRunId]);
    expect(h.channel.getStatus().activeTrialCount).toBe(1);
    expect(h.channel.getStatus().consecutiveFailures).toBe(0);

    // The active grandchild shares rootRunId=rootRunId, so only one slot is occupied.
    const second = await h.call(token, 'POST', '/runs', { graphId: 'g-chain-root' });
    expect(second.status).toBe(201);
    const secondRunId = String(second.json?.runId);
    expect(h.channel.getStatus().activeTrialCount).toBe(2);
    expect(h.channel.activeRunIds()).toEqual(expect.arrayContaining([grandchildRunId, secondRunId]));
    const third = await h.call(token, 'POST', '/runs', { graphId: 'g-chain-root' });
    expect(third.status).toBe(429);
    expect(third.json?.code).toBe('trial_circuit_open');
    await h.channel.stop();
    expect(h.abortCalls).toEqual(expect.arrayContaining([grandchildRunId, secondRunId]));
    expect(h.channel.activeRunIds()).toEqual([]);
  });

  it('fails closed with a retryable 503 when MCP preflight throws and leaks no trial slot', async () => {
    const drafts = new Map<string, { graph: GraphIR; blackboard: BlackboardSnapshot; positions: Record<string, { x: number; y: number }>; revision: number }>();
    drafts.set('g-mcp', { graph: graphWithMcp('g-mcp'), blackboard: emptyBlackboard(), positions: {}, revision: 1 });
    const h = harness({
      drafts,
      mcpServers: {
        async list() {
          return [];
        },
        async describe() {
          throw new Error('mcp store unavailable');
        },
      },
    });
    const { token } = startChannel(h.channel, { mode: 'locked_workflow', graphId: 'g-mcp' });
    const blocked = await h.call(token, 'POST', '/runs', { graphId: 'g-mcp' });
    expect(blocked.status).toBe(503);
    expect(blocked.json?.code).toBe('mcp_preflight_failed');
    expect(blocked.json?.retryable).toBe(true);
    expect(String(blocked.json?.message)).toMatch(/[\u4e00-\u9fff]/);
    expect(String(blocked.json?.hint)).toMatch(/[\u4e00-\u9fff]/);
    expect(h.triggered).toEqual([]);
    expect(h.channel.getStatus().activeTrialCount).toBe(0);
    expect(h.channel.getStatus().trialAttempts).toBe(0);
    expect(h.channel.activeRunIds()).toEqual([]);
  });
});
