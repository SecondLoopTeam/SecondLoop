import { and, eq } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import type { ProviderProtocol, ProviderRole } from '@secondloop/core';
import { providerCredentials } from '@secondloop/db/schema';
import { decryptSecret, encryptSecret } from './credential-crypto.js';

/**
 * The one place a model credential is resolved.
 *
 * Before this, the gateway, the agent and the executors each read a config slice that was
 * frozen at boot. That made the settings dialog a lie: saving a key would have needed a
 * process restart, and the operator had no way to know. Resolving through a function means
 * a save is live on the next call, with no restart and no cache to invalidate.
 *
 * Precedence is database over environment. Environment variables stay as the initial value
 * so an existing deployment keeps working with no settings row at all — which is also what
 * `source: 'env'` reports in the dialog.
 */

export interface ResolvedModel {
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  advancedParams: Record<string, unknown>;
  /**
   * Whether this model can read images (Issue #25 Cap1). `unknown` when never probed, when
   * the probe could not classify, or for a role that is never probed (only `agent` is).
   */
  supportsVision: SupportsVision;
}

/** The three-state vision verdict, shared by the credential, wire and UI layers. */
export type SupportsVision = 'true' | 'false' | 'unknown';

export interface CredentialEnvDefaults {
  baseUrl: string;
  apiKey: string;
  model: string;
  imageModel: string;
}

export interface CredentialResolver {
  /** The effective configuration for a role, or null when the role has no usable key. */
  resolve(role: ProviderRole): Promise<ResolvedModel | null>;
  /**
   * What the settings dialog renders: never the key itself, only whether one exists and
   * where it came from.
   */
  describe(role: ProviderRole): Promise<{
    protocol: ProviderProtocol;
    baseUrl: string;
    defaultModel: string;
    hasApiKey: boolean;
    source: 'env' | 'ui';
    inheritAgent: boolean;
    supportsVision: SupportsVision;
    advancedParams: Record<string, unknown>;
  }>;
  /**
   * Persist a configuration change.
   *
   * Returns whether the effective configuration (endpoint, protocol, model name, or the
   * key itself) actually changed. The caller uses that to decide whether a stale vision
   * verdict was invalidated and must be re-probed. An omitted `supportsVision` preserves
   * the stored verdict when nothing changed and resets it to `unknown` when something did.
   */
  save(params: {
    role: ProviderRole;
    protocol: ProviderProtocol;
    baseUrl: string;
    defaultModel: string;
    apiKey?: string;
    inheritAgent?: boolean;
    advancedParams?: Record<string, unknown>;
    supportsVision?: SupportsVision;
  }): Promise<{ configChanged: boolean }>;
  /** Persist only a freshly probed vision verdict for a role. */
  setSupportsVision(role: ProviderRole, supportsVision: SupportsVision): Promise<void>;
  /** Whether every role the workbench needs is usable. `agent` is the only hard one. */
  ready(): Promise<{ agent: boolean; fastText: boolean; image: boolean }>;
}

/** Narrow a stored/probed value to the three-state verdict, defaulting to `unknown`. */
function asSupportsVision(value: unknown): SupportsVision {
  return value === 'true' || value === 'false' ? value : 'unknown';
}

/** Decrypt without throwing; a corrupt ciphertext is treated as "changed" by the caller. */
function safeDecrypt(secret: string, ciphertext: string): string | null {
  try {
    return decryptSecret(secret, ciphertext);
  } catch {
    return null;
  }
}

export function createCredentialResolver(params: {
  db: PgDatabase<any>;
  workspaceId: string;
  signingSecret: string;
  env: CredentialEnvDefaults;
}): CredentialResolver {
  const { db, workspaceId, signingSecret, env } = params;

  const rowFor = async (role: ProviderRole) => {
    const rows = await db
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.workspaceId, workspaceId))
      .limit(10);
    return rows.find((row) => row.provider === role) ?? null;
  };

  const envModelFor = (role: ProviderRole): string => {
    if (role === 'image') return env.imageModel;
    // `fast_text` falls back to the agent model when it is not separately configured —
    // that is what "未配置时自动使用 Agent 模型" means, and it is why the role is optional.
    return env.model;
  };

  return {
    async describe(role) {
      const row = await rowFor(role);
      if (row === null) {
        return {
          protocol: 'openai',
          baseUrl: env.baseUrl,
          defaultModel: envModelFor(role),
          hasApiKey: env.apiKey !== '',
          source: 'env',
          inheritAgent: false,
          supportsVision: 'unknown',
          advancedParams: {},
        };
      }
      return {
        protocol: row.protocol as ProviderProtocol,
        baseUrl: row.baseUrl,
        defaultModel: row.defaultModel,
        hasApiKey: row.apiKeyCiphertext !== '',
        source: 'ui',
        inheritAgent: row.inheritAgent,
        supportsVision: asSupportsVision(row.supportsVision),
        advancedParams: (row.advancedParamsJson ?? {}) as Record<string, unknown>,
      };
    },

    async resolve(role) {
      const row = await rowFor(role);

      // `fast_text` and `image` may be told to reuse the agent's endpoint and key. Resolve
      // the agent first so the inheritance has something to inherit, and keep the role's
      // own model name — the whole point of "沿用 Agent 参数（仅指定模型）".
      if (row !== null && row.inheritAgent && role !== 'agent') {
        const agent = await this.resolve('agent');
        if (agent === null) return null;
        return {
          ...agent,
          model: row.defaultModel === '' ? envModelFor(role) : row.defaultModel,
          advancedParams: (row.advancedParamsJson ?? {}) as Record<string, unknown>,
        };
      }

      const baseUrl = row?.baseUrl ?? env.baseUrl;
      // An empty ciphertext is "saved without a key", which `describe` already reports as
      // `hasApiKey: false`. Decrypting it threw instead, and because `readSettings` resolves
      // every role, one keyless row took the whole settings screen down with a 500 — the
      // screen you would use to fix it.
      const apiKey =
        row === null
          ? env.apiKey
          : row.apiKeyCiphertext === ''
            ? ''
            : decryptSecret(signingSecret, row.apiKeyCiphertext);
      // An empty key is "not configured", not "configured with nothing": the dialog must be
      // able to say so, and the workbench blocks the run instead of letting it 401.
      if (apiKey === '' || baseUrl === '') return null;

      return {
        protocol: (row?.protocol ?? 'openai') as ProviderProtocol,
        baseUrl,
        apiKey,
        model: row?.defaultModel === undefined || row.defaultModel === '' ? envModelFor(role) : row.defaultModel,
        advancedParams: (row?.advancedParamsJson ?? {}) as Record<string, unknown>,
        supportsVision: asSupportsVision(row?.supportsVision),
      };
    },

    async save(params) {
      const existing = await rowFor(params.role);
      // An omitted or empty key keeps the stored ciphertext: retyping a key to change a
      // model name would otherwise silently wipe it.
      const providedKey = params.apiKey !== undefined && params.apiKey !== '' ? params.apiKey : undefined;
      const ciphertext =
        providedKey === undefined ? (existing?.apiKeyCiphertext ?? '') : encryptSecret(signingSecret, providedKey);

      // "Actually changed" includes the decrypted key: an operator who retypes the same key
      // changed nothing, and resetting the vision verdict for that would be wrong.
      const keyChanged =
        providedKey !== undefined &&
        (existing === null ||
          existing.apiKeyCiphertext === '' ||
          safeDecrypt(signingSecret, existing.apiKeyCiphertext) !== providedKey);
      const configChanged =
        existing === null ||
        existing.protocol !== params.protocol ||
        existing.baseUrl !== params.baseUrl ||
        existing.defaultModel !== params.defaultModel ||
        keyChanged;

      // An explicit verdict (just probed) wins. Otherwise a real config change invalidates
      // the old one and an unchanged config preserves it.
      const supportsVision: SupportsVision =
        params.supportsVision ??
        (configChanged ? 'unknown' : asSupportsVision(existing?.supportsVision));

      const values = {
        workspaceId,
        provider: params.role,
        protocol: params.protocol,
        baseUrl: params.baseUrl,
        apiKeyCiphertext: ciphertext,
        defaultModel: params.defaultModel,
        inheritAgent: params.inheritAgent ?? false,
        supportsVision,
        advancedParamsJson: params.advancedParams ?? {},
        updatedAt: new Date(),
      };

      await db
        .insert(providerCredentials)
        .values(values)
        .onConflictDoUpdate({
          target: [providerCredentials.workspaceId, providerCredentials.provider],
          set: {
            protocol: values.protocol,
            baseUrl: values.baseUrl,
            apiKeyCiphertext: values.apiKeyCiphertext,
            defaultModel: values.defaultModel,
            inheritAgent: values.inheritAgent,
            supportsVision: values.supportsVision,
            advancedParamsJson: values.advancedParamsJson,
            updatedAt: values.updatedAt,
          },
        });

      return { configChanged };
    },

    async setSupportsVision(role, supportsVision) {
      // Update-only on purpose: a workspace still running on environment defaults has no row,
      // and inserting an empty one (blank baseUrl/key) would shadow the env fallback and make
      // `resolve(role)` return null. Probe results are persisted only for saved
      // configurations, which already own a row.
      await db
        .update(providerCredentials)
        .set({ supportsVision, updatedAt: new Date() })
        .where(
          and(
            eq(providerCredentials.workspaceId, workspaceId),
            eq(providerCredentials.provider, role),
          ),
        );
    },

    async ready() {
      const agent = await this.resolve('agent');
      const fastText = await this.resolve('fast_text');
      const image = await this.resolve('image');
      return { agent: agent !== null, fastText: fastText !== null, image: image !== null };
    },
  };
}
