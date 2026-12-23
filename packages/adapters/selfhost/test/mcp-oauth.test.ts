import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { mcpServerCredentials, mcpServers, sharedSecretVault } from '@secondloop/db/schema';
import {
  McpOAuthError,
  createMcpOAuthClient,
  createSelfhostMcpOAuthStore,
  createSelfhostMcpServerStore,
  createSelfhostSecretVault,
  type SelfhostMcpOAuthStore,
  type SelfhostMcpServerStore,
  type SelfhostSecretVault,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

let database: TestDatabase;
let store: SelfhostMcpServerStore;
let oauthStore: SelfhostMcpOAuthStore;
let vault: SelfhostSecretVault;

beforeAll(async () => {
  database = await createTestDatabase();
  store = createSelfhostMcpServerStore({ db: database.db });
  oauthStore = createSelfhostMcpOAuthStore({ db: database.db });
  vault = createSelfhostSecretVault({
    db: database.db,
    rootSecret: `mcp-oauth-root-${randomUUID()}`,
  });
});

afterAll(async () => {
  await database.close();
});

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

describe('MCP OAuth 2.1 — discovery, PKCE/DCR, encrypted token storage, refresh and needs-auth', () => {
  it('runs the full web sign-in, encrypts the token bundle, auto-refreshes and marks needs-auth on failure', async () => {
    const workspaceId = `ws-mcp-oauth-${randomUUID()}`;
    const accessSecret = `access-${randomUUID()}`;
    const refreshSecret = `refresh-${randomUUID()}`;
    const accessSecret2 = `access2-${randomUUID()}`;
    let failRefresh = false;
    let refreshRequests = 0;
    let registrationRequests = 0;
    const tokenRequests: URLSearchParams[] = [];

    const server = createServer(async (req, res) => {
      const origin = `http://${req.headers.host ?? '127.0.0.1'}`;
      const url = new URL(req.url ?? '/', origin);
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        sendJson(res, 200, {
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
        sendJson(res, 200, {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          token_endpoint_auth_methods_supported: ['none'],
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/register') {
        registrationRequests += 1;
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        expect(body['redirect_uris']).toHaveLength(1);
        sendJson(res, 201, { client_id: 'mcp-test-client' });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/token') {
        const params = new URLSearchParams(await readBody(req));
        tokenRequests.push(params);
        if (params.get('grant_type') === 'authorization_code') {
          sendJson(res, 200, {
            access_token: accessSecret,
            refresh_token: refreshSecret,
            token_type: 'Bearer',
            expires_in: 60,
          });
          return;
        }
        if (params.get('grant_type') === 'refresh_token') {
          refreshRequests += 1;
          if (failRefresh) {
            sendJson(res, 400, { error: 'invalid_grant', error_description: 'refresh token expired' });
            return;
          }
          sendJson(res, 200, {
            access_token: accessSecret2,
            refresh_token: `${refreshSecret}-2`,
            token_type: 'Bearer',
            expires_in: 60,
          });
          return;
        }
      }
      sendJson(res, 404, { error: 'not_found' });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    try {
      const serverId = `oauth-srv-${randomUUID().slice(0, 8)}`;
      const created = await store.put(workspaceId, serverId, {
        name: 'OAuth MCP 服务器',
        config: {
          transport: 'streamable_http',
          url: `${baseUrl}/mcp`,
          enabled: true,
        },
      });

      let currentNow = Date.now();
      const oauth = createMcpOAuthClient({
        vault,
        store: oauthStore,
        blockedPorts: [],
        now: () => currentNow,
      });

      const started = await oauth.start({
        workspaceId,
        server: created,
        redirectUri: 'http://127.0.0.1:5174/api/mcp/oauth/callback',
      });
      const authorizationUrl = new URL(started.authorizationUrl);
      expect(authorizationUrl.pathname).toBe('/authorize');
      expect(authorizationUrl.searchParams.get('response_type')).toBe('code');
      expect(authorizationUrl.searchParams.get('client_id')).toBe('mcp-test-client');
      expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authorizationUrl.searchParams.get('code_challenge')).toBeTruthy();
      expect(authorizationUrl.searchParams.get('state')).toBe(started.state);
      expect(registrationRequests).toBe(1);

      await expect(
        oauth.complete({ workspaceId, serverId, code: 'code-1', state: 'wrong-state' }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof McpOAuthError && error.code === 'mcp_oauth_state_invalid',
      );

      const connection = await oauth.complete({
        workspaceId,
        serverId,
        code: 'code-1',
        state: started.state,
      });
      expect(connection).toMatchObject({
        connectionId: started.connectionId,
        workspaceId,
        serverId,
        status: 'authorized',
      });
      expect(connection.tokenVaultId).toMatch(/^mcp\./u);
      expect(connection.expiresAt).toBeDefined();
      // The authorization code + PKCE verifier were exchanged correctly.
      const exchange = tokenRequests[0];
      expect(exchange?.get('grant_type')).toBe('authorization_code');
      expect(exchange?.get('code')).toBe('code-1');
      expect(exchange?.get('code_verifier')).toBeTruthy();
      expect(exchange?.get('redirect_uri')).toBe('http://127.0.0.1:5174/api/mcp/oauth/callback');

      // Replaying the consumed one-time state must fail.
      await expect(
        oauth.complete({ workspaceId, serverId, code: 'code-1', state: started.state }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof McpOAuthError && error.code === 'mcp_oauth_state_invalid',
      );

      // Token text never lands in mcp_servers / mcp_server_credentials / vault ciphertext.
      const rawServer = await database.db
        .select()
        .from(mcpServers)
        .where(eq(mcpServers.id, serverId));
      expect(JSON.stringify(rawServer)).not.toContain(accessSecret);
      expect(JSON.stringify(rawServer)).not.toContain(refreshSecret);
      const credRows = await database.db
        .select()
        .from(mcpServerCredentials)
        .where(eq(mcpServerCredentials.serverId, serverId));
      expect(credRows.find((row) => row.slot === 'oauth:access')).toMatchObject({
        kind: 'vault',
        vaultId: connection.tokenVaultId,
      });
      const vaultRows = await database.db
        .select({ ciphertext: sharedSecretVault.ciphertext })
        .from(sharedSecretVault)
        .where(eq(sharedSecretVault.workspaceId, workspaceId));
      for (const row of vaultRows) {
        expect(row.ciphertext).not.toContain(accessSecret);
        expect(row.ciphertext).not.toContain(refreshSecret);
      }
      const savedBundle = await vault.get(workspaceId, connection.tokenVaultId as string);
      expect(savedBundle).toContain(accessSecret);

      const serverAfter = await store.describe(workspaceId, serverId);
      expect(serverAfter?.config.transport).toBe('streamable_http');
      if (serverAfter?.config.transport !== 'streamable_http') throw new Error('unexpected transport');
      expect(serverAfter.config.oauthConnectionId).toBe(connection.connectionId);
      expect(serverAfter.credentialRefs.some((slot) => slot.slot === 'oauth:access')).toBe(true);

      expect(await oauth.resolveAuthorizationHeader(serverAfter)).toBe(accessSecret);

      // Advance past expiry: the next authorization resolution refreshes automatically.
      currentNow += 120_000;
      expect(await oauth.resolveAuthorizationHeader(serverAfter)).toBe(accessSecret2);
      expect(refreshRequests).toBe(1);
      expect(tokenRequests[1]?.get('refresh_token')).toBe(refreshSecret);
      const refreshedConn = await oauthStore.describe(workspaceId, connection.connectionId);
      expect(refreshedConn?.status).toBe('authorized');
      const refreshedBundle = await vault.get(workspaceId, connection.tokenVaultId as string);
      expect(refreshedBundle).toContain(accessSecret2);

      // A failed refresh marks the connection needs-auth and blocks further use.
      currentNow += 120_000;
      failRefresh = true;
      await expect(oauth.resolveAuthorizationHeader(serverAfter)).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof McpOAuthError &&
          error.statusCode === 401 &&
          error.message.includes('重新授权'),
      );
      expect((await oauthStore.describe(workspaceId, connection.connectionId))?.status).toBe(
        'needs-auth',
      );
      await expect(oauth.resolveAuthorizationHeader(serverAfter)).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof McpOAuthError && error.code === 'mcp_oauth_needs_auth',
      );
      await expect(
        oauth.resolveAuthorizationHeader({
          ...serverAfter,
          config: { ...serverAfter.config, oauthConnectionId: 'missing-connection' },
        }),
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof McpOAuthError && error.code === 'mcp_oauth_needs_auth',
      );

      // Removing the connection clears the config pointer and credential mirror.
      await oauthStore.remove(workspaceId, connection.connectionId);
      const removedConn = await oauthStore.describe(workspaceId, connection.connectionId);
      expect(removedConn).toBeNull();
      const removedServer = await store.describe(workspaceId, serverId);
      if (removedServer?.config.transport !== 'streamable_http') throw new Error('unexpected transport');
      expect(removedServer.config.oauthConnectionId).toBeUndefined();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects OAuth sign-in for a stdio server with a Chinese error', async () => {
    const workspaceId = `ws-mcp-oauth-${randomUUID()}`;
    const stdio = await store.put(workspaceId, `stdio-${randomUUID().slice(0, 8)}`, {
      name: '本地命令',
      config: { transport: 'stdio', command: 'node', enabled: true },
    });
    const oauth = createMcpOAuthClient({ vault, store: oauthStore, blockedPorts: [] });
    await expect(
      oauth.start({
        workspaceId,
        server: stdio,
        redirectUri: 'http://127.0.0.1:5174/api/mcp/oauth/callback',
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof McpOAuthError && error.code === 'mcp_oauth_stdio_unsupported',
    );
  });
});
