import type { Hono } from 'hono';
import { scrubPatterns } from '@secondloop/core';
import type {
  AccessAuditAction,
  ProxyEgressKind,
  ProxyGlobalSettingsInput,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import type {
  CreateNodeParams,
  CreatePoolParams,
  UpdateNodeParams,
  UpdatePoolParams,
  SelfhostProxyStore,
} from '@secondloop/adapters-selfhost';

/**
 * The settings-centre "网络代理与反爬" HTTP routes (Issue #57 M4a).
 *
 * Mounted under `/api`. The REST shape is frozen with M4b (the front-end) and documented on the
 * issue; this module is a thin projection of {@link SelfhostProxyStore} plus request-shape
 * validation. Two hard rules:
 *
 * 1. **No credential ever appears in a response.** A node view carries only `hasCredential`;
 *    the request body's `credential` is written to the vault and dropped, never echoed.
 * 2. **Errors use the api-error shape** `{ error: <中文>, code }`; a store error carries both.
 *    An unexpected 500 is replaced by a fixed Chinese message (never a raw driver/stack text).
 */

type RouteErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 500;

interface JsonContext {
  json: (body: unknown, status?: RouteErrorStatus) => Response;
}

const HUMAN_ROLES = new Set(['owner', 'user', 'admin', 'operator']);

function classifyRole(role: string | undefined): 'user' | 'agent' | null {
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
  const status = errorStatus(error);
  // P1-1: never let an unexpected internal error (driver message, sql, path) reach the client.
  if (status === 500) {
    return c.json({ error: '代理服务内部错误，请稍后重试', code: 'proxy_internal_error' }, 500);
  }
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown }).code;
  const safe = scrubPatterns(message);
  return c.json(
    typeof code === 'string' ? { error: safe, code } : { error: safe },
    status,
  );
}

const EGRESS_KINDS: ReadonlySet<string> = new Set(['direct', 'node', 'pool']);

function readObjectBody(body: unknown): Record<string, unknown> | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

/** Parse the flattened `/settings` PUT body into the store's `ProxyGlobalSettingsInput`. */
function parseSettingsInput(
  body: Record<string, unknown>,
): { ok: true; value: ProxyGlobalSettingsInput } | { ok: false; error: string } {
  const value: ProxyGlobalSettingsInput = {};
  if (body['defaultEgressKind'] !== undefined) {
    const kind = body['defaultEgressKind'];
    if (typeof kind !== 'string' || !EGRESS_KINDS.has(kind)) {
      return { ok: false, error: 'defaultEgressKind 必须是 direct / node / pool' };
    }
    const targetId = body['defaultEgressTargetId'];
    if (targetId !== undefined && targetId !== null && typeof targetId !== 'string') {
      return { ok: false, error: 'defaultEgressTargetId 必须是字符串' };
    }
    value.defaultEgress = {
      kind: kind as ProxyEgressKind,
      ...(typeof targetId === 'string' && targetId !== '' ? { targetId } : {}),
    };
  }
  if (body['headfulModeAck'] !== undefined) {
    if (typeof body['headfulModeAck'] !== 'boolean') {
      return { ok: false, error: 'headfulModeAck 必须是布尔值' };
    }
    value.headfulModeAck = body['headfulModeAck'];
  }
  if (body['humanizeDefault'] !== undefined) {
    if (typeof body['humanizeDefault'] !== 'boolean') {
      return { ok: false, error: 'humanizeDefault 必须是布尔值' };
    }
    value.humanizeDefault = body['humanizeDefault'];
  }
  if (body['browserMaxConcurrency'] !== undefined) {
    const raw = body['browserMaxConcurrency'];
    if (raw === null) {
      value.browserMaxConcurrency = null;
    } else if (
      typeof raw !== 'number' ||
      !Number.isFinite(raw) ||
      !Number.isInteger(raw) ||
      raw < 1 ||
      raw > 8
    ) {
      return { ok: false, error: 'browserMaxConcurrency 必须是 1-8 的整数或 null' };
    } else {
      value.browserMaxConcurrency = raw;
    }
  }
  return { ok: true, value };
}

/** Strip the internal `nodeId` from a single-node probe response (the array keeps it). */
function probeResponse(outcome: {
  ok: boolean;
  latencyMs: number | null;
  stage: string;
  message?: string;
  exitIp?: string;
  checkedAt: string;
}): Record<string, unknown> {
  return {
    ok: outcome.ok,
    latencyMs: outcome.latencyMs,
    stage: outcome.stage,
    ...(outcome.message === undefined ? {} : { message: outcome.message }),
    ...(outcome.exitIp === undefined ? {} : { exitIp: outcome.exitIp }),
    checkedAt: outcome.checkedAt,
  };
}

export interface ProxyRouteOptions {
  /**
   * True when the deployment uses the local (host-network) browser adapter. The local browser
   * cannot honour node/pool tunnels or per-site proxy routing, so writes that request them are
   * rejected up front instead of failing later at session launch.
   */
  localEgressOnly?: boolean;
}

export function registerProxyRoutes(
  api: Hono,
  deps: Dependencies,
  options: ProxyRouteOptions = {},
): void {
  const store = (): SelfhostProxyStore | null => deps.proxy ?? null;
  const adapter = deps.config.modules?.browser?.adapter;
  const localEgressOnly =
    options.localEgressOnly ??
    deps.localEgressOnly ??
    (deps.config.desktop !== undefined || adapter === 'local');

  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: RouteErrorStatus) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    if (identity.workspaceId !== deps.config.workspaceId) {
      return { identity: null, response: context.json({ error: 'forbidden' }, 403) };
    }
    if (classifyRole(identity.role) === null) {
      return { identity: null, response: context.json({ error: 'forbidden' }, 403) };
    }
    return { identity, response: null };
  };

  const recordAudit = async (
    identity: { actorId: string; role: string | undefined },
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
        targetKind: 'proxy',
        targetKey,
        ...(meta === undefined ? {} : { meta }),
      })
      .catch(() => undefined);
  };

  /** P1-2: proxy mutations are human-only; an agent role is rejected with 403. */
  const requireHuman = async (
    c: JsonContext,
    identity: { actorId: string; role: string | undefined },
    action: AccessAuditAction,
    targetKey: string,
  ): Promise<Response | null> => {
    if (classifyRole(identity.role) === 'user') return null;
    await recordAudit(identity, action, targetKey, { reason: 'non_human' });
    return c.json({ error: '仅用户可修改代理设置', code: 'proxy_forbidden' }, 403);
  };

  const notConfigured = (c: JsonContext): Response =>
    c.json({ error: '代理存储尚未配置', code: 'proxy_not_configured' }, 500);

  // Guard helper that pairs identity + store presence.
  const guard = async (c: {
    req: { raw: Request };
    json: (body: unknown, status?: RouteErrorStatus) => Response;
  }): Promise<
    | { ok: true; identity: { actorId: string; role: string | undefined }; store: SelfhostProxyStore }
    | { ok: false; response: Response }
  > => {
    const identityCheck = await requireIdentity(c);
    if (identityCheck.response !== null) return { ok: false, response: identityCheck.response };
    const proxyStore = store();
    if (proxyStore === null) return { ok: false, response: notConfigured(c) };
    return {
      ok: true,
      identity: identityCheck.identity as { actorId: string; role: string | undefined },
      store: proxyStore,
    };
  };

  // ----- overview ---------------------------------------------------------
  api.get('/proxy/overview', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    try {
      const [settings, nodes, pools, rules, trust] = await Promise.all([
        g.store.getGlobalSettings(deps.config.workspaceId),
        g.store.listNodes(deps.config.workspaceId),
        g.store.listPools(deps.config.workspaceId),
        g.store.listRules(deps.config.workspaceId),
        g.store.listTrust(deps.config.workspaceId),
      ]);
      await recordAudit(g.identity, 'proxy.list', 'overview');
      return c.json({ settings, nodes, pools, rules, trust, localEgressOnly });
    } catch (error) {
      return fail(c, error);
    }
  });

  // ----- nodes ------------------------------------------------------------
  api.get('/proxy/nodes', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    try {
      const nodes = await g.store.listNodes(deps.config.workspaceId);
      await recordAudit(g.identity, 'proxy.list', 'nodes');
      return c.json(nodes);
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/proxy/nodes', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    const body = readObjectBody(await c.req.json().catch(() => null));
    if (body === null) return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    const denied = await requireHuman(c, g.identity, 'proxy.create', 'new');
    if (denied !== null) return denied;
    try {
      const node = await g.store.createNode(deps.config.workspaceId, body as unknown as CreateNodeParams);
      await recordAudit(g.identity, 'proxy.create', node.id);
      return c.json(node);
    } catch (error) {
      return fail(c, error);
    }
  });

  api.patch('/proxy/nodes/:id', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    const body = readObjectBody(await c.req.json().catch(() => null));
    if (body === null) return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    const id = c.req.param('id');
    const denied = await requireHuman(c, g.identity, 'proxy.update', id);
    if (denied !== null) return denied;
    try {
      const { node, warnings } = await g.store.updateNode(
        deps.config.workspaceId,
        id,
        body as unknown as UpdateNodeParams,
      );
      await recordAudit(g.identity, 'proxy.update', node.id);
      return c.json(warnings.length > 0 ? { ...node, warnings } : node);
    } catch (error) {
      return fail(c, error);
    }
  });

  api.delete('/proxy/nodes/:id', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    const id = c.req.param('id');
    const denied = await requireHuman(c, g.identity, 'proxy.delete', id);
    if (denied !== null) return denied;
    try {
      const { warnings } = await g.store.deleteNode(deps.config.workspaceId, id);
      await recordAudit(g.identity, 'proxy.delete', id);
      return c.json({ ok: true, warnings });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/proxy/nodes/:id/test', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    const id = c.req.param('id');
    const denied = await requireHuman(c, g.identity, 'proxy.test', id);
    if (denied !== null) return denied;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const probeUrl = body['probeUrl'];
    if (probeUrl !== undefined && typeof probeUrl !== 'string') {
      return c.json({ error: 'probeUrl 必须是字符串' }, 400);
    }
    try {
      const outcome = await g.store.testNode(deps.config.workspaceId, id, {
        ...(typeof probeUrl === 'string' && probeUrl !== '' ? { probeUrl } : {}),
      });
      await recordAudit(g.identity, 'proxy.test', id);
      return c.json(probeResponse(outcome));
    } catch (error) {
      return fail(c, error);
    }
  });

  // ----- pools ------------------------------------------------------------
  api.get('/proxy/pools', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    try {
      const pools = await g.store.listPools(deps.config.workspaceId);
      await recordAudit(g.identity, 'proxy.list', 'pools');
      return c.json(pools);
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/proxy/pools', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    const body = readObjectBody(await c.req.json().catch(() => null));
    if (body === null) return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    const denied = await requireHuman(c, g.identity, 'proxy.create', 'new');
    if (denied !== null) return denied;
    try {
      const pool = await g.store.createPool(deps.config.workspaceId, body as unknown as CreatePoolParams);
      await recordAudit(g.identity, 'proxy.create', pool.id);
      return c.json(pool);
    } catch (error) {
      return fail(c, error);
    }
  });

  api.patch('/proxy/pools/:id', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    const body = readObjectBody(await c.req.json().catch(() => null));
    if (body === null) return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    const id = c.req.param('id');
    const denied = await requireHuman(c, g.identity, 'proxy.update', id);
    if (denied !== null) return denied;
    try {
      const pool = await g.store.updatePool(
        deps.config.workspaceId,
        id,
        body as unknown as UpdatePoolParams,
      );
      await recordAudit(g.identity, 'proxy.update', pool.id);
      return c.json(pool);
    } catch (error) {
      return fail(c, error);
    }
  });

  api.delete('/proxy/pools/:id', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    const id = c.req.param('id');
    const denied = await requireHuman(c, g.identity, 'proxy.delete', id);
    if (denied !== null) return denied;
    try {
      const { warnings } = await g.store.deletePool(deps.config.workspaceId, id);
      await recordAudit(g.identity, 'proxy.delete', id);
      return c.json({ ok: true, warnings });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/proxy/pools/:id/test', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    const id = c.req.param('id');
    const denied = await requireHuman(c, g.identity, 'proxy.test', id);
    if (denied !== null) return denied;
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const probeUrl = body['probeUrl'];
    if (probeUrl !== undefined && typeof probeUrl !== 'string') {
      return c.json({ error: 'probeUrl 必须是字符串' }, 400);
    }
    try {
      const outcome = await g.store.testPool(deps.config.workspaceId, id, {
        ...(typeof probeUrl === 'string' && probeUrl !== '' ? { probeUrl } : {}),
      });
      await recordAudit(g.identity, 'proxy.test', id);
      return c.json(outcome);
    } catch (error) {
      return fail(c, error);
    }
  });

  // ----- rules ------------------------------------------------------------
  //
  // Site rules only. The workspace default egress / headful intent / global pacing live in
  // `browser_antibot_settings` behind `/proxy/settings` (single source of truth): a second copy
  // of the default here is what the convergence removed, so a `scope='global'` row is a 400
  // rather than something to persist.
  api.get('/proxy/rules', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    try {
      const rules = await g.store.listRules(deps.config.workspaceId);
      await recordAudit(g.identity, 'proxy.list', 'rules');
      return c.json(rules);
    } catch (error) {
      return fail(c, error);
    }
  });

  api.put('/proxy/rules', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    const body = readObjectBody(await c.req.json().catch(() => null));
    if (body === null) return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    const incoming = body['rules'];
    if (!Array.isArray(incoming)) return c.json({ error: 'rules 必须是数组' }, 400);
    const hasGlobal = incoming.some(
      (rule) =>
        rule !== null &&
        typeof rule === 'object' &&
        (rule as Record<string, unknown>)['scope'] === 'global',
    );
    if (hasGlobal) return c.json({ error: '全局默认出口请用设置接口' }, 400);
    const denied = await requireHuman(c, g.identity, 'proxy.update', 'rules');
    if (denied !== null) return denied;
    const isLocalModeViolatingRule = (rule: unknown): rule is Record<string, unknown> =>
      rule !== null &&
      typeof rule === 'object' &&
      !Array.isArray(rule) &&
      (rule as Record<string, unknown>)['enabled'] !== false &&
      (rule as Record<string, unknown>)['targetKind'] !== 'direct';
    const violatingIncoming = incoming.filter(isLocalModeViolatingRule);
    if (localEgressOnly && violatingIncoming.length > 0) {
      try {
        const existingRules = await g.store.listRules(deps.config.workspaceId);
        const existingViolating = existingRules.filter(
          (rule) => rule.enabled !== false && rule.targetKind !== 'direct',
        );
        const consumed = new Set<string>();
        const ruleIdentity = (rule: {
          scope?: unknown;
          pattern?: unknown;
          targetKind?: unknown;
          targetId?: unknown;
        }): string =>
          JSON.stringify([
            rule.scope,
            typeof rule.pattern === 'string' ? rule.pattern.trim() : '',
            rule.targetKind,
            typeof rule.targetId === 'string' ? rule.targetId : null,
          ]);
        for (const incomingRule of violatingIncoming) {
          const incomingId =
            typeof incomingRule['id'] === 'string' && incomingRule['id'] !== ''
              ? incomingRule['id']
              : null;
          const matchIndex =
            incomingId !== null
              ? existingViolating.findIndex(
                  (rule) => rule.id === incomingId && !consumed.has(rule.id),
                )
              : existingViolating.findIndex(
                  (rule) =>
                    !consumed.has(rule.id) &&
                    ruleIdentity({
                      scope: rule.scope,
                      pattern: rule.pattern,
                      targetKind: rule.targetKind,
                      targetId: rule.targetId,
                    }) === ruleIdentity(incomingRule),
                );
          const existing = matchIndex >= 0 ? existingViolating[matchIndex] : undefined;
          if (
            existing === undefined ||
            ruleIdentity({
              scope: existing.scope,
              pattern: existing.pattern,
              targetKind: existing.targetKind,
              targetId: existing.targetId,
            }) !== ruleIdentity(incomingRule)
          ) {
            return c.json(
              {
                error: '桌面端暂未支持按站点隧道转发，请保持本机直连',
                code: 'egress_unsupported_in_local_mode',
              },
              409,
            );
          }
          consumed.add(existing.id);
        }
      } catch (error) {
        return fail(c, error);
      }
    }
    try {
      const rules = await g.store.replaceRules(deps.config.workspaceId, incoming);
      await recordAudit(g.identity, 'proxy.update', 'rules');
      return c.json(rules);
    } catch (error) {
      return fail(c, error);
    }
  });

  // ----- global settings --------------------------------------------------
  api.get('/proxy/settings', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    try {
      const settings = await g.store.getGlobalSettings(deps.config.workspaceId);
      await recordAudit(g.identity, 'proxy.list', 'settings');
      return c.json(settings);
    } catch (error) {
      return fail(c, error);
    }
  });

  api.put('/proxy/settings', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    const body = readObjectBody(await c.req.json().catch(() => null));
    if (body === null) return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    const parsed = parseSettingsInput(body);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const denied = await requireHuman(c, g.identity, 'proxy.update', 'settings');
    if (denied !== null) return denied;
    if (
      localEgressOnly &&
      parsed.value.defaultEgress !== undefined &&
      parsed.value.defaultEgress.kind !== 'direct'
    ) {
      return c.json(
        {
          error: '桌面端暂未支持容器隧道转发，请保持本机直连',
          code: 'egress_unsupported_in_local_mode',
        },
        409,
      );
    }
    try {
      const settings = await g.store.putGlobalSettings(deps.config.workspaceId, parsed.value);
      // Apply the effective ceiling immediately: raising it wakes queued sessions, lowering it
      // only gates new acquisitions and never kills already-running containers (Issue #158).
      const effectiveMax =
        settings.effectiveBrowserMaxConcurrency ??
        settings.browserMaxConcurrency ??
        deps.config.browserMaxConcurrency;
      deps.browserProvider?.setMaxConcurrency?.(effectiveMax);
      await recordAudit(g.identity, 'proxy.update', 'settings');
      return c.json(settings);
    } catch (error) {
      return fail(c, error);
    }
  });

  // ----- device trust -----------------------------------------------------
  api.post('/proxy/trust/:domain/clear', async (c) => {
    const g = await guard(c);
    if (!g.ok) return g.response;
    const domain = c.req.param('domain');
    const denied = await requireHuman(c, g.identity, 'proxy.trust.invalidate', domain);
    if (denied !== null) return denied;
    try {
      await g.store.clearTrust(deps.config.workspaceId, domain);
      await recordAudit(g.identity, 'proxy.trust.invalidate', domain);
      return c.json({ ok: true });
    } catch (error) {
      return fail(c, error);
    }
  });
}
