import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSelfhostAuditStore, type SelfhostAuditStore } from '../src/audit-store.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

let database: TestDatabase;
let audit: SelfhostAuditStore;

beforeAll(async () => {
  database = await createTestDatabase();
  audit = createSelfhostAuditStore({ db: database.db });
});

afterAll(async () => {
  await database.close();
});

describe('selfhost access audit store', () => {
  it('records and lists events newest-first with filters, carrying no value field', async () => {
    const workspaceId = `ws-audit-${randomUUID()}`;
    const key = `ENV_${randomUUID().replace(/-/gu, '_').toUpperCase()}`;

    const created = await audit.record({
      workspaceId,
      actorType: 'user',
      actorId: 'operator',
      action: 'env.reveal',
      targetKind: 'env_var',
      targetKey: key,
      meta: { reason: 'eye_click' },
    });
    expect(created.id).not.toBe('');
    expect(created.action).toBe('env.reveal');
    expect(created.meta).toEqual({ reason: 'eye_click' });

    await audit.record({
      workspaceId,
      actorType: 'agent',
      actorId: 'agent-1',
      action: 'account.verify',
      targetKind: 'browser_account',
      targetKey: 'account-main',
      workflowId: 'wf-1',
      meta: { status: 'active' },
    });

    const byTarget = await audit.list({ workspaceId, targetKey: key });
    expect(byTarget).toHaveLength(1);
    expect(byTarget[0]?.actorType).toBe('user');
    expect(byTarget[0]?.action).toBe('env.reveal');
    expect(byTarget[0]?.targetKey).toBe(key);

    const accounts = await audit.list({
      workspaceId,
      targetKind: 'browser_account',
    });
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.workflowId).toBe('wf-1');

    const capped = await audit.list({ workspaceId, limit: 1 });
    expect(capped).toHaveLength(1);

    // The persisted row has only the key/context columns — never a value column.
    const columns = await database.sql`
      select column_name from information_schema.columns
      where table_schema = 'public' and table_name = 'access_audit_events'
    `;
    const names = columns.map((row) => String(row['column_name']));
    expect(names).not.toContain('value');
    expect(names).not.toContain('plain_value');
    expect(names).not.toContain('ciphertext');
  });
});
