import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import type {
  AccessAuditAction,
  AccessAuditEvent,
  AccessAuditListParams,
  AccessAuditPort,
  AccessAuditRecordParams,
  AccessAuditTargetKind,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { accessAuditEvents } from '@secondloop/db/schema';

/**
 * Self-hosted `AccessAuditPort` over `access_audit_events` (Issue #47 §2).
 *
 * Append-only and value-free by construction: the table has no column that can hold a
 * plaintext, a ciphertext or login material. `target_key` names the variable / account and
 * `meta` carries only non-sensitive context (reason codes, counts).
 */

export interface SelfhostAuditStoreOptions {
  db: RepositoryDb;
}

export interface SelfhostAuditStore extends AccessAuditPort {}

type AuditRow = typeof accessAuditEvents.$inferSelect;

function toEvent(row: AuditRow): AccessAuditEvent {
  const meta =
    row.meta !== null && typeof row.meta === 'object' && !Array.isArray(row.meta)
      ? (row.meta as Record<string, unknown>)
      : {};
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    actorType: row.actorType === 'agent' ? 'agent' : 'user',
    actorId: row.actorId,
    action: row.action as AccessAuditAction,
    targetKind: row.targetKind as AccessAuditTargetKind,
    targetKey: row.targetKey,
    ...(row.runId === null ? {} : { runId: row.runId }),
    ...(row.workflowId === null ? {} : { workflowId: row.workflowId }),
    meta,
    createdAt: row.createdAt.toISOString(),
  };
}

export function createSelfhostAuditStore(
  options: SelfhostAuditStoreOptions,
): SelfhostAuditStore {
  const { db } = options;

  return {
    async record(params: AccessAuditRecordParams): Promise<AccessAuditEvent> {
      const values = {
        id: randomUUID(),
        workspaceId: params.workspaceId,
        actorType: params.actorType,
        actorId: params.actorId,
        action: params.action,
        targetKind: params.targetKind,
        targetKey: params.targetKey,
        runId: params.runId ?? null,
        workflowId: params.workflowId ?? null,
        meta: params.meta ?? {},
        createdAt: new Date(),
      };
      const rows = await db.insert(accessAuditEvents).values(values).returning();
      const row = rows[0];
      if (row === undefined) throw new Error('access audit insert returned no row');
      return toEvent(row);
    },

    async list(params: AccessAuditListParams): Promise<AccessAuditEvent[]> {
      const filters = [eq(accessAuditEvents.workspaceId, params.workspaceId)];
      if (params.targetKind !== undefined) {
        filters.push(eq(accessAuditEvents.targetKind, params.targetKind));
      }
      if (params.targetKey !== undefined) {
        filters.push(eq(accessAuditEvents.targetKey, params.targetKey));
      }
      const limit =
        params.limit === undefined
          ? undefined
          : Math.min(Math.max(1, Math.floor(params.limit)), 1000);
      const query = db
        .select()
        .from(accessAuditEvents)
        .where(and(...filters))
        .orderBy(desc(accessAuditEvents.createdAt));
      const rows = limit === undefined ? await query : await query.limit(limit);
      return rows.map(toEvent);
    },
  };
}
