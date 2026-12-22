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
  BrowserProviderKind,
  BrowserSessionHandle,
  BrowserSessionMode,
  BrowserSessionStatus,
  SerializedBrowserState,
} from '../contracts/browser.js';

/**
 * The egress a browser session should use (Issue #57).
 *
 * `direct` is the host network; `node` / `pool` name a configured proxy node / pool. A pool
 * selection carries a `subjectKey` from which the control-plane relay derives the sticky key;
 * this shape never carries credentials — they stay in the relay's vault.
 */
export interface BrowserEgressSpec {
  kind: 'direct' | 'node' | 'pool';
  /** Node / pool id when `kind` is `node` / `pool`. */
  targetId?: string;
  /** Sticky subject for a pool selection, e.g. `device.douyin.com`. */
  subjectKey?: string;
  /** True when a remote third-party proxy resolves DNS (transparency flag). */
  remoteDns?: boolean;
}

/**
 * Consistent device environment params injected into the browser context (Issue #57 M2).
 * All optional so a session without a profile keeps the provider default.
 */
export interface DeviceProfileParams {
  locale?: string;
  timezoneId?: string;
  screen?: { width: number; height: number };
  deviceScaleFactor?: number;
  colorScheme?: 'light' | 'dark' | 'no-preference';
  /** Extra `Accept-Language` value, e.g. `zh-CN,zh;q=0.9`. */
  acceptLanguage?: string;
}

/**
 * The capabilities a browser provider advertises (Issue #57, cloud-compatible freeze).
 *
 * The settings UI and the run planner read this instead of downcasting to a concrete backend,
 * so a future cloud adapter (#56) can declare what it supports without upper-layer rework.
 */
export interface BrowserProviderCapabilities {
  screencast: boolean;
  liveView: boolean;
  /**
   * How the provider persists a profile across sessions (Spec §4 frozen union):
   * `encryptedState` (self-hosted today — encrypted state blob), `volume` / `managedRef`
   * (cloud adapters), `none` (no profile concept).
   */
  persistentProfile: 'none' | 'encryptedState' | 'volume' | 'managedRef';
  /** Can route through an egress proxy at all. */
  proxy: boolean;
  /** Can resolve DNS at the remote proxy side (`remoteDns`). */
  proxyRemoteDns: boolean;
  /** Emits structured challenge-detected / challenge-resolution events. */
  captchaEvents: boolean;
  /** Supports human-in-the-loop hand-off of an interactive challenge. */
  hitlHandoff: boolean;
  /** Exposes a raw CDP surface. */
  cdp: boolean;
  maxConcurrency: number;
}

/** The kinds of challenge a provider can report through the event stream. */
export type ChallengeKind = 'slider' | 'captcha' | 'login' | 'unknown';

/**
 * A short-lived operator hand-off ticket for an interactive challenge (Issue #57).
 * The frozen fields the UI needs to open the Live View and count down. `deadline` is ISO.
 */
export interface HandoffTicket {
  ticketId: string;
  /** True when the operator may interact directly in the Live View. */
  interactive: boolean;
  /** ISO deadline after which the hand-off auto-abandons. */
  deadline: string;
  ticketKind: 'challenge_resolution';
  /** URL of the challenge / Live View surface. */
  url: string;
}

/** Payload of the `challenge_detected` event. */
export interface ChallengeDetectedPayload {
  sessionId: string;
  kind: ChallengeKind;
  /** Registrable site domain the challenge fired on, when known. */
  siteDomain?: string;
  url?: string;
  /** URL of the frame that hosts the challenge (a cross-origin child frame), when known. */
  frameUrl?: string;
  /** The challenge component/vendor family when the detector can identify it (e.g. `geetest`). */
  vendor?: string;
  /** Detector confidence in [0, 1]; absent when the detector does not score. */
  confidence?: number;
  detectedAt: string;
  handoffTicket: HandoffTicket;
}

/** Payload of the `challenge_resolution` event. */
export interface ChallengeResolutionPayload {
  sessionId: string;
  /** The `ticketId` from the originating {@link HandoffTicket}. */
  ticketId: string;
  /** `completed_trust` remembers device trust; `completed_once` skips it; `abandoned` gives up. */
  resolution: 'completed_trust' | 'completed_once' | 'abandoned';
  /** The challenge vendor carried over from the originating detection, when known. */
  vendor?: string;
  resolvedAt: string;
}

/**
 * Picks the browser provider backend for a session (Issue #57).
 *
 * 1B (self-hosted) always returns `selfhost_playwright`; the frozen seam lets a future cloud
 * adapter route by workspace/egress without changing callers.
 */
export interface BrowserRouteRequest {
  workspaceId: string;
  egressKind?: 'direct' | 'node' | 'pool';
}

export interface BrowserRoutePort {
  route(request: BrowserRouteRequest): BrowserProviderKind;
}

/**
 * The 1B default route: always self-hosted Playwright. Exported so a deployment that has no
 * cloud router can wire `PlatformAdapters.browserRoute` with a real object instead of a stub.
 */
export const DEFAULT_SELFHOST_BROWSER_ROUTE: BrowserRoutePort = {
  route: () => 'selfhost_playwright',
};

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
  /** Egress route for this session (Issue #57). Omitted = legacy direct behaviour. */
  egress?: BrowserEgressSpec;
  /** Consistent device environment to inject (Issue #57 M2). Omitted = provider default. */
  deviceProfile?: DeviceProfileParams;
  /**
   * Extra registrable cookie domains to allow when exporting login state (Issue #57). Sourced
   * from the matching site rule's `ProxyRuleView.trustCookieDomains`; when a run's egress
   * switches pools the export must retain these associated-domain device-trust cookies instead
   * of dropping them. Omitted = export only the primary site's cookies (legacy behaviour).
   */
  trustCookieDomains?: readonly string[];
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
  /** Optional capability advertisement (Issue #57); a provider may omit it until it supports the flags. */
  capabilities?: BrowserProviderCapabilities;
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
