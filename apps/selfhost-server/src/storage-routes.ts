import type { Hono } from 'hono';
import type { RetentionPolicy, SetRetentionParams } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { defaultRetentionPolicy } from './run-maintenance.js';

/**
 * The storage settings centre's four routes (Issue #52).
 *
 * They sit on top of `deps.runMaintenance`: the usage read, the retention policy read/write,
 * and an explicit cleanup trigger. The hourly sweep and this on-demand trigger run the exact
 * same functions, so a "clean up now" cannot delete anything the background sweep would keep.
 */

/** Distinct from `undefined` (field absent), so an illegal value can become a 400. */
const INVALID = Symbol('invalid-number');

/**
 * Read an optional non-negative integer field. `undefined` = absent (leave as-is), `null` =
 * explicit clear, a number = the new value, `INVALID` = a negative/decimal/non-numeric token
 * the caller must reject with 400 rather than silently ignore.
 */
function readOptionalInt(
  body: Record<string, unknown>,
  key: string,
): number | null | undefined | typeof INVALID {
  if (!(key in body)) return undefined;
  const value = body[key];
  if (value === null) return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  return INVALID;
}

function readOptionalBool(
  body: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = body[key];
  return typeof value === 'boolean' ? value : undefined;
}

export function registerStorageRoutes(api: Hono, deps: Dependencies): void {
  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    return { identity, response: null };
  };

  /** Formal-artifact bytes, temp-workdir bytes and history-run count for the settings centre. */
  api.get('/storage/usage', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    return c.json(await deps.runMaintenance.usage(deps.config.workspaceId));
  });

  /**
   * The effective retention policy for a scope. `?graphId=` narrows to one workflow; without
   * it the workspace-global default is returned. When nothing has been saved yet the built-in
   * default (keep 50 / 30 days) is returned so the UI always has concrete numbers to show.
   */
  api.get('/storage/retention', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const graphId = c.req.query('graphId');
    const policy = await deps.runMaintenance.retention.getRetention(
      deps.config.workspaceId,
      graphId === undefined || graphId === '' ? undefined : graphId,
    );
    return c.json((policy ?? defaultRetentionPolicy(deps.config.workspaceId)) satisfies RetentionPolicy);
  });

  /**
   * Create or update a policy. `graphId` in the body targets a per-workflow override; omitting
   * it writes the workspace-global default. Any field omitted from the body is left as-is.
   */
  api.put('/storage/retention', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const graphId = typeof body['graphId'] === 'string' ? body['graphId'] : undefined;

    const keepLastN = readOptionalInt(body, 'keepLastN');
    const keepDays = readOptionalInt(body, 'keepDays');
    const workdirSuccessTtlHours = readOptionalInt(body, 'workdirSuccessTtlHours');
    const workdirFailTtlHours = readOptionalInt(body, 'workdirFailTtlHours');
    const permanent = readOptionalBool(body, 'permanent');
    const autoPruneEnabled = readOptionalBool(body, 'autoPruneEnabled');

    // A negative, fractional or non-numeric integer token is bad input, not "omit the field".
    // Silently dropping it let a typo (`keepDays: -1`) look saved while the old window stayed.
    if (
      keepLastN === INVALID ||
      keepDays === INVALID ||
      workdirSuccessTtlHours === INVALID ||
      workdirFailTtlHours === INVALID
    ) {
      return c.json(
        { error: '保留策略的整数项必须是非负整数', code: 'invalid_retention_value' },
        400,
      );
    }

    // Guard the destructive combination: with the sweep on and *both* windows 0/unset there
    // is no limit, so the next pass would clear every non-locked run. Evaluate against the
    // effective policy (patch merged over the stored/default one) so a partial update that
    // merely flips the switch is judged by what it actually leaves behind.
    const current =
      (await deps.runMaintenance.retention.getRetention(deps.config.workspaceId, graphId)) ??
      defaultRetentionPolicy(deps.config.workspaceId);
    const effectiveKeepLastN = keepLastN === undefined ? current.keepLastN : keepLastN;
    const effectiveKeepDays = keepDays === undefined ? current.keepDays : keepDays;
    const effectiveAutoPrune = autoPruneEnabled ?? current.autoPruneEnabled;
    const zeroOrUnset = (value: number | null): boolean => value === null || value === 0;
    if (effectiveAutoPrune && zeroOrUnset(effectiveKeepLastN) && zeroOrUnset(effectiveKeepDays)) {
      return c.json(
        {
          error: '自动清理开启时，保留次数与保留天数不能同时为 0 或留空，否则会清空全部历史',
          code: 'retention_wipes_all',
        },
        400,
      );
    }

    const params: SetRetentionParams = {
      workspaceId: deps.config.workspaceId,
      ...(graphId === undefined || graphId === '' ? {} : { graphId }),
      ...(keepLastN === undefined ? {} : { keepLastN }),
      ...(keepDays === undefined ? {} : { keepDays }),
      // The TTLs are non-nullable on the port: a `null` here means "not provided" rather than
      // "clear", so it is dropped instead of being sent as a value.
      ...(workdirSuccessTtlHours === undefined || workdirSuccessTtlHours === null
        ? {}
        : { workdirSuccessTtlHours }),
      ...(workdirFailTtlHours === undefined || workdirFailTtlHours === null
        ? {}
        : { workdirFailTtlHours }),
      ...(permanent === undefined ? {} : { permanent }),
      ...(autoPruneEnabled === undefined ? {} : { autoPruneEnabled }),
    };
    const policy = await deps.runMaintenance.retention.setRetention(params);
    return c.json(policy satisfies RetentionPolicy);
  });

  /**
   * Run one cleanup pass on demand. `temp_dirs` reaps settled runs' workdirs past their TTL;
   * `expired_runs` deletes runs past their workflow policy (favorite/locked are always kept).
   * Both return the same `{ runsDeleted, objectsDeleted, bytesFreed }` shape the sweep does.
   */
  api.post('/storage/cleanup', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const body = (await c.req.json().catch(() => ({}))) as { mode?: unknown };
    const mode = body.mode;
    if (mode !== 'temp_dirs' && mode !== 'expired_runs') {
      return c.json({ error: "mode must be 'temp_dirs' or 'expired_runs'" }, 400);
    }
    const result =
      mode === 'temp_dirs'
        ? await deps.runMaintenance.pruneTempDirs(new Date(), deps.config.workspaceId)
        : await deps.runMaintenance.pruneExpiredRuns(new Date(), deps.config.workspaceId);
    return c.json(result);
  });
}
