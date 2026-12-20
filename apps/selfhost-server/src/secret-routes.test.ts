import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BlackboardSnapshot,
  GraphIR,
  SecretRef,
  SecretVaultPort,
} from '@secondloop/core';
import { SecretVersionConflictError } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { registerSecretRoutes } from './secret-routes.js';

/**
 * The controlled-secret routes (Issue #33 §2.3).
 *
 * These drive the real Hono route module against an in-memory `SecretVaultPort`, so the tests
 * pin the route-level guarantees the workflow layer relies on: reveal returns plaintext with
 * `no-store` and never logs it, `put` bumps versions and rejects a stale `expectedVersion`,
 * missing vault entries degrade to `{ value: null }` (undo-safe), and every route is
 * identity-guarded.
 */

const EMPTY_GRAPH: GraphIR = {
  graphId: 'g1',
  version: 1,
  nodes: [],
  edges: [],
  blackboardSchemaVersion: 1,
};

interface StoredSecret {
  value: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** A minimal correct `SecretVaultPort` for route-level tests (not production). */
function createMemoryVault(): {
  vault: SecretVaultPort;
  store: Map<string, StoredSecret>;
} {
  const store = new Map<string, StoredSecret>();
  const keyOf = (workspaceId: string, vaultId: string): string => `${workspaceId}\u0000${vaultId}`;
  const vault: SecretVaultPort = {
    async put({ workspaceId, vaultId, value, expectedVersion }) {
      const key = keyOf(workspaceId, vaultId);
      const existing = store.get(key);
      const currentVersion = existing?.version ?? 0;
      if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
        throw new SecretVersionConflictError(vaultId, expectedVersion, currentVersion);
      }
      const now = new Date().toISOString();
      const version = currentVersion + 1;
      store.set(key, { value, version, createdAt: existing?.createdAt ?? now, updatedAt: now });
      return { vaultId, version, filled: true };
    },
    async get(workspaceId, vaultId) {
      return store.get(keyOf(workspaceId, vaultId))?.value ?? null;
    },
    async describe(workspaceId, vaultId) {
      const entry = store.get(keyOf(workspaceId, vaultId));
      if (entry === undefined) return null;
      return {
        vaultId,
        version: entry.version,
        filled: true,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      };
    },
    async delete(workspaceId, vaultId) {
      store.delete(keyOf(workspaceId, vaultId));
    },
  };
  return { vault, store };
}

function blackboardWith(refs: Record<string, SecretRef>): BlackboardSnapshot {
  return { version: 1, contentHash: '', entries: {}, assetUris: {}, secretRefs: refs };
}

function harness(options?: {
  authenticated?: boolean;
  blackboard?: BlackboardSnapshot;
  identity?: { actorId: string; workspaceId: string; role: string };
}) {
  const { vault, store } = createMemoryVault();
  const deps = {
    config: { workspaceId: 'ws-1' },
    auth: {
      verifyRequest: async () =>
        options?.authenticated === false
          ? null
          : (options?.identity ?? { actorId: 'operator', workspaceId: 'ws-1', role: 'operator' }),
    },
    workflows: { latest: async () => ({ graphId: 'g1' }) },
    workbench: {
      async load() {
        return {
          graph: EMPTY_GRAPH,
          blackboard: options?.blackboard ?? blackboardWith({}),
          positions: {},
          revision: 1,
        };
      },
    },
    secretVault: vault,
  } as unknown as Dependencies;

  const app = new Hono();
  registerSecretRoutes(app, deps);
  return { app, vault, store };
}

function revealRequest(body: unknown, authenticated = true): Request {
  return new Request('http://127.0.0.1/workbench/secrets/reveal', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(authenticated ? { authorization: 'Bearer test' } : {}),
    },
    body: JSON.stringify(body),
  });
}

function putRequest(vaultId: string, body: unknown, authenticated = true): Request {
  return new Request(`http://127.0.0.1/workbench/secrets/${vaultId}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      ...(authenticated ? { authorization: 'Bearer test' } : {}),
    },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /workbench/secrets/reveal', () => {
  it('returns the decrypted value with Cache-Control: no-store and never logs it', async () => {
    const { app, vault } = harness({
      blackboard: blackboardWith({
        apiKey: { vaultId: 'vault-api', version: 1, filled: true },
      }),
    });
    await vault.put({ workspaceId: 'ws-1', vaultId: 'vault-api', value: 'hunter2' });

    const spies = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
    ];

    const response = await app.request(revealRequest({ graphId: 'g1', key: 'apiKey' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = (await response.json()) as { value: string | null };
    expect(body.value).toBe('hunter2');

    // The plaintext must not appear in any log line the route emitted.
    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain('hunter2');
      }
    }
  });

  it('degrades an unknown key to { value: null } instead of erroring', async () => {
    const { app } = harness({ blackboard: blackboardWith({}) });
    const response = await app.request(revealRequest({ graphId: 'g1', key: 'missing' }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ value: null });
  });

  it('emits an audit line naming actor/workspace/graph/key but never the value', async () => {
    const { app, vault } = harness({
      blackboard: blackboardWith({ apiKey: { vaultId: 'vault-api', version: 1, filled: true } }),
    });
    await vault.put({ workspaceId: 'ws-1', vaultId: 'vault-api', value: 'hunter2' });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    const response = await app.request(revealRequest({ graphId: 'g1', key: 'apiKey' }));
    expect(response.status).toBe(200);

    const audit = info.mock.calls
      .map((call) => JSON.stringify(call))
      .find((line) => line.includes('shared secret reveal'));
    expect(audit).toBeDefined();
    expect(audit).toContain('operator');
    expect(audit).toContain('ws-1');
    expect(audit).toContain('g1');
    expect(audit).toContain('apiKey');
    // The plaintext must never appear, even in the audit trail.
    expect(audit).not.toContain('hunter2');
  });

  it('degrades a deleted vault row (undo-resurrected pointer) to { value: null }', async () => {
    // The pointer exists in the draft but the vault row does not.
    const { app } = harness({
      blackboard: blackboardWith({
        apiKey: { vaultId: 'gone', version: 1, filled: true },
      }),
    });
    const response = await app.request(revealRequest({ graphId: 'g1', key: 'apiKey' }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ value: null });
  });

  it('rejects an unauthenticated caller', async () => {
    const { app } = harness({ authenticated: false });
    const response = await app.request(revealRequest({ graphId: 'g1', key: 'apiKey' }, false));
    expect(response.status).toBe(401);
  });

  it('rejects a caller from another workspace (R2-P1-1)', async () => {
    const { app } = harness({
      identity: { actorId: 'operator', workspaceId: 'ws-other', role: 'operator' },
    });
    const response = await app.request(revealRequest({ graphId: 'g1', key: 'apiKey' }));
    expect(response.status).toBe(403);
  });

  it('refuses to reveal an env.* pointer through the shared-secret surface (R2-P1-1)', async () => {
    const { app, vault } = harness({
      blackboard: blackboardWith({
        envKey: { vaultId: 'env.abc123', version: 1, filled: true },
      }),
    });
    await vault.put({ workspaceId: 'ws-1', vaultId: 'env.abc123', value: 'env-secret-value' });
    const response = await app.request(revealRequest({ graphId: 'g1', key: 'envKey' }));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'forbidden_namespace' });
  });
});

describe('PUT /workbench/secrets/:vaultId', () => {
  it('writes the secret and bumps the version on overwrite', async () => {
    const { app, store } = harness();

    const first = await app.request(putRequest('vault-1', { graphId: 'g1', key: 'apiKey', value: 'one' }));
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toEqual({ filled: true, version: 1, vaultId: 'vault-1' });

    const second = await app.request(
      putRequest('vault-1', { graphId: 'g1', key: 'apiKey', value: 'two', expectedVersion: 1 }),
    );
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toEqual({ filled: true, version: 2, vaultId: 'vault-1' });

    expect(store.get('ws-1\u0000vault-1')?.value).toBe('two');
  });

  it('rejects a stale expectedVersion with 409 and keeps the newer value', async () => {
    const { app, store } = harness();
    await app.request(putRequest('vault-1', { graphId: 'g1', key: 'apiKey', value: 'one' }));
    await app.request(
      putRequest('vault-1', { graphId: 'g1', key: 'apiKey', value: 'two', expectedVersion: 1 }),
    );

    const stale = await app.request(
      putRequest('vault-1', { graphId: 'g1', key: 'apiKey', value: 'three', expectedVersion: 1 }),
    );
    expect(stale.status).toBe(409);
    expect(store.get('ws-1\u0000vault-1')?.value).toBe('two');
  });

  it('rejects a non-string value and an over-size value', async () => {
    const { app } = harness();
    const notString = await app.request(
      putRequest('vault-1', { graphId: 'g1', key: 'apiKey', value: { a: 1 } }),
    );
    expect(notString.status).toBe(400);

    const tooBig = await app.request(
      putRequest('vault-1', { graphId: 'g1', key: 'apiKey', value: 'x'.repeat(32 * 1024 + 1) }),
    );
    expect(tooBig.status).toBe(413);
  });

  it('treats an empty value as "not filled": clears the row and returns filled:false', async () => {
    const { app, vault, store } = harness();
    await vault.put({ workspaceId: 'ws-1', vaultId: 'vault-1', value: 'old' });

    const response = await app.request(
      putRequest('vault-1', { graphId: 'g1', key: 'apiKey', value: '' }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ filled: false, version: 0, vaultId: 'vault-1' });
    // Consistent with reveal treating an empty stored value as null: the row is gone.
    expect(store.has('ws-1\u0000vault-1')).toBe(false);
  });

  it('rejects an unauthenticated caller', async () => {
    const { app, store } = harness({ authenticated: false });
    const response = await app.request(
      putRequest('vault-1', { graphId: 'g1', key: 'apiKey', value: 'one' }, false),
    );
    expect(response.status).toBe(401);
    expect(store.size).toBe(0);
  });
});

describe('DELETE /workbench/secrets/:vaultId', () => {
  it('deletes the secret and is idempotent', async () => {
    const { app, vault, store } = harness();
    await vault.put({ workspaceId: 'ws-1', vaultId: 'vault-1', value: 'bye' });

    const first = await app.request(
      new Request('http://127.0.0.1/workbench/secrets/vault-1', {
        method: 'DELETE',
        headers: { authorization: 'Bearer test' },
      }),
    );
    expect(first.status).toBe(200);
    expect(store.has('ws-1\u0000vault-1')).toBe(false);

    // Deleting again must not error.
    const second = await app.request(
      new Request('http://127.0.0.1/workbench/secrets/vault-1', {
        method: 'DELETE',
        headers: { authorization: 'Bearer test' },
      }),
    );
    expect(second.status).toBe(200);
  });

  it('rejects an unauthenticated caller', async () => {
    const { app } = harness({ authenticated: false });
    const response = await app.request(
      new Request('http://127.0.0.1/workbench/secrets/vault-1', { method: 'DELETE' }),
    );
    expect(response.status).toBe(401);
  });
});
