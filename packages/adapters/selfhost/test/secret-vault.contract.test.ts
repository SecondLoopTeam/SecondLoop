import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeSecretVaultPortContract } from '@secondloop/adapter-tests';
import {
  createSelfhostSecretVault,
  type SelfhostSecretVault,
} from '../src/secret-vault.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

/**
 * The self-hosted vault's contract plus its at-rest guarantee.
 *
 * The port's CAS is a single conditional statement and its encryption invariants are checked
 * against the bytes actually persisted, so this suite runs against real Postgres (migration
 * 0009) rather than a fake driver.
 */

let database: TestDatabase;
let vault: SelfhostSecretVault;

beforeAll(async () => {
  database = await createTestDatabase();
  vault = createSelfhostSecretVault({
    db: database.db,
    rootSecret: 'shared-secret-test-root-0123456789abcdef',
  });
});

afterAll(async () => {
  await database.close();
});

describeSecretVaultPortContract('selfhost drizzle + AES-256-GCM', () => vault);

describe('selfhost vault encrypts at rest', () => {
  it('persists ciphertext, never the plaintext, and never a plaintext in describe', async () => {
    const workspaceId = `ws-${randomUUID()}`;
    const vaultId = `vault-${randomUUID()}`;
    const plaintext = `super-secret-${randomUUID()}`;

    await vault.put({ workspaceId, vaultId, value: plaintext });

    const rows = await database.sql`
      select ciphertext from shared_secret_vault
      where workspace_id = ${workspaceId} and vault_id = ${vaultId}
      limit 1
    `;
    const ciphertext = rows[0]?.['ciphertext'];
    expect(typeof ciphertext).toBe('string');
    // The row is the v1 AES-256-GCM envelope, and the plaintext is nowhere in it.
    expect(ciphertext as string).toMatch(/^v1:/);
    expect(ciphertext as string).not.toContain(plaintext);

    // Metadata read stays plaintext-free.
    const description = await vault.describe(workspaceId, vaultId);
    expect(JSON.stringify(description)).not.toContain(plaintext);

    // And the trusted read path round-trips the real value.
    await expect(vault.get(workspaceId, vaultId)).resolves.toBe(plaintext);
  });

  it('binds ciphertext to the tenant via AAD (cross-tenant copy fails to decrypt)', async () => {
    const workspaceA = `ws-${randomUUID()}`;
    const workspaceB = `ws-${randomUUID()}`;
    const vaultId = `vault-${randomUUID()}`;
    await vault.put({ workspaceId: workspaceA, vaultId, value: 'only-in-a' });

    // Copy A's ciphertext onto a row that claims workspace B; the AAD/AES-GCM tag must reject.
    const rows = await database.sql`
      select ciphertext from shared_secret_vault
      where workspace_id = ${workspaceA} and vault_id = ${vaultId}
      limit 1
    `;
    const ciphertext = rows[0]?.['ciphertext'] as string;
    await database.sql`
      insert into shared_secret_vault (workspace_id, vault_id, key, ciphertext, version)
      values (${workspaceB}, ${vaultId}, ${vaultId}, ${ciphertext}, 1)
    `;

    await expect(vault.get(workspaceB, vaultId)).rejects.toThrow();
    // The legitimate tenant still decrypts its own row.
    await expect(vault.get(workspaceA, vaultId)).resolves.toBe('only-in-a');
  });
});
