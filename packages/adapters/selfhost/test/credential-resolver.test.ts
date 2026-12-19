import { describe, expect, it } from 'vitest';
import { createCredentialResolver } from '../src/credentials.js';
import { encryptSecret } from '../src/credential-crypto.js';

/**
 * A vision verdict must survive an unrelated re-save and be invalidated the moment the
 * effective configuration actually changes (Issue #25 Cap1).
 *
 * The subtle case is the key: `save` treats an omitted key as "keep the stored ciphertext",
 * so its change-detection cannot just look at whether `apiKey` was provided — it has to
 * compare the *decrypted* key, or retyping the same key would wrongly wipe a good verdict.
 */

const ROOT = 'root-secret';
const SECRET = 'signing-secret';

interface Row {
  workspaceId: string;
  provider: string;
  protocol: string;
  baseUrl: string;
  apiKeyCiphertext: string;
  defaultModel: string;
  inheritAgent: boolean;
  supportsVision: string;
  advancedParamsJson: Record<string, unknown>;
  updatedAt: Date;
}

function fakeDb(rows: Row[]) {
  const inserted: Array<Record<string, unknown>> = [];
  const updated: Array<Record<string, unknown>> = [];
  const chain: Record<string, unknown> = {
    from: () => chain,
    where: () => chain,
    limit: async () => rows,
    orderBy: () => chain,
    then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
  };
  const db = {
    select: () => chain,
    insert: () => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoUpdate: async () => {
          inserted.push(values);
        },
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          updated.push(values);
          for (const row of rows) Object.assign(row, values);
        },
      }),
    }),
  };
  return { db: db as never, inserted, updated };
}

function row(over: Partial<Row>): Row {
  return {
    workspaceId: 'ws',
    provider: 'agent',
    protocol: 'openai',
    baseUrl: 'https://api.example/v1',
    apiKeyCiphertext: encryptSecret(ROOT, 'sk-existing'),
    defaultModel: 'gpt-4.1',
    inheritAgent: false,
    supportsVision: 'true',
    advancedParamsJson: {},
    updatedAt: new Date(),
    ...over,
  };
}

function resolver(rows: Row[]) {
  const { db, inserted, updated } = fakeDb(rows);
  return {
    resolver: createCredentialResolver({
      db,
      workspaceId: 'ws',
      signingSecret: ROOT,
      env: { baseUrl: '', apiKey: '', model: '', imageModel: '' },
    }),
    inserted,
    updated,
  };
}

const base = {
  role: 'agent' as const,
  protocol: 'openai' as const,
  baseUrl: 'https://api.example/v1',
  defaultModel: 'gpt-4.1',
};

describe('credential resolver — vision verdict invalidation (Issue #25 Cap1)', () => {
  it('preserves the verdict when nothing changed and the key is retyped identically', async () => {
    const { resolver: r, inserted } = resolver([row({})]);
    const result = await r.save({ ...base, apiKey: 'sk-existing' });

    expect(result.configChanged).toBe(false);
    expect(inserted.at(-1)?.['supportsVision']).toBe('true');
  });

  it('preserves the verdict when the key is omitted and the config is unchanged', async () => {
    const { resolver: r, inserted } = resolver([row({})]);
    const result = await r.save({ ...base });

    expect(result.configChanged).toBe(false);
    expect(inserted.at(-1)?.['supportsVision']).toBe('true');
  });

  it('resets the verdict to unknown when the model name changes', async () => {
    const { resolver: r, inserted } = resolver([row({})]);
    const result = await r.save({ ...base, defaultModel: 'gpt-4.1-mini' });

    expect(result.configChanged).toBe(true);
    expect(inserted.at(-1)?.['supportsVision']).toBe('unknown');
  });

  it('resets the verdict to unknown when the base URL changes', async () => {
    const { resolver: r, inserted } = resolver([row({})]);
    const result = await r.save({ ...base, baseUrl: 'https://other.example/v1' });

    expect(result.configChanged).toBe(true);
    expect(inserted.at(-1)?.['supportsVision']).toBe('unknown');
  });

  it('resets the verdict to unknown when a different key is supplied', async () => {
    const { resolver: r, inserted } = resolver([row({})]);
    const result = await r.save({ ...base, apiKey: 'sk-brand-new' });

    expect(result.configChanged).toBe(true);
    expect(inserted.at(-1)?.['supportsVision']).toBe('unknown');
  });

  it('writes an explicit probed verdict even when the config changed', async () => {
    const { resolver: r, inserted } = resolver([row({})]);
    await r.save({ ...base, defaultModel: 'gpt-4o', supportsVision: 'false' });

    expect(inserted.at(-1)?.['supportsVision']).toBe('false');
  });

  it('reports the stored verdict through describe', async () => {
    const { resolver: r } = resolver([row({ supportsVision: 'false' })]);
    const described = await r.describe('agent');
    expect(described.supportsVision).toBe('false');
  });
});

describe('credential resolver — setSupportsVision never creates an empty row (Issue #25 Cap1)', () => {
  it('updates the existing row in place', async () => {
    const { resolver: r, inserted, updated } = resolver([row({ supportsVision: 'unknown' })]);
    await r.setSupportsVision('agent', 'false');

    expect(inserted).toHaveLength(0);
    expect(updated.at(-1)?.['supportsVision']).toBe('false');
    expect((await r.describe('agent')).supportsVision).toBe('false');
  });

  it('leaves an env-only configuration resolvable when no row exists', async () => {
    const { db, inserted, updated } = fakeDb([]);
    const r = createCredentialResolver({
      db,
      workspaceId: 'ws',
      signingSecret: ROOT,
      env: {
        baseUrl: 'https://env.example/v1',
        apiKey: 'env-key',
        model: 'env-model',
        imageModel: '',
      },
    });

    await r.setSupportsVision('agent', 'true');

    // No empty row was inserted, so the environment fallback still resolves the role.
    expect(inserted).toHaveLength(0);
    expect(updated).toHaveLength(1);
    const resolved = await r.resolve('agent');
    expect(resolved).not.toBeNull();
    expect(resolved?.baseUrl).toBe('https://env.example/v1');
    expect(resolved?.apiKey).toBe('env-key');
    expect(resolved?.supportsVision).toBe('unknown');
  });
});
