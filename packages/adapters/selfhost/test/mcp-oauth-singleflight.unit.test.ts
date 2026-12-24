import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  McpOAuthConnection,
  McpOAuthStatus,
  McpOAuthStorePort,
  McpServerRecord,
  PutSecretParams,
  SecretRef,
  SecretVaultDescription,
  SecretVaultPort,
} from '@secondloop/core';
import { createMcpOAuthClient } from '../src/index.js';

/** Issue #93: concurrent authorization resolutions for one expired server share one refresh. */

class MemoryVault implements SecretVaultPort {
  readonly values = new Map<string, string>();

  private key(workspaceId: string, vaultId: string): string {
    return `${workspaceId}\u0000${vaultId}`;
  }

  async put(params: PutSecretParams): Promise<SecretRef> {
    this.values.set(this.key(params.workspaceId, params.vaultId), params.value);
    return { vaultId: params.vaultId, version: 1, filled: true };
  }

  async get(workspaceId: string, vaultId: string): Promise<string | null> {
    return this.values.get(this.key(workspaceId, vaultId)) ?? null;
  }

  async describe(workspaceId: string, vaultId: string): Promise<SecretVaultDescription | null> {
    const value = this.values.get(this.key(workspaceId, vaultId));
    return value === undefined ? null : { vaultId, version: 1, filled: true };
  }

  async delete(workspaceId: string, vaultId: string): Promise<void> {
    this.values.delete(this.key(workspaceId, vaultId));
  }
}

class MemoryOAuthStore implements McpOAuthStorePort {
  connection: McpOAuthConnection;
  saves = 0;
  statuses: McpOAuthStatus[] = [];

  constructor(connection: McpOAuthConnection) {
    this.connection = connection;
  }

  async describe(workspaceId: string, connectionId: string): Promise<McpOAuthConnection | null> {
    return this.connection.workspaceId === workspaceId &&
      this.connection.connectionId === connectionId
      ? this.connection
      : null;
  }

  async save(connection: McpOAuthConnection): Promise<void> {
    this.saves += 1;
    this.connection = connection;
  }

  async markStatus(
    _workspaceId: string,
    _connectionId: string,
    status: McpOAuthStatus,
  ): Promise<void> {
    this.statuses.push(status);
    this.connection = { ...this.connection, status };
  }

  async remove(): Promise<void> {
    // not used
  }
}

const WORKSPACE_ID = 'ws-1';
const SERVER_ID = 'srv-1';
const CONNECTION_ID = 'oauth-1';
const TOKEN_VAULT_ID = 'mcp.token-1';
const TOKEN_ENDPOINT = 'http://127.0.0.1:4321/token';

function serverRecord(): McpServerRecord {
  return {
    id: SERVER_ID,
    workspaceId: WORKSPACE_ID,
    scope: 'workspace',
    name: '远程 MCP',
    enabled: true,
    version: 1,
    credentialRefs: [],
    config: {
      transport: 'streamable_http',
      url: 'https://mcp.example.com/mcp',
      oauthConnectionId: CONNECTION_ID,
      enabled: true,
    },
  };
}

function bundleFor(expiresAtMs: number): string {
  return JSON.stringify({
    access_token: 'access-old',
    refresh_token: 'refresh-old',
    token_type: 'Bearer',
    expires_at: expiresAtMs,
    token_endpoint: TOKEN_ENDPOINT,
    client_id: 'client-1',
  });
}

describe('MCP OAuth single-flight refresh (Issue #93)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shares one refresh across concurrent calls for the same (workspace, server)', async () => {
    let nowMs = 1_800_000_000_000;
    const vault = new MemoryVault();
    await vault.put({ workspaceId: WORKSPACE_ID, vaultId: TOKEN_VAULT_ID, value: bundleFor(nowMs - 5_000) });
    const store = new MemoryOAuthStore({
      connectionId: CONNECTION_ID,
      workspaceId: WORKSPACE_ID,
      serverId: SERVER_ID,
      status: 'authorized',
      tokenVaultId: TOKEN_VAULT_ID,
      expiresAt: new Date(nowMs - 5_000).toISOString(),
    });
    const refreshBodies: URLSearchParams[] = [];
    const fetchSpy = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
      expect(url).toBe(TOKEN_ENDPOINT);
      expect(init?.method).toBe('POST');
      refreshBodies.push(new URLSearchParams(String(init?.body ?? '')));
      // Hold the token endpoint long enough that every concurrent caller queues behind the
      // first in-flight refresh before it resolves.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(
        JSON.stringify({
          access_token: 'access-new',
          refresh_token: 'refresh-new',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const oauth = createMcpOAuthClient({
      vault,
      store,
      fetch: fetchSpy as unknown as typeof fetch,
      now: () => nowMs,
      blockedPorts: [],
    });
    const server = serverRecord();

    const results = await Promise.all(
      Array.from({ length: 6 }, () => oauth.resolveAuthorizationHeader(server)),
    );
    expect(results).toEqual(Array(6).fill('access-new'));
    // One refresh request, one rotated token persisted, one connection save.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(refreshBodies).toHaveLength(1);
    expect(refreshBodies[0]?.get('grant_type')).toBe('refresh_token');
    expect(refreshBodies[0]?.get('refresh_token')).toBe('refresh-old');
    expect(store.saves).toBe(1);
    expect(store.statuses).toEqual([]);
    const savedBundle = JSON.parse((await vault.get(WORKSPACE_ID, TOKEN_VAULT_ID)) ?? '{}') as {
      access_token?: string;
      refresh_token?: string;
    };
    expect(savedBundle.access_token).toBe('access-new');
    expect(savedBundle.refresh_token).toBe('refresh-new');

    // After the refreshed token expires, a later sequential call triggers exactly one new
    // refresh (the in-flight slot was cleared after settlement).
    nowMs += 3_700_000;
    expect(await oauth.resolveAuthorizationHeader(server)).toBe('access-new');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(refreshBodies[1]?.get('refresh_token')).toBe('refresh-new');
  });

  it('fails closed in Chinese needs-auth when the shared refresh fails', async () => {
    const nowMs = 1_800_000_000_000;
    const vault = new MemoryVault();
    await vault.put({ workspaceId: WORKSPACE_ID, vaultId: TOKEN_VAULT_ID, value: bundleFor(nowMs - 5_000) });
    const store = new MemoryOAuthStore({
      connectionId: CONNECTION_ID,
      workspaceId: WORKSPACE_ID,
      serverId: SERVER_ID,
      status: 'authorized',
      tokenVaultId: TOKEN_VAULT_ID,
      expiresAt: new Date(nowMs - 5_000).toISOString(),
    });
    const fetchSpy = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(JSON.stringify({ error: 'invalid_grant' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    });
    const oauth = createMcpOAuthClient({
      vault,
      store,
      fetch: fetchSpy as unknown as typeof fetch,
      now: () => nowMs,
      blockedPorts: [],
    });
    const server = serverRecord();

    const settled = await Promise.allSettled(
      Array.from({ length: 5 }, () => oauth.resolveAuthorizationHeader(server)),
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(store.statuses).toEqual(['needs-auth']);
    for (const outcome of settled) {
      expect(outcome.status).toBe('rejected');
      if (outcome.status !== 'rejected') continue;
      const error = outcome.reason as { statusCode?: number; message?: string };
      expect(error.statusCode).toBe(401);
      expect(error.message).toContain('重新授权');
      expect(error.message).toMatch(/[\u4e00-\u9fff]/u);
    }
    // Once marked needs-auth, every later call fails closed without touching the token endpoint.
    await expect(oauth.resolveAuthorizationHeader(server)).rejects.toSatisfy(
      (error: unknown) =>
        (error as { code?: string }).code === 'mcp_oauth_needs_auth' &&
        (error as { statusCode?: number }).statusCode === 401,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('double-checks store/vault inside refreshTask so a stale-read caller never refreshes twice', async () => {
    const nowMs = 1_800_000_000_000;
    const vault = new MemoryVault();
    await vault.put({
      workspaceId: WORKSPACE_ID,
      vaultId: TOKEN_VAULT_ID,
      value: bundleFor(nowMs - 5_000),
    });
    const store = new MemoryOAuthStore({
      connectionId: CONNECTION_ID,
      workspaceId: WORKSPACE_ID,
      serverId: SERVER_ID,
      status: 'authorized',
      tokenVaultId: TOKEN_VAULT_ID,
      expiresAt: new Date(nowMs - 5_000).toISOString(),
    });

    let getCalls = 0;
    let markSecondRead: () => void = () => undefined;
    const secondReadStarted = new Promise<void>((resolve) => {
      markSecondRead = resolve;
    });
    let releaseSecondRead: () => void = () => undefined;
    const secondReadGate = new Promise<void>((resolve) => {
      releaseSecondRead = resolve;
    });
    const originalGet = vault.get.bind(vault);
    vault.get = async (workspaceId, vaultId) => {
      getCalls += 1;
      const call = getCalls;
      const value = await originalGet(workspaceId, vaultId);
      if (call === 2) {
        markSecondRead();
        await secondReadGate;
      }
      return value;
    };

    const fetchSpy = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(
        JSON.stringify({
          access_token: 'access-new',
          refresh_token: 'refresh-new',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const oauth = createMcpOAuthClient({
      vault,
      store,
      fetch: fetchSpy as unknown as typeof fetch,
      now: () => nowMs,
      blockedPorts: [],
    });
    const server = serverRecord();

    const first = oauth.resolveAuthorizationHeader(server);
    const second = oauth.resolveAuthorizationHeader(server);
    await secondReadStarted;
    expect(await first).toBe('access-new');
    releaseSecondRead();
    expect(await second).toBe('access-new');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(store.saves).toBe(1);
  });
});
