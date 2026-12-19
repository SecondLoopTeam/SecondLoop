import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createSelfhostLocalAccessGrantStore,
  type SelfhostLocalAccessGrantStore,
} from '../src/local-access-grant-store.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

/**
 * `browser_local_access_grants` store: single-statement upsert/delete/list, origin
 * normalization, and tenant isolation. Runs against the real table (migration 0007) so the
 * unique index the upsert relies on is exercised rather than a fake.
 */

let database: TestDatabase;
let store: SelfhostLocalAccessGrantStore;

beforeAll(async () => {
  database = await createTestDatabase();
  store = createSelfhostLocalAccessGrantStore({ db: database.db });
});

afterAll(async () => {
  await database.close();
});

describe('SelfhostLocalAccessGrantStore', () => {
  it('adds, lists and removes a normalized origin for one owner', async () => {
    const workspaceId = `ws-${randomUUID()}`;
    const ownerActorId = `actor-${randomUUID()}`;

    const added = await store.addGrant(workspaceId, ownerActorId, 'http://LOCALHOST:80');
    expect(added.origin).toBe('http://localhost');
    expect(added.workspaceId).toBe(workspaceId);
    expect(added.ownerActorId).toBe(ownerActorId);

    const listed = await store.listGrants(workspaceId, ownerActorId);
    expect(listed.map((grant) => grant.origin)).toEqual(['http://localhost']);

    await store.removeGrant(workspaceId, ownerActorId, 'http://localhost:80/');
    expect(await store.listGrants(workspaceId, ownerActorId)).toEqual([]);
  });

  it('upserting the same origin twice keeps a single row', async () => {
    const workspaceId = `ws-${randomUUID()}`;
    const ownerActorId = `actor-${randomUUID()}`;

    await store.addGrant(workspaceId, ownerActorId, 'http://localhost:3000');
    await store.addGrant(workspaceId, ownerActorId, 'http://localhost:3000/');

    const listed = await store.listGrants(workspaceId, ownerActorId);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.origin).toBe('http://localhost:3000');
  });

  it('isolates grants across workspace and ownerActor', async () => {
    const workspaceA = `ws-${randomUUID()}`;
    const workspaceB = `ws-${randomUUID()}`;
    const actorA = `actor-${randomUUID()}`;
    const actorB = `actor-${randomUUID()}`;

    await store.addGrant(workspaceA, actorA, 'http://192.168.1.10:8080');
    await store.addGrant(workspaceB, actorA, 'http://192.168.1.10:8080');
    await store.addGrant(workspaceA, actorB, 'http://192.168.1.10:8080');

    expect(await store.listGrants(workspaceA, actorA)).toHaveLength(1);
    // Removing one tenant's grant must not touch the others.
    await store.removeGrant(workspaceA, actorA, 'http://192.168.1.10:8080');
    expect(await store.listGrants(workspaceA, actorA)).toEqual([]);
    expect(await store.listGrants(workspaceB, actorA)).toHaveLength(1);
    expect(await store.listGrants(workspaceA, actorB)).toHaveLength(1);
  });

  it('rejects a non-http(s) origin instead of persisting it', async () => {
    const workspaceId = `ws-${randomUUID()}`;
    const ownerActorId = `actor-${randomUUID()}`;
    await expect(
      store.addGrant(workspaceId, ownerActorId, 'file:///etc/passwd'),
    ).rejects.toThrow();
    expect(await store.listGrants(workspaceId, ownerActorId)).toEqual([]);
  });
});
