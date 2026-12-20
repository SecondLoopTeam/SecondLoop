import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSelfhostAuditStore, type SelfhostAuditStore } from '../src/audit-store.js';
import {
  EnvironmentVersionConflictError,
  createSelfhostEnvironmentStore,
  type SelfhostEnvironmentStore,
} from '../src/environment-store.js';
import { createSelfhostSecretVault, type SelfhostSecretVault } from '../src/secret-vault.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';
import { workbenchDrafts, workflows } from '@secondloop/db/schema';

let database: TestDatabase;
let vault: SelfhostSecretVault;
let audit: SelfhostAuditStore;

beforeAll(async () => {
  database = await createTestDatabase();
  vault = createSelfhostSecretVault({ db: database.db, rootSecret: 'env-test-root' });
  audit = createSelfhostAuditStore({ db: database.db });
});

afterAll(async () => {
  await database.close();
});

function storeFor(workspaceId: string, actorId = 'operator'): SelfhostEnvironmentStore {
  return createSelfhostEnvironmentStore({
    db: database.db,
    workspaceId,
    ownerActorId: actorId,
    vault,
    audit,
  });
}

describe('selfhost environment store — plain values, history, CAS and rollback', () => {
  it('returns plainValue in list/describe, records history, and rolls back', async () => {
    const workspaceId = `ws-env-${randomUUID()}`;
    const store = storeFor(workspaceId);
    const key = 'FEISHU_GROUP_NAME';

    const created = await store.put({
      key,
      kind: 'plain',
      value: '初版',
      description: '飞书群名',
      source: { type: 'user', actorId: 'operator' },
    });
    expect(created.plainValue).toBe('初版');
    expect(created.version).toBe(1);
    expect(created.status).toBe('ready');
    expect(created.referencedWorkflows).toEqual([]);

    const updated = await store.put({
      key,
      kind: 'plain',
      value: '活动版',
      expectedVersion: 1,
      source: { type: 'agent', actorId: 'builder', workflowId: 'wf-1' },
    });
    expect(updated.version).toBe(2);
    expect(updated.updatedBy).toEqual({ type: 'agent', actorId: 'builder', workflowId: 'wf-1' });

    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]?.plainValue).toBe('活动版');

    const described = await store.describe(key);
    expect(described?.plainValue).toBe('活动版');

    await expect(
      store.put({
        key,
        kind: 'plain',
        value: '并发覆盖',
        expectedVersion: 1,
        source: { type: 'user', actorId: 'operator' },
      }),
    ).rejects.toBeInstanceOf(EnvironmentVersionConflictError);

    const rolled = await store.rollback(key, 1, { type: 'user', actorId: 'operator' });
    expect(rolled.plainValue).toBe('初版');
    expect(rolled.version).toBe(3);

    const history = await store.history(key);
    expect(history.map((entry) => entry.change)).toEqual(['rolled_back', 'updated', 'created']);
    expect(history[0]?.beforeValue).toBe('活动版');
    expect(history[0]?.afterValue).toBe('初版');
    expect(history[1]?.afterValue).toBe('活动版');

    const actions = await audit.list({ workspaceId, targetKey: key });
    expect(actions.map((event) => event.action)).toContain('env.rollback');
  });
});

describe('selfhost environment store — secret zero-leak, reveal and audit', () => {
  it('stores only a vault pointer, never leaks in list/describe/history, and audits reveal', async () => {
    const workspaceId = `ws-secret-${randomUUID()}`;
    const store = storeFor(workspaceId);
    const key = 'FEISHU_WEBHOOK_SECRET';
    const secretValue = `secret-token-${randomUUID()}`;

    const created = await store.put({
      key,
      kind: 'secret',
      value: secretValue,
      source: { type: 'user', actorId: 'operator' },
    });
    expect(created.kind).toBe('secret');
    expect(created.filled).toBe(true);
    expect(created.plainValue).toBeUndefined();
    expect(JSON.stringify(created)).not.toContain(secretValue);

    const list = await store.list();
    expect(JSON.stringify(list)).not.toContain(secretValue);
    const described = await store.describe(key);
    expect(JSON.stringify(described)).not.toContain(secretValue);

    const raw = await database.sql`
      select plain_value, vault_id from workspace_environment_variables
      where workspace_id = ${workspaceId} and key = ${key}
    `;
    expect(raw[0]?.['plain_value']).toBeNull();
    const vaultId = String(raw[0]?.['vault_id']);
    expect(vaultId).toMatch(/^env\./u);

    const vaultRow = await database.sql`
      select ciphertext from shared_secret_vault
      where workspace_id = ${workspaceId} and vault_id = ${vaultId}
    `;
    expect(String(vaultRow[0]?.['ciphertext'])).not.toContain(secretValue);

    // Trusted control-plane resolution decrypts only the requested key.
    const resolved = await store.resolveForRun([key], {
      runId: 'run-1',
      workspaceId,
      actorId: 'operator',
    });
    expect(resolved).toEqual([{ key, kind: 'secret', value: secretValue }]);

    // User reveal succeeds and records env.reveal; agent reveal is a 403 with audit.
    const revealed = await store.revealSecretForUser(key, {
      workspaceId,
      actorId: 'operator',
      role: 'user',
    });
    expect(revealed).toEqual({ key, value: secretValue });

    await expect(
      store.revealSecretForUser(key, { workspaceId, actorId: 'agent-1', role: 'agent' }),
    ).rejects.toMatchObject({ statusCode: 403 });

    const revealEvents = (await audit.list({ workspaceId, targetKey: key })).filter(
      (event) => event.action === 'env.reveal',
    );
    expect(revealEvents.some((event) => event.actorType === 'user')).toBe(true);
    expect(revealEvents.some((event) => event.actorType === 'agent')).toBe(true);
    expect(JSON.stringify(revealEvents)).not.toContain(secretValue);

    // Secret history records the action only; before/after are always absent.
    await store.put({
      key,
      kind: 'secret',
      value: `${secretValue}-rotated`,
      expectedVersion: 1,
      source: { type: 'user', actorId: 'operator' },
    });
    const history = await store.history(key);
    expect(history.length).toBe(2);
    for (const entry of history) {
      expect(entry.beforeValue).toBeUndefined();
      expect(entry.afterValue).toBeUndefined();
    }
    expect(JSON.stringify(history)).not.toContain(secretValue);
    const rawHistory = await database.sql`
      select before_value, after_value from environment_variable_history where key = ${key}
    `;
    for (const row of rawHistory) {
      expect(row['before_value']).toBeNull();
      expect(row['after_value']).toBeNull();
    }
  });

  it('deletes the vault entry when a secret variable is removed', async () => {
    const workspaceId = `ws-remove-${randomUUID()}`;
    const store = storeFor(workspaceId);
    const key = 'DELETE_ME_SECRET';
    const secretValue = `remove-secret-${randomUUID()}`;
    await store.put({
      key,
      kind: 'secret',
      value: secretValue,
      source: { type: 'user', actorId: 'operator' },
    });
    const before = await database.sql`
      select vault_id from workspace_environment_variables
      where workspace_id = ${workspaceId} and key = ${key}
    `;
    const vaultId = String(before[0]?.['vault_id']);
    await store.remove(key, { source: { type: 'user', actorId: 'operator' } });
    expect(await store.describe(key)).toBeNull();
    expect(await vault.get(workspaceId, vaultId)).toBeNull();
    // The removal action is recorded in history (secret before/after stay null).
    const historyRows = await database.sql`
      select before_value, after_value from environment_variable_history where key = ${key}
    `;
    expect(historyRows.length).toBeGreaterThanOrEqual(2);
    for (const row of historyRows) {
      expect(row['before_value']).toBeNull();
      expect(row['after_value']).toBeNull();
    }
  });
});

describe('selfhost environment store — referencedWorkflows', () => {
  it('finds drafts referencing a key from params, secretRefs, assets or node envBindings', async () => {
    const workspaceId = `ws-ref-${randomUUID()}`;
    const store = storeFor(workspaceId);
    const key = 'SHARED_BRAND_NAME';
    await store.put({
      key,
      kind: 'plain',
      value: '默认品牌',
      source: { type: 'user', actorId: 'operator' },
    });

    const graphWithBinding = {
      graphId: 'wf-node',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'step-1',
          nodeType: 'step',
          label: '写入',
          kind: 'light',
          executionTier: 'fast',
          inputs: [],
          outputs: [],
          config: { envBindings: { [key]: { kind: 'plain', ref: key } } },
        },
      ],
      edges: [],
    };
    const graphNoBinding = {
      graphId: 'wf-other',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [],
      edges: [],
    };

    await database.db.insert(workflows).values([
      { workspaceId, graphId: 'wf-params', name: '参数引用工作流' },
      { workspaceId, graphId: 'wf-secret', name: '敏感引用工作流' },
      { workspaceId, graphId: 'wf-asset', name: '素材引用工作流' },
      { workspaceId, graphId: 'wf-node', name: '节点绑定工作流' },
      { workspaceId, graphId: 'wf-other', name: '无关工作流' },
    ]);
    await database.db.insert(workbenchDrafts).values([
      {
        workspaceId,
        graphId: 'wf-params',
        graph: graphNoBinding,
        blackboard: { version: 2, contentHash: '', entries: {}, assetUris: {}, params: [{ key }] },
        positions: {},
        revision: 1,
        undoSeq: 0,
      },
      {
        workspaceId,
        graphId: 'wf-secret',
        graph: graphNoBinding,
        blackboard: {
          version: 2,
          contentHash: '',
          entries: {},
          assetUris: {},
          secretRefs: { [key]: { vaultId: 'v1', version: 1, filled: true } },
        },
        positions: {},
        revision: 1,
        undoSeq: 0,
      },
      {
        workspaceId,
        graphId: 'wf-asset',
        graph: graphNoBinding,
        blackboard: {
          version: 2,
          contentHash: '',
          entries: {},
          assetUris: {},
          assets: [{ slotId: key, name: key, uploaded: false }],
        },
        positions: {},
        revision: 1,
        undoSeq: 0,
      },
      {
        workspaceId,
        graphId: 'wf-node',
        graph: graphWithBinding,
        blackboard: { version: 2, contentHash: '', entries: {}, assetUris: {} },
        positions: {},
        revision: 1,
        undoSeq: 0,
      },
      {
        workspaceId,
        graphId: 'wf-other',
        graph: graphNoBinding,
        blackboard: { version: 2, contentHash: '', entries: {}, assetUris: {} },
        positions: {},
        revision: 1,
        undoSeq: 0,
      },
    ]);

    const described = await store.describe(key);
    expect(described?.referencedWorkflows?.map((wf) => wf.name).sort()).toEqual([
      '参数引用工作流',
      '敏感引用工作流',
      '素材引用工作流',
      '节点绑定工作流',
    ]);
  });
});

describe('selfhost environment store — tenant isolation (P1-2)', () => {
  it('scopes a deleted-variable history to its own workspace (no cross-tenant leak)', async () => {
    const key = 'SHARED_HISTORY_KEY';
    const wsA = `ws-iso-a-${randomUUID()}`;
    const wsB = `ws-iso-b-${randomUUID()}`;
    const storeA = storeFor(wsA);
    const storeB = storeFor(wsB);
    await storeA.put({ key, kind: 'plain', value: 'a-value', source: { type: 'user', actorId: 'op-a' } });
    await storeB.put({ key, kind: 'plain', value: 'b-value', source: { type: 'user', actorId: 'op-b' } });
    // Delete A's row so `history()` takes the append-only fallback path.
    await storeA.remove(key, { source: { type: 'user', actorId: 'op-a' } });

    const historyA = await storeA.history(key);
    expect(historyA.length).toBeGreaterThanOrEqual(2);
    const serialized = JSON.stringify(historyA);
    expect(serialized).not.toContain('b-value');
    expect(serialized).not.toContain('op-b');
  });

  it('rejects a reveal whose actor context is a different workspace', async () => {
    const workspaceId = `ws-reveal-iso-${randomUUID()}`;
    const store = storeFor(workspaceId);
    const key = 'CROSS_TENANT_SECRET';
    await store.put({
      key,
      kind: 'secret',
      value: `secret-${randomUUID()}`,
      source: { type: 'user', actorId: 'operator' },
    });
    await expect(
      store.revealSecretForUser(key, {
        workspaceId: `other-${randomUUID()}`,
        actorId: 'operator',
        role: 'user',
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('selfhost environment store — secret put atomicity (P1-4)', () => {
  it('a stale secret write cannot overwrite the committed ciphertext and drops the new vault row', async () => {
    const workspaceId = `ws-secret-cas-${randomUUID()}`;
    const store = storeFor(workspaceId);
    const key = 'CAS_SECRET';

    const created = await store.put({
      key,
      kind: 'secret',
      value: 'v1-value',
      source: { type: 'user', actorId: 'operator' },
    });
    expect(created.version).toBe(1);
    const beforeRow = await database.sql`
      select vault_id from workspace_environment_variables
      where workspace_id = ${workspaceId} and key = ${key}
    `;
    const firstVaultId = String(beforeRow[0]?.['vault_id']);

    // A successful update rotates to a brand-new vaultId and deletes the old one.
    const updated = await store.put({
      key,
      kind: 'secret',
      value: 'v2-value',
      expectedVersion: 1,
      source: { type: 'user', actorId: 'operator' },
    });
    expect(updated.version).toBe(2);
    const afterRow = await database.sql`
      select vault_id from workspace_environment_variables
      where workspace_id = ${workspaceId} and key = ${key}
    `;
    const secondVaultId = String(afterRow[0]?.['vault_id']);
    expect(secondVaultId).not.toBe(firstVaultId);
    expect(await vault.get(workspaceId, firstVaultId)).toBeNull();

    // A stale write (expectedVersion still 1) must conflict and NOT clobber the v2 ciphertext.
    await expect(
      store.put({
        key,
        kind: 'secret',
        value: 'stale-value',
        expectedVersion: 1,
        source: { type: 'user', actorId: 'operator' },
      }),
    ).rejects.toBeInstanceOf(EnvironmentVersionConflictError);

    const resolved = await store.resolveForRun([key], {
      runId: 'run-cas',
      workspaceId,
      actorId: 'operator',
    });
    expect(resolved).toEqual([{ key, kind: 'secret', value: 'v2-value' }]);
    // The stale attempt's fresh vault row was rolled back, so only the committed v2 pointer remains.
    const vaultRows = await database.sql`
      select vault_id from shared_secret_vault
      where workspace_id = ${workspaceId}
    `;
    const ids = vaultRows.map((row) => String(row['vault_id']));
    expect(ids).toContain(secondVaultId);
    expect(ids).not.toContain(firstVaultId);
    expect(ids.filter((id) => id.startsWith('env.'))).toHaveLength(1);
  });
});
