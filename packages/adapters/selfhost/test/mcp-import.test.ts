import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { mcpServers, sharedSecretVault } from '@secondloop/db/schema';
import {
  McpValidationError,
  applyMcpServerImport,
  createSelfhostMcpServerStore,
  createSelfhostSecretVault,
  parseMcpImportPreview,
  type SelfhostMcpServerStore,
  type SelfhostSecretVault,
} from '../src/index.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

let database: TestDatabase;
let store: SelfhostMcpServerStore;
let vault: SelfhostSecretVault;

beforeAll(async () => {
  database = await createTestDatabase();
  store = createSelfhostMcpServerStore({ db: database.db });
  vault = createSelfhostSecretVault({ db: database.db, rootSecret: `mcp-import-root-${randomUUID()}` });
});

afterAll(async () => {
  await database.close();
});

describe('MCP JSON import — preview, conflicts and vault conversion', () => {
  it('parses Claude Desktop / Cursor JSON without echoing secret values and flags conflicts', async () => {
    const workspaceId = `ws-mcp-import-${randomUUID()}`;
    const envSecret = `env-secret-${randomUUID()}`;
    const headerSecret = `header-secret-${randomUUID()}`;
    await store.put(workspaceId, `existing-${randomUUID().slice(0, 8)}`, {
      name: 'remote-svc',
      config: { transport: 'streamable_http', url: 'https://existing.example.com/mcp', enabled: true },
    });

    const json = JSON.stringify({
      mcpServers: {
        'github-local': {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: envSecret, SHARED_TOKEN: '{{env:SHARED_TOKEN}}' },
        },
        'remote-svc': {
          url: 'http://127.0.0.1:9876/mcp',
          headers: { Authorization: `Bearer ${headerSecret}`, 'X-Ref': '{{env:REMOTE_REF}}' },
        },
      },
    });
    const existing = await store.list(workspaceId);
    const preview = parseMcpImportPreview(json, existing.map((record) => ({ id: record.id, name: record.name })));
    expect(preview.total).toBe(2);
    expect(preview.conflicts).toBe(1);
    const github = preview.servers.find((server) => server.name === 'github-local');
    expect(github).toMatchObject({
      transport: 'stdio',
      command: 'npx',
      envKeys: ['GITHUB_TOKEN', 'SHARED_TOKEN'],
      headerNames: [],
      hasSensitiveValues: true,
      conflict: false,
    });
    const remote = preview.servers.find((server) => server.name === 'remote-svc');
    expect(remote).toMatchObject({
      transport: 'streamable_http',
      headerNames: ['Authorization', 'X-Ref'],
      hasSensitiveValues: true,
      conflict: true,
    });
    expect(remote?.url).toBe('http://127.0.0.1:9876/mcp');
    const previewText = JSON.stringify(preview);
    expect(previewText).not.toContain(envSecret);
    expect(previewText).not.toContain(headerSecret);
  });

  it('stores literal env/header values only in the encrypted vault and keeps pointers in config', async () => {
    const workspaceId = `ws-mcp-import-${randomUUID()}`;
    const envSecret = `env-secret-${randomUUID()}`;
    const headerSecret = `header-secret-${randomUUID()}`;
    const existingId = `existing-${randomUUID().slice(0, 8)}`;
    await store.put(workspaceId, existingId, {
      name: 'remote-svc',
      config: { transport: 'streamable_http', url: 'https://existing.example.com/mcp', enabled: true },
    });
    const json = {
      mcpServers: {
        'github-local': {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: envSecret, SHARED_TOKEN: '{{env:SHARED_TOKEN}}' },
        },
        'remote-svc': {
          url: 'http://127.0.0.1:9876/mcp',
          headers: { Authorization: `Bearer ${headerSecret}`, 'X-Ref': '{{env:REMOTE_REF}}' },
        },
      },
    };

    // First pass with default conflict strategy skips the same-name server.
    const skippedResult = await applyMcpServerImport({
      workspaceId,
      raw: json,
      store,
      vault,
    });
    expect(skippedResult.imported).toHaveLength(1);
    expect(skippedResult.imported[0]).toMatchObject({
      originalName: 'github-local',
      name: 'github-local',
      action: 'created',
    });
    expect(skippedResult.skipped).toEqual([
      { name: 'remote-svc', reason: '已存在同名 MCP 服务器，已按跳过处理。' },
    ]);

    const created = (await store.list(workspaceId)).find((record) => record.name === 'github-local');
    expect(created).toBeDefined();
    expect(created?.config).toMatchObject({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
    });
    expect(JSON.stringify(created?.config)).not.toContain(envSecret);
    const githubVaultSlot = created?.credentialRefs.find((slot) => slot.slot === 'env:GITHUB_TOKEN');
    const githubEnvSlot = created?.credentialRefs.find((slot) => slot.slot === 'env:SHARED_TOKEN');
    expect(githubVaultSlot).toMatchObject({ kind: 'vault' });
    expect(githubVaultSlot?.vaultId).toMatch(/^mcp\./u);
    expect(await vault.get(workspaceId, githubVaultSlot?.vaultId as string)).toBe(envSecret);
    expect(githubEnvSlot).toMatchObject({ slot: 'env:SHARED_TOKEN', kind: 'env' });
    expect(githubEnvSlot?.vaultId).toBeUndefined();
    expect(JSON.stringify(created)).not.toContain(envSecret);

    // Overwrite stores the remote server with header pointers only.
    const overwriteResult = await applyMcpServerImport({
      workspaceId,
      raw: json,
      store,
      vault,
      selectedNames: ['remote-svc'],
      conflictResolution: 'overwrite',
    });
    expect(overwriteResult.imported).toEqual([
      { serverId: existingId, name: 'remote-svc', originalName: 'remote-svc', action: 'overwritten' },
    ]);
    const overwritten = await store.describe(workspaceId, existingId);
    expect(overwritten?.version).toBe(2);
    const headersRefs =
      overwritten?.config.transport === 'stdio' ? undefined : overwritten?.config.headersRefs;
    expect(headersRefs?.['Authorization']).toMatchObject({ kind: 'vault' });
    expect(headersRefs?.['X-Ref']).toEqual({ kind: 'env', key: 'REMOTE_REF' });
    const authVaultId =
      headersRefs?.['Authorization']?.kind === 'vault'
        ? headersRefs['Authorization'].vaultId
        : undefined;
    expect(authVaultId).toMatch(/^mcp\./u);
    expect(await vault.get(workspaceId, authVaultId as string)).toBe(`Bearer ${headerSecret}`);
    expect(JSON.stringify(overwritten)).not.toContain(headerSecret);

    // Nothing sensitive in the persistence rows or encrypted vault ciphertext.
    const serverRows = await database.db
      .select()
      .from(mcpServers)
      .where(eq(mcpServers.workspaceId, workspaceId));
    const serverText = JSON.stringify(serverRows);
    expect(serverText).not.toContain(envSecret);
    expect(serverText).not.toContain(headerSecret);
    const vaultRows = await database.db
      .select({ ciphertext: sharedSecretVault.ciphertext })
      .from(sharedSecretVault)
      .where(eq(sharedSecretVault.workspaceId, workspaceId));
    for (const row of vaultRows) {
      expect(row.ciphertext).not.toContain(envSecret);
      expect(row.ciphertext).not.toContain(headerSecret);
    }

    // Rename creates a suffixed sibling without touching the existing remote server.
    const renameResult = await applyMcpServerImport({
      workspaceId,
      raw: json,
      store,
      vault,
      selectedNames: ['remote-svc'],
      conflictResolution: 'rename',
    });
    expect(renameResult.imported).toHaveLength(1);
    expect(renameResult.imported[0]).toMatchObject({
      name: 'remote-svc-2',
      originalName: 'remote-svc',
      action: 'renamed',
    });
    expect(await store.describe(workspaceId, existingId)).not.toBeNull();
  });

  it('imports a differently-named env placeholder as an alias env binding (no vault, no config secret)', async () => {
    const workspaceId = `ws-mcp-import-alias-${randomUUID()}`;
    const result = await applyMcpServerImport({
      workspaceId,
      raw: {
        mcpServers: {
          'github-alias': {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: { GITHUB_TOKEN: '{{env:GITHUB_PAT}}', PLAIN: '{{env:PLAIN}}' },
          },
        },
      },
      store,
      vault,
    });
    expect(result.imported).toHaveLength(1);
    const created = (await store.list(workspaceId)).find((record) => record.name === 'github-alias');
    expect(created).toBeDefined();
    const tokenSlot = created?.credentialRefs.find((slot) => slot.slot === 'env:GITHUB_TOKEN');
    const plainSlot = created?.credentialRefs.find((slot) => slot.slot === 'env:PLAIN');
    expect(tokenSlot).toMatchObject({ slot: 'env:GITHUB_TOKEN', kind: 'env', envKey: 'GITHUB_PAT' });
    expect(tokenSlot?.vaultId).toBeUndefined();
    expect(plainSlot).toMatchObject({ slot: 'env:PLAIN', kind: 'env' });
    expect(plainSlot?.envKey).toBeUndefined();
    expect(JSON.stringify(created?.config)).not.toContain('GITHUB_PAT');
  });

  it('rejects malformed JSON and invalid structures with Chinese validation errors', () => {
    expect(() => parseMcpImportPreview('{not json')).toThrowError(McpValidationError);
    expect(() => parseMcpImportPreview('{"mcpServers": {}}')).toThrowError(McpValidationError);
    expect(() => parseMcpImportPreview({ mcpServers: { x: {} } })).toThrowError(McpValidationError);
    expect(() =>
      parseMcpImportPreview({
        mcpServers: { x: { url: 'http://plain.example.com/mcp' } },
      }),
    ).toThrowError(McpValidationError);
  });
});
