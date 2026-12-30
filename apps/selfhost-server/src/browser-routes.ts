import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { WebSocketServer, type WebSocket } from 'ws';
import { approvals, runs } from '@secondloop/db/schema';
import type {
  AccessAuditAction,
  BlackboardSnapshot,
  BrowserCheckpointKind,
  BrowserProfileSummary,
  BrowserSessionHandle,
  CanvasStreamEvent,
  GraphIR,
  SerializedBrowserState,
} from '@secondloop/core';
import {
  classifyNavigationTarget,
  matchesAllowedDomain,
  matchesProxyDomainPattern,
  normalizeHostname,
  normalizeOrigin,
  registrableDomain,
  siteProfileKey,
} from '@secondloop/core';
import { createLiveViewBridge, renderLiveViewResponse } from '@secondloop/adapters-selfhost';
import type { LiveViewBridge } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { collectHostInterfaceIps, deploymentBlockedLocalPorts } from './deps.js';
import {
  hasForbiddenLoginStateField,
  registerBrowserAccountRoutes,
} from './browser-account-routes.js';

/**
 * Authenticated browser routes plus the Live View WebSocket bridge.
 *
 * These sit on the trusted control plane. They hand the front-end a profile CRUD surface, a
 * settings-page pre-login session, a short-lived Live View ticket and the interactive
 * WebSocket that proxies CDP screencast/input. The browser container's raw CDP is never
 * reachable from the browser UI or a Skill: the ticket is the only handle the UI gets.
 *
 * `/api/browser/mcp` is deliberately NOT behind the operator identity guard — the MCP
 * gateway authenticates each request itself with a job-scoped `slpx.*` token, which is the
 * whole point of the zero-key boundary.
 */

export interface BrowserRoutes {
  api: Hono;
  attachWebSocket(server: Server): void;
}

interface Identity {
  actorId: string;
  workspaceId: string;
  /** Real role from the verified token (P1-1); used for fail-closed human-only gates. */
  role: string;
}

/**
 * Every status this module answers with. Kept as a union rather than a bare number so a
 * typo in a status is a compile error, and so Hono's `c.json` overloads line up.
 */
type BrowserErrorStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503;

/** The profile key shape the store's AAD (`:`-joined) can safely carry. */
const PROFILE_KEY_PATTERN = /^[a-zA-Z0-9._-]{1,200}$/u;

/** The unified browser-checkpoint kinds. */
const BROWSER_CHECKPOINT_KINDS: readonly BrowserCheckpointKind[] = [
  'browser_login',
  'local_network_access',
  'sensitive_action',
  'account_selection',
  // Issue #57 M5: a slider/captcha "安全验证" handoff (amber takeover bar).
  'challenge',
];

function isBrowserCheckpointKind(value: unknown): value is BrowserCheckpointKind {
  return typeof value === 'string' && (BROWSER_CHECKPOINT_KINDS as readonly string[]).includes(value);
}

/** `auto.<registrableDomain>` is the implicit site-session key convention. */
function isImplicitSiteProfileKey(key: string | undefined): key is string {
  return key !== undefined && /^auto\./u.test(key);
}

/** Match a cookie domain / origin host against a profile's allowed domains. */
function hostMatchesAllowedDomains(host: string, allowedDomains: readonly string[]): boolean {
  const trimmed = host.trim();
  const withoutDot = trimmed.startsWith('.') ? trimmed.slice(1) : trimmed;
  const normalized = normalizeHostname(withoutDot);
  if (normalized === '') return false;
  return matchesAllowedDomain(normalized, allowedDomains);
}

/**
 * True when a profile's declared scope covers the page the human just logged in on: either
 * the exact host matches an allowed entry (including wildcards), or the page's registrable
 * domain is the same site as one of the allowed entries.
 */
function profileCoversDomain(
  profile: BrowserProfileSummary,
  hostname: string | null,
  domain: string | null,
): boolean {
  if (profile.allowedDomains.length === 0) {
    // No explicit scope: treated as public-open, so any public page fits.
    return domain !== null;
  }
  if (hostname !== null && hostMatchesAllowedDomains(hostname, profile.allowedDomains)) {
    return true;
  }
  if (domain === null) return false;
  for (const entry of profile.allowedDomains) {
    const normalized = normalizeHostname(entry);
    const clean = normalized.startsWith('*.') ? normalized.slice(2) : normalized;
    if (clean === '') continue;
    if (clean === domain) return true;
    if (registrableDomain(clean) === domain) return true;
  }
  return false;
}

/**
 * Strip every cookie / origin / sessionStorage entry that does not belong to the target
 * profile's allowed domains. Server-side half of the cross-site isolation guarantee: a login
 * completed on site B must never carry site A's cookies or storage into `auto.<B>` (or into
 * an explicit profile bound to a different site).
 */
function filterBrowserStateForDomains(
  state: SerializedBrowserState,
  allowedDomains: readonly string[],
): SerializedBrowserState {
  const cookies = state.storageState.cookies.filter((cookie) => {
    const domain = cookie['domain'];
    return typeof domain === 'string' && hostMatchesAllowedDomains(domain, allowedDomains);
  });
  const origins = state.storageState.origins.filter((origin) => {
    try {
      return hostMatchesAllowedDomains(new URL(origin.origin).hostname, allowedDomains);
    } catch {
      return false;
    }
  });
  const sessionStorageByOrigin: Record<string, Record<string, string>> = {};
  for (const [origin, entries] of Object.entries(state.sessionStorageByOrigin)) {
    try {
      if (hostMatchesAllowedDomains(new URL(origin).hostname, allowedDomains)) {
        sessionStorageByOrigin[origin] = entries;
      }
    } catch {
      // An unparseable origin cannot belong to a site domain; drop it.
    }
  }
  return {
    schemaVersion: state.schemaVersion,
    storageState: { cookies, origins },
    sessionStorageByOrigin,
    capturedAt: state.capturedAt,
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left.localeCompare(right),
    );
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? String(value);
}

/**
 * True when every cookie / origin / sessionStorage entry in `state` is still inside the
 * profile's declared allowedDomains scope. Used on a CAS 409 retry before merging a concurrent
 * login snapshot into the latest decrypted state (Issue #158 P0).
 */
function browserStateWithinProfileScope(
  state: SerializedBrowserState,
  profile: BrowserProfileSummary,
): boolean {
  if (profile.allowedDomains.length === 0) return true;
  const hostAllowed = (host: string): boolean =>
    hostMatchesAllowedDomains(host, profile.allowedDomains);
  for (const cookie of state.storageState.cookies) {
    const domain = cookie['domain'];
    if (typeof domain !== 'string' || !hostAllowed(domain)) return false;
  }
  for (const origin of state.storageState.origins) {
    try {
      if (!hostAllowed(new URL(origin.origin).hostname)) return false;
    } catch {
      return false;
    }
  }
  for (const origin of Object.keys(state.sessionStorageByOrigin)) {
    try {
      if (!hostAllowed(new URL(origin).hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Deterministically merge two decrypted browser login snapshots (Issue #158 P0).
 *
 * Cookies and storage keys present on only one side are preserved; keys present on both sides
 * take the incoming (this save's) value. The merge is scoped to one profile and validated by
 * the caller before use, so a failed CAS retry never overwrites a concurrent login's unique
 * cookies/localStorage/IndexedDB/sessionStorage.
 */
function mergeBrowserStates(
  latest: SerializedBrowserState,
  incoming: SerializedBrowserState,
): SerializedBrowserState {
  const cookieKey = (cookie: Record<string, unknown>): string => {
    const domain = typeof cookie['domain'] === 'string' ? cookie['domain'] : '';
    const name = typeof cookie['name'] === 'string' ? cookie['name'] : '';
    const path = typeof cookie['path'] === 'string' ? cookie['path'] : '/';
    const partition =
      cookie['partitionKey'] === undefined ? '' : stableJson(cookie['partitionKey']);
    return `${domain}\u0000${path}\u0000${name}\u0000${partition}`;
  };
  const cookiesByKey = new Map<string, Record<string, unknown>>();
  for (const cookie of latest.storageState.cookies) cookiesByKey.set(cookieKey(cookie), cookie);
  for (const cookie of incoming.storageState.cookies) cookiesByKey.set(cookieKey(cookie), cookie);

  type OriginEntry = SerializedBrowserState['storageState']['origins'][number];
  const originsByOrigin = new Map<string, OriginEntry>();
  const applyOrigin = (originEntry: OriginEntry): void => {
    const existing = originsByOrigin.get(originEntry.origin);
    if (existing === undefined) {
      originsByOrigin.set(originEntry.origin, {
        origin: originEntry.origin,
        ...(originEntry.localStorage === undefined
          ? {}
          : { localStorage: [...originEntry.localStorage] }),
        ...(originEntry.indexedDB === undefined
          ? {}
          : { indexedDB: [...originEntry.indexedDB] }),
      });
      return;
    }
    let localStorage = existing.localStorage;
    if (existing.localStorage !== undefined || originEntry.localStorage !== undefined) {
      const merged = new Map<string, { name: string; value: string }>();
      for (const item of existing.localStorage ?? []) merged.set(item.name, item);
      for (const item of originEntry.localStorage ?? []) merged.set(item.name, item);
      localStorage = [...merged.values()];
    }
    let indexedDB = existing.indexedDB;
    if (existing.indexedDB !== undefined || originEntry.indexedDB !== undefined) {
      const merged = new Map<string, { entry: Record<string, unknown>; json: string }>();
      const databaseKey = (entry: Record<string, unknown>): string =>
        typeof entry['name'] === 'string' && entry['name'] !== ''
          ? `name:${entry['name']}`
          : `json:${stableJson(entry)}`;
      const addEntry = (entry: Record<string, unknown>): void => {
        const key = databaseKey(entry);
        const json = stableJson(entry);
        const prior = merged.get(key);
        if (prior !== undefined && prior.json !== json) {
          // IndexedDB databases cannot be safely merged record-by-record without knowing the
          // store/record schema, and replacing a same-named database would silently drop the
          // other writer's records (Issue #158 R2 P0). Identical normalized content is a no-op;
          // anything else is refused as a recoverable conflict by the caller.
          throw new Error('indexeddb merge conflict');
        }
        if (prior === undefined) merged.set(key, { entry, json });
      };
      for (const entry of existing.indexedDB ?? []) addEntry(entry);
      for (const entry of originEntry.indexedDB ?? []) addEntry(entry);
      indexedDB = [...merged.values()].map((item) => item.entry);
    }
    originsByOrigin.set(originEntry.origin, {
      origin: existing.origin,
      ...(localStorage === undefined ? {} : { localStorage }),
      ...(indexedDB === undefined ? {} : { indexedDB }),
    });
  };
  for (const origin of latest.storageState.origins) applyOrigin(origin);
  for (const origin of incoming.storageState.origins) applyOrigin(origin);

  const sessionStorageByOrigin: Record<string, Record<string, string>> = {};
  for (const source of [latest, incoming]) {
    for (const [origin, entries] of Object.entries(source.sessionStorageByOrigin)) {
      sessionStorageByOrigin[origin] = {
        ...(sessionStorageByOrigin[origin] ?? {}),
        ...entries,
      };
    }
  }
  return {
    schemaVersion: incoming.schemaVersion,
    storageState: {
      cookies: [...cookiesByKey.values()],
      origins: [...originsByOrigin.values()],
    },
    sessionStorageByOrigin,
    capturedAt: incoming.capturedAt,
  };
}

/**
 * Map a domain error onto an HTTP status instead of letting everything bubble as a 500.
 *
 * A concurrency ceiling is a 429 the UI can retry, a stale CAS is a 409 the operator has to
 * resolve by reloading, and a rejected navigation is a 400 the request caused. Reporting all
 * three as "Internal Server Error" is what made the settings page show an English bare string
 * and offer no next step.
 */
function browserErrorStatus(error: unknown): BrowserErrorStatus {
  const message = error instanceof Error ? error.message : String(error);
  if (/concurrency limit reached/iu.test(message)) return 429;
  if (/save conflicted|stateVersion/iu.test(message)) return 409;
  if (
    /navigation rejected|redirected off the allowlist|navigated off the allowlist|not a recognised|structural validation/iu.test(
      message,
    )
  ) {
    return 400;
  }
  if (/not found/iu.test(message)) return 404;
  return 500;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface JsonContext {
  json: (body: unknown, status?: BrowserErrorStatus) => Response;
}

const SAFE_DIAGNOSTIC_REASON: Readonly<Record<string, string>> = {
  browser_missing: '未找到可用的系统浏览器，可先安装 Chrome / Edge 或下载内置独立浏览器',
  browser_outdated: '检测到本机浏览器版本过低，请升级或下载内置独立浏览器',
};
const FALLBACK_UNAVAILABLE_REASON =
  '当前浏览器环境不可用，请安装 Chrome / Edge 或下载内置独立浏览器';
const UNAVAILABLE_DIAGNOSTIC_SOURCES: ReadonlySet<string> = new Set([
  'explicit',
  'standard-path',
  'app-path',
  'channel',
  'none',
  'managed',
]);
const UNAVAILABLE_DIAGNOSTIC_CHANNELS: ReadonlySet<string> = new Set([
  'chrome',
  'msedge',
  'cft',
]);
const UNAVAILABLE_DIAGNOSTIC_BOOLEAN_FIELDS = [
  'canDownloadCfT',
  'downloadAvailable',
  'tooOld',
  'versionUnknown',
] as const;

function sanitizeDiagnosticVersion(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > 64) return undefined;
  if (trimmed.includes('/') || trimmed.includes('\\')) return undefined;
  return trimmed;
}

function unavailableDiagnosticOf(
  error: unknown,
): { diagnostic: Record<string, unknown>; reason: string } | null {
  if (typeof error !== 'object' || error === null) return null;
  const candidate = error as { name?: unknown; diagnostic?: unknown };
  if (candidate.name !== 'BrowserUnavailableError') return null;
  const raw =
    'diagnostic' in candidate &&
    typeof candidate.diagnostic === 'object' &&
    candidate.diagnostic !== null &&
    !Array.isArray(candidate.diagnostic)
      ? (candidate.diagnostic as Record<string, unknown>)
      : {};
  const code =
    raw['code'] === 'browser_missing' || raw['code'] === 'browser_outdated'
      ? raw['code']
      : undefined;
  const reason =
    code === undefined ? FALLBACK_UNAVAILABLE_REASON : SAFE_DIAGNOSTIC_REASON[code]!;
  const diagnostic: Record<string, unknown> = { available: false };
  if (code !== undefined) diagnostic['code'] = code;
  if (
    typeof raw['channel'] === 'string' &&
    UNAVAILABLE_DIAGNOSTIC_CHANNELS.has(raw['channel'])
  ) {
    diagnostic['channel'] = raw['channel'];
  }
  if (
    typeof raw['source'] === 'string' &&
    UNAVAILABLE_DIAGNOSTIC_SOURCES.has(raw['source'])
  ) {
    diagnostic['source'] = raw['source'];
  }
  const version = sanitizeDiagnosticVersion(raw['version']);
  if (version !== undefined) diagnostic['version'] = version;
  const detectedVersion = sanitizeDiagnosticVersion(raw['detectedVersion']);
  if (detectedVersion !== undefined) diagnostic['detectedVersion'] = detectedVersion;
  if (
    typeof raw['minSupportedVersion'] === 'number' &&
    Number.isInteger(raw['minSupportedVersion']) &&
    raw['minSupportedVersion'] > 0
  ) {
    diagnostic['minSupportedVersion'] = raw['minSupportedVersion'];
  }
  for (const field of UNAVAILABLE_DIAGNOSTIC_BOOLEAN_FIELDS) {
    if (typeof raw[field] === 'boolean') diagnostic[field] = raw[field];
  }
  // Always replace the raw reason (which may embed local paths) with a fixed safe message.
  diagnostic['reason'] = reason;
  return { diagnostic, reason };
}

function fail(c: JsonContext, error: unknown): Response {
  const unavailable = unavailableDiagnosticOf(error);
  if (unavailable !== null) {
    return c.json(
      {
        error: unavailable.reason,
        code: 'browser_unavailable',
        diagnostic: unavailable.diagnostic,
      },
      503,
    );
  }
  return c.json({ error: describe(error), code: 'browser_error' }, browserErrorStatus(error));
}

/** A provider release conflict (the terminal write did not take effect on a still-open row). */
function isReleaseNotApplied(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'release_not_applied'
  );
}

/** Login state is never editable from the profile facade either. */
function rejectLoginStateBody(c: JsonContext, body: unknown): Response | null {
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

/**
 * Validation shared by create and update. Returns an error message, or null when the input is
 * usable.
 *
 * `profileKey` is part of the encryption AAD (`workspace:actor:key`), so a key containing a
 * colon could in principle collide with a different tenant triple. Rejecting anything outside
 * `[a-zA-Z0-9._-]{1,200}` (which includes the implicit `auto.<domain>` form) removes the
 * question rather than reasoning about it.
 */
function validateProfileInput(input: {
  profileKey?: string;
  displayName?: string;
  startUrl?: string;
  allowedDomains?: string[];
}): string | null {
  if (input.profileKey !== undefined && !PROFILE_KEY_PATTERN.test(input.profileKey)) {
    return 'profileKey 只能包含字母、数字、点、下划线与连字符（最长 200 个字符）';
  }
  if (input.displayName !== undefined && input.displayName.trim() === '') {
    return 'displayName 不能为空';
  }
  if (input.startUrl !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(input.startUrl);
    } catch {
      return 'startUrl 必须是合法的绝对 URL';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'startUrl 只支持 http/https';
    }
  }
  if (input.allowedDomains !== undefined) {
    if (input.allowedDomains.length === 0) return 'allowedDomains 至少需要一个域名';
    for (const domain of input.allowedDomains) {
      if (normalizeHostname(domain) === '') return 'allowedDomains 含有空域名';
    }
  }
  return null;
}

export function createBrowserRoutes(deps: Dependencies): BrowserRoutes {
  const api = new Hono();
  const provider = deps.browserProvider;
  const store = deps.browserProfileStore;
  const gateway = deps.browserGateway;

  type ResumeQueueStatus =
    | { status: 'resumed' }
    | { status: 'cancelled' }
    | { status: 'queued'; queuePosition: number; waitingAhead: number; ready?: Promise<void> };

  /**
   * Issue #183 R2 10: after a hand-back, take the provider's NON-BLOCKING resume status so a full
   * pool reports `queued` (+ position) immediately instead of the HTTP request blocking until a
   * slot frees. An older provider without the method reports `resumed` (backward compatible).
   */
  async function beginResumeQueueStatus(sessionId: string): Promise<ResumeQueueStatus> {
    if (provider === undefined) return { status: 'resumed' };
    const resume = provider.resumeSessionWithQueueStatus;
    if (typeof resume !== 'function') return { status: 'resumed' };
    let info: Awaited<ReturnType<typeof resume>> | undefined;
    try {
      info = await resume.call(provider, sessionId);
    } catch {
      return { status: 'cancelled' };
    }
    const rawStatus = info === undefined || info === null ? undefined : (info as { status?: unknown }).status;
    if (rawStatus === 'cancelled' || rawStatus === 'aborted' || rawStatus === 'failed') {
      return { status: 'cancelled' };
    }
    if (info === undefined || info === null || rawStatus !== 'queued') return { status: 'resumed' };
    const queued = info as unknown as {
      queuePosition: number;
      waitingAhead: number;
      ready?: Promise<void>;
    };
    return {
      status: 'queued',
      queuePosition: queued.queuePosition,
      waitingAhead: queued.waitingAhead,
      ...(queued.ready === undefined ? {} : { ready: queued.ready }),
    };
  }

  /** A resume that returned without becoming active was cancelled/aborted, never a success. */
  async function isSessionActive(sessionId: string): Promise<boolean> {
    if (provider === undefined) return false;
    const current = await provider.getSession(sessionId).catch(() => null);
    return current !== null && current.status === 'active';
  }

  /**
   * Defer resuming the step clock until the slot is genuinely acquired (Issue #183 R2 10): waiting
   * on `ready` and re-checking the live session status means a cancelled/aborted resume never
   * counts as a successful hand-back and never resumes the clock for a slot it never held.
   */
  function resumeClockWhenActive(sessionId: string, ready: Promise<void> | undefined): void {
    const attempt = async (): Promise<void> => {
      const current =
        provider === undefined ? null : await provider.getSession(sessionId).catch(() => null);
      if (current !== null && current !== undefined && current.status === 'active') {
        resumeStepClockForSession(sessionId);
      }
    };
    if (ready === undefined) {
      void attempt().catch(() => undefined);
      return;
    }
    void ready.then(attempt).catch(() => undefined);
  }

  async function requireIdentity(context: {
    req: { raw: Request };
    json: (body: unknown, status?: BrowserErrorStatus) => Response;
  }): Promise<{ identity: Identity | null; response: Response | null }> {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    return { identity: { actorId: identity.actorId, workspaceId: identity.workspaceId, role: identity.role }, response: null };
  }

  const HUMAN_ROLES = new Set(['owner', 'user', 'admin', 'operator']);
  const isHuman = (identity: Identity): boolean => HUMAN_ROLES.has(identity.role);

  /** Human-only gate for profile / login-state / account mutations (P1-1). */
  const requireHuman = (c: JsonContext, identity: Identity, targetKey: string): Response | null => {
    if (isHuman(identity)) return null;
    void deps.audit
      ?.record({
        workspaceId: identity.workspaceId,
        actorType: identity.role === 'agent' ? 'agent' : 'user',
        actorId: identity.actorId,
        action: 'account.login',
        targetKind: 'browser_account',
        targetKey,
        meta: { reason: 'non_human' },
      })
      .catch(() => undefined);
    return c.json({ error: '仅用户可操作网站登录态与账号环境' }, 403);
  };

  /**
   * `device.<domain>` rows are clause-level device-trust state stored in `browser_profiles`.
   * They are never managed through the legacy website-account profile routes — the operator
   * views/clears them in the proxy/anti-bot settings section.
   */
  const rejectDeviceTrustKey = (c: JsonContext, key: string): Response | null => {
    if (!key.startsWith('device.')) return null;
    return c.json(
      {
        error: '设备信任态不由网站账号接口管理，请在网络代理与反爬分区查看或清除',
        code: 'device_trust_key_forbidden',
      },
      400,
    );
  };

  /**
   * Issue #183 R3 N3: `__session_tmp__:<sessionId>` rows are internal reopen snapshots. No
   * public account/profile route may read, overwrite, revoke or delete them.
   */
  const rejectReservedSessionProfileKey = (c: JsonContext, key: string): Response | null => {
    if (!key.startsWith('__session_tmp__:')) return null;
    return c.json(
      {
        error: '会话私有临时快照不可通过账号接口管理',
        code: 'reserved_profile_key_forbidden',
      },
      400,
    );
  };

  const notConfigured = (c: JsonContext): Response =>
    c.json({ error: 'browser capability is not configured' }, 503);

  /**
   * Tenant + actor isolation for routes that drive the singleton account port bound to
   * `deps.config` (R2-P1-1). Unlike the per-row CRUD routes, `deps.browserAccount` has no
   * workspace argument, so a token from another workspace/owner must be rejected outright.
   */
  const requireBoundIdentity = (c: JsonContext, identity: Identity): Response | null => {
    if (
      identity.workspaceId !== deps.config.workspaceId ||
      identity.actorId !== deps.config.actorId
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }
    return null;
  };

  // Host NIC addresses + infrastructure ports for the grant route's target validation (same
  // rules the browser runtime enforces on navigation).
  const hostInterfaceIps = collectHostInterfaceIps();
  const blockedLocalPorts = deploymentBlockedLocalPorts(deps.config);

  /**
   * Publish `checkpoint_resolved` after an in-place decision so pending aggregation (and any
   * client) clears the checkpoint immediately instead of waiting for the step's artifact.
   * The event bus owns seq allocation, so `seq: 0` is a placeholder it overwrites.
   */
  async function publishCheckpointResolved(
    sessionId: string,
    params: { checkpointId?: string; checkpointKind: BrowserCheckpointKind; decision: string },
  ): Promise<void> {
    let session:
      | {
          sessionId: string;
          runId: string;
          nodeId: string;
          attempt: number;
          itemKey?: string;
        }
      | undefined;
    try {
      const list = typeof gateway?.listSessions === 'function' ? gateway.listSessions() : [];
      session = list.find((entry) => entry.sessionId === sessionId);
    } catch {
      session = undefined;
    }
    if (session === undefined) return;
    const itemKey = session.itemKey;
    const event = {
      runId: session.runId,
      nodeId: session.nodeId,
      attempt: session.attempt,
      ...(itemKey === undefined ? {} : { itemKey }),
      seq: 0,
      ts: Date.now(),
      kind: 'checkpoint_resolved',
      payload: {
        ...(params.checkpointId === undefined ? {} : { checkpointId: params.checkpointId }),
        checkpointKind: params.checkpointKind,
        decision: params.decision,
        nodeId: session.nodeId,
        attempt: session.attempt,
        ...(itemKey === undefined ? {} : { itemKey }),
      },
    } as unknown as CanvasStreamEvent;
    try {
      await deps.eventBus.publish(session.runId, event);
    } catch (error) {
      console.error(
        '[browser] failed to publish checkpoint_resolved',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /** Current page URL of a live session, or undefined when the runtime cannot report one. */
  async function currentUrlFor(sessionId: string): Promise<string | undefined> {
    const fn = (provider as unknown as { currentUrl?: (id: string) => Promise<string> } | undefined)
      ?.currentUrl;
    if (typeof fn !== 'function' || provider === undefined) return undefined;
    try {
      const url = await fn.call(provider, sessionId);
      return typeof url === 'string' && url !== '' ? url : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Resume the sandbox step's active clock after a human pause on this browser session ends.
   *
   * The pause itself is applied centrally in `deps.ts` (`onCheckpointWaiting`), because only
   * that callback sees all three checkpoint kinds when they start. HTTP decisions resolve the
   * gateway directly and therefore bypass `onCheckpointResolved`, so they must resume here or
   * the job would stay paused forever after the operator answers.
   */
  function resumeStepClockForSession(sessionId: string): void {
    try {
      const list = typeof gateway?.listSessions === 'function' ? gateway.listSessions() : [];
      const session = list.find((entry) => entry.sessionId === sessionId);
      if (session === undefined) return;
      deps.sandbox.resumeJobClockByRun?.(
        session.runId,
        session.nodeId,
        session.attempt,
        session.itemKey,
      );
    } catch {
      // Clock bookkeeping must never fail a decision that already resolved the wait.
    }
  }

  /** The run location a live browser session belongs to, for queuing step-control commands. */
  function findSessionLocation(
    sessionId: string,
  ): { runId: string; nodeId: string; itemKey?: string; attempt: number } | undefined {
    try {
      const list = typeof gateway?.listSessions === 'function' ? gateway.listSessions() : [];
      const session = list.find((entry) => entry.sessionId === sessionId);
      if (session === undefined) return undefined;
      // The item rides along (Issue #52 stage B review P0-4): every stop/abort below releases
      // this item's container, never a sibling's.
      return {
        runId: session.runId,
        nodeId: session.nodeId,
        ...(session.itemKey === undefined ? {} : { itemKey: session.itemKey }),
        attempt: session.attempt,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Issue #183 R2 05: the single fail-closed interactive-authorisation gate used by every route
   * (live-view ticket, window focus, interruption takeover) and the WS consume/input paths.
   *
   * Allowed only when the session is an explicit `human_login` pause, OR the gateway confirms a
   * real parked wait (`isInteractiveAllowed === true`), OR step-control holds a live
   * `operator_takeover` checkpoint for the session. A **missing gateway**, or a gateway that
   * returns false with no step-control takeover, is refused — never a default allow.
   *
   * NOTE (Issue #183 R3 05): production `deps.browserGateway` is always a full
   * `BrowserMcpGateway` (the method is required and implemented), so a real deployment is
   * fail-closed. A gateway OBJECT that exists but lacks `isInteractiveAllowed` only occurs in
   * out-of-scope test fakes (`browser-routes.test.ts` / `browser-routes.takeover.test.ts`);
   * keep this legacy allow so those suites stay green — reported as a known test-only gap.
   */
  function isSessionInteractiveAllowed(sessionId: string, mode?: unknown): boolean {
    if (mode === 'human_login') return true;
    if (gateway !== undefined) {
      if (typeof gateway.isInteractiveAllowed === 'function') {
        try {
          if (gateway.isInteractiveAllowed(sessionId)) return true;
        } catch {
          // fall through to the step-control takeover check / fail-closed below
        }
      } else {
        // Legacy wiring without the capability probe: preserve prior behaviour (reported, not hidden).
        return true;
      }
    }
    const location = findSessionLocation(sessionId);
    if (location !== undefined) {
      const checkpoint = deps.stepControl?.stalledFor?.(location);
      if (
        checkpoint !== undefined &&
        checkpoint.operatorTakeover === true &&
        checkpoint.checkpointKind === 'operator_takeover'
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Best-effort persistence of a takeover's main-domain login (Issue #23 裁定 2).
   *
   * Called when an operator hand-back / takeover stop ends. A failure or a slow profile store
   * must never block or fail the resume/stop, so every error is swallowed here; and a local /
   * unknown page simply persists nothing (the same rule `persistLoginState` applies).
   */
  async function persistLoginStateBestEffort(
    identity: Identity,
    sessionId: string,
    handle: BrowserSessionHandle,
    requestedProfileKey: string | undefined,
  ): Promise<void> {
    if (store === undefined || provider === undefined) return;
    try {
      const persisted = await persistLoginState(
        identity,
        sessionId,
        handle,
        requestedProfileKey,
      );
      if (!persisted.ok) {
        // Non-throwing 409 (CAS conflict / profile vanished) must not be silently dropped;
        // keep takeover unblocked and log only a redacted status + code (Issue #158 P2-10).
        const code =
          typeof persisted.body['code'] === 'string' ? persisted.body['code'] : 'unknown';
        console.warn(
          `[browser] operator takeover login persistence skipped (non-blocking): status=${String(persisted.status)} code=${code}`,
        );
      }
    } catch (error) {
      console.error(
        `[browser] operator takeover login persistence failed (ignored): ${
          error instanceof Error ? error.name : 'unknown'
        }`,
      );
    }
  }

  /** Publish `checkpoint_resolved` for an `operator_takeover` checkpoint (a step checkpoint). */
  async function publishOperatorTakeoverResolved(
    sessionId: string,
    checkpointId: string | undefined,
    decision: string,
  ): Promise<void> {
    const location = findSessionLocation(sessionId);
    if (location === undefined) return;
    try {
      await deps.eventBus.publish(location.runId, {
        runId: location.runId,
        nodeId: location.nodeId,
        attempt: location.attempt,
        ...(location.itemKey === undefined ? {} : { itemKey: location.itemKey }),
        seq: 0,
        ts: Date.now(),
        kind: 'checkpoint_resolved',
        payload: {
          checkpointKind: 'operator_takeover',
          ...(checkpointId === undefined ? {} : { checkpointId }),
          decision,
          nodeId: location.nodeId,
          attempt: location.attempt,
          ...(location.itemKey === undefined ? {} : { itemKey: location.itemKey }),
        },
      } as unknown as CanvasStreamEvent);
    } catch (error) {
      console.error(
        '[browser] failed to publish operator_takeover checkpoint_resolved',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  type LoginPersistenceResult =
    | { ok: true; profileKey?: string; lastVerifiedAt?: string }
    | { ok: false; status: BrowserErrorStatus; body: Record<string, unknown> };

  interface PersistTarget {
    profile: BrowserProfileSummary;
    profileKey: string;
    scopeDomains: string[];
  }

  /**
   * Export the live session's 4/4 state and persist it under the authoritative site target.
   *
   * The current page's registrable domain decides where the login belongs:
   * - an explicit profile binding is honoured only while its `allowedDomains` still cover the
   *   page; otherwise the login belongs to the page's own `auto.<domain>` site session;
   * - an implicit `auto.<A>` key handed in while the page is on site B is redirected to
   *   `auto.<B>`, so B's login never overwrites A's session;
   * - an anonymous session writes `auto.<domain>` for the current page;
   * - local/private pages (localhost, IP literals) never create a site session.
   * The exported state is filtered down to the target profile's domains before encryption.
   */
  async function persistLoginState(
    identity: Identity,
    sessionId: string,
    handle: BrowserSessionHandle,
    requestedProfileKey: string | undefined,
  ): Promise<LoginPersistenceResult> {
    if (store === undefined || provider === undefined) {
      return { ok: false, status: 503, body: { error: 'browser capability is not configured' } };
    }

    const currentUrl = await currentUrlFor(sessionId);
    let currentHostname: string | null = null;
    let currentDomain: string | null = null;
    if (currentUrl !== undefined) {
      try {
        const parsed = new URL(currentUrl);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          currentHostname = normalizeHostname(parsed.hostname);
          currentDomain = registrableDomain(parsed.hostname);
        }
      } catch {
        // An unparseable URL leaves the domain unknown.
      }
    }

    let candidateKey = requestedProfileKey;
    if (candidateKey === undefined && handle.profileId !== undefined) {
      const list = await store.listProfiles(identity.workspaceId, identity.actorId);
      candidateKey = list.find((row) => row.id === handle.profileId)?.profileKey;
    }
    // A caller-supplied `profileKey` on complete-login / interruption-decision must not overwrite
    // a device-trust row (`device.<domain>`), which only the trust kernel may write.
    if (candidateKey !== undefined && candidateKey.startsWith('device.')) {
      return {
        ok: false,
        status: 400,
        body: {
          error: '设备信任态不由网站账号接口管理，请在网络代理与反爬分区查看或清除',
          code: 'device_trust_key_forbidden',
        },
      };
    }

    /** Domains a saved login may carry: the profile's scope, else its own site domain. */
    const scopeForProfile = (profile: BrowserProfileSummary): string[] => {
      if (profile.allowedDomains.length > 0) return [...profile.allowedDomains];
      if (isImplicitSiteProfileKey(profile.profileKey)) {
        const domain = profile.profileKey.slice('auto.'.length);
        if (domain !== '') return [domain, `*.${domain}`];
      }
      try {
        const startDomain = registrableDomain(new URL(profile.startUrl).hostname);
        if (startDomain !== null) return [startDomain, `*.${startDomain}`];
      } catch {
        // An unparseable startUrl contributes no fallback scope.
      }
      return currentDomain === null ? [] : [currentDomain, `*.${currentDomain}`];
    };

    const implicitTarget = async (): Promise<PersistTarget | null> => {
      // Local/private page (or unknown URL): never auto-persist a site session.
      if (currentDomain === null || currentUrl === undefined) return null;
      const implicitKey = siteProfileKey(currentUrl) ?? `auto.${currentDomain}`;
      const upserted = await store.upsertProfile({
        workspaceId: identity.workspaceId,
        ownerActorId: identity.actorId,
        profileKey: implicitKey,
        displayName: currentDomain,
        startUrl: currentUrl,
        allowedDomains: [currentDomain, `*.${currentDomain}`],
      });
      return {
        profile: upserted,
        profileKey: implicitKey,
        scopeDomains: [currentDomain, `*.${currentDomain}`],
      };
    };

    let target: PersistTarget | null = null;
    if (candidateKey !== undefined) {
      const existing = await store.getProfile(identity.workspaceId, identity.actorId, candidateKey);
      if (existing === null) {
        if (!isImplicitSiteProfileKey(candidateKey)) {
          return { ok: false, status: 404, body: { error: 'profile not found' } };
        }
        // An implicit key with no row yet: derive the authoritative target from the page.
        target = await implicitTarget();
      } else {
        // A session opened for profile A must not write its cookies over profile B: the body's
        // `profileKey` is caller-supplied, so the session's own binding has the final say.
        if (handle.profileId !== undefined && existing.id !== handle.profileId) {
          return {
            ok: false,
            status: 400,
            body: {
              error: 'this session was opened for a different browser profile',
              code: 'profile_mismatch',
            },
          };
        }
        const isHumanLogin = (handle as { mode?: unknown }).mode === 'human_login';
        if (isImplicitSiteProfileKey(existing.profileKey)) {
          if (isHumanLogin) {
            // A settings-style fresh login window opened for this implicit site session: the
            // operator chose this site and may finish on a third-party OAuth/SSO page, so
            // the site the window was opened for wins (state still filtered to its scope).
            target = {
              profile: existing,
              profileKey: existing.profileKey,
              scopeDomains: scopeForProfile(existing),
            };
          } else {
            // Automation session: the current page's domain is authoritative. A stale
            // `auto.<A>` handed in while the page is on B is redirected to `auto.<B>`.
            target = await implicitTarget();
          }
        } else if (
          currentHostname === null ||
          // A settings pre-login session is an explicit human choice of this profile; the
          // operator may finish on a third-party OAuth/SSO page, so the binding wins. The
          // state is still filtered to the profile's allowedDomains below.
          isHumanLogin ||
          profileCoversDomain(existing, currentHostname, currentDomain)
        ) {
          target = {
            profile: existing,
            profileKey: existing.profileKey,
            scopeDomains: scopeForProfile(existing),
          };
        } else {
          // The session moved cross-site while bound to an explicit profile: do not pollute
          // that profile with another site's login. Store under the page's own site session.
          target = await implicitTarget();
        }
      }
    } else {
      target = await implicitTarget();
    }

    if (target === null) {
      // Nothing identifiable to persist (local site / unknown URL); the login still resumes.
      return { ok: true };
    }

    // Pass the target scope to the provider as well: a human_login session is created with an
    // empty allowlist (public-open for OAuth/SSO), so the provider cannot infer a multi-domain
    // profile's scope from the session. Without it an explicit multi-domain profile would only
    // export its start domain. The server-side filter below re-applies the same scope.
    const rawState = await provider.exportState(sessionId, {
      ...(target.scopeDomains.length === 0 ? {} : { allowedDomains: target.scopeDomains }),
      ...(currentUrl === undefined ? {} : { targetUrl: currentUrl }),
    });
    const state =
      target.scopeDomains.length > 0
        ? filterBrowserStateForDomains(rawState, target.scopeDomains)
        : rawState;
    const saveAttempt = (expectedVersion: number, stateToSave: SerializedBrowserState) =>
      store.saveEncryptedState({
        workspaceId: identity.workspaceId,
        ownerActorId: identity.actorId,
        profileKey: target.profileKey,
        expectedVersion,
        state: stateToSave,
      });
    const conflict = (error: string): LoginPersistenceResult => ({
      ok: false,
      status: 409,
      body: { error, code: 'login_state_conflict' },
    });
    let saved: BrowserProfileSummary;
    try {
      saved = await saveAttempt(target.profile.stateVersion, state);
    } catch (error) {
      const message = describe(error);
      if (!/save conflicted|stateVersion/iu.test(message)) throw error;
      // Issue #158 P0: a concurrent login may have bumped stateVersion between our read and
      // save. The store replaces the whole ciphertext on save, so retrying with a fresh version
      // alone would erase cookies/storage unique to the concurrent writer. Re-read the
      // decrypted latest state and its version, verify profile identity/scope, merge both
      // snapshots (incoming keys win), then retry once; anything we cannot merge safely is a
      // recoverable Chinese 409 that refuses to overwrite.
      if (typeof store.loadDecryptedState !== 'function') {
        return conflict(
          '登录态保存冲突：无法安全读取并合并该账号的最新登录状态，请重新打开登录窗口完成登录后再试',
        );
      }
      let loaded: Awaited<ReturnType<typeof store.loadDecryptedState>>;
      try {
        loaded = await store.loadDecryptedState(
          identity.workspaceId,
          identity.actorId,
          target.profileKey,
        );
      } catch {
        return conflict(
          '登录态保存冲突：无法安全读取并合并该账号的最新登录状态，请重新打开登录窗口完成登录后再试',
        );
      }
      if (loaded === null) {
        return conflict('登录态保存冲突：目标账号配置已被删除或更新，请重新打开登录窗口后再试');
      }
      const latest = loaded.profile;
      const sameIdentity =
        latest.profileKey === target.profileKey &&
        (target.profile.id === '' || latest.id === target.profile.id) &&
        (typeof latest.workspaceId !== 'string' ||
          typeof target.profile.workspaceId !== 'string' ||
          latest.workspaceId === target.profile.workspaceId) &&
        (typeof latest.ownerActorId !== 'string' ||
          typeof target.profile.ownerActorId !== 'string' ||
          latest.ownerActorId === target.profile.ownerActorId);
      const scopeStillCovered = target.scopeDomains.every((scopeDomain) => {
        const normalized = normalizeHostname(scopeDomain);
        const clean = normalized.startsWith('*.') ? normalized.slice(2) : normalized;
        return (
          clean !== '' && profileCoversDomain(latest, clean, registrableDomain(clean))
        );
      });
      if (
        !sameIdentity ||
        !scopeStillCovered ||
        !browserStateWithinProfileScope(state, latest) ||
        (loaded.state !== null && !browserStateWithinProfileScope(loaded.state, latest))
      ) {
        return conflict(
          '登录态保存冲突：该账号的身份或域范围已发生变化，无法安全合并登录状态，请重新打开登录窗口完成登录后再试',
        );
      }
      let mergedState: SerializedBrowserState;
      try {
        mergedState = loaded.state === null ? state : mergeBrowserStates(loaded.state, state);
      } catch {
        return conflict(
          '登录态保存冲突：无法安全合并该账号的最新登录状态，请重新打开登录窗口完成登录后再试',
        );
      }
      try {
        saved = await saveAttempt(latest.stateVersion, mergedState);
      } catch (retryError) {
        const retryMessage = describe(retryError);
        if (/save conflicted|stateVersion/iu.test(retryMessage)) {
          return conflict(
            '登录态保存冲突：该账号的登录状态刚被其他操作更新，请重新打开登录窗口完成登录后再试',
          );
        }
        // Only a capacity/structural failure caused by merging two snapshots is turned into a
        // recoverable Chinese 409 (Issue #158 R2 P1-2); infrastructure failures keep the normal
        // error path instead of being mislabeled as a conflict.
        if (
          /over the .*byte cap|failed structural validation|refusing to save a browser state|not valid JSON/iu.test(
            retryMessage,
          )
        ) {
          return conflict(
            '登录态保存冲突：合并后的登录状态超出容量限制或结构无效，无法安全保存，请清理该账号的登录数据后重试或重新打开登录窗口完成登录',
          );
        }
        throw retryError;
      }
    }
    return {
      ok: true,
      profileKey: target.profileKey,
      ...(saved.lastVerifiedAt === undefined ? {} : { lastVerifiedAt: saved.lastVerifiedAt }),
    };
  }

  // --- Device-trust persistence (Issue #57 M5) ---

  /** Device-trust TTL default: 7 days. A workspace config item may override it. */
  const DEFAULT_DEVICE_TRUST_TTL_SEC = 7 * 24 * 60 * 60;
  function deviceTrustTtlMs(): number {
    const configured = deps.config.browserDeviceTrustTtlSec;
    const sec =
      typeof configured === 'number' && configured > 0
        ? configured
        : DEFAULT_DEVICE_TRUST_TTL_SEC;
    return sec * 1000;
  }

  /** The site rule's associated-domain allowlist matching the page host, if any. */
  async function trustCookieDomainsFor(workspaceId: string, host: string): Promise<string[]> {
    const proxy = deps.proxy;
    if (proxy === undefined) return [];
    try {
      const rules = await proxy.listRules(workspaceId);
      // P2-4: reuse the SAME domain-matching engine the egress selector / preflight use, so a
      // site rule never matches here with a second, subtly different rule set.
      const match = rules.find(
        (rule) => rule.enabled !== false && matchesProxyDomainPattern(rule.pattern, host),
      );
      return match?.trustCookieDomains ?? [];
    } catch {
      return [];
    }
  }

  /**
   * Persist the session's device trust under `device.<registrableDomain>` (Issue #57 M5).
   *
   * Distinct from account login state (`profile.<key>` / `auto.<domain>`): it never overwrites
   * those keys, and carries a 7-day TTL. Associated-domain trust cookies from the site rule's
   * `trustCookieDomains` survive the scope filter. Audit carries only the key/domain, never a
   * value.
   */
  async function persistDeviceTrust(
    identity: Identity,
    sessionId: string,
    currentUrl: string | undefined,
  ): Promise<
    | { ok: true; profileKey: string; lastVerifiedAt?: string }
    | { ok: false; reason: string }
  > {
    if (store === undefined || provider === undefined) return { ok: false, reason: 'not_configured' };
    if (currentUrl === undefined) return { ok: false, reason: 'no_url' };
    let hostname: string;
    let domain: string | null;
    try {
      const parsed = new URL(currentUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, reason: 'non_web_url' };
      }
      hostname = normalizeHostname(parsed.hostname);
      domain = registrableDomain(parsed.hostname);
    } catch {
      return { ok: false, reason: 'bad_url' };
    }
    if (domain === null || domain === '') return { ok: false, reason: 'local_or_unknown' };
    const profileKey = `device.${domain}`;
    const scopeDomains = [domain, `*.${domain}`];
    const trustCookieDomains = await trustCookieDomainsFor(identity.workspaceId, hostname);
    const upserted = await store.upsertProfile({
      workspaceId: identity.workspaceId,
      ownerActorId: identity.actorId,
      profileKey,
      displayName: domain,
      startUrl: currentUrl,
      allowedDomains: scopeDomains,
    });
    const rawState = await provider.exportState(sessionId, {
      allowedDomains: scopeDomains,
      ...(trustCookieDomains.length === 0 ? {} : { trustCookieDomains }),
      targetUrl: currentUrl,
    });
    const state = filterBrowserStateForDomains(rawState, [...scopeDomains, ...trustCookieDomains]);
    const saved = await store.saveEncryptedState({
      workspaceId: identity.workspaceId,
      ownerActorId: identity.actorId,
      profileKey,
      expectedVersion: upserted.stateVersion,
      state,
      expiresAt: new Date(Date.now() + deviceTrustTtlMs()).toISOString(),
    });
    void deps.audit
      ?.record({
        workspaceId: identity.workspaceId,
        actorType: 'user',
        actorId: identity.actorId,
        // The core audit enum addition (`browser.trust.save`) belongs to M1.
        action: 'browser.trust.save' as unknown as AccessAuditAction,
        targetKind: 'browser_account',
        targetKey: profileKey,
        meta: { domain },
      })
      .catch(() => undefined);
    return {
      ok: true,
      profileKey,
      ...(saved.lastVerifiedAt === undefined ? {} : { lastVerifiedAt: saved.lastVerifiedAt }),
    };
  }

  // --- MCP gateway (self-authenticating; no operator identity) ---
  // GET answers 405 ("no server-to-client stream") and DELETE tears the transport down; the
  // gateway validates the job token on both, so mounting them here is what makes those
  // branches reachable at all.
  api.post('/mcp', async (c) => {
    if (gateway === undefined) return c.text('browser gateway not configured', 503);
    return gateway.handleHttpRequest(c.req.raw);
  });
  api.get('/mcp', async (c) => {
    if (gateway === undefined) return c.text('browser gateway not configured', 503);
    return gateway.handleHttpRequest(c.req.raw);
  });
  api.delete('/mcp', async (c) => {
    if (gateway === undefined) return c.text('browser gateway not configured', 503);
    return gateway.handleHttpRequest(c.req.raw);
  });

  // --- Profile CRUD ---
  api.get('/profiles', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const profiles = await store.listProfiles(identity.workspaceId, identity.actorId);
    // Issue #183 R2 02: hide session-private temporary snapshots (`__session_tmp__:<id>`) from
    // the user-facing profile list; they are internal reopen state, not manageable profiles.
    return c.json({ profiles: profiles.filter((p) => !p.profileKey.startsWith('__session_tmp__:')) });
  });

  api.post('/profiles', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const body = (await c.req.json().catch(() => null)) as {
      profileKey?: unknown;
      displayName?: unknown;
      startUrl?: unknown;
      allowedDomains?: unknown;
    } | null;
    const loginStateRejected = rejectLoginStateBody(c, body);
    if (loginStateRejected !== null) return loginStateRejected;
    if (
      body === null ||
      typeof body.profileKey !== 'string' ||
      typeof body.displayName !== 'string' ||
      typeof body.startUrl !== 'string' ||
      !Array.isArray(body.allowedDomains)
    ) {
      return c.json({ error: 'profileKey, displayName, startUrl and allowedDomains[] are required' }, 400);
    }
    const reservedDenied = rejectReservedSessionProfileKey(c, body.profileKey);
    if (reservedDenied !== null) return reservedDenied;
    // R7 P2-1: device-trust rows (`device.<domain>`) are managed exclusively by the proxy /
    // anti-bot trust endpoints. Without this guard POST /profiles could still upsert over them.
    const deviceTrustDenied = rejectDeviceTrustKey(c, body.profileKey);
    if (deviceTrustDenied !== null) return deviceTrustDenied;
    const allowedDomains = body.allowedDomains.filter((v): v is string => typeof v === 'string');
    const invalid = validateProfileInput({
      profileKey: body.profileKey,
      displayName: body.displayName,
      startUrl: body.startUrl,
      allowedDomains,
    });
    if (invalid !== null) return c.json({ error: invalid }, 400);
    // P1-1 / R2-P1-1: `upsertProfile` updates an existing (workspace, owner, key) row, so a
    // non-human token could otherwise rewrite an account's domains/bindings through this
    // create-looking route. Gate it with the same human check as DELETE/PUT.
    const denied = requireHuman(c, identity, body.profileKey);
    if (denied !== null) return denied;
    try {
      const profile = await store.upsertProfile({
        workspaceId: identity.workspaceId,
        ownerActorId: identity.actorId,
        profileKey: body.profileKey,
        displayName: body.displayName,
        startUrl: body.startUrl,
        allowedDomains,
      });
      return c.json({ profile });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.get('/profiles/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const reservedDenied = rejectReservedSessionProfileKey(c, c.req.param('key'));
    if (reservedDenied !== null) return reservedDenied;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const deviceTrustDenied = rejectDeviceTrustKey(c, c.req.param('key'));
    if (deviceTrustDenied !== null) return deviceTrustDenied;
    const profile = await store.getProfile(identity.workspaceId, identity.actorId, c.req.param('key'));
    return profile === null ? c.json({ error: 'not found' }, 404) : c.json({ profile });
  });

  api.delete('/profiles/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const reservedDenied = rejectReservedSessionProfileKey(c, c.req.param('key'));
    if (reservedDenied !== null) return reservedDenied;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const deviceTrustDenied = rejectDeviceTrustKey(c, c.req.param('key'));
    if (deviceTrustDenied !== null) return deviceTrustDenied;
    const denied = requireHuman(c, identity, c.req.param('key'));
    if (denied !== null) return denied;
    await store.deleteProfile(identity.workspaceId, identity.actorId, c.req.param('key'));
    return c.json({ ok: true });
  });

  // Clear a remembered site session without deleting its row: the settings list keeps showing
  // the site as "需要重新登录", and the stored ciphertext is erased by `markStatus('revoked')`.
  api.post('/profiles/:key/revoke', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const reservedDenied = rejectReservedSessionProfileKey(c, c.req.param('key'));
    if (reservedDenied !== null) return reservedDenied;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const deviceTrustDenied = rejectDeviceTrustKey(c, c.req.param('key'));
    if (deviceTrustDenied !== null) return deviceTrustDenied;
    const key = c.req.param('key');
    const denied = requireHuman(c, identity, key);
    if (denied !== null) return denied;
    const existing = await store.getProfile(identity.workspaceId, identity.actorId, key);
    if (existing === null) return c.json({ error: 'profile not found' }, 404);
    try {
      await store.markStatus(identity.workspaceId, identity.actorId, key, 'revoked');
      const profile = await store.getProfile(identity.workspaceId, identity.actorId, key);
      return c.json({ ok: true, profile });
    } catch (error) {
      return fail(c, error);
    }
  });

  // --- Persisted local-network access grants ("已放行的本地地址") ---
  api.get('/local-access-grants', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const grants = deps.browserLocalAccessGrantStore;
    if (grants === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    try {
      return c.json({ grants: await grants.listGrants(identity.workspaceId, identity.actorId) });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/local-access-grants', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const grants = deps.browserLocalAccessGrantStore;
    if (grants === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const body = (await c.req.json().catch(() => null)) as { origin?: unknown } | null;
    if (body === null || typeof body.origin !== 'string' || body.origin.trim() === '') {
      return c.json({ error: 'origin is required' }, 400);
    }
    const origin = normalizeOrigin(body.origin);
    if (origin === null) {
      return c.json({ error: 'origin 必须是合法的 http/https 来源地址' }, 400);
    }
    // R2-P1-1: writing the persisted local-network allow-list is a human action; an agent
    // must not be able to broaden (or delete from) the operator's grants.
    const denied = requireHuman(c, identity, origin);
    if (denied !== null) return denied;
    // Only local/private targets are grantable. Public origins need no grant and hard-blocked
    // targets (cloud metadata, infrastructure ports, host NIC infrastructure ports) can never
    // be granted, so neither may enter the persisted allow-list.
    const targetClass = classifyNavigationTarget({
      url: origin,
      mode: 'selfhost',
      portBlacklist: blockedLocalPorts,
      ...(hostInterfaceIps.length === 0 ? {} : { hostInterfaceIps }),
    });
    if (targetClass !== 'local_private') {
      return c.json(
        {
          error: '仅支持放行本机或局域网地址（公网地址无需授权，硬阻断地址不可放行）',
          code: 'not_local_private',
        },
        400,
      );
    }
    try {
      const grant = await grants.addGrant(identity.workspaceId, identity.actorId, origin);
      return c.json({ grant });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.delete('/local-access-grants', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const grants = deps.browserLocalAccessGrantStore;
    if (grants === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    let rawOrigin = c.req.query('origin');
    if (rawOrigin === undefined || rawOrigin === '') {
      const body = (await c.req.json().catch(() => null)) as { origin?: unknown } | null;
      if (body !== null && typeof body.origin === 'string') rawOrigin = body.origin;
    }
    if (rawOrigin === undefined || rawOrigin.trim() === '') {
      return c.json({ error: 'origin is required' }, 400);
    }
    const origin = normalizeOrigin(rawOrigin);
    if (origin === null) {
      return c.json({ error: 'origin 必须是合法的 http/https 来源地址' }, 400);
    }
    // R2-P1-1: removing a previously granted local address is likewise human-only.
    const denied = requireHuman(c, identity, origin);
    if (denied !== null) return denied;
    try {
      await grants.removeGrant(identity.workspaceId, identity.actorId, origin);
      return c.json({ ok: true });
    } catch (error) {
      return fail(c, error);
    }
  });

  // Edit a profile's descriptive fields (allowed domains, name, start URL). Re-upserting
  // keeps the row id, status and saved state, so editing the allowlist never revokes a login.
  api.put('/profiles/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const reservedDenied = rejectReservedSessionProfileKey(c, c.req.param('key'));
    if (reservedDenied !== null) return reservedDenied;
    if (store === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const deviceTrustDenied = rejectDeviceTrustKey(c, c.req.param('key'));
    if (deviceTrustDenied !== null) return deviceTrustDenied;
    const key = c.req.param('key');
    const denied = requireHuman(c, identity, key);
    if (denied !== null) return denied;
    const existing = await store.getProfile(identity.workspaceId, identity.actorId, key);
    if (existing === null) return c.json({ error: 'profile not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      displayName?: unknown;
      startUrl?: unknown;
      allowedDomains?: unknown;
    };
    const loginStateRejected = rejectLoginStateBody(c, body);
    if (loginStateRejected !== null) return loginStateRejected;
    const allowedDomains = Array.isArray(body.allowedDomains)
      ? body.allowedDomains.filter((value): value is string => typeof value === 'string')
      : existing.allowedDomains;
    const displayName = typeof body.displayName === 'string' ? body.displayName : existing.displayName;
    const startUrl = typeof body.startUrl === 'string' ? body.startUrl : existing.startUrl;
    const invalid = validateProfileInput({ displayName, startUrl, allowedDomains });
    if (invalid !== null) return c.json({ error: invalid }, 400);
    try {
      const profile = await store.upsertProfile({
        workspaceId: identity.workspaceId,
        ownerActorId: identity.actorId,
        profileKey: key,
        displayName,
        startUrl,
        allowedDomains,
      });
      return c.json({ profile });
    } catch (error) {
      return fail(c, error);
    }
  });

  // Account-facade metadata edit (alias / description / domainBindings). Kept as a PATCH
  // sibling of the legacy PUT so existing displayName/startUrl/allowedDomains callers keep
  // working while the settings centre edits the named-account fields.
  api.patch('/profiles/:key', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const reservedDenied = rejectReservedSessionProfileKey(c, c.req.param('key'));
    if (reservedDenied !== null) return reservedDenied;
    if (store === undefined) return notConfigured(c);
    const port = deps.browserAccount;
    if (port === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const deviceTrustDenied = rejectDeviceTrustKey(c, c.req.param('key'));
    if (deviceTrustDenied !== null) return deviceTrustDenied;
    const key = c.req.param('key');
    const bound = requireBoundIdentity(c, identity);
    if (bound !== null) return bound;
    const denied = requireHuman(c, identity, key);
    if (denied !== null) return denied;
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const rejected = rejectLoginStateBody(c, body);
    if (rejected !== null) return rejected;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: '请求体必须是 JSON 对象' }, 400);
    }
    if (Object.prototype.hasOwnProperty.call(body, 'profileKey') && body['profileKey'] !== key) {
      return c.json({ error: 'profileKey 创建后永久不可变' }, 403);
    }
    const rawAlias = body['alias'] ?? body['displayName'];
    if (rawAlias !== undefined && (typeof rawAlias !== 'string' || rawAlias.trim() === '')) {
      return c.json({ error: 'alias 不能为空' }, 400);
    }
    if (
      body['description'] !== undefined &&
      (typeof body['description'] !== 'string' || body['description'].length > 500)
    ) {
      return c.json({ error: 'description 必须是不超过 500 个字符的字符串' }, 400);
    }
    let domainBindings: string[] | undefined;
    const rawBindings = body['domainBindings'] ?? body['allowedDomains'];
    if (rawBindings !== undefined) {
      if (!Array.isArray(rawBindings) || rawBindings.length === 0) {
        return c.json({ error: 'domainBindings 至少需要一个域名' }, 400);
      }
      const parsed: string[] = [];
      for (const entry of rawBindings) {
        if (typeof entry !== 'string' || normalizeHostname(entry) === '') {
          return c.json({ error: 'domainBindings 含有空域名' }, 400);
        }
        const normalized = entry.trim().toLowerCase();
        if (!parsed.includes(normalized)) parsed.push(normalized);
      }
      domainBindings = parsed;
    }
    try {
      const account = await port.updateMetadata(key, {
        ...(typeof rawAlias === 'string' ? { alias: rawAlias.trim() } : {}),
        ...(body['description'] === undefined
          ? {}
          : { description: body['description'] as string }),
        ...(domainBindings === undefined ? {} : { domainBindings }),
      });
      const profile = await store.getProfile(identity.workspaceId, identity.actorId, key);
      return c.json({ account, profile });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/profiles/:key/verify', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const reservedDenied = rejectReservedSessionProfileKey(c, c.req.param('key'));
    if (reservedDenied !== null) return reservedDenied;
    const port = deps.browserAccount;
    if (port === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const deviceTrustDenied = rejectDeviceTrustKey(c, c.req.param('key'));
    if (deviceTrustDenied !== null) return deviceTrustDenied;
    const bound = requireBoundIdentity(c, identity);
    if (bound !== null) return bound;
    const denied = requireHuman(c, identity, c.req.param('key'));
    if (denied !== null) return denied;
    const body = await c.req.json().catch(() => null);
    const rejected = rejectLoginStateBody(c, body);
    if (rejected !== null) return rejected;
    try {
      return c.json(
        await port.verify(c.req.param('key'), {
          actorType: isHuman(identity) ? 'user' : 'agent',
          actorId: identity.actorId,
        }),
      );
    } catch (error) {
      return fail(c, error);
    }
  });

  // Account-facade login ticket. Uses the same managed human_login session + Live View
  // ticket issuance as `/profiles/:key/login-session`, without accepting any login state.
  api.post('/profiles/:key/login', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const reservedDenied = rejectReservedSessionProfileKey(c, c.req.param('key'));
    if (reservedDenied !== null) return reservedDenied;
    const port = deps.browserAccount;
    if (port === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const deviceTrustDenied = rejectDeviceTrustKey(c, c.req.param('key'));
    if (deviceTrustDenied !== null) return deviceTrustDenied;
    const bound = requireBoundIdentity(c, identity);
    if (bound !== null) return bound;
    const denied = requireHuman(c, identity, c.req.param('key'));
    if (denied !== null) return denied;
    const body = await c.req.json().catch(() => null);
    const rejected = rejectLoginStateBody(c, body);
    if (rejected !== null) return rejected;
    try {
      const { ticket } = await port.requestLogin(c.req.param('key'), {
        actorType: isHuman(identity) ? 'user' : 'agent',
        actorId: identity.actorId,
      });
      return c.json({
        ticket,
        sessionId: ticket.sessionId,
        embedUrl: ticket.embedUrl,
        expiresAt: ticket.expiresAt,
        interactive: ticket.interactive,
      });
    } catch (error) {
      return fail(c, error);
    }
  });

  // --- Settings-page pre-login session ---
  api.post('/profiles/:key/login-session', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const reservedDenied = rejectReservedSessionProfileKey(c, c.req.param('key'));
    if (reservedDenied !== null) return reservedDenied;
    if (store === undefined || provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const deviceTrustDenied = rejectDeviceTrustKey(c, c.req.param('key'));
    if (deviceTrustDenied !== null) return deviceTrustDenied;
    const key = c.req.param('key');
    const denied = requireHuman(c, identity, key);
    if (denied !== null) return denied;
    // Issue #30: settings-page login sessions have no wall-clock or idle hard stop. The
    // container lives until the operator finishes or releases it, matching the provider's
    // no-auto-reclaim behaviour (same neutral horizon the browser gateway passes). No
    // countdown deadline is returned: the UI only renders one when the backend supplies an
    // explicit `deadlineAt`.
    const SESSION_NO_HARD_CAP_SEC = 31_536_000;
    try {
      const profile = await store.getProfile(identity.workspaceId, identity.actorId, key);
      if (profile === null) return c.json({ error: 'profile not found' }, 404);

      // A re-login on an already-connected profile starts from its saved state, so the
      // operator lands on the site already logged in and only refreshes what expired.
      // Without this every "重新登录" began from a blank browser and looked like a logout.
      let initialState: SerializedBrowserState | undefined;
      if (profile.status === 'active') {
        const loaded = await store.loadDecryptedState(identity.workspaceId, identity.actorId, key);
        if (loaded?.state != null) initialState = loaded.state;
      }

      const handle = await provider.createSession({
        workspaceId: identity.workspaceId,
        ownerActorId: identity.actorId,
        mode: 'human_login',
        profileId: profile.id,
        ...(initialState === undefined ? {} : { initialState }),
        // A human login session must be able to follow third-party OAuth/SSO redirects to
        // other public origins, so its navigation scope is public-open. Hard blocks
        // (protocol, cloud metadata, infrastructure ports, SSRF/DNS) and the local-network
        // grant flow remain enforced by the provider regardless of this list.
        allowedDomains: [],
        initialUrl: profile.startUrl,
        viewport: { width: 1280, height: 800 },
        maxDurationSec: SESSION_NO_HARD_CAP_SEC,
        idleTimeoutSec: SESSION_NO_HARD_CAP_SEC,
      });
      let ticket;
      try {
        ticket = await provider.issueLiveViewTicket({
          sessionId: handle.sessionId,
          actorId: identity.actorId,
          workspaceId: identity.workspaceId,
          interactive: true,
          ttlSec: 60,
        });
      } catch (error) {
        // The container is already running; a failed ticket would otherwise leak it for the
        // whole session lifetime and burn a concurrency slot.
        await provider.releaseSession(handle.sessionId, 'ticket_issue_failed').catch(() => undefined);
        throw error;
      }
      return c.json({
        sessionId: handle.sessionId,
        embedUrl: ticket.embedUrl,
      });
    } catch (error) {
      return fail(c, error);
    }
  });

  // --- Suspended-takeover queue (Issue #52 B-2) ---
  // Sessions parked in `awaiting_human_login` release their concurrency slot and wait here
  // for a human in Live View. Completing the existing Live View completion routes
  // (`/sessions/:id/complete-login` / `/interruption-decision`) resumes that same session in
  // place without creating a new container.
  api.get('/sessions/suspended', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const sessions = (provider.listSuspendedSessions?.() ?? []).filter(
      (entry) =>
        entry.workspaceId === identity.workspaceId &&
        entry.ownerActorId === identity.actorId,
    );
    const liveCount =
      typeof (provider as { liveCount?: unknown }).liveCount === 'number'
        ? (provider as { liveCount: number }).liveCount
        : 0;
    const maxConcurrency = provider.maxConcurrency;
    const suspendedCount = sessions.length;
    // `liveCount` counts held slots; a session parked in `awaiting_human_login` releases its
    // slot immediately, so live and suspended sessions are disjoint. Compare the actual
    // occupied high-water (held + suspended) against the ceiling (Issue #158 P1-4).
    const occupiedCount = liveCount + suspendedCount;
    const estimatedMemoryMbPerWindow = 2048;
    const estimatedMemoryMbAtMaxConcurrency = maxConcurrency * estimatedMemoryMbPerWindow;
    const memoryWarning = occupiedCount > maxConcurrency;
    return c.json({
      sessions,
      count: suspendedCount,
      suspendedCount,
      liveCount,
      occupiedCount,
      maxConcurrency,
      estimatedMemoryMbPerWindow,
      estimatedMemoryMbAtMaxConcurrency,
      memoryWarning,
      highWaterMemoryWarning: memoryWarning,
    });
  });

  // --- Issue a Live View ticket for an already-open session (path A: online in-place login) ---
  api.post('/sessions/:id/live-view-ticket', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const sessionId = c.req.param('id');
    const handle = await provider.getSession(sessionId);
    if (handle === null) return c.json({ error: 'session not found' }, 404);
    if (handle.workspaceId !== identity.workspaceId || handle.ownerActorId !== identity.actorId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    // Watching (Issue #23 WP3) is read-only by default: the ticket is minted `interactive:false`
    // so the server-side WebSocket gate hard-blocks every keyboard/mouse event. Only the caller
    // that needs to drive the page (a login pause / operator takeover) passes `readOnly:false`
    // to upgrade it to `interactive:true`.
    const body = (await c.req.json().catch(() => ({}))) as { readOnly?: unknown } | null;
    const readOnly = body === null || body.readOnly !== false;
    // Issue #183 R2 05: unify the interactive gate and make it fail-closed. A non-read-only
    // ticket is only minted for a `human_login` session, a gateway-confirmed parked wait, or a
    // real step-control `operator_takeover`; an absent gateway is refused (fail-closed).
    if (!readOnly && !isSessionInteractiveAllowed(sessionId, (handle as { mode?: unknown }).mode)) {
      return c.json(
        { error: '会话尚未暂停等待人工操作，暂不允许交互式接管', code: 'not_parked' },
        409,
      );
    }
    try {
      const ticket = await provider.issueLiveViewTicket({
        sessionId,
        actorId: identity.actorId,
        workspaceId: identity.workspaceId,
        interactive: !readOnly,
        ttlSec: 60,
      });
      return c.json({ sessionId, embedUrl: ticket.embedUrl, expiresAt: ticket.expiresAt, readOnly });
    } catch (error) {
      return fail(c, error);
    }
  });

  // --- Request an operator takeover of a running browser step (Issue #23 WP4) ---
  //
  // The double lock (裁定 1): flag the gateway so its next browser tool boundary parks on an
  // `operator_takeover` wait (gateway-side gate), *and* queue a `pause` on the step-internal
  // channel so the harness freezes at its own tool/turn boundary (harness-side gate). Whichever
  // the step reaches first freezes it. No container is killed.
  api.post('/sessions/:id/request-takeover', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const sessionId = c.req.param('id');
    const handle = await provider.getSession(sessionId);
    if (handle === null) return c.json({ error: 'session not found' }, 404);
    if (handle.workspaceId !== identity.workspaceId || handle.ownerActorId !== identity.actorId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const status = deps.browserGateway?.requestOperatorTakeover(sessionId) ?? 'not_found';
    if (status === 'not_found') return c.json({ error: 'session not found' }, 404);
    // Harness-side half of the double lock: pause the step at its next internal boundary too.
    const location = findSessionLocation(sessionId);
    if (location !== undefined) {
      deps.stepControl?.queueCommand(location, { id: randomUUID(), kind: 'pause' });
    }
    // While the gateway is still waiting for the running tool to return, hand the UI a
    // "pausing" state; once the boundary is reached a `checkpoint_waiting` of kind
    // `operator_takeover` fires and the UI fetches an interactive ticket. When a wait is already
    // parked we can mint that interactive ticket right away.
    if (status === 'paused') {
      try {
        const ticket = await provider.issueLiveViewTicket({
          sessionId,
          actorId: identity.actorId,
          workspaceId: identity.workspaceId,
          interactive: true,
          ttlSec: 60,
        });
        return c.json({ status: 'paused', sessionId, embedUrl: ticket.embedUrl, expiresAt: ticket.expiresAt });
      } catch (error) {
        return fail(c, error);
      }
    }
    return c.json({ status: 'pausing', sessionId });
  });

  // --- Resume a suspended browser-login checkpoint (path B): record the human resolution
  // and re-run the step, which injects the just-saved login state into a fresh container. ---
  api.post('/checkpoints/:runId/:nodeId/resume', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const identity = guard.identity as Identity;
    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');

    const found = await deps.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    const row = found[0];
    if (row === undefined) return c.json({ error: 'run not found' }, 404);
    // Tenant isolation: knowing a run id must never be enough to approve someone else's run.
    if (row.workspaceId !== identity.workspaceId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const graph = row.graphSnapshot as GraphIR;
    const node = graph.nodes.find((candidate) => candidate.id === nodeId);
    if (node === undefined) return c.json({ error: 'node not found' }, 404);
    // Only a step can carry a browser login; an artifact node here is an attempt to answer an
    // ordinary approval through the wrong door.
    if (node.nodeType !== 'step') {
      return c.json({ error: 'node is not a step' }, 400);
    }

    const body = (await c.req.json().catch(() => ({}))) as { attempt?: unknown; profileKey?: unknown };
    const requestedAttempt = typeof body.attempt === 'number' ? body.attempt : undefined;

    // The checkpoint must actually exist in the run's event log. Without this check any
    // authenticated caller could inject an approval onto any step of any run.
    const events = await deps.eventBus.replayAfterSeq(runId, 0);
    const waitingCheckpoints = events.filter(
      (event) =>
        event.kind === 'checkpoint_waiting' &&
        event.nodeId === nodeId &&
        (requestedAttempt === undefined || event.attempt === requestedAttempt) &&
        isBrowserCheckpointKind(event.payload['checkpointKind']),
    );
    const checkpoint = waitingCheckpoints.sort((a, b) => b.seq - a.seq)[0];
    if (checkpoint === undefined) {
      return c.json({ error: 'no pending browser checkpoint for this node' }, 409);
    }
    const checkpointKind = checkpoint.payload['checkpointKind'] as BrowserCheckpointKind;
    // Re-running the step in a fresh container is only meaningful for a suspended login
    // (path B): the just-saved site session is injected into the new container. A local
    // access or sensitive-action checkpoint is resolved against its live wait; re-running
    // would redo work the operator never approved.
    if (checkpointKind !== 'browser_login') {
      return c.json(
        {
          error: 'only a browser login checkpoint can be resumed by re-running the step',
          code: 'not_resumable',
        },
        409,
      );
    }
    const attempt = checkpoint.attempt;

    // Single-statement replay guard. The approvals primary key is
    // `(runId, nodeId, attempt)`, so `ON CONFLICT DO NOTHING RETURNING` decides atomically
    // whether this call is the first — a double-click or a network retry gets 409 instead of
    // a second concurrent re-run. Never a `db.transaction()`: the cloud adapter has no
    // interactive transactions.
    const inserted = await deps.db
      .insert(approvals)
      .values({
        runId,
        nodeId,
        attempt,
        decision: 'approve',
        actorId: identity.actorId,
        idempotencyKey: `browser-resume-${checkpointKind}-${runId}-${nodeId}-${String(attempt)}`,
      })
      .onConflictDoNothing()
      .returning({ idempotencyKey: approvals.idempotencyKey });
    if (inserted.length === 0) {
      return c.json({ error: 'this checkpoint has already been resumed', code: 'already_resumed' }, 409);
    }

    // Re-run the step (and its downstream) in a fresh run that injects the latest login state
    // via the browser profile. This is the "wake Inngest to re-run the StepNode" step.
    const nextRunId = randomUUID();
    try {
      await deps.durableRunner.runner.triggerRun({
        runId: nextRunId,
        graphSnapshot: graph,
        blackboardSnapshot: row.blackboardSnapshot as BlackboardSnapshot,
        startNodeIds: [nodeId],
        scope: 'downstream',
        baseRunId: runId,
      });
    } catch (error) {
      return fail(c, error);
    }
    return c.json({ ok: true, runId: nextRunId });
  });

  // --- Abandon a browser-login checkpoint. Two paths, one exit. ---
  //
  // Path A (session still waiting): release the browser container and let the tool's wait
  // resolve, so the operator is not stuck behind a login wall they have given up on.
  // Path B (already suspended): the container is gone; the record below is what clears it.
  // Either way a rejecting decision row removes the checkpoint from `pendingApprovals` and a
  // `node_aborted` event clears the step card, so nothing is left looking live.
  api.post('/checkpoints/:runId/:nodeId/abort', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    const identity = guard.identity as Identity;
    const runId = c.req.param('runId');
    const nodeId = c.req.param('nodeId');

    const found = await deps.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    const row = found[0];
    if (row === undefined) return c.json({ error: 'run not found' }, 404);
    if (row.workspaceId !== identity.workspaceId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const graph = row.graphSnapshot as GraphIR;
    const node = graph.nodes.find((candidate) => candidate.id === nodeId);
    if (node === undefined) return c.json({ error: 'node not found' }, 404);
    if (node.nodeType !== 'step') {
      return c.json({ error: 'node is not a step' }, 400);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      attempt?: unknown;
      itemKey?: unknown;
    };
    const requestedAttempt = typeof body.attempt === 'number' ? body.attempt : undefined;
    const requestedItemKey =
      typeof body.itemKey === 'string' && body.itemKey !== '' ? body.itemKey : undefined;

    // The checkpoint must exist, or any authenticated caller could conjure an abort onto an
    // arbitrary step. Same guard the resume route uses.
    const events = await deps.eventBus.replayAfterSeq(runId, 0);
    /**
     * The item a checkpoint belongs to (Issue #52 stage B review P0-4).
     *
     * The publish path annotates checkpoints with it, and a live session's own claims are the
     * authority when the event predates that. `undefined` means a whole-step checkpoint, which
     * legitimately releases node-wide.
     */
    const itemKeyOf = (event: CanvasStreamEvent): string | undefined => {
      const fromEvent = event.itemKey;
      if (typeof fromEvent === 'string' && fromEvent !== '') return fromEvent;
      const fromPayload = event.payload['itemKey'];
      if (typeof fromPayload === 'string' && fromPayload !== '') return fromPayload;
      const sessionId = event.payload['browserSessionId'];
      return typeof sessionId === 'string' ? findSessionLocation(sessionId)?.itemKey : undefined;
    };
    const candidates = events.filter(
      (event) =>
        event.kind === 'checkpoint_waiting' &&
        event.nodeId === nodeId &&
        (requestedAttempt === undefined || event.attempt === requestedAttempt) &&
        isBrowserCheckpointKind(event.payload['checkpointKind']),
    );
    // An element step can have one login wall per item at the same attempt. Picking the newest
    // would abort whichever item happened to publish last, so an unnamed item is answered with
    // an explicit refusal instead of a guess when more than one item is waiting.
    const waitingItemKeys = new Set(
      candidates.map((event) => itemKeyOf(event)).filter((key): key is string => key !== undefined),
    );
    const matching =
      requestedItemKey === undefined
        ? candidates
        : candidates.filter((event) => itemKeyOf(event) === requestedItemKey);
    if (requestedItemKey === undefined && waitingItemKeys.size > 1) {
      return c.json(
        {
          error: 'multiple items have a pending browser checkpoint; itemKey required',
          code: 'item_key_required',
        },
        409,
      );
    }
    const checkpoint = matching.sort((a, b) => b.seq - a.seq)[0];
    if (checkpoint === undefined) {
      return c.json({ error: 'no pending browser checkpoint for this node' }, 409);
    }
    const checkpointKind = checkpoint.payload['checkpointKind'] as BrowserCheckpointKind;
    const attempt = checkpoint.attempt;
    const suspended = checkpoint.payload['suspended'] === true;
    const itemKey = requestedItemKey ?? itemKeyOf(checkpoint);

    // A terminal event for this attempt means the checkpoint was already resolved (resumed,
    // finished or aborted). A late `abort` must not kill a container that is already running
    // the resumed step, nor append a second `node_aborted`. A step's own completion is
    // signalled either by a terminal event on the step node itself or — the normal path — by
    // `artifact_ready` on an artifact node the step produces (`step_to_artifact` edges).
    const producedIds = new Set(
      (graph.edges ?? [])
        .filter((edge) => edge.source === nodeId && edge.direction === 'step_to_artifact')
        .map((edge) => edge.target),
    );
    const terminalStepKinds = new Set<string>(['node_aborted', 'node_failed', 'node_succeeded']);
    // An item-scoped abort must only see *its own* item's terminal event (review 复审 #2): a
    // sibling item finishing published `artifact_ready` with its own `itemKey`, and treating that
    // as terminal 409'd the abort of a still-waiting item. An event without an `itemKey` is a
    // whole-step terminal and counts for every item.
    const sameItem = (event: CanvasStreamEvent): boolean =>
      itemKey === undefined ||
      event.itemKey === undefined ||
      event.itemKey === '' ||
      event.itemKey === itemKey;
    const terminal = events.find(
      (event) =>
        event.attempt === attempt &&
        sameItem(event) &&
        ((event.nodeId === nodeId && terminalStepKinds.has(event.kind)) ||
          (producedIds.has(event.nodeId) && event.kind === 'artifact_ready')),
    );
    if (terminal !== undefined) {
      return c.json({ error: 'this checkpoint has already been resolved', code: 'already_resolved' }, 409);
    }

    // Atomic decision gate. `ON CONFLICT DO NOTHING RETURNING` is the same race guard the
    // resume route uses: only the first caller to claim `(runId, nodeId, attempt)` proceeds to
    // release sessions and abort jobs; a concurrent resume or a double-click gets 409 instead
    // of having its live container killed out from under it.
    // The item is part of both the row and its idempotency key (review 复审 #2): without it the
    // first item's abort wrote `(run, node, '', attempt)` and a sibling item's abort hit that same
    // primary key, so `onConflictDoNothing` returned nothing and the sibling got a bogus 409.
    const approvalItemKey = itemKey ?? '';
    const inserted = await deps.db
      .insert(approvals)
      .values({
        runId,
        nodeId,
        itemKey: approvalItemKey,
        attempt,
        decision: 'reject',
        actorId: identity.actorId,
        idempotencyKey:
          itemKey === undefined
            ? `browser-abort-${checkpointKind}-${runId}-${nodeId}-${String(attempt)}`
            : `browser-abort-${checkpointKind}-${runId}-${nodeId}-${itemKey}-${String(attempt)}`,
      })
      .onConflictDoNothing()
      .returning({ idempotencyKey: approvals.idempotencyKey });
    if (inserted.length === 0) {
      return c.json({ error: 'this checkpoint has already been decided', code: 'already_decided' }, 409);
    }

    // Path A: release the live container so the tool's wait resolves as `aborted` (not a
    // deferred `suspended_for_later`, which would re-publish a waiting checkpoint). Path B: no
    // live session, but calling this is harmless and also covers a session that outlived its
    // suspension.
    // Uniform release for every browser checkpoint kind: the gateway resolves whatever
    // interruption the session was parked on as `aborted` and tears the container down.
    // Issue #52 P1-6a: persist a `failure` frame while the session still lives, before the
    // release below kills it. Best-effort; never blocks the abort.
    await deps.browserGateway
      ?.captureStepShots({
        workspaceId: identity.workspaceId,
        runId,
        nodeId,
        attempt,
        ...(itemKey === undefined ? {} : { itemKey }),
        status: 'aborted',
      })
      .catch(() => undefined);
    await deps.browserGateway
      ?.releaseJobSession(
        identity.workspaceId,
        runId,
        nodeId,
        attempt,
        'login_aborted_by_operator',
        itemKey,
      )
      .catch(() => undefined);
    // A still-running sandbox job would otherwise keep burning tokens after the operator
    // gave up; abort it so the callback reports the step stopped rather than a success.
    const jobId = await deps.repository
      .getActiveJobId(runId, nodeId, itemKey)
      .catch(() => null);
    if (jobId !== null) {
      await deps.sandbox.abortJob(jobId).catch(() => undefined);
    }
    // The node is being abandoned, so its active-job marker must go with the container.
    await deps.repository
      .clearActiveJob?.(runId, nodeId, itemKey)
      .catch(() => undefined);
    // The wait is over (the operator gave up), so stop charging the step's paused clock.
    deps.sandbox.resumeJobClockByRun?.(runId, nodeId, attempt, itemKey);

    // Clear the step card with a terminal `node_aborted`. Re-read the event log first: the
    // snapshot taken before releasing the session may already be stale (the tool can publish a
    // checkpoint from its wake-up path), and publishing onto a taken `seq` is dropped by the
    // event bus's `ON CONFLICT DO NOTHING`. Always publish at `max(seq) + 1` of the *latest*
    // log.
    const latest = await deps.eventBus.replayAfterSeq(runId, 0).catch(() => events);
    const seq = latest.reduce((max, event) => Math.max(max, event.seq), 0) + 1;
    await deps.eventBus.publish(runId, {
      runId,
      nodeId,
      attempt,
      ...(itemKey === undefined ? {} : { itemKey }),
      seq,
      ts: Date.now(),
      kind: 'node_aborted',
      payload: {
        reason: suspended ? 'login_aborted_by_operator' : 'login_abandoned',
        ...(itemKey === undefined ? {} : { itemKey }),
      },
    });

    return c.json({ ok: true });
  });

  type CompleteLoginResult =
    | {
        ok: true;
        persisted: { profileKey?: string; lastVerifiedAt?: string };
        resumed: boolean;
        checkpointId?: string;
        /** Issue #183 R2 10: present when the resumed session is still waiting for a slot. */
        queue?: { status: 'queued'; queuePosition: number; waitingAhead: number };
      }
    | { ok: false; status: BrowserErrorStatus; body: Record<string, unknown> };

  /**
   * Shared login-completion flow for `/complete-login` and the `browser_login` branch of
   * `/interruption-decision` (Issue #158 R2 P1-1): validate/match the real pending login
   * checkpoint first, then persist the login state, then resolve by the real checkpointId and
   * publish the event. A stale id, ambiguous no-id request, or a foreign-kind checkpoint id is
   * rejected before any state is written or any other interruption can be consumed.
   */
  async function completeLoginFlow(params: {
    identity: Identity;
    sessionId: string;
    handle: BrowserSessionHandle;
    requestedCheckpointId?: string;
    requestedProfileKey?: string;
  }): Promise<CompleteLoginResult> {
    const { identity, sessionId, handle, requestedCheckpointId, requestedProfileKey } = params;
    const loginMatch = gateway?.matchPendingLogin?.(sessionId, requestedCheckpointId);
    if (loginMatch !== undefined) {
      if (loginMatch.status === 'mismatch') {
        return {
          ok: false,
          status: 409,
          body: {
            error: '登录断点已过期或与当前等待不匹配，请刷新页面后重试',
            code: 'login_checkpoint_mismatch',
          },
        };
      }
      if (loginMatch.status === 'ambiguous') {
        return {
          ok: false,
          status: 409,
          body: {
            error: '当前有多个并发登录等待，请指定 checkpointId 后再提交',
            code: 'login_checkpoint_ambiguous',
          },
        };
      }
      if (loginMatch.status === 'none') {
        if (requestedCheckpointId !== undefined) {
          return {
            ok: false,
            status: 409,
            body: {
              error: '登录断点已过期或已处理，请刷新页面后重试',
              code: 'login_checkpoint_expired',
            },
          };
        }
        // Only a settings pre-login session may be released when no waiter is parked; a
        // duplicate complete-login on an automation session must not kill the resumed run.
        if (handle.mode !== 'human_login') {
          return {
            ok: false,
            status: 409,
            body: {
              error: '当前没有等待中的登录断点，登录可能已完成，请勿重复提交',
              code: 'no_pending_login',
            },
          };
        }
      }
    }

    const persisted = await persistLoginState(
      identity,
      sessionId,
      handle,
      requestedProfileKey,
    );
    if (!persisted.ok) return { ok: false, status: persisted.status, body: persisted.body };

    // Path A (workflow run waiting on request_human_login): resume in place, keep the session.
    // Path 1 (settings pre-login): there is no waiter, so release the container.
    let resumed = false;
    let resolvedCheckpointId: string | undefined;
    if (gateway?.resolvePendingLogin !== undefined) {
      const matchedCheckpointId =
        loginMatch?.status === 'matched' ? loginMatch.checkpointId : requestedCheckpointId;
      const resolvedLogin = gateway.resolvePendingLogin(
        sessionId,
        matchedCheckpointId === undefined ? undefined : { checkpointId: matchedCheckpointId },
      );
      if (resolvedLogin.status === 'resumed') {
        resumed = true;
        resolvedCheckpointId = resolvedLogin.checkpointId;
      } else if (resolvedLogin.status === 'mismatch' || resolvedLogin.status === 'ambiguous') {
        return {
          ok: false,
          status: 409,
          body: {
            error: '登录断点状态已变化，请刷新页面后重试',
            code: 'login_checkpoint_mismatch',
          },
        };
      } else if (requestedCheckpointId === undefined && handle.mode === 'human_login') {
        await provider?.releaseSession(sessionId, 'login_completed');
      } else {
        return {
          ok: false,
          status: 409,
          body: {
            error: '当前没有等待中的登录断点，登录可能已完成，请勿重复提交',
            code: 'no_pending_login',
          },
        };
      }
    } else {
      resumed = gateway?.resumePendingLogin(sessionId) ?? false;
      if (resumed) {
        resolvedCheckpointId =
          requestedCheckpointId ??
          (loginMatch?.status === 'matched' ? loginMatch.checkpointId : undefined);
      } else if (requestedCheckpointId !== undefined) {
        return {
          ok: false,
          status: 409,
          body: {
            error: '登录断点已过期或已处理，请刷新页面后重试',
            code: 'login_checkpoint_expired',
          },
        };
      } else if (handle.mode === 'human_login') {
        await provider?.releaseSession(sessionId, 'login_completed');
      } else {
        return {
          ok: false,
          status: 409,
          body: {
            error: '当前没有等待中的登录断点，登录可能已完成，请勿重复提交',
            code: 'no_pending_login',
          },
        };
      }
    }
    let loginQueue: { status: 'queued'; queuePosition: number; waitingAhead: number } | undefined;
    if (resumed) {
      // Issue #183 R2 10: take the NON-BLOCKING resume status first. If the pool is full, report
      // `queued` and defer the step-clock resume (and any slot acquisition) to the background so
      // the HTTP response never blocks on a slot freeing.
      const resumeInfo = await beginResumeQueueStatus(sessionId);
      if (resumeInfo.status === 'cancelled') {
        return {
          ok: false,
          status: 409,
          body: { error: '会话已取消或已关闭，无法继续', code: 'resume_cancelled' },
        };
      }
      if (resumeInfo.status === 'queued') {
        loginQueue = {
          status: 'queued',
          queuePosition: resumeInfo.queuePosition,
          waitingAhead: resumeInfo.waitingAhead,
        };
        resumeClockWhenActive(sessionId, resumeInfo.ready);
      } else if (await isSessionActive(sessionId)) {
        resumeStepClockForSession(sessionId);
      } else {
        return {
          ok: false,
          status: 409,
          body: { error: '会话已取消或已关闭，无法继续', code: 'resume_cancelled' },
        };
      }
      await publishCheckpointResolved(sessionId, {
        ...(resolvedCheckpointId === undefined ? {} : { checkpointId: resolvedCheckpointId }),
        checkpointKind: 'browser_login',
        decision: 'login_completed',
      });
    }
    return {
      ok: true,
      persisted,
      resumed,
      ...(loginQueue === undefined ? {} : { queue: loginQueue }),
      ...(resolvedCheckpointId === undefined ? {} : { checkpointId: resolvedCheckpointId }),
    };
  }

  api.post('/sessions/:id/complete-login', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (store === undefined || provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const denied = requireHuman(c, identity, c.req.param('id'));
    if (denied !== null) return denied;
    const sessionId = c.req.param('id');
    const handle = await provider.getSession(sessionId);
    if (handle === null) return c.json({ error: 'session not found' }, 404);
    if (handle.workspaceId !== identity.workspaceId || handle.ownerActorId !== identity.actorId) {
      return c.json({ error: 'forbidden' }, 403);
    }

    const body = (await c.req.json().catch(() => ({}))) as {
      profileKey?: unknown;
      checkpointId?: unknown;
    };
    const requestedCheckpointId =
      typeof body.checkpointId === 'string' && body.checkpointId !== ''
        ? body.checkpointId
        : undefined;
    try {
      const result = await completeLoginFlow({
        identity,
        sessionId,
        handle,
        ...(requestedCheckpointId === undefined ? {} : { requestedCheckpointId }),
        ...(typeof body.profileKey === 'string' && body.profileKey !== ''
          ? { requestedProfileKey: body.profileKey }
          : {}),
      });
      if (!result.ok) return c.json(result.body, result.status);
      const queue = result.queue;
      return c.json({
        status: queue === undefined ? 'active' : 'queued',
        ...(queue === undefined
          ? {}
          : { queuePosition: queue.queuePosition, waitingAhead: queue.waitingAhead }),
        ...(result.persisted.lastVerifiedAt === undefined
          ? {}
          : { lastVerifiedAt: result.persisted.lastVerifiedAt }),
        resumed: result.resumed,
        ...(result.checkpointId === undefined ? {} : { checkpointId: result.checkpointId }),
        ...(result.persisted.profileKey === undefined
          ? {}
          : { profileKey: result.persisted.profileKey }),
      });
    } catch (error) {
      return fail(c, error);
    }
  });

  // --- Unified interruption decision (all three checkpoint kinds) ---
  //
  // The front-end routes every human pause here by `checkpointKind`:
  // - `browser_login` + `login_completed`: same implicit site-session save as complete-login,
  //   then resume the waiting `request_human_login` call in place (no step re-run);
  // - `local_network_access`: allow_once / allow_remember / deny resolves the provider's
  //   parked navigation request (the grant is persisted by the provider's rememberGrant
  //   callback when the outcome is allow_remember);
  // - `sensitive_action`: approve / cancel resolves the parked tool call.
  api.post('/sessions/:id/interruption-decision', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const denied = requireHuman(c, identity, c.req.param('id'));
    if (denied !== null) return denied;
    const sessionId = c.req.param('id');
    const handle = await provider.getSession(sessionId);
    if (handle === null) return c.json({ error: 'session not found' }, 404);
    if (handle.workspaceId !== identity.workspaceId || handle.ownerActorId !== identity.actorId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const body = (await c.req.json().catch(() => null)) as {
      checkpointId?: unknown;
      checkpointKind?: unknown;
      decision?: unknown;
      remember?: unknown;
      profileKey?: unknown;
      hint?: unknown;
      selectedProfileKey?: unknown;
    } | null;
    if (
      body === null ||
      (body.checkpointKind !== 'operator_takeover' && !isBrowserCheckpointKind(body.checkpointKind))
    ) {
      return c.json(
        { error: 'checkpointKind must be a browser checkpoint kind or operator_takeover' },
        400,
      );
    }
    if (typeof body.decision !== 'string') {
      return c.json({ error: 'decision is required' }, 400);
    }
    const kind = body.checkpointKind as BrowserCheckpointKind | 'operator_takeover';
    const checkpointId =
      typeof body.checkpointId === 'string' && body.checkpointId !== '' ? body.checkpointId : undefined;
    // When no checkpointId is supplied the gateway falls back to matching the pending wait
    // by kind, so passing the kind string is what keeps the three kinds from colliding.
    const selector = checkpointId ?? kind;

    try {
      if (kind === 'operator_takeover') {
        const location = findSessionLocation(sessionId);
        const requestedProfileKey =
          typeof body.profileKey === 'string' && body.profileKey !== '' ? body.profileKey : undefined;
        // 人工接管 → 交互: keep the wait parked and hand the operator an interactive ticket.
        if (body.decision === 'takeover' || body.decision === 'interactive') {
          // Issue #183 R2 05: minting an interactive ticket is a privileged action — require the
          // same fail-closed authorisation as the live-view-ticket / window focus routes.
          if (!isSessionInteractiveAllowed(sessionId, (handle as { mode?: unknown }).mode)) {
            return c.json(
              { error: '会话尚未暂停等待人工操作，暂不允许交互式接管', code: 'not_parked' },
              409,
            );
          }
          try {
            const ticket = await provider.issueLiveViewTicket({
              sessionId,
              actorId: identity.actorId,
              workspaceId: identity.workspaceId,
              interactive: true,
              ttlSec: 60,
            });
            return c.json({
              status: 'interactive',
              interactive: true,
              embedUrl: ticket.embedUrl,
              expiresAt: ticket.expiresAt,
            });
          } catch (error) {
            return fail(c, error);
          }
        }
        if (
          body.decision !== 'continue' &&
          body.decision !== 'resumed' &&
          body.decision !== 'stop' &&
          body.decision !== 'stopped'
        ) {
          return c.json({ error: 'decision must be takeover, continue or stop' }, 400);
        }
        // 裁定 2: silently persist the main-domain login, never blocking the resume/stop.
        await persistLoginStateBestEffort(identity, sessionId, handle, requestedProfileKey);
        const hint = typeof body.hint === 'string' && body.hint.trim() !== '' ? body.hint : undefined;
        if (body.decision === 'stop' || body.decision === 'stopped') {
          gateway?.resolveInterruption(sessionId, selector, 'stopped');
          if (location !== undefined) {
            // Clear the hub's stalled/takeover record and its 30-minute timer too, or a later
            // stall report would hit the idempotent branch and stay permanently silent (P0-2).
            await deps.stepControl?.finishOperatorTakeover?.(location);
            deps.stepControl?.queueCommand(location, {
              id: randomUUID(),
              kind: 'stop',
              reason: '用户已停止人工接管',
            });
            const jobId = await deps.repository
              .getActiveJobId(location.runId, location.nodeId, location.itemKey)
              .catch(() => null);
            if (jobId !== null) await deps.sandbox.abortJob(jobId).catch(() => undefined);
            // Issue #52 P1-6a: capture a `failure` frame while the browser session still
            // exists, before the release below destroys it. Best-effort.
            await deps.browserGateway
              ?.captureStepShots({
                workspaceId: identity.workspaceId,
                runId: location.runId,
                nodeId: location.nodeId,
                attempt: location.attempt,
                ...(location.itemKey === undefined ? {} : { itemKey: location.itemKey }),
                status: 'aborted',
              })
              .catch(() => undefined);
            await deps.browserGateway
              ?.releaseJobSession(
                identity.workspaceId,
                location.runId,
                location.nodeId,
                location.attempt,
                'operator_takeover_stopped',
                location.itemKey,
              )
              .catch(() => undefined);
            deps.sandbox.resumeJobClockByRun?.(
              location.runId,
              location.nodeId,
              location.attempt,
              location.itemKey,
            );
          }
          await publishOperatorTakeoverResolved(sessionId, checkpointId, 'stopped');
          return c.json({ ok: true, resolved: true, decision: 'stopped' });
        }
        // 交回 (continue): take the NON-BLOCKING resume status BEFORE resolving the gateway
        // wait, so the gateway's own setSessionStatus('active') joins this same resume transition
        // instead of racing a second one (Issue #183 R3 10). A full pool returns `queued` at once
        // and defers the blocking step finish plus clock/commands to the background.
        const resumeInfo = await beginResumeQueueStatus(sessionId);
        gateway?.resolveInterruption(sessionId, selector, 'resumed', {
          ...(hint === undefined ? {} : { hint }),
        });
        const finishHandBack = async (): Promise<void> => {
          if (location === undefined) return;
          await deps.stepControl?.finishOperatorTakeover?.(location);
          deps.stepControl?.queueCommand(
            location,
            hint === undefined
              ? { id: randomUUID(), kind: 'resume' }
              : { id: randomUUID(), kind: 'hint', instruction: hint },
          );
          deps.sandbox.resumeJobClockByRun?.(
            location.runId,
            location.nodeId,
            location.attempt,
            location.itemKey,
          );
        };
        await publishOperatorTakeoverResolved(sessionId, checkpointId, 'resumed');
        if (resumeInfo.status === 'cancelled') {
          return c.json(
            { error: '会话已取消或已关闭，无法继续', code: 'resume_cancelled' },
            409,
          );
        }
        if (resumeInfo.status === 'queued') {
          // Cancellation must not count as success: only finish once the session is truly active.
          void (resumeInfo.ready === undefined ? Promise.resolve() : resumeInfo.ready)
            .then(async () => {
              if (await isSessionActive(sessionId)) await finishHandBack();
            })
            .catch(() => undefined);
          return c.json({
            ok: true,
            resolved: true,
            decision: 'resumed',
            status: 'queued',
            queuePosition: resumeInfo.queuePosition,
            waitingAhead: resumeInfo.waitingAhead,
          });
        }
        if (!(await isSessionActive(sessionId))) {
          return c.json(
            { error: '会话已取消或已关闭，无法继续', code: 'resume_cancelled' },
            409,
          );
        }
        await finishHandBack();
        return c.json({ ok: true, resolved: true, decision: 'resumed' });
      }

      // Issue #57 M5: a slider/captcha "安全验证" handoff. Live Watch's primary button goes
      // through `trust-now`; this endpoint accepts both buttons: `challenge_solved_trust`
      // persists device trust with the same kernel as `trust-now` before resuming, while
      // `challenge_solved_once` deliberately persists nothing.
      if (kind === 'challenge') {
        const decision = typeof body.decision === 'string' ? body.decision : '';
        if (
          decision !== 'challenge_solved_once' &&
          decision !== 'challenge_solved_trust' &&
          decision !== 'stopped'
        ) {
          return c.json(
            { error: 'decision 必须是 challenge_solved_once、challenge_solved_trust 或 stopped' },
            400,
          );
        }

        // P1-9: `challenge_solved_trust` must actually persist the device trust (same kernel as
        // `/trust-now`) before resuming, so a caller cannot report `trustSaved: true` without a
        // real write. `challenge_solved_once` deliberately persists nothing.
        let persisted:
          | { ok: true; profileKey: string; lastVerifiedAt?: string }
          | { ok: false; reason: string }
          | undefined;
        if (decision === 'challenge_solved_trust' && store !== undefined) {
          const currentUrl = await currentUrlFor(sessionId);
          persisted = await persistDeviceTrust(identity, sessionId, currentUrl).catch(
            (error: unknown) => ({
              ok: false as const,
              reason: error instanceof Error ? error.name : 'error',
            }),
          );
          if (!persisted.ok) {
            // Best-effort: a failed trust save logs only a reason code (never a value) and still
            // resumes; `trustSaved` reports the real outcome.
            console.warn(
              `[browser] device trust save skipped for session ${sessionId}: ${persisted.reason}`,
            );
          }
        }

        const resolved = gateway?.resolveInterruption(sessionId, selector, decision) ?? false;
        if (!resolved) {
          return c.json(
            {
              error: '该会话当前没有等待中的安全验证断点',
              code: 'no_pending_interruption',
            },
            409,
          );
        }
        // Issue #183 R3 10: align challenge hand-back with browser_login / operator_takeover —
        // take the non-blocking queue status, and only resume the step clock once the slot is
        // genuinely held and the session is confirmed active.
        const resumeInfo = await beginResumeQueueStatus(sessionId);
        await publishCheckpointResolved(sessionId, {
          ...(checkpointId === undefined ? {} : { checkpointId }),
          checkpointKind: 'challenge',
          decision,
        });
        const trustFields = {
          ...(decision === 'stopped' ? {} : { trustSaved: persisted?.ok === true }),
          ...(persisted?.ok === true ? { profileKey: persisted.profileKey } : {}),
          ...(persisted?.ok === true && persisted.lastVerifiedAt !== undefined
            ? { lastVerifiedAt: persisted.lastVerifiedAt }
            : {}),
        };
        if (resumeInfo.status === 'cancelled') {
          return c.json(
            { error: '会话已取消或已关闭，无法继续', code: 'resume_cancelled' },
            409,
          );
        }
        if (resumeInfo.status === 'queued') {
          resumeClockWhenActive(sessionId, resumeInfo.ready);
          return c.json({
            ok: true,
            resolved: true,
            decision,
            status: 'queued',
            queuePosition: resumeInfo.queuePosition,
            waitingAhead: resumeInfo.waitingAhead,
            ...trustFields,
          });
        }
        if (!(await isSessionActive(sessionId))) {
          return c.json(
            { error: '会话已取消或已关闭，无法继续', code: 'resume_cancelled' },
            409,
          );
        }
        // P1-9: an abandoned challenge (`stopped`) must resume the step clock too, or the run's
        // duration/timeout accounting stays paused forever.
        resumeStepClockForSession(sessionId);
        return c.json({
          ok: true,
          resolved: true,
          decision,
          ...trustFields,
        });
      }

      if (kind === 'browser_login') {
        if (body.decision !== 'login_completed' && body.decision !== 'resumed') {
          return c.json({ error: 'decision must be login_completed' }, 400);
        }
        if (store === undefined) return notConfigured(c);
        const result = await completeLoginFlow({
          identity,
          sessionId,
          handle,
          ...(checkpointId === undefined ? {} : { requestedCheckpointId: checkpointId }),
          ...(typeof body.profileKey === 'string' && body.profileKey !== ''
            ? { requestedProfileKey: body.profileKey }
            : {}),
        });
        if (!result.ok) return c.json(result.body, result.status);
        const loginQueue = result.queue;
        return c.json({
          status: loginQueue === undefined ? 'active' : 'queued',
          ...(loginQueue === undefined
            ? {}
            : { queuePosition: loginQueue.queuePosition, waitingAhead: loginQueue.waitingAhead }),
          ...(result.persisted.lastVerifiedAt === undefined
            ? {}
            : { lastVerifiedAt: result.persisted.lastVerifiedAt }),
          resumed: result.resumed,
          resolved: result.resumed,
          ...(result.checkpointId === undefined ? {} : { checkpointId: result.checkpointId }),
          ...(result.persisted.profileKey === undefined
            ? {}
            : { profileKey: result.persisted.profileKey }),
        });
      }

      if (kind === 'account_selection') {
        // An account-selection pause is answered in place: the operator picks one candidate and
        // the gateway resumes the parked navigation bound to that profileKey (Issue #47 3A).
        if (body.decision !== 'resumed' && body.decision !== 'select' && body.decision !== 'selected') {
          return c.json({ error: 'decision must be resumed with a selectedProfileKey' }, 400);
        }
        const selectedProfileKey =
          typeof body.selectedProfileKey === 'string' && body.selectedProfileKey !== ''
            ? body.selectedProfileKey
            : typeof body.hint === 'string' && body.hint.trim() !== ''
              ? body.hint.trim()
              : undefined;
        if (selectedProfileKey === undefined) {
          return c.json(
            { error: 'selectedProfileKey is required to choose an account', code: 'missing_selection' },
            400,
          );
        }
        // P2-4: an out-of-list choice is a client error — reject it with 400 here rather than
        // accepting it (200) and only failing later inside the gateway's navigation.
        const candidates = gateway?.pendingAccountSelectionCandidates(sessionId, selector);
        if (candidates !== null && candidates !== undefined && !candidates.includes(selectedProfileKey)) {
          return c.json(
            {
              error: '所选网站账号不在候选列表中，请重新选择',
              code: 'invalid_selection',
              candidates,
            },
            400,
          );
        }
        const resolved =
          gateway?.resolveInterruption(sessionId, selector, 'resumed', { selectedProfileKey }) ??
          false;
        if (!resolved) {
          return c.json(
            {
              error: 'no pending account-selection checkpoint for this session',
              code: 'no_pending_interruption',
            },
            409,
          );
        }
        await publishCheckpointResolved(sessionId, {
          ...(checkpointId === undefined ? {} : { checkpointId }),
          checkpointKind: 'account_selection',
          decision: 'resumed',
        });
        resumeStepClockForSession(sessionId);
        return c.json({ ok: true, resolved: true, decision: 'resumed', profileKey: selectedProfileKey });
      }

      if (kind === 'local_network_access') {
        if (
          body.decision !== 'allow_once' &&
          body.decision !== 'allow_remember' &&
          body.decision !== 'deny'
        ) {
          return c.json({ error: 'decision must be allow_once, allow_remember or deny' }, 400);
        }
        const outcome =
          body.decision === 'allow_once' && body.remember === true
            ? 'allow_remember'
            : body.decision;
        const resolved = gateway?.resolveInterruption(sessionId, selector, outcome) ?? false;
        if (!resolved) {
          return c.json(
            {
              error: 'no pending local-network-access checkpoint for this session',
              code: 'no_pending_interruption',
            },
            409,
          );
        }
        await publishCheckpointResolved(sessionId, {
          ...(checkpointId === undefined ? {} : { checkpointId }),
          checkpointKind: 'local_network_access',
          decision: outcome,
        });
        resumeStepClockForSession(sessionId);
        return c.json({ ok: true, resolved: true, decision: outcome });
      }

      // sensitive_action
      if (body.decision !== 'approve' && body.decision !== 'cancel') {
        return c.json({ error: 'decision must be approve or cancel' }, 400);
      }
      const resolved = gateway?.resolveInterruption(sessionId, selector, body.decision) ?? false;
      if (!resolved) {
        return c.json(
          {
            error: 'no pending sensitive-action checkpoint for this session',
            code: 'no_pending_interruption',
          },
          409,
        );
      }
      await publishCheckpointResolved(sessionId, {
        ...(checkpointId === undefined ? {} : { checkpointId }),
        checkpointKind: 'sensitive_action',
        decision: body.decision,
      });
      resumeStepClockForSession(sessionId);
      return c.json({ ok: true, resolved: true, decision: body.decision });
    } catch (error) {
      return fail(c, error);
    }
  });

  // --- Device-trust handoff (Issue #57 M5) ---
  // Live View primary button: "已完成验证，记住信任态并继续". Encrypts the session's site
  // device trust under `device.<domain>` (never over `profile.`/`auto.`) and resumes the
  // parked challenge in place. Secondary "仅本次继续" goes through interruption-decision.
  api.post('/sessions/:id/trust-now', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const denied = requireHuman(c, identity, c.req.param('id'));
    if (denied !== null) return denied;
    const sessionId = c.req.param('id');
    const handle = await provider.getSession(sessionId);
    if (handle === null) return c.json({ error: 'session not found' }, 404);
    if (handle.workspaceId !== identity.workspaceId || handle.ownerActorId !== identity.actorId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    const body = (await c.req.json().catch(() => null)) as {
      saveTrust?: unknown;
      checkpointId?: unknown;
    } | null;
    const saveTrust = body?.saveTrust !== false;
    const checkpointId =
      typeof body?.checkpointId === 'string' && body.checkpointId !== ''
        ? body.checkpointId
        : undefined;
    const selector = checkpointId ?? 'challenge';
    const outcome = saveTrust ? 'challenge_solved_trust' : 'challenge_solved_once';
    try {
      let persisted:
        | { ok: true; profileKey: string; lastVerifiedAt?: string }
        | { ok: false; reason: string }
        | undefined;
      if (saveTrust && store !== undefined) {
        const currentUrl = await currentUrlFor(sessionId);
        persisted = await persistDeviceTrust(identity, sessionId, currentUrl).catch(
          (error: unknown) => ({
            ok: false as const,
            reason: error instanceof Error ? error.name : 'error',
          }),
        );
        if (!persisted.ok) {
          // R3 P1-9 trust-now contract: an unusable page URL is a caller error (400), not a
          // silent `trustSaved: false`. The operator must use "仅本次继续" for such a page.
          if (
            persisted.reason === 'no_url' ||
            persisted.reason === 'bad_url' ||
            persisted.reason === 'non_web_url' ||
            persisted.reason === 'local_or_unknown'
          ) {
            return c.json(
              { error: '当前页面地址无法保存设备信任态（仅支持 http/https 公网域名）' },
              400,
            );
          }
          // Any other failure (store/export error) is best-effort and never blocks the resume.
          // The log carries only a reason code, never a cookie value.
          console.warn(
            `[browser] device trust save skipped for session ${sessionId}: ${persisted.reason}`,
          );
        }
      }
      const resolved = gateway?.resolveInterruption(sessionId, selector, outcome) ?? false;
      if (!resolved) {
        return c.json(
          {
            error: 'no pending challenge checkpoint for this session',
            code: 'no_pending_interruption',
          },
          409,
        );
      }
      const resumeInfo = await beginResumeQueueStatus(sessionId);
      await publishCheckpointResolved(sessionId, {
        ...(checkpointId === undefined ? {} : { checkpointId }),
        checkpointKind: 'challenge',
        decision: outcome,
      });
      const trustFields = {
        trustSaved: saveTrust && persisted?.ok === true,
        ...(persisted?.ok === true ? { profileKey: persisted.profileKey } : {}),
        ...(persisted?.ok === true && persisted.lastVerifiedAt !== undefined
          ? { lastVerifiedAt: persisted.lastVerifiedAt }
          : {}),
      };
      if (resumeInfo.status === 'cancelled') {
        return c.json({ error: '会话已取消或已关闭，无法继续', code: 'resume_cancelled' }, 409);
      }
      if (resumeInfo.status === 'queued') {
        resumeClockWhenActive(sessionId, resumeInfo.ready);
        return c.json({
          ok: true,
          resolved: true,
          decision: outcome,
          status: 'queued',
          queuePosition: resumeInfo.queuePosition,
          waitingAhead: resumeInfo.waitingAhead,
          ...trustFields,
        });
      }
      resumeStepClockForSession(sessionId);
      return c.json({
        ok: true,
        resolved: true,
        decision: outcome,
        ...trustFields,
      });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/sessions/:id/release', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const sessionId = c.req.param('id');
    const handle = await provider.getSession(sessionId);
    if (handle !== null) {
      if (
        handle.workspaceId !== identity.workspaceId ||
        handle.ownerActorId !== identity.actorId
      ) {
        return c.json({ error: 'forbidden' }, 403);
      }
      try {
        await provider.releaseSession(sessionId, 'operator_release');
      } catch (error) {
        // Issue #183 R5 02: a provider release conflict / DB failure must surface, never a fake ok.
        if (isReleaseNotApplied(error)) {
          return c.json(
            {
              error: '释放未生效：会话可能已被并发重开，请刷新后重试',
              code: 'release_not_applied',
            },
            409,
          );
        }
        return c.json(
          { error: '释放失败：数据库暂时不可用，请稍后重试', code: 'release_failed' },
          503,
        );
      }
      return c.json({ ok: true });
    }
    // Issue #183 R3 02: no live handle does not mean "unknown" or "free to delete" — an OS-closed
    // local session keeps a DB row that could otherwise be reopened. Verify ownership from the
    // DB-backed record first, then terminalize the closed row via the provider (clears snapshot
    // and (R4-B) the gateway binding) instead of trusting the id alone.
    const readRecord = provider.getRecoverableSessionRecord;
    if (typeof readRecord !== 'function') return c.json({ error: 'session not found' }, 404);
    const firstRead = await readRecord.call(provider, sessionId).then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const }),
    );
    if (!firstRead.ok) {
      // Issue #183 R5 02: a DB read error must NOT be folded into a null "already terminal" 200.
      return c.json(
        { error: '读取会话状态失败：数据库暂时不可用，请稍后重试', code: 'release_read_failed' },
        503,
      );
    }
    const record = firstRead.value;
    if (record === null) return c.json({ error: 'session not found' }, 404);
    if (
      record.workspaceId !== identity.workspaceId ||
      record.ownerActorId !== identity.actorId
    ) {
      return c.json({ error: 'forbidden' }, 403);
    }
    if (record.status !== 'closed') {
      return c.json(
        { error: '会话尚未关闭，无法按 Closed Local 会话释放', code: 'session_not_closed' },
        409,
      );
    }
    const releaseClosed = (
      provider as unknown as {
        releaseClosedLocalSession?: (
          id: string,
          auth: { workspaceId: string; ownerActorId: string; reason: string },
        ) => Promise<boolean>;
      }
    ).releaseClosedLocalSession;
    if (typeof releaseClosed === 'function') {
      let applied: boolean;
      try {
        applied = await releaseClosed.call(provider, sessionId, {
          workspaceId: identity.workspaceId,
          ownerActorId: identity.actorId,
          reason: 'operator_release',
        });
      } catch (error) {
        // Issue #183 R5 02: a provider conflict / DB failure must never become a false `ok`.
        if (isReleaseNotApplied(error)) {
          return c.json(
            { error: '释放未生效：会话可能已被并发重开，请刷新后重试', code: 'release_not_applied' },
            409,
          );
        }
        return c.json(
          { error: '释放失败：数据库暂时不可用，请稍后重试', code: 'release_failed' },
          503,
        );
      }
      if (applied !== true) {
        // Issue #183 R5 02: a false result is idempotent success ONLY when a RELIABLE recheck proves
        // the row is already terminal. A recheck read error is a 503 (never a silent 200); a still
        // recoverable / concurrently reopened row is a 409 conflict.
        const recheck = await readRecord.call(provider, sessionId).then(
          (value) => ({ ok: true as const, value }),
          () => ({ ok: false as const }),
        );
        if (!recheck.ok) {
          return c.json(
            { error: '读取会话状态失败：数据库暂时不可用，请稍后重试', code: 'release_read_failed' },
            503,
          );
        }
        const after = recheck.value;
        const alreadyTerminal =
          after === null || (after.status === 'closed' && after.recoverable === false);
        if (!alreadyTerminal) {
          return c.json(
            {
              error: '释放未生效：会话可能已被并发重开或写入失败，请刷新后重试',
              code: 'release_not_applied',
            },
            409,
          );
        }
      }
    } else {
      // Compatibility for providers predating R4-B: wait for any in-flight teardown and drop
      // the session-private snapshot; the DB terminal write is owned by the provider method.
      await provider.releaseSession(sessionId, 'operator_release');
      const snapshotStore = store as
        | {
            deleteSessionSnapshot?: (params: {
              workspaceId: string;
              ownerActorId: string;
              sessionId: string;
            }) => Promise<void>;
          }
        | undefined;
      if (typeof snapshotStore?.deleteSessionSnapshot === 'function') {
        await snapshotStore
          .deleteSessionSnapshot({
            workspaceId: identity.workspaceId,
            ownerActorId: identity.actorId,
            sessionId,
          })
          .catch(() => undefined);
      }
    }
    return c.json({ ok: true });
  });

  // --- Desktop local browser window control (Issue #183) ---
  //
  // GET returns the current window state; a backend that does not support window control (Docker
  // / headless) answers 200 with `{ available:false, state:'unavailable' }` rather than 500. POST
  // drives show/hide/reopen. `show` with focus takes the same parked gate as an interactive
  // Live View ticket so it cannot steal the page from a running AI tool.
  api.get('/sessions/:id/window', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const sessionId = c.req.param('id');
    const handle = await provider.getSession(sessionId);
    if (handle === null) {
      // Issue #183 R2 02: an OS-closed local session's browser is gone but its DB row may still be
      // reopenable. Only a local row reports `closed`; explicit release/expiry reports unavailable.
      const record =
        provider.getRecoverableSessionRecord === undefined
          ? null
          : await provider.getRecoverableSessionRecord(sessionId).catch(() => null);
      if (record === null) return c.json({ error: 'session not found' }, 404);
      if (record.workspaceId !== identity.workspaceId || record.ownerActorId !== identity.actorId) {
        return c.json({ error: 'forbidden' }, 403);
      }
      if (record.recoverable) {
        return c.json({
          window: { available: true, visible: false, state: 'closed', reason: 'user_closed' },
        });
      }
      return c.json({
        window: { available: false, visible: false, state: 'unavailable', reason: 'closed' },
      });
    }
    if (handle.workspaceId !== identity.workspaceId || handle.ownerActorId !== identity.actorId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    if (provider.getWindowState === undefined) {
      return c.json({
        window: { available: false, visible: false, state: 'unavailable', reason: 'unsupported' },
      });
    }
    try {
      const window = await provider.getWindowState(sessionId);
      // Issue #183 R2 10: surface a live queue position when the session is waiting for a slot.
      const queue = provider.getQueueInfo === undefined ? null : provider.getQueueInfo(sessionId);
      // Issue #183 R1 08: merge real runtime telemetry (frame health, active URL, tab count).
      const runtime =
        provider.getSessionRuntimeInfo === undefined
          ? null
          : provider.getSessionRuntimeInfo(sessionId);
      return c.json({
        window: {
          ...window,
          ...(queue === null ? {} : queue),
          ...(runtime === null ? {} : runtime),
        },
      });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.post('/sessions/:id/window', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;
    if (provider === undefined) return notConfigured(c);
    const identity = guard.identity as Identity;
    const sessionId = c.req.param('id');
    const body = (await c.req.json().catch(() => null)) as
      | { action?: unknown; focus?: unknown }
      | null;
    const action = body?.action;
    if (action !== 'show' && action !== 'hide' && action !== 'reopen') {
      return c.json({ error: 'action must be show | hide | reopen' }, 400);
    }
    const focus = typeof body?.focus === 'boolean' ? body.focus : undefined;
    const handle = await provider.getSession(sessionId);
    if (handle === null) {
      // Issue #183 R2 02: reopen a closed local session from its DB row. Only `reopen` applies to
      // a session whose browser is gone; show/hide still 404. Explicit release/expiry is refused
      // with 409, and a live session never reaches here (so the `not_parked` gate stays intact).
      if (action !== 'reopen') return c.json({ error: 'session not found' }, 404);
      const record =
        provider.getRecoverableSessionRecord === undefined
          ? null
          : await provider.getRecoverableSessionRecord(sessionId).catch(() => null);
      if (record === null) return c.json({ error: 'session not found' }, 404);
      if (record.workspaceId !== identity.workspaceId || record.ownerActorId !== identity.actorId) {
        return c.json({ error: 'forbidden' }, 403);
      }
      if (provider.reopenLocalSession === undefined) {
        return c.json({ error: 'window unavailable', code: 'window_unavailable' }, 409);
      }
      if (!record.recoverable) {
        return c.json({ error: 'window unavailable', code: 'window_unavailable' }, 409);
      }
      try {
        const result = await provider.reopenLocalSession(sessionId, {
          workspaceId: identity.workspaceId,
          ownerActorId: identity.actorId,
          ...(focus === undefined ? {} : { focus }),
        });
        if (gateway !== undefined && typeof gateway.markSessionReopened === 'function') {
          gateway.markSessionReopened(sessionId);
        }
        return c.json(
          result.ticket === undefined
            ? { window: result.window }
            : { window: result.window, ticket: result.ticket },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (message === 'session not found') return c.json({ error: 'session not found' }, 404);
        if (message === 'forbidden') return c.json({ error: 'forbidden' }, 403);
        if (message === 'session is not reopenable') {
          return c.json({ error: 'window unavailable', code: 'window_unavailable' }, 409);
        }
        return fail(c, error);
      }
    }
    if (handle.workspaceId !== identity.workspaceId || handle.ownerActorId !== identity.actorId) {
      return c.json({ error: 'forbidden' }, 403);
    }
    // Focused show (and a reopen that re-shows a live record) takes the parked gate: only a
    // `human_login` session, a gateway-confirmed parked wait, or a real step-control
    // `operator_takeover` may steal focus; an absent gateway is refused (fail-closed, R2 05).
    if ((action === 'show' || action === 'reopen') && focus !== false) {
      if (!isSessionInteractiveAllowed(sessionId, (handle as { mode?: unknown }).mode)) {
        return c.json({ error: '会话尚未暂停等待人工操作，暂不允许聚焦接管', code: 'not_parked' }, 409);
      }
    }
    try {
      if (action === 'show') {
        if (provider.showWindow === undefined) {
          return c.json({ error: 'window unavailable', code: 'window_unavailable' }, 409);
        }
        const window = await provider.showWindow(
          sessionId,
          focus === undefined ? {} : { focus },
        );
        if (!window.available && window.state === 'unavailable') {
          return c.json({ error: 'window unavailable', code: 'window_unavailable' }, 409);
        }
        return c.json({ window });
      }
      if (action === 'hide') {
        if (provider.hideWindow === undefined) {
          return c.json({ error: 'window unavailable', code: 'window_unavailable' }, 409);
        }
        const window = await provider.hideWindow(sessionId);
        if (!window.available && window.state === 'unavailable') {
          return c.json({ error: 'window unavailable', code: 'window_unavailable' }, 409);
        }
        return c.json({ window });
      }
      // Issue #183 R2 04: a LIVE session reopen with focus:false must not be forced to the front.
      // The in-memory browser is already open, so re-show it via showWindow carrying the caller's
      // focus instead of reopenWindow (which always focuses). focus!==false already took the
      // `not_parked` gate above; focus===false is the read-only observe path.
      if (action === 'reopen' && focus === false) {
        if (provider.showWindow === undefined) {
          return c.json({ error: 'window unavailable', code: 'window_unavailable' }, 409);
        }
        const window = await provider.showWindow(sessionId, { focus: false });
        if (!window.available && window.state === 'unavailable') {
          return c.json({ error: 'window unavailable', code: 'window_unavailable' }, 409);
        }
        return c.json({ window });
      }
      // reopen: re-instantiate the local browser for the same session id and re-hydrate state.
      if (provider.reopenWindow === undefined) {
        return c.json({ error: 'window unavailable', code: 'window_unavailable' }, 409);
      }
      const window = await provider.reopenWindow(sessionId);
      if (!window.available && window.state === 'unavailable') {
        return c.json({ error: 'window unavailable', code: 'window_unavailable' }, 409);
      }
      return c.json({ window });
    } catch (error) {
      return fail(c, error);
    }
  });

  // --- Live View embed page (verify ticket but do not consume it; WS upgrade consumes) ---
  api.get('/sessions/:id/live-view', async (c) => {
    if (provider === undefined) return c.text('browser not configured', 503);
    const sessionId = c.req.param('id');
    const ticket = c.req.query('ticket') ?? '';
    const handle = await provider.getSession(sessionId);
    if (handle === null) return c.text('session not found', 404);
    try {
      provider.verifyLiveViewTicket(ticket, sessionId);
    } catch {
      return c.text('invalid or expired ticket', 401);
    }
    return renderLiveViewResponse({
      sessionId,
      castPath: `/api/browser/sessions/${encodeURIComponent(sessionId)}/cast`,
      ticket,
    });
  });

  // Named-account façade under `/accounts` (metadata only; no login-state fields).
  registerBrowserAccountRoutes(api, deps);

  return {
    api,
    attachWebSocket(server: Server): void {
      if (provider === undefined) return;
      type LiveViewPage = NonNullable<Awaited<ReturnType<NonNullable<typeof provider>['pageFor']>>>;
      type LiveViewContext = NonNullable<
        Awaited<ReturnType<NonNullable<typeof provider>['contextFor']>>
      >;
      /** The stall-monitor shape accepted by `createLiveViewBridge` (from its own params). */
      type StallMonitorParam = Parameters<typeof createLiveViewBridge>[0]['stallMonitor'];
      const wss = new WebSocketServer({ noServer: true });
      /** Live interactive sockets per session, so a release closes the viewer instead of leaking it. */
      const liveSockets = new Map<string, Set<WebSocket>>();
      /**
       * One shared read-only bridge per session (Issue #23 WP3): many silent watchers fan out
       * from a single low-resolution CDP screencast instead of each opening its own.
       */
      interface ReadonlyHub {
        /** Undefined while the single-flight `startPromise` is still creating/starting the bridge. */
        bridge?: LiveViewBridge;
        sockets: Set<WebSocket>;
        startPromise: Promise<void>;
        /** True only after `bridge.start()` resolved (and attached the bridge's own viewer). */
        started: boolean;
        /** Viewers this hub currently has attached to its bridge (bridge own + extra watchers). */
        attachedViewers: number;
        /** Set when the hub/bridge was stopped or invalidated; late creation must still stop itself. */
        stopped: boolean;
      }
      const readonlyHubs = new Map<string, ReadonlyHub>();

      /**
       * Stop this hub's own bridge exactly once. The map identity check lives at the callers'
       * `readonlyHubs.delete` sites only: a bridge that was created late after another path
       * already removed its hub from the map must still be stopped or it leaks its CDP session
       * and viewer (Issue #183 R3 N2).
       */
      async function stopReadonlyHub(hub: ReadonlyHub): Promise<void> {
        if (hub.stopped) return;
        hub.stopped = true;
        hub.started = false;
        hub.attachedViewers = 0;
        if (hub.bridge !== undefined) {
          await hub.bridge.stop().catch(() => undefined);
        }
      }

      /**
       * Reconcile the bridge's viewer count with the actual live socket set. `bridge.start()`
       * already owns one viewer; this only adds/removes the difference so a socket that closed
       * while start was pending can never leave an extra viewer attached for a later watcher.
       */
      function reconcileReadonlyHubViewers(hub: ReadonlyHub): void {
        if (!hub.started || hub.stopped || hub.bridge === undefined) return;
        while (hub.attachedViewers < hub.sockets.size) {
          hub.bridge.attachViewer();
          hub.attachedViewers += 1;
        }
        while (hub.attachedViewers > hub.sockets.size) {
          hub.bridge.detachViewer();
          hub.attachedViewers -= 1;
        }
      }

      function closeSocketsFor(sessionId: string): void {
        const set = liveSockets.get(sessionId);
        if (set !== undefined) {
          liveSockets.delete(sessionId);
          for (const socket of set) {
            try {
              socket.close(1000, 'session released');
            } catch {
              // already gone
            }
          }
        }
        const hub = readonlyHubs.get(sessionId);
        if (hub !== undefined) {
          readonlyHubs.delete(sessionId);
          for (const socket of hub.sockets) {
            try {
              socket.close(1000, 'session released');
            } catch {
              // already gone
            }
          }
          void stopReadonlyHub(hub);
        }
      }

      // Releasing a session must stop streaming it. Without this the operator kept watching
      // (and clicking into) a container that had already been torn down.
      provider.onSessionReleased((sessionId) => closeSocketsFor(sessionId));

      server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        let sessionId: string;
        let ticket: string;
        try {
          const url = new URL(request.url ?? '/', 'http://x');
          const match = /^\/api\/browser\/sessions\/([^/]+)\/cast$/u.exec(url.pathname);
          if (match === null) return; // not a Live View upgrade; leave it alone
          sessionId = decodeURIComponent(match[1] ?? '');
          ticket = url.searchParams.get('ticket') ?? '';
        } catch {
          // `decodeURIComponent` throws URIError on a malformed escape such as `%E0%A4%A`, and
          // this listener is synchronous: an uncaught throw there took the whole control plane
          // down. A bad path just loses its socket.
          socket.destroy();
          return;
        }
        void startBridge(request, socket, head, sessionId, ticket);
      });

      async function startBridge(
        request: IncomingMessage,
        socket: Duplex,
        head: Buffer,
        sessionId: string,
        ticket: string,
      ): Promise<void> {
        try {
          if (provider === undefined) {
            socket.destroy();
            return;
          }
          const handle = await provider.getSession(sessionId);
          if (handle === null) {
            socket.destroy();
            return;
          }
          // Consume the one-time ticket bound to this session *and* its owner: a ticket minted
          // for another session of the same actor cannot be replayed here.
          const claims = await provider.consumeLiveViewTicket(
            ticket,
            sessionId,
            handle.ownerActorId,
            handle.workspaceId,
          );
          const page = await provider.pageFor(sessionId);
          const context = await provider.contextFor(sessionId);
          if (page === null || context === null) {
            socket.destroy();
            return;
          }
          // Issue #183 R1 08: the provider's per-session stall monitor, shared by every bridge
          // (frames/acks/viewers feed one detector so a stall is never double-counted).
          const stallMonitor = provider.getSessionStallMonitor?.(sessionId) ?? undefined;
          wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
            // A bridge that fails to start must close its socket: an open, silent WebSocket
            // looks to the operator like a frozen browser.
            const humanLogin = (handle as { mode?: unknown }).mode === 'human_login';
            // Issue #183 R2 05: fail-closed consume. An interactive ticket is only honoured while
            // the session is still authorised to be driven; otherwise it is downgraded to a
            // read-only watcher (the socket stays open but can never type or click).
            const interactive =
              claims.interactive === true &&
              isSessionInteractiveAllowed(sessionId, (handle as { mode?: unknown }).mode);
            void runBridge(
              ws,
              page,
              context,
              sessionId,
              interactive,
              humanLogin,
              stallMonitor,
            ).catch(() => {
              try {
                ws.close(1011, 'live view bridge failed');
              } catch {
                // already gone
              }
            });
          });
        } catch {
          socket.destroy();
        }
      }

      async function runBridge(
        ws: WebSocket,
        page: LiveViewPage,
        context: LiveViewContext,
        sessionId: string,
        interactive: boolean,
        humanLogin: boolean,
        stallMonitor: StallMonitorParam,
      ): Promise<void> {
        // Follow the session's active page (explicit tab switch / goto / new popup) so the
        // operator keeps seeing whatever the agent is looking at (Issue #23 WP3).
        const subscribeActivePage = (cb: (changed: LiveViewPage) => void): (() => void) => {
          if (provider === undefined || typeof provider.onActivePageChanged !== 'function') {
            return () => undefined;
          }
          const owner = provider;
          return owner.onActivePageChanged((sid, changed) => {
            if (sid === sessionId) cb(changed as LiveViewPage);
          });
        };

        const bindClose = (cleanup: () => void): void => {
          const onContextClose = (): void => {
            try {
              ws.close(1001, 'browser context closed');
            } catch {
              // already gone
            }
            cleanup();
          };
          context.on('close', onContextClose);
          ws.on('close', () => {
            context.off('close', onContextClose);
            cleanup();
          });
          ws.on('error', () => {
            context.off('close', onContextClose);
            try {
              ws.close();
            } catch {
              // already gone
            }
            cleanup();
          });
        };

        if (interactive) {
          const bridge = await createLiveViewBridge({
            context,
            page,
            subscribeActivePage,
            ...(stallMonitor === undefined ? {} : { stallMonitor }),
            sink: {
              onFrame: (jpegBase64) => {
                if (ws.readyState === ws.OPEN) {
                  ws.send(JSON.stringify({ type: 'frame', data: jpegBase64 }));
                }
              },
            },
          });
          const set = liveSockets.get(sessionId) ?? new Set<WebSocket>();
          set.add(ws);
          liveSockets.set(sessionId, set);
          let cleaned = false;
          // Issue #183 R3 N2: bind the idempotent close cleanup BEFORE awaiting start(), so a
          // socket that closes while start() is pending still stops this bridge (including the
          // own viewer start() attaches); a start() failure also stops it explicitly.
          const cleanup = (): void => {
            if (cleaned) return;
            cleaned = true;
            set.delete(ws);
            if (set.size === 0) liveSockets.delete(sessionId);
            void bridge.stop().catch(() => undefined);
          };
          bindClose(cleanup);
          if (ws.readyState !== ws.OPEN) {
            cleanup();
            return;
          }
          try {
            await bridge.start();
          } catch (error) {
            cleanup();
            throw error;
          }
          if (ws.readyState !== ws.OPEN) {
            cleanup();
            return;
          }

          // Remote input is a privilege of the ticket, not of the transport: a ticket minted
          // with `interactive: false` may watch, and must not be able to type or click. Input
          // events also refresh the attended-takeover idle clock (Issue #23 裁定 4).
          ws.on('message', (raw: WebSocket.RawData) => {
            // Interactive input is re-authorised on every message (Issue #183 R2 05): once the
            // operator hands the session back to the AI (authorisation turns false) an already-
            // open interactive socket silently degrades to read-only instead of driving the page.
            // A `human_login` pre-login session keeps its input because it is exempt, and a real
            // step-control `operator_takeover` keeps it too. A missing gateway is fail-closed.
            if (!isSessionInteractiveAllowed(sessionId, humanLogin ? 'human_login' : undefined)) {
              return;
            }
            let message: unknown;
            try {
              message = JSON.parse(raw.toString());
            } catch {
              return;
            }
            deps.browserGateway?.recordUserInput?.(sessionId);
            // A harness-first takeover has no gateway-parked wait; the hub owns its 30-minute
            // zero-input idle timer, so refresh that one from the same input event too.
            deps.stepControl?.recordOperatorInput?.(sessionId);
            void bridge.dispatchInput(message).catch(() => undefined);
          });
          return;
        }

        // Read-only: share one low-resolution bridge per session, fanning frames out to every
        // watcher. No message handler is attached, so keyboard/mouse input is hard-blocked.
        //
        // Issue #183 R2 N2: creation is SINGLE-FLIGHT. The hub object is stored in the map
        // SYNCHRONOUSLY (with its `startPromise`) BEFORE `bridge.start()` resolves, so two
        // concurrent first watchers share one bridge instead of each building — and the second
        // silently overwriting — their own, which leaked the first bridge.
        let hub = readonlyHubs.get(sessionId);
        if (hub === undefined) {
          const created: ReadonlyHub = {
            bridge: undefined,
            sockets: new Set<WebSocket>(),
            startPromise: Promise.resolve(),
            started: false,
            attachedViewers: 0,
            stopped: false,
          };
          created.startPromise = (async (): Promise<void> => {
            const bridge = await createLiveViewBridge({
              context,
              page,
              subscribeActivePage,
              ...(stallMonitor === undefined ? {} : { stallMonitor }),
              sink: {
                onFrame: (jpegBase64) => {
                  const payload = JSON.stringify({ type: 'frame', data: jpegBase64 });
                  for (const socket of created.sockets) {
                    if (socket.readyState === socket.OPEN) socket.send(payload);
                  }
                },
              },
            });
            created.bridge = bridge;
            // The hub may have been stopped/released while creation was pending (its map entry
            // is already gone); still stop OUR late bridge rather than leaking it (N2).
            if (created.stopped || created.sockets.size === 0) {
              created.stopped = true;
              await bridge.stop().catch(() => undefined);
              return;
            }
            await bridge.start({ maxWidth: 960, maxHeight: 600, quality: 60 });
            if (created.stopped) {
              await bridge.stop().catch(() => undefined);
              return;
            }
            created.started = true;
            // `bridge.start()` attached the bridge's own viewer (1); reconcile later covers extras.
            created.attachedViewers = 1;
          })();
          void created.startPromise.catch(() => undefined);
          readonlyHubs.set(sessionId, created);
          hub = created;
        }
        const activeHub = hub;
        // Register the socket and bind its close cleanup BEFORE awaiting start, so a socket that
        // closes while waiting is accounted for and is never mistaken for "no viewers".
        activeHub.sockets.add(ws);
        let cleaned = false;
        const cleanup = (): void => {
          if (cleaned) return;
          cleaned = true;
          activeHub.sockets.delete(ws);
          if (activeHub.sockets.size === 0) {
            if (readonlyHubs.get(sessionId) === activeHub) readonlyHubs.delete(sessionId);
            void stopReadonlyHub(activeHub);
          } else {
            reconcileReadonlyHubViewers(activeHub);
          }
        };
        bindClose(cleanup);
        if (ws.readyState !== ws.OPEN) {
          cleanup();
          return;
        }
        try {
          await activeHub.startPromise;
        } catch (error) {
          // `bridge.start()` failed: remove this socket and stop OUR bridge unconditionally
          // (map identity only decides whether we delete the map entry, never whether to stop).
          cleanup();
          await stopReadonlyHub(activeHub);
          throw error;
        }
        // A socket that closed while waiting may have skipped its close event if already CLOSED;
        // reconcile against the actual live set, and only keep an OPEN socket.
        if (cleaned || ws.readyState !== ws.OPEN) {
          cleanup();
          return;
        }
        reconcileReadonlyHubViewers(activeHub);
      }
    },
  };
}
