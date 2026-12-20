import type { Hono } from 'hono';
import { normalizeBlackboard, type SecretVaultPort } from '@secondloop/core';
import { SecretVersionConflictError } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';

/**
 * The controlled-secret HTTP surface (Issue #33 §2.3).
 *
 * Shared sensitive parameters are physically isolated from the draft blackboard: the draft
 * holds only a `SecretRef` pointer, so the normal `GET /workbench` / `mutateDraft` responses
 * can never expose a value. These three routes are the *only* read/write path to the
 * plaintext, and each is identity-guarded:
 *
 * - `POST /workbench/secrets/reveal` — decrypt one secret for the operator's trusted UI
 *   (`Cache-Control: no-store`, value never logged).
 * - `PUT /workbench/secrets/:vaultId` — write/replace a secret via the vault (CAS-aware).
 * - `DELETE /workbench/secrets/:vaultId` — idempotent vault delete.
 *
 * This module is registered by WP5; it deliberately does not touch `routes.ts`, so the mount
 * point stays a single line: `registerSecretRoutes(api, deps)`.
 */

/** Hard ceiling on a secret value (bytes, UTF-8). A shared param is a short scalar, not a blob. */
const MAX_SECRET_VALUE_BYTES = 32 * 1024;

/** Status code type Hono's `json` accepts for the guard helper's pre-baked 401 body. */
type GuardContext = {
  req: { raw: Request };
  json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500) => Response;
};

export function registerSecretRoutes(api: Hono, deps: Dependencies): void {
  const requireIdentity = async (context: GuardContext) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    // Tenant isolation (R2-P1-1): these routes act on this deployment's single workspace.
    if (identity.workspaceId !== deps.config.workspaceId) {
      return { identity: null, response: context.json({ error: 'forbidden' }, 403) };
    }
    return { identity, response: null };
  };

  /** The deployment's single self-hosted vault; absent only in hand-built test deps. */
  const vaultOf = (): SecretVaultPort | undefined => deps.secretVault;

  const HUMAN_ROLES = new Set(['owner', 'user', 'admin', 'operator']);
  const isHuman = (role: string | undefined): boolean =>
    role !== undefined && role !== '' && HUMAN_ROLES.has(role);
  /** P2-3: the workbench-secret surface must not touch environment-variable vault entries. */
  const isEnvVaultId = (vaultId: string): boolean => vaultId.startsWith('env.');

  /**
   * Which workflow a reveal is about. An explicit `graphId` wins; without one, the
   * workspace's most recently updated workflow (same rule `/workbench` uses). Resolved here
   * rather than imported from `workbench-routes` so this module does not couple to a file
   * other work packets edit.
   */
  const resolveGraphId = async (requested: string | undefined): Promise<string | null> => {
    if (requested !== undefined && requested !== '') return requested;
    const latest = await deps.workflows.latest(deps.config.workspaceId);
    return latest === null ? null : latest.graphId;
  };

  api.post('/workbench/secrets/reveal', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    // A decrypted value must never be stored by any cache along the way.
    c.header('Cache-Control', 'no-store');

    const vault = vaultOf();
    if (vault === undefined) return c.json({ error: 'secret vault unavailable' }, 503);

    if (!isHuman(guard.identity.role)) {
      return c.json({ error: '仅用户可查看共享敏感参数' }, 403);
    }

    const body = (await c.req.json().catch(() => null)) as
      | { graphId?: unknown; key?: unknown }
      | null;
    const key = typeof body?.key === 'string' && body.key !== '' ? body.key : undefined;
    if (key === undefined) return c.json({ error: 'key is required' }, 400);
    const graphId =
      typeof body?.graphId === 'string' && body.graphId !== '' ? body.graphId : undefined;

    // Resolve the draft's current pointer. A missing workflow / draft / ref is not an error:
    // it resolves to `{ value: null }`, the same shape an undo-resurrected but deleted vault
    // yields, so the UI degrades to "待填写" instead of 404ing mid-edit.
    const resolvedGraphId = await resolveGraphId(graphId);
    if (resolvedGraphId === null) return c.json({ value: null });
    const draft = await deps.workbench.load(deps.config.workspaceId, resolvedGraphId);
    if (draft === null) return c.json({ value: null });

    // Minimal audit hint: actor / workspace / graph / key only — never the plaintext.
    console.info('[audit] shared secret reveal', {
      actorId: guard.identity.actorId,
      workspaceId: deps.config.workspaceId,
      graphId: resolvedGraphId,
      key,
    });

    const blackboard = normalizeBlackboard(draft.blackboard);
    const ref = blackboard.secretRefs[key];
    if (ref === undefined) return c.json({ value: null });
    // R2-P1-1: an `env.*` pointer must never be readable through the shared-secret surface.
    if (isEnvVaultId(ref.vaultId)) {
      return c.json(
        { error: '不得通过共享参数接口读取环境变量', code: 'forbidden_namespace' },
        403,
      );
    }

    const value = await vault.get(deps.config.workspaceId, ref.vaultId);
    // An empty stored string reads back as "not filled"; the wire shape stays `{ value }`.
    return c.json({ value: value === null || value === '' ? null : value });
  });

  api.put('/workbench/secrets/:vaultId', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    c.header('Cache-Control', 'no-store');

    const vault = vaultOf();
    if (vault === undefined) return c.json({ error: 'secret vault unavailable' }, 503);

    const vaultId = c.req.param('vaultId');
    if (typeof vaultId !== 'string' || vaultId === '') {
      return c.json({ error: 'vaultId is required' }, 400);
    }
    // P2-3: never let this shared-secret surface read or mutate an environment vault entry.
    if (!isHuman(guard.identity.role)) {
      return c.json({ error: '仅用户可写入共享敏感参数' }, 403);
    }
    if (isEnvVaultId(vaultId)) {
      return c.json({ error: '不得通过共享参数接口操作环境变量', code: 'forbidden_namespace' }, 403);
    }

    const body = (await c.req.json().catch(() => null)) as
      | { graphId?: unknown; key?: unknown; value?: unknown; expectedVersion?: unknown }
      | null;
    if (typeof body?.value !== 'string') return c.json({ error: 'value must be a string' }, 400);
    if (Buffer.byteLength(body.value, 'utf8') > MAX_SECRET_VALUE_BYTES) {
      return c.json({ error: `value exceeds ${String(MAX_SECRET_VALUE_BYTES)} bytes` }, 413);
    }
    const expectedVersion =
      typeof body.expectedVersion === 'number' && Number.isFinite(body.expectedVersion)
        ? body.expectedVersion
        : undefined;

    // Audit (no value): which actor changed which secret key on which graph.
    console.info('[audit] shared secret write', {
      actorId: guard.identity.actorId,
      workspaceId: deps.config.workspaceId,
      graphId: typeof body?.graphId === 'string' ? body.graphId : null,
      key: typeof body?.key === 'string' ? body.key : null,
    });

    // An empty string is "not filled", the same meaning `reveal` gives it: clear the vault
    // row instead of storing an empty secret, so reveal (`{value:null}`), describe (`null`)
    // and this response (`filled:false`) all agree.
    if (body.value === '') {
      await vault.delete(deps.config.workspaceId, vaultId);
      return c.json({ filled: false, version: 0, vaultId });
    }

    // Only the vault is written here. The draft's `secretRefs` metadata is updated by the
    // client through the existing mutations path (see the WP1 report), which keeps this route
    // free of the draft revision CAS and trivially idempotent to retry.
    try {
      const ref = await vault.put({
        workspaceId: deps.config.workspaceId,
        vaultId,
        value: body.value,
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      });
      return c.json({ filled: true, version: ref.version, vaultId: ref.vaultId });
    } catch (error) {
      if (error instanceof SecretVersionConflictError) {
        return c.json({ error: 'version conflict' }, 409);
      }
      throw error;
    }
  });

  api.delete('/workbench/secrets/:vaultId', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    c.header('Cache-Control', 'no-store');

    const vault = vaultOf();
    if (vault === undefined) return c.json({ error: 'secret vault unavailable' }, 503);

    const vaultId = c.req.param('vaultId');
    if (typeof vaultId !== 'string' || vaultId === '') {
      return c.json({ error: 'vaultId is required' }, 400);
    }
    // P2-3: same namespace isolation for delete.
    if (!isHuman(guard.identity.role)) {
      return c.json({ error: '仅用户可删除共享敏感参数' }, 403);
    }
    if (isEnvVaultId(vaultId)) {
      return c.json({ error: '不得通过共享参数接口操作环境变量', code: 'forbidden_namespace' }, 403);
    }

    // Idempotent: deleting an absent secret is a no-op. A later reveal of an undo-restored
    // pointer simply resolves to `{ value: null }`.
    await vault.delete(deps.config.workspaceId, vaultId);
    return c.json({ ok: true });
  });
}
