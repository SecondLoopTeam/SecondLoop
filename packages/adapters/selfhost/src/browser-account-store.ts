import { randomUUID } from 'node:crypto';
import { and, eq, notLike } from 'drizzle-orm';
import {
  EnvironmentForbiddenError,
  normalizeHostname,
  type AccessAuditPort,
  type BrowserAccountEnvironment,
  type BrowserAccountAuditActor,
  type BrowserAccountEnvironmentPort,
  type BrowserAccountLoginMethod,
  type BrowserAccountReferencedWorkflow,
  type BrowserAccountStatus,
  type BrowserAccountVerifyResult,
  type BrowserLiveViewTicket,
  type CreatePendingBrowserAccountParams,
  type SerializedBrowserState,
  type UpdateBrowserAccountMetadataParams,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { browserProfiles } from '@secondloop/db/schema';
import type { SelfhostBrowserProfileStore } from './browser-profile-store.js';
import type { SelfhostBrowserProvider } from './browser-provider.js';
import { findWorkflowsReferencingAccount } from './environment-store.js';

/**
 * Self-hosted `BrowserAccountEnvironmentPort` (Issue #47 WP1).
 *
 * Wraps the existing encrypted `BrowserProfileStorePort` / `BrowserProviderPort` rather than
 * introducing a parallel table: the named-account metadata is additive columns on
 * `browser_profiles` (migration 0012), which keeps the login-state ciphertext AAD intact.
 *
 * Nothing returned by this module carries login material. The only state read is inside
 * `verify`, where it is decrypted straight into a managed read-only session and discarded.
 */

export class BrowserAccountNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = 'browser_account_not_found';
  constructor(profileKey: string) {
    super(`网站账号环境 ${profileKey} 不存在`);
    this.name = 'BrowserAccountNotFoundError';
  }
}

export class BrowserAccountValidationError extends Error {
  readonly statusCode = 400;
  readonly code = 'browser_account_validation_error';
  constructor(message: string) {
    super(message);
    this.name = 'BrowserAccountValidationError';
  }
}

export interface SelfhostBrowserAccountStoreOptions {
  db: RepositoryDb;
  workspaceId: string;
  ownerActorId: string;
  profileStore: SelfhostBrowserProfileStore;
  provider?: SelfhostBrowserProvider;
  audit?: AccessAuditPort;
}

export interface SelfhostBrowserAccountStore extends BrowserAccountEnvironmentPort {}

type ProfileRow = typeof browserProfiles.$inferSelect;

const SESSION_NO_HARD_CAP_SEC = 31_536_000;
const VERIFY_MAX_DURATION_SEC = 120;
const VERIFY_IDLE_TIMEOUT_SEC = 60;

function iso(value: Date | null | undefined): string | undefined {
  return value instanceof Date ? value.toISOString() : undefined;
}

/** A bare hostname / wildcard domain; used by the store-level domain validation (P2-1). */
const DOMAIN_BINDING_PATTERN =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

function mappedStatus(status: string): BrowserAccountStatus {
  if (status === 'active') return 'active';
  if (status === 'pending_login') return 'pending_login';
  return 'expired';
}

function mappedLoginMethod(value: string): BrowserAccountLoginMethod {
  return value === 'cloud_handoff' ? 'cloud_handoff' : 'interactive_local';
}

function normalizeDomainBindings(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new BrowserAccountValidationError('domainBindings 至少需要一个域名');
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new BrowserAccountValidationError('domainBindings 只能包含非空域名字符串');
    }
    if (entry.length > 253) {
      throw new BrowserAccountValidationError('域名长度不能超过 253 个字符');
    }
    // P2-1: reject malformed hostnames (whitespace, `@`, schemes) instead of storing them.
    const normalized = normalizeHostname(entry).toLowerCase();
    if (normalized === '' || !DOMAIN_BINDING_PATTERN.test(normalized.replace(/^\*\./u, ''))) {
      throw new BrowserAccountValidationError(`domainBindings 含有非法域名：${entry}`);
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  if (out.length > 50) {
    throw new BrowserAccountValidationError('domainBindings 最多 50 个域名');
  }
  return out;
}

function rawDomainBindings(row: ProfileRow): string[] {
  const bindings = row.domainBindings;
  if (!Array.isArray(bindings)) return [];
  return bindings.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '');
}

function hostFromBinding(binding: string): string {
  const trimmed = binding.trim();
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      return new URL(trimmed).hostname;
    } catch {
      // fall through
    }
  }
  return trimmed.replace(/^\*\./u, '').replace(/^https?:\/\//iu, '').replace(/\/.*$/u, '');
}

function targetUrlFor(row: ProfileRow): string | null {
  const start = row.startUrl?.trim();
  if (start !== undefined && start !== '' && /^https?:\/\//iu.test(start)) return start;
  for (const binding of rawDomainBindings(row)) {
    const host = hostFromBinding(binding);
    if (host !== '') return `https://${host}`;
  }
  for (const binding of row.allowedDomains ?? []) {
    const host = hostFromBinding(binding);
    if (host !== '') return `https://${host}`;
  }
  return null;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createSelfhostBrowserAccountStore(
  options: SelfhostBrowserAccountStoreOptions,
): SelfhostBrowserAccountStore {
  const { db, workspaceId, ownerActorId, profileStore, provider, audit } = options;

  // P0-3: `device.<domain>` rows are clause-level device-trust state stored in the same table.
  // They are NOT user-managed accounts: every account lookup excludes them so they can never
  // pollute the account list or trip the 3A multi-account ambiguity gate.
  const rowWhere = (profileKey: string) =>
    and(
      eq(browserProfiles.workspaceId, workspaceId),
      eq(browserProfiles.ownerActorId, ownerActorId),
      eq(browserProfiles.profileKey, profileKey),
      notLike(browserProfiles.profileKey, 'device.%'),
    );

  const rowByKey = async (profileKey: string): Promise<ProfileRow | null> => {
    const rows = await db
      .select()
      .from(browserProfiles)
      .where(rowWhere(profileKey))
      .limit(1);
    return rows[0] ?? null;
  };

  const toAccount = (
    row: ProfileRow,
    referencedWorkflows: BrowserAccountReferencedWorkflow[],
  ): BrowserAccountEnvironment => ({
    profileKey: row.profileKey,
    alias: row.displayName,
    ...(row.description === null ? {} : { description: row.description }),
    workspaceId: row.workspaceId,
    ownerActorId: row.ownerActorId,
    // P0-2: a legacy row (or a fresh persistLoginState write before the backfill) may have an
    // empty `domain_bindings` but a populated `allowed_domains`; fall back so 3A can still see
    // the site it belongs to.
    domainBindings:
      rawDomainBindings(row).length > 0
        ? rawDomainBindings(row)
        : (row.allowedDomains ?? []),
    status: mappedStatus(row.status),
    ...(iso(row.lastVerifiedAt) === undefined ? {} : { lastVerifiedAt: iso(row.lastVerifiedAt) }),
    ...(iso(row.expiresAt) === undefined ? {} : { expiresAt: iso(row.expiresAt) }),
    loginMethod: mappedLoginMethod(row.loginMethod),
    ...(row.remoteProfileRef === null ? {} : { remoteProfileRef: row.remoteProfileRef }),
    // P0-2: an un-migrated `auto.<domain>` row is still an implicit session even if its
    // `account_kind` column was never backfilled.
    legacyAuto: row.accountKind === 'auto' || row.profileKey.startsWith('auto.'),
    stateVersion: row.stateVersion,
    referencedWorkflows,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });

  const accountFor = async (row: ProfileRow): Promise<BrowserAccountEnvironment> =>
    toAccount(row, await findWorkflowsReferencingAccount(db, workspaceId, row.profileKey));

  const auditAccount = async (
    action: 'account.verify' | 'account.login' | 'account.delete',
    targetKey: string,
    actor?: BrowserAccountAuditActor,
    meta?: Record<string, unknown>,
  ): Promise<void> => {
    if (audit === undefined) return;
    await audit.record({
      workspaceId,
      // P1-1: record the real caller instead of hard-coding the owner as a user.
      actorType: actor?.actorType ?? 'user',
      actorId: actor?.actorId ?? ownerActorId,
      action,
      targetKind: 'browser_account',
      targetKey,
      ...(meta === undefined ? {} : { meta }),
    });
  };

  const setVerification = async (
    profileKey: string,
    status: 'active' | 'expired',
    verifiedAt: Date,
    expectedStateVersion: number,
  ): Promise<boolean> => {
    // P1-4: CAS on stateVersion so a slow probe cannot flip a concurrently re-logged account
    // back to `expired`. Returns false when a newer stateVersion already won.
    const rows = await db
      .update(browserProfiles)
      .set({ status, lastVerifiedAt: verifiedAt, updatedAt: verifiedAt })
      .where(
        and(
          rowWhere(profileKey),
          eq(browserProfiles.stateVersion, expectedStateVersion),
        ),
      )
      .returning({ id: browserProfiles.id });
    return rows.length > 0;
  };

  return {
    async list(): Promise<BrowserAccountEnvironment[]> {
      const rows = await db
        .select()
        .from(browserProfiles)
        .where(
          and(
            eq(browserProfiles.workspaceId, workspaceId),
            eq(browserProfiles.ownerActorId, ownerActorId),
            notLike(browserProfiles.profileKey, 'device.%'),
          ),
        )
        .orderBy(browserProfiles.createdAt);
      return Promise.all(rows.map((row) => accountFor(row)));
    },

    async describe(profileKey: string): Promise<BrowserAccountEnvironment | null> {
      const row = await rowByKey(profileKey);
      return row === null ? null : accountFor(row);
    },

    async createPending(
      params: CreatePendingBrowserAccountParams,
    ): Promise<BrowserAccountEnvironment> {
      const alias = typeof params.alias === 'string' ? params.alias.trim() : '';
      if (alias === '' || alias.length > 100) {
        throw new BrowserAccountValidationError('alias 不能为空且不超过 100 个字符');
      }
      if (params.loginMethod !== 'interactive_local') {
        throw new BrowserAccountValidationError('本地部署仅支持 interactive_local 登录方式');
      }
      if (
        params.description !== undefined &&
        (typeof params.description !== 'string' || params.description.length > 500)
      ) {
        throw new BrowserAccountValidationError('description 必须是不超过 500 个字符的字符串');
      }
      const domainBindings = normalizeDomainBindings(params.domainBindings);
      const primaryHost = hostFromBinding(domainBindings[0] ?? '');
      if (primaryHost === '') throw new BrowserAccountValidationError('domainBindings 无法解析出有效域名');
      const now = new Date();
      const rows = await db
        .insert(browserProfiles)
        .values({
          id: randomUUID(),
          workspaceId,
          ownerActorId,
          profileKey: `account.${randomUUID()}`,
          displayName: alias,
          startUrl: `https://${primaryHost}`,
          allowedDomains: domainBindings,
          description: params.description === undefined || params.description === '' ? null : params.description,
          domainBindings,
          loginMethod: 'interactive_local',
          accountKind: 'named',
          status: 'pending_login',
          stateVersion: 0,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      const row = rows[0];
      if (row === undefined) throw new Error('browser account insert returned no row');
      return accountFor(row);
    },

    async updateMetadata(
      profileKey: string,
      params: UpdateBrowserAccountMetadataParams,
    ): Promise<BrowserAccountEnvironment> {
      const row = await rowByKey(profileKey);
      if (row === null) throw new BrowserAccountNotFoundError(profileKey);
      const runtimeParams = params as Record<string, unknown>;
      if (
        Object.prototype.hasOwnProperty.call(runtimeParams, 'profileKey') &&
        runtimeParams['profileKey'] !== profileKey
      ) {
        throw new EnvironmentForbiddenError('网站账号环境的 profileKey 创建后永久不可变', {
          targetKind: 'browser_account',
        });
      }
      const updates: Partial<typeof browserProfiles.$inferInsert> = {};
      if (params.alias !== undefined) {
        const alias = typeof params.alias === 'string' ? params.alias.trim() : '';
        if (alias === '' || alias.length > 100) {
          throw new BrowserAccountValidationError('alias 不能为空且不超过 100 个字符');
        }
        updates.displayName = alias;
      }
      if (params.description !== undefined) {
        if (typeof params.description !== 'string' || params.description.length > 500) {
          throw new BrowserAccountValidationError('description 必须是不超过 500 个字符的字符串');
        }
        updates.description = params.description === '' ? null : params.description;
      }
      if (params.domainBindings !== undefined) {
        const domainBindings = normalizeDomainBindings(params.domainBindings);
        updates.domainBindings = domainBindings;
        // Keep the legacy column in lockstep so the old profile login flow starts on the
        // same allowlist; the immutable identity (profile_key) is never touched.
        updates.allowedDomains = domainBindings;
      }
      updates.updatedAt = new Date();
      const rows = await db
        .update(browserProfiles)
        .set(updates)
        .where(rowWhere(profileKey))
        .returning();
      const saved = rows[0];
      if (saved === undefined) throw new BrowserAccountNotFoundError(profileKey);
      return accountFor(saved);
    },

    async verify(
      profileKey: string,
      actor?: BrowserAccountAuditActor,
    ): Promise<BrowserAccountVerifyResult> {
      const row = await rowByKey(profileKey);
      if (row === null) throw new BrowserAccountNotFoundError(profileKey);
      if (provider === undefined) {
        throw new BrowserAccountValidationError('浏览器运行时尚未配置，无法检测账号状态');
      }
      const fallbackStatus: 'active' | 'expired' = row.status === 'expired' ? 'expired' : 'active';

      // P1-4: a `pending_login` account has no state to probe. Return a re-login hint WITHOUT
      // rewriting its status — calling verify on a not-yet-logged-in account must not turn it
      // into `expired`.
      if (row.status === 'pending_login') {
        const result: BrowserAccountVerifyResult = {
          status: 'expired',
          checkedAt: new Date().toISOString(),
          reason: '账号尚未登录，请先完成交互式登录',
        };
        await auditAccount('account.verify', profileKey, actor, {
          status: 'pending_login',
          reasonCode: 'pending_login',
        });
        return result;
      }

      // A row with no usable state (revoked / elapsed TTL) is already expired: no browser
      // session is launched just to confirm there is nothing to inject.
      let state: SerializedBrowserState | null = null;
      try {
        const loaded = await profileStore.loadDecryptedState(workspaceId, ownerActorId, profileKey);
        state = loaded?.state ?? null;
      } catch {
        state = null;
      }

      // CAS-guarded verdict write (P1-4). A false result means a concurrent re-login bumped the
      // stateVersion; report the fresh stored status rather than clobbering it.
      const commitVerdict = async (
        verdict: 'active' | 'expired',
        reason?: string,
      ): Promise<BrowserAccountVerifyResult> => {
        const now = new Date();
        const updated = await setVerification(profileKey, verdict, now, row.stateVersion);
        if (updated) {
          return {
            status: verdict,
            checkedAt: now.toISOString(),
            ...(reason === undefined ? {} : { reason }),
          };
        }
        const fresh = await rowByKey(profileKey);
        return {
          status: fresh !== null && fresh.status === 'active' ? 'active' : 'expired',
          checkedAt: now.toISOString(),
          reason: '登录态已被并发更新，请重新检测',
        };
      };

      if (state === null) {
        const result = await commitVerdict('expired', '账号尚未登录或登录态已失效');
        await auditAccount('account.verify', profileKey, actor, { status: result.status });
        return result;
      }

      const targetUrl = targetUrlFor(row);
      if (targetUrl === null) {
        const result = await commitVerdict('expired', '账号未绑定可访问的网站域名');
        await auditAccount('account.verify', profileKey, actor, { status: result.status });
        return result;
      }

      let sessionId: string;
      try {
        const handle = await provider.createSession({
          workspaceId,
          ownerActorId,
          mode: 'automation',
          profileId: row.id,
          initialState: state,
          allowedDomains:
            rawDomainBindings(row).length > 0 ? rawDomainBindings(row) : (row.allowedDomains ?? []),
          initialUrl: targetUrl,
          viewport: { width: 1280, height: 800 },
          maxDurationSec: VERIFY_MAX_DURATION_SEC,
          idleTimeoutSec: VERIFY_IDLE_TIMEOUT_SEC,
        });
        sessionId = handle.sessionId;
      } catch (error) {
        const message = describeError(error);
        if (/concurrency limit reached|concurrency.*limit/iu.test(message)) {
          // Gentle retryable hint: never flip the stored status on a capacity miss.
          const result: BrowserAccountVerifyResult = {
            status: fallbackStatus,
            checkedAt: new Date().toISOString(),
            busy: true,
            reason: '浏览器忙，请稍后重试',
          };
          await auditAccount('account.verify', profileKey, actor, {
            status: result.status,
            busy: true,
          });
          return result;
        }
        // Timeout / unreachable: report a retryable failure without destroying the stored
        // login state (spec §5).
        const result: BrowserAccountVerifyResult = {
          status: fallbackStatus,
          checkedAt: new Date().toISOString(),
          reason: '检测未完成，可重试',
        };
        await auditAccount('account.verify', profileKey, actor, {
          status: result.status,
          reasonCode: 'verify_failed',
        });
        return result;
      }

      try {
        const snapshot = await provider.snapshot(sessionId);
        const authWall = snapshot.authWall;
        const verdict: 'active' | 'expired' = authWall === undefined ? 'active' : 'expired';
        const result = await commitVerdict(
          verdict,
          authWall === undefined ? undefined : `命中登录墙（${authWall.kind}）`,
        );
        await auditAccount('account.verify', profileKey, actor, {
          status: result.status,
          ...(authWall === undefined ? {} : { reasonCode: authWall.kind }),
        });
        return result;
      } catch {
        const result: BrowserAccountVerifyResult = {
          status: fallbackStatus,
          checkedAt: new Date().toISOString(),
          reason: '检测未完成，可重试',
        };
        await auditAccount('account.verify', profileKey, actor, {
          status: result.status,
          reasonCode: 'verify_failed',
        });
        return result;
      } finally {
        await provider.releaseSession(sessionId, 'account_verify').catch(() => undefined);
      }
    },

    async requestLogin(
      profileKey: string,
      actor?: BrowserAccountAuditActor,
    ): Promise<{ ticket: BrowserLiveViewTicket }> {
      const row = await rowByKey(profileKey);
      if (row === null) throw new BrowserAccountNotFoundError(profileKey);
      if (provider === undefined) {
        throw new BrowserAccountValidationError('浏览器运行时尚未配置，无法发起登录');
      }
      const targetUrl = targetUrlFor(row) ?? 'about:blank';
      let initialState: SerializedBrowserState | undefined;
      if (row.status === 'active') {
        const loaded = await profileStore.loadDecryptedState(workspaceId, ownerActorId, profileKey);
        if (loaded?.state !== null && loaded?.state !== undefined) initialState = loaded.state;
      }
      const handle = await provider.createSession({
        workspaceId,
        ownerActorId,
        mode: 'human_login',
        profileId: row.id,
        ...(initialState === undefined ? {} : { initialState }),
        // A human login must be able to follow third-party OAuth/SSO redirects; the provider
        // still enforces hard blocks (SSRF, cloud metadata, infrastructure ports).
        allowedDomains: [],
        initialUrl: targetUrl,
        viewport: { width: 1280, height: 800 },
        maxDurationSec: SESSION_NO_HARD_CAP_SEC,
        idleTimeoutSec: SESSION_NO_HARD_CAP_SEC,
      });
      let ticket: BrowserLiveViewTicket;
      try {
        ticket = await provider.issueLiveViewTicket({
          sessionId: handle.sessionId,
          actorId: ownerActorId,
          workspaceId,
          interactive: true,
          ttlSec: 60,
        });
      } catch (error) {
        await provider.releaseSession(handle.sessionId, 'ticket_issue_failed').catch(() => undefined);
        throw error;
      }
      await auditAccount('account.login', profileKey, actor, { interactive: true });
      return { ticket };
    },

    async revoke(profileKey: string, _actor?: BrowserAccountAuditActor): Promise<void> {
      const row = await rowByKey(profileKey);
      if (row === null) throw new BrowserAccountNotFoundError(profileKey);
      await profileStore.markStatus(workspaceId, ownerActorId, profileKey, 'revoked');
    },

    async remove(profileKey: string, actor?: BrowserAccountAuditActor): Promise<void> {
      // P2-1: `device.<domain>` rows are device-trust state, not accounts — never delete them
      // through the account facade, and treat a missing row as a no-op.
      if (profileKey.startsWith('device.')) return;
      const row = await rowByKey(profileKey);
      if (row === null) return;
      await profileStore.deleteProfile(workspaceId, ownerActorId, profileKey);
      await auditAccount('account.delete', profileKey, actor, { existed: true });
    },
  };
}
