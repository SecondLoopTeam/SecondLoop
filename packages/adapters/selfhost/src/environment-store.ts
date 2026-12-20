import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import {
  EnvironmentForbiddenError,
  type EnvDeliveryMode,
  type EnvKind,
  type EnvScope,
  type EnvStatus,
  type EnvironmentMutationSource,
  type EnvironmentReferencedWorkflow,
  type EnvironmentResolveContext,
  type EnvironmentRevealActorContext,
  type EnvironmentRollbackSource,
  type EnvironmentStorePort,
  type EnvironmentUpdatedBy,
  type EnvironmentVariableHistoryEntry,
  type EnvironmentVariableMeta,
  type PutEnvironmentVariableParams,
  type RemoveEnvironmentVariableOptions,
  type ResolvedEnvironmentValue,
  type SecretVaultPort,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import {
  environmentVariableHistory,
  workbenchDrafts,
  workflows,
  workspaceEnvironmentVariables,
} from '@secondloop/db/schema';
import type { AccessAuditPort } from '@secondloop/core';

/**
 * Self-hosted `EnvironmentStorePort` over `workspace_environment_variables` and
 * `environment_variable_history` (Issue #47 WP1).
 *
 * The value split is enforced at every read:
 * - a `plain` row stores its value in `plain_value` and returns it via `plainValue`;
 * - a `secret` row stores only a vault pointer (`vault_id`, shaped `env.<uuid>`) and every
 *   list/describe/history path omits the value. The only plaintext reads are the audited
 *   user-only `revealSecretForUser` and the trusted control-plane `resolveForRun`.
 *
 * Every write is a single statement (no `db.transaction()`) to keep the adapter compatible
 * with the cloud `neon-http` driver, matching the other selfhost stores.
 */

export class EnvironmentVersionConflictError extends Error {
  readonly statusCode = 409;
  readonly code = 'environment_version_conflict';
  constructor(key: string, expectedVersion: number, foundVersion: number) {
    super(
      `环境变量 ${key} 版本冲突：期望版本 ${String(expectedVersion)}，当前版本 ${String(foundVersion)}`,
    );
    this.name = 'EnvironmentVersionConflictError';
  }
}

export class EnvironmentNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = 'environment_not_found';
  constructor(key: string) {
    super(`环境变量 ${key} 不存在`);
    this.name = 'EnvironmentNotFoundError';
  }
}

export class EnvironmentValidationError extends Error {
  readonly statusCode = 400;
  readonly code = 'environment_validation_error';
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentValidationError';
  }
}

export interface SelfhostEnvironmentStoreOptions {
  db: RepositoryDb;
  workspaceId: string;
  ownerActorId?: string;
  vault: SecretVaultPort;
  audit?: AccessAuditPort;
}

export interface SelfhostEnvironmentStore extends EnvironmentStorePort {}

type EnvRow = typeof workspaceEnvironmentVariables.$inferSelect;
type HistoryRow = typeof environmentVariableHistory.$inferSelect;

const HUMAN_REVEAL_ROLES: ReadonlySet<string> = new Set([
  'owner',
  'user',
  'admin',
  'operator',
]);

function hasOwn(record: unknown, key: string): boolean {
  return (
    record !== null &&
    typeof record === 'object' &&
    Object.prototype.hasOwnProperty.call(record, key)
  );
}

/** Every environment key a draft's blackboard or graph nodes refer to. */
export function collectEnvironmentReferenceKeys(graph: unknown, blackboard: unknown): Set<string> {
  const keys = new Set<string>();
  if (blackboard !== null && typeof blackboard === 'object') {
    const bb = blackboard as Record<string, unknown>;
    if (Array.isArray(bb['params'])) {
      for (const param of bb['params']) {
        if (param !== null && typeof param === 'object') {
          const key = (param as Record<string, unknown>)['key'];
          if (typeof key === 'string' && key !== '') keys.add(key);
        }
      }
    }
    if (bb['secretRefs'] !== null && typeof bb['secretRefs'] === 'object') {
      for (const key of Object.keys(bb['secretRefs'] as Record<string, unknown>)) {
        if (key !== '') keys.add(key);
      }
    }
    if (bb['entries'] !== null && typeof bb['entries'] === 'object') {
      for (const key of Object.keys(bb['entries'] as Record<string, unknown>)) {
        if (key !== '') keys.add(key);
      }
    }
    if (Array.isArray(bb['assets'])) {
      for (const asset of bb['assets']) {
        if (asset !== null && typeof asset === 'object') {
          const record = asset as Record<string, unknown>;
          for (const field of ['slotId', 'name'] as const) {
            const value = record[field];
            if (typeof value === 'string' && value !== '') keys.add(value);
          }
        }
      }
    }
  }

  if (graph !== null && typeof graph === 'object') {
    const nodes = (graph as Record<string, unknown>)['nodes'];
    if (Array.isArray(nodes)) {
      for (const node of nodes) {
        if (node === null || typeof node !== 'object') continue;
        const record = node as Record<string, unknown>;
        for (const container of [record, record['config']]) {
          if (container === null || typeof container !== 'object') continue;
          const bindings = (container as Record<string, unknown>)['envBindings'];
          if (bindings !== null && typeof bindings === 'object') {
            for (const key of Object.keys(bindings as Record<string, unknown>)) {
              if (key !== '') keys.add(key);
            }
          }
        }
      }
    }
  }
  return keys;
}

/** Every browser account profileKey a draft's graph nodes bind to. */
export function collectAccountReferenceKeys(graph: unknown): Set<string> {
  const keys = new Set<string>();
  if (graph === null || typeof graph !== 'object') return keys;
  const nodes = (graph as Record<string, unknown>)['nodes'];
  if (!Array.isArray(nodes)) return keys;
  for (const node of nodes) {
    if (node === null || typeof node !== 'object') continue;
    const record = node as Record<string, unknown>;
    const config =
      record['config'] !== null && typeof record['config'] === 'object'
        ? (record['config'] as Record<string, unknown>)
        : undefined;
    const raw = config?.['browserProfileKey'] ?? record['browserProfileKey'];
    if (typeof raw === 'string' && raw.trim() !== '') keys.add(raw.trim());
  }
  return keys;
}

interface DraftReferenceRow {
  id: string;
  name: string;
  graph: unknown;
  blackboard: unknown;
}

async function loadDraftSources(
  db: RepositoryDb,
  workspaceId: string,
): Promise<DraftReferenceRow[]> {
  const draftRows = await db
    .select({
      graphId: workbenchDrafts.graphId,
      graph: workbenchDrafts.graph,
      blackboard: workbenchDrafts.blackboard,
    })
    .from(workbenchDrafts)
    .where(eq(workbenchDrafts.workspaceId, workspaceId));
  if (draftRows.length === 0) return [];
  const workflowRows = await db
    .select({ graphId: workflows.graphId, name: workflows.name })
    .from(workflows)
    .where(eq(workflows.workspaceId, workspaceId));
  const names = new Map(workflowRows.map((row) => [row.graphId, row.name] as const));
  return draftRows
    .map((row) => ({
      id: row.graphId,
      name: names.get(row.graphId) ?? row.graphId,
      graph: row.graph,
      blackboard: row.blackboard,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export async function findWorkflowsReferencingEnvironment(
  db: RepositoryDb,
  workspaceId: string,
  key: string,
): Promise<EnvironmentReferencedWorkflow[]> {
  const sources = await loadDraftSources(db, workspaceId);
  return sources
    .filter((source) => collectEnvironmentReferenceKeys(source.graph, source.blackboard).has(key))
    .map((source) => ({ id: source.id, name: source.name }));
}

export async function findWorkflowsReferencingAccount(
  db: RepositoryDb,
  workspaceId: string,
  profileKey: string,
): Promise<EnvironmentReferencedWorkflow[]> {
  const sources = await loadDraftSources(db, workspaceId);
  return sources
    .filter((source) => collectAccountReferenceKeys(source.graph).has(profileKey))
    .map((source) => ({ id: source.id, name: source.name }));
}

function updatedByFromRow(row: EnvRow): EnvironmentUpdatedBy {
  return {
    type: row.updatedByType === 'agent' ? 'agent' : 'user',
    actorId: row.updatedByActorId,
    ...(row.updatedByWorkflowId === null ? {} : { workflowId: row.updatedByWorkflowId }),
  };
}

function metaFromRow(
  row: EnvRow,
  referencedWorkflows: EnvironmentReferencedWorkflow[],
): EnvironmentVariableMeta {
  const kind = row.kind as EnvKind;
  return {
    key: row.key,
    scope: row.scope as EnvScope,
    ...(row.ownerActorId === null ? {} : { ownerActorId: row.ownerActorId }),
    kind,
    status: row.status as EnvStatus,
    ...(row.description === null ? {} : { description: row.description }),
    filled:
      kind === 'plain'
        ? row.plainValue !== null && row.plainValue !== ''
        : row.status === 'ready' && row.vaultId !== null,
    ...(kind === 'plain' ? { plainValue: row.plainValue ?? '' } : {}),
    deliveryMode: row.deliveryMode as EnvDeliveryMode,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: updatedByFromRow(row),
    referencedWorkflows,
  };
}

function historyFromRow(row: HistoryRow, kind?: EnvKind): EnvironmentVariableHistoryEntry {
  const beforeValue =
    kind === 'secret' ? undefined : row.beforeValue === null ? undefined : row.beforeValue;
  const afterValue =
    kind === 'secret' ? undefined : row.afterValue === null ? undefined : row.afterValue;
  return {
    change: row.change as EnvironmentVariableHistoryEntry['change'],
    ...(beforeValue === undefined ? {} : { beforeValue }),
    ...(afterValue === undefined ? {} : { afterValue }),
    source: {
      type: row.sourceType === 'agent' ? 'agent' : 'user',
      actorId: row.sourceActorId,
      ...(row.workflowId === null ? {} : { workflowId: row.workflowId }),
    },
    at: row.at.toISOString(),
    version: row.version,
  };
}

function assertSource(source: EnvironmentMutationSource | EnvironmentRollbackSource): void {
  if (source.type !== 'user' && source.type !== 'agent') {
    throw new EnvironmentValidationError('source.type 必须是 user 或 agent');
  }
  if (typeof source.actorId !== 'string' || source.actorId.trim() === '') {
    throw new EnvironmentValidationError('source.actorId 不能为空');
  }
}

function assertKey(key: string): void {
  if (typeof key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(key)) {
    throw new EnvironmentValidationError(
      '环境变量名必须是字母或下划线开头，且只包含字母、数字、下划线（最长 128 个字符）',
    );
  }
}

export function createSelfhostEnvironmentStore(
  options: SelfhostEnvironmentStoreOptions,
): SelfhostEnvironmentStore {
  const { db, workspaceId, vault, audit } = options;
  const ownerActorId = options.ownerActorId ?? null;

  const rowByKey = async (key: string): Promise<EnvRow | null> => {
    const rows = await db
      .select()
      .from(workspaceEnvironmentVariables)
      .where(
        and(
          eq(workspaceEnvironmentVariables.workspaceId, workspaceId),
          eq(workspaceEnvironmentVariables.key, key),
        ),
      )
      .limit(1);
    return rows[0] ?? null;
  };

  const auditRecord = async (
    action:
      | 'env.create'
      | 'env.update'
      | 'env.rollback'
      | 'env.delete'
      | 'env.reveal'
      | 'env.read',
    targetKey: string,
    actor: { type: 'user' | 'agent'; actorId: string; workflowId?: string },
    meta?: Record<string, unknown>,
  ): Promise<void> => {
    if (audit === undefined) return;
    await audit.record({
      workspaceId,
      actorType: actor.type,
      actorId: actor.actorId,
      action,
      targetKind: 'env_var',
      targetKey,
      ...(actor.workflowId === undefined ? {} : { workflowId: actor.workflowId }),
      ...(meta === undefined ? {} : { meta }),
    });
  };

  const insertHistory = async (params: {
    envId: string;
    key: string;
    change: 'created' | 'updated' | 'rolled_back';
    beforeValue: string | null;
    afterValue: string | null;
    source: EnvironmentMutationSource | EnvironmentRollbackSource;
    workflowId?: string;
    version: number;
    at: Date;
  }): Promise<void> => {
    await db.insert(environmentVariableHistory).values({
      id: randomUUID(),
      workspaceId,
      envId: params.envId,
      key: params.key,
      change: params.change,
      beforeValue: params.beforeValue,
      afterValue: params.afterValue,
      sourceType: params.source.type,
      sourceActorId: params.source.actorId,
      workflowId: params.workflowId ?? null,
      version: params.version,
      at: params.at,
    });
  };

  const updateRowCas = async (
    row: EnvRow,
    values: Partial<typeof workspaceEnvironmentVariables.$inferInsert>,
    expectedVersion: number | undefined,
  ): Promise<EnvRow> => {
    const where =
      expectedVersion === undefined
        ? eq(workspaceEnvironmentVariables.id, row.id)
        : and(
            eq(workspaceEnvironmentVariables.id, row.id),
            eq(workspaceEnvironmentVariables.version, expectedVersion),
          );
    const rows = await db
      .update(workspaceEnvironmentVariables)
      .set(values)
      .where(where)
      .returning();
    const updated = rows[0];
    if (updated === undefined) {
      throw new EnvironmentVersionConflictError(row.key, expectedVersion ?? row.version, row.version);
    }
    return updated;
  };

  const historyRowsFor = async (row: EnvRow): Promise<HistoryRow[]> =>
    db
      .select()
      .from(environmentVariableHistory)
      .where(
        and(
          eq(environmentVariableHistory.envId, row.id),
          eq(environmentVariableHistory.key, row.key),
        ),
      )
      .orderBy(desc(environmentVariableHistory.version), desc(environmentVariableHistory.at));

  return {
    async list(scope?: EnvScope): Promise<EnvironmentVariableMeta[]> {
      const filters = [eq(workspaceEnvironmentVariables.workspaceId, workspaceId)];
      if (scope !== undefined) {
        filters.push(eq(workspaceEnvironmentVariables.scope, scope));
      }
      const rows = await db
        .select()
        .from(workspaceEnvironmentVariables)
        .where(and(...filters))
        .orderBy(desc(workspaceEnvironmentVariables.updatedAt));
      const sources = await loadDraftSources(db, workspaceId);
      return rows.map((row) => {
        const references: EnvironmentReferencedWorkflow[] = [];
        for (const source of sources) {
          if (collectEnvironmentReferenceKeys(source.graph, source.blackboard).has(row.key)) {
            references.push({ id: source.id, name: source.name });
          }
        }
        return metaFromRow(row, references);
      });
    },

    async describe(key: string): Promise<EnvironmentVariableMeta | null> {
      assertKey(key);
      const row = await rowByKey(key);
      if (row === null) return null;
      return metaFromRow(
        row,
        await findWorkflowsReferencingEnvironment(db, workspaceId, key),
      );
    },

    async resolveForRun(
      keys: string[],
      _ctx: EnvironmentResolveContext,
    ): Promise<ResolvedEnvironmentValue[]> {
      const resolved: ResolvedEnvironmentValue[] = [];
      const uniqueKeys = [...new Set(keys)];
      for (const key of uniqueKeys) {
        const row = await rowByKey(key);
        if (row === null) continue;
        if (row.kind === 'plain') {
          if (row.plainValue === null) continue;
          resolved.push({ key, kind: 'plain', value: row.plainValue });
          continue;
        }
        if (row.vaultId === null) continue;
        const value = await vault.get(workspaceId, row.vaultId);
        if (value === null) continue;
        resolved.push({ key, kind: 'secret', value });
      }
      return resolved;
    },

    async revealSecretForUser(
      key: string,
      actorCtx: EnvironmentRevealActorContext,
    ): Promise<{ key: string; value: string }> {
      assertKey(key);
      // Tenant isolation (P1-2): never reveal a key that belongs to another workspace, even if
      // the role looks human. A workspace mismatch is a forbidden cross-tenant read.
      if (actorCtx.workspaceId !== workspaceId) {
        await auditRecord(
          'env.reveal',
          key,
          { type: 'user', actorId: actorCtx.actorId },
          { reason: 'workspace_mismatch' },
        );
        throw new EnvironmentForbiddenError('无权查看其他工作区的环境变量', {
          action: 'env.reveal',
          targetKind: 'env_var',
        });
      }
      const isHuman = HUMAN_REVEAL_ROLES.has(actorCtx.role);
      if (!isHuman) {
        await auditRecord(
          'env.reveal',
          key,
          { type: 'agent', actorId: actorCtx.actorId },
          { reason: 'forbidden_role' },
        );
        throw new EnvironmentForbiddenError('仅用户可查看敏感环境变量明文', {
          action: 'env.reveal',
          targetKind: 'env_var',
        });
      }
      const row = await rowByKey(key);
      if (row === null) throw new EnvironmentNotFoundError(key);
      if (row.kind !== 'secret') {
        throw new EnvironmentValidationError('只有敏感环境变量支持查看明文');
      }
      if (row.vaultId === null) {
        throw new EnvironmentValidationError('该敏感环境变量尚未填写值');
      }
      const value = await vault.get(workspaceId, row.vaultId);
      if (value === null) throw new EnvironmentValidationError('该敏感环境变量尚未填写值');
      await auditRecord(
        'env.reveal',
        key,
        { type: 'user', actorId: actorCtx.actorId },
        { kind: 'secret' },
      );
      return { key, value };
    },

    async put(params: PutEnvironmentVariableParams): Promise<EnvironmentVariableMeta> {
      assertKey(params.key);
      if (params.kind !== 'plain' && params.kind !== 'secret') {
        throw new EnvironmentValidationError('kind 必须是 plain 或 secret');
      }
      if (params.status !== undefined && params.status !== 'ready' && params.status !== 'pending') {
        throw new EnvironmentValidationError('status 必须是 ready 或 pending');
      }
      assertSource(params.source);
      if (
        params.description !== undefined &&
        (typeof params.description !== 'string' || params.description.length > 500)
      ) {
        throw new EnvironmentValidationError('description 必须是不超过 500 个字符的字符串');
      }
      const existing = await rowByKey(params.key);
      if (existing !== null && existing.kind !== params.kind) {
        throw new EnvironmentValidationError('环境变量类型创建后不可更改');
      }
      const currentVersion = existing?.version ?? 0;
      if (params.expectedVersion !== undefined && params.expectedVersion !== currentVersion) {
        throw new EnvironmentVersionConflictError(
          params.key,
          params.expectedVersion,
          currentVersion,
        );
      }
      const valueProvided = params.value !== undefined;
      const hasValue = valueProvided && params.value !== '';
      if (params.kind === 'plain') {
        if (valueProvided && typeof params.value !== 'string') {
          throw new EnvironmentValidationError('plain 变量的 value 必须是字符串');
        }
        const newPlain =
          valueProvided
            ? params.value === '' || params.value === undefined
              ? null
              : params.value
            : (existing?.plainValue ?? null);
        const status: EnvStatus =
          params.status ?? (newPlain !== null && newPlain !== '' ? 'ready' : 'pending');
        const now = new Date();
        const version = currentVersion + 1;
        const values = {
          workspaceId,
          ownerActorId: existing?.ownerActorId ?? ownerActorId,
          scope: 'workspace',
          key: params.key,
          kind: params.kind,
          status,
          description:
            params.description === undefined
              ? (existing?.description ?? null)
              : params.description === ''
                ? null
                : params.description,
          deliveryMode: 'sandbox_env',
          vaultId: null,
          plainValue: newPlain,
          version,
          updatedByType: params.source.type,
          updatedByActorId: params.source.actorId,
          updatedByWorkflowId: params.source.workflowId ?? null,
          updatedAt: now,
        };
        let saved: EnvRow;
        if (existing === null) {
          try {
            const rows = await db
              .insert(workspaceEnvironmentVariables)
              .values({ id: randomUUID(), createdAt: now, ...values })
              .returning();
            const inserted = rows[0];
            if (inserted === undefined) throw new Error('environment variable insert returned no row');
            saved = inserted;
          } catch (error) {
            const code = (error as { code?: string }).code;
            if (code === '23505') {
              throw new EnvironmentVersionConflictError(params.key, params.expectedVersion ?? 0, 1);
            }
            throw error;
          }
        } else {
          saved = await updateRowCas(existing, values, params.expectedVersion);
        }
        await insertHistory({
          envId: saved.id,
          key: params.key,
          change: existing === null ? 'created' : 'updated',
          beforeValue: existing?.plainValue ?? null,
          afterValue: newPlain,
          source: params.source,
          ...(params.source.workflowId === undefined
            ? {}
            : { workflowId: params.source.workflowId }),
          version,
          at: now,
        });
        await auditRecord(existing === null ? 'env.create' : 'env.update', params.key, {
          type: params.source.type,
          actorId: params.source.actorId,
          ...(params.source.workflowId === undefined
            ? {}
            : { workflowId: params.source.workflowId }),
        });
        return metaFromRow(
          saved,
          await findWorkflowsReferencingEnvironment(db, workspaceId, params.key),
        );
      }

      // Secret: the value (when supplied) goes to the vault; the row stores only its pointer.
      if (valueProvided && typeof params.value !== 'string') {
        throw new EnvironmentValidationError('secret 变量的 value 必须是字符串');
      }
      const previousVaultId = existing?.vaultId ?? null;
      let vaultId = previousVaultId;
      // P1-4: write a new value under a BRAND-NEW vaultId and switch the row pointer by CAS, so
      // a stale concurrent write can never overwrite the freshly committed ciphertext. The old
      // vault row is deleted only after the CAS succeeds; a CAS failure deletes the new one.
      let pendingVaultId: string | null = null;
      if (hasValue) {
        const newVaultId = `env.${randomUUID()}`;
        await vault.put({ workspaceId, vaultId: newVaultId, value: params.value as string });
        pendingVaultId = newVaultId;
        vaultId = newVaultId;
      }
      const status: EnvStatus = params.status ?? (hasValue || (existing?.vaultId ?? null) !== null ? 'ready' : 'pending');
      const now = new Date();
      const version = currentVersion + 1;
      const values = {
        workspaceId,
        ownerActorId: existing?.ownerActorId ?? ownerActorId,
        scope: 'workspace',
        key: params.key,
        kind: params.kind,
        status,
        description:
          params.description === undefined
            ? (existing?.description ?? null)
            : params.description === ''
              ? null
              : params.description,
        deliveryMode: 'sandbox_env',
        vaultId,
        plainValue: null,
        version,
        updatedByType: params.source.type,
        updatedByActorId: params.source.actorId,
        updatedByWorkflowId: params.source.workflowId ?? null,
        updatedAt: now,
      };
      let saved: EnvRow;
      try {
        if (existing === null) {
          try {
            const rows = await db
              .insert(workspaceEnvironmentVariables)
              .values({ id: randomUUID(), createdAt: now, ...values })
              .returning();
            const inserted = rows[0];
            if (inserted === undefined) throw new Error('environment variable insert returned no row');
            saved = inserted;
          } catch (error) {
            const code = (error as { code?: string }).code;
            if (code === '23505') {
              throw new EnvironmentVersionConflictError(params.key, params.expectedVersion ?? 0, 1);
            }
            throw error;
          }
        } else {
          saved = await updateRowCas(existing, values, params.expectedVersion);
        }
      } catch (error) {
        if (pendingVaultId !== null && pendingVaultId !== previousVaultId) {
          await vault.delete(workspaceId, pendingVaultId).catch(() => {});
        }
        throw error;
      }
      if (pendingVaultId !== null && previousVaultId !== null && previousVaultId !== pendingVaultId) {
        await vault.delete(workspaceId, previousVaultId).catch(() => {});
      }
      await insertHistory({
        envId: saved.id,
        key: params.key,
        change: existing === null ? 'created' : 'updated',
        beforeValue: null,
        afterValue: null,
        source: params.source,
        ...(params.source.workflowId === undefined ? {} : { workflowId: params.source.workflowId }),
        version,
        at: now,
      });
      await auditRecord(existing === null ? 'env.create' : 'env.update', params.key, {
        type: params.source.type,
        actorId: params.source.actorId,
        ...(params.source.workflowId === undefined
          ? {}
          : { workflowId: params.source.workflowId }),
      });
      return metaFromRow(
        saved,
        await findWorkflowsReferencingEnvironment(db, workspaceId, params.key),
      );
    },

    async remove(key: string, opts: RemoveEnvironmentVariableOptions): Promise<void> {
      assertKey(key);
      assertSource(opts.source);
      const existing = await rowByKey(key);
      if (existing === null) throw new EnvironmentNotFoundError(key);
      if (opts.expectedVersion !== undefined && opts.expectedVersion !== existing.version) {
        throw new EnvironmentVersionConflictError(key, opts.expectedVersion, existing.version);
      }
      const now = new Date();
      const where =
        opts.expectedVersion === undefined
          ? eq(workspaceEnvironmentVariables.id, existing.id)
          : and(
              eq(workspaceEnvironmentVariables.id, existing.id),
              eq(workspaceEnvironmentVariables.version, opts.expectedVersion),
            );
      // Delete atomically first (P2-4), so a CAS conflict leaves no dirty history row behind.
      const deleted = await db
        .delete(workspaceEnvironmentVariables)
        .where(where)
        .returning({ id: workspaceEnvironmentVariables.id });
      if (deleted[0] === undefined) {
        throw new EnvironmentVersionConflictError(key, opts.expectedVersion ?? existing.version, existing.version);
      }
      // Record the removal only after the delete actually won the CAS; secret values stay null.
      await insertHistory({
        envId: existing.id,
        key,
        change: 'updated',
        beforeValue: existing.kind === 'plain' ? (existing.plainValue ?? null) : null,
        afterValue: null,
        source: opts.source,
        ...(opts.source.workflowId === undefined ? {} : { workflowId: opts.source.workflowId }),
        version: existing.version,
        at: now,
      });
      if (existing.kind === 'secret' && existing.vaultId !== null) {
        await vault.delete(workspaceId, existing.vaultId);
      }
      await auditRecord('env.delete', key, {
        type: opts.source.type,
        actorId: opts.source.actorId,
        ...(opts.source.workflowId === undefined ? {} : { workflowId: opts.source.workflowId }),
      });
    },

    async rollback(
      key: string,
      version: number,
      source: EnvironmentRollbackSource,
    ): Promise<EnvironmentVariableMeta> {
      assertKey(key);
      assertSource(source);
      if (!Number.isInteger(version) || version < 1) {
        throw new EnvironmentValidationError('version 必须是正整数');
      }
      const existing = await rowByKey(key);
      if (existing === null) throw new EnvironmentNotFoundError(key);
      if (existing.kind === 'secret') {
        throw new EnvironmentValidationError('敏感环境变量不支持值回退，仅记录变更历史');
      }
      const targetRows = await db
        .select()
        .from(environmentVariableHistory)
        .where(
          and(
            eq(environmentVariableHistory.envId, existing.id),
            eq(environmentVariableHistory.key, key),
            eq(environmentVariableHistory.version, version),
          ),
        )
        .orderBy(desc(environmentVariableHistory.at))
        .limit(1);
      const target = targetRows[0];
      if (target === undefined) {
        throw new EnvironmentNotFoundError(`${key}@v${String(version)}`);
      }
      const newPlain = target.afterValue ?? null;
      const now = new Date();
      const newVersion = existing.version + 1;
      const saved = await updateRowCas(
        existing,
        {
          plainValue: newPlain,
          status: newPlain !== null && newPlain !== '' ? 'ready' : 'pending',
          version: newVersion,
          updatedByType: source.type,
          updatedByActorId: source.actorId,
          updatedByWorkflowId: null,
          updatedAt: now,
        },
        existing.version,
      );
      await insertHistory({
        envId: existing.id,
        key,
        change: 'rolled_back',
        beforeValue: existing.plainValue ?? null,
        afterValue: newPlain,
        source,
        version: newVersion,
        at: now,
      });
      await auditRecord('env.rollback', key, {
        type: source.type,
        actorId: source.actorId,
      });
      return metaFromRow(
        saved,
        await findWorkflowsReferencingEnvironment(db, workspaceId, key),
      );
    },

    async history(key: string): Promise<EnvironmentVariableHistoryEntry[]> {
      assertKey(key);
      const existing = await rowByKey(key);
      if (existing !== null) {
        const rows = await historyRowsFor(existing);
        return rows.map((row) => historyFromRow(row, existing.kind as EnvKind));
      }
      // After a delete the env row is gone but its append-only history remains (including the
      // removal action). Scope by workspace AND key so one tenant can never read another's
      // same-named variable history (P1-2).
      const rows = await db
        .select()
        .from(environmentVariableHistory)
        .where(
          and(
            eq(environmentVariableHistory.workspaceId, workspaceId),
            eq(environmentVariableHistory.key, key),
          ),
        )
        .orderBy(desc(environmentVariableHistory.version), desc(environmentVariableHistory.at));
      return rows.map((row) => historyFromRow(row));
    },
  };
}
