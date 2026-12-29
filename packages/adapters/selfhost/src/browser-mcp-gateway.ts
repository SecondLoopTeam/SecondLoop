import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import type {
  BrowserAccountEnvironment,
  BrowserAccountEnvironmentPort,
  BrowserActionResult,
  BrowserCheckpoint,
  BrowserCheckpointKind,
  BrowserImageBlock,
  BrowserLoginCheckpoint,
  ChallengeCheckpoint,
  BrowserProfileStorePort,
  BrowserProviderCapabilities,
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserToolContentBlock,
  CreateBrowserSessionParams,
  LocalNetworkAccessCheckpoint,
  OperatorTakeoverCheckpoint,
  SensitiveActionCheckpoint,
  SerializedBrowserState,
  AuthWallEvidence,
  AuthWallInfo,
  AuthWallKind,
  StoragePort,
} from '@secondloop/core';
import {
  BROWSER_SCREENSHOT_MIME,
  SENSITIVE_ACTION_KEYWORDS,
  matchesAllowedDomain,
  matchesProxyDomainPattern,
  registrableDomain,
  sanitizeAuthWallEvidence,
} from '@secondloop/core';
import type { EgressPolicySnapshot } from './egress-protocol.js';
import { equalText, deriveSecret, hmacSha256Base64Url } from './signing.js';
import { scrollStatusMessage } from './browser-scroll-target.js';
import { scrubRunText } from './secret-registry.js';
import { workspaceObjectKey } from './storage.js';
import type {
  AuthWallDismissResult,
  BrowserScrollOptions,
  BrowserScrollResult,
  BrowserScreenshotOptions,
  BrowserScreenshotResult,
  BrowserSelectResult,
  BrowserTabInfo,
  BrowserTargetDescription,
  BrowserWaitOptions,
  BrowserWaitResult,
  BrowserWaitUntil,
  SelfhostBrowserSnapshot,
} from './browser-provider.js';
import type { LocalAccessDecision, LocalAccessRequest } from './browser-local-access.js';
import {
  allowSafeDismiss,
  buildSelectorCorrectionMessage,
  SENSITIVE_SCREENSHOT_MASK_SELECTORS,
  SELECTOR_CORRECTION_NEXT_STEP,
} from './browser-provider.js';
import { visionStateForProbeError } from './vision-probe.js';
// Issue #57 M5 / R3 P1-7: the pacing primitives moved into the provider so `click`/`fill` can
// pace both `ref` and `selector` targets. Re-exported here so the gateway's public surface and
// its unit tests stay unchanged.
export {
  HUMANIZE_SHORT_INPUT_MAX,
  humanizeTypeDelayMs,
  paceClick,
  paceFill,
  paceScroll,
} from './browser-provider.js';
export type { PacedLocator, PacedPage, PacedRng, PacedSleep } from './browser-provider.js';
import { isValidNormalizedPoint } from './browser-som.js';

/**
 * Zero-key Browser MCP Gateway.
 *
 * A Skill reaches a real browser only through this endpoint. It speaks the MCP Streamable
 * HTTP protocol the `@earendil-works/pi-mcp` client uses, and exposes only semantic browser
 * tools — never cookies, localStorage, a raw CDP URL or an eval escape hatch. Every request
 * presents a short-lived `slpx.<payload>.<sig>` bearer token signed under the `browser-mcp`
 * purpose subkey, so an LLM proxy token (signed under `sandbox-proxy-token`) is rejected even
 * though both share the deployment root secret.
 *
 * A browser session is created lazily on the first tool call and keyed by the token's job
 * identity `(workspace, run, node, attempt)`, so every tool call of one step shares one
 * container and the next step gets a fresh, isolated one.
 *
 * Human pauses all share one protocol: `browser_login` (Live View), `local_network_access`
 * (operator grant for a local/private origin) and `sensitive_action` (irreversible write
 * confirmation) each park the session through the same `awaitInterruption` helper, keyed by
 * `${sessionId}:${checkpointId}` so two pauses on one session never collide.
 */

const TOKEN_PREFIX = 'slpx';
const TOKEN_PURPOSE = 'browser-mcp';

/** Maximum length of one associated-domain trust-cookie entry (the DNS name limit). */
export const TRUST_COOKIE_DOMAIN_MAX_LENGTH = 253;

/** A bare lowercase hostname only: at least one dot, no port, scheme, path or wildcard. */
const TRUST_COOKIE_DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;

/**
 * Normalise one associated-domain trust-cookie entry, or return `null` when it is invalid.
 *
 * The source is a server-side site rule snapshot (`trustCookieDomains`); agent/front-end input
 * never reaches here. Domains are case-insensitive so a mixed-case entry is lowercased, while
 * a wildcard (`*.x.com`), scheme, port, path, credentials or over-long name is refused rather
 * than guessed at.
 */
export function normalizeTrustCookieDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '' || trimmed.length > TRUST_COOKIE_DOMAIN_MAX_LENGTH) return null;
  if (trimmed.includes('*')) return null;
  if (!TRUST_COOKIE_DOMAIN_PATTERN.test(trimmed)) return null;
  return trimmed;
}

/**
 * Filter a raw `trustCookieDomains` list down to valid, deduplicated lowercase domains.
 *
 * Every rejected entry is reported through `onReject` once per entry so the gateway can log a
 * single warning per offending value instead of spamming one per page load.
 */
export function sanitizeTrustCookieDomains(
  raw: unknown,
  onReject?: (entry: unknown) => void,
): string[] {
  if (!Array.isArray(raw)) return [];
  const domains: string[] = [];
  for (const entry of raw) {
    const domain = normalizeTrustCookieDomain(entry);
    if (domain === null) {
      onReject?.(entry);
      continue;
    }
    if (!domains.includes(domain)) domains.push(domain);
  }
  return domains;
}
/** The only protocol version this gateway answers; the client accepts it from its supported set. */
const MCP_PROTOCOL_VERSION = '2025-11-25';

/**
 * Server-level instructions returned by `initialize` (Issue #30 L2).
 *
 * Must stay a stable, site-agnostic constant: UTF-8 ≤ 4096 bytes, and the first 512
 * characters must already be self-contained (identity + default public browsing + snapshot
 * first + list-page extraction/citation rule + human-login/high-risk handoff).
 */
const MCP_SERVER_INSTRUCTIONS = [
  '你是 SecondLoop 的浏览器操作代理，通过 browser_* 与 request_* 工具操作受控浏览器；公开网站默认可直接浏览。',
  '',
  '1. 动手前先 browser_snapshot 取页面与元素引用（ref），再用 ref 操作；跳转或重新快照后旧 ref 失效，须重新 snapshot。',
  "2. 列表页/总览页已展示的目标信息（标题、链接、计数等）直接用 browser_extract（mode:'cards'/text/links）或 browser_snapshot({mode:'structured'}) 的 cards 汇总并引用该列表页；严禁为补引用逐条点开详情页，至多抽查 1 条确认裸数字含义。metrics 中 label:null 表示页面未提供语义标签，请结合任务目标与跨卡一致性判断，不要臆造字段名。",
  '3. 登录墙、验证码、扫码、滑块一律 request_human_login 请操作员处理，不要反复关弹窗或绕圈换链接。',
  '4. 同一页面未变化时不要重复 extract；发布、提交、支付、删除、改密码等不可逆高危操作前先 request_sensitive_action 请求确认。',
  '5. 仅识图模型可用 browser_click_at；纯文本模型始终用 browser_snapshot 的 ref 调 browser_click。截图用 browser_screenshot。',
  "6. 需要等待时优先用有明确条件的等待：browser_wait({mode:'networkidle'}) 等网络稳定、browser_wait({mode:'selector', value:'…'}) 等目标元素出现；避免反复用固定时长 browser_wait({mode:'timeout'}) 干等浪费轮次。",
  '',
  '输出事实必须来自本会话实际读取的页面；列表页已展示的数据可直接引用列表页 URL。',
].join('\n');

export interface BrowserMcpTokenClaims {
  version: 1;
  actorId: string;
  workspaceId: string;
  runId: string;
  nodeId: string;
  /**
   * Per-item identity of the job (Issue #52 stage B review P0-4); absent for a whole-step job.
   *
   * Two items of one node both run attempt 1, so without this claim they resolved to one
   * `claimIdentity` and shared a single browser container/page — navigation and clicks crossed
   * over between them.
   */
  itemKey?: string;
  attempt: number;
  /**
   * Optional browser profile key. Only an explicit binding is loaded at session create;
   * an implicit `auto.<domain>` site-session key is treated as anonymous and resolved lazily
   * per navigation target domain, so a login on site B never overwrites `auto.<A>`.
   */
  profileKey?: string;
  /**
   * Whether `profileKey` is an explicit step binding or an implicit site-session hint.
   * When omitted, an `auto.` prefixed key is treated as implicit for backwards compatibility.
   */
  profileBinding?: 'explicit' | 'implicit';
  /** Domain allowlist this job may navigate; an empty array means public-open. */
  allowedDomains: string[];
  /**
   * The egress policy frozen for this step (Issue #57 M3a): which route the session leaves
   * through, whether it uses the control-plane relay at all, and the version stamps of the rule
   * set / settings snapshot it was frozen from. Carries no credential — a node is an id.
   */
  egress?: EgressPolicySnapshot;
  /**
   * Site-scoped light human pacing (Issue #57 M5). Absent/false keeps today's exact fast path.
   * Either the global flag is on or the current host matches one of `pacingDomains`.
   */
  humanizePacing?: boolean;
  /** Site patterns (e.g. `douyin.com`) whose rule enabled light human pacing. */
  pacingDomains?: string[];
  /** Associated-domain cookie allowlist for device-trust export (Issue #57 M5). */
  trustCookieDomains?: string[];
  /**
   * Site rule pattern → associated-domain trust-cookie allowlist (Issue #57 M3 final wiring).
   *
   * The gateway resolves the matching pattern per session/target domain, so one token can serve
   * several sites without widening another site's export scope. Server-issued from the
   * proxy-rules snapshot only; every entry is re-validated when read (see
   * `sanitizeTrustCookieDomains`).
   */
  trustCookieDomainsByPattern?: Record<string, string[]>;
  /**
   * Whether the agent model can read images (Issue #26). Absent means `unknown`. The
   * gateway reads this as the hard gate for vision-only tools/annotations; type-only here
   * until WP2 wires it.
   */
  supportsVision?: 'true' | 'false' | 'unknown';
  /** Unix seconds. */
  expiresAtSec: number;
}

export interface IssueBrowserMcpTokenParams {
  actorId: string;
  workspaceId: string;
  runId: string;
  nodeId: string;
  /** Per-item identity of the job (Issue #52 stage B review P0-4). */
  itemKey?: string;
  attempt: number;
  allowedDomains: string[];
  profileKey?: string;
  /** See `BrowserMcpTokenClaims.profileBinding`. */
  profileBinding?: 'explicit' | 'implicit';
  /** Resolved plain environment variables for this step (Issue #47 2A). */
  plainEnv?: Record<string, string>;
  /** Model vision capability for this step; absent falls back to the gateway option. */
  supportsVision?: 'true' | 'false' | 'unknown';
  /** Frozen egress policy for this step (Issue #57 M3a); absent means legacy direct. */
  egress?: EgressPolicySnapshot;
  /** Site-scoped light human pacing (Issue #57 M5). */
  humanizePacing?: boolean;
  pacingDomains?: string[];
  trustCookieDomains?: string[];
  trustCookieDomainsByPattern?: Record<string, string[]>;
  ttlSec?: number;
}

/** Parameters handed to the shared-asset resolver for a `browser_file_upload` call. */
export interface SharedAssetPathResolutionParams {
  workspaceId: string;
  runId: string;
  nodeId: string;
  /**
   * Sandbox-workspace paths the Skill sent (each starts with `/workspace/input/shared/`).
   * They name the local files the Skill has, which the control plane maps to host files.
   */
  sandboxPaths: string[];
}

/**
 * Map a run's sandbox shared-asset paths to host files readable by the browser provider
 * (Issue #33). The control plane implements this from the run's blackboard `assets`
 * (`name`/`uri` → storage host path). Throwing a Chinese-message `Error` fails the tool call
 * with that message; the resolver must never return an arbitrary host path.
 */
export type ResolveSharedAssetPaths = (
  params: SharedAssetPathResolutionParams,
) => Promise<string[]> | string[];

export interface BrowserToolEvent {
  /** The MCP tool name, e.g. `browser_goto`. */
  tool: string;
  /** `start` fires before the tool runs, `end` after it settles. */
  phase: 'start' | 'end';
  /** A redacted, single-line summary: host+path / ref / selector / mode / reason. */
  detail: string;
  /** Job identity the event belongs to, so the control plane can publish it. */
  runId: string;
  nodeId: string;
  attempt: number;
  /** The MCP tool-call id, letting a `start` pair with its `end`. */
  toolCallId?: string;
  /** Whether the completed call succeeded (only set on `phase: 'end'`). */
  ok?: boolean;
  /**
   * The page URL after a navigation tool completes (only set on `phase: 'end'`).
   *
   * Lets the control plane update the run-state's live URL so the Live Watch top bar tracks
   * the real page during a run instead of staying on the session's initial `about:blank`.
   */
  currentUrl?: string;
}

/** Parameters passed to the lazy per-domain site-session resolver. */
export interface BrowserSiteSessionResolverParams {
  workspaceId: string;
  actorId: string;
  url: string;
  /** eTLD+1 of the target URL, e.g. `douyin.com`. */
  registrableDomain: string;
}

export interface BrowserResolvedSiteSession {
  profileKey: string;
  state: SerializedBrowserState;
}

/**
 * Lazy site-session resolver for no-URL / cross-site runs.
 *
 * Before the first navigation to a public registrable domain of a session that is not bound
 * to a fixed profile, the gateway asks this callback for an active, unexpired site session
 * and injects it before the page loads. The server wires it to `BrowserProfileStorePort`
 * (WP4); the gateway only depends on this narrow callback shape.
 */
export type BrowserSiteSessionResolver = (
  params: BrowserSiteSessionResolverParams,
) => Promise<BrowserResolvedSiteSession | null>;

/** Outcome accepted by `resolveInterruption`, matching every browser checkpoint kind. */
export type BrowserInterruptionOutcome =
  | 'resumed'
  | 'stopped'
  | 'suspended_for_later'
  | 'aborted'
  | 'allow_once'
  | 'allow_remember'
  | 'deny'
  | 'approve'
  | 'cancel'
  /** Issue #57 M5: a challenge was solved in Live View and the operator chose to save trust. */
  | 'challenge_solved_trust'
  /** Issue #57 M5: a challenge was solved in Live View and the operator chose this-run only. */
  | 'challenge_solved_once';

/**
 * Default number of consecutive crash-class tool failures before the gateway fails fast.
 *
 * A crashed renderer (OOM / `Target crashed` / `Page crashed`) cannot recover on its own:
 * every subsequent call fails against the same dead page. This is a deterministic health
 * check on an already-broken page, not a task budget — a single transient failure is still
 * tolerated and a successful call resets the counter.
 */
export const DEFAULT_BROWSER_CRASH_FAIL_THRESHOLD = 3;

/** Default timeout for one key-screenshot capture, so a hung page cannot block Stop. */
export const DEFAULT_CAPTURE_STEP_SHOT_TIMEOUT_MS = 4_000;

/** Whether a browser tool error describes a dead/crashed page or browser connection. */
export function isBrowserCrashError(message: string): boolean {
  return /Target crashed|Page crashed|browser has disconnected|Browser has been closed|Target page, context or browser has been closed|Target closed|Session closed/iu.test(
    message,
  );
}

/** Resolve the consecutive-crash threshold from an option/env value (default 3, min 1). */
export function resolveBrowserCrashFailThreshold(raw: unknown): number {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_BROWSER_CRASH_FAIL_THRESHOLD;
}

/** Issue #112 L3a/L3b tuning constants (exported for tests and docs). */
export const AUTH_WALL_PENDING_TTL_MS = 120_000;
export const AUTH_WALL_DIAGNOSIS_THROTTLE_MS = 1_000;
export const AUTH_WALL_MAX_DIAGNOSIS_PER_CANDIDATE = 3;
export const AUTH_WALL_VISION_TIMEOUT_MS = 4_000;
export const AUTH_WALL_VISION_MAX_PER_STEP = 3;
export const AUTH_WALL_VISION_MAX_PER_SESSION = 6;
export const AUTH_WALL_VISION_MIN_INTERVAL_MS = 3_000;
export const AUTH_WALL_VISION_CACHE_MAX = 32;

/** A deferred non-strong auth-wall candidate kept for L3a action-blocked diagnosis. */
interface PendingAuthWallCandidate {
  authWall: AuthWallInfo;
  signature: string;
  url: string;
  pageVersion: number;
  createdAtMs: number;
  expiresAtMs: number;
  diagnosisCount: number;
  lastDiagnosisAtMs?: number;
  lastDiagnosisUrl?: string;
  triggers: string[];
}

export type AuthWallUrgency = 'strong' | 'deferred' | 'none';

export const AUTH_WALL_AUTH_COPY_RE =
  /请先登录|请(?:先)?登录(?:后|以)|未登录(?:无法|不能|不可)|登录后(?:查看|继续|即可|可见|才能|可查看)|登录查看完整|登录可见|登录以(?:查看|继续)|sign\s?in\s+to\s+(?:continue|view|see)|log\s?in\s+to\s+(?:continue|view|see)|please\s+(?:sign|log)\s?in|login\s+required|must\s+be\s+logged\s+in/iu;

const AUTH_WALL_LOGIN_PATH_RE =
  /(?:^|[/?#&=._-])(login|signin|sign-in|sign_in|logon|passport|auth|sso|oauth|verify|captcha|challenge)(?:[/?#&=._-]|$)/iu;

function authWallLooksLoginPath(url: string | undefined): boolean {
  if (url === undefined || url === '') return false;
  return AUTH_WALL_LOGIN_PATH_RE.test(url);
}

function authWallSignalText(authWall: AuthWallInfo): string {
  return authWall.signals.map((signal) => String(signal).toLowerCase()).join(' ');
}

function authWallHasVisibleAuthControl(authWall: AuthWallInfo): boolean {
  const candidate = authWall.evidence?.candidate;
  if (
    candidate?.hasVisiblePassword === true ||
    candidate?.hasVisibleQr === true ||
    candidate?.hasVisibleSso === true ||
    candidate?.hasVisibleAuthControl === true
  ) {
    return true;
  }
  const signals = authWallSignalText(authWall);
  return /pass(word)?|pwd|密码|qr|二维码|扫码|sso|oauth|phone-sms|手机号|短信|验证码|tel-input/.test(
    signals,
  );
}

function isStrongLoginWall(authWall: AuthWallInfo): boolean {
  if (authWall.kind !== 'login_wall') return false;
  const candidate = authWall.evidence?.candidate;
  const signals = authWallSignalText(authWall);
  if (candidate?.hasVisiblePassword === true || candidate?.hasVisibleAuthControl === true) {
    return true;
  }
  const hasForm =
    /pass(word)?|pwd|密码|phone-sms|手机号|短信|验证码|tel-input/.test(signals) ||
    candidate?.hasVisibleSso === true ||
    candidate?.hasVisibleQr === true;
  const hasLoginLanding =
    /url:login|login-text|login-button|signin|log in|登录/.test(signals) ||
    (authWall.confidence ?? 'medium') === 'high';
  return hasForm && hasLoginLanding;
}

/**
 * Issue #112 L3a: classify an auth-wall verdict into a strong wall (park immediately), a
 * deferred candidate (let the action proceed and diagnose only when actually blocked), or a
 * low-confidence hint that never parks.
 */
export function classifyAuthWallUrgency(
  authWall: AuthWallInfo | null | undefined,
): AuthWallUrgency {
  if (authWall === null || authWall === undefined) return 'none';
  const confidence = authWall.confidence ?? (authWall.kind === 'login_wall' ? 'medium' : 'high');
  if (authWall.kind === 'captcha') {
    return confidence === 'high' || confidence === 'medium' ? 'strong' : 'none';
  }
  if (authWall.kind === 'slider') {
    return confidence === 'high' ? 'strong' : 'none';
  }
  if (authWall.kind === 'qr') {
    // A non-closable scan-to-login QR is a real wall regardless of confidence; a closable QR
    // login popup is deferred like other overlays.
    return authWall.closable !== true ? 'strong' : 'deferred';
  }
  if (authWall.kind === 'login_modal') {
    return confidence === 'high' ? 'strong' : 'deferred';
  }
  return isStrongLoginWall(authWall) ? 'strong' : 'deferred';
}

/**
 * Issue #112 L3b: only high-ambiguity edge candidates may be sent to vision. Deterministic
 * captcha/slider/strong walls/password modals/forced QR are NEVER sent, nor is a text-only
 * model (`supportsVision === 'false'`).
 */
export function shouldAdjudicateWithVision(
  authWall: AuthWallInfo | null | undefined,
  options:
    | { supportsVision?: 'true' | 'false' | 'unknown'; url?: string }
    | 'true'
    | 'false'
    | 'unknown' = {},
): boolean {
  if (authWall === null || authWall === undefined) return false;
  const opts = typeof options === 'string' ? { supportsVision: options } : options;
  if (opts.supportsVision === 'false') return false;
  if (classifyAuthWallUrgency(authWall) === 'strong') return false;
  if (authWall.kind === 'captcha' || authWall.kind === 'slider') return false;
  if (authWall.kind === 'qr' && authWall.closable !== true) return false;
  if (authWall.kind === 'login_modal' && (authWall.confidence ?? 'high') === 'high') return false;
  if (authWall.kind === 'login_wall' && isStrongLoginWall(authWall)) return false;
  const candidate = authWall.evidence?.candidate;
  const edgeValue =
    (candidate as { edge?: unknown } | undefined)?.edge ??
    (authWall as unknown as { edge?: unknown }).edge;
  const hasEdge =
    edgeValue === true ||
    (typeof edgeValue === 'string' && edgeValue.trim() !== '');
  if (hasEdge) return true;
  // Weak-text cross-origin iframe candidate.
  if (
    authWall.frameUrl !== undefined &&
    authWall.frameUrl !== '' &&
    (authWall.confidence ?? 'medium') !== 'high' &&
    !authWallHasVisibleAuthControl(authWall)
  ) {
    return true;
  }
  // Large canvas / overlay with no readable auth control.
  if (candidate !== undefined && !authWallHasVisibleAuthControl(authWall)) {
    const large =
      (typeof candidate.viewportRatio === 'number' && candidate.viewportRatio >= 0.5) ||
      (typeof candidate.coveredRatio === 'number' && candidate.coveredRatio >= 0.5);
    if (large) return true;
  }
  return false;
}

export interface AuthWallAdjudicationRequest {
  sessionId: string;
  stepKey?: string;
  url: string;
  screenshotBase64: string;
  mimeType: string;
  screenshotHash: string;
  kind: AuthWallKind;
  confidence: 'high' | 'medium' | 'low';
  edge?: string;
  frameUrl?: string;
  signals?: string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface AuthWallAdjudicationResult {
  blocking: 'yes' | 'no' | 'unknown';
  confidence: 'high' | 'medium' | 'low';
  reason?: string;
  state?: 'skipped' | 'requested' | 'done' | 'error' | 'unsupported' | 'budget';
  errorKind?: string;
  unsupportedVision?: boolean;
  cached?: boolean;
  modelId?: string;
  screenshotHash?: string;
  latencyMs?: number;
  tokensIn?: number;
  tokensOut?: number;
}

export interface BrowserMcpGatewayOptions {
  provider: BrowserProviderPort;
  /** Trusted-layer session helpers (page/context access) backed by the selfhost provider. */
  signingSecret: string;
  /**
   * Object store the gateway writes key screenshots to (Issue #52 A-3). When absent, key
   * screenshot persistence is a no-op (fakes/older wiring still work). Images are written
   * under `ws/<workspaceId>/runs/<runId>/<nodeId>/<attempt>/shots/<kind>-<seq>.jpg` (the real
   * provider emits JPEG; a `png` MIME keeps a `png` extension).
   */
  storage?: StoragePort;
  /**
   * Whether the agent model can read images (Issue #26). Absent means `unknown`. Used as
   * the gateway-level fallback/hard gate for vision-only tools and SoM annotation.
   */
  supportsVision?: 'true' | 'false' | 'unknown';
  /** Optional profile store; when a token names a profileKey its state is injected. */
  profileStore?: BrowserProfileStorePort;
  /**
   * Named browser account environments (Issue #47 3A). When present, an unbound navigation to
   * a known registrable domain whose workspace has >= 2 non-deleted accounts (legacy auto rows
   * included) fails closed by parking an `account_selection` checkpoint instead of silently
   * picking the latest; a single active account still auto-continues. Absent keeps the legacy
   * site-session matching behaviour.
   */
  browserAccount?: BrowserAccountEnvironmentPort;
  /**
   * Called when a browser step pauses for a human, so the control plane can publish a
   * `checkpoint_waiting` event. All three checkpoint kinds share this one callback.
   */
  onCheckpointWaiting?: (checkpoint: BrowserCheckpoint) => Promise<void>;
  /**
   * Called when a non-login human pause (`local_network_access` / `sensitive_action`) ends
   * without an operator decision — a wait timeout or an aborted navigation. WP4 wires this to
   * publish `checkpoint_resolved` so the top-bar badge and step card clear the moment the pause
   * is over. Login pauses keep their `suspended` semantics and never call this.
   */
  onCheckpointResolved?: (
    checkpointId: string,
    checkpointKind: BrowserCheckpointKind,
    decision: BrowserInterruptionOutcome,
  ) => void | Promise<void>;
  /**
   * Called when a deterministic challenge (slider / captcha) is detected mid-step (Issue #57
   * M5), so the control plane can publish a `challenge_detected` event. Absent is a no-op.
   */
  onChallengeDetected?: (payload: {
    sessionId: string;
    kind: 'slider' | 'captcha' | 'unknown';
    vendor?: string;
    confidence?: 'high' | 'medium' | 'low';
    frameUrl?: string;
    url?: string;
    siteDomain?: string;
  }) => void | Promise<void>;
  /**
   * Called when a parked challenge was resolved by a human (Issue #57 M5), so the control
   * plane can publish a `challenge_resolution` event. Absent is a no-op.
   */
  onChallengeResolution?: (payload: {
    sessionId: string;
    method: 'human';
    decision: 'challenge_solved_trust' | 'challenge_solved_once' | 'stopped';
    trustSaved: boolean;
    vendor?: string;
  }) => void | Promise<void>;
  /**
   * Issue #111: persist the sanitised auth-wall evidence to `browser_sessions.auth_wall_evidence`
   * at the park/dismiss node. The selfhost server wires it to the provider's column writer; absent
   * is a no-op. Best-effort — a failed write never breaks the tool call.
   */
  persistAuthWallEvidence?: (
    sessionId: string,
    evidence: AuthWallEvidence,
  ) => void | Promise<void>;
  /**
   * Issue #112 L3b: on-demand visual adjudicator injected by the selfhost server. Absent means
   * vision review is unavailable and L3a rules conclusions degrade gracefully without throwing.
   */
  adjudicateAuthWall?: (
    request: AuthWallAdjudicationRequest,
  ) => Promise<AuthWallAdjudicationResult>;
  /** Optional timeout override for visual adjudication (defaults to 4000ms). */
  authWallVisionTimeoutMs?: number;
  /** Issue #112 P2-6: clear the shared adjudicator's per-session state when a session ends. */
  clearAuthWallAdjudicatorSession?: (sessionId: string) => void;
  /**
   * Device-trust TTL for a normal-case export at step teardown (Issue #57 M5). Defaults to seven
   * days; the control plane passes `SECONDLOOP_BROWSER_DEVICE_TRUST_TTL_DAYS` through it.
   */
  deviceTrustTtlMs?: number;
  /** Lazy site-session resolver invoked before the first navigation to a public domain. */
  resolveSiteSession?: BrowserSiteSessionResolver;
  /**
   * Non-loopback host interface addresses (from `os.networkInterfaces()`). Accepted for
   * alignment with the provider's hard-block policy; the provider itself enforces the
   * infrastructure-port blacklist on these addresses.
   */
  hostInterfaceIps?: readonly string[];
  /**
   * Called before and after every semantic browser tool call, so the operator's execution log
   * can show browser progress while the step is still running. The event carries only the
   * tool name and a redacted summary — never cookies, storage, a CDP endpoint or a screenshot.
   */
  onToolEvent?: (event: BrowserToolEvent) => void | Promise<void>;
  /**
   * Called once when a brand-new browser session is created for a step (Issue #23 WP3
   * "即建即见"). The control plane publishes it as a `browser_session_started` event so the
   * canvas can open a read-only Live Watch without waiting for a checkpoint.
   */
  onSessionCreated?: (info: {
    runId: string;
    nodeId: string;
    attempt: number;
    itemKey?: string;
    browserSessionId: string;
    currentUrl?: string;
  }) => void | Promise<void>;
  /**
   * Called when an operator takeover parks a browser tool, so the control plane can publish a
   * `checkpoint_waiting` of kind `operator_takeover` (Issue #23 WP4). Distinct from
   * `onCheckpointWaiting` because `operator_takeover` is a step checkpoint, not a browser one.
   */
  onOperatorTakeoverWaiting?: (
    checkpoint: OperatorTakeoverCheckpoint,
  ) => void | Promise<void>;
  /** Default token lifetime; the active-job check below keeps a long run's token valid. */
  tokenTtlSec?: number;
  /**
   * Extra token lifetime (ms) granted for the job's accumulated human-pause time, so a long
   * login or operator takeover cannot expire the token under the resumed step (Issue #23 P0-3).
   */
  pausedGraceMs?: (claims: BrowserMcpTokenClaims) => number;
  /**
   * Active-job check for an expired token (Issue #30 §1.1.3, shared option name with WP1).
   * A signed token whose `expiresAtSec` has passed is still accepted while its job is active;
   * an inactive job is rejected immediately. Throwing/absent falls back to rejecting.
   */
  isJobActive?: (claims: {
    runId: string;
    nodeId: string;
    attempt: number;
    itemKey?: string;
  }) => Promise<boolean>;
  /**
   * Maps a `browser_file_upload` call's sandbox shared-asset paths to host files readable by
   * the browser provider (Issue #33). Absent means file upload is unsupported: the tool
   * returns a clear "不支持" error and no host file is ever read.
   */
  resolveSharedAssetPaths?: ResolveSharedAssetPaths;
  /**
   * Consecutive crash-class tool failures before the gateway releases the dead session and
   * fails fast. Defaults to {@link DEFAULT_BROWSER_CRASH_FAIL_THRESHOLD} (3).
   */
  crashFailThreshold?: number;
  /** Timeout for one key-screenshot capture in ms (default 4000). */
  captureStepShotTimeoutMs?: number;
}

export type PendingLoginMatch =
  | { status: 'matched'; checkpointId: string }
  | { status: 'none' }
  | { status: 'mismatch'; pendingCheckpointId?: string }
  | { status: 'ambiguous'; pendingCount: number };

export type ResolvePendingLoginResult =
  | { status: 'resumed'; checkpointId: string }
  | { status: 'none' }
  | { status: 'mismatch'; pendingCheckpointId?: string }
  | { status: 'ambiguous'; pendingCount: number };

export interface BrowserMcpGateway {
  /** MCP Streamable HTTP entry point; mount at `POST /api/browser/mcp`. */
  handleHttpRequest(request: Request): Promise<Response>;
  /** Mint a job-scoped token for a browser-capable skill. */
  issueToken(params: IssueBrowserMcpTokenParams): { token: string; expiresAt: string };
  /** Wake a `request_human_login` waiting for this session; true when one was resumed. */
  resumePendingLogin(sessionId: string, currentUrl?: string): boolean;
  /**
   * Match a pending `browser_login` checkpoint without resolving it (Issue #158 P1-5). The HTTP
   * boundary validates the caller's checkpointId before persisting login state; a missing id
   * matches only when exactly one login wait is pending.
   */
  matchPendingLogin(sessionId: string, requestedCheckpointId?: string): PendingLoginMatch;
  /** Resolve the matched `browser_login` checkpoint and return its real checkpointId. */
  resolvePendingLogin(
    sessionId: string,
    options?: { checkpointId?: string; currentUrl?: string },
  ): ResolvePendingLoginResult;
  /**
   * Flag a live session for an operator takeover (Issue #23 WP4). The next browser tool
   * boundary parks the tool on an `operator_takeover` wait. Returns `paused` when a wait is
   * already parked, `pausing` when the request is accepted but a tool is still running (or no
   * tool has reached a boundary yet), and `not_found` for an unknown session.
   */
  requestOperatorTakeover(sessionId: string): 'paused' | 'pausing' | 'not_found';
  /** Refresh the attended-takeover idle clock on a user input event (keyboard/mouse). */
  recordUserInput(sessionId: string): void;
  /**
   * Issue #183: true when interactive input (native window show-with-focus, interactive Live
   * View ticket) is safe for this session — i.e. it is parked on a human-wait (operator
   * takeover, browser_login, challenge, account_selection, local_network_access,
   * sensitive_action) OR the gateway does not track it at all (a settings-page `human_login`
   * pre-login session, which has no AI tool running). A tracked session with no parked wait
   * returns false, so an interactive ticket cannot race a running AI tool.
   */
  isInteractiveAllowed(sessionId: string): boolean;
  /** Issue #183: true while a browser tool call is in flight for this session. */
  hasToolInFlight(sessionId: string): boolean;
  /**
   * Issue #183 护栏 4: resolve every pending interruption/takeover wait of a session that the
   * browser ended unexpectedly (OS close/crash), so no awaiting Promise is left hanging, and
   * forget the gateway session.
   */
  abortSessionInterruptions(sessionId: string, reason: string): void;
  /**
   * Issue #183 R2 02: a closed local session was reopened under the same id. Forget the
   * "closed" bookkeeping so a subsequent tool call re-binds to the now-live provider session
   * (the identity→sessionId mapping and any human-wait flags are preserved, no privilege gain).
   */
  markSessionReopened(sessionId: string): void;
  /**
   * Mark a live session's challenge watch level (Issue #57 M3b-2 wiring). A sticky pool
   * exit-node switch upgrades the affected session to `aggressive`; returns false for an
   * unknown or already released session.
   */
  markChallengeWatch(sessionId: string, watch?: 'normal' | 'aggressive'): boolean;
  /**
   * Resolve a pending interruption (any kind) by `checkpointId`, or by kind when the caller
   * only knows the session and kind. Returns true when a waiting call was resolved.
   */
  resolveInterruption(
    sessionId: string,
    checkpointIdOrKind: string | undefined,
    outcome: BrowserInterruptionOutcome,
    extra?: { currentUrl?: string; hint?: string; selectedProfileKey?: string },
  ): boolean;
  /**
   * Candidate profile keys of a parked `account_selection` wait (P2-4), so the HTTP boundary can
   * reject an out-of-list choice with 400 instead of letting the gateway fail later. Returns
   * null when no `account_selection` wait matches.
   */
  pendingAccountSelectionCandidates(
    sessionId: string,
    checkpointIdOrKind: string | undefined,
  ): string[] | null;
  /**
   * Release the browser container a job step owns, right now.
   *
   * A browser step used to keep its container for the full idle timeout after the step had
   * already finished, so two consecutive browser steps hit the global concurrency ceiling.
   * The sandbox callback, both abort routes and the timeout kill call this instead of
   * waiting. Resolves true when a live session was found and released.
   */
  releaseJobSession(
    workspaceId: string,
    runId: string,
    nodeId: string,
    attempt: number,
    reason: string,
    /**
     * Per-item identity (Issue #52 stage B review P0-4). When given, only that item's browser
     * session is released; a sibling item of the same node keeps its container.
     */
    itemKey?: string,
  ): Promise<boolean>;
  /**
   * Capture the step's terminal page key screenshot (Issue #52 A-3), best-effort.
   *
   * `succeeded` grabs the final page; every other outcome (`failed`/`timed_out`/`aborted`)
   * grabs the page at failure. Call it while the browser session is still alive — i.e. before
   * `releaseJobSession` — so the frame actually reflects the terminal page. Never throws and
   * never blocks the step: a missing session, storage or provider capability is a silent no-op.
   */
  captureStepShots(params: {
    workspaceId: string;
    runId: string;
    nodeId: string;
    attempt: number;
    /** Per-item identity of the job (Issue #52 stage B review P0-4). */
    itemKey?: string;
    status: 'succeeded' | 'failed' | 'timed_out' | 'aborted';
  }): Promise<void>;
  /**
   * Update the gateway-level vision fallback after a live settings save/probe (Issue #26).
   * Per-step tokens still carry their own claims.supportsVision when present.
   */
  setSupportsVision?(supportsVision: 'true' | 'false' | 'unknown'): void;
  /** Test/ops helper: live sessions this gateway is holding. */
  listSessions(): Array<{
    sessionId: string;
    workspaceId: string;
    runId: string;
    nodeId: string;
    itemKey?: string;
    attempt: number;
  }>;
  /** Release every browser session this gateway created. */
  cleanup(): Promise<void>;
}

interface GatewaySession {
  sessionId: string;
  claims: BrowserMcpTokenClaims;
  /** Session mode from the provider handle; fail-closed interactive checks only exempt human_login. */
  mode: 'automation' | 'human_login';
  /** Provider session expiry (epoch ms) when reported; gates recovery bindings against expiry. */
  expiresAtMs?: number;
  createdAtMs: number;
  /** Set by `requestOperatorTakeover`; the next browser tool boundary parks on it. */
  pauseRequested: boolean;
  /** True while an `operator_takeover` wait is parked (a tool call is blocked). */
  operatorWaitActive: boolean;
  /**
   * Monotonic page-state version (Issue #32). Only tools that can change visible content,
   * the URL or the scroll position advance it; read-only tools never do. It is part of the
   * capture dedup key so a changed page is never mistaken for a repeated capture.
   */
  pageVersion: number;
  /** Content hashes of `browser_extract`/`browser_snapshot` results for the current version. */
  lastCaptures: Map<string, string>;
  /**
   * Key screenshots already persisted for this step (Issue #52 A-3). Doubles as the per-step
   * cap and the one-per-kind dedupe guard; the images themselves live in the object store.
   */
  keyShots: KeyShot[];
  /** True once this session tripped a slider/captcha challenge (Issue #57 M5 onTrustExport). */
  challengeSeen?: boolean;
  /** Challenge watch level (Issue #57 M3b-2): `aggressive` after a sticky pool exit switch. */
  challengeWatch?: 'normal' | 'aggressive';
  /** Associated-domain trust allowlist last handed to the provider for this session. */
  trustCookieDomainsApplied?: readonly string[];
  /** Timestamp/url of the last deterministic auth-wall recheck, for the 3s rate limit. */
  lastAuthWallCheckAtMs?: number;
  lastAuthWallCheckKey?: string;
  /**
   * R3 P0-5: set when the operator chose "仅本次继续" (`challenge_solved_once`) or "放弃等待"
   * (`stopped`)/abort, so the release path must NOT export device trust for this session.
   */
  suppressDeviceTrustExport?: boolean;
  /**
   * R3 P0-5: set when the operator path (trust-now / interruption-decision
   * `challenge_solved_trust`) already wrote `device.<domain>`, so release does not write twice.
   */
  deviceTrustPersisted?: boolean;
  /** R3 P0-4: URL for which a low-confidence challenge hint was already emitted (no park). */
  lowConfidenceChallengeNotified?: string;
  /**
   * Issue #111 L2: signatures of dismissable login modals already auto-clicked once this session
   * (same signature is attempted at most once — a repeat means `already_attempted`).
   */
  authWallDismissAttempted?: Set<string>;
  /** Issue #111 L2: signatures already safely dismissed; a re-appearance marks `reappeared`. */
  authWallClearedSignatures?: Set<string>;
  /** Issue #111 L2: total auto-dismiss attempts this session (hard cap 3). */
  authWallDismissCount?: number;
  /** Issue #112 L3a: one deferred non-strong auth-wall candidate (TTL 120s, pageVersion-bound). */
  pendingAuthWall?: PendingAuthWallCandidate;
  /** Issue #112 L3a: consecutive action-failure streak key for `repeated_action_failure`. */
  actionFailureKey?: string;
  actionFailureCount?: number;
  /** Issue #112 L3b: per-session vision cache `(url, screenshotHash)` capped at 32. */
  authWallVisionCache?: Map<string, AuthWallAdjudicationResult>;
  /** Issue #112 L3b: per-step / per-session call counters and per-URL timestamps. */
  authWallVisionStepCalls?: Map<string, number>;
  authWallVisionTotalCalls?: number;
  authWallVisionLastAtByUrl?: Map<string, number>;
  /** Issue #112 P1-2: same `(url, screenshotHash)` in-flight adjudication dedupe. */
  authWallVisionInFlight?: Map<string, Promise<AuthWallAdjudicationResult>>;
  /** Issue #112 P1-2: single-flight guard around one session's block diagnosis/park. */
  authWallDiagnosisInFlight?: boolean;
  /** Issue #112 L3b: set once the provider rejects image input (400/422 unsupported). */
  authWallVisionUnsupported?: boolean;
  /** Consecutive crash-class tool failures on this page; reset by any non-crash outcome. */
  consecutiveCrashErrors: number;
  /** Number of browser tool calls currently executing for this session (Issue #183). */
  toolInFlightCount: number;
  /** Number of tools currently parked in a human wait (excluded from executable in-flight, R1 06). */
  waitingToolCount: number;
  /** Shared outcome of an active operator-takeover wait so a concurrent parker joins it (R1 06). */
  operatorWaitPromise?: Promise<'resumed' | 'stopped'>;
  /** Set once this session is terminated/closed (abort, release, crash, cleanup; R1 07). */
  closed?: boolean;
  /** Set once a crash-class failure proved the renderer/page is dead. */
  pageCrashed?: boolean;
}

/** One key screenshot persisted for a browser step (Issue #52 A-3). */
interface KeyShot {
  kind: KeyScreenshotKind;
  key: string;
  /** The page version it was taken on, so a re-capture of the same frame is skipped. */
  pageVersion: number;
}

/** The key-node kinds the gateway persists; `final`/`failure` are mutually exclusive. */
type KeyScreenshotKind = 'login_wall' | 'final' | 'failure';

/** Hard cap on key screenshots per step, so a looping wall cannot flood the store. */
const KEY_SHOT_MAX_PER_STEP = 3;


interface PendingInterruption {
  kind: BrowserCheckpointKind | 'operator_takeover';
  checkpointId: string;
  sessionId: string;
  resolve: (result: InterruptionResult) => void;
  currentUrl?: string;
  /** Candidate profile keys for an `account_selection` pause (Issue #47 3A). */
  candidateProfileKeys?: readonly string[];
}

interface InterruptionResult {
  outcome: BrowserInterruptionOutcome;
  message: string;
  currentUrl?: string;
  /** Chosen profile key for an `account_selection` checkpoint (Issue #47 3A). */
  selectedProfileKey?: string;
}

/** Extra provider capabilities the selfhost runtime implements; optional for fakes. */
interface GatewayProviderExtras {
  /**
   * What the provider can do (Issue #57 M1). Absent on fakes; the selfhost provider always
   * answers it, and the settings UI / run planner read it instead of sniffing features.
   */
  capabilities?: BrowserProviderCapabilities;
  setLocalAccessHandler?(
    handler: ((request: LocalAccessRequest) => Promise<LocalAccessDecision>) | undefined,
  ): void;
  scroll(sessionId: string, options: BrowserScrollOptions): Promise<BrowserScrollResult>;
  pressKey(sessionId: string, key: string, modifiers?: string[]): Promise<BrowserActionResult>;
  waitFor(sessionId: string, options: BrowserWaitOptions): Promise<BrowserWaitResult>;
  back(sessionId: string): Promise<BrowserActionResult>;
  forward(sessionId: string): Promise<BrowserActionResult>;
  hover(sessionId: string, target: { ref?: string; selector?: string }): Promise<BrowserActionResult>;
  select(
    sessionId: string,
    target: { ref?: string; selector?: string },
    values: string[],
  ): Promise<BrowserSelectResult>;
  /**
   * Set the files of a file `<input>` (Issue #33 `browser_file_upload`). `paths` are host
   * file paths the gateway already mapped from the Skill's sandbox paths via
   * `resolveSharedAssetPaths`; the provider whitelists them against its `allowedUploadDirs`
   * and calls Playwright `locator.setInputFiles`. Optional so fakes/older providers still
   * compile; the gateway reports a clear "不支持" error when it is absent.
   */
  setInputFiles?(
    sessionId: string,
    target: { ref?: string; selector?: string },
    paths: string[],
  ): Promise<BrowserActionResult>;
  tabs(sessionId: string): Promise<BrowserTabInfo[]>;
  switchTab(sessionId: string, tabId: string): Promise<BrowserActionResult>;
  /**
   * Record the resolved associated-domain trust-cookie allowlist for a live session (Issue #57
   * M3 final wiring): a session's first `goto` can be the first time its target site is known.
   */
  setTrustCookieDomains?(sessionId: string, domains: readonly string[]): void;
  screenshot(sessionId: string, options?: BrowserScreenshotOptions): Promise<BrowserScreenshotResult>;
  clickAt?(sessionId: string, x: number, y: number): Promise<BrowserActionResult>;
  describePoint?(
    sessionId: string,
    x: number,
    y: number,
  ): Promise<BrowserTargetDescription>;
  describeTarget(
    sessionId: string,
    target: { ref?: string; selector?: string },
  ): Promise<BrowserTargetDescription>;
  currentUrl(sessionId: string): Promise<string>;
  /** One deterministic dismiss attempt for a detected login modal (Issue #25 Cap2). */
  dismissAuthWall(sessionId: string): Promise<boolean>;
  /**
   * Issue #111 L2: the same dismiss attempt with its full result (same-layer verification, click
   * mode, outcome, reason) so the gateway records desensitised evidence. Optional so fakes fall
   * back to the boolean `dismissAuthWall`.
   */
  dismissAuthWallDetailed?(
    sessionId: string,
    options?: { allowObstruction?: boolean },
  ): Promise<AuthWallDismissResult>;
  /**
   * Lightweight auth-wall verdict for the live page (Issue #57 M5 recheck). Same detector a full
   * snapshot attaches (main frame + cross-origin iframe fallback) without building the snapshot.
   * Optional so fakes/older providers fall back to the snapshot path.
   */
  detectAuthWallForSession?(sessionId: string): Promise<SelfhostBrowserSnapshot['authWall'] | null>;
  /** Issue #112 P0-1: no-auth obstruction/promo overlay probe for L3a→L2 clearing. */
  detectObstructionOverlayForSession?(
    sessionId: string,
  ): Promise<SelfhostBrowserSnapshot['authWall'] | null>;
  /**
   * Issue #112 L3b: masked viewport JPEG for visual adjudication (never persisted to disk).
   * Optional so fakes/older providers degrade to rules-only without throwing.
   */
  screenshotForAdjudication?(
    sessionId: string,
  ): Promise<{ base64: string; mimeType: string }>;
  /** Record user activity so the provider does not reap an attended session (touch). */
  noteUserActivity?(sessionId: string): void;
  /**
   * Apply a serialized storage state before a first navigation. `preserveRootContext` is
   * always passed by the gateway: a local persistent (launchPersistentContext) session must be
   * hydrated in place instead of recreating/closing its root context (Issue #183 R2 03; the
   * provider side must honor this flag / `record.localCleanup` in Wave 3B).
   */
  injectState(
    sessionId: string,
    state: SerializedBrowserState,
    options?: { targetUrl?: string; preserveRootContext?: boolean },
  ): Promise<void>;
  snapshot(
    sessionId: string,
    options?: { includeScreenshot?: boolean; mode?: 'text' | 'structured' },
  ): Promise<SelfhostBrowserSnapshot>;
}

const TOOL_DEFINITIONS = [
  {
    name: 'browser_goto',
    description:
      'Navigate the sandboxed browser to a URL. Public sites are open by default; non-http(s) schemes, cloud metadata endpoints, private/loopback hosts without an operator grant, and host infrastructure ports are hard-blocked.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL to open.' },
        waitUntil: {
          type: 'string',
          enum: ['load', 'domcontentloaded', 'networkidle', 'commit'],
          description: 'When the navigation resolves: load (default), domcontentloaded, networkidle or commit.',
        },
        timeoutMs: { type: 'number', description: 'Optional navigation timeout in milliseconds.' },
      },
      required: ['url'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
  },
  {
    name: 'browser_snapshot',
    description:
      "Return the current page URL, title, readable visible text, interactive element refs, tabs, visible iframe content and (with mode:'structured') structured cards for list pages. Refs are temporary to this snapshot generation: call browser_snapshot again after navigation or page changes. mode:'structured' adds cards (title/text/href/metrics/labels/groupBy); metric labels come only from page-provided semantics (aria-label/aria-labelledby/title/svg-title) and unlabeled numbers are reported honestly as label:null.",
    inputSchema: {
      type: 'object',
      properties: {
        includeScreenshot: {
          type: 'boolean',
          description: 'Include a compressed JPEG screenshot as an image block.',
        },
        mode: {
          type: 'string',
          enum: ['text', 'structured'],
          description:
            "'text' (default) returns page text and refs; 'structured' also returns cards for list pages and a bounded semantic outline.",
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
  },
  {
    name: 'browser_click',
    description:
      'Click an element by the ref from the most recent browser_snapshot, or a CSS selector. A stale ref fails fast with a Chinese diagnosis; reports a newly opened tab when one appears. High-risk write targets pause for operator confirmation.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from the most recent browser_snapshot.' },
        selector: {
          type: 'string',
          description: 'CSS or Playwright selector when no snapshot ref is available.',
        },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
      idempotentHint: false,
    },
  },
  {
    name: 'browser_click_at',
    description:
      'Vision-only controlled click at a normalized viewport coordinate: x and y are 0..1 relative to the current viewport screenshot (0,0 top-left; basis is the screenshot viewport, not the page). Use only for targets with no DOM semantics (canvas/image hotspots); prefer browser_click with a snapshot ref. Not available to text-only models.',
    inputSchema: {
      type: 'object',
      properties: {
        x: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          description: 'Normalized horizontal position 0..1 from the left edge of the viewport.',
        },
        y: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          description: 'Normalized vertical position 0..1 from the top edge of the viewport.',
        },
      },
      required: ['x', 'y'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
      idempotentHint: false,
    },
  },
  {
    name: 'browser_fill',
    description:
      'Fill an input/text field by ref or CSS selector, optionally pressing Enter (which may submit and trigger sensitive-action confirmation).',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from the most recent browser_snapshot.' },
        selector: { type: 'string', description: 'CSS selector when no snapshot ref is available.' },
        value: { type: 'string', description: 'Text to type into the field.' },
        clear: { type: 'boolean', description: 'Clear the existing value before typing (default true).' },
        pressEnter: { type: 'boolean', description: 'Press Enter after filling the field.' },
      },
      required: ['value'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
      idempotentHint: false,
    },
  },
  {
    name: 'browser_file_upload',
    description:
      'Set the files of a file <input> element (by ref from the most recent browser_snapshot or a CSS selector) using shared assets already mounted in the sandbox workspace. Paths must be inside the sandbox workspace (/workspace/...); host paths and path traversal are rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from the most recent browser_snapshot.' },
        selector: {
          type: 'string',
          description: 'CSS selector of the file input when no snapshot ref is available.',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Absolute sandbox-workspace paths of the files to upload, e.g. /workspace/input/shared/Logo.png.',
        },
      },
      required: ['paths'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
      idempotentHint: false,
    },
  },
  {
    name: 'browser_extract',
    description:
      "Extract readable text, links, tables or structured cards from the page or a selector. mode:'text'/'markdown' return readable text; 'links' returns JSON [{text,href}]; 'table_json' returns nested table arrays; 'cards' returns JSON cards with title/text/href/metrics/labels/groupBy (labels only from page-provided semantics; unlabeled numbers have label:null). maxChars defaults to 16000 and truncates the head with truncated:true. A 'cards' selector must resolve to a light-DOM scope; an element inside an open shadow root is not supported.",
    inputSchema: {
      type: 'object',
      properties: {
        selector: {
          type: 'string',
          description:
            'Optional CSS or Playwright selector (supports :has-text() and text= syntax) scoping the extraction (defaults to the whole page).',
        },
        mode: {
          type: 'string',
          enum: ['text', 'markdown', 'links', 'table_json', 'cards'],
          description:
            "'text' (default), 'markdown', 'links', 'table_json' or 'cards' (site-agnostic list/card items with metrics).",
        },
        maxChars: {
          type: 'number',
          description: 'Maximum characters returned (default 16000); content is cut from the head and truncated:true is set.',
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
  },
  {
    name: 'browser_scroll',
    description:
      'Scroll the page or a scrollable element down/up/to top/to bottom; bottom supports infinite lists via maxScrolls. Returns scroll geometry plus contentChanged/visibleSummary progress signals.',
    inputSchema: {
      type: 'object',
      properties: {
        direction: {
          type: 'string',
          enum: ['down', 'up', 'top', 'bottom'],
          description: 'Scroll direction or edge target.',
        },
        amount: { type: 'number', description: 'Pixels to scroll for down/up (default one viewport).' },
        selector: {
          type: 'string',
          description: 'Optional CSS selector of a scrollable container; defaults to the window.',
        },
        maxScrolls: {
          type: 'number',
          description: 'For direction bottom: how many successive scrolls to try for infinite lists.',
        },
      },
      required: ['direction'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
  },
  {
    name: 'browser_press_key',
    description:
      'Press a keyboard key (Enter, Escape, Tab, ArrowDown, PageDown, …), optionally with modifiers.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key name, e.g. Enter, Escape, Tab, ArrowDown.' },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: ['Control', 'Shift', 'Alt', 'Meta'] },
          description: 'Modifier keys held while pressing the key.',
        },
      },
      required: ['key'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
      idempotentHint: false,
    },
  },
  {
    name: 'browser_wait',
    description:
      "Wait for an element, a text string, network idle, or a fixed timeout. mode 'selector'/'text' uses value; 'timeout' uses timeoutMs.",
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['selector', 'text', 'networkidle', 'timeout'],
          description: 'What to wait for.',
        },
        value: {
          type: 'string',
          description: 'CSS selector (mode selector) or text substring (mode text).',
        },
        timeoutMs: { type: 'number', description: 'Maximum wait in milliseconds.' },
      },
      required: ['mode'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
  },
  {
    name: 'browser_back',
    description: 'Navigate back in the browser history.',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
  },
  {
    name: 'browser_forward',
    description: 'Navigate forward in the browser history.',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
  },
  {
    name: 'browser_hover',
    description: 'Hover over an element by ref or CSS selector (for hover menus).',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from the most recent browser_snapshot.' },
        selector: { type: 'string', description: 'CSS selector when no snapshot ref is available.' },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
  },
  {
    name: 'browser_select',
    description: 'Select one or more options in a native <select> element.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from the most recent browser_snapshot.' },
        selector: { type: 'string', description: 'CSS selector when no snapshot ref is available.' },
        values: {
          type: 'array',
          items: { type: 'string' },
          description: 'Option values or labels to select.',
        },
      },
      required: ['values'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
      idempotentHint: false,
    },
  },
  {
    name: 'browser_tabs',
    description: 'List every open tab with its tabId, URL, title and which one is active.',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
  },
  {
    name: 'browser_switch_tab',
    description: 'Switch the active tab to the given tabId from browser_tabs.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab id returned by browser_tabs.' },
      },
      required: ['tabId'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
  },
  {
    name: 'browser_screenshot',
    description:
      'Capture a compressed JPEG screenshot of the current page and return it as an image block with metadata. Text-only models can still request it; annotate (Set-of-Marks) is skipped when vision is unavailable.',
    inputSchema: {
      type: 'object',
      properties: {
        fullPage: { type: 'boolean', description: 'Capture the whole scrollable page instead of the viewport.' },
        scale: { type: 'number', description: 'Optional device scale factor for the capture.' },
        annotate: {
          type: 'boolean',
          description:
            'Overlay Set-of-Marks [eN] labels whose refs match the most recent browser_snapshot (vision-capable models only; ignored for text-only models).',
        },
        clip: {
          type: 'object',
          description: 'Optional CSS-pixel clip rectangle.',
          properties: {
            x: { type: 'number', description: 'Clip left in CSS pixels.' },
            y: { type: 'number', description: 'Clip top in CSS pixels.' },
            width: { type: 'number', description: 'Clip width in CSS pixels.' },
            height: { type: 'number', description: 'Clip height in CSS pixels.' },
          },
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: true,
    },
  },
  {
    name: 'request_human_login',
    description:
      'Ask the operator to complete a login / 2FA / CAPTCHA / QR / slider via the interactive Live View, then resume or suspend. Use whenever a login wall or verification blocks progress; do not loop closing overlays or switching links.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Why a human login or verification is needed.' },
        currentUrl: { type: 'string', description: 'Optional current page URL shown with the checkpoint.' },
        hint: { type: 'string', description: 'Optional instruction shown to the operator.' },
      },
      required: ['reason'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
  },
  {
    name: 'request_sensitive_action',
    description:
      'Ask the operator to confirm an irreversible high-risk web action (publish/post/pay/delete/change password) before performing it.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Why this action is high-risk.' },
        action: { type: 'string', description: 'The concrete action to confirm, e.g. 点击「发布」.' },
        target: { type: 'string', description: 'Optional target site or page description.' },
      },
      required: ['reason', 'action'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: false,
    },
  },
] as const;

/** Strip the few credential shapes a page or an error string could echo back. */
function redact(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[redacted]')
    .replace(/(Cookie:\s*)[^\n]+/gi, '$1[redacted]')
    .replace(/(slpx\.)[A-Za-z0-9._-]+/gi, '$1[redacted]')
    // A CDP websocket endpoint (with or without a devtools token) must never reach the log.
    .replace(/(wss?:\/\/)[^\s"'<>]*\/devtools\/[^\s"'<>]*/gi, '$1[redacted]')
    // A base64 screenshot echoed inside a reason/error string.
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, 'data:image/[redacted]')
    .replace(/("?(?:password|secret|token|api[_-]?key|authorization)"?\s*[:=]\s*")[^"]*(")/gi, '$1[redacted]$2');
}

/** Keys whose value is an opaque binary payload, not text to scrub. */
const OPAQUE_BINARY_KEYS = new Set(['screenshotBase64']);

/**
 * Redact every text field of a tool result, recursively.
 *
 * The gateway's whole reason to exist is that a Skill sandbox must never see credential
 * material. `redact()` used to run only when a tool returned a bare string, and every real
 * tool returns an object — so it never ran at all, and page text carrying `Bearer …`,
 * `Cookie: …` or a `"token":"…"` field went straight through. Recursing is what makes the
 * guarantee hold for the shapes the tools actually return.
 */
function redactResultValue(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactResultValue);
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = OPAQUE_BINARY_KEYS.has(key) ? entry : redactResultValue(entry);
    }
    return out;
  }
  return value;
}

/**
 * Apply the run's registered secret scrub to a tool result (Issue #47 §3 full-chain scrub).
 * Binary image payloads (`data` / `screenshotBase64`) are left untouched so a short secret
 * can never corrupt a base64 image.
 */
function scrubToolResultValue(value: unknown, runId: string): unknown {
  if (typeof value === 'string') return scrubRunText(runId, value);
  if (Array.isArray(value)) return value.map((entry) => scrubToolResultValue(entry, runId));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] =
        OPAQUE_BINARY_KEYS.has(key) || key === 'data'
          ? entry
          : scrubToolResultValue(entry, runId);
    }
    return out;
  }
  return value;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Whether a path is a readable sandbox-workspace path for `browser_file_upload` (Issue #33).
 *
 * Only `/workspace/...` is accepted; an absolute host path or any `..` traversal (after
 * either slash) is refused so the tool cannot be turned into an arbitrary host-file read.
 */
function isSafeSandboxFilePath(path: string): boolean {
  if (!path.startsWith('/workspace/')) return false;
  if (path.includes('\0') || path.includes('\\')) return false;
  return !path.split('/').includes('..');
}

/** The semantic tools whose calls are surfaced in the operator's execution log. */
const BROWSER_TOOL_NAMES = new Set([
  'browser_goto',
  'browser_snapshot',
  'browser_click',
  'browser_click_at',
  'browser_fill',
  'browser_file_upload',
  'browser_extract',
  'request_human_login',
  'browser_scroll',
  'browser_press_key',
  'browser_wait',
  'browser_back',
  'browser_forward',
  'browser_hover',
  'browser_select',
  'browser_tabs',
  'browser_switch_tab',
  'browser_screenshot',
  'request_sensitive_action',
]);

/**
 * The navigation tools whose completion moves the browser to a (possibly) new URL.
 *
 * When one of these finishes, its result carries the landed `url`; emitting it on the `end`
 * event lets the Live Watch top bar track the real page instead of freezing on `about:blank`.
 */
const NAV_URL_TOOLS = new Set([
  'browser_goto',
  'browser_back',
  'browser_forward',
  'browser_switch_tab',
  'browser_click',
  'browser_click_at',
]);

/**
 * A redacted, Chinese, single-line summary of a browser tool call.
 *
 * Deliberately coarse: a goto exposes only host+path (the query/hash can carry a token), a
 * click/fill exposes the ref/selector (never a filled value), an extract its mode, and a
 * login request its reason. The prefix is Chinese so the operator's timeline never reads a
 * raw `ref:` / `selector:` / `mode:` engineering prefix.
 */
function toolEventDetail(name: string, args: Record<string, unknown>): string {
  const clean = (value: string): string => redact(value).replace(/\s+/gu, ' ').trim();
  switch (name) {
    case 'browser_goto': {
      const url = asString(args.url);
      if (url === undefined) return '';
      try {
        const parsed = new URL(url);
        return clean(`打开 ${parsed.host}${parsed.pathname}`);
      } catch {
        // `new URL` can reject a malformed value; strip `?query`/`#hash` before it reaches
        // the log so a token smuggled in the query string cannot leak.
        const stripped = url.split(/[?#]/u)[0] ?? url;
        return clean(`打开 ${stripped}`);
      }
    }
    case 'browser_snapshot':
      return '读取页面快照';
    case 'browser_click':
      // Never echo the raw CSS selector / internal ref into the operator-facing detail (P1 #5).
      return '点击页面元素';
    case 'browser_click_at':
      // Coordinates stay on the control-plane pointer event only; not even the log repeats them.
      return '按画面坐标点击';
    case 'browser_fill':
      return '填写页面输入框';
    case 'browser_file_upload':
      // Never echo the actual file paths into the operator log; the count is enough.
      return '上传文件到页面';
    case 'browser_extract': {
      const mode = asString(args.mode);
      const labels: Record<string, string> = {
        text: '提取网页文本',
        markdown: '提取网页内容',
        links: '提取页面链接',
        table_json: '提取表格数据',
        cards: '提取卡片列表',
      };
      return clean(mode === undefined ? '提取网页内容' : (labels[mode] ?? '提取网页内容'));
    }
    case 'browser_scroll': {
      const direction = asString(args.direction) ?? 'down';
      const labels: Record<string, string> = {
        down: '向下滚动页面',
        up: '向上滚动页面',
        top: '滚动到页面顶部',
        bottom: '滚动到页面底部',
      };
      return clean(labels[direction] ?? '滚动页面');
    }
    case 'browser_press_key': {
      const key = asString(args.key);
      return key === undefined ? '按下按键' : clean(`按下按键 ${key}`);
    }
    case 'browser_wait': {
      const mode = asString(args.mode);
      const labels: Record<string, string> = {
        selector: '等待页面元素出现',
        text: '等待页面出现指定文本',
        networkidle: '等待页面加载完成',
        timeout: '等待固定时长',
      };
      return clean(mode === undefined ? '等待页面' : (labels[mode] ?? '等待页面'));
    }
    case 'browser_back':
      return '后退到上一页';
    case 'browser_forward':
      return '前进到下一页';
    case 'browser_hover':
      return '悬停页面元素';
    case 'browser_select':
      return '选择下拉选项';
    case 'browser_tabs':
      return '查看标签页';
    case 'browser_switch_tab': {
      const tabId = asString(args.tabId);
      return tabId === undefined ? '切换标签页' : clean(`切换标签页 ${tabId}`);
    }
    case 'browser_screenshot':
      return '查看页面截图';
    case 'request_human_login': {
      const reason = asString(args.reason);
      return reason === undefined ? '' : clean(reason);
    }
    case 'request_sensitive_action': {
      const action = asString(args.action);
      return action === undefined ? '请求确认高危操作' : clean(`请求确认高危操作：${action}`);
    }
    default:
      return '';
  }
}

/** Classify a browser action failure into a stable reason + actionable next step (Issue #26). */
function classifyBrowserActionError(message: string): { reason: string; nextStep: string } {
  // P1-3: only genuine occlusion/pointer interception counts as `obscured`. Every provider
  // `actionError` ends with the generic suggestion "…或先关闭上层弹窗后再试", which is NOT
  // evidence of occlusion — matching plain `弹窗` turned every detached/timeout failure into
  // an on-first-failure obscured diagnosis and bypassed the >=2 repeated-failure gate.
  const obscured =
    /遮挡|遮罩|被上层弹窗|intercepts?\s+pointer\s+events|pointer\s+events|pointer-events|obscured/i.test(
      message,
    );
  const reason = /过期/u.test(message)
    ? 'stale_ref'
    : obscured
      ? 'obscured'
      : /未找到|不可交互|无法访问|坐标不可得|不可见|不可点击|不在可视区域/u.test(message)
        ? 'not_actionable'
        : 'action_failed';
  const nextStep =
    reason === 'obscured'
      ? '请先关闭上层弹窗/遮罩，或请求人工登录后重新获取页面快照。'
      : '请重新调用 browser_snapshot 获取最新元素引用（ref）后再重试。';
  return { reason, nextStep };
}

/** A redacted, single-line, bounded error summary for a failed tool call. */
function summariseToolError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  // Issue #26 P1-3: a quick-fail tool returns a structured JSON error object as its result
  // text. Surface only its human `message`, never the raw JSON (which can carry refs/selectors).
  let text = raw;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === 'object') {
      const message = (parsed as { message?: unknown }).message;
      if (typeof message === 'string' && message !== '') text = message;
    }
  } catch {
    // Not JSON: summarise the plain string as before.
  }
  const summary = redact(text).replace(/\s+/gu, ' ').trim().slice(0, 200);
  return summary === '' ? '浏览器工具调用失败' : summary;
}

/** The first text block of an MCP tool result, used to surface its `isError` reason. */
function resultText(result: Record<string, unknown>): string {
  const content = result['content'];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block !== null && typeof block === 'object') {
        const text = (block as { text?: unknown }).text;
        if (typeof text === 'string' && text !== '') return text;
      }
    }
  }
  return '';
}

/**
 * A truthful, operator-facing one-line summary of a `browser_scroll` result for the `end`
 * tool event: real displacement / unmoved / at-boundary, or the explicit Chinese reason for a
 * resolution miss. Falls back to `undefined` when the payload cannot be read so the caller
 * keeps the static action detail.
 */
function scrollEndDetailFromResultText(text: string, fallback: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object') return undefined;
  const r = parsed as Record<string, unknown>;
  const clip = (value: string): string => (value.length > 120 ? `${value.slice(0, 120)}…` : value);
  const status = typeof r.status === 'string' ? r.status : undefined;
  if (r.reason === 'target_detached' || r.reason === 'no_displacement') {
    return scrollStatusMessage('not_scrollable', {
      reason: r.reason, moved: r.moved === true, delta: typeof r.delta === 'number' ? r.delta : undefined,
    });
  }
  if (r.reason === 'detection_budget_exhausted' || r.reason === 'traversal_budget_exhausted') {
    return '探测已达上限，无法确认滚动目标，本次未滚动';
  }
  if (status !== undefined && status !== 'ok') {
    // Keep the operator-facing line free of the raw selector / candidate anchors / page text:
    // those stay in the model-facing `message` inside the tool result, never in the log.
    switch (status) {
      case 'selector_not_found':
        return '滚动选择器未命中，本次未滚动，请修正 selector';
      case 'ambiguous_scroll_containers': {
        const count = Array.isArray(r.candidates) ? r.candidates.length : 0;
        return `检测到多个可滚动容器（候选 ${String(count)} 个），本次未滚动，请用 selector 指定`;
      }
      case 'already_at_boundary':
        return '已到滚动边界，本次未滚动';
      default:
        return '目标不可滚动，本次未滚动';
    }
  }
  const moved = r.moved === true;
  if (moved) {
    const delta = typeof r.delta === 'number' ? Math.abs(Math.round(r.delta)) : undefined;
    const target = (r.target as { kind?: unknown } | undefined)?.kind;
    const targetText = target === 'window' ? '主窗口' : target === 'element' ? '内部容器' : '目标';
    return clip(`${fallback}（实际位移 ${delta === undefined ? '?' : String(delta)}px，目标${targetText}）`);
  }
  const atBottom = r.atBottom === true;
  const atTop = r.atTop === true;
  return clip(`实际未滚动${atBottom ? '（已到底部）' : atTop ? '（已在顶部）' : ''}`);
}

/**
 * The landed page URL carried by a navigation tool's result, or undefined.
 *
 * The semantic browser tools wrap a `BrowserActionResult` (`{ url, title, … }`) as the JSON
 * text of the MCP result's first block. Reading `.url` back out lets the `end` tool event
 * report where the browser actually landed — without a second CDP round-trip per call.
 */
function currentUrlFromToolResult(result: Record<string, unknown>): string | undefined {
  const text = resultText(result);
  if (text === '') return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed !== null && typeof parsed === 'object') {
      const url = (parsed as { url?: unknown }).url;
      if (typeof url === 'string' && url !== '') return url;
    }
  } catch {
    // Not a JSON result (an error string): no URL to report.
  }
  return undefined;
}

/**
 * The explicitly bound profile key, or undefined.
 *
 * `auto.<domain>` keys are implicit site-session hints produced by site matching: they must
 * never bind `handle.profileId`, seed the context or be echoed on a checkpoint (a login on
 * site B would otherwise overwrite `auto.<A>`). Only a step's explicit binding does that.
 */
export function explicitProfileKey(claims: BrowserMcpTokenClaims): string | undefined {
  if (claims.profileKey === undefined || claims.profileKey === '') return undefined;
  if (claims.profileBinding === 'implicit') return undefined;
  if (claims.profileKey.startsWith('auto.')) return undefined;
  // Issue #57 R9 P2: `device.*` is device-trust state owned by the proxy/anti-bot partition,
  // never a workflow account. A token carrying it means a hand-written/old draft bypassed the
  // graph-save gate; loading its cookies/localStorage would leak a managed trust state into an
  // automation session. Fail loudly instead of silently treating it as anonymous.
  if (claims.profileKey.startsWith('device.')) {
    throw new Error(
      `设备信任态由网络代理与反爬分区管理，不能绑定到工作流步骤（${claims.profileKey}）`,
    );
  }
  return claims.profileKey;
}

function domainFromUrl(url: string | undefined): string | undefined {
  if (url === undefined || url === '') return undefined;
  try {
    return registrableDomain(new URL(url).hostname) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a named account environment belongs to a target registrable domain (Issue #47 3A).
 * Legacy `auto.<domain>` rows are counted too (their profileKey names the site), matching the
 * Preflight rule: 2+ non-deleted accounts for one site require an explicit choice.
 */
function accountCoversDomain(account: BrowserAccountEnvironment, domain: string): boolean {
  const hosts: string[] = Array.isArray(account.domainBindings) ? [...account.domainBindings] : [];
  if (account.legacyAuto && account.profileKey.startsWith('auto.')) {
    hosts.push(account.profileKey.slice('auto.'.length));
  }
  for (const host of hosts) {
    if (typeof host !== 'string' || host.trim() === '') continue;
    if (registrableDomain(host) === domain) return true;
    if (account.legacyAuto && account.profileKey === `auto.${domain}`) return true;
  }
  return false;
}

/** Cap on the plain-env block injected into `initialize.instructions` (P1-5). */
const MAX_PLAIN_ENV_INSTRUCTIONS_CHARS = 4096;

/** Append the step's resolved plain variable manifest to the MCP server instructions (Issue #47 2A). */
function instructionsForClaims(plainEnv: Record<string, string> | undefined): string {
  if (plainEnv === undefined) return MCP_SERVER_INSTRUCTIONS;
  const keys = Object.keys(plainEnv).sort();
  if (keys.length === 0) return MCP_SERVER_INSTRUCTIONS;
  const lines: string[] = [];
  let used = 0;
  let truncated = false;
  for (const key of keys) {
    const line = `- ${key}=${plainEnv[key] ?? ''}`;
    if (used + line.length + 1 > MAX_PLAIN_ENV_INSTRUCTIONS_CHARS) {
      truncated = true;
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  const note = truncated ? '\n（普通环境变量过多，已按长度上限截断）' : '';
  return `${MCP_SERVER_INSTRUCTIONS}\n\n可用普通环境变量（当前步骤解析结果）：\n${lines.join('\n')}${note}`;
}

function outcomeMessage(outcome: BrowserInterruptionOutcome): string {
  switch (outcome) {
    case 'resumed':
      return '人工处理完成，浏览器会话已原位恢复。';
    case 'challenge_solved_trust':
      return '安全验证已完成，已记住设备信任态并继续运行。';
    case 'challenge_solved_once':
      return '安全验证已完成，仅本次继续，未保存设备信任态。';
    case 'stopped':
      return '人工接管已结束，该步骤已停止。';
    case 'suspended_for_later':
      return '人工处理已挂起，浏览器会话已释放，可稍后继续。';
    case 'aborted':
      return '操作员放弃了本次等待，浏览器会话已释放。';
    case 'allow_once':
      return '用户已允许本次访问本地地址。';
    case 'allow_remember':
      return '用户已允许并记住该本地地址。';
    case 'deny':
      return '用户拒绝了访问本地地址。';
    case 'approve':
      return '用户已确认执行该操作。';
    case 'cancel':
      return '用户取消了该操作。';
  }
}

/**
 * The resume notice a parked browser tool returns after an operator hand-back (Issue #23 WP4).
 *
 * The operator drove the page while the tool was parked, so any element refs the model had are
 * stale. Rather than silently run the next call against a dead ref, the first resumed call is
 * answered with this instruction to re-snapshot first.
 */
const OPERATOR_RESUME_NOTICE =
  '人工接管已结束，操作权已交回。因人工接管期间页面可能已变化，请先调用 browser_snapshot 重新读取页面元素引用（ref）后再继续操作，避免使用已失效的旧引用。';

/** Append the operator-resume notice to a computed tool result without dropping its content. */
function withOperatorResumeNote(result: Record<string, unknown>): Record<string, unknown> {
  const content = Array.isArray(result['content']) ? result['content'] : [];
  return {
    ...result,
    content: [...content, { type: 'text', text: OPERATOR_RESUME_NOTICE }],
  };
}

/**
 * Structured next-step guidance returned to the model whenever a browser tool fails or a
 * deterministic auth wall pauses the run (Issue #25 Cap2). It tells the model exactly what to
 * do next instead of letting it guess-close overlays or re-goto the same URL in a circle.
 */
const AUTH_WALL_NEXT_STEP =
  '页面元素可能已因等待人工处理而变化：请重新调用 browser_snapshot 获取最新的元素引用（ref）后再继续；若页面是登录遮罩/验证码/扫码/滑块，网关已请求人工登录，请勿继续尝试自动关闭或更换链接绕圈。';

const AUTH_WALL_KIND_ZH: Record<AuthWallKind, string> = {
  login_wall: '登录墙',
  login_modal: '登录浮层',
  captcha: '验证码/人机验证',
  qr: '扫码登录',
  slider: '滑动验证码',
};

function authWallReasonZh(kind: AuthWallKind): string {
  return `页面出现${AUTH_WALL_KIND_ZH[kind]}，需要人工登录或完成验证后继续`;
}

/**
 * Plain-Chinese failure reason for an automatic dismiss attempt (Issue #111 P1-2), keyed by the
 * gateway's internal reasonCode. Surfaced on the checkpoint `reason` / `hint` so the operator knows
 * why a close was skipped or did not stick.
 */
const AUTH_WALL_DISMISS_REASON_ZH: Record<string, string> = {
  unsafe_real_wall: '检测到真实登录墙，禁止自动关闭',
  already_attempted: '同一登录浮层本次会话已尝试关闭过，不再重复点击',
  reappeared: '登录浮层关闭后再次弹出，已停止自动关闭',
  capped: '本次会话自动关闭次数已达上限，已停止自动关闭',
  no_control: '未找到可安全点击的同层关闭控件',
  not_allowed: '安全门禁拒绝自动关闭',
  same_layer_failed: '关闭控件不在同一浮层（疑似嵌套推广条），拒绝点击',
  no_same_layer_control: '未找到同一浮层内可安全点击的关闭控件',
  click_failed: '自动关闭点击失败',
  snapshot_failed: '自动关闭后复核页面快照失败',
  settle_timeout: '自动关闭后轮询复核超时，登录浮层仍可能阻断页面',
  still_present: '自动关闭后遮挡浮层仍然存在',
  changed_kind: '自动关闭后页面变为其他拦截类型',
  covered: '遮挡比例仍超过安全阈值',
  hidden: '目标浮层当前不可见',
  multiple_candidates: '存在多个候选浮层，无法确定关闭目标',
  confidence_low: '判定置信度不足，拒绝自动关闭',
  unsupported: '该拦截类型暂不支持自动关闭',
  other: '自动关闭未生效',
};

function authWallDismissReasonZh(reasonCode: string | undefined): string | undefined {
  if (reasonCode === undefined || reasonCode === '') return undefined;
  return AUTH_WALL_DISMISS_REASON_ZH[reasonCode] ?? AUTH_WALL_DISMISS_REASON_ZH['other'];
}

function authWallHintZh(kind: AuthWallKind): string {
  const action =
    kind === 'qr'
      ? '请使用手机扫码并在手机上确认登录'
      : kind === 'slider'
        ? '请按住滑块拖到最右完成验证'
        : kind === 'captcha'
          ? '请按页面提示完成验证码/人机验证'
          : '请输入账号密码完成登录';
  return `检测到${AUTH_WALL_KIND_ZH[kind]}。${action}，完成后在实时画面点击“我已完成登录，继续运行”。`;
}

type VisionCapability = 'true' | 'false' | 'unknown';

function normalizeVisionCapability(value: unknown): VisionCapability {
  return value === 'true' || value === 'false' || value === 'unknown' ? value : 'unknown';
}

// Issue #57 M5 / R3 P1-7: the light human-pacing primitives (`paceClick`/`paceFill`/
// `paceScroll`/`humanizeTypeDelayMs`/`HUMANIZE_SHORT_INPUT_MAX` and their types) now live in
// `browser-provider.ts` and are imported/re-exported above, so the provider applies them to
// both `ref` and `selector` targets.

export function createBrowserMcpGateway(options: BrowserMcpGatewayOptions): BrowserMcpGateway {
  const provider = options.provider;
  let fallbackSupportsVision = normalizeVisionCapability(options.supportsVision);
  function effectiveSupportsVision(claims: BrowserMcpTokenClaims): VisionCapability {
    return normalizeVisionCapability(claims.supportsVision ?? fallbackSupportsVision);
  }
  const extras = provider as unknown as Partial<GatewayProviderExtras>;
  const gotoProvider = provider as unknown as {
    goto(
      sessionId: string,
      url: string,
      timeoutMs?: number,
      waitUntil?: BrowserWaitUntil,
    ): Promise<BrowserActionResult>;
  };
  const tokenKey = deriveSecret(options.signingSecret, TOKEN_PURPOSE);
  const tokenTtlSec = options.tokenTtlSec ?? 600;
  const crashFailThreshold = resolveBrowserCrashFailThreshold(options.crashFailThreshold);
  const captureStepShotTimeoutMs = Math.max(
    1,
    options.captureStepShotTimeoutMs ?? DEFAULT_CAPTURE_STEP_SHOT_TIMEOUT_MS,
  );
  /**
   * Race a best-effort capture against a short timeout. A crashed/hung renderer can leave
   * Playwright's screenshot promise pending forever; the capture must never block Stop.
   */
  async function withCaptureTimeout<T>(work: Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), captureStepShotTimeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  // A dismissed SPA login modal often runs a 150–300ms exit animation; re-snapshot only after a
  // short settle so an in-flight unmount is not mistaken for a still-blocked page (Issue #25 P1 #3).
  const AUTH_WALL_DISMISS_SETTLE_MS = 280;
  /** Issue #57 M5: min interval between post-action auth-wall DOM rechecks per page/URL. */
  const AUTH_WALL_RECHECK_THROTTLE_MS = 3000;

  const warnedTrustCookieDomains = new Set<string>();
  function rejectTrustCookieDomain(entry: unknown): void {
    const label = typeof entry === 'string' ? entry.slice(0, 80) : `<${typeof entry}>`;
    if (warnedTrustCookieDomains.has(label)) return;
    warnedTrustCookieDomains.add(label);
    console.warn(`[browser] 已忽略非法的 trustCookieDomains 条目：${label}`);
  }

  /**
   * Associated-domain trust-cookie allowlist for one target URL (Issue #57 M3 final wiring).
   *
   * Reads only the signed claims (`trustCookieDomainsByPattern`, plus the legacy flat list) and
   * keeps the entries whose rule pattern matches the target host. A caller's URL/tool arguments
   * cannot add a domain: they only select among the server-issued rule snapshot.
   */
  function trustCookieDomainsForUrl(
    claims: BrowserMcpTokenClaims,
    url: string | undefined,
  ): string[] {
    const domains: string[] = [];
    const add = (values: string[]): void => {
      for (const domain of values) if (!domains.includes(domain)) domains.push(domain);
    };
    add(sanitizeTrustCookieDomains(claims.trustCookieDomains, rejectTrustCookieDomain));
    const byPattern = claims.trustCookieDomainsByPattern;
    if (byPattern === undefined || byPattern === null || typeof byPattern !== 'object') {
      return domains;
    }
    let host = '';
    try {
      host = url === undefined || url === '' ? '' : new URL(url).hostname;
    } catch {
      host = '';
    }
    if (host === '') return domains;
    for (const [pattern, list] of Object.entries(byPattern)) {
      if (!matchesProxyDomainPattern(pattern, host)) continue;
      add(sanitizeTrustCookieDomains(list, rejectTrustCookieDomain));
    }
    return domains;
  }

  /**
   * Hand a live session's resolved trust-cookie allowlist to the provider once the target site
   * is known. A session can be created before its first navigation (no profile start URL), so
   * the first `goto` is where that site becomes observable — the same seam that lazily injects
   * the site session.
   */
  function applyTrustCookieDomainsForUrl(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
    url: string,
  ): void {
    const domains = trustCookieDomainsForUrl(claims, url);
    const applied = session.trustCookieDomainsApplied ?? [];
    if (domains.length === applied.length && domains.every((domain, i) => domain === applied[i])) {
      return;
    }
    const setter = extras.setTrustCookieDomains;
    if (typeof setter !== 'function') return;
    try {
      setter.call(provider, session.sessionId, domains);
      session.trustCookieDomainsApplied = domains;
    } catch {
      // Export-scope bookkeeping must never break the navigation it observes.
    }
  }

  /** True when the current host should use light human pacing (Issue #57 M5). */
  function pacingEnabledFor(session: GatewaySession, url: string | undefined): boolean {
    if (session.claims.humanizePacing === true) return true;
    const patterns = session.claims.pacingDomains;
    if (patterns === undefined || patterns.length === 0) return false;
    let host = '';
    try {
      host = url === undefined || url === '' ? '' : new URL(url).hostname.toLowerCase();
    } catch {
      host = '';
    }
    if (host === '') return false;
    return patterns.some((pattern) => {
      const cleaned = pattern.toLowerCase().trim();
      if (cleaned === '') return false;
      if (cleaned.startsWith('*.')) return matchesAllowedDomain(host, [cleaned]);
      return matchesAllowedDomain(host, [cleaned, `*.${cleaned}`]);
    });
  }

  /**
   * Post-action auth-wall recheck (Issue #57 M5): run after click/fill/press_key so a slider
   * that appears in response to an action is caught in seconds. Throttled to one DOM check
   * per 3s per page/URL so a burst of clicks does not pay a full snapshot each time.
   */
  async function recheckAuthWallAfterAction(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
  ): Promise<AuthWallFlow> {
    let url: string | undefined;
    try {
      url = await extras.currentUrl?.(session.sessionId);
    } catch {
      url = undefined;
    }
    const key = url ?? '';
    const now = Date.now();
    if (
      session.lastAuthWallCheckKey === key &&
      now - (session.lastAuthWallCheckAtMs ?? 0) < AUTH_WALL_RECHECK_THROTTLE_MS
    ) {
      return { kind: 'none' };
    }
    session.lastAuthWallCheckAtMs = now;
    session.lastAuthWallCheckKey = key;
    // Issue #57 M5: lightweight recheck — run the deterministic detector against the live page
    // instead of building a full snapshot (no element/ax/card collection). It is the same
    // detector the snapshot would have attached (main frame + cross-origin iframe fallback), so
    // captcha / slider / login-wall coverage is unchanged; only the redundant snapshot work goes.
    if (typeof extras.detectAuthWallForSession === 'function') {
      const detected = await extras.detectAuthWallForSession(session.sessionId).catch(() => null);
      // `resolveAuthWallFlow` only reads `url` + `authWall` here; a closable wall's
      // dismiss-and-recheck still takes a fresh snapshot internally.
      const lightweight = {
        url: url ?? '',
        ...(detected === null || detected === undefined ? {} : { authWall: detected }),
      } as unknown as SelfhostBrowserSnapshot;
      return resolveAuthWallFlow(session, claims, lightweight);
    }
    const snapshot = await snapshotForAuthWall(session);
    return resolveAuthWallFlow(session, claims, snapshot);
  }

  /** Device-trust TTL default (Issue #57 M5): 7 days; deployments may configure another. */
  const DEFAULT_DEVICE_TRUST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const deviceTrustTtlMs = options.deviceTrustTtlMs ?? DEFAULT_DEVICE_TRUST_TTL_MS;
  /** R3 P0-5: a `device.<domain>` row verified within this window counts as "just written". */
  const DEVICE_TRUST_RECENT_WRITE_MS = 5 * 60 * 1000;

  /**
   * Normal case device-trust export (Issue #57 M5 / R3 P0-5): on a NORMAL step teardown every
   * public-web session writes its site device trust to `device.<registrableDomain>` (never over
   * `profile.`/`auto.`), scoped to the site plus the rule's trust-cookie domains. The caller
   * decides whether the teardown qualifies (clean finish, not suppressed/already-persisted/abort);
   * failure only warns (and logs the key, never a value) so it never rolls back the finished step.
   */
  async function exportDeviceTrustOnRelease(session: GatewaySession): Promise<void> {
    const profileStore = options.profileStore;
    if (profileStore === undefined) return;
    let url: string | undefined;
    try {
      url = await extras.currentUrl?.(session.sessionId);
    } catch {
      url = undefined;
    }
    if (url === undefined || url === '') return;
    let domain: string | null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      domain = registrableDomain(parsed.hostname);
    } catch {
      return;
    }
    if (domain === null || domain === '') return;
    const profileKey = `device.${domain}`;
    const scopeDomains = [domain, `*.${domain}`];
    const trustCookieDomains = trustCookieDomainsForUrl(session.claims, url);
    // R3 P0-5: the operator path (trust-now) may have just written this exact domain; a
    // recent row means there is nothing to add (no duplicate write). A stale/absent row is
    // refreshed by the normal export.
    const existing =
      typeof profileStore.getProfile === 'function'
        ? await profileStore
            .getProfile(session.claims.workspaceId, session.claims.actorId, profileKey)
            .catch(() => null)
        : null;
    const lastVerifiedMs =
      existing?.lastVerifiedAt === undefined ? Number.NaN : Date.parse(existing.lastVerifiedAt);
    if (
      Number.isFinite(lastVerifiedMs) &&
      Date.now() - lastVerifiedMs <= DEVICE_TRUST_RECENT_WRITE_MS
    ) {
      return;
    }
    try {
      const upserted = await profileStore.upsertProfile({
        workspaceId: session.claims.workspaceId,
        ownerActorId: session.claims.actorId,
        profileKey,
        displayName: domain,
        startUrl: url,
        allowedDomains: scopeDomains,
      });
      const exportFn = provider.exportState as unknown as (
        id: string,
        options?: {
          allowedDomains?: readonly string[];
          trustCookieDomains?: readonly string[];
          targetUrl?: string;
        },
      ) => Promise<SerializedBrowserState>;
      const state = await exportFn.call(provider, session.sessionId, {
        allowedDomains: scopeDomains,
        ...(trustCookieDomains.length === 0 ? {} : { trustCookieDomains }),
        targetUrl: url,
      });
      await profileStore.saveEncryptedState({
        workspaceId: session.claims.workspaceId,
        ownerActorId: session.claims.actorId,
        profileKey,
        expectedVersion: upserted.stateVersion,
        state,
        expiresAt: new Date(Date.now() + deviceTrustTtlMs).toISOString(),
      });
    } catch (error) {
      console.warn(
        `[browser] device trust export on release skipped for ${profileKey}: ${
          error instanceof Error ? error.name : 'error'
        }`,
      );
    }
  }

  /**
   * R3 P0-5: decide whether a released session may write `device.<domain>`.
   * The operator declining to remember or an abort/failure teardown never exports; nor does a
   * release after the operator path already wrote the domain (trust-now). A clean finish of a
   * plain public-web session (e.g. `step_finished`) always exports.
   */
  function shouldExportDeviceTrustOnRelease(session: GatewaySession, reason: string): boolean {
    if (session.suppressDeviceTrustExport === true) return false;
    if (session.deviceTrustPersisted === true) return false;
    // Abnormal / abort / cleanup teardown never exports (matches run/node abort, stalled, stopped).
    if (/abort|cleanup|stalled|stopped|timeout|failed|cancel|operator/i.test(reason)) return false;
    return true;
  }

  const sessions = new Map<string, GatewaySession>();
  const liveToolIds = new Set<string>();
  const creating = new Map<string, Promise<GatewaySession>>();
  /** Cancels a create still queued for a concurrency slot when its job is released/aborted. */
  const creatingAborts = new Map<string, AbortController>();
  /**
   * Step-scoped plain env vars kept in control-plane memory (P1-5), keyed by the same
   * (workspace, run, node, item, attempt) identity as the session. Never serialized into the
   * token header — that would risk a 16KB header overflow and widen the exposure surface.
   *
   * The claims are stored next to the env map so `releaseJobSession` can match a job by its
   * per-item identity instead of re-parsing a composite string key (review P0-4).
   */
  const plainEnvByJob = new Map<string, { env: Record<string, string>; claims: BrowserMcpTokenClaims }>();
  /** Claims of sessions still being created, so a local-access pause during creation finds them. */
  const creatingClaims = new Map<string, BrowserMcpTokenClaims>();
  const pendingInterruptions = new Map<string, PendingInterruption>();
  /**
   * Issue #183 R2 06: human-pause fence independent of the session mutation lock. Registered
   * synchronously before a parked tool releases the mutation lock and kept until that original
   * continuation re-acquires the lock and validates its session identity + abort epoch. Any
   * ordinary AI browser tool arriving while a fence is active fails fast instead of calling the
   * provider or jumping ahead of the parked continuation.
   */
  const humanPauseFences = new Map<
    string,
    Map<symbol, { sessionId: string; kind: BrowserCheckpointKind | 'operator_takeover' }>
  >();
  /**
   * Issue #183 R2 02: bindings of sessions torn down by an OS-level browser disconnect, kept so
   * an explicit `markSessionReopened(sessionId)` can atomically re-bind the same session id.
   * Explicit releases/cleanup delete the entry so a reopen can never resurrect a released session.
   */
  interface RecoverableGatewayBinding {
    identity: string;
    sessionId: string;
    claims: BrowserMcpTokenClaims;
    mode: 'automation' | 'human_login';
    expiresAtMs?: number;
    pauseInfo: { pauseRequested: boolean; operatorWaitActive: boolean };
    runContext: { runId: string; nodeId: string; attempt: number; itemKey?: string };
  }
  const recoverableBindings = new Map<string, RecoverableGatewayBinding>();
  /**
   * Issue #183 R2 N5: monotonic per-identity transition generation bumped on every park, resume
   * and close. Async park steps re-check both the current GatewaySession object identity and
   * this generation after every await, discarding a late park that lost the race to a decision,
   * hand-back or close.
   */
  const sessionTransitionGenerations = new Map<string, number>();
  /** Per-session mutation lock (claim identity is 1:1 with a session; R1 06). */
  const sessionMutationStates = new Map<string, { locked: boolean; waiters: Array<() => void> }>();
  /**
   * The lock handle currently owned by the running tool of a session. A tool that parks in a
   * human checkpoint wait releases this handle for the duration of the wait (see
   * `parkOutsideSessionMutationLock`) and swaps in the re-acquired handle when it resumes.
   */
  const sessionMutationHandles = new Map<string, { release: () => void }>();
  /** Sessions terminated while an async path still references them; cleared when a new session reuses the id. */
  const closedSessionIds = new Set<string>();
  /** Monotonic per-identity abort epoch so a queued tool cannot outlive an aborted session (R1 07). */
  const sessionAbortEpochs = new Map<string, number>();
  /** Per-session approved sensitive actions (from request_sensitive_action). */
  const sensitiveApprovals = new Map<string, Array<{ action: string; keywords: string[] }>>();
  /** Per-session registrable domains already lazily injected. */
  const injectedDomains = new Map<string, Set<string>>();

  /**
   * Track consecutive crash-class tool failures for the live session.
   *
   * A non-crash outcome (success or ordinary tool error) resets the streak. On the threshold
   * the page is deterministically dead: release its session/container immediately so the next
   * call rebuilds a fresh one instead of spinning on a crashed renderer. Returns the threshold
   * when it tripped so the caller can fail this tool call fast.
   */
  async function noteCrashOutcome(
    claims: BrowserMcpTokenClaims,
    crashText: string | undefined,
    toolSucceeded: boolean,
  ): Promise<number | undefined> {
    const identity = claimIdentity(claims);
    const session = sessions.get(identity);
    if (session === undefined) return undefined;
    if (crashText === undefined) {
      session.consecutiveCrashErrors = 0;
      // A successful call proves the page is usable again; an ordinary tool error does not.
      if (toolSucceeded) session.pageCrashed = false;
      return undefined;
    }
    session.pageCrashed = true;
    session.consecutiveCrashErrors += 1;
    if (session.consecutiveCrashErrors < crashFailThreshold) return undefined;
    markSessionClosed(identity, session);
    sessions.delete(identity);
    recoverableBindings.delete(session.sessionId);
    options.clearAuthWallAdjudicatorSession?.(session.sessionId);
    plainEnvByJob.delete(identity);
    for (const [key, pending] of [...pendingInterruptions.entries()]) {
      if (pending.sessionId !== session.sessionId) continue;
      pendingInterruptions.delete(key);
      pending.resolve({
        outcome: 'suspended_for_later',
        message: '浏览器页面已崩溃，会话已释放，可重新开始浏览器会话。',
      });
    }
    sensitiveApprovals.delete(session.sessionId);
    injectedDomains.delete(session.sessionId);
    await provider.releaseSession(session.sessionId, 'browser_crashed_failed').catch(() => undefined);
    return crashFailThreshold;
  }

  /**
   * The item identity a checkpoint belongs to (Issue #52 stage B review P0-4).
   *
   * Spread into every checkpoint's `runId`/`nodeId`/`attempt` block so a decision taken from the
   * canvas names the item the pause belongs to, and an abort/release cannot hit a sibling item's
   * container.
   */
  function checkpointItemKey(claims: BrowserMcpTokenClaims): { itemKey?: string } {
    return claims.itemKey === undefined || claims.itemKey === ''
      ? {}
      : { itemKey: claims.itemKey };
  }

  /**
   * The (workspace, run, node, item, attempt) key a session and its in-flight creation are filed
   * under.
   *
   * The item dimension is part of the identity (Issue #52 stage B review P0-4): two items of one
   * node both run attempt 1, and without it they shared one session — and one container — so
   * their page navigation crossed over. Shared by `claimIdentity` and the local-access lookup so
   * the two can never disagree about the key shape (review 复审 #1).
   */
  function jobIdentityOf(parts: {
    workspaceId: string;
    runId: string;
    nodeId: string;
    itemKey?: string | null;
    attempt: number;
  }): string {
    return `${parts.workspaceId}\u0000${parts.runId}\u0000${parts.nodeId}\u0000${parts.itemKey ?? ''}\u0000${String(parts.attempt)}`;
  }

  function claimIdentity(claims: BrowserMcpTokenClaims): string {
    return jobIdentityOf(claims);
  }

  function signPayload(encoded: string): string {
    return hmacSha256Base64Url(tokenKey, encoded);
  }

  async function verifyToken(token: string): Promise<BrowserMcpTokenClaims | null> {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [prefix, encoded, signature] = parts;
    if (prefix !== TOKEN_PREFIX || encoded === undefined || signature === undefined) return null;
    if (!equalText(signPayload(encoded), signature)) return null;
    let claims: BrowserMcpTokenClaims;
    try {
      claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as BrowserMcpTokenClaims;
    } catch {
      return null;
    }
    if (claims.version !== 1) return null;
    if (!Array.isArray(claims.allowedDomains)) return null;
    if (typeof claims.expiresAtSec !== 'number' || !Number.isFinite(claims.expiresAtSec)) {
      return null;
    }
    if (options.isJobActive !== undefined) {
      // Issue #30 §1.1.3 / review P1-4: when an active-job authority is wired, every request
      // is checked against it — including inside the initial TTL window — so a finished,
      // failed or aborted job loses its token immediately. Fail closed on false/throw.
      let active = false;
      try {
        active = await options.isJobActive({
          runId: claims.runId,
          nodeId: claims.nodeId,
          attempt: claims.attempt,
          ...(claims.itemKey === undefined ? {} : { itemKey: claims.itemKey }),
        });
      } catch {
        active = false;
      }
      if (!active) return null;
      return claims;
    }
    // Pure-unit fallback when no active-job authority is injected: honour expiry + pause grace.
    const graceMs = Math.max(0, options.pausedGraceMs?.(claims) ?? 0);
    if (claims.expiresAtSec * 1000 + graceMs < Date.now()) return null;
    return claims;
  }

  async function ensureSession(claims: BrowserMcpTokenClaims): Promise<GatewaySession> {
    const identity = claimIdentity(claims);
    const existing = sessions.get(identity);
    if (existing !== undefined) {
      const handle = await provider.getSession(existing.sessionId);
      if (handle !== null) return existing;
      markSessionClosed(identity, existing);
      sessions.delete(identity);
      plainEnvByJob.delete(identity);
      options.clearAuthWallAdjudicatorSession?.(existing.sessionId);
    }
    const inFlight = creating.get(identity);
    if (inFlight !== undefined) return inFlight;

    const creation = (async (): Promise<GatewaySession> => {
      // Register the cancellation handle before any await (profile decrypt included), so a
      // release/abort that lands while the session is still being created cannot miss it.
      const abortController = new AbortController();
      creatingClaims.set(identity, claims);
      creatingAborts.set(identity, abortController);
      try {
      let initialUrl: string | undefined;
      let state: SerializedBrowserState | undefined;
      let profileId: string | undefined;
      let profileAllowedDomains: string[] | undefined;
      const boundProfileKey = explicitProfileKey(claims);
      if (boundProfileKey !== undefined && options.profileStore !== undefined) {
        // Deliberately *not* `.catch(() => null)`. A tampered ciphertext, a wrong key or a
        // mismatched AAD has to abort the session loudly; degrading to an empty login state
        // silently ran the step as an anonymous visitor and hid the corruption.
        const loaded = await options.profileStore.loadDecryptedState(
          claims.workspaceId,
          claims.actorId,
          boundProfileKey,
        );
        if (loaded !== null) {
          initialUrl = loaded.profile.startUrl;
          profileId = loaded.profile.id;
          profileAllowedDomains = loaded.profile.allowedDomains;
          if (loaded.state !== null) state = loaded.state;
        }
      }
      if (abortController.signal.aborted) {
        throw new Error('browser session creation aborted');
      }
      // The profile's start URL (when there is one) already names the session's target site, so
      // the rule's associated-domain allowlist can travel with `createSession` itself.
      const initialTrustCookieDomains = trustCookieDomainsForUrl(claims, initialUrl);
        const createSessionWithSignal = provider.createSession as (
          params: CreateBrowserSessionParams,
          options?: { signal?: AbortSignal },
        ) => Promise<BrowserSessionHandle>;
        const handle = await createSessionWithSignal.call(provider, {
          workspaceId: claims.workspaceId,
          ownerActorId: claims.actorId,
          mode: 'automation',
          // Issue #57 M3a: the frozen route travels with the token, so the session the gateway
          // creates is the one the step's policy described rather than a workspace-wide guess.
          ...(claims.egress === undefined
            ? {}
            : {
                egress: {
                  kind: claims.egress.kind,
                  ...(claims.egress.targetId === undefined
                    ? {}
                    : { targetId: claims.egress.targetId }),
                  ...(claims.egress.subjectKey === undefined
                    ? {}
                    : { subjectKey: claims.egress.subjectKey }),
                  ...(claims.egress.remoteDns === undefined
                    ? {}
                    : { remoteDns: claims.egress.remoteDns }),
                },
              }),
          ...(profileId === undefined ? {} : { profileId }),
          ...(state === undefined ? {} : { initialState: state }),
          // Defense in depth (Issue #30 §1.2.2): a profile-bound session is always filtered by
          // the profile's own allowlist, even when the step token no longer carries a scope.
          allowedDomains:
            claims.allowedDomains.length > 0
              ? claims.allowedDomains
              : (profileAllowedDomains ?? []),
          ...(initialTrustCookieDomains.length === 0
            ? {}
            : { trustCookieDomains: initialTrustCookieDomains }),
          ...(initialUrl === undefined ? {} : { initialUrl }),
          runContext: {
            runId: claims.runId,
            nodeId: claims.nodeId,
            attempt: claims.attempt,
            ...checkpointItemKey(claims),
          },
          // Metadata only (core still requires the fields); the provider no longer kills a
          // live session by wall-clock or idle timer (Issue #30 §1.1.1-F).
          maxDurationSec: 31_536_000,
          idleTimeoutSec: 31_536_000,
        }, { signal: abortController.signal });
        // The job may have been aborted/released while the container was being created: the
        // provider handle is not in the gateway's `sessions` map yet, so release it here or the
        // container and its concurrency slot would leak.
        if (abortController.signal.aborted) {
          await provider
            .releaseSession(handle.sessionId, 'job_released_during_creation')
            .catch(() => undefined);
          throw new Error('browser session creation aborted');
        }
        const parsedExpiresAtMs = Date.parse(handle.expiresAt);
        const session: GatewaySession = {
          sessionId: handle.sessionId,
          claims,
          mode: handle.mode,
          ...(Number.isFinite(parsedExpiresAtMs) ? { expiresAtMs: parsedExpiresAtMs } : {}),
          createdAtMs: Date.now(),
          pauseRequested: false,
          operatorWaitActive: false,
          pageVersion: 0,
          lastCaptures: new Map(),
          keyShots: [],
          consecutiveCrashErrors: 0,
          toolInFlightCount: 0,
          waitingToolCount: 0,
          ...(initialTrustCookieDomains.length === 0
            ? {}
            : { trustCookieDomainsApplied: initialTrustCookieDomains }),
        };
        sessions.set(identity, session);
        // A fresh session reuses the provider id space: it is no longer closed.
        closedSessionIds.delete(handle.sessionId);
        // Any recoverable binding of this identity is superseded by the new live session.
        deleteRecoverableBindingsForJob((bindingClaims) => claimIdentity(bindingClaims) === identity);
        // "即建即见" (Issue #23 WP3): announce the brand-new session so the canvas can open a
        // read-only Live Watch before any checkpoint appears. Best-effort: an observability
        // failure must never fail the step that just got its browser.
        let createdUrl: string | undefined;
        try {
          createdUrl = await extras.currentUrl?.(handle.sessionId);
        } catch {
          createdUrl = undefined;
        }
        try {
          await options.onSessionCreated?.({
            runId: claims.runId,
            nodeId: claims.nodeId,
            attempt: claims.attempt,
            ...checkpointItemKey(claims),
            browserSessionId: handle.sessionId,
            ...(createdUrl === undefined || createdUrl === '' ? {} : { currentUrl: createdUrl }),
          });
        } catch {
          // Observability must never break session creation.
        }
        return session;
      } finally {
        creatingClaims.delete(identity);
        creatingAborts.delete(identity);
      }
    })();

    creating.set(identity, creation);
    try {
      return await creation;
    } finally {
      creating.delete(identity);
    }
  }

  /**
   * Advance the page-state version (Issue #32). Called only after a call that may change
   * visible content / URL / scroll position, or after a human login / takeover resume.
   */
  function bumpPageVersion(session: GatewaySession): void {
    session.pageVersion += 1;
    session.lastCaptures.clear();
    session.pendingAuthWall = undefined;
    session.actionFailureKey = undefined;
    session.actionFailureCount = 0;
  }

  /** Short Chinese anti-duplicate hint; deliberately carries no sandbox path (unknown here). */
  function duplicateCaptureHint(toolName: string): string {
    return `[页面未变化] 与上次相同参数的 ${toolName} 结果完全一致，请直接复用前文已有数据推进下一步，不要重复提取。`;
  }

  /** Remember the capture hash for the current page version; true when it is a repeat. */
  function isDuplicateCapture(session: GatewaySession, key: string, hash: string): boolean {
    const versionedKey = `${String(session.pageVersion)}|${key}`;
    const previous = session.lastCaptures.get(versionedKey);
    if (previous === hash) return true;
    session.lastCaptures.set(versionedKey, hash);
    return false;
  }

  function toolResult(
    value: unknown,
    isError = false,
    images: BrowserImageBlock[] = [],
  ): Record<string, unknown> {
    const safe = redactResultValue(value);
    const content: BrowserToolContentBlock[] = [
      { type: 'text', text: typeof safe === 'string' ? safe : JSON.stringify(safe) },
      ...images,
    ];
    // Issue #25 Cap2: a failed browser tool leaves the model with stale refs or an unresolved
    // wall. Append the structured next step (re-snapshot / the wall was escalated) so it does
    // not blindly retry a dead ref or fight a login overlay on its own.
    if (isError) content.push({ type: 'text', text: AUTH_WALL_NEXT_STEP });
    return {
      content,
      ...(isError ? { isError: true } : {}),
    };
  }

  function findSessionBySessionId(sessionId: string): GatewaySession | undefined {
    for (const session of sessions.values()) {
      if (session.sessionId === sessionId) return session;
    }
    return undefined;
  }

  function sessionMutationState(identity: string): { locked: boolean; waiters: Array<() => void> } {
    let state = sessionMutationStates.get(identity);
    if (state === undefined) {
      state = { locked: false, waiters: [] };
      sessionMutationStates.set(identity, state);
    }
    return state;
  }

  function acquireSessionMutation(identity: string): Promise<{ release: () => void }> {
    const state = sessionMutationState(identity);
    return new Promise((resolve) => {
      const grant = (): void => {
        let released = false;
        resolve({
          release: () => {
            if (released) return;
            released = true;
            const next = state.waiters.shift();
            if (next !== undefined) next();
            else state.locked = false;
          },
        });
      };
      if (!state.locked) {
        state.locked = true;
        grant();
      } else {
        state.waiters.push(grant);
      }
    });
  }

  /** Serialize browser tool calls per session (identity is 1:1 with a GatewaySession). */
  async function withSessionMutationLock<T>(identity: string, fn: () => Promise<T>): Promise<T> {
    const handle = await acquireSessionMutation(identity);
    sessionMutationHandles.set(identity, handle);
    try {
      return await fn();
    } finally {
      if (sessionMutationHandles.get(identity) === handle) sessionMutationHandles.delete(identity);
      handle.release();
    }
  }

  /**
   * Run a human checkpoint wait without holding the per-session write lock. A parked tool is not
   * an executable write: other tool calls must be free to reach the single-flight diagnosis (and
   * fail fast) instead of queueing behind the pause and each creating a duplicate checkpoint
   * (Issue #183 regression: concurrent obscured clicks deadlocked for 45s). The lock is
   * re-acquired before the tool continues, so ordinary writes stay serialized.
   */
  async function parkOutsideSessionMutationLock<T>(
    identity: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const handle = sessionMutationHandles.get(identity);
    if (handle === undefined) return await fn();
    sessionMutationHandles.delete(identity);
    handle.release();
    try {
      return await fn();
    } finally {
      const reacquired = await acquireSessionMutation(identity);
      handle.release = reacquired.release;
      sessionMutationHandles.set(identity, handle);
    }
  }

  /** True once a session has been terminated/closed and no newer session reused its id. */
  function isSessionClosed(sessionId: string): boolean {
    if (closedSessionIds.has(sessionId)) return true;
    const session = findSessionBySessionId(sessionId);
    return session?.closed === true;
  }

  function transitionGenerationOf(identity: string): number {
    return sessionTransitionGenerations.get(identity) ?? 0;
  }

  function bumpTransitionGeneration(identity: string): number {
    const next = transitionGenerationOf(identity) + 1;
    sessionTransitionGenerations.set(identity, next);
    return next;
  }

  function registerHumanPauseFence(
    identity: string,
    sessionId: string,
    kind: BrowserCheckpointKind | 'operator_takeover',
  ): symbol {
    const token = Symbol(kind);
    let fences = humanPauseFences.get(identity);
    if (fences === undefined) {
      fences = new Map();
      humanPauseFences.set(identity, fences);
    }
    fences.set(token, { sessionId, kind });
    return token;
  }

  function releaseHumanPauseFence(identity: string, token: symbol): void {
    const fences = humanPauseFences.get(identity);
    if (fences === undefined) return;
    fences.delete(token);
    if (fences.size === 0) humanPauseFences.delete(identity);
  }

  function hasActiveHumanPauseFence(identity: string): boolean {
    const fences = humanPauseFences.get(identity);
    return fences !== undefined && fences.size > 0;
  }

  function clearHumanPauseFencesForSession(sessionId: string): void {
    for (const [identity, fences] of [...humanPauseFences.entries()]) {
      for (const [token, fence] of [...fences.entries()]) {
        if (fence.sessionId === sessionId) fences.delete(token);
      }
      if (fences.size === 0) humanPauseFences.delete(identity);
    }
  }

  /**
   * True when a parked continuation may still touch its original session: the exact
   * GatewaySession object (when it existed at wait start) is still current, the id is not
   * closed, and no replacement session took over the identity.
   */
  function isOriginalSessionCurrent(
    identity: string,
    original: GatewaySession | undefined,
    sessionId: string,
  ): boolean {
    if (isSessionClosed(sessionId)) return false;
    const current = sessions.get(identity);
    if (original !== undefined) return current === original && original.closed !== true;
    return current === undefined || (current.closed !== true && current.sessionId === sessionId);
  }

  function deleteRecoverableBindingsForJob(
    matches: (claims: BrowserMcpTokenClaims) => boolean,
  ): void {
    for (const [sessionId, binding] of [...recoverableBindings.entries()]) {
      if (matches(binding.claims)) recoverableBindings.delete(sessionId);
    }
  }

  /** Mark a terminated session closed and bump its identity abort epoch + transition generation. */
  function markSessionClosed(identity: string, session: GatewaySession): void {
    session.closed = true;
    closedSessionIds.add(session.sessionId);
    sessionAbortEpochs.set(identity, (sessionAbortEpochs.get(identity) ?? 0) + 1);
    bumpTransitionGeneration(identity);
    // Closing is terminal for any pending park on this session: queued tools are cancelled by
    // the abort epoch check and a future identity reuse must never see a stale fence.
    clearHumanPauseFencesForSession(session.sessionId);
  }

  /**
   * Issue #183 R2 02: atomically re-bind the original session id after an OS disconnect reopen.
   * Only a binding saved by the unexpected-close path can be restored; an explicit release or
   * cleanup removes it, so a reopen can never resurrect a released session or widen privileges.
   */
  function markSessionReopenedImpl(sessionId: string): void {
    const binding = recoverableBindings.get(sessionId);
    if (binding === undefined) return;
    recoverableBindings.delete(sessionId);
    // Expired provider sessions cannot be reopened; drop the binding instead of reviving it.
    if (binding.expiresAtMs !== undefined && binding.expiresAtMs <= Date.now()) return;
    const existing = sessions.get(binding.identity);
    if (existing !== undefined && existing.sessionId !== sessionId && existing.closed !== true) {
      // The identity already moved on to a different live session; never clobber it.
      return;
    }
    const restored: GatewaySession = {
      sessionId,
      claims: binding.claims,
      mode: binding.mode,
      ...(binding.expiresAtMs === undefined ? {} : { expiresAtMs: binding.expiresAtMs }),
      createdAtMs: Date.now(),
      pauseRequested: binding.pauseInfo.pauseRequested || binding.pauseInfo.operatorWaitActive,
      operatorWaitActive: false,
      pageVersion: 0,
      lastCaptures: new Map(),
      keyShots: [],
      consecutiveCrashErrors: 0,
      toolInFlightCount: 0,
      waitingToolCount: 0,
    };
    sessions.set(binding.identity, restored);
    closedSessionIds.delete(sessionId);
    // Reopen starts with fresh per-session approvals/domain marks (never amplified by recovery).
    sensitiveApprovals.delete(sessionId);
    injectedDomains.delete(sessionId);
    bumpTransitionGeneration(binding.identity);
  }

  /** Track a tool parked in a human wait so `hasToolInFlight` does not count it as executable. */
  function enterHumanWait(sessionId: string): () => void {
    const session = findSessionBySessionId(sessionId);
    if (session === undefined) return () => undefined;
    session.waitingToolCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      session.waitingToolCount = Math.max(0, session.waitingToolCount - 1);
    };
  }

  function findSessionForLocalAccess(
    request: LocalAccessRequest,
  ): { sessionId: string; claims: BrowserMcpTokenClaims } | undefined {
    const known = findSessionBySessionId(request.sessionId);
    if (known !== undefined) return known;
    const context = request.runContext;
    if (context === undefined) return undefined;
    // Exact 5-segment hit first (review 复审 #1): the previous 4-segment key stopped matching once
    // `claimIdentity` grew the item dimension, so a `local_network_access` prompt raised during
    // session creation was denied even though the claim was right there.
    const direct = creatingClaims.get(
      jobIdentityOf({
        workspaceId: request.workspaceId,
        runId: context.runId,
        nodeId: context.nodeId,
        itemKey: context.itemKey,
        attempt: context.attempt,
      }),
    );
    if (direct !== undefined) return { sessionId: request.sessionId, claims: direct };
    // A page created before its item claim named itself carries no `itemKey`. Accept a coarser
    // (workspace, run, node, attempt) match only when it is unambiguous; with several items
    // mid-creation, guessing would park this prompt on the wrong item, so deny instead.
    const candidates = [...creatingClaims.values()].filter(
      (claims) =>
        claims.workspaceId === request.workspaceId &&
        claims.runId === context.runId &&
        claims.nodeId === context.nodeId &&
        claims.attempt === context.attempt,
    );
    return candidates.length === 1
      ? { sessionId: request.sessionId, claims: candidates[0] as BrowserMcpTokenClaims }
      : undefined;
  }

  /**
   * The single human-pause channel.
   *
   * Publishes the checkpoint, parks the session as `awaiting_human_login` (which exempts it
   * from the idle reaper), waits for `resolveInterruption` or the timeout, restores `active`,
   * and — when the wait elapsed — releases the container and re-publishes the checkpoint as
   * `suspended` so a later resume can still pick it up.
   */
  /**
   * The single human-pause channel (Issue #30 §1.1.1-F: waits indefinitely).
   *
   * Publishes the checkpoint, parks the session as `awaiting_human_login`, waits until
   * `resolveInterruption` (or an aborted triggering navigation), then restores `active`.
   * There is deliberately no wall-clock timeout: the container is released when the job ends
   * or is aborted, not after a fixed human-wait window.
   */
  async function awaitInterruption(params: {
    session: { sessionId: string; claims: BrowserMcpTokenClaims };
    build: (checkpointId: string) => BrowserCheckpoint;
    /** Outcome used when the triggering navigation aborts the wait (signal). */
    abortOutcome: BrowserInterruptionOutcome;
    /** Aborted when the triggering navigation ended; cancels the wait without suspending. */
    signal?: AbortSignal;
    /** Candidate profile keys when this pause is an `account_selection` (Issue #47 3A). */
    candidateProfileKeys?: readonly string[];
  }): Promise<InterruptionResult> {
    const sessionId = params.session.sessionId;
    const checkpointId = randomUUID();
    const checkpoint = params.build(checkpointId);
    const key = `${sessionId}:${checkpointId}`;
    // R1 07: never register a wait on a session that is already closed/terminated.
    if (isSessionClosed(sessionId)) {
      return {
        outcome: params.abortOutcome,
        message: '浏览器会话已关闭，已取消本次等待。',
      };
    }
    const identity = claimIdentity(params.session.claims);
    const originalSession =
      sessions.get(identity) === params.session
        ? (params.session as GatewaySession)
        : undefined;
    const epochAtWaitStart = sessionAbortEpochs.get(identity) ?? 0;
    // R2 06: establish the identity-level human-pause fence synchronously before publishing or
    // releasing the mutation lock, so concurrent AI tools fail fast instead of sneaking in.
    const parkGeneration = bumpTransitionGeneration(identity);
    const fenceToken = registerHumanPauseFence(identity, sessionId, checkpoint.checkpointKind);
    try {
      const leaveWait = enterHumanWait(sessionId);
      let settled = false;
      let onAbort: (() => void) | undefined;
      let finish!: (value: InterruptionResult) => void;
      const resultPromise = new Promise<InterruptionResult>((resolve) => {
        finish = (value: InterruptionResult): void => {
          if (settled) return;
          settled = true;
          // A decision/hand-back advances the transition generation so any late park step that
          // was awaiting the provider/callback can detect it lost the race and must be discarded.
          bumpTransitionGeneration(identity);
          if (onAbort !== undefined) params.signal?.removeEventListener('abort', onAbort);
          pendingInterruptions.delete(key);
          leaveWait();
          resolve(value);
        };
        const notifyResolved = async (): Promise<void> => {
          if (checkpoint.checkpointKind === 'browser_login') return;
          try {
            await options.onCheckpointResolved?.(
              checkpointId,
              checkpoint.checkpointKind,
              params.abortOutcome,
            );
          } catch {
            // The pause is already answered; a notification failure must not fail the tool.
          }
        };
        onAbort = () => {
          if (settled) return;
          pendingInterruptions.delete(key);
          void (async () => {
            await notifyResolved();
            finish({
              outcome: params.abortOutcome,
              message: '导航已结束，已自动取消本次等待。',
            });
          })();
        };
        // R1 06: register the pending entry synchronously BEFORE publishing the checkpoint, so a
        // consumer reacting to the event already sees the wait and isInteractiveAllowed is true.
        pendingInterruptions.set(key, {
          kind: checkpoint.checkpointKind,
          checkpointId,
          sessionId,
          resolve: finish,
          ...(checkpoint.currentUrl === undefined ? {} : { currentUrl: checkpoint.currentUrl }),
          ...(params.candidateProfileKeys === undefined
            ? {}
            : { candidateProfileKeys: params.candidateProfileKeys }),
        });
        if (params.signal !== undefined) {
          if (params.signal.aborted) onAbort();
          else params.signal.addEventListener('abort', onAbort, { once: true });
        }
        // Post-registration closed check (session may have closed before this call).
        if (isSessionClosed(sessionId)) {
          finish({
            outcome: params.abortOutcome,
            message: '浏览器会话已关闭，已取消本次等待。',
          });
        }
      });
      const parkIsCurrent = (): boolean =>
        transitionGenerationOf(identity) === parkGeneration &&
        isOriginalSessionCurrent(identity, originalSession, sessionId);
      const discardStalePark = (): void => {
        if (!settled && !parkIsCurrent()) {
          finish({
            outcome: params.abortOutcome,
            message: '浏览器会话状态已变化，已取消本次等待。',
          });
        }
      };
      // Publish only after the wait is registered; a closed session never publishes.
      if (!settled && !isSessionClosed(sessionId)) {
        try {
          await options.onCheckpointWaiting?.(checkpoint);
        } catch {
          // Observability must never break the pause.
        }
        discardStalePark();
      }
      if (!settled && !isSessionClosed(sessionId)) {
        await provider.setSessionStatus(sessionId, 'awaiting_human_login').catch(() => undefined);
        discardStalePark();
      } else if (!settled && isSessionClosed(sessionId)) {
        finish({
          outcome: params.abortOutcome,
          message: '浏览器会话已关闭，已取消本次等待。',
        });
      }
      // The wait is a human pause, not a write: give up the session mutation lock while parked so
      // concurrent tool calls can reach the single-flight diagnosis and fail fast.
      const result = await parkOutsideSessionMutationLock(identity, () => resultPromise);
      // R2 06: the continuation is back under the write lock. Only touch the provider if the
      // original session object is still current and no abort epoch advanced while parked.
      const epochNow = sessionAbortEpochs.get(identity) ?? 0;
      const stillOriginal =
        epochNow === epochAtWaitStart &&
        isOriginalSessionCurrent(identity, originalSession, sessionId);
      if (stillOriginal) {
        await provider.setSessionStatus(sessionId, 'active').catch(() => undefined);
      }
      return result;
    } finally {
      releaseHumanPauseFence(identity, fenceToken);
    }
  }

  function hasPendingInterruptionForSession(sessionId: string): boolean {
    for (const entry of pendingInterruptions.values()) {
      if (entry.sessionId === sessionId) return true;
    }
    return false;
  }

  function pendingLoginEntries(sessionId: string): PendingInterruption[] {
    return [...pendingInterruptions.values()].filter(
      (entry) => entry.sessionId === sessionId && entry.kind === 'browser_login',
    );
  }

  function matchPendingLoginImpl(
    sessionId: string,
    requestedCheckpointId?: string,
  ): PendingLoginMatch {
    const pending = pendingLoginEntries(sessionId);
    if (requestedCheckpointId !== undefined && requestedCheckpointId !== '') {
      const matched = pending.find((entry) => entry.checkpointId === requestedCheckpointId);
      if (matched !== undefined) return { status: 'matched', checkpointId: matched.checkpointId };
      return {
        status: 'mismatch',
        ...(pending.length === 1 ? { pendingCheckpointId: pending[0]!.checkpointId } : {}),
      };
    }
    if (pending.length === 0) return { status: 'none' };
    if (pending.length > 1) return { status: 'ambiguous', pendingCount: pending.length };
    return { status: 'matched', checkpointId: pending[0]!.checkpointId };
  }

  function resolvePendingLoginImpl(
    sessionId: string,
    options?: { checkpointId?: string; currentUrl?: string },
  ): ResolvePendingLoginResult {
    const match = matchPendingLoginImpl(sessionId, options?.checkpointId);
    if (match.status !== 'matched') return match;
    const resolved = resolveInterruptionImpl(sessionId, match.checkpointId, 'resumed', {
      ...(options?.currentUrl === undefined ? {} : { currentUrl: options.currentUrl }),
    });
    if (!resolved) return { status: 'none' };
    return { status: 'resumed', checkpointId: match.checkpointId };
  }

  function resolveInterruptionImpl(
    sessionId: string,
    checkpointIdOrKind: string | undefined,
    outcome: BrowserInterruptionOutcome,
    extra?: { currentUrl?: string; hint?: string; selectedProfileKey?: string },
  ): boolean {
    let found: PendingInterruption | undefined;
    if (checkpointIdOrKind === undefined || checkpointIdOrKind === '') {
      found = [...pendingInterruptions.values()].find((entry) => entry.sessionId === sessionId);
    } else {
      const byKey = pendingInterruptions.get(`${sessionId}:${checkpointIdOrKind}`);
      if (byKey !== undefined) found = byKey;
      else {
        found = [...pendingInterruptions.values()].find(
          (entry) => entry.sessionId === sessionId && entry.kind === checkpointIdOrKind,
        );
      }
    }
    if (found === undefined) {
      // A takeover can be flagged before any browser tool reaches a boundary, so no wait is
      // parked yet. A hand-back/stop decision must still clear the flag, or the next browser
      // tool would park on a takeover the operator already ended.
      if (outcome === 'resumed' || outcome === 'stopped') {
        const session = findSessionBySessionId(sessionId);
        if (session !== undefined) {
          session.pauseRequested = false;
          session.operatorWaitActive = false;
          bumpTransitionGeneration(claimIdentity(session.claims));
        }
      }
      return false;
    }
    pendingInterruptions.delete(`${found.sessionId}:${found.checkpointId}`);
    const resolvedUrl = extra?.currentUrl ?? found.currentUrl;
    const hint = extra?.hint;
    const baseMessage = outcomeMessage(outcome);
    const candidateKeys = found.candidateProfileKeys ?? [];
    const hintedKey = hint === undefined ? undefined : hint.trim();
    const selectedProfileKey =
      extra?.selectedProfileKey !== undefined &&
      (candidateKeys.length === 0 || candidateKeys.includes(extra.selectedProfileKey))
        ? extra.selectedProfileKey
        : hintedKey !== undefined && candidateKeys.includes(hintedKey)
          ? hintedKey
          : undefined;
    found.resolve({
      outcome,
      ...(resolvedUrl === undefined ? {} : { currentUrl: resolvedUrl }),
      ...(selectedProfileKey === undefined ? {} : { selectedProfileKey }),
      message:
        hint === undefined || hint.trim() === ''
          ? baseMessage
          : `${baseMessage}操作员补充说明：${hint.trim()}`,
    });
    return true;
  }

  /**
   * The gateway-side gate of the operator takeover double lock (Issue #23 WP4, 裁定 1).
   *
   * The control plane also queues a `pause` on the step-internal channel (the harness-side
   * gate); whichever the step reaches first freezes it. Here the browser tool boundary parks
   * the tool call on an `operator_takeover` wait until the operator hands back or stops.
   * Issue #30 §1.1.1-F: no 30-minute idle auto-stop — the wait is steady until an operator
   * decision or the job ends/aborts.
   */
  async function awaitOperatorTakeover(session: GatewaySession): Promise<'resumed' | 'stopped'> {
    // A concurrent parker joins the already-active wait instead of returning null and proceeding
    // to mutate the page while the operator is using it (Issue #183 R1 06).
    if (session.operatorWaitActive === true) {
      return session.operatorWaitPromise ?? 'stopped';
    }
    // R1 07: a closed session never parks on a wait.
    if (session.closed === true || isSessionClosed(session.sessionId)) {
      return 'stopped';
    }
    const claims = session.claims;
    const identity = claimIdentity(claims);
    const checkpointId = randomUUID();
    const parkGeneration = bumpTransitionGeneration(identity);
    const fenceToken = registerHumanPauseFence(identity, session.sessionId, 'operator_takeover');
    try {
      session.operatorWaitActive = true;
      session.pauseRequested = true;
      const key = `${session.sessionId}:${checkpointId}`;
      const leaveWait = enterHumanWait(session.sessionId);
      let settled = false;
      let resolveWait!: (outcome: 'resumed' | 'stopped') => void;
      const waitPromise = new Promise<'resumed' | 'stopped'>((resolve) => {
        resolveWait = resolve;
      });
      session.operatorWaitPromise = waitPromise;
      const finish = (outcome: 'resumed' | 'stopped'): void => {
        if (settled) return;
        settled = true;
        bumpTransitionGeneration(identity);
        pendingInterruptions.delete(key);
        session.operatorWaitActive = false;
        session.pauseRequested = false;
        if (session.operatorWaitPromise === waitPromise) session.operatorWaitPromise = undefined;
        leaveWait();
        if (isSessionClosed(session.sessionId)) {
          resolveWait(outcome);
          return;
        }
        void provider
          .setSessionStatus(session.sessionId, 'active')
          .catch(() => undefined)
          .finally(() => resolveWait(outcome));
      };
      const parkIsCurrent = (): boolean =>
        transitionGenerationOf(identity) === parkGeneration &&
        sessions.get(identity) === session &&
        session.closed !== true &&
        !isSessionClosed(session.sessionId);
      const discardStalePark = (): void => {
        if (!settled && !parkIsCurrent()) finish('stopped');
      };
      // Register the pending entry synchronously BEFORE publishing the waiting event (R1 06), so
      // the callback already sees isInteractiveAllowed === true and a resolve decision is not lost.
      pendingInterruptions.set(key, {
        kind: 'operator_takeover',
        checkpointId,
        sessionId: session.sessionId,
        resolve: (result) => finish(result.outcome === 'resumed' ? 'resumed' : 'stopped'),
      });
      let currentUrl: string | undefined;
      try {
        currentUrl = await extras.currentUrl?.(session.sessionId);
      } catch {
        currentUrl = undefined;
      }
      discardStalePark();
      const pendingEntry = pendingInterruptions.get(key);
      if (pendingEntry !== undefined && currentUrl !== undefined) {
        pendingEntry.currentUrl = currentUrl;
      }
      const siteDomain = domainFromUrl(currentUrl);
      const profileKey = explicitProfileKey(claims);
      const checkpoint: OperatorTakeoverCheckpoint = {
        checkpointKind: 'operator_takeover',
        checkpointId,
        browserSessionId: session.sessionId,
        runId: claims.runId,
        nodeId: claims.nodeId,
        attempt: claims.attempt,
        ...checkpointItemKey(claims),
        reason: '用户请求暂停并接管浏览器，等待人工操作完成',
        ...(profileKey === undefined ? {} : { profileKey }),
        ...(currentUrl === undefined || currentUrl === '' ? {} : { currentUrl }),
        ...(siteDomain === undefined ? {} : { siteDomain }),
      };
      if (!settled && !isSessionClosed(session.sessionId)) {
        try {
          await options.onOperatorTakeoverWaiting?.(checkpoint);
        } catch {
          // Observability must never break the pause.
        }
        discardStalePark();
        if (!settled && !isSessionClosed(session.sessionId)) {
          await provider
            .setSessionStatus(session.sessionId, 'awaiting_human_login')
            .catch(() => undefined);
          discardStalePark();
          // A decision taken while the awaiting-status write was in flight must not be
          // overwritten by that late park write; re-assert active on the same live object.
          if (
            settled &&
            sessions.get(identity) === session &&
            !session.closed &&
            !isSessionClosed(session.sessionId)
          ) {
            await provider.setSessionStatus(session.sessionId, 'active').catch(() => undefined);
          }
        }
      }
      if (!settled && isSessionClosed(session.sessionId)) {
        finish('stopped');
      }
      return await waitPromise;
    } finally {
      releaseHumanPauseFence(identity, fenceToken);
    }
  }

  async function parkForOperatorTakeover(
    claims: BrowserMcpTokenClaims,
  ): Promise<'resumed' | 'stopped' | null> {
    const session = sessions.get(claimIdentity(claims));
    if (session === undefined || session.closed === true) return null;
    // An active wait must never let a second tool bypass the pause and mutate the page (R1 06).
    if (session.operatorWaitActive === true) {
      return session.operatorWaitPromise !== undefined
        ? await session.operatorWaitPromise
        : 'stopped';
    }
    if (session.pauseRequested !== true) return null;
    return await awaitOperatorTakeover(session);
  }

  function requestOperatorTakeoverImpl(sessionId: string): 'paused' | 'pausing' | 'not_found' {
    const session = findSessionBySessionId(sessionId);
    if (session === undefined) return 'not_found';
    session.pauseRequested = true;
    return session.operatorWaitActive ? 'paused' : 'pausing';
  }

  function recordUserInputImpl(sessionId: string): void {
    const session = findSessionBySessionId(sessionId);
    if (session === undefined) return;
    extras.noteUserActivity?.(session.sessionId);
  }

  function isInteractiveAllowedImpl(sessionId: string): boolean {
    // Issue #183 R2 05: strict fail-closed. Unknown/untracked sessions, closed sessions, and a
    // session whose wait was already decided/handed back all return false. Only a tracked
    // human_login session or a tracked session with a live pending/operator wait is exempt.
    const session = findSessionBySessionId(sessionId);
    if (session === undefined) return false;
    if (session.closed === true || isSessionClosed(sessionId)) return false;
    if (session.mode === 'human_login') return true;
    if (session.operatorWaitActive === true && session.operatorWaitPromise !== undefined) {
      return true;
    }
    for (const pending of pendingInterruptions.values()) {
      if (pending.sessionId !== sessionId) continue;
      if (
        pending.kind === 'operator_takeover' ||
        pending.kind === 'browser_login' ||
        pending.kind === 'challenge' ||
        pending.kind === 'account_selection' ||
        pending.kind === 'local_network_access' ||
        pending.kind === 'sensitive_action'
      ) {
        return true;
      }
    }
    return false;
  }

  function hasToolInFlightImpl(sessionId: string): boolean {
    const session = findSessionBySessionId(sessionId);
    if (session === undefined) return false;
    // A tool parked in a human wait is not an executable in-flight write (R1 06).
    return session.toolInFlightCount > session.waitingToolCount;
  }

  function abortSessionInterruptionsImpl(sessionId: string, reason: string): void {
    closedSessionIds.add(sessionId);
    for (const [identity, session] of [...sessions.entries()]) {
      if (session.sessionId !== sessionId) continue;
      // R2 02: this is the unexpected OS-close/crash path (not an explicit release), so keep a
      // recoverable binding for a subsequent explicit reopen of the same session id.
      recoverableBindings.set(sessionId, {
        identity,
        sessionId,
        claims: session.claims,
        mode: session.mode,
        ...(session.expiresAtMs === undefined ? {} : { expiresAtMs: session.expiresAtMs }),
        pauseInfo: {
          pauseRequested: session.pauseRequested || session.operatorWaitActive,
          operatorWaitActive: session.operatorWaitActive,
        },
        runContext: {
          runId: session.claims.runId,
          nodeId: session.claims.nodeId,
          attempt: session.claims.attempt,
          ...(session.claims.itemKey === undefined ? {} : { itemKey: session.claims.itemKey }),
        },
      });
      markSessionClosed(identity, session);
      sessions.delete(identity);
      plainEnvByJob.delete(identity);
    }
    for (const [key, pending] of [...pendingInterruptions.entries()]) {
      if (pending.sessionId !== sessionId) continue;
      pendingInterruptions.delete(key);
      pending.resolve({ outcome: 'suspended_for_later', message: reason });
    }
    sensitiveApprovals.delete(sessionId);
    injectedDomains.delete(sessionId);
  }

  function markChallengeWatchImpl(
    sessionId: string,
    watch: 'normal' | 'aggressive' = 'aggressive',
  ): boolean {
    const session = findSessionBySessionId(sessionId);
    if (session === undefined) return false;
    session.challengeWatch = watch;
    return true;
  }

  async function handleLocalAccessRequest(request: LocalAccessRequest): Promise<LocalAccessDecision> {
    const session = findSessionForLocalAccess(request);
    if (session === undefined) return 'deny';
    const siteDomain = domainFromUrl(request.url);
    const profileKey = explicitProfileKey(session.claims);
    const result = await awaitInterruption({
      session,
      abortOutcome: 'deny',
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      build: (checkpointId): LocalNetworkAccessCheckpoint => ({
        checkpointKind: 'local_network_access',
        checkpointId,
        browserSessionId: session.sessionId,
        runId: session.claims.runId,
        nodeId: session.claims.nodeId,
        attempt: session.claims.attempt,
        ...checkpointItemKey(session.claims),
        ...(profileKey === undefined ? {} : { profileKey }),
        reason: `请求访问本地地址 ${request.origin}`,
        currentUrl: request.url,
        ...(siteDomain === undefined ? {} : { siteDomain }),
        origin: request.origin,
        host: request.host,
        port: request.port,
        protocol: request.protocol,
      }),
    });
    if (result.outcome === 'allow_once') return 'allow_once';
    if (result.outcome === 'allow_remember') return 'allow_remember';
    return 'deny';
  }

  // Wire the provider's local-access callback to this gateway's unified pause channel.
  extras.setLocalAccessHandler?.(handleLocalAccessRequest);

  function matchSensitiveKeyword(text: string): string | undefined {
    return SENSITIVE_ACTION_KEYWORDS.find((keyword) => text.includes(keyword));
  }

  function recordSensitiveApproval(sessionId: string, action: string): void {
    const keywords = SENSITIVE_ACTION_KEYWORDS.filter((keyword) => action.includes(keyword));
    const list = sensitiveApprovals.get(sessionId) ?? [];
    list.push({ action, keywords });
    sensitiveApprovals.set(sessionId, list);
  }

  function consumeSensitiveApproval(sessionId: string, keyword: string): boolean {
    const list = sensitiveApprovals.get(sessionId);
    if (list === undefined || list.length === 0) return false;
    const index = list.findIndex(
      (entry) => entry.keywords.includes(keyword) || entry.keywords.length === 0,
    );
    if (index < 0) return false;
    list.splice(index, 1);
    if (list.length === 0) sensitiveApprovals.delete(sessionId);
    return true;
  }

  /**
   * Safety net for irreversible writes: before a click (or Enter submit), inspect the target
   * element's visible text / labels. A keyword hit without a prior `request_sensitive_action`
   * approval pauses for confirmation; a cancel returns a `denied` result to the model.
   */
  async function guardSensitiveAction(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
    target: { ref?: string; selector?: string; point?: { x: number; y: number } },
    verb: string,
  ): Promise<{ status: 'denied'; message: string } | undefined> {
    let description: BrowserTargetDescription | undefined;
    let describeFailed = false;
    if (target.point !== undefined) {
      // Coordinate clicks have no selector/ref, so reverse-resolve the element under the
      // point (elementFromPoint → clickable ancestor) and feed the same keyword match below.
      if (extras.describePoint !== undefined) {
        try {
          description = await extras.describePoint.call(
            provider,
            session.sessionId,
            target.point.x,
            target.point.y,
          );
        } catch {
          describeFailed = true;
        }
      } else {
        describeFailed = true;
      }
    } else if (extras.describeTarget !== undefined) {
      try {
        description = await extras.describeTarget(session.sessionId, target);
      } catch {
        describeFailed = true;
      }
    }
    // P0-3: the raw selector/ref text is part of the match too, so a Playwright-only selector
    // (`text=立即支付`, `button:has-text("删除")`, `role=button[name="发布"]`) can never slip
    // through when the element description cannot be resolved.
    const rawTarget =
      target.point !== undefined
        ? ''
        : [target.selector, target.ref]
            .filter((value): value is string => typeof value === 'string' && value !== '')
            .join(' ');
    const haystack = `${description?.summary ?? ''} ${description?.text ?? ''} ${rawTarget}`;
    const keyword = matchSensitiveKeyword(haystack);
    // Issue #26 P0-1: a coordinate click whose point cannot be resolved (describePoint missing,
    // threw, or returned an empty description) must FAIL CLOSED. An empty description would
    // otherwise skip the keyword gate entirely and let a high-risk button behind a shadow host
    // be clicked without confirmation. Force the human confirmation instead of silently allowing.
    const pointUnresolved =
      target.point !== undefined &&
      (describeFailed ||
        description === undefined ||
        `${description.summary ?? ''}${description.text ?? ''}`.trim() === '');
    if (keyword === undefined && !pointUnresolved) return undefined;
    if (keyword !== undefined && consumeSensitiveApproval(session.sessionId, keyword)) {
      return undefined;
    }

    const currentUrl = await extras.currentUrl?.(session.sessionId).catch(() => undefined);
    const siteDomain = domainFromUrl(currentUrl);
    const elementSummary = (
      description?.summary ||
      description?.text ||
      rawTarget ||
      keyword ||
      '坐标位置（无法解析元素）'
    ).slice(0, 120);
    const profileKey = explicitProfileKey(claims);
    const reasonText =
      keyword === undefined
        ? `即将${verb}画布坐标位置，但无法解析该位置对应的元素，请确认这确实是你想操作的位置。`
        : `即将${verb}「${elementSummary}」，该操作可能不可撤销，请确认。`;
    const intentText =
      keyword === undefined
        ? '坐标点击位置无法解析对应元素，已强制人工确认以防误触高危操作'
        : describeFailed
          ? `目标元素无法解析（可能使用了扩展选择器），选择器命中高危动作关键词「${keyword}」`
          : `页面元素命中高危动作关键词「${keyword}」`;
    const result = await awaitInterruption({
      session,
      abortOutcome: 'cancel',
      build: (checkpointId): SensitiveActionCheckpoint => ({
        checkpointKind: 'sensitive_action',
        checkpointId,
        browserSessionId: session.sessionId,
        runId: claims.runId,
        nodeId: claims.nodeId,
        attempt: claims.attempt,
        ...checkpointItemKey(claims),
        ...(profileKey === undefined ? {} : { profileKey }),
        reason: reasonText,
        action: `${verb}「${elementSummary}」`,
        ...(siteDomain === undefined ? {} : { targetSite: siteDomain }),
        ...(siteDomain === undefined ? {} : { siteDomain }),
        ...(currentUrl === undefined ? {} : { currentUrl }),
        intent: intentText,
        elementSummary,
      }),
    });
    if (result.outcome === 'approve') return undefined;
    return {
      status: 'denied',
      message: '用户取消了该高危操作，请调整方案或收尾。',
    };
  }

  /** A domain's non-deleted account environments (the port's list already excludes deleted). */
  async function accountsForDomain(domain: string): Promise<BrowserAccountEnvironment[]> {
    if (options.browserAccount === undefined) return [];
    // P1-3: do NOT swallow a list() failure into an empty array — that would fail-open the
    // 3A gate and silently pick the newest account. A store/DB error must abort the step.
    const accounts = await options.browserAccount.list();
    return (Array.isArray(accounts) ? accounts : []).filter((account) =>
      accountCoversDomain(account, domain),
    );
  }

  /**
   * Park an `account_selection` checkpoint when an unbound browser step targets a site with
   * two or more account environments (Issue #47 3A runtime fail-closed). It never silently
   * chooses the latest account; the operator picks one and the choice is returned as
   * `selectedProfileKey` on `resolveInterruption`.
   */
  async function selectAccountForDomain(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
    accounts: readonly BrowserAccountEnvironment[],
    url: string,
    domain: string,
  ): Promise<string> {
    const candidates = accounts.map((account) => ({
      profileKey: account.profileKey,
      alias: account.alias,
      status: account.status,
      legacyAuto: account.legacyAuto,
      ...(account.description === undefined ? {} : { description: account.description }),
    }));
    const result = await awaitInterruption({
      session,
      abortOutcome: 'stopped',
      candidateProfileKeys: accounts.map((account) => account.profileKey),
      build: (checkpointId): BrowserCheckpoint => ({
        checkpointKind: 'account_selection',
        checkpointId,
        browserSessionId: session.sessionId,
        runId: claims.runId,
        nodeId: claims.nodeId,
        attempt: claims.attempt,
        ...checkpointItemKey(claims),
        reason: `站点 ${domain} 存在多个网站账号环境，请明确选择一个账号后继续`,
        currentUrl: url,
        siteDomain: domain,
        candidates,
      }),
    });
    const selectedKey = result.selectedProfileKey;
    if (result.outcome !== 'resumed' || selectedKey === undefined) {
      throw new Error(
        `站点 ${domain} 存在多个网站账号环境，尚未选择要使用的账号，已中止本次导航；请在挂起的账号选择中明确指定其中一个。`,
      );
    }
    const selected = accounts.find((account) => account.profileKey === selectedKey);
    if (selected === undefined) {
      throw new Error(`所选网站账号 ${selectedKey} 不属于站点 ${domain}，已中止本次导航。`);
    }
    if (selected.status === 'pending_login' || selected.status === 'expired') {
      await parkAccountLoginGuidance(session, claims, selected, url, domain);
    }
    return selectedKey;
  }

  /** Guide an operator to complete an interactive login for a pending / expired account. */
  async function parkAccountLoginGuidance(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
    account: BrowserAccountEnvironment,
    url: string,
    domain: string,
  ): Promise<void> {
    const pending = account.status === 'pending_login';
    const result = await awaitInterruption({
      session,
      abortOutcome: 'suspended_for_later',
      build: (checkpointId): BrowserLoginCheckpoint => ({
        checkpointKind: 'browser_login',
        checkpointId,
        browserSessionId: session.sessionId,
        runId: claims.runId,
        nodeId: claims.nodeId,
        attempt: claims.attempt,
        ...checkpointItemKey(claims),
        profileKey: account.profileKey,
        reason: pending
          ? `网站账号「${account.alias}」尚未登录，请先完成登录`
          : `网站账号「${account.alias}」登录态已过期，请重新登录`,
        currentUrl: url,
        siteDomain: domain,
        hint: `请在实时画面或设置中心的「网站账号环境」中完成「${account.alias}」的交互登录，完成后点击“我已完成登录，继续运行”。`,
      }),
    });
    if (result.outcome !== 'resumed') {
      throw new Error(
        `网站账号「${account.alias}」尚未完成登录，已中止本次导航；请先在设置中心完成交互登录。`,
      );
    }
  }

  /** Inject the state of the explicitly chosen account for a multi-account site. */
  async function injectSelectedAccountState(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
    profileKey: string,
    url: string,
  ): Promise<void> {
    if (options.profileStore === undefined) {
      throw new Error(
        `已选择网站账号 ${profileKey}，但当前未配置浏览器登录态存储，无法注入登录态，已中止本次导航。`,
      );
    }
    const loaded = await options.profileStore
      .loadDecryptedState(claims.workspaceId, claims.actorId, profileKey)
      .catch((error: unknown) => {
        throw new Error(
          `读取所选网站账号 ${profileKey} 的登录态失败：${error instanceof Error ? error.message : String(error)}`,
        );
      });
    if (loaded === null || loaded.state === null) {
      throw new Error(
        `所选网站账号 ${profileKey} 尚未登录或登录态已失效，请先在设置中心完成交互登录。`,
      );
    }
    if (extras.injectState === undefined) {
      throw new Error(
        `当前浏览器提供方不支持注入所选网站账号 ${profileKey} 的登录态，已中止本次导航。`,
      );
    }
    await extras.injectState(session.sessionId, loaded.state, {
      targetUrl: url,
      preserveRootContext: true,
    });
    bumpPageVersion(session);
  }

  async function maybeInjectSiteSession(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
    url: string,
  ): Promise<void> {
    // Only an *explicit* profile binding carries its own state; anonymous sessions and
    // implicit `auto.<domain>` hints are lazily hydrated per target domain (so site B gets
    // site B's session and never site A's). An explicit binding wins over account matching
    // (Issue #47 3A); when the gateway knows named accounts it still guides a pending or
    // expired binding to the interactive login instead of ignoring it silently.
    const explicit = explicitProfileKey(claims);
    let domain: string | null = null;
    try {
      domain = registrableDomain(new URL(url).hostname);
    } catch {
      domain = null;
    }
    if (explicit !== undefined) {
      if (options.browserAccount !== undefined) {
        // P1-3: fail closed when an explicitly-bound account was deleted or its lookup throws;
        // never silently fall back to an anonymous session (a rerun reusing a stale pick must
        // surface the missing account, not run unauthenticated).
        let bound: BrowserAccountEnvironment | null;
        try {
          bound = await options.browserAccount.describe(explicit);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(
            `读取绑定的网站账号 ${explicit} 失败，已中止本次导航：${detail}`,
          );
        }
        if (bound === null) {
          throw new Error(
            `绑定的网站账号 ${explicit} 不存在或已被删除，请重新选择账号后再运行。`,
          );
        }
        if (domain !== null && (bound.status === 'pending_login' || bound.status === 'expired')) {
          await parkAccountLoginGuidance(session, claims, bound, url, domain);
        }
      }
      return;
    }
    // Unknown / local targets never trigger account selection (no known registrable domain).
    if (domain === null) return;

    let injected = injectedDomains.get(session.sessionId);
    if (injected === undefined) {
      injected = new Set<string>();
      injectedDomains.set(session.sessionId, injected);
    }
    if (injected.has(domain)) return;

    if (options.browserAccount !== undefined) {
      const accounts = await accountsForDomain(domain);
      if (accounts.length >= 2) {
        // Fail closed: never silently pick the newest account when the site is ambiguous.
        const selectedKey = await selectAccountForDomain(session, claims, accounts, url, domain);
        await injectSelectedAccountState(session, claims, selectedKey, url);
        injected.add(domain);
        return;
      }
      if (accounts.length === 1) {
        const only = accounts[0];
        if (only !== undefined && (only.status === 'pending_login' || only.status === 'expired')) {
          await parkAccountLoginGuidance(session, claims, only, url, domain);
        }
      }
    }

    if (options.resolveSiteSession === undefined) return;
    if (extras.injectState === undefined) return;
    injected.add(domain);
    let resolved: BrowserResolvedSiteSession | null;
    try {
      resolved = await options.resolveSiteSession({
        workspaceId: claims.workspaceId,
        actorId: claims.actorId,
        url,
        registrableDomain: domain,
      });
    } catch (error) {
      // P2-6: a lookup miss is null (anonymous is fine), but a thrown error (e.g. a corrupt
      // or mismatched encrypted site session failing authentication) must NOT silently
      // degrade the run to an anonymous visitor. Fail this navigation loudly instead.
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`读取已记住的网站会话失败，已中止访问 ${domain}：${detail}`);
    }
    if (resolved === null) return;
    try {
      await extras.injectState(session.sessionId, resolved.state, {
        targetUrl: url,
        preserveRootContext: true,
      });
      // Injecting a remembered site session may change the visible page state.
      bumpPageVersion(session);
    } catch {
      // Injection is best-effort; a failure must not break the navigation itself.
    }
  }

  async function emitToolEvent(
    phase: 'start' | 'end',
    tool: string,
    detail: string,
    claims: BrowserMcpTokenClaims,
    toolCallId: string | undefined,
    ok?: boolean,
    currentUrl?: string,
  ): Promise<void> {
    if (options.onToolEvent === undefined) return;
    try {
      await options.onToolEvent({
        tool,
        phase,
        detail,
        runId: claims.runId,
        nodeId: claims.nodeId,
        attempt: claims.attempt,
        ...(toolCallId === undefined ? {} : { toolCallId }),
        ...(phase === 'end' ? { ok: ok !== false } : {}),
        ...(phase === 'end' && currentUrl !== undefined && currentUrl !== ''
          ? { currentUrl }
          : {}),
      });
    } catch {
      // Observability must never break the tool call it observes.
    }
  }

  /**
   * Per-session write serialization (Issue #183 R1 06): two mutable browser tool calls for the
   * same session never overlap; a call queued behind a session that gets aborted is cancelled
   * instead of recreating a session and running against a closed page (R1 07).
   */
  async function executeTool(
    name: string,
    args: Record<string, unknown>,
    claims: BrowserMcpTokenClaims,
    toolCallId?: string,
  ): Promise<Record<string, unknown>> {
    const identity = claimIdentity(claims);
    const epochAtStart = sessionAbortEpochs.get(identity) ?? 0;
    return await withSessionMutationLock(identity, async () => {
      const epochNow = sessionAbortEpochs.get(identity) ?? 0;
      if (epochNow !== epochAtStart) {
        return toolResult({
          status: 'suspended_for_later',
          message: '浏览器会话已关闭，本次工具调用已取消。',
        });
      }
      // R2 06: the human-pause fence is independent of the write lock; a second tool arriving
      // while a wait is parked fails fast here, before ensureSession/provider.* can run.
      if (hasActiveHumanPauseFence(identity)) {
        return toolResult(
          {
            status: 'human_wait_active',
            reason: 'human_wait_active',
            message:
              '当前浏览器会话正在等待人工操作，已拒绝并发的工具调用；请等待人工处理完成后再重试。',
          },
          true,
        );
      }
      return await executeToolBody(name, args, claims, toolCallId);
    });
  }

  async function executeToolBody(
    name: string,
    args: Record<string, unknown>,
    claims: BrowserMcpTokenClaims,
    toolCallId?: string,
  ): Promise<Record<string, unknown>> {
    // Emit a redacted start/end for the semantic browser tools so the operator's execution
    // log shows progress while the step runs. The detail carries only a scrubbed summary —
    // never cookies, storage, CDP endpoints or a screenshot payload. A failed end carries the
    // redacted short error as its detail, so the timeline can say why it failed, not just that
    // it did.
    const tracked = BROWSER_TOOL_NAMES.has(name);
    const actionDetail = tracked ? toolEventDetail(name, args) : '';
    if (tracked) await emitToolEvent('start', name, actionDetail, claims, toolCallId);
    let ok = true;
    let endDetail = actionDetail;
    let landedUrl: string | undefined;
    const crashFastFail = (tripped: number): Record<string, unknown> =>
      toolResult(
        {
          status: 'failed',
          reason: 'page_crashed',
          message: `浏览器页面已崩溃（连续 ${String(tripped)} 次崩溃类失败），已释放并重建浏览器会话；请重新调用 browser_snapshot 获取最新页面后再继续。`,
          nextStep: '请重新调用 browser_snapshot 获取最新页面元素引用后再继续。',
        },
        true,
      );
    try {
      // 双闸 (Issue #23 WP4): a pause requested while the step was idle parks here *before* the
      // tool runs. After an operator takeover the element refs the model held are stale, so the
      // resumed call asks it to re-snapshot instead of running with a dead ref.
      const preGate = await parkForOperatorTakeover(claims);
      if (preGate === 'resumed') {
        // A normal hand-back is not a failed tool call (P2-6): keep `ok=true` so the
        // execution log does not paint a successful resume red as a failure.
        const gateSession = sessions.get(claimIdentity(claims));
        if (gateSession !== undefined) bumpPageVersion(gateSession);
        endDetail = '人工接管已结束，等待重新快照';
        return toolResult({ status: 'operator_takeover_resumed', message: OPERATOR_RESUME_NOTICE });
      }
      if (preGate === 'stopped') {
        ok = false;
        endDetail = '人工接管已停止';
        return toolResult({ status: 'operator_takeover_stopped', message: '人工接管已结束并停止了该步骤。' });
      }
      const inflightSession = sessions.get(claimIdentity(claims));
      if (inflightSession !== undefined) inflightSession.toolInFlightCount += 1;
      let rawResult: Record<string, unknown>;
      try {
        rawResult = await runTool(name, args, claims);
      } finally {
        if (inflightSession !== undefined) {
          inflightSession.toolInFlightCount = Math.max(0, inflightSession.toolInFlightCount - 1);
        }
      }
      const result = scrubToolResultValue(rawResult, claims.runId) as Record<string, unknown>;
      // Capture the landed page URL from a navigation result so the `end` event can carry
      // `currentUrl` and the Live Watch top bar tracks the real page (P1-3).
      if (tracked && NAV_URL_TOOLS.has(name) && result['isError'] !== true) {
        landedUrl = currentUrlFromToolResult(result);
      }
      // A pause requested *while this (possibly long) tool ran parks now, before control returns
      // to the model. The computed result is preserved and annotated so no work is lost.
      const postGate = await parkForOperatorTakeover(claims);
      if (postGate === 'stopped') {
        ok = false;
        endDetail = '人工接管已停止';
        return toolResult({ status: 'operator_takeover_stopped', message: '人工接管已结束并停止了该步骤。' });
      }
      // A tool can report failure without throwing (`isError` in the MCP result), e.g. a
      // rejected navigation or a missing required argument.
      let crashText: string | undefined;
      if (tracked && result['isError'] === true) {
        const text = resultText(result);
        ok = false;
        endDetail = summariseToolError(text);
        if (isBrowserCrashError(text)) crashText = text;
      }
      // Live Watch backend action summary must show what really happened: a scroll that
      // moved nothing, hit the boundary, or missed its selector says so instead of echoing
      // the static "向下滚动页面".
      if (tracked && name === 'browser_scroll' && result['isError'] !== true) {
        const scrollDetail = scrollEndDetailFromResultText(resultText(result), actionDetail);
        if (scrollDetail !== undefined) endDetail = scrollDetail;
      }
      if (tracked) {
        const tripped = await noteCrashOutcome(claims, crashText, ok);
        if (tripped !== undefined) {
          ok = false;
          endDetail = `浏览器页面已崩溃（连续 ${String(tripped)} 次崩溃类失败），已释放并重建浏览器会话`;
          return crashFastFail(tripped);
        }
      }
      if (postGate === 'resumed') {
        const gateSession = sessions.get(claimIdentity(claims));
        if (gateSession !== undefined) bumpPageVersion(gateSession);
        return withOperatorResumeNote(result);
      }
      return result;
    } catch (error) {
      ok = false;
      endDetail = summariseToolError(error);
      if (tracked) {
        const message = error instanceof Error ? error.message : String(error);
        const tripped = await noteCrashOutcome(
          claims,
          isBrowserCrashError(message) ? message : undefined,
          false,
        );
        if (tripped !== undefined) {
          endDetail = `浏览器页面已崩溃（连续 ${String(tripped)} 次崩溃类失败），已释放并重建浏览器会话`;
          return crashFastFail(tripped);
        }
      }
      throw error;
    } finally {
      if (tracked) {
        await emitToolEvent(
          'end',
          name,
          scrubRunText(claims.runId, endDetail),
          claims,
          toolCallId,
          ok,
          landedUrl,
        );
      }
    }
  }

  function targetOf(args: Record<string, unknown>): { ref?: string; selector?: string } {
    const ref = asString(args.ref);
    const selector = asString(args.selector);
    return {
      ...(ref === undefined ? {} : { ref }),
      ...(selector === undefined ? {} : { selector }),
    };
  }

  type AuthWallFlow =
    | { kind: 'none' }
    | { kind: 'cleared'; snapshot: SelfhostBrowserSnapshot }
    | { kind: 'paused'; result: Record<string, unknown> };

  /** Take a fresh snapshot only to re-check the auth wall; never fails the navigation. */
  async function snapshotForAuthWall(
    session: GatewaySession,
  ): Promise<SelfhostBrowserSnapshot | null> {
    try {
      return extras.snapshot !== undefined
        ? await extras.snapshot.call(provider, session.sessionId, { includeScreenshot: false })
        : await provider.snapshot(session.sessionId);
    } catch {
      return null;
    }
  }

  /**
   * Persist the current page as a key screenshot for the step (Issue #52 A-3).
   *
   * Best-effort by construction: a missing storage/provider, a failed capture or a failed
   * write is swallowed so a screenshot can never break the step it observes. Enforces the
   * per-step cap and captures each kind at most once (a wall that persists across many tool
   * calls must not be captured repeatedly). Only the visible page frame is stored — never
   * cookies, storage or a tool's raw (possibly sensitive) input.
   */
  async function captureKeyShot(
    session: GatewaySession,
    kind: KeyScreenshotKind,
  ): Promise<void> {
    if (options.storage === undefined) return;
    if (extras.screenshot === undefined) return;
    // A crashed page cannot produce a screenshot; trying can hang for minutes on a dead
    // renderer (the ba9abf0b Stop path blocked ~216s here).
    if (session.pageCrashed === true) return;
    if (session.keyShots.length >= KEY_SHOT_MAX_PER_STEP) return;
    if (
      session.keyShots.some(
        (shot) => shot.kind === kind && shot.pageVersion === session.pageVersion,
      )
    ) {
      return;
    }
    let shot: BrowserScreenshotResult | undefined;
    try {
      // Mask sensitive inputs so a password/token/OTP value never reaches disk (Issue #52 P1-6b).
      shot = await withCaptureTimeout(
        extras.screenshot.call(provider, session.sessionId, {
          mask: SENSITIVE_SCREENSHOT_MASK_SELECTORS,
        }),
      );
    } catch {
      return;
    }
    if (shot === undefined) return;
    if (typeof shot.base64 !== 'string' || shot.base64 === '') return;
    const claims = session.claims;
    const seq = session.keyShots.filter((entry) => entry.kind === kind).length;
    // Keep the extension and stored content type honest: the real provider returns JPEG
    // (`image/jpeg`), so persist `.jpg` rather than a mislabelled `.png` (Issue #52 P2-2).
    const mimeType = shot.metadata.mimeType || BROWSER_SCREENSHOT_MIME;
    const extension = mimeType === 'image/png' ? 'png' : 'jpg';
    const key = workspaceObjectKey(
      claims.workspaceId,
      `runs/${claims.runId}/${claims.nodeId}/${String(claims.attempt)}/shots/${kind}-${String(seq)}.${extension}`,
    );
    try {
      const bytes = Buffer.from(shot.base64, 'base64');
      const body = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
      await options.storage.putObject(key, body, mimeType);
    } catch {
      return;
    }
    session.keyShots.push({ kind, key, pageVersion: session.pageVersion });
  }

  /** Find the live session for a job identity; `attempt === 0` matches any attempt. */
  function findSessionByIdentity(
    workspaceId: string,
    runId: string,
    nodeId: string,
    attempt: number,
    itemKey?: string,
  ): GatewaySession | undefined {
    for (const session of sessions.values()) {
      if (session.claims.workspaceId !== workspaceId) continue;
      if (session.claims.runId !== runId) continue;
      if (session.claims.nodeId !== nodeId) continue;
      if (itemKey !== undefined && (session.claims.itemKey ?? '') !== itemKey) continue;
      if (attempt > 0 && session.claims.attempt !== attempt) continue;
      return session;
    }
    return undefined;
  }

  /**
   * The deterministic login-wall flow (Issue #25 Cap2).
   *
   * A detected wall that is `closable` gets exactly one strong close attempt and a re-snapshot;
   * if it is still there (or was never closable — forced login / captcha / slider / QR) the tool
   * immediately parks on a `browser_login` checkpoint for a human, instead of letting the model
   * blindly re-close or bounce between links.
   */
  // Issue #111 L2: short-poll settle window and auto-dismiss safety cap.
  const AUTH_WALL_POLL_INTERVAL_MS = 100;
  const AUTH_WALL_POLL_BUDGET_MS = 1200;
  const AUTH_WALL_MAX_AUTO_DISMISS = 3;
  const authWallWait = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** Stable signature of a dismissable wall, used to dedupe auto-close attempts per session. */
  function authWallSignature(
    authWall: NonNullable<SelfhostBrowserSnapshot['authWall']>,
    url: string,
  ): string {
    const descriptor = authWall.evidence?.candidate?.descriptor ?? authWall.signals.join(',');
    return `${authWall.kind}|${authWall.confidence ?? ''}|${descriptor}|${url}`;
  }

  // The contract sanitizer keeps the full closed dismiss-reason vocabulary (Issue #112).
  const AUTH_WALL_REASON_MAP: Record<string, string> = {
    unsafe_real_wall: 'unsafe_real_wall',
    already_attempted: 'already_attempted',
    reappeared: 'reappeared',
    capped: 'other',
    not_allowed: 'not_allowed',
    no_control: 'no_control',
    same_layer_failed: 'no_same_layer_control',
    no_same_layer_control: 'no_same_layer_control',
    click_failed: 'click_failed',
    settle_timeout: 'settle_timeout',
    snapshot_failed: 'snapshot_failed',
    still_present: 'still_present',
    changed_kind: 'changed_kind',
    other: 'other',
  };

  function mapDismissToEvidence(
    dismiss: Partial<AuthWallDismissResult>,
  ): NonNullable<AuthWallEvidence['dismiss']> | undefined {
    const out: NonNullable<AuthWallEvidence['dismiss']> = {};
    if (typeof dismiss.attempted === 'boolean') out.attempted = dismiss.attempted;
    if (typeof dismiss.allowed === 'boolean') out.allowed = dismiss.allowed;
    if (typeof dismiss.clicked === 'boolean') out.clicked = dismiss.clicked;
    if (dismiss.clickMode !== undefined) out.clickMode = dismiss.clickMode;
    if (typeof dismiss.sameLayerVerified === 'boolean') out.sameLayerVerified = dismiss.sameLayerVerified;
    if (dismiss.outcome !== undefined) out.outcome = dismiss.outcome;
    if (dismiss.reasonCode !== undefined) {
      out.reasonCode = AUTH_WALL_REASON_MAP[dismiss.reasonCode] ?? 'other';
    }
    if (dismiss.controlDescriptor !== undefined) out.controlDescriptor = dismiss.controlDescriptor;
    for (const key of ['attempts', 'polls', 'settleMs'] as const) {
      const value = dismiss[key];
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    }
    if (dismiss.afterKind !== undefined) out.afterKind = dismiss.afterKind;
    return Object.keys(out).length === 0 ? undefined : out;
  }

  interface BuildEvidenceExtras {
    detector?: AuthWallEvidence['detector'];
    lazy?: AuthWallEvidence['lazy'];
    vision?: AuthWallEvidence['vision'];
    branch?: string;
  }

  /** Merge the detector's candidate segment with the dismiss/lazy/vision outcome. */
  function buildAuthWallEvidence(
    authWall: NonNullable<SelfhostBrowserSnapshot['authWall']>,
    dismiss?: Partial<AuthWallDismissResult>,
    extras?: BuildEvidenceExtras,
  ): AuthWallEvidence {
    const candidate = authWall.evidence?.candidate;
    const signals: string[] = [authWall.kind];
    if (authWall.kind === 'login_modal' || authWall.kind === 'login_wall') signals.push('login');
    if (candidate?.hasVisiblePassword === true) signals.push('login_form');
    if (candidate?.hasVisibleQr === true) signals.push('qr');
    if (candidate?.hasVisibleSso === true) signals.push('sso');
    if (candidate?.ariaModal === true) signals.push('aria_modal');
    if (candidate?.scrollLocked === true) signals.push('scroll_locked');
    if (candidate?.hasBackdrop === true) signals.push('backdrop');
    if (authWall.frameUrl !== undefined) signals.push('frame');
    const evidence: AuthWallEvidence = {
      schemaVersion: 1,
      evaluatedAt: new Date().toISOString(),
      detector: extras?.detector ?? 'rules',
      branch: extras?.branch ?? authWall.kind,
      kind: authWall.kind,
      confidence: authWall.confidence ?? 'high',
      signals,
      ...(candidate === undefined ? {} : { candidate }),
    };
    const mapped = dismiss === undefined ? undefined : mapDismissToEvidence(dismiss);
    if (mapped !== undefined) evidence.dismiss = mapped;
    if (extras?.lazy !== undefined) evidence.lazy = extras.lazy;
    if (extras?.vision !== undefined) evidence.vision = extras.vision;
    return evidence;
  }

  /** Best-effort persistence of sanitised evidence to `browser_sessions.auth_wall_evidence`. */
  async function persistAuthWallEvidence(
    sessionId: string,
    evidence: AuthWallEvidence | undefined,
  ): Promise<void> {
    if (evidence === undefined) return;
    try {
      await options.persistAuthWallEvidence?.(sessionId, evidence);
    } catch {
      // A failed business write must never break the park/clear it describes.
    }
  }

  /**
   * One lightweight poll; the selfhost provider answers with the detector, a fake with a snapshot.
   * `ok: false` distinguishes a detection failure from a genuine “no wall” reading so a throw can
   * never be mistaken for a cleared wall (P1-1).
   */
  async function detectAuthWallLightForPoll(
    session: GatewaySession,
    checkObstruction = false,
  ): Promise<{
    ok: boolean;
    wall: SelfhostBrowserSnapshot['authWall'] | null;
    snapshot: SelfhostBrowserSnapshot | null;
  }> {
    if (typeof extras.detectAuthWallForSession === 'function') {
      try {
        let wall = await extras.detectAuthWallForSession(session.sessionId);
        if (
          (wall === null || wall === undefined) &&
          checkObstruction &&
          typeof extras.detectObstructionOverlayForSession === 'function'
        ) {
          wall = await extras.detectObstructionOverlayForSession(session.sessionId);
        }
        return { ok: true, wall: wall ?? null, snapshot: null };
      } catch {
        return { ok: false, wall: null, snapshot: null };
      }
    }
    const snap = await snapshotForAuthWall(session);
    if (snap === null) return { ok: false, wall: null, snapshot: null };
    let wall = snap.authWall ?? null;
    if (
      (wall === null || wall === undefined) &&
      checkObstruction &&
      typeof extras.detectObstructionOverlayForSession === 'function'
    ) {
      wall =
        (await extras
          .detectObstructionOverlayForSession(session.sessionId)
          .catch(() => null)) ?? null;
    }
    return { ok: true, wall: wall ?? null, snapshot: snap };
  }

  /**
   * Short-poll the page after a dismiss click: the total budget is 1200ms INCLUDING the 280ms
   * initial settle (deadline set before settling, P2-4), polling every 100ms; two consecutive
   * successful no-candidate samples mean `cleared`. A failed detection resets the streak (P1-1).
   */
  async function pollAuthWallCleared(
    session: GatewaySession,
    options?: { checkObstruction?: boolean },
  ): Promise<{
    cleared: boolean;
    polls: number;
    lastSnapshot: SelfhostBrowserSnapshot | null;
  }> {
    const deadline = Date.now() + AUTH_WALL_POLL_BUDGET_MS;
    await authWallWait(AUTH_WALL_DISMISS_SETTLE_MS);
    let consecutiveClear = 0;
    let polls = 0;
    let lastSnapshot: SelfhostBrowserSnapshot | null = null;
    while (Date.now() < deadline) {
      polls += 1;
      const { ok, wall, snapshot } = await detectAuthWallLightForPoll(
        session,
        options?.checkObstruction === true,
      );
      if (snapshot !== null) lastSnapshot = snapshot;
      if (ok && (wall === null || wall === undefined)) {
        consecutiveClear += 1;
        if (consecutiveClear >= 2) return { cleared: true, polls, lastSnapshot };
      } else {
        // A present wall OR a failed detection both break the "two clear samples" streak.
        consecutiveClear = 0;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await authWallWait(Math.min(AUTH_WALL_POLL_INTERVAL_MS, remaining));
    }
    return { cleared: false, polls, lastSnapshot };
  }

  interface SafeDismissAttempt {
    dismissed: Partial<AuthWallDismissResult>;
    cleared: boolean;
    afterSnapshot: SelfhostBrowserSnapshot | null;
    afterWall: AuthWallInfo | null;
  }

  /**
   * One safe-dismiss attempt (dedupe + cap + short-poll) shared by the Issue #111 L2 modal flow
   * and the Issue #112 L3a→L2 interference-overlay clearing loop.
   */
  async function runSafeDismissAttempt(
    session: GatewaySession,
    authWall: AuthWallInfo,
    url: string,
    dismissOptions?: { allowObstruction?: boolean },
  ): Promise<SafeDismissAttempt> {
    const signature = authWallSignature(authWall, url);
    session.authWallDismissAttempted ??= new Set<string>();
    session.authWallClearedSignatures ??= new Set<string>();
    const attempted = session.authWallDismissAttempted;
    const cleared = session.authWallClearedSignatures;
    const count = session.authWallDismissCount ?? 0;
    if (cleared.has(signature)) {
      return {
        dismissed: {
          attempted: false,
          allowed: false,
          clicked: false,
          sameLayerVerified: false,
          outcome: 'skipped',
          reasonCode: 'reappeared',
        },
        cleared: false,
        afterSnapshot: null,
        afterWall: authWall,
      };
    }
    if (attempted.has(signature)) {
      return {
        dismissed: {
          attempted: false,
          allowed: false,
          clicked: false,
          sameLayerVerified: false,
          outcome: 'skipped',
          reasonCode: 'already_attempted',
        },
        cleared: false,
        afterSnapshot: null,
        afterWall: authWall,
      };
    }
    if (count >= AUTH_WALL_MAX_AUTO_DISMISS) {
      return {
        dismissed: {
          attempted: false,
          allowed: false,
          clicked: false,
          sameLayerVerified: false,
          outcome: 'skipped',
          reasonCode: 'capped',
        },
        cleared: false,
        afterSnapshot: null,
        afterWall: authWall,
      };
    }
    attempted.add(signature);
    session.authWallDismissCount = count + 1;
    let detailed: AuthWallDismissResult | undefined;
    if (typeof extras.dismissAuthWallDetailed === 'function') {
      detailed = await extras.dismissAuthWallDetailed
        .call(provider, session.sessionId, dismissOptions)
        .catch(() => undefined);
    } else if (typeof extras.dismissAuthWall === 'function') {
      const clicked = await extras.dismissAuthWall
        .call(provider, session.sessionId)
        .catch(() => false);
      detailed = {
        attempted: true,
        allowed: true,
        clicked: clicked === true,
        clickMode: clicked === true ? 'js' : 'none',
        sameLayerVerified: clicked === true,
        outcome: clicked === true ? 'dismissed' : 'failed',
        ...(clicked === true ? {} : { reasonCode: 'click_failed' }),
      };
    }
    let dismissed: Partial<AuthWallDismissResult> = detailed ?? {
      attempted: false,
      allowed: false,
      clicked: false,
      sameLayerVerified: false,
      outcome: 'failed',
      reasonCode: 'click_failed',
    };
    if (dismissed.clicked === true) {
      const poll = await pollAuthWallCleared(session, {
        checkObstruction: dismissOptions?.allowObstruction === true,
      });
      const baseDetail = {
        attempts: dismissed.attempts ?? 1,
        polls: poll.polls,
        settleMs: AUTH_WALL_DISMISS_SETTLE_MS,
      };
      if (poll.cleared) {
        let after = poll.lastSnapshot;
        if (after === null) after = await snapshotForAuthWall(session);
        if (after !== null && after.authWall === undefined) {
          cleared.add(signature);
          return {
            dismissed: { ...dismissed, ...baseDetail, outcome: 'dismissed' },
            cleared: true,
            afterSnapshot: after,
            afterWall: null,
          };
        }
        cleared.delete(signature);
        if (after === null) {
          return {
            dismissed: {
              ...dismissed,
              ...baseDetail,
              outcome: 'still_present',
              reasonCode: 'snapshot_failed',
              afterKind: authWall.kind,
            },
            cleared: false,
            afterSnapshot: null,
            afterWall: authWall,
          };
        }
        const afterWall = after.authWall ?? authWall;
        const changedKind = afterWall.kind !== authWall.kind;
        return {
          dismissed: {
            ...dismissed,
            ...baseDetail,
            outcome: 'still_present',
            reasonCode: changedKind ? 'changed_kind' : 'still_present',
            afterKind: afterWall.kind,
          },
          cleared: false,
          afterSnapshot: after,
          afterWall,
        };
      }
      return {
        dismissed: {
          ...dismissed,
          ...baseDetail,
          outcome: 'still_present',
          reasonCode: 'settle_timeout',
          afterKind: authWall.kind,
        },
        cleared: false,
        afterSnapshot: null,
        afterWall: authWall,
      };
    }
    return { dismissed, cleared: false, afterSnapshot: null, afterWall: authWall };
  }

  interface AuthWallDiagnosisContext {
    triggers: string[];
    actionFailures?: number;
    obscuredInteractiveRatio?: number;
    extractEmpty?: boolean;
    authCopyMatched?: boolean;
    detector: 'rules+lazy' | 'rules+vision';
    vision?: AuthWallEvidence['vision'];
    dismissResult?: Partial<AuthWallDismissResult>;
    skipLoginDismiss?: boolean;
  }

  function lazyFromDiagnosis(ctx: AuthWallDiagnosisContext): AuthWallEvidence['lazy'] {
    return {
      deferred: true,
      triggers: ctx.triggers,
      candidateTtlMs: AUTH_WALL_PENDING_TTL_MS,
      ...(ctx.actionFailures === undefined ? {} : { actionFailures: ctx.actionFailures }),
      ...(ctx.obscuredInteractiveRatio === undefined
        ? {}
        : { obscuredInteractiveRatio: ctx.obscuredInteractiveRatio }),
      ...(ctx.extractEmpty === undefined ? {} : { extractEmpty: ctx.extractEmpty }),
      ...(ctx.authCopyMatched === undefined ? {} : { authCopyMatched: ctx.authCopyMatched }),
    };
  }

  function pendingAuthWallFor(
    session: GatewaySession,
    currentUrl?: string,
  ): PendingAuthWallCandidate | undefined {
    const pending = session.pendingAuthWall;
    if (pending === undefined) return undefined;
    if (pending.expiresAtMs <= Date.now() || pending.pageVersion !== session.pageVersion) {
      session.pendingAuthWall = undefined;
      return undefined;
    }
    if (
      currentUrl !== undefined &&
      currentUrl !== '' &&
      pending.url !== '' &&
      pending.url !== currentUrl
    ) {
      session.pendingAuthWall = undefined;
      return undefined;
    }
    return pending;
  }

  function storePendingAuthWall(
    session: GatewaySession,
    authWall: AuthWallInfo,
    url: string,
  ): PendingAuthWallCandidate {
    const signature = authWallSignature(authWall, url);
    const now = Date.now();
    const existing = session.pendingAuthWall;
    const keepExisting =
      existing !== undefined &&
      existing.signature === signature &&
      existing.url === url &&
      existing.pageVersion === session.pageVersion &&
      existing.expiresAtMs > now;
    const pending: PendingAuthWallCandidate = keepExisting
      ? { ...existing, authWall, expiresAtMs: now + AUTH_WALL_PENDING_TTL_MS }
      : {
          authWall,
          signature,
          url,
          pageVersion: session.pageVersion,
          createdAtMs: now,
          expiresAtMs: now + AUTH_WALL_PENDING_TTL_MS,
          diagnosisCount: 0,
          triggers: [],
        };
    session.pendingAuthWall = pending;
    return pending;
  }

  async function resolveAuthWallFlow(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
    snapshot: SelfhostBrowserSnapshot | null,
    diagnosis?: AuthWallDiagnosisContext,
  ): Promise<AuthWallFlow> {
    if (snapshot === null || snapshot.authWall === undefined) return { kind: 'none' };
    let current = snapshot;
    let authWall: SelfhostBrowserSnapshot['authWall'] = snapshot.authWall;
    let dismissResult: Partial<AuthWallDismissResult> | undefined = diagnosis?.dismissResult;
    const currentUrlEarly = current.url;
    const urgency = classifyAuthWallUrgency(authWall);

    // Issue #112 L3a: a non-strong wall (edge modal, weak login wall, non-forced QR) is stored as
    // the single deferred candidate instead of interrupting the task. Real blocking is diagnosed
    // later only when an action actually fails or extraction/snapshot is obstructed.
    if (urgency === 'deferred' && diagnosis === undefined) {
      const pending = storePendingAuthWall(session, authWall, currentUrlEarly ?? '');
      const lazy: AuthWallEvidence['lazy'] = {
        deferred: true,
        triggers: [],
        candidateTtlMs: AUTH_WALL_PENDING_TTL_MS,
      };
      const evidence = sanitizeAuthWallEvidence(
        buildAuthWallEvidence(authWall, undefined, { detector: 'rules', lazy }),
      );
      await persistAuthWallEvidence(session.sessionId, evidence);
      void pending;
      return { kind: 'none' };
    }

    // Issue #111 L2 + #112 L3a→L2: auto-dismiss ONLY a no-auth-control login modal that passed
    // its fail-closed gate; strong walls use allowSafeDismiss, L3a obstruction clearing passes its
    // own no-auth-control gate before calling us with `skipLoginDismiss`.
    if (authWall.kind === 'login_modal' && diagnosis?.skipLoginDismiss !== true) {
      if (diagnosis !== undefined && urgency === 'deferred' && diagnosis.dismissResult === undefined) {
        // Vision upgrade path: do not attempt an unrelated dismiss click.
      } else {
        const gate = allowSafeDismiss(authWall, currentUrlEarly);
        if (gate.allowed && authWall.closable) {
          const attempt = await runSafeDismissAttempt(
            session,
            authWall,
            currentUrlEarly ?? '',
          );
          dismissResult = attempt.dismissed;
          if (attempt.cleared && attempt.afterSnapshot !== null) {
            current = attempt.afterSnapshot;
            authWall = attempt.afterSnapshot.authWall;
            bumpPageVersion(session);
            const clearedEvidence = sanitizeAuthWallEvidence(
              buildAuthWallEvidence(snapshot.authWall, dismissResult, {
                ...(diagnosis === undefined
                  ? {}
                  : {
                      detector: diagnosis.detector,
                      lazy: lazyFromDiagnosis(diagnosis),
                      ...(diagnosis.vision === undefined ? {} : { vision: diagnosis.vision }),
                    }),
              }),
            );
            await persistAuthWallEvidence(session.sessionId, clearedEvidence);
            return { kind: 'cleared', snapshot: current };
          }
          if (attempt.afterSnapshot !== null && attempt.afterWall !== null) {
            current = attempt.afterSnapshot;
            authWall = attempt.afterWall;
          }
        } else {
          dismissResult = {
            attempted: false,
            allowed: false,
            clicked: false,
            sameLayerVerified: false,
            outcome: 'skipped',
            reasonCode: gate.reasonCode ?? 'not_allowed',
          };
        }
      }
    }

    if (authWall === undefined) return { kind: 'cleared', snapshot: current };
    const kind = authWall.kind;
    const signals = authWall.signals;
    const closable = authWall.closable;
    const evidenceExtras: BuildEvidenceExtras =
      diagnosis === undefined
        ? {}
        : {
            detector: diagnosis.detector,
            lazy: lazyFromDiagnosis(diagnosis),
            ...(diagnosis.vision === undefined ? {} : { vision: diagnosis.vision }),
          };
    // Evidence merged from the detector candidate + dismiss/outcome, then sanitised once so it
    // can flow to the DB column, the checkpoint and the tool result unchanged.
    const sanitizedEvidence = sanitizeAuthWallEvidence(
      buildAuthWallEvidence(authWall, dismissResult, evidenceExtras),
    );
    const currentUrl = current.url;
    const siteDomain = domainFromUrl(currentUrl);
    const profileKey = explicitProfileKey(claims);

    // Issue #57 M5: slider / captcha are human "安全验证" challenges, not login walls.
    if (kind === 'slider' || kind === 'captcha') {
      // R3 P0-4: a LOW-confidence geometric guess must never park an indefinite human wait.
      if (authWall.confidence === 'low') {
        const notifyKey = currentUrl ?? '';
        if (session.lowConfidenceChallengeNotified !== notifyKey) {
          session.lowConfidenceChallengeNotified = notifyKey;
          try {
            await options.onChallengeDetected?.({
              sessionId: session.sessionId,
              kind,
              ...(authWall.vendor === undefined ? {} : { vendor: authWall.vendor }),
              confidence: 'low',
              ...(authWall.frameUrl === undefined ? {} : { frameUrl: authWall.frameUrl }),
              ...(notifyKey === '' ? {} : { url: notifyKey }),
              ...(siteDomain === undefined ? {} : { siteDomain }),
            });
          } catch {
            // Observability must never break the tool.
          }
        }
        return { kind: 'none' };
      }
      session.challengeSeen = true;
      try {
        await options.onChallengeDetected?.({
          sessionId: session.sessionId,
          kind,
          ...(authWall.vendor === undefined ? {} : { vendor: authWall.vendor }),
          ...(authWall.confidence === undefined ? {} : { confidence: authWall.confidence }),
          ...(authWall.frameUrl === undefined ? {} : { frameUrl: authWall.frameUrl }),
          ...(currentUrl === undefined || currentUrl === '' ? {} : { url: currentUrl }),
          ...(siteDomain === undefined ? {} : { siteDomain }),
        });
      } catch {
        // Observability must never break the pause.
      }
      await captureKeyShot(session, 'login_wall');
      const challengeCheckpoint: ChallengeCheckpoint = {
        checkpointKind: 'challenge',
        checkpointId: '',
        browserSessionId: session.sessionId,
        runId: claims.runId,
        nodeId: claims.nodeId,
        attempt: claims.attempt,
        ...(profileKey === undefined ? {} : { profileKey }),
        reason: `页面出现${AUTH_WALL_KIND_ZH[kind]}，请人工在实时画面完成安全验证后继续`,
        ...(currentUrl === undefined || currentUrl === '' ? {} : { currentUrl }),
        ...(siteDomain === undefined ? {} : { siteDomain }),
        hint: '请在下方实时画面直接拖动完成安全验证，完成后点击「已完成验证，记住信任态并继续」或「仅本次继续」。',
        challengeKind: kind,
        ...(authWall.vendor === undefined ? {} : { vendor: authWall.vendor }),
        ...(authWall.confidence === undefined ? {} : { confidence: authWall.confidence }),
        ...(authWall.frameUrl === undefined ? {} : { frameUrl: authWall.frameUrl }),
        ...(sanitizedEvidence === undefined ? {} : { authWallEvidence: sanitizedEvidence }),
      };
      await persistAuthWallEvidence(session.sessionId, sanitizedEvidence);
      const result = await awaitInterruption({
        session,
        abortOutcome: 'suspended_for_later',
        build: (checkpointId) => {
          challengeCheckpoint.checkpointId = checkpointId;
          return challengeCheckpoint;
        },
      });
      if (
        result.outcome === 'resumed' ||
        result.outcome === 'challenge_solved_trust' ||
        result.outcome === 'challenge_solved_once'
      ) {
        bumpPageVersion(session);
      }
      session.lastAuthWallCheckAtMs = undefined;
      session.lastAuthWallCheckKey = undefined;
      // R1 07: a suspended/terminated challenge wait (page/session closed, navigation aborted) is
      // NOT a human resolution and must never be reported as `challenge_solved_once` telemetry.
      const challengeOutcome = result.outcome;
      const challengeResolved =
        challengeOutcome === 'challenge_solved_trust' ||
        challengeOutcome === 'challenge_solved_once' ||
        challengeOutcome === 'resumed' ||
        challengeOutcome === 'stopped' ||
        challengeOutcome === 'aborted';
      if (challengeResolved) {
        const decision: 'challenge_solved_trust' | 'challenge_solved_once' | 'stopped' =
          challengeOutcome === 'challenge_solved_trust'
            ? 'challenge_solved_trust'
            : challengeOutcome === 'stopped' || challengeOutcome === 'aborted'
              ? 'stopped'
              : 'challenge_solved_once';
        if (decision === 'challenge_solved_trust') {
          session.deviceTrustPersisted = true;
        } else {
          session.suppressDeviceTrustExport = true;
        }
        try {
          await options.onChallengeResolution?.({
            sessionId: session.sessionId,
            method: 'human',
            decision,
            trustSaved: decision === 'challenge_solved_trust',
            ...(authWall.vendor === undefined ? {} : { vendor: authWall.vendor }),
          });
        } catch {
          // Observability must never break the resume.
        }
      }
      return {
        kind: 'paused',
        result: toolResult({
          status: result.outcome,
          challenge: {
            kind,
            ...(authWall.confidence === undefined ? {} : { confidence: authWall.confidence }),
            ...(authWall.vendor === undefined ? {} : { vendor: authWall.vendor }),
            ...(authWall.frameUrl === undefined ? {} : { frameUrl: authWall.frameUrl }),
            ...(sanitizedEvidence === undefined ? {} : { evidence: sanitizedEvidence }),
          },
          ...(currentUrl === undefined || currentUrl === '' ? {} : { url: currentUrl }),
          ...(result.currentUrl === undefined ? {} : { currentUrl: result.currentUrl }),
          message: result.message,
          nextStep:
            '安全验证已由人工处理；请重新调用 browser_snapshot 获取最新元素引用后再继续，不要重复触发同一操作。',
        }),
      };
    }

    await captureKeyShot(session, 'login_wall');
    await persistAuthWallEvidence(session.sessionId, sanitizedEvidence);
    const dismissReasonText = authWallDismissReasonZh(dismissResult?.reasonCode);
    const baseReason = authWallReasonZh(kind);
    const loginReason =
      (diagnosis === undefined ? baseReason : `动作受阻诊断确认页面存在阻断：${baseReason}`) +
      (dismissReasonText === undefined ? '' : `；${dismissReasonText}`);
    const loginHint =
      dismissReasonText === undefined
        ? authWallHintZh(kind)
        : `${authWallHintZh(kind)}（${dismissReasonText}）`;
    const result = await awaitInterruption({
      session,
      abortOutcome: 'suspended_for_later',
      build: (checkpointId): BrowserLoginCheckpoint => ({
        checkpointKind: 'browser_login',
        checkpointId,
        browserSessionId: session.sessionId,
        runId: claims.runId,
        nodeId: claims.nodeId,
        attempt: claims.attempt,
        ...checkpointItemKey(claims),
        ...(profileKey === undefined ? {} : { profileKey }),
        reason: loginReason,
        ...(currentUrl === undefined || currentUrl === '' ? {} : { currentUrl }),
        ...(siteDomain === undefined ? {} : { siteDomain }),
        hint: loginHint,
        ...(sanitizedEvidence === undefined ? {} : { authWallEvidence: sanitizedEvidence }),
      }),
    });
    if (result.outcome === 'resumed') bumpPageVersion(session);
    return {
      kind: 'paused',
      result: toolResult({
        status: result.outcome,
        authWall: {
          kind,
          signals,
          closable,
          ...(sanitizedEvidence === undefined ? {} : { evidence: sanitizedEvidence }),
          ...(dismissResult === undefined ? {} : { dismiss: dismissResult }),
        },
        ...(currentUrl === undefined || currentUrl === '' ? {} : { url: currentUrl }),
        ...(result.currentUrl === undefined ? {} : { currentUrl: result.currentUrl }),
        message: result.message,
        nextStep: AUTH_WALL_NEXT_STEP,
      }),
    };
  }

  function pseudoSnapshot(
    url: string,
    authWall: AuthWallInfo,
  ): SelfhostBrowserSnapshot {
    return {
      url: url === '' ? 'about:blank' : url,
      title: '',
      accessibilityTree: '',
      elements: [],
      authWall,
    } as unknown as SelfhostBrowserSnapshot;
  }

  async function detectCurrentAuthWallForDiagnosis(session: GatewaySession): Promise<{
    wall: AuthWallInfo | null;
    snapshot: SelfhostBrowserSnapshot | null;
  }> {
    if (typeof extras.detectAuthWallForSession === 'function') {
      try {
        const wall = await extras.detectAuthWallForSession(session.sessionId);
        return { wall: wall ?? null, snapshot: null };
      } catch {
        return { wall: null, snapshot: null };
      }
    }
    const snap = await snapshotForAuthWall(session);
    return { wall: snap?.authWall ?? null, snapshot: snap };
  }

  function allowObstructionSafeDismiss(
    authWall: AuthWallInfo,
    url: string,
  ): { allowed: boolean; reasonCode?: string } {
    if (authWall.kind !== 'login_modal') return { allowed: false, reasonCode: 'unsafe_real_wall' };
    const candidate = authWall.evidence?.candidate;
    if (candidate === undefined) return { allowed: false, reasonCode: 'unsafe_real_wall' };
    if (
      candidate.hasVisiblePassword === true ||
      candidate.hasVisibleQr === true ||
      candidate.hasVisibleSso === true ||
      candidate.hasVisibleAuthControl === true ||
      authWallHasVisibleAuthControl(authWall)
    ) {
      return { allowed: false, reasonCode: 'unsafe_real_wall' };
    }
    if (authWallLooksLoginPath(url)) return { allowed: false, reasonCode: 'unsafe_real_wall' };
    if (authWall.closable !== true) return { allowed: false, reasonCode: 'no_control' };
    return { allowed: true };
  }

  function visionEvidenceFromResult(
    result: AuthWallAdjudicationResult,
  ): NonNullable<AuthWallEvidence['vision']> {
    const state =
      result.state !== undefined &&
      ['skipped', 'requested', 'done', 'error', 'unsupported', 'budget'].includes(result.state)
        ? result.state
        : result.errorKind === 'unsupported'
          ? 'unsupported'
          : result.errorKind === 'timeout' ||
              result.errorKind === 'model_error' ||
              result.errorKind === 'parse_error'
            ? 'error'
            : 'done';
    const verdict =
      result.blocking === 'yes'
        ? 'wall'
        : result.blocking === 'no'
          ? 'no_wall'
          : 'uncertain';
    const confidence =
      result.confidence === 'high' ? 1 : result.confidence === 'medium' ? 0.5 : 0.25;
    const vision: NonNullable<AuthWallEvidence['vision']> = {
      requested: result.state !== 'skipped' || result.cached === true,
      state,
      verdict,
      confidence,
      ...(result.screenshotHash === undefined ? {} : { screenshotHash: result.screenshotHash }),
      ...(result.modelId === undefined ? {} : { modelId: result.modelId }),
      ...(result.latencyMs === undefined ? {} : { latencyMs: result.latencyMs }),
      ...(result.tokensIn === undefined ? {} : { tokensIn: result.tokensIn }),
      ...(result.tokensOut === undefined ? {} : { tokensOut: result.tokensOut }),
      ...(result.errorKind === undefined ? {} : { errorKind: result.errorKind }),
    };
    return vision;
  }

  /** Strip query/fragment before a URL enters the vision cache, interval key or callback. */
  function normalizeAuthWallAdjudicationUrl(raw: string): string {
    const text = String(raw ?? '').trim();
    if (text === '') return '';
    try {
      const parsed = new URL(text);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return `${parsed.origin}${parsed.pathname}`;
      }
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
      const cut = text.split(/[?#]/u)[0] ?? '';
      return cut.slice(0, 512);
    }
  }

  function classifyVisionError(error: unknown): AuthWallAdjudicationResult {
    const name = error instanceof Error ? error.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      return {
        blocking: 'unknown',
        confidence: 'low',
        state: 'error',
        errorKind: 'timeout',
      };
    }
    let unsupported = false;
    try {
      unsupported = visionStateForProbeError(error) === 'false';
    } catch {
      unsupported = false;
    }
    return unsupported
      ? {
          blocking: 'unknown',
          confidence: 'low',
          state: 'unsupported',
          errorKind: 'unsupported',
          unsupportedVision: true,
        }
      : {
          blocking: 'unknown',
          confidence: 'low',
          state: 'error',
          errorKind: 'model_error',
        };
  }

  function normalizeVisionOutcome(
    raw: Partial<AuthWallAdjudicationResult> | null | undefined,
    screenshotHash: string,
  ): AuthWallAdjudicationResult {
    const blocking = raw?.blocking === 'yes' || raw?.blocking === 'no' ? raw.blocking : 'unknown';
    const confidence =
      raw?.confidence === 'high' || raw?.confidence === 'medium' ? raw.confidence : 'low';
    return {
      ...(raw ?? {}),
      blocking,
      confidence,
      state: raw?.state ?? 'done',
      screenshotHash: raw?.screenshotHash ?? screenshotHash,
    };
  }

  async function adjudicateAuthWallWithVision(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
    authWall: AuthWallInfo,
    url: string,
  ): Promise<AuthWallAdjudicationResult> {
    const skipped = (
      state: AuthWallAdjudicationResult['state'],
      errorKind?: AuthWallAdjudicationResult['errorKind'],
      extra: Partial<AuthWallAdjudicationResult> = {},
    ): AuthWallAdjudicationResult => ({
      blocking: 'unknown',
      confidence: 'low',
      state,
      ...(errorKind === undefined ? {} : { errorKind }),
      ...extra,
    });
    if (session.authWallVisionUnsupported === true) {
      return skipped('unsupported', 'unsupported', { unsupportedVision: true });
    }
    if (typeof options.adjudicateAuthWall !== 'function') {
      return skipped('skipped');
    }
    if (typeof extras.screenshotForAdjudication !== 'function') {
      return skipped('skipped');
    }
    const timeoutMs = Math.max(
      1,
      options.authWallVisionTimeoutMs ?? AUTH_WALL_VISION_TIMEOUT_MS,
    );
    const stepKey = `${claims.workspaceId}|${claims.runId}|${claims.nodeId}|${claims.itemKey ?? ''}|${claims.attempt}`;
    const stepCalls = (session.authWallVisionStepCalls ??= new Map());
    const stepCount = stepCalls.get(stepKey) ?? 0;
    const totalCalls = session.authWallVisionTotalCalls ?? 0;
    const normalizedUrl = normalizeAuthWallAdjudicationUrl(url) || url;
    const now = Date.now();
    const lastByUrl = (session.authWallVisionLastAtByUrl ??= new Map());
    const previousLastAt = lastByUrl.get(normalizedUrl);
    const stepBudgetExhausted =
      stepCount >= AUTH_WALL_VISION_MAX_PER_STEP ||
      totalCalls >= AUTH_WALL_VISION_MAX_PER_SESSION;
    const urlThrottled =
      previousLastAt !== undefined && now - previousLastAt < AUTH_WALL_VISION_MIN_INTERVAL_MS;
    const cache = (session.authWallVisionCache ??= new Map());
    const hashScreenshot = (base64: string): string =>
      createHash('sha256').update(base64).digest('hex').slice(0, 16);

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(Object.assign(new Error('auth wall vision timeout'), { name: 'TimeoutError' }));
      }, timeoutMs);
    });
    // P0-2: the timeout promise is shared by screenshot + model races; always absorb late
    // rejections so an abort-triggered rejection can never become an unhandled rejection.
    void timeoutPromise.catch(() => undefined);
    const withTimeout = async <T>(work: Promise<T>): Promise<T> => {
      void work.catch(() => undefined);
      return await Promise.race([work, timeoutPromise]);
    };
    const captureScreenshot = async (): Promise<{ base64: string; mimeType: string }> => {
      const screenshotWork = Promise.resolve().then(() =>
        extras.screenshotForAdjudication!.call(provider, session.sessionId),
      );
      return await withTimeout(screenshotWork);
    };

    try {
      // P2-1: budget/throttle-blocked repeats still probe the `(url, screenshotHash)` cache
      // before reporting `budget`, matching the adjudicator's cache-before-budget semantics and
      // avoiding overwriting persisted vision evidence with a spurious budget state.
      if (stepBudgetExhausted || urlThrottled) {
        try {
          const shot = await captureScreenshot();
          if (typeof shot.base64 === 'string' && shot.base64 !== '') {
            const screenshotHash = hashScreenshot(shot.base64);
            const cached = cache.get(`${normalizedUrl}\u0000${screenshotHash}`);
            if (cached !== undefined) return { ...cached, cached: true };
          }
        } catch {
          // Cache-only probe; the budget verdict stands when the screenshot/cache misses.
        }
        return skipped('budget', 'budget');
      }
      // P1-2: reserve budget/throttle synchronously, before the first await. A reservation
      // is rolled back when no model call happens (screenshot failure, cache/in-flight hit).
      stepCalls.set(stepKey, stepCount + 1);
      session.authWallVisionTotalCalls = totalCalls + 1;
      lastByUrl.set(normalizedUrl, now);
      const releaseReservation = (): void => {
        const currentStep = stepCalls.get(stepKey) ?? 1;
        if (currentStep <= 1) stepCalls.delete(stepKey);
        else stepCalls.set(stepKey, currentStep - 1);
        const currentTotal = session.authWallVisionTotalCalls ?? 1;
        session.authWallVisionTotalCalls = Math.max(0, currentTotal - 1);
        if (lastByUrl.get(normalizedUrl) === now) {
          if (previousLastAt === undefined) lastByUrl.delete(normalizedUrl);
          else lastByUrl.set(normalizedUrl, previousLastAt);
        }
      };

      let screenshot: { base64: string; mimeType: string };
      try {
        screenshot = await captureScreenshot();
      } catch (error) {
        releaseReservation();
        return {
          ...classifyVisionError(error),
          screenshotHash: undefined,
        };
      }
      if (typeof screenshot.base64 !== 'string' || screenshot.base64 === '') {
        releaseReservation();
        return skipped('error', 'other');
      }
      const screenshotHash = hashScreenshot(screenshot.base64);
      const cacheKey = `${normalizedUrl}\u0000${screenshotHash}`;
      const cached = cache.get(cacheKey);
      if (cached !== undefined) {
        releaseReservation();
        return { ...cached, cached: true };
      }
      const inFlight = (session.authWallVisionInFlight ??= new Map());
      const existingFlight = inFlight.get(cacheKey);
      if (existingFlight !== undefined) {
        releaseReservation();
        try {
          return await withTimeout(existingFlight);
        } catch (error) {
          return {
            ...classifyVisionError(error),
            screenshotHash,
          };
        }
      }
      const startedAt = Date.now();
      let result: AuthWallAdjudicationResult;
      const run = (async (): Promise<AuthWallAdjudicationResult> => {
        try {
          const rawWork = Promise.resolve().then(() =>
            options.adjudicateAuthWall!({
              sessionId: session.sessionId,
              stepKey,
              url: normalizedUrl,
              screenshotBase64: screenshot.base64,
              mimeType: screenshot.mimeType || BROWSER_SCREENSHOT_MIME,
              screenshotHash,
              kind: authWall.kind,
              confidence: authWall.confidence ?? 'medium',
              ...(authWall.evidence?.candidate?.edge === undefined
                ? {}
                : { edge: authWall.evidence.candidate.edge }),
              ...(authWall.frameUrl === undefined
                ? {}
                : { frameUrl: normalizeAuthWallAdjudicationUrl(authWall.frameUrl) }),
              signals: authWall.signals,
              signal: controller.signal,
              timeoutMs,
            }),
          );
          const raced = await withTimeout(rawWork);
          return normalizeVisionOutcome(
            raced as Partial<AuthWallAdjudicationResult> | null | undefined,
            screenshotHash,
          );
        } catch (error) {
          return {
            ...classifyVisionError(error),
            screenshotHash,
          };
        }
      })();
      inFlight.set(cacheKey, run);
      try {
        result = await run;
      } finally {
        if (inFlight.get(cacheKey) === run) inFlight.delete(cacheKey);
      }
      result = {
        ...result,
        modelId: result.modelId,
        screenshotHash: result.screenshotHash ?? screenshotHash,
        latencyMs: result.latencyMs ?? Math.max(0, Date.now() - startedAt),
      };
      if (
        result.unsupportedVision === true ||
        result.errorKind === 'unsupported' ||
        result.state === 'unsupported'
      ) {
        session.authWallVisionUnsupported = true;
      }
      if (cache.has(cacheKey)) cache.delete(cacheKey);
      cache.set(cacheKey, result);
      while (cache.size > AUTH_WALL_VISION_CACHE_MAX) {
        const oldest = cache.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return result;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Issue #112 P1-1: distinguishes candidates whose obstruction is already confirmed by the
   * deterministic rules layer (readable auth control / non-iframe weak login wall) from truly
   * high-ambiguity candidates (large no-control canvas, weak cross-origin iframe) that only
   * vision can decide. Rules-confirmed candidates must still park with `rules+lazy` when vision
   * is unavailable or degrades; only `blocking=yes + confidence=high` upgrades to `rules+vision`.
   */
  function authWallRulesConfirmBlocking(authWall: AuthWallInfo): boolean {
    if (authWallHasVisibleAuthControl(authWall)) return true;
    if (
      authWall.kind === 'login_wall' &&
      (authWall.frameUrl === undefined || authWall.frameUrl === '') &&
      (authWall.confidence ?? 'medium') !== 'low'
    ) {
      return true;
    }
    return false;
  }

  async function diagnoseAuthWallOnBlock(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
    trigger:
      | 'obscured_action'
      | 'repeated_action_failure'
      | 'extract_empty'
      | 'auth_copy'
      | 'obscured_snapshot',
    detail: {
      actionFailures?: number;
      obscuredInteractiveRatio?: number;
      extractEmpty?: boolean;
      authCopyMatched?: boolean;
      url?: string;
      snapshot?: SelfhostBrowserSnapshot;
    } = {},
  ): Promise<AuthWallFlow> {
    // P1-2: a session runs at most one block diagnosis/park at a time, so concurrent tool
    // calls cannot both pass the per-candidate cap or publish duplicate checkpoints. A wait
    // that is already parked (e.g. a browser_login checkpoint) also suppresses a second park:
    // the duplicate call should fail its action fast rather than queue another human wait.
    if (session.authWallDiagnosisInFlight === true) return { kind: 'none' };
    if (hasPendingInterruptionForSession(session.sessionId)) return { kind: 'none' };
    session.authWallDiagnosisInFlight = true;
    try {
      return await diagnoseAuthWallOnBlockImpl(session, claims, trigger, detail);
    } finally {
      session.authWallDiagnosisInFlight = false;
    }
  }

  async function diagnoseAuthWallOnBlockImpl(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
    trigger:
      | 'obscured_action'
      | 'repeated_action_failure'
      | 'extract_empty'
      | 'auth_copy'
      | 'obscured_snapshot',
    detail: {
      actionFailures?: number;
      obscuredInteractiveRatio?: number;
      extractEmpty?: boolean;
      authCopyMatched?: boolean;
      url?: string;
      snapshot?: SelfhostBrowserSnapshot;
    } = {},
  ): Promise<AuthWallFlow> {
    let currentUrl =
      detail.url ??
      (await extras.currentUrl?.(session.sessionId).catch(() => undefined)) ??
      session.pendingAuthWall?.url ??
      '';
    if (currentUrl === '' && detail.snapshot !== undefined) currentUrl = detail.snapshot.url;
    let pending = pendingAuthWallFor(session, currentUrl === '' ? undefined : currentUrl);
    let detectedSnapshot: SelfhostBrowserSnapshot | null = detail.snapshot ?? null;
    let detectedWall: AuthWallInfo | null | undefined = detail.snapshot?.authWall;

    if (pending === undefined && detectedWall === undefined) {
      const detected = await detectCurrentAuthWallForDiagnosis(session);
      detectedSnapshot = detected.snapshot;
      detectedWall = detected.wall ?? undefined;
    }
    // P0-1: detectAuthWall intentionally returns null for a no-auth promo/interference overlay.
    // On an actual obstruction trigger, run the dedicated obstruction-overlay probe so the
    // L3a→L2 clearing loop is reachable in a real browser.
    if (
      pending === undefined &&
      (detectedWall === undefined || detectedWall === null) &&
      (trigger === 'obscured_action' || trigger === 'obscured_snapshot') &&
      typeof extras.detectObstructionOverlayForSession === 'function'
    ) {
      const obstruction = await extras
        .detectObstructionOverlayForSession(session.sessionId)
        .catch(() => null);
      if (obstruction !== null && obstruction !== undefined) {
        detectedWall = obstruction;
        if (detectedSnapshot === null) {
          detectedSnapshot = pseudoSnapshot(currentUrl, obstruction);
        }
      }
    }
    if (pending === undefined) {
      if (detectedWall === undefined || detectedWall === null) return { kind: 'none' };
      if (classifyAuthWallUrgency(detectedWall) === 'strong') {
        const snap = detectedSnapshot ?? pseudoSnapshot(currentUrl, detectedWall);
        return await resolveAuthWallFlow(session, claims, snap);
      }
      const urlForPending = currentUrl === '' ? (detectedSnapshot?.url ?? '') : currentUrl;
      pending = storePendingAuthWall(session, detectedWall, urlForPending);
    }

    const now = Date.now();
    if (pending.expiresAtMs <= now || pending.pageVersion !== session.pageVersion) {
      session.pendingAuthWall = undefined;
      return { kind: 'none' };
    }
    if (
      pending.lastDiagnosisAtMs !== undefined &&
      pending.lastDiagnosisUrl === currentUrl &&
      now - pending.lastDiagnosisAtMs < AUTH_WALL_DIAGNOSIS_THROTTLE_MS
    ) {
      return { kind: 'none' };
    }
    if (pending.diagnosisCount >= AUTH_WALL_MAX_DIAGNOSIS_PER_CANDIDATE) {
      return { kind: 'none' };
    }
    pending.diagnosisCount += 1;
    pending.lastDiagnosisAtMs = now;
    pending.lastDiagnosisUrl = currentUrl;
    if (!pending.triggers.includes(trigger)) pending.triggers.push(trigger);

    let wall: AuthWallInfo = pending.authWall;
    if (detail.snapshot !== undefined) {
      if (detail.snapshot.authWall !== undefined) wall = detail.snapshot.authWall;
    } else if (detectedSnapshot === null) {
      const detected = await detectCurrentAuthWallForDiagnosis(session);
      detectedSnapshot = detected.snapshot;
      if (detected.wall !== null) wall = detected.wall;
    } else if (detectedSnapshot.authWall !== undefined) {
      wall = detectedSnapshot.authWall;
    }
    pending.authWall = wall;
    const urgency = classifyAuthWallUrgency(wall);
    if (urgency === 'strong') {
      const snap = detectedSnapshot ?? pseudoSnapshot(currentUrl, wall);
      return await resolveAuthWallFlow(session, claims, snap);
    }
    if (urgency === 'none') return { kind: 'none' };

    const baseContext: AuthWallDiagnosisContext = {
      triggers: [...pending.triggers],
      ...(detail.actionFailures === undefined ? {} : { actionFailures: detail.actionFailures }),
      ...(detail.obscuredInteractiveRatio === undefined
        ? {}
        : { obscuredInteractiveRatio: detail.obscuredInteractiveRatio }),
      ...(detail.extractEmpty === undefined ? {} : { extractEmpty: detail.extractEmpty }),
      ...(detail.authCopyMatched === undefined
        ? {}
        : { authCopyMatched: detail.authCopyMatched }),
      detector: 'rules+lazy',
    };

    // Issue #112 L3a→L2: a no-auth-control, same-layer-closable interference/promo overlay is
    // really clicked through the B1 L2 engine and short-polled; failure degrades to a park.
    if (trigger === 'obscured_action' || trigger === 'obscured_snapshot') {
      const gate = allowObstructionSafeDismiss(wall, currentUrl);
      if (gate.allowed) {
        const attempt = await runSafeDismissAttempt(session, wall, currentUrl, {
          allowObstruction: true,
        });
        if (attempt.cleared && attempt.afterSnapshot !== null) {
          const lazy = lazyFromDiagnosis(baseContext);
          const evidence = sanitizeAuthWallEvidence(
            buildAuthWallEvidence(wall, attempt.dismissed, {
              detector: 'rules+lazy',
              lazy,
            }),
          );
          await persistAuthWallEvidence(session.sessionId, evidence);
          session.pendingAuthWall = undefined;
          bumpPageVersion(session);
          return { kind: 'cleared', snapshot: attempt.afterSnapshot };
        }
        const afterWall = attempt.afterWall ?? wall;
        const dismissedForL3a: Partial<AuthWallDismissResult> =
          attempt.dismissed.reasonCode === 'settle_timeout'
            ? { ...attempt.dismissed, reasonCode: 'still_present' }
            : attempt.dismissed;
        const context: AuthWallDiagnosisContext = {
          ...baseContext,
          dismissResult: dismissedForL3a,
          skipLoginDismiss: true,
        };
        const snap = attempt.afterSnapshot ?? pseudoSnapshot(currentUrl, afterWall);
        return await resolveAuthWallFlow(session, claims, snap, context);
      }
      if (
        wall.kind === 'login_modal' &&
        wall.evidence?.candidate !== undefined &&
        wall.closable !== true &&
        gate.reasonCode === 'no_control'
      ) {
        const context: AuthWallDiagnosisContext = {
          ...baseContext,
          dismissResult: {
            attempted: false,
            allowed: false,
            clicked: false,
            sameLayerVerified: false,
            outcome: 'skipped',
            reasonCode: 'no_control',
          },
          skipLoginDismiss: true,
        };
        return await resolveAuthWallFlow(
          session,
          claims,
          pseudoSnapshot(currentUrl, wall),
          context,
        );
      }
    }

    // Issue #112 L3b: only high-ambiguity edge candidates reach vision. Rules-confirmed
    // candidates still park with `rules+lazy` when vision is unavailable or degrades; only
    // `blocking=yes + confidence=high` upgrades the park evidence to `rules+vision`.
    const supportsVision = effectiveSupportsVision(claims);
    const ambiguous = shouldAdjudicateWithVision(wall, {
      supportsVision: 'unknown',
      url: currentUrl,
    });
    const hasAdjudicator = typeof options.adjudicateAuthWall === 'function';
    const rulesConfirm = authWallRulesConfirmBlocking(wall);
    const visionAttempted = ambiguous && hasAdjudicator && supportsVision !== 'false';
    if (ambiguous && visionAttempted) {
      const outcome = await adjudicateAuthWallWithVision(session, claims, wall, currentUrl);
      const visionEvidence = visionEvidenceFromResult(outcome);
      const lazy = lazyFromDiagnosis(baseContext);
      if (
        outcome.state === 'done' &&
        outcome.blocking === 'yes' &&
        outcome.confidence === 'high'
      ) {
        const context: AuthWallDiagnosisContext = {
          ...baseContext,
          detector: 'rules+vision',
          vision: visionEvidence,
          skipLoginDismiss: true,
        };
        return await resolveAuthWallFlow(
          session,
          claims,
          pseudoSnapshot(currentUrl, wall),
          context,
        );
      }
      if (rulesConfirm) {
        const context: AuthWallDiagnosisContext = {
          ...baseContext,
          detector: 'rules+lazy',
          vision: visionEvidence,
          skipLoginDismiss: true,
        };
        return await resolveAuthWallFlow(
          session,
          claims,
          pseudoSnapshot(currentUrl, wall),
          context,
        );
      }
      const evidence = sanitizeAuthWallEvidence(
        buildAuthWallEvidence(wall, undefined, {
          detector: 'rules+lazy',
          lazy,
          vision: visionEvidence,
        }),
      );
      await persistAuthWallEvidence(session.sessionId, evidence);
      return { kind: 'none' };
    }

    // No vision path at all (`supportsVision=false`, no adjudicator injected, or not an
    // ambiguous candidate): L3a rules conclusion parks regardless of whether an adjudicator
    // exists, so production wiring cannot swallow the rule-layer park.
    const rulesContext: AuthWallDiagnosisContext = {
      ...baseContext,
      detector: 'rules+lazy',
      ...(supportsVision === 'false' ? { vision: { requested: false, state: 'skipped' } } : {}),
      skipLoginDismiss: true,
    };
    return await resolveAuthWallFlow(
      session,
      claims,
      pseudoSnapshot(currentUrl, wall),
      rulesContext,
    );
  }

  async function noteActionFailureAndDiagnose(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
    toolName: string,
    reason: string,
  ): Promise<AuthWallFlow> {
    const url =
      (await extras.currentUrl?.(session.sessionId).catch(() => undefined)) ??
      session.pendingAuthWall?.url ??
      '';
    const key = `${session.pageVersion}|${url}`;
    if (session.actionFailureKey === key) {
      session.actionFailureCount = (session.actionFailureCount ?? 0) + 1;
    } else {
      session.actionFailureKey = key;
      session.actionFailureCount = 1;
    }
    const count = session.actionFailureCount ?? 1;
    if (reason === 'obscured') {
      const flow = await diagnoseAuthWallOnBlock(session, claims, 'obscured_action', {
        actionFailures: count,
        url,
      });
      if (flow.kind !== 'none') return flow;
    }
    if (count >= 2 && pendingAuthWallFor(session, url === '' ? undefined : url) !== undefined) {
      const flow = await diagnoseAuthWallOnBlock(session, claims, 'repeated_action_failure', {
        actionFailures: count,
        url,
      });
      if (flow.kind !== 'none') return flow;
    }
    void toolName;
    return { kind: 'none' };
  }

  function noteActionSuccess(session: GatewaySession): void {
    session.actionFailureKey = undefined;
    session.actionFailureCount = 0;
  }

  async function maybeDiagnoseObscuredSnapshot(
    session: GatewaySession,
    claims: BrowserMcpTokenClaims,
    snapshot: SelfhostBrowserSnapshot,
  ): Promise<AuthWallFlow> {
    const elements = Array.isArray(snapshot.elements) ? snapshot.elements : [];
    const inViewport = elements.filter(
      (element) => element.inViewport === true && element.visible !== false,
    );
    if (inViewport.length < 2) return { kind: 'none' };
    const obscured = inViewport.filter(
      (element) =>
        typeof element.obscuredBy === 'string' && element.obscuredBy.trim() !== '',
    );
    if (obscured.length < 2) return { kind: 'none' };
    const ratio = obscured.length / inViewport.length;
    if (ratio < 0.5) return { kind: 'none' };
    return diagnoseAuthWallOnBlock(session, claims, 'obscured_snapshot', {
      obscuredInteractiveRatio: ratio,
      url: snapshot.url,
      snapshot,
    });
  }

  async function runTool(
    name: string,
    args: Record<string, unknown>,
    claims: BrowserMcpTokenClaims,
  ): Promise<Record<string, unknown>> {
    if (name === 'request_human_login') {
      const session = await ensureSession(claims);
      const reason = asString(args.reason) ?? 'login required';
      const currentUrl = asString(args.currentUrl);
      const hint = asString(args.hint);
      const siteDomain = domainFromUrl(currentUrl);
      const profileKey = explicitProfileKey(claims);
      const result = await awaitInterruption({
        session,
        abortOutcome: 'suspended_for_later',
        build: (checkpointId): BrowserLoginCheckpoint => ({
          checkpointKind: 'browser_login',
          checkpointId,
          browserSessionId: session.sessionId,
          runId: claims.runId,
          nodeId: claims.nodeId,
          attempt: claims.attempt,
          ...checkpointItemKey(claims),
          ...(profileKey === undefined ? {} : { profileKey }),
          reason,
          ...(currentUrl === undefined ? {} : { currentUrl }),
          ...(siteDomain === undefined ? {} : { siteDomain }),
          ...(hint === undefined ? {} : { hint }),
        }),
      });
      if (result.outcome === 'resumed') bumpPageVersion(session);
      return toolResult({
        status: result.outcome,
        ...(result.currentUrl === undefined ? {} : { currentUrl: result.currentUrl }),
        message: result.message,
      });
    }

    const session = await ensureSession(claims);
    switch (name) {
      case 'browser_goto': {
        const url = asString(args.url);
        if (url === undefined) return toolResult('browser_goto requires a url', true);
        await maybeInjectSiteSession(session, claims, url);
        // Issue #57 M3 final wiring: the first `goto` is where a session created without a
        // profile start URL first reveals its target site, so resolve and hand over that
        // site rule's trust-cookie allowlist here rather than at creation.
        applyTrustCookieDomainsForUrl(session, claims, url);
        const waitUntil = asString(args.waitUntil);
        const result: BrowserActionResult = await gotoProvider.goto(
          session.sessionId,
          url,
          typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
          waitUntil === 'load' ||
            waitUntil === 'domcontentloaded' ||
            waitUntil === 'networkidle' ||
            waitUntil === 'commit'
            ? waitUntil
            : undefined,
        );
        bumpPageVersion(session);
        // Issue #25 Cap2: a goto can land straight on a login wall / modal / captcha / QR /
        // slider. Detect it deterministically, try one close, else pause for a human login.
        const gotoWallFlow = await resolveAuthWallFlow(
          session,
          claims,
          await snapshotForAuthWall(session),
        );
        if (gotoWallFlow.kind === 'paused') return gotoWallFlow.result;
        return toolResult(result);
      }
      case 'browser_snapshot': {
        const snapshotOptions = {
          includeScreenshot: args.includeScreenshot === true,
          ...(args.mode === 'structured' ? { mode: 'structured' as const } : {}),
        };
        const snapshot =
          extras.snapshot !== undefined
            ? await extras.snapshot.call(provider, session.sessionId, snapshotOptions)
            : await provider.snapshot(session.sessionId, {
                includeScreenshot: snapshotOptions.includeScreenshot,
              });
        const wallFlow = await resolveAuthWallFlow(session, claims, snapshot);
        if (wallFlow.kind === 'paused') return wallFlow.result;
        const effectiveAfterWall =
          wallFlow.kind === 'cleared'
            ? (wallFlow.snapshot as SelfhostBrowserSnapshot)
            : (snapshot as SelfhostBrowserSnapshot);
        const snapshotBlockFlow = await maybeDiagnoseObscuredSnapshot(
          session,
          claims,
          effectiveAfterWall,
        );
        if (snapshotBlockFlow.kind === 'paused') return snapshotBlockFlow.result;
        const effective =
          snapshotBlockFlow.kind === 'cleared'
            ? (snapshotBlockFlow.snapshot as SelfhostBrowserSnapshot)
            : effectiveAfterWall;
        const { screenshotBase64, ...rest } = effective;
        // Issue #26: surface tier-sorted truncation so the model knows the cap was hit and
        // that top-layer/off-screen elements were prioritised rather than silently dropped.
        const payload: Record<string, unknown> = { ...rest };
        if (rest.elementsTruncated === true) {
          payload['notice'] =
            '元素数量超出上限，已按顶层弹窗/视口内优先排序后截断；如需更多元素请滚动或关闭弹窗后重新获取页面快照。';
        }
        // Issue #32 P0-1: same-page dedup for snapshots (including mode:'structured'). The
        // provider reuses its previous snapshot generation when the interactive-ref
        // fingerprint is unchanged, so refs already returned earlier stay valid while this
        // payload is suppressed. `snapshotId`/refs are deliberately part of the hash: a
        // rotated generation can never be swallowed. The screenshot bytes are hashed too,
        // so a changed canvas/video frame still returns a fresh image.
        const snapshotKey = `browser_snapshot|${snapshotOptions.mode ?? 'text'}|screenshot=${String(snapshotOptions.includeScreenshot)}`;
        const snapshotHash = createHash('sha256')
          .update(JSON.stringify(payload))
          .update('\u0000')
          .update(typeof screenshotBase64 === 'string' ? screenshotBase64 : '')
          .digest('hex');
        if (isDuplicateCapture(session, snapshotKey, snapshotHash)) {
          return toolResult(duplicateCaptureHint('browser_snapshot'));
        }
        if (typeof screenshotBase64 === 'string' && screenshotBase64 !== '') {
          return toolResult(payload, false, [
            { type: 'image', data: screenshotBase64, mimeType: BROWSER_SCREENSHOT_MIME },
          ]);
        }
        return toolResult(payload);
      }
      case 'browser_click_at': {
        if (effectiveSupportsVision(claims) === 'false') {
          return toolResult(
            {
              status: 'rejected',
              reason: 'vision_unsupported',
              message:
                '当前模型不支持识图，browser_click_at 仅对具备识图能力的模型开放；请改用 browser_snapshot 获取元素引用（ref）后调用 browser_click。',
            },
            true,
          );
        }
        const rawX = args['x'];
        const rawY = args['y'];
        if (!isValidNormalizedPoint(rawX, rawY)) {
          return toolResult(
            'browser_click_at 需要归一化坐标 x、y（0 到 1 之间，基准为当前视口截图）',
            true,
          );
        }
        if (extras.clickAt === undefined) {
          return toolResult('当前浏览器提供方不支持坐标点击', true);
        }
        const denied = await guardSensitiveAction(
          session,
          claims,
          { point: { x: rawX as number, y: rawY as number } },
          '点击',
        );
        if (denied !== undefined) return toolResult(denied);
        let coordinateResult: BrowserActionResult;
        try {
          coordinateResult = await extras.clickAt.call(
            provider,
            session.sessionId,
            rawX as number,
            rawY as number,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const { reason } = classifyBrowserActionError(message);
          const blockFlow = await noteActionFailureAndDiagnose(
            session,
            claims,
            'browser_click_at',
            reason,
          );
          if (blockFlow.kind === 'paused') return blockFlow.result;
          if (blockFlow.kind === 'cleared') {
            return toolResult({
              status: 'cleared',
              reason: 'overlay_dismissed',
              message: '已安全关闭遮挡浮层，请重试刚才的操作。',
              previousFailure: message,
            });
          }
          return toolResult(
            {
              status: 'failed',
              reason: 'action_failed',
              message,
              nextStep:
                '请重新调用 browser_screenshot 查看当前画面，或用 browser_snapshot 获取 ref 后使用 browser_click。',
            },
            true,
          );
        }
        noteActionSuccess(session);
        bumpPageVersion(session);
        const clickAtRecheck = await recheckAuthWallAfterAction(session, claims);
        if (clickAtRecheck.kind === 'paused') return clickAtRecheck.result;
        if (coordinateResult.newTab !== undefined) {
          return toolResult({
            ...coordinateResult,
            notice:
              coordinateResult.notice ??
              `页面打开了新标签页（${coordinateResult.newTab.title || coordinateResult.newTab.url}），可使用 browser_switch_tab 切换`,
          });
        }
        return toolResult(coordinateResult);
      }
      case 'browser_click': {
        const target = targetOf(args);
        const denied = await guardSensitiveAction(session, claims, target, '点击');
        if (denied !== undefined) return toolResult(denied);
        let result: BrowserActionResult;
        try {
          const pacingUrl = await extras.currentUrl?.(session.sessionId).catch(() => undefined);
          // R3 P1-7: pacing now lives inside the provider's `click`, so a `ref` target is paced
          // exactly like a `selector` one. OFF passes no options (identical to the old call).
          if (pacingEnabledFor(session, pacingUrl)) {
            const pacedClick = provider.click as unknown as (
              sessionId: string,
              target: { ref?: string; selector?: string },
              options?: { humanize?: boolean },
            ) => Promise<BrowserActionResult>;
            result = await pacedClick.call(provider, session.sessionId, target, { humanize: true });
          } else {
            result = await provider.click(session.sessionId, target);
          }
        } catch (error) {
          // Issue #26: quick-fail diagnosis in Chinese (stale ref / obscured / missing), instead
          // of making the model wait for a 10s actionability timeout or guess a CSS class.
          const message = error instanceof Error ? error.message : String(error);
          const { reason, nextStep } = classifyBrowserActionError(message);
          const blockFlow = await noteActionFailureAndDiagnose(
            session,
            claims,
            'browser_click',
            reason,
          );
          if (blockFlow.kind === 'paused') return blockFlow.result;
          if (blockFlow.kind === 'cleared') {
            return toolResult({
              status: 'cleared',
              reason: 'overlay_dismissed',
              message: '已安全关闭遮挡浮层，请重试刚才的操作。',
              previousFailure: message,
            });
          }
          return toolResult(
            {
              status: 'failed',
              reason,
              message,
              nextStep,
            },
            true,
          );
        }
        noteActionSuccess(session);
        bumpPageVersion(session);
        const clickRecheck = await recheckAuthWallAfterAction(session, claims);
        if (clickRecheck.kind === 'paused') return clickRecheck.result;
        if (result.newTab !== undefined) {
          return toolResult({
            ...result,
            notice:
              result.notice ??
              `页面打开了新标签页（${result.newTab.title || result.newTab.url}），可使用 browser_switch_tab 切换`,
          });
        }
        return toolResult(result);
      }
      case 'browser_fill': {
        const value = typeof args.value === 'string' ? args.value : '';
        const target = targetOf(args);
        if (args.pressEnter === true) {
          const denied = await guardSensitiveAction(session, claims, target, '在输入框按回车提交');
          if (denied !== undefined) return toolResult(denied);
        }
        let result: BrowserActionResult;
        try {
          const pacingUrl = await extras.currentUrl?.(session.sessionId).catch(() => undefined);
          // R3 P1-7: pacing now lives inside the provider's `fill`, so a `ref` target is paced
          // exactly like a `selector` one. OFF omits `humanize` (identical to the old call).
          const fillOptions: { clear?: boolean; pressEnter?: boolean; humanize?: boolean } = {
            ...(typeof args.clear === 'boolean' ? { clear: args.clear } : {}),
            ...(typeof args.pressEnter === 'boolean' ? { pressEnter: args.pressEnter } : {}),
            ...(pacingEnabledFor(session, pacingUrl) ? { humanize: true } : {}),
          };
          const submitFill = provider.fill as unknown as (
            sessionId: string,
            target: { ref?: string; selector?: string },
            value: string,
            options?: { clear?: boolean; pressEnter?: boolean; humanize?: boolean },
          ) => Promise<BrowserActionResult>;
          result = await submitFill.call(
            provider,
            session.sessionId,
            target,
            value,
            fillOptions,
          );
        } catch (error) {
          // Issue #26 P2-4: browser_fill quick-fails with the same structured
          // `{ status, reason, nextStep }` shape as browser_click, instead of a bare throw.
          const message = error instanceof Error ? error.message : String(error);
          const { reason, nextStep } = classifyBrowserActionError(message);
          const blockFlow = await noteActionFailureAndDiagnose(
            session,
            claims,
            'browser_fill',
            reason,
          );
          if (blockFlow.kind === 'paused') return blockFlow.result;
          if (blockFlow.kind === 'cleared') {
            return toolResult({
              status: 'cleared',
              reason: 'overlay_dismissed',
              message: '已安全关闭遮挡浮层，请重试刚才的操作。',
              previousFailure: message,
            });
          }
          return toolResult({ status: 'failed', reason, message, nextStep }, true);
        }
        noteActionSuccess(session);
        bumpPageVersion(session);
        const fillRecheck = await recheckAuthWallAfterAction(session, claims);
        if (fillRecheck.kind === 'paused') return fillRecheck.result;
        return toolResult(result);
      }
      case 'browser_file_upload': {
        const target = targetOf(args);
        const rawPaths = Array.isArray(args.paths) ? args.paths : [];
        const paths = rawPaths.filter((entry): entry is string => typeof entry === 'string' && entry !== '');
        if (paths.length === 0) {
          return toolResult('browser_file_upload 需要非空的 paths 数组', true);
        }
        // Only a sandbox-workspace path is allowed: an absolute host path (e.g. /etc/passwd)
        // or any `..` traversal is rejected before it can reach the provider.
        for (const path of paths) {
          if (!isSafeSandboxFilePath(path)) {
            return toolResult(
              `拒绝访问 ${path}：browser_file_upload 仅允许沙箱工作区（/workspace/）内的可读文件路径，且禁止路径穿越与宿主路径。`,
              true,
            );
          }
        }
        if (extras.setInputFiles === undefined) {
          return toolResult('当前浏览器提供方不支持文件上传（setInputFiles 未实现）', true);
        }
        if (options.resolveSharedAssetPaths === undefined) {
          return toolResult(
            '当前环境未配置共享素材映射，无法安全地把沙箱文件解析为可上传的宿主文件（浏览器文件上传不可用）',
            true,
          );
        }
        // Map each sandbox path to a host file the browser provider can read. The resolver
        // (control plane) only ever returns this run's uploaded shared assets; a missing map
        // or a bad path throws a Chinese error and never reads an arbitrary host path.
        let hostPaths: string[];
        try {
          hostPaths = await options.resolveSharedAssetPaths({
            workspaceId: session.claims.workspaceId,
            runId: session.claims.runId,
            nodeId: session.claims.nodeId,
            sandboxPaths: paths,
          });
        } catch (error) {
          return toolResult(error instanceof Error ? error.message : String(error), true);
        }
        if (!Array.isArray(hostPaths) || hostPaths.length !== paths.length) {
          return toolResult('共享素材解析失败：解析结果与请求文件数量不一致', true);
        }
        let result: BrowserActionResult;
        try {
          result = await extras.setInputFiles.call(provider, session.sessionId, target, hostPaths);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const { reason, nextStep } = classifyBrowserActionError(message);
          return toolResult({ status: 'failed', reason, message, nextStep }, true);
        }
        return toolResult(result);
      }
      case 'browser_extract': {
        const rawMode = asString(args.mode);
        const mode =
          rawMode === 'markdown' || rawMode === 'links' || rawMode === 'table_json' || rawMode === 'cards'
            ? rawMode
            : 'text';
        const selector = asString(args.selector);
        const maxChars = typeof args.maxChars === 'number' ? args.maxChars : undefined;
        let result: { content: string; truncated: boolean; url: string };
        try {
          result = await provider.extract({
            sessionId: session.sessionId,
            ...(selector === undefined ? {} : { selector }),
            mode,
            ...(maxChars === undefined ? {} : { maxChars }),
          });
        } catch (error) {
          // Issue #32: never leak the raw `querySelector` SyntaxError; return a structured
          // Chinese correction the model can act on in one step.
          const raw = error instanceof Error ? error.message : String(error);
          if (raw.startsWith('选择器 ') || /querySelector|is not a valid selector|SyntaxError|selector/iu.test(raw)) {
            const message = raw.startsWith('选择器 ') ? raw : buildSelectorCorrectionMessage(selector);
            return toolResult(
              {
                status: 'failed',
                reason: 'invalid_selector',
                message,
                nextStep: SELECTOR_CORRECTION_NEXT_STEP,
              },
              true,
            );
          }
          return toolResult(
            { status: 'failed', reason: 'extract_failed', message: raw },
            true,
          );
        }
        // Issue #112 L3a: restricted auth copy or an empty extraction with a pending candidate
        // / login-path URL triggers block diagnosis; a legal empty list page never false-alarms.
        const contentText = typeof result.content === 'string' ? result.content : '';
        const authCopyMatched = AUTH_WALL_AUTH_COPY_RE.test(contentText);
        const extractEmpty = contentText.trim() === '';
        const pendingForExtract = pendingAuthWallFor(
          session,
          result.url === '' ? undefined : result.url,
        );
        const extractTrigger =
          authCopyMatched
            ? 'auth_copy'
            : extractEmpty && (pendingForExtract !== undefined || authWallLooksLoginPath(result.url))
              ? 'extract_empty'
              : undefined;
        if (extractTrigger !== undefined) {
          const extractFlow = await diagnoseAuthWallOnBlock(session, claims, extractTrigger, {
            extractEmpty,
            authCopyMatched,
            url: result.url,
          });
          if (extractFlow.kind === 'paused') return extractFlow.result;
          if (extractFlow.kind === 'cleared') {
            return toolResult({
              status: 'cleared',
              reason: 'overlay_dismissed',
              message: '已安全关闭遮挡浮层，请重新提取页面内容。',
              url: result.url,
            });
          }
        }
        // Issue #32: deterministic same-page dedup. Identical parameters on the same
        // pageVersion whose returned content hashes the same collapse to a short Chinese
        // hint; changed content (dynamic page, version not advanced) still returns fresh.
        const key = `browser_extract|${mode}|${selector ?? ''}|${String(maxChars ?? 'default')}`;
        const hash = createHash('sha256')
          .update(`${result.content}\u0000${String(result.truncated)}\u0000${result.url}`)
          .digest('hex');
        if (isDuplicateCapture(session, key, hash)) {
          return toolResult(duplicateCaptureHint('browser_extract'));
        }
        return toolResult(result);
      }
      case 'browser_scroll': {
        const direction = asString(args.direction);
        if (
          direction !== 'down' &&
          direction !== 'up' &&
          direction !== 'top' &&
          direction !== 'bottom'
        ) {
          return toolResult('browser_scroll 需要 direction（down/up/top/bottom）', true);
        }
        if (extras.scroll === undefined) return toolResult('当前浏览器提供方不支持滚动页面', true);
        // Standard and human-paced scrolling now share one provider path (same target, same
        // measurement). Pacing only tells the provider to wheel at the resolved hit point.
        const scrollUrl = await extras.currentUrl?.(session.sessionId).catch(() => undefined);
        const humanize =
          (direction === 'down' || direction === 'up') && pacingEnabledFor(session, scrollUrl);
        const result: BrowserScrollResult = await extras.scroll.call(provider, session.sessionId, {
          direction,
          ...(typeof args.amount === 'number' ? { amount: args.amount } : {}),
          // Preserve an explicit selector even when blank/whitespace: a blank explicit selector
          // must be reported as selector_not_found, never silently fall back to the window.
          ...(typeof args.selector === 'string' ? { selector: args.selector } : {}),
          ...(typeof args.maxScrolls === 'number' ? { maxScrolls: args.maxScrolls } : {}),
          ...(humanize ? { humanize: true } : {}),
        });
        bumpPageVersion(session);
        return toolResult(result);
      }
      case 'browser_press_key': {
        const key = asString(args.key);
        if (key === undefined) return toolResult('browser_press_key 需要 key', true);
        if (extras.pressKey === undefined) return toolResult('当前浏览器提供方不支持键盘按键', true);
        const modifiers = Array.isArray(args.modifiers)
          ? args.modifiers.filter((entry): entry is string => typeof entry === 'string')
          : undefined;
        let result: BrowserActionResult;
        try {
          result = await extras.pressKey.call(provider, session.sessionId, key, modifiers);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const { reason, nextStep } = classifyBrowserActionError(message);
          const blockFlow = await noteActionFailureAndDiagnose(
            session,
            claims,
            'browser_press_key',
            reason,
          );
          if (blockFlow.kind === 'paused') return blockFlow.result;
          if (blockFlow.kind === 'cleared') {
            return toolResult({
              status: 'cleared',
              reason: 'overlay_dismissed',
              message: '已安全关闭遮挡浮层，请重试刚才的操作。',
              previousFailure: message,
            });
          }
          return toolResult({ status: 'failed', reason, message, nextStep }, true);
        }
        noteActionSuccess(session);
        bumpPageVersion(session);
        const pressRecheck = await recheckAuthWallAfterAction(session, claims);
        if (pressRecheck.kind === 'paused') return pressRecheck.result;
        return toolResult(result);
      }
      case 'browser_wait': {
        const mode = asString(args.mode);
        if (mode !== 'selector' && mode !== 'text' && mode !== 'networkidle' && mode !== 'timeout') {
          return toolResult('browser_wait 需要 mode（selector/text/networkidle/timeout）', true);
        }
        if (extras.waitFor === undefined) return toolResult('当前浏览器提供方不支持等待条件', true);
        const result = await extras.waitFor.call(provider, session.sessionId, {
          mode,
          ...(asString(args.value) === undefined ? {} : { value: asString(args.value) }),
          ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
        });
        return toolResult(result);
      }
      case 'browser_back': {
        if (extras.back === undefined) return toolResult('当前浏览器提供方不支持后退', true);
        const result = await extras.back.call(provider, session.sessionId);
        bumpPageVersion(session);
        return toolResult(result);
      }
      case 'browser_forward': {
        if (extras.forward === undefined) return toolResult('当前浏览器提供方不支持前进', true);
        const result = await extras.forward.call(provider, session.sessionId);
        bumpPageVersion(session);
        return toolResult(result);
      }
      case 'browser_hover': {
        if (extras.hover === undefined) return toolResult('当前浏览器提供方不支持悬停', true);
        return toolResult(
          await extras.hover.call(provider, session.sessionId, targetOf(args)),
        );
      }
      case 'browser_select': {
        const values = Array.isArray(args.values)
          ? args.values.filter((entry): entry is string => typeof entry === 'string')
          : [];
        if (values.length === 0) return toolResult('browser_select 需要 values 数组', true);
        if (extras.select === undefined) return toolResult('当前浏览器提供方不支持下拉选择', true);
        const result = await extras.select.call(provider, session.sessionId, targetOf(args), values);
        bumpPageVersion(session);
        return toolResult(result);
      }
      case 'browser_tabs': {
        if (extras.tabs === undefined) return toolResult('当前浏览器提供方不支持标签页', true);
        return toolResult(await extras.tabs.call(provider, session.sessionId));
      }
      case 'browser_switch_tab': {
        const tabId = asString(args.tabId);
        if (tabId === undefined) return toolResult('browser_switch_tab 需要 tabId', true);
        if (extras.switchTab === undefined) {
          return toolResult('当前浏览器提供方不支持切换标签页', true);
        }
        const result = await extras.switchTab.call(provider, session.sessionId, tabId);
        bumpPageVersion(session);
        return toolResult(result);
      }
      case 'browser_screenshot': {
        if (extras.screenshot === undefined) {
          return toolResult('当前浏览器提供方不支持页面截图', true);
        }
        const clip =
          typeof args.clip === 'object' && args.clip !== null
            ? (args.clip as Record<string, unknown>)
            : undefined;
        const hasClip =
          clip !== undefined &&
          typeof clip['x'] === 'number' &&
          typeof clip['y'] === 'number' &&
          typeof clip['width'] === 'number' &&
          typeof clip['height'] === 'number';
        const wantsAnnotate = args.annotate === true;
        const annotationAllowed = effectiveSupportsVision(claims) !== 'false';
        const annotate = wantsAnnotate && annotationAllowed;
        let shot: BrowserScreenshotResult;
        try {
          shot = await extras.screenshot.call(provider, session.sessionId, {
            ...(args.fullPage === true ? { fullPage: true } : {}),
            ...(typeof args.scale === 'number' ? { scale: args.scale } : {}),
            ...(annotate ? { annotate: true } : {}),
            ...(hasClip
              ? {
                  clip: {
                    x: clip['x'] as number,
                    y: clip['y'] as number,
                    width: clip['width'] as number,
                    height: clip['height'] as number,
                  },
                }
              : {}),
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (annotate) {
            const noSnapshot = /browser_snapshot/u.test(message);
            return toolResult(
              {
                status: 'failed',
                reason: noSnapshot ? 'no_snapshot' : 'screenshot_failed',
                message,
                ...(noSnapshot
                  ? {
                      nextStep:
                        '请先调用 browser_snapshot 获取元素引用（ref），再使用 browser_screenshot({annotate:true}) 获取 SoM 编号截图。',
                    }
                  : {}),
              },
              true,
            );
          }
          throw error;
        }
        const metadata =
          wantsAnnotate && !annotationAllowed
            ? {
                ...shot.metadata,
                annotationSkipped: true,
                notice:
                  '当前模型未探测为支持识图，已跳过 SoM 视觉编号标注；请改用 browser_snapshot 获取结构化 ref 或查看原始截图。',
              }
            : shot.metadata;
        return toolResult(metadata, false, [
          {
            type: 'image',
            data: shot.base64,
            mimeType: shot.metadata.mimeType || BROWSER_SCREENSHOT_MIME,
          },
        ]);
      }
      case 'request_sensitive_action': {
        const reason = asString(args.reason) ?? '高危操作需要确认';
        const action = asString(args.action) ?? reason;
        const target = asString(args.target);
        const currentUrl = await extras.currentUrl?.(session.sessionId).catch(() => undefined);
        const siteDomain = domainFromUrl(currentUrl);
        const profileKey = explicitProfileKey(claims);
        const result = await awaitInterruption({
          session,
          abortOutcome: 'cancel',
          build: (checkpointId): SensitiveActionCheckpoint => ({
            checkpointKind: 'sensitive_action',
            checkpointId,
            browserSessionId: session.sessionId,
            runId: claims.runId,
            nodeId: claims.nodeId,
            attempt: claims.attempt,
            ...checkpointItemKey(claims),
            ...(profileKey === undefined ? {} : { profileKey }),
            reason,
            action,
            ...(target === undefined ? {} : { targetSite: target }),
            ...(target === undefined && siteDomain !== undefined ? { targetSite: siteDomain } : {}),
            ...(siteDomain === undefined ? {} : { siteDomain }),
            ...(currentUrl === undefined ? {} : { currentUrl }),
            intent: reason,
            elementSummary: action,
          }),
        });
        if (result.outcome === 'approve') {
          recordSensitiveApproval(session.sessionId, action);
          return toolResult({ status: 'approved', message: result.message });
        }
        return toolResult({ status: 'denied', message: result.message });
      }
      default:
        return toolResult(`unknown tool: ${name}`, true);
    }
  }

  async function handleMessage(
    raw: unknown,
    claims: BrowserMcpTokenClaims,
  ): Promise<Record<string, unknown> | null> {
    if (typeof raw !== 'object' || raw === null) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
    }
    const message = raw as { id?: unknown; method?: unknown; params?: unknown };
    const id = message.id;
    const method = typeof message.method === 'string' ? message.method : undefined;

    // A notification (no id) is acknowledged with no body.
    if (method !== undefined && id === undefined) return null;
    if (method === undefined) return null; // a stray response; nothing to do
    if (id === undefined || (typeof id !== 'string' && typeof id !== 'number')) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid id' } };
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'secondloop-browser-gateway', version: '1.0.0' },
          instructions: instructionsForClaims(plainEnvByJob.get(claimIdentity(claims))?.env),
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') {
      const tools =
        effectiveSupportsVision(claims) === 'false'
          ? TOOL_DEFINITIONS.filter((tool) => tool.name !== 'browser_click_at')
          : TOOL_DEFINITIONS;
      return { jsonrpc: '2.0', id, result: { tools } };
    }
    if (method === 'tools/call') {
      const params = (message.params ?? {}) as { name?: unknown; arguments?: unknown };
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs =
        typeof params.arguments === 'object' && params.arguments !== null
          ? (params.arguments as Record<string, unknown>)
          : {};
      // JSON-RPC ids are client-local. Concurrent clients may use the same number.
      const toolCallId = liveToolIds.has(String(id)) ? randomUUID() : String(id);
      liveToolIds.add(toolCallId);
      try {
        const result = await executeTool(toolName, toolArgs, claims, toolCallId);
        return { jsonrpc: '2.0', id, result };
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: scrubRunText(claims.runId, redact(text)) }],
            isError: true,
          },
        };
      } finally {
        liveToolIds.delete(toolCallId);
      }
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `method not found: ${method}` },
    };
  }

  function unauthorized(): Response {
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    );
  }

  return {
    async handleHttpRequest(request: Request): Promise<Response> {
      if (request.method === 'GET') {
        // No server-to-client stream: the client treats 405 as "no GET stream" and moves on.
        return new Response('method not allowed', { status: 405, headers: { allow: 'POST, DELETE' } });
      }
      if (request.method === 'DELETE') {
        // A session teardown must be authenticated too: an unauthenticated DELETE would let
        // anyone who can reach the port drop a running browser mid-login.
        const header = request.headers.get('authorization') ?? '';
        const token = /^Bearer\s+(.+)$/iu.exec(header.trim())?.[1]?.trim() ?? '';
        if ((await verifyToken(token)) === null) return unauthorized();
        return new Response(null, { status: 204 });
      }
      if (request.method !== 'POST') {
        return new Response('method not allowed', { status: 405 });
      }
      const header = request.headers.get('authorization') ?? '';
      const token = /^Bearer\s+(.+)$/iu.exec(header.trim())?.[1]?.trim() ?? '';
      const claims = await verifyToken(token);
      if (claims === null) return unauthorized();

      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }

      if (Array.isArray(body)) {
        const responses: Array<Record<string, unknown>> = [];
        for (const entry of body) {
          const response = await handleMessage(entry, claims);
          if (response !== null) responses.push(response);
        }
        if (responses.length === 0) return new Response(null, { status: 202 });
        return new Response(JSON.stringify(responses), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      const response = await handleMessage(body, claims);
      if (response === null) return new Response(null, { status: 202 });
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },

    issueToken(params: IssueBrowserMcpTokenParams) {
      const claims: BrowserMcpTokenClaims = {
        version: 1,
        actorId: params.actorId,
        workspaceId: params.workspaceId,
        runId: params.runId,
        nodeId: params.nodeId,
        ...(params.itemKey === undefined || params.itemKey === ''
          ? {}
          : { itemKey: params.itemKey }),
        attempt: params.attempt,
        ...(params.profileKey === undefined ? {} : { profileKey: params.profileKey }),
        ...(params.profileBinding === undefined ? {} : { profileBinding: params.profileBinding }),
        allowedDomains: params.allowedDomains,
        ...(params.egress === undefined ? {} : { egress: params.egress }),
        ...(params.humanizePacing === undefined ? {} : { humanizePacing: params.humanizePacing }),
        ...(params.pacingDomains === undefined ? {} : { pacingDomains: params.pacingDomains }),
        ...(params.trustCookieDomains === undefined
          ? {}
          : { trustCookieDomains: params.trustCookieDomains }),
        ...(params.trustCookieDomainsByPattern === undefined
          ? {}
          : { trustCookieDomainsByPattern: params.trustCookieDomainsByPattern }),
        supportsVision: normalizeVisionCapability(params.supportsVision ?? fallbackSupportsVision),
        expiresAtSec: Math.floor(Date.now() / 1000) + (params.ttlSec ?? tokenTtlSec),
      };
      // P1-5: register the step's plain env vars in control-plane memory keyed by the job
      // identity, instead of embedding them in the (header-carried) token.
      const jobIdentity = claimIdentity(claims);
      if (params.plainEnv !== undefined && Object.keys(params.plainEnv).length > 0) {
        plainEnvByJob.set(jobIdentity, { env: { ...params.plainEnv }, claims });
      } else {
        plainEnvByJob.delete(jobIdentity);
      }
      const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
      return {
        token: `${TOKEN_PREFIX}.${encoded}.${signPayload(encoded)}`,
        expiresAt: new Date(claims.expiresAtSec * 1000).toISOString(),
      };
    },

    resumePendingLogin(sessionId: string, currentUrl?: string) {
      const result = resolvePendingLoginImpl(sessionId, {
        ...(currentUrl === undefined ? {} : { currentUrl }),
      });
      return result.status === 'resumed';
    },

    matchPendingLogin(sessionId: string, requestedCheckpointId?: string) {
      return matchPendingLoginImpl(sessionId, requestedCheckpointId);
    },

    resolvePendingLogin(sessionId, options) {
      return resolvePendingLoginImpl(sessionId, options);
    },

    resolveInterruption(sessionId, checkpointIdOrKind, outcome, extra) {
      return resolveInterruptionImpl(sessionId, checkpointIdOrKind, outcome, extra);
    },

    pendingAccountSelectionCandidates(sessionId, checkpointIdOrKind) {
      let found: PendingInterruption | undefined;
      if (checkpointIdOrKind === undefined || checkpointIdOrKind === '') {
        found = [...pendingInterruptions.values()].find(
          (entry) => entry.sessionId === sessionId && entry.kind === 'account_selection',
        );
      } else {
        const byKey = pendingInterruptions.get(`${sessionId}:${checkpointIdOrKind}`);
        found =
          byKey !== undefined && byKey.kind === 'account_selection'
            ? byKey
            : [...pendingInterruptions.values()].find(
                (entry) => entry.sessionId === sessionId && entry.kind === 'account_selection',
              );
      }
      if (found === undefined) return null;
      return [...(found.candidateProfileKeys ?? [])];
    },

    requestOperatorTakeover(sessionId: string) {
      return requestOperatorTakeoverImpl(sessionId);
    },

    recordUserInput(sessionId: string) {
      recordUserInputImpl(sessionId);
    },

    isInteractiveAllowed(sessionId: string) {
      return isInteractiveAllowedImpl(sessionId);
    },

    hasToolInFlight(sessionId: string) {
      return hasToolInFlightImpl(sessionId);
    },

    abortSessionInterruptions(sessionId: string, reason: string) {
      abortSessionInterruptionsImpl(sessionId, reason);
    },

    markSessionReopened(sessionId: string) {
      markSessionReopenedImpl(sessionId);
    },

    markChallengeWatch(sessionId: string, watch: 'normal' | 'aggressive' = 'aggressive') {
      return markChallengeWatchImpl(sessionId, watch);
    },

    async releaseJobSession(workspaceId, runId, nodeId, attempt, reason, itemKey) {
      let released = false;
      // R2-P2-2: `issueToken` fills `plainEnvByJob` before any browser session exists, so a job
      // that signs a token but fails/aborts before its first browser tool call has no entry in
      // `sessions` to clean up through. Clear it directly by its own job identity so it does
      // not linger in control-plane memory until process restart. `attempt === 0` means "any
      // attempt" (matching the session loop below), so clear every attempt for this job.
      //
      // Matching is on the stored claims rather than on a string prefix (review P0-4): the
      // identity now carries the item key, so a prefix that stopped at the node would also match
      // a sibling item's env entry.
      const matchesJob = (
        claims: BrowserMcpTokenClaims,
        compareItem: boolean,
      ): boolean => {
        if (claims.workspaceId !== workspaceId) return false;
        if (claims.runId !== runId) return false;
        if (claims.nodeId !== nodeId) return false;
        if (compareItem && itemKey !== undefined && (claims.itemKey ?? '') !== itemKey) {
          return false;
        }
        if (attempt > 0 && claims.attempt !== attempt) return false;
        return true;
      };
      for (const [identity, entry] of [...plainEnvByJob.entries()]) {
        if (!matchesJob(entry.claims, true)) continue;
        plainEnvByJob.delete(identity);
      }
      // R2 02: an explicit release invalidates any recoverable OS-close binding of the job too,
      // so a later markSessionReopened cannot resurrect the released session.
      deleteRecoverableBindingsForJob((bindingClaims) =>
        matchesJob(bindingClaims, itemKey !== undefined),
      );
      // A create still waiting in the concurrency queue for this job must stop instead of
      // starting a container after the job has already ended.
      for (const [identity, controller] of [...creatingAborts.entries()]) {
        const claims = creatingClaims.get(identity);
        if (claims === undefined) continue;
        if (!matchesJob(claims, true)) continue;
        creatingAborts.delete(identity);
        controller.abort();
      }
      for (const [identity, session] of [...sessions.entries()]) {
        // Without an item key the match stays node-wide, which is what the abort routes want:
        // they derive the attempt from an event log that can lag the live job, and leaking a
        // container is worse than a permissive match.
        if (!matchesJob(session.claims, itemKey !== undefined)) continue;
        markSessionClosed(identity, session);
        sessions.delete(identity);
        options.clearAuthWallAdjudicatorSession?.(session.sessionId);
        plainEnvByJob.delete(identity);
        // A waiter would otherwise stay parked for the whole human-login window on a
        // container that is already gone. Resolve every pending interruption of the session.
        for (const [key, pending] of [...pendingInterruptions.entries()]) {
          if (pending.sessionId !== session.sessionId) continue;
          pendingInterruptions.delete(key);
          // An explicit operator abort is a terminal answer, not "try again later": resolving
          // it as `suspended_for_later` would let the step re-publish a `checkpoint_waiting
          // {suspended:true}` event right after the abort route cleared the checkpoint.
          const aborted = reason === 'login_aborted_by_operator';
          pending.resolve({
            outcome: aborted ? 'aborted' : 'suspended_for_later',
            message: aborted
              ? '操作员放弃了等待，浏览器会话已释放。'
              : '浏览器会话已释放，可稍后继续。',
          });
        }
        sensitiveApprovals.delete(session.sessionId);
        injectedDomains.delete(session.sessionId);
        // Issue #57 M5 / R3 P0-5: a clean teardown exports device trust for every public-web
        // session, UNLESS the operator declined to remember (once/stop), the operator path
        // already wrote the same domain (trust-now), or this is an abnormal/abort teardown.
        if (shouldExportDeviceTrustOnRelease(session, reason)) {
          await exportDeviceTrustOnRelease(session).catch(() => undefined);
        }
        await provider.releaseSession(session.sessionId, reason).catch(() => undefined);
        released = true;
      }
      return released;
    },

    async captureStepShots(params) {
      const session = findSessionByIdentity(
        params.workspaceId,
        params.runId,
        params.nodeId,
        params.attempt,
        params.itemKey,
      );
      if (session === undefined) return;
      // Skip a dead page or an already closed/aborted session instead of waiting on a
      // screenshot that cannot succeed.
      if (session.pageCrashed === true) return;
      const handle = await provider.getSession(session.sessionId).catch(() => null);
      if (
        handle === null ||
        handle.status === 'closed' ||
        handle.status === 'releasing' ||
        handle.status === 'failed'
      ) {
        return;
      }
      const kind: KeyScreenshotKind = params.status === 'succeeded' ? 'final' : 'failure';
      await captureKeyShot(session, kind);
    },

    setSupportsVision(supportsVision: 'true' | 'false' | 'unknown') {
      fallbackSupportsVision = normalizeVisionCapability(supportsVision);
    },

    listSessions() {
      return [...sessions.values()].map((session) => ({
        sessionId: session.sessionId,
        workspaceId: session.claims.workspaceId,
        runId: session.claims.runId,
        nodeId: session.claims.nodeId,
        ...(session.claims.itemKey === undefined ? {} : { itemKey: session.claims.itemKey }),
        attempt: session.claims.attempt,
      }));
    },

    async cleanup() {
      for (const [identity, session] of [...sessions.entries()]) markSessionClosed(identity, session);
      for (const pending of pendingInterruptions.values()) {
        pending.resolve({
          outcome: 'suspended_for_later',
          message: '浏览器网关正在关闭，等待已中止。',
        });
      }
      pendingInterruptions.clear();
      for (const controller of creatingAborts.values()) controller.abort();
      creatingAborts.clear();
      for (const session of [...sessions.values()]) {
        options.clearAuthWallAdjudicatorSession?.(session.sessionId);
        await provider.releaseSession(session.sessionId, 'gateway_cleanup').catch(() => undefined);
      }
      sessions.clear();
      plainEnvByJob.clear();
      sensitiveApprovals.clear();
      injectedDomains.clear();
      recoverableBindings.clear();
      humanPauseFences.clear();
    },
  };
}
