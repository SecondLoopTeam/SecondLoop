import { Hono } from 'hono';
import { normalizeHostname } from '@secondloop/core';
import type { AccessAuditAction } from '@secondloop/core';
import type { Dependencies } from './deps.js';

/**
 * Named browser-account environment HTTP routes (Issue #47 WP1).
 *
 * Mounted under `/api/browser` alongside the legacy profile routes. These endpoints are a
 * metadata-only facade: there is deliberately no request or response field for cookies,
 * localStorage, IndexedDB, tokens or the encrypted state blob. Any caller that tries to send
 * a login-state field is rejected instead of silently ignored.
 */

type RouteErrorStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503;

interface JsonContext {
  json: (body: unknown, status?: RouteErrorStatus) => Response;
}

export const FORBIDDEN_LOGIN_STATE_FIELDS: ReadonlySet<string> = new Set([
  'state',
  'encryptedstateblob',
  'encrypted_state_blob',
  'storagestate',
  'storage_state',
  'cookies',
  'cookie',
  'localstorage',
  'local_storage',
  'sessionstorage',
  'session_storage',
  'indexeddb',
  'indexed_db',
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'loginstate',
  'login_state',
  'stateversion',
  'state_version',
]);

/** Recursively reject a request body carrying any login-state field name. */
export function hasForbiddenLoginStateField(value: unknown, depth = 0): boolean {
  if (depth > 6 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((entry) => hasForbiddenLoginStateField(entry, depth + 1));
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_LOGIN_STATE_FIELDS.has(key.toLowerCase())) return true;
    if (hasForbiddenLoginStateField(entry, depth + 1)) return true;
  }
  return false;
}

function errorStatus(error: unknown): RouteErrorStatus {
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  if (
    statusCode === 400 ||
    statusCode === 401 ||
    statusCode === 403 ||
    statusCode === 404 ||
    statusCode === 409 ||
    statusCode === 429
  ) {
    return statusCode;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/concurrency limit reached|concurrency.*limit/iu.test(message)) return 429;
  if (/not found/iu.test(message)) return 404;
  return 500;
}

function fail(c: JsonContext, error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  return c.json({ error: message }, errorStatus(error));
}

const HUMAN_ROLES = new Set(['owner', 'user', 'admin', 'operator']);

/** Fail-closed role classification (P1-1). Unknown / missing / empty role is not human. */
function isHumanRole(role: string | undefined): boolean {
  return role !== undefined && role !== '' && HUMAN_ROLES.has(role);
}

/** The domain shape accepted at the input boundary (P2-1): a bare hostname, no scheme/@/space. */
const DOMAIN_BINDING_PATTERN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

function validateDomainBindings(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '' || entry.length > 253) return null;
    // P2-1: reject whitespace, '@', schemes and other malformed strings, not just empty ones.
    const normalized = normalizeHostname(entry).toLowerCase();
    if (normalized === '' || !DOMAIN_BINDING_PATTERN.test(normalized.replace(/^\*\./u, ''))) {
      return null;
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

function rejectLoginState(c: JsonContext, body: unknown): Response | null {
  if (body !== null && hasForbiddenLoginStateField(body)) {
    return c.json(
      {
        error: '网站登录态不可查看或手动编辑，只能通过交互式登录产生',
        code: 'login_state_forbidden',
      },
      400,
    );
  }
  return null;
}

function ticketResponse(ticket: {
  ticket: string;
  sessionId: string;
  embedUrl: string;
  expiresAt: string;
  interactive: boolean;
}): Record<string, unknown> {
  return {
    ticket,
    sessionId: ticket.sessionId,
    embedUrl: ticket.embedUrl,
    expiresAt: ticket.expiresAt,
    interactive: ticket.interactive,
  };
}

export function registerBrowserAccountRoutes(api: Hono, deps: Dependencies): void {
  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: RouteErrorStatus) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    // Tenant + actor isolation (P1-2): the account store is bound to one workspace/owner.
    if (
      identity.workspaceId !== deps.config.workspaceId ||
      (deps.config.actorId !== undefined && identity.actorId !== deps.config.actorId)
    ) {
      return { identity: null, response: context.json({ error: 'forbidden' }, 403) };
    }
    // Fail-closed role (P1-1): an unknown / missing role is rejected entirely.
    if (!isHumanRole(identity.role) && identity.role !== 'agent') {
      return { identity: null, response: context.json({ error: 'forbidden' }, 403) };
    }
    return { identity, response: null };
  };

  /** Audit a rejected (403) mutating account action (P1-1). */
  const recordDenied = async (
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
        actorType: identity.role === 'agent' ? 'agent' : 'user',
        actorId: identity.actorId,
        action,
        targetKind: 'browser_account',
        targetKey,
        ...(meta === undefined ? {} : { meta }),
      })
      .catch(() => undefined);
  };

  /** Human-only gate for account mutations / login. Returns a 403 response or null. */
  const requireHuman = async (
    c: JsonContext,
    identity: { actorId: string; role: string },
    action: AccessAuditAction,
    targetKey: string,
  ): Promise<Response | null> => {
    if (isHumanRole(identity.role)) return null;
    await recordDenied(identity, action, targetKey, { reason: 'non_human' });
    return c.json({ error: '仅用户可操作网站账号环境' }, 403);
  };

  const notConfigured = (c: JsonContext): Response =>
    c.json({ error: 'browser capability is not configured' }, 503);

  api.get('/accounts', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const port = deps.browserAccount;
    if (port === undefined) return notConfigured(c);
    try {
      return c.json({ accounts: await port.list() });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.get('/accounts/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const port = deps.browserAccount;
    if (port === undefined) return notConfigured(c);
    try {
      const account = await port.describe(c.req.param('key'));
      if (account === null) return c.json({ error: '浏览器账号环境不存在' }, 404);
      return c.json({ account });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/accounts', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const port = deps.browserAccount;
    if (port === undefined) return notConfigured(c);
    {
      const identity = guard.identity as NonNullable<typeof guard.identity>;
      const denied = await requireHuman(c, identity, 'account.login', 'new');
      if (denied !== null) return denied;
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const rejected = rejectLoginState(c, body);
    if (rejected !== null) return rejected;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }
    const alias = body['alias'];
    if (typeof alias !== 'string' || alias.trim() === '' || alias.length > 100) {
      return c.json({ error: 'alias 不能为空且不超过 100 个字符' }, 400);
    }
    if (
      body['description'] !== undefined &&
      (typeof body['description'] !== 'string' || body['description'].length > 500)
    ) {
      return c.json({ error: 'description 必须是不超过 500 个字符的字符串' }, 400);
    }
    const domainBindings = validateDomainBindings(body['domainBindings']);
    if (domainBindings === null) {
      return c.json({ error: 'domainBindings 至少需要一个合法域名（最多 50 个）' }, 400);
    }
    const loginMethod = body['loginMethod'] ?? 'interactive_local';
    if (loginMethod !== 'interactive_local') {
      return c.json({ error: 'loginMethod 目前仅支持 interactive_local' }, 400);
    }
    try {
      const account = await port.createPending({
        alias: alias.trim(),
        ...(body['description'] === undefined
          ? {}
          : { description: body['description'] as string }),
        domainBindings,
        loginMethod: 'interactive_local',
      });
      return c.json({ account });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.patch('/accounts/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const port = deps.browserAccount;
    if (port === undefined) return notConfigured(c);
    {
      const identity = guard.identity as NonNullable<typeof guard.identity>;
      const denied = await requireHuman(c, identity, 'account.read', c.req.param('key'));
      if (denied !== null) return denied;
    }
    const key = c.req.param('key');
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const rejected = rejectLoginState(c, body);
    if (rejected !== null) return rejected;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }
    if (
      Object.prototype.hasOwnProperty.call(body, 'profileKey') &&
      body['profileKey'] !== key
    ) {
      return c.json({ error: 'profileKey 创建后永久不可变' }, 403);
    }
    if (body['alias'] !== undefined) {
      if (
        typeof body['alias'] !== 'string' ||
        body['alias'].trim() === '' ||
        body['alias'].length > 100
      ) {
        return c.json({ error: 'alias 不能为空且不超过 100 个字符' }, 400);
      }
    }
    if (
      body['description'] !== undefined &&
      (typeof body['description'] !== 'string' || body['description'].length > 500)
    ) {
      return c.json({ error: 'description 必须是不超过 500 个字符的字符串' }, 400);
    }
    let domainBindings: string[] | undefined;
    if (body['domainBindings'] !== undefined) {
      const parsed = validateDomainBindings(body['domainBindings']);
      if (parsed === null) {
        return c.json({ error: 'domainBindings 至少需要一个合法域名（最多 50 个）' }, 400);
      }
      domainBindings = parsed;
    }
    try {
      const account = await port.updateMetadata(key, {
        ...(body['alias'] === undefined ? {} : { alias: (body['alias'] as string).trim() }),
        ...(body['description'] === undefined
          ? {}
          : { description: body['description'] as string }),
        ...(domainBindings === undefined ? {} : { domainBindings }),
      });
      return c.json({ account });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/accounts/:key/verify', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const port = deps.browserAccount;
    if (port === undefined) return notConfigured(c);
    const identity = guard.identity as NonNullable<typeof guard.identity>;
    const denied = await requireHuman(c, identity, 'account.verify', c.req.param('key'));
    if (denied !== null) return denied;
    const body = await c.req.json().catch(() => null);
    const rejected = rejectLoginState(c, body);
    if (rejected !== null) return rejected;
    try {
      const result = await port.verify(c.req.param('key'), {
        actorType: identity.role === 'agent' ? 'agent' : 'user',
        actorId: identity.actorId,
      });
      return c.json(result);
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/accounts/:key/login', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const port = deps.browserAccount;
    if (port === undefined) return notConfigured(c);
    const identity = guard.identity as NonNullable<typeof guard.identity>;
    const denied = await requireHuman(c, identity, 'account.login', c.req.param('key'));
    if (denied !== null) return denied;
    const body = await c.req.json().catch(() => null);
    const rejected = rejectLoginState(c, body);
    if (rejected !== null) return rejected;
    try {
      const { ticket } = await port.requestLogin(c.req.param('key'), {
        actorType: identity.role === 'agent' ? 'agent' : 'user',
        actorId: identity.actorId,
      });
      return c.json(ticketResponse(ticket));
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/accounts/:key/revoke', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const port = deps.browserAccount;
    if (port === undefined) return notConfigured(c);
    const key = c.req.param('key');
    {
      const identity = guard.identity as NonNullable<typeof guard.identity>;
      const denied = await requireHuman(c, identity, 'account.login', key);
      if (denied !== null) return denied;
    }
    try {
      await port.revoke(key);
      return c.json({ ok: true, account: await port.describe(key) });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.delete('/accounts/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const port = deps.browserAccount;
    if (port === undefined) return notConfigured(c);
    const identity = guard.identity as NonNullable<typeof guard.identity>;
    const denied = await requireHuman(c, identity, 'account.delete', c.req.param('key'));
    if (denied !== null) return denied;
    const body = await c.req.json().catch(() => null);
    const rejected = rejectLoginState(c, body);
    if (rejected !== null) return rejected;
    try {
      await port.remove(c.req.param('key'), {
        actorType: identity.role === 'agent' ? 'agent' : 'user',
        actorId: identity.actorId,
      });
      return c.json({ ok: true });
    } catch (error) {
      return fail(c, error);
    }
  });
}

/** Convenience mount for callers that want a standalone `/accounts` app. */
export function createBrowserAccountRoutes(deps: Dependencies): Hono {
  const api = new Hono();
  registerBrowserAccountRoutes(api, deps);
  return api;
}
