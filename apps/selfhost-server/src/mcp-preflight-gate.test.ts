import { describe, expect, it, vi } from 'vitest';
import type { GraphIR, McpServerRecord } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';

/**
 * Issue #89 3A: `POST /api/runs` returns a 409 `mcp_preflight_failed` when a referenced MCP
 * server is unavailable, mirroring the model gate 409. Drives the real Hono app so the wiring
 * (catalog/model gate → mcp gate → 409) is covered, not just the pure function.
 */

function mcpGraph(): GraphIR {
  return {
    graphId: 'g-mcp',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'a1',
        nodeType: 'artifact',
        label: 'Entry',
        dataType: { media: 'json', cardinality: 'single' },
      },
      {
        id: 's-mcp',
        nodeType: 'step',
        label: 'Notion 拉取',
        kind: 'mcp',
        executionTier: 'fast',
        inputs: [{ slot: 'in', label: 'In', required: false, dataType: { media: 'json', cardinality: 'single' } }],
        outputs: [{ slot: 'out', label: 'Out', required: true, dataType: { media: 'json', cardinality: 'single' } }],
        config: {},
        mcp: { serverId: 'srv-1', toolName: 'list', arguments: {} },
      },
      {
        id: 'a2',
        nodeType: 'artifact',
        label: 'Out',
        dataType: { media: 'json', cardinality: 'single' },
      },
    ],
    edges: [
      { id: 'e1', source: 'a1', target: 's-mcp', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 's-mcp', target: 'a2', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

function serverRecord(overrides: Partial<McpServerRecord> = {}): McpServerRecord {
  return {
    id: 'srv-1',
    workspaceId: 'ws-test',
    scope: 'workspace',
    name: '本地 MCP',
    enabled: true,
    version: 1,
    config: { transport: 'stdio', command: 'npx', enabled: true },
    credentialRefs: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

interface HarnessOptions {
  record?: McpServerRecord | null;
  envMetas?: Array<{ key: string; filled: boolean }>;
  vaultRows?: Record<string, boolean>;
  oauthStatus?: 'authorized' | 'needs-auth' | 'expired';
  /** Error the fake execution adapter throws on connect (undefined ⇒ reachable). */
  connectError?: unknown;
  /** When true the fake connect never settles (exercises the probe timeout). */
  connectHang?: boolean;
  probeOptions?: {
    timeoutMs?: number;
    cacheTtlMs?: number;
    now?: () => number;
  };
}

function harness(options: HarnessOptions = {}) {
  const graph = mcpGraph();
  const { envMetas, vaultRows, oauthStatus, record: recordOption } = options;
  const record = recordOption === undefined ? null : recordOption;
  const triggerRun = vi.fn(async (_params: Record<string, unknown>) => undefined);
  const state = {
    connectError: options.connectError,
    connectHang: options.connectHang === true,
  };
  const connect = vi.fn(async (_server: McpServerRecord) => {
    if (state.connectHang) return new Promise<never>(() => undefined);
    if (state.connectError !== undefined) throw state.connectError;
    return {
      listTools: vi.fn(async () => []),
      callTool: vi.fn(async () => ({ content: [], isError: false })),
      close: vi.fn(async () => undefined),
    };
  });
  const closeExecution = vi.fn(async (_serverId?: string) => undefined);
  const deps = {
    config: { workspaceId: 'ws-test', signingSecret: 'secret' },
    db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [], orderBy: () => ({ limit: async () => [] }) }) }) }) },
    auth: { verifyRequest: async () => ({ actorId: 'operator', workspaceId: 'ws-test', role: 'owner' }) },
    workbench: {
      load: async () => ({ graph, blackboard: { version: 2, contentHash: '', entries: {}, assetUris: {} }, positions: {}, revision: 1 }),
      canUndo: async () => false,
      canRedo: async () => false,
    },
    catalog: {
      listProviders: async () => [],
      listModels: async () => [],
      readDefaults: async () => ({}),
      ready: async () => [],
      resolve: async () => null,
    },
    // Default: the referenced server is deleted (null), so the gate reports it unavailable.
    mcpServerStore: {
      describe: vi.fn(async () => record),
      list: vi.fn(async () => []),
      countReferences: vi.fn(async () => []),
    },
    mcpCatalog: {
      getToolSchema: vi.fn(async () => ({
        name: 'list',
        inputSchema: { type: 'object', properties: {} },
      })),
      listToolsDetailed: vi.fn(async () => []),
      listServers: vi.fn(async () => []),
      listTools: vi.fn(async () => []),
      refresh: vi.fn(async () => []),
    },
    ...(envMetas === undefined ? {} : { environment: { list: async () => envMetas } }),
    ...(vaultRows === undefined
      ? {}
      : {
          secretVault: {
            describe: async (_workspaceId: string, vaultId: string) => {
              const filled = vaultRows[vaultId];
              return filled === undefined ? null : { vaultId, version: 1, filled };
            },
          },
        }),
    ...(oauthStatus === undefined
      ? {}
      : {
          mcpOAuthStore: {
            describe: async () => ({
              connectionId: 'conn-1',
              workspaceId: 'ws-test',
              serverId: 'srv-1',
              status: oauthStatus,
              updatedAt: '2026-01-01T00:00:00.000Z',
            }),
          },
        }),
    mcpExecution: {
      capabilities: () => ({
        transports: ['stdio', 'streamable_http', 'sse'],
        isolation: 'in-process-trusted',
      }),
      connect,
      call: vi.fn(async () => ({ content: [], isError: false })),
      close: closeExecution,
    },
    ...(options.probeOptions === undefined
      ? {}
      : { mcpPreflightProbeOptions: options.probeOptions }),
    durableRunner: { runner: { triggerRun, sendHumanSignal: vi.fn() } },
    sandbox: { abortJob: vi.fn(), killJob: vi.fn() },
    repository: { getActiveJobId: async () => null },
  } as unknown as Dependencies;
  return { app: createApiRoutes(deps), deps, triggerRun, connect, closeExecution, state };
}

function runRequest(): Request {
  return new Request('http://127.0.0.1/runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ graphId: 'g-mcp' }),
  });
}

describe('POST /api/runs MCP preflight gate', () => {
  it('returns 409 mcp_preflight_failed with items when the server is unavailable', async () => {
    const { app, deps } = harness();
    const response = await app.request(runRequest());
    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      code?: string;
      details?: { items?: unknown[] };
    };
    expect(body.code).toBe('mcp_preflight_failed');
    expect(body.details?.items?.length ?? 0).toBeGreaterThan(0);
    // The run was never triggered — the gate short-circuited before triggerRun.
    expect(deps.durableRunner.runner.triggerRun).not.toHaveBeenCalled();
  });

  it('blocks an enabled but unreachable server with a pure-Chinese open-mcp block and no run', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), {
      code: 'ECONNREFUSED',
    });
    const { app, triggerRun, closeExecution } = harness({
      record: serverRecord({
        config: {
          transport: 'streamable_http',
          url: 'https://mcp.example.com/mcp',
          enabled: true,
        },
      }),
      connectError: refused,
      probeOptions: { timeoutMs: 50, cacheTtlMs: 10_000 },
    });
    const response = await app.request(runRequest());
    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      code?: string;
      details?: {
        items?: Array<{
          id?: string;
          category?: string;
          severity?: string;
          title?: string;
          message?: string;
          action?: { kind?: string; serverId?: string };
        }>;
      };
    };
    expect(body.code).toBe('mcp_preflight_failed');
    const item = body.details?.items?.[0];
    expect(item?.category).toBe('mcp');
    expect(item?.severity).toBe('block');
    expect(item?.id).toContain('server-unreachable');
    expect(item?.action).toEqual({ kind: 'open-mcp', serverId: 'srv-1' });
    expect(item?.message).toContain('连接被拒绝，请检查目标服务是否已启动');
    expect(item?.message).not.toMatch(/ECONNREFUSED|127\.0\.0\.1/u);
    expect(triggerRun).not.toHaveBeenCalled();
    // The probe connection is always closed so a stdio child cannot be orphaned.
    expect(closeExecution).toHaveBeenCalledWith('srv-1');
  });

  it('passes when the referenced enabled server answers the probe', async () => {
    const { app, triggerRun, connect } = harness({
      record: serverRecord({
        config: {
          transport: 'streamable_http',
          url: 'https://mcp.example.com/mcp',
          enabled: true,
        },
      }),
      probeOptions: { timeoutMs: 50, cacheTtlMs: 10_000 },
    });
    const response = await app.request(runRequest());
    expect(response.status).toBe(201);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(triggerRun).toHaveBeenCalledTimes(1);
  });

  it('times out a hanging probe in Chinese instead of creating a run', async () => {
    const { app, triggerRun } = harness({
      record: serverRecord({
        config: {
          transport: 'streamable_http',
          url: 'https://mcp.example.com/mcp',
          enabled: true,
        },
      }),
      connectHang: true,
      probeOptions: { timeoutMs: 30, cacheTtlMs: 10_000 },
    });
    const response = await app.request(runRequest());
    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      code?: string;
      details?: { items?: Array<{ message?: string }> };
    };
    expect(body.code).toBe('mcp_preflight_failed');
    expect(body.details?.items?.[0]?.message).toContain('连接超时，请检查网络或服务器状态');
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('caches the probe briefly by server version and re-probes after the TTL expires', async () => {
    const nowRef = { value: 1_000_000 };
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), {
      code: 'ECONNREFUSED',
    });
    const probeOptions = { timeoutMs: 50, cacheTtlMs: 1_000, now: () => nowRef.value };
    const { app, triggerRun, connect, state } = harness({
      record: serverRecord({
        config: {
          transport: 'streamable_http',
          url: 'https://mcp.example.com/mcp',
          enabled: true,
        },
      }),
      connectError: refused,
      probeOptions,
    });

    expect((await app.request(runRequest())).status).toBe(409);
    expect(connect).toHaveBeenCalledTimes(1);
    // Within the TTL the cached failure still blocks and does not re-dial.
    expect((await app.request(runRequest())).status).toBe(409);
    expect(connect).toHaveBeenCalledTimes(1);

    // Once the TTL expires the next check MUST probe for real — still unreachable ⇒ still blocked.
    nowRef.value += 1_001;
    expect((await app.request(runRequest())).status).toBe(409);
    expect(connect).toHaveBeenCalledTimes(2);

    // After another expiry a now-reachable server passes (never stuck on a stale failure).
    nowRef.value += 1_001;
    state.connectError = undefined;
    expect((await app.request(runRequest())).status).toBe(201);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(triggerRun).toHaveBeenCalledTimes(1);
  });

  it('passes for a vault-backed env credential slot (no false 409)', async () => {
    const { app, triggerRun } = harness({
      record: serverRecord({
        config: { transport: 'stdio', command: 'npx', enabled: true },
        credentialRefs: [{ slot: 'env:NOTION_TOKEN', kind: 'vault', vaultId: 'mcp.vault-1' }],
      }),
      envMetas: [],
      vaultRows: { 'mcp.vault-1': true },
    });
    const response = await app.request(runRequest());
    expect(response.status).toBe(201);
    expect(triggerRun).toHaveBeenCalledTimes(1);
  });

  it('still blocks an env-backed credential slot whose key is missing', async () => {
    const { app, triggerRun } = harness({
      record: serverRecord({
        config: { transport: 'stdio', command: 'npx', enabled: true },
        credentialRefs: [{ slot: 'env:MISSING_TOKEN', kind: 'env' }],
      }),
      envMetas: [{ key: 'MISSING_TOKEN', filled: false }],
    });
    const response = await app.request(runRequest());
    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      code?: string;
      details?: { items?: Array<{ message?: string }> };
    };
    expect(body.code).toBe('mcp_preflight_failed');
    expect(body.details?.items?.[0]?.message).toContain('MISSING_TOKEN');
    expect(triggerRun).not.toHaveBeenCalled();
  });

  it('judges an aliased stdio env slot by its SOURCE key readiness', async () => {
    const aliasRecord = serverRecord({
      config: { transport: 'stdio', command: 'npx', enabled: true },
      credentialRefs: [{ slot: 'env:GITHUB_TOKEN', kind: 'env', envKey: 'GITHUB_PAT' }],
    });
    // Target key filled but source key missing ⇒ still blocks and names the source key.
    const missing = harness({
      record: aliasRecord,
      envMetas: [{ key: 'GITHUB_TOKEN', filled: true }],
      probeOptions: { timeoutMs: 50, cacheTtlMs: 10_000 },
    });
    const blocked = await missing.app.request(runRequest());
    expect(blocked.status).toBe(409);
    const blockedBody = (await blocked.json()) as {
      code?: string;
      details?: { items?: Array<{ message?: string }> };
    };
    expect(blockedBody.code).toBe('mcp_preflight_failed');
    expect(blockedBody.details?.items?.[0]?.message).toContain('GITHUB_PAT');
    expect(missing.triggerRun).not.toHaveBeenCalled();

    // Source key filled ⇒ readiness passes and the run starts.
    const ready = harness({
      record: aliasRecord,
      envMetas: [{ key: 'GITHUB_PAT', filled: true }],
      probeOptions: { timeoutMs: 50, cacheTtlMs: 10_000 },
    });
    const passed = await ready.app.request(runRequest());
    expect(passed.status).toBe(201);
    expect(ready.triggerRun).toHaveBeenCalledTimes(1);
  });

  it('judges header credential slots by vault readiness and keeps blocking unready OAuth', async () => {
    const header = harness({
      record: serverRecord({
        config: {
          transport: 'streamable_http',
          url: 'https://mcp.example.com/mcp',
          headersRefs: { Authorization: { kind: 'vault', vaultId: 'mcp.hdr' } },
          enabled: true,
        },
        credentialRefs: [{ slot: 'header:Authorization', kind: 'vault', vaultId: 'mcp.hdr' }],
      }),
      vaultRows: { 'mcp.hdr': false },
    });
    const headerResponse = await header.app.request(runRequest());
    expect(headerResponse.status).toBe(409);
    const headerBody = (await headerResponse.json()) as {
      code?: string;
      details?: { items?: Array<{ message?: string }> };
    };
    expect(headerBody.code).toBe('mcp_preflight_failed');
    expect(headerBody.details?.items?.[0]?.message).toContain('Authorization');
    expect(header.triggerRun).not.toHaveBeenCalled();

    const oauth = harness({
      record: serverRecord({
        config: {
          transport: 'streamable_http',
          url: 'https://mcp.example.com/mcp',
          oauthConnectionId: 'conn-1',
          enabled: true,
        },
        credentialRefs: [{ slot: 'oauth:access', kind: 'vault', vaultId: 'mcp.oauth' }],
      }),
      vaultRows: { 'mcp.oauth': true },
      oauthStatus: 'needs-auth',
    });
    const oauthResponse = await oauth.app.request(runRequest());
    expect(oauthResponse.status).toBe(409);
    const oauthBody = (await oauthResponse.json()) as {
      code?: string;
      details?: { items?: Array<{ title?: string }> };
    };
    expect(oauthBody.code).toBe('mcp_preflight_failed');
    expect(oauthBody.details?.items?.[0]?.title).toContain('授权');
    expect(oauth.triggerRun).not.toHaveBeenCalled();
  });
});
