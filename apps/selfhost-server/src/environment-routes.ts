import type { Hono } from 'hono';
import type { AccessAuditAction, EnvKind, EnvScope, EnvStatus } from '@secondloop/core';
import { assertUserOnlyReveal } from '@secondloop/core';
import type { Dependencies } from './deps.js';

/**
 * Global environment-variable HTTP routes (Issue #47 WP1).
 *
 * Mounted under `/api` by `createApiRoutes`. Every value-bearing read goes through the
 * store's explicit paths: `list` / `describe` never leak a secret, `reveal` is user-only and
 * audited with `Cache-Control: no-store`, and an agent role is rejected with 403 on any
 * secret value write.
 */

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const MAX_PLAIN_VALUE_BYTES = 64 * 1024;
const MAX_SECRET_VALUE_BYTES = 32 * 1024;
const MAX_DESCRIPTION_CHARS = 500;
const HUMAN_ROLES = new Set(['owner', 'user', 'admin', 'operator']);

type RouteErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 500;

interface JsonContext {
  json: (body: unknown, status?: RouteErrorStatus) => Response;
}

/**
 * Fail-closed role classifier (P1-1). A missing / empty / unknown role is NOT a human: it is
 * rejected outright. Only the known human roles may act as a user, and only the literal
 * `agent` may act as an agent.
 */
type Caller = 'user' | 'agent';
function classifyRole(role: string | undefined): Caller | null {
  if (role === undefined || role === '') return null;
  if (HUMAN_ROLES.has(role)) return 'user';
  if (role === 'agent') return 'agent';
  return null;
}

function errorStatus(error: unknown): RouteErrorStatus {
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  if (
    statusCode === 400 ||
    statusCode === 401 ||
    statusCode === 403 ||
    statusCode === 404 ||
    statusCode === 409 ||
    statusCode === 413
  ) {
    return statusCode;
  }
  return 500;
}

function fail(c: JsonContext, error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  return c.json({ error: message }, errorStatus(error));
}

function validKey(key: unknown): key is string {
  return typeof key === 'string' && KEY_PATTERN.test(key);
}

function valueLimitFor(kind: EnvKind): number {
  return kind === 'secret' ? MAX_SECRET_VALUE_BYTES : MAX_PLAIN_VALUE_BYTES;
}

function validateValue(
  kind: EnvKind,
  value: unknown,
): { ok: true; value?: string } | { ok: false; status: RouteErrorStatus; error: string } {
  if (value === undefined) return { ok: true };
  if (typeof value !== 'string') {
    return { ok: false, status: 400, error: 'value 必须是字符串' };
  }
  if (value.includes('\0')) {
    return { ok: false, status: 400, error: 'value 不能包含 NUL 空字节' };
  }
  if (Buffer.byteLength(value, 'utf8') > valueLimitFor(kind)) {
    return {
      ok: false,
      status: 413,
      error: `value 超过 ${String(valueLimitFor(kind))} 字节上限`,
    };
  }
  return { ok: true, value };
}

function validateDescription(
  description: unknown,
): { ok: true; description?: string } | { ok: false; error: string } {
  if (description === undefined) return { ok: true };
  if (typeof description !== 'string') return { ok: false, error: 'description 必须是字符串' };
  if (description.length > MAX_DESCRIPTION_CHARS) {
    return { ok: false, error: `description 不能超过 ${String(MAX_DESCRIPTION_CHARS)} 个字符` };
  }
  return { ok: true, description };
}

function validateStatus(status: unknown): status is EnvStatus | undefined {
  return status === undefined || status === 'ready' || status === 'pending';
}

function parseExpectedVersion(
  value: unknown,
): { ok: true; expectedVersion?: number } | { ok: false; error: string } {
  if (value === undefined) return { ok: true };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return { ok: false, error: 'expectedVersion 必须是非负整数' };
  }
  return { ok: true, expectedVersion: value };
}

function parseWorkflowId(value: unknown): string | undefined | null {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 200) return null;
  return value;
}

export function registerEnvironmentRoutes(api: Hono, deps: Dependencies): void {
  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: RouteErrorStatus) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    // Tenant isolation (P1-2): the store is bound to one workspace; a token from another
    // workspace must never reach it.
    if (identity.workspaceId !== deps.config.workspaceId) {
      return { identity: null, response: context.json({ error: 'forbidden' }, 403) };
    }
    // Fail-closed role (P1-1): missing / empty / unknown role is rejected entirely.
    if (classifyRole(identity.role) === null) {
      return { identity: null, response: context.json({ error: 'forbidden' }, 403) };
    }
    return { identity, response: null };
  };

  /** Record a rejected (403) action in `access_audit_events` (P1-1: every 403 must be audited). */
  const recordAudit = async (
    identity: { actorId: string; role: string },
    action: AccessAuditAction,
    targetKey: string,
    meta?: Record<string, unknown>,
  ): Promise<void> => {
    const audit = deps.audit;
    if (audit === undefined) return;
    await audit
      .record({
        workspaceId: deps.config.workspaceId,
        actorType: classifyRole(identity.role) === 'agent' ? 'agent' : 'user',
        actorId: identity.actorId,
        action,
        targetKind: 'env_var',
        targetKey,
        ...(meta === undefined ? {} : { meta }),
      })
      .catch(() => undefined);
  };

  const notConfigured = (c: JsonContext): Response =>
    c.json({ error: '环境变量存储尚未配置' }, 500);

  api.get('/environment-variables', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const store = deps.environment;
    if (store === undefined) return notConfigured(c);
    const rawScope = c.req.query('scope');
    if (
      rawScope !== undefined &&
      rawScope !== 'workspace' &&
      rawScope !== 'personal' &&
      rawScope !== 'team'
    ) {
      return c.json({ error: 'scope 必须是 workspace / personal / team' }, 400);
    }
    try {
      const variables = await store.list(rawScope as EnvScope | undefined);
      return c.json({ variables });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/environment-variables', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const store = deps.environment;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as NonNullable<typeof guard.identity>;
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }
    if (!validKey(body['key'])) {
      return c.json(
        { error: 'key 必须是字母或下划线开头，且只包含字母、数字、下划线（最长 128 个字符）' },
        400,
      );
    }
    const key = body['key'];
    const kind = body['kind'];
    if (kind !== 'plain' && kind !== 'secret') {
      return c.json({ error: 'kind 必须是 plain 或 secret' }, 400);
    }
    const valueCheck = validateValue(kind, body['value']);
    if (!valueCheck.ok) return c.json({ error: valueCheck.error }, valueCheck.status);
    const descCheck = validateDescription(body['description']);
    if (!descCheck.ok) return c.json({ error: descCheck.error }, 400);
    if (!validateStatus(body['status'])) {
      return c.json({ error: 'status 必须是 ready 或 pending' }, 400);
    }
    const versionCheck = parseExpectedVersion(body['expectedVersion']);
    if (!versionCheck.ok) return c.json({ error: versionCheck.error }, 400);
    const workflowId = parseWorkflowId(body['workflowId']);
    if (workflowId === null) return c.json({ error: 'workflowId 必须是字符串' }, 400);

    const user = classifyRole(identity.role) === 'user';
    if (kind === 'secret' && valueCheck.value !== undefined && valueCheck.value !== '' && !user) {
      await recordAudit(identity, 'env.create', key, { reason: 'agent_secret_value' });
      return c.json({ error: 'Agent 不得写入敏感环境变量的值，只能创建待填写占位' }, 403);
    }

    try {
      const existing = await store.describe(key);
      if (existing !== null) {
        return c.json({ error: '环境变量已存在', code: 'environment_exists' }, 409);
      }
      const variable = await store.put({
        key,
        kind,
        ...(valueCheck.value === undefined ? {} : { value: valueCheck.value }),
        ...(descCheck.description === undefined ? {} : { description: descCheck.description }),
        ...(body['status'] === undefined ? {} : { status: body['status'] as EnvStatus }),
        ...(versionCheck.expectedVersion === undefined
          ? {}
          : { expectedVersion: versionCheck.expectedVersion }),
        source: {
          type: user ? 'user' : 'agent',
          actorId: identity.actorId,
          ...(workflowId === undefined ? {} : { workflowId }),
        },
      });
      return c.json({ variable });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.get('/environment-variables/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const store = deps.environment;
    if (store === undefined) return notConfigured(c);
    const key = c.req.param('key');
    if (!validKey(key)) return c.json({ error: '非法的环境变量名' }, 400);
    try {
      const variable = await store.describe(key);
      if (variable === null) return c.json({ error: '环境变量不存在' }, 404);
      return c.json({ variable });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.put('/environment-variables/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const store = deps.environment;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as NonNullable<typeof guard.identity>;
    const key = c.req.param('key');
    if (!validKey(key)) return c.json({ error: '非法的环境变量名' }, 400);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }
    try {
      const existing = await store.describe(key);
      if (existing === null) return c.json({ error: '环境变量不存在' }, 404);
      if (body['kind'] !== undefined && body['kind'] !== existing.kind) {
        return c.json({ error: '环境变量类型创建后不可更改' }, 400);
      }
      const valueCheck = validateValue(existing.kind, body['value']);
      if (!valueCheck.ok) return c.json({ error: valueCheck.error }, valueCheck.status);
      const descCheck = validateDescription(body['description']);
      if (!descCheck.ok) return c.json({ error: descCheck.error }, 400);
      if (!validateStatus(body['status'])) {
        return c.json({ error: 'status 必须是 ready 或 pending' }, 400);
      }
      const versionCheck = parseExpectedVersion(body['expectedVersion']);
      if (!versionCheck.ok) return c.json({ error: versionCheck.error }, 400);
      const workflowId = parseWorkflowId(body['workflowId']);
      if (workflowId === null) return c.json({ error: 'workflowId 必须是字符串' }, 400);

      const user = classifyRole(identity.role) === 'user';
      // P1-1: an existing secret may only be modified by a human user — no status/description/
      // value change from an agent is allowed.
      if (existing.kind === 'secret' && !user) {
        await recordAudit(identity, 'env.update', key, { reason: 'agent_secret_immutable' });
        return c.json({ error: 'Agent 不得修改已有敏感环境变量' }, 403);
      }

      const variable = await store.put({
        key,
        kind: existing.kind,
        ...(valueCheck.value === undefined ? {} : { value: valueCheck.value }),
        ...(descCheck.description === undefined ? {} : { description: descCheck.description }),
        ...(body['status'] === undefined ? {} : { status: body['status'] as EnvStatus }),
        ...(versionCheck.expectedVersion === undefined
          ? {}
          : { expectedVersion: versionCheck.expectedVersion }),
        source: {
          type: user ? 'user' : 'agent',
          actorId: identity.actorId,
          ...(workflowId === undefined ? {} : { workflowId }),
        },
      });
      return c.json({ variable });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.delete('/environment-variables/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const store = deps.environment;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as NonNullable<typeof guard.identity>;
    const key = c.req.param('key');
    if (!validKey(key)) return c.json({ error: '非法的环境变量名' }, 400);
    const user = classifyRole(identity.role) === 'user';
    if (!user) {
      await recordAudit(identity, 'env.delete', key, { reason: 'agent_delete' });
      return c.json({ error: 'Agent 不得删除已有环境变量' }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const versionCheck = parseExpectedVersion(body['expectedVersion']);
    if (!versionCheck.ok) return c.json({ error: versionCheck.error }, 400);
    try {
      await store.remove(key, {
        ...(versionCheck.expectedVersion === undefined
          ? {}
          : { expectedVersion: versionCheck.expectedVersion }),
        source: { type: 'user', actorId: identity.actorId },
      });
      return c.json({ ok: true });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/environment-variables/:key/rollback', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const store = deps.environment;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as NonNullable<typeof guard.identity>;
    const key = c.req.param('key');
    if (!validKey(key)) return c.json({ error: '非法的环境变量名' }, 400);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }
    const version = body['version'];
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      return c.json({ error: 'version 必须是正整数' }, 400);
    }
    const user = classifyRole(identity.role) === 'user';
    // P1-1: rollback is a user-only operation (an agent may not revert a variable's value).
    if (!user) {
      await recordAudit(identity, 'env.rollback', key, { reason: 'agent_rollback' });
      return c.json({ error: 'Agent 不得回退环境变量' }, 403);
    }
    try {
      const variable = await store.rollback(key, version, {
        type: 'user',
        actorId: identity.actorId,
      });
      return c.json({ variable });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.get('/environment-variables/:key/history', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const store = deps.environment;
    if (store === undefined) return notConfigured(c);
    const key = c.req.param('key');
    if (!validKey(key)) return c.json({ error: '非法的环境变量名' }, 400);
    try {
      return c.json({ history: await store.history(key) });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/environment-variables/:key/reveal', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const store = deps.environment;
    if (store === undefined) return notConfigured(c);
    c.header('Cache-Control', 'no-store');
    const identity = guard.identity as NonNullable<typeof guard.identity>;
    const key = c.req.param('key');
    if (!validKey(key)) return c.json({ error: '非法的环境变量名' }, 400);
    try {
      // P1-1: reveal is user-only via the shared guard (no role fallback).
      try {
        assertUserOnlyReveal(identity.role ?? '');
      } catch (error) {
        await recordAudit(identity, 'env.reveal', key, { reason: 'forbidden_role' });
        return fail(c, error);
      }
      const revealed = await store.revealSecretForUser(key, {
        workspaceId: identity.workspaceId,
        actorId: identity.actorId,
        role: identity.role ?? '',
      });
      return c.json({ key: revealed.key, value: revealed.value });
    } catch (error) {
      return fail(c, error);
    }
  });
}
