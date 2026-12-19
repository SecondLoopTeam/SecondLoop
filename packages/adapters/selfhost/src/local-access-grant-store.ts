import { and, asc, eq } from 'drizzle-orm';
import type { LocalAccessGrant, LocalAccessGrantStorePort } from '@secondloop/core';
import { normalizeOrigin } from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { browserLocalAccessGrants } from '@secondloop/db/schema';

/**
 * `LocalAccessGrantStorePort` over the `browser_local_access_grants` table (migration 0007).
 *
 * Every write is a single statement — no `db.transaction()` — so it stays compatible with
 * `drizzle-orm/neon-http`. Rows are scoped to `(workspaceId, ownerActorId)` and keyed by a
 * normalized origin (`scheme://host[:port]`, default ports omitted) so the same address typed
 * in a different form cannot create a second grant or bypass a revoked one.
 */

export interface SelfhostLocalAccessGrantStoreOptions {
  db: RepositoryDb;
}

export type SelfhostLocalAccessGrantStore = LocalAccessGrantStorePort;

type GrantRow = typeof browserLocalAccessGrants.$inferSelect;

function toGrant(row: GrantRow): LocalAccessGrant {
  return {
    workspaceId: row.workspaceId,
    ownerActorId: row.ownerActorId,
    origin: row.origin,
    createdAt: row.createdAt.toISOString(),
  };
}

function requireOrigin(origin: string): string {
  const normalized = normalizeOrigin(origin);
  if (normalized === null) {
    throw new Error(`invalid local-access origin: ${origin}`);
  }
  return normalized;
}

export function createSelfhostLocalAccessGrantStore(
  options: SelfhostLocalAccessGrantStoreOptions,
): SelfhostLocalAccessGrantStore {
  const { db } = options;

  function keyWhere(workspaceId: string, ownerActorId: string, origin: string) {
    return and(
      eq(browserLocalAccessGrants.workspaceId, workspaceId),
      eq(browserLocalAccessGrants.ownerActorId, ownerActorId),
      eq(browserLocalAccessGrants.origin, origin),
    );
  }

  return {
    async listGrants(workspaceId, ownerActorId) {
      const rows = await db
        .select()
        .from(browserLocalAccessGrants)
        .where(
          and(
            eq(browserLocalAccessGrants.workspaceId, workspaceId),
            eq(browserLocalAccessGrants.ownerActorId, ownerActorId),
          ),
        )
        .orderBy(asc(browserLocalAccessGrants.createdAt), asc(browserLocalAccessGrants.origin));
      return rows.map(toGrant);
    },

    async addGrant(workspaceId, ownerActorId, origin) {
      const normalized = requireOrigin(origin);
      // A no-op update on conflict keeps this a single statement that always returns the row.
      const rows = await db
        .insert(browserLocalAccessGrants)
        .values({ workspaceId, ownerActorId, origin: normalized })
        .onConflictDoUpdate({
          target: [
            browserLocalAccessGrants.workspaceId,
            browserLocalAccessGrants.ownerActorId,
            browserLocalAccessGrants.origin,
          ],
          set: { origin: normalized },
        })
        .returning();
      const row = rows[0];
      if (row === undefined) throw new Error('local access grant upsert returned no row');
      return toGrant(row);
    },

    async removeGrant(workspaceId, ownerActorId, origin) {
      const normalized = normalizeOrigin(origin);
      if (normalized === null) return;
      await db
        .delete(browserLocalAccessGrants)
        .where(keyWhere(workspaceId, ownerActorId, normalized));
    },
  };
}
