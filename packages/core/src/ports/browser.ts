/**
 * The two browser ports, kept in their own module and re-exported from `ports/index.ts`.
 *
 * `BrowserProviderPort` owns session lifecycle and the controlled semantic actions the MCP
 * gateway exposes. `BrowserProfileStorePort` owns the encrypted login-state domain. They are
 * separate because their blast radii differ: the provider runs untrusted page content, the
 * store holds the keys to the user's sessions.
 *
 * Pure TypeScript only — this module imports types from `../contracts/browser.js` and nothing
 * else, so `packages/core` stays runnable on workerd.
 */
import type {
  BrowserLiveViewTicket,
  BrowserNewTabInfo,
  BrowserPageSnapshot,
  BrowserProfileStatus,
  BrowserProfileSummary,
  BrowserSessionHandle,
  BrowserSessionMode,
  BrowserSessionStatus,
  SerializedBrowserState,
} from '../contracts/browser.js';

export interface BrowserActionResult {
  url: string;
  title: string;
  /** Structured hint when navigation was redirected off-allowlist or landed on a login page. */
  notice?: string;
  /**
   * Set by `browser_click` when the action opened a new tab or popup (target=_blank, OAuth
   * window). The agent can switch to it immediately with `browser_switch_tab`.
   */
  newTab?: BrowserNewTabInfo;
}

export type BrowserExtractMode = 'text' | 'markdown' | 'links' | 'table_json' | 'cards';

export interface BrowserExtractParams {
  sessionId: string;
  selector?: string;
  mode: BrowserExtractMode;
  maxChars?: number;
}

export interface CreateBrowserSessionParams {
  workspaceId: string;
  ownerActorId: string;
  mode: BrowserSessionMode;
  profileId?: string;
  /** Already-decrypted login state to inject when the backend imports state itself. */
  initialState?: SerializedBrowserState;
  /** Managed-cloud native profile id (alternative to `initialState`). */
  remoteProfileRef?: string;
  allowedDomains: string[];
  initialUrl?: string;
  viewport?: { width: number; height: number };
  /**
   * Present for a workflow step run; absent for a settings-page pre-login session.
   *
   * `itemKey` names the element item an item-pipeline step is running, so a session created for
   * one item is never mistaken for its sibling's (review 复审 #1). Absent on a whole-step run.
   */
  runContext?: { runId: string; nodeId: string; attempt: number; itemKey?: string };
  /** Absolute session lifetime cap in seconds — prevents zombie containers / cloud spend. */
  maxDurationSec: number;
  /** Idle auto-release cap in seconds. */
  idleTimeoutSec: number;
}

export interface IssueLiveViewTicketParams {
  sessionId: string;
  actorId: string;
  workspaceId: string;
  interactive: boolean;
  /** Defaults to 60s; must never be long-lived. */
  ttlSec?: number;
}

export interface BrowserProviderPort {
  createSession(params: CreateBrowserSessionParams): Promise<BrowserSessionHandle>;
  getSession(sessionId: string): Promise<BrowserSessionHandle | null>;
  releaseSession(sessionId: string, reason: string): Promise<void>;

  /**
   * Transition a live session's status.
   *
   * `awaiting_human_login` suspends idle reclamation: a session parked on a person must not
   * be killed by the (shorter) idle timeout while the operator is still typing.
   */
  setSessionStatus(sessionId: string, status: BrowserSessionStatus): Promise<void>;

  /** Export the full 4/4 snapshot (cookies + localStorage + sessionStorage + IndexedDB). */
  exportState(sessionId: string): Promise<SerializedBrowserState>;

  /** Issue a short-lived, single-use Live View ticket; caller must already be authenticated. */
  issueLiveViewTicket(params: IssueLiveViewTicketParams): Promise<BrowserLiveViewTicket>;

  /** Controlled semantic actions, gated by the gateway's allowlist/SSRF checks first. */
  goto(sessionId: string, url: string, timeoutMs?: number): Promise<BrowserActionResult>;
  snapshot(sessionId: string, options?: { includeScreenshot?: boolean }): Promise<BrowserPageSnapshot>;
  click(sessionId: string, target: { ref?: string; selector?: string }): Promise<BrowserActionResult>;
  fill(
    sessionId: string,
    target: { ref?: string; selector?: string },
    value: string,
    options?: { clear?: boolean; pressEnter?: boolean },
  ): Promise<BrowserActionResult>;
  extract(
    params: BrowserExtractParams,
  ): Promise<{ content: string; truncated: boolean; url: string }>;
}

export interface UpsertBrowserProfileParams {
  workspaceId: string;
  ownerActorId: string;
  profileKey: string;
  displayName: string;
  startUrl: string;
  allowedDomains: string[];
}

export interface SaveEncryptedBrowserStateParams {
  workspaceId: string;
  ownerActorId: string;
  profileKey: string;
  /** Expected current `stateVersion` for a single-statement atomic CAS; a stale value conflicts. */
  expectedVersion?: number;
  state: SerializedBrowserState;
  remoteProfileRef?: string;
  expiresAt?: string;
}

export interface BrowserProfileStorePort {
  listProfiles(workspaceId: string, ownerActorId: string): Promise<BrowserProfileSummary[]>;
  getProfile(
    workspaceId: string,
    ownerActorId: string,
    profileKey: string,
  ): Promise<BrowserProfileSummary | null>;
  upsertProfile(params: UpsertBrowserProfileParams): Promise<BrowserProfileSummary>;
  /** Trusted-layer only: decrypt and return the snapshot; missing/revoked yields null. */
  loadDecryptedState(
    workspaceId: string,
    ownerActorId: string,
    profileKey: string,
  ): Promise<{ profile: BrowserProfileSummary; state: SerializedBrowserState | null } | null>;
  /** Atomically encrypt, bump `stateVersion`, and set status 'active' + `lastVerifiedAt`. */
  saveEncryptedState(params: SaveEncryptedBrowserStateParams): Promise<BrowserProfileSummary>;
  markStatus(
    workspaceId: string,
    ownerActorId: string,
    profileKey: string,
    status: BrowserProfileStatus,
  ): Promise<void>;
  deleteProfile(workspaceId: string, ownerActorId: string, profileKey: string): Promise<void>;
  /**
   * Optional implicit site-session lookup for no-URL / cross-site runs.
   *
   * Returns the newest active, unexpired profile whose `startUrl` or `allowedDomains` matches
   * the given hostname's registrable domain (covering manually pre-logged profiles whose key
   * is not the `auto.<domain>` convention). Optional so existing adapters keep compiling; the
   * selfhost adapter implements it in the storage wave.
   */
  findActiveProfileForSite?(
    workspaceId: string,
    ownerActorId: string,
    hostname: string,
  ): Promise<BrowserProfileSummary | null>;
}

/**
 * One persisted "allow and remember" grant for a local/private origin.
 *
 * Keyed by `(workspaceId, ownerActorId, origin)` where `origin` is normalized by
 * `normalizeOrigin` (`scheme://host[:port]`, default ports omitted).
 */
export interface LocalAccessGrant {
  workspaceId: string;
  ownerActorId: string;
  origin: string;
  createdAt: string;
}

/**
 * Storage port for local-network access grants (table `browser_local_access_grants`).
 *
 * Every write is a single statement — no `db.transaction()` — so it stays compatible with
 * `drizzle-orm/neon-http`. Origins are stored verbatim after `normalizeOrigin`.
 */
export interface LocalAccessGrantStorePort {
  listGrants(workspaceId: string, ownerActorId: string): Promise<LocalAccessGrant[]>;
  addGrant(workspaceId: string, ownerActorId: string, origin: string): Promise<LocalAccessGrant>;
  removeGrant(workspaceId: string, ownerActorId: string, origin: string): Promise<void>;
}

/** Documentation-alignment aliases (`I*` in the architecture doc, `*Port` in code). */
export type IBrowserProvider = BrowserProviderPort;
export type IBrowserProfileStore = BrowserProfileStorePort;
export type ILocalAccessGrantStore = LocalAccessGrantStorePort;
