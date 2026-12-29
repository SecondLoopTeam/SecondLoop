import { randomBytes, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { stat, realpath } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { basename, isAbsolute, resolve as resolvePath, sep } from 'node:path';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type ElementHandle,
  type Frame,
  type Locator,
  type JSHandle,
  type Page,
} from 'playwright-core';
import type {
  AccessibleNameSource,
  AuthWallEvidence,
  AuthWallInfo,
  AuthWallKind,
  BrowserActionResult,
  BrowserExtractMode,
  BrowserExtractParams,
  BrowserLiveViewTicket,
  BrowserLocalNetworkMode,
  BrowserNewTabInfo,
  BrowserPageSnapshot,
  BrowserPointerPayload,
  BrowserProviderCapabilities,
  BrowserProviderPort,
  BrowserScreenshotMetadata,
  BrowserSessionHandle,
  BrowserSessionMode,
  BrowserSessionStatus,
  BrowserSnapshotCard as CoreBrowserSnapshotCard,
  CreateBrowserSessionParams,
  DeviceProfileParams,
  BrowserWindowLifecycleState,
  BrowserWindowState,
  DesktopBrowserWindowPort,
  ShowBrowserWindowOptions,
  IssueLiveViewTicketParams,
  ProxyEgressSelection,
  ProxyRuleView,
  SerializedBrowserState,
} from '@secondloop/core';
import {
  BROWSER_SCREENSHOT_MIME,
  isBlockedHostLikelyInternal,
  matchesAllowedDomain,
  normalizeHostname,
  registrableDomain,
  sanitizeAuthWallEvidence,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { browserSessions } from '@secondloop/db/schema';
import { eq, and, gt, sql } from 'drizzle-orm';
import type { DockerEngine, ContainerSpec } from './docker.js';
import {
  createLocalAccessController,
  type LocalAccessDecision,
  type LocalAccessRequest,
} from './browser-local-access.js';
import {
  type ScrollInPageResult,
  readScrollDocTokenInPage,
  scrollInPage,
  scrollStatusMessage,
  type ScrollCandidateSummary,
  type ScrollDirection,
  type ScrollInPageParams,
  type ScrollStatus,
  type ScrollTargetSummary,
} from './browser-scroll-target.js';
import {
  egressTierFor,
  guardEgressTarget,
  type EgressResolver,
  type EgressTier,
} from './egress-guard.js';
import {
  EGRESS_DEFAULT_CONTAINER_PORT,
  EGRESS_DEFAULT_RELAY_HOST,
  EGRESS_DEFAULT_RELAY_PORT,
  EGRESS_HOST_GATEWAY_ENTRY,
  type EgressMode,
} from './egress-protocol.js';
import { routingForSession, type EgressRelay, type EgressSessionPolicy } from './egress-relay.js';
import {
  createLiveViewTicketAuthority,
  createSessionStallMonitor,
  createCdpStallProbe,
  type CdpProbeSender,
  type FrameStallState,
  type LiveViewFrameHealth,
  type LiveViewTicketAuthority,
  type LiveViewTicketClaims,
  type SessionStallMonitor,
  type StallWindowState,
} from './browser-live-view.js';
import {
  accumulateFrameOffsets,
  collectCardsInPage,
  collectSnapshotInPage,
  createSnapshotGeneration,
  cssPointToNormalized,
  isInViewport,
  isRefStale,
  normalizedToCssPoint,
  offsetRect,
  type CollectSnapshotOptions,
  type CollectSnapshotResult,
  type Offset,
  type RawSnapshotElement,
  type SnapshotRect,
} from './browser-snapshot.js';
import {
  annotateScreenshotWithSom,
  collectLiveSomElementsInPage,
  isValidNormalizedPoint,
  resolveSomLabel,
  type LiveSomElement,
  type ScreenshotTransform,
} from './browser-som.js';

/**
 * `BrowserProviderPort` for the self-hosted Playwright/Chromium runtime.
 *
 * One browser session = one container, because the Phase 0 PoC proved a single container is
 * a single browser and a second session silently replaces the first. Isolation, memory
 * reclamation and the concurrency ceiling are therefore properties of the container
 * scheduler here, not of Chromium.
 *
 * The browser container's CDP endpoint is bound to a random `127.0.0.1` host port only. A
 * Skill sandbox shares neither the host loopback nor a Docker network with it, so the only
 * way to reach the browser is the control-plane MCP gateway — the physical half of the
 * zero-key boundary.
 *
 * 4/4 login state survives a container recreate because it is exported as
 * `storageState({ indexedDB: true })` (cookies incl. HttpOnly + localStorage + IndexedDB
 * with any custom keyPath) plus a per-origin `sessionStorage` map reinjected through an init
 * script — the exact combination the PoC measured at 4/4.
 *
 * Issue #20 generalises the runtime beyond the original six actions: multiple tabs per
 * session, a wider action set (scroll / key press / wait / history / hover / select /
 * screenshot), an enriched snapshot, on-demand local-network access (with an in-container
 * loopback TCP relay so `localhost` keeps its Origin/Host/TLS) and a fail-closed hard block
 * for cloud metadata, internal service names and SecondLoop's own infrastructure ports.
 */

const BROWSER_ROLE_LABEL = 'secondloop.role=browser-session';

/** Host-side infrastructure ports that must never be reachable through the browser. */
const DEFAULT_BLOCKED_LOCAL_PORTS: readonly number[] = [
  3000, // control plane API default
  3080, // compose app
  3099, // dev API
  5174, // Vite dev web
  5432, // Postgres default
  55432, // dev Postgres
  8288, // Inngest default
  9222, // Chromium CDP inside the container
  9223, // CDP forwarder inside the container
];

/**
 * Static infrastructure ports a browser session must never reach on this host (Issue #57 R4
 * P1-2). The control-plane egress relay port stays blocked even while no relay session is live
 * (the relay keeps listening once started), and the in-container SOCKS5 entry port (1080) is
 * infrastructure too — neither depends on having an active relay session.
 */
export function browserStaticBlockedPorts(params: {
  blockedLocalPorts?: readonly number[];
  relayPort?: number;
  envBlockedPorts?: readonly number[];
} = {}): number[] {
  const ports = new Set<number>([
    ...DEFAULT_BLOCKED_LOCAL_PORTS,
    ...(params.blockedLocalPorts ?? []),
    ...(params.envBlockedPorts ?? []),
    params.relayPort ?? EGRESS_DEFAULT_RELAY_PORT,
    EGRESS_DEFAULT_CONTAINER_PORT,
  ]);
  return [...ports].filter((port) => Number.isInteger(port) && port > 0 && port <= 65535);
}

/**
 * The viewport every session gets when the caller does not ask for another one.
 *
 * Named because three separate contracts depend on it: the SoM label coordinates, the Live
 * Watch click mapping, and the browser container's whitelisted window geometry. It is also
 * the viewport a `DeviceProfileParams.screen` is *not* allowed to change: `screen` only tells
 * the page how big the desktop is, the emulated viewport stays this rectangle so a marker
 * drawn at (x, y) is at the same (x, y) for the operator.
 */
export const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;

/** The concrete options object `browser.newContext` accepts (the overloads widen it to `| undefined`). */
type BrowserContextOptions = NonNullable<Parameters<Browser['newContext']>[0]>;

/**
 * The context options for one session, as a pure function.
 *
 * Split out of `buildContext` so the one property that matters for zero regression — an
 * absent `deviceProfile` produces *exactly* today's options object, byte for byte — can be
 * asserted in a unit test without a browser or a container.
 *
 * Every field is applied only when it was supplied: an empty string or a partial profile must
 * not turn into `locale: ''` (which would blank the language) or `undefined` keys (which some
 * Playwright versions treat as an explicit override).
 *
 * Precedence note (measured against 1.55 + Chrome 159): `locale` also makes Playwright set the
 * browser's `Accept-Language`, and that wins over `extraHTTPHeaders`. So sending both
 * `locale: 'zh-CN'` and `acceptLanguage: 'zh-CN,zh;q=0.9'` yields the header `zh-CN`;
 * `acceptLanguage` on its own arrives verbatim. Both are still forwarded because a caller that
 * needs the exact q-list can omit `locale` and get it.
 */
export function buildContextOptions(
  viewport: { width: number; height: number },
  initialState: SerializedBrowserState | undefined,
  deviceProfile: DeviceProfileParams | undefined,
): BrowserContextOptions {
  const contextOptions: BrowserContextOptions = { viewport };
  if (initialState !== undefined) {
    // `SerializedBrowserState.storageState` is the same payload Playwright emits; the core
    // type widens cookie fields to `Record<string, unknown>` on purpose (zero Node
    // dependency), so re-narrow it here where the concrete Playwright shape is required.
    contextOptions.storageState = initialState.storageState as unknown as typeof contextOptions.storageState;
  }
  if (deviceProfile === undefined) return contextOptions;
  if (deviceProfile.locale !== undefined && deviceProfile.locale !== '') {
    contextOptions.locale = deviceProfile.locale;
  }
  if (deviceProfile.timezoneId !== undefined && deviceProfile.timezoneId !== '') {
    contextOptions.timezoneId = deviceProfile.timezoneId;
  }
  if (deviceProfile.deviceScaleFactor !== undefined && deviceProfile.deviceScaleFactor > 0) {
    contextOptions.deviceScaleFactor = deviceProfile.deviceScaleFactor;
  }
  if (deviceProfile.colorScheme !== undefined) {
    contextOptions.colorScheme = deviceProfile.colorScheme;
  }
  if (deviceProfile.screen !== undefined) {
    // Only `window.screen`; the emulated viewport is unchanged on purpose (see
    // DEFAULT_VIEWPORT). Stretching the viewport to the screen size would move every SoM
    // box and every Live Watch click point.
    contextOptions.screen = { width: deviceProfile.screen.width, height: deviceProfile.screen.height };
  }
  if (deviceProfile.acceptLanguage !== undefined && deviceProfile.acceptLanguage !== '') {
    contextOptions.extraHTTPHeaders = {
      ...(contextOptions.extraHTTPHeaders ?? {}),
      'Accept-Language': deviceProfile.acceptLanguage,
    };
  }
  return contextOptions;
}

/**
 * Merge the provider's default device profile with a caller's (Issue #57 M6B).
 *
 * Top-level shallow merge, caller wins; `undefined` fields on the caller side never erase a
 * default. The provider still returns `undefined` when both sides are absent, keeping the
 * pre-M6B context options byte-for-byte.
 */
export function resolveSessionDeviceProfile(
  defaults: DeviceProfileParams | undefined,
  overrides: DeviceProfileParams | undefined,
): DeviceProfileParams | undefined {
  if (defaults === undefined) return overrides;
  if (overrides === undefined) return defaults;
  const definedOverrides = Object.fromEntries(
    Object.entries(overrides).filter(([, value]) => value !== undefined),
  ) as DeviceProfileParams;
  return { ...defaults, ...definedOverrides };
}

/**
 * The relay policy for one session, built from the session's frozen egress spec plus the
 * workspace site rules (Issue #57 R6 follow-up adds the per-rule `remoteDnsFor`).
 */
export function buildEgressSessionPolicy(params: {
  sessionId: string;
  workspaceId: string;
  egress: CreateBrowserSessionParams['egress'];
  rules: readonly ProxyRuleView[];
  allowedDomains: readonly string[];
}): EgressSessionPolicy {
  const spec = params.egress;
  const kind = spec?.kind ?? 'direct';
  return {
    sessionId: params.sessionId,
    workspaceId: params.workspaceId,
    routing: routingForSession({
      egressKind: kind,
      ...(spec?.targetId === undefined ? {} : { targetId: spec.targetId }),
      rules: params.rules,
    }),
    ...(spec?.subjectKey === undefined ? {} : { subjectKey: spec.subjectKey }),
    // Issue #57 R4 P0-2: the session's explicit domain scope travels with the relay policy
    // too, so a proxied CONNECT can never leave the profile's allowlist.
    ...(params.allowedDomains.length === 0
      ? {}
      : { allowedDomains: params.allowedDomains }),
    remoteDns: spec?.remoteDns === true,
    remoteDnsFor: buildRemoteDnsFor(spec?.remoteDns === true, params.rules),
  };
}

/**
 * Build the relay's per-rule `remoteDns` resolver from rules annotated by `deps.ts`
 * (each rule carries `remoteDns: <its route resolves DNS remotely>`; see
 * `resolveTargetRemoteDns`). A rule-free workspace keeps the session-level answer.
 */
export function buildRemoteDnsFor(
  defaultRemoteDns: boolean,
  rules: readonly (ProxyRuleView & { remoteDns?: boolean })[],
): (selection: ProxyEgressSelection) => boolean | undefined {
  const byRuleId = new Map<string, boolean>();
  for (const rule of rules) byRuleId.set(rule.id, rule.remoteDns === true);
  return (selection) => {
    if (selection.kind === 'direct') return false;
    if (selection.ruleId !== null) {
      return byRuleId.has(selection.ruleId) ? byRuleId.get(selection.ruleId) : undefined;
    }
    return defaultRemoteDns;
  };
}

/**
 * Issue #183 R1/R2 14: reject a frozen egress policy the local seam cannot honour BEFORE launch.
 *
 * A local Chromium runs on the host network with no in-container relay, so it cannot route
 * through a node/pool proxy, resolve DNS at a remote proxy, or apply workspace per-site proxy
 * rules. Silently ignoring those and connecting direct would leak the host's real egress IP.
 * Pure `direct` with no remote DNS / no unsupported rules stays fully usable.
 */
export function assertLocalEgressSupported(
  egress: CreateBrowserSessionParams['egress'],
): void {
  if (egress === undefined) return;
  if (egress.kind !== 'direct') {
    throw new Error(
      '本机（local）浏览器不支持冻结的代理出口策略（node/pool）；请改用 docker 适配器或设置 direct 出口后重试',
    );
  }
  const snapshot = egress as {
    kind?: string;
    remoteDns?: boolean;
    mode?: string;
    rules?: readonly unknown[];
    ruleSetVersion?: string;
  };
  if (egress.remoteDns === true) {
    throw new Error(
      '本机（local）浏览器不支持远程 DNS 解析的代理出口策略；请改用 docker 适配器或保持 direct 直连后重试',
    );
  }
  if (snapshot.mode === 'relay') {
    throw new Error(
      '本机（local）浏览器不支持按站点规则分流的代理出口（relay）；请改用 docker 适配器或保持 direct 直连后重试',
    );
  }
  if (Array.isArray(snapshot.rules) && snapshot.rules.length > 0) {
    throw new Error(
      '本机（local）浏览器不支持工作区代理/站点出口规则；请改用 docker 适配器或清空站点规则后重试',
    );
  }
}

export type BrowserWaitUntil = 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
export interface BrowserTabInfo {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
}

export interface BrowserSnapshotElement {
  ref: string;
  role: string;
  name: string;
  tag: string;
  inputType?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  /** Where `name` came from (Issue #30 accname order); absent on older providers. */
  nameSource?: AccessibleNameSource;
  /** Raw aria-label when it differs from `name`. */
  ariaLabel?: string;
  /** Raw title attribute when non-empty and different from `name`. */
  title?: string;
  /** Bounding box in CSS viewport pixels, top-page relative (Issue #26). */
  rect?: { x: number; y: number; width: number; height: number };
  inViewport?: boolean;
  visible?: boolean;
  obscuredBy?: string;
  clickable?: boolean;
  /** Serialized frame path for a same-origin/accessible iframe element (Issue #26). */
  frame?: string;
}

export interface BrowserSnapshotFrame {
  path: string;
  url: string;
  title: string;
  text: string;
}

/** One card/list item; the core contract carries metrics/labels/groupBy/ref (Issue #30). */
export type BrowserSnapshotCard = CoreBrowserSnapshotCard;

export interface SelfhostBrowserSnapshot extends BrowserPageSnapshot {
  elements: BrowserSnapshotElement[];
  /** Visible text budget the snapshot was capped to. */
  visibleText?: string;
  /** Summary of every tab in the session, so the agent can see popups/tabs it opened. */
  tabs?: BrowserTabInfo[];
  /** Visible iframe content (same- and cross-origin via Playwright frames), depth ≤ 2. */
  frames?: BrowserSnapshotFrame[];
  /** Optional structured card list (mode: 'structured'). */
  cards?: BrowserSnapshotCard[];
  /** Bounded summary of the CDP accessibility tree (DOM extraction stays the fallback). */
  axSummary?: string;
  /** Bounded Playwright ariaSnapshot of the detected list container (Issue #30). */
  semanticOutline?: string;
  truncated?: boolean;
  /** True when the element pool exceeded the cap and was truncated after tier sorting (Issue #26). */
  elementsTruncated?: boolean;
}

export interface BrowserScrollOptions {
  direction: 'down' | 'up' | 'top' | 'bottom';
  /** Pixels for down/up; defaults to one viewport height. */
  amount?: number;
  /** Optional CSS selector of a scrollable container. */
  selector?: string;
  /** For `bottom`: how many successive scrolls to try for infinite lists. */
  maxScrolls?: number;
  /**
   * Light human pacing (site-scoped, global default OFF): move the pointer to the target's
   * visible hit point and scroll with a real wheel, then measure the same target. The
   * programmatic (OFF) path is byte-for-byte the previous fast path.
   */
  humanize?: boolean;
}

export interface BrowserScrollResult {
  url: string;
  title: string;
  scrollY: number;
  scrollHeight: number;
  viewportHeight: number;
  /**
   * Whether the content actually changed across the scroll (the document grew or different
   * visible text). This is the real "did scrolling make progress?" signal the harness's
   * result-state no-progress guard needs: a repeated scroll that appends rows flips this
   * true, while a scroll pinned at the bottom of a dead page keeps it false.
   */
  contentChanged: boolean;
  /**
   * A bounded (\u2264300 char) summary of the scroll target's visible text. Its change — or
   * its stability — is a second, content-level progress signal independent of scrollHeight.
   */
  visibleSummary: string;
  /** Whether the target's real scroll offset changed during this call. */
  moved: boolean;
  /** Signed change in the target's scroll offset (px); 0 when nothing moved. */
  delta: number;
  /** Target scroll offset before the call (px). */
  before: number;
  /** Target scroll offset after the call (px). */
  after: number;
  atTop: boolean;
  atBottom: boolean;
  /**
   * Resolution outcome. `ok` moved a real scroll target; `selector_not_found` means the
   * explicit selector missed (and the window was NOT substituted); `ambiguous_scroll_containers`
   * means several containers qualified and none was guessed; `already_at_boundary` /
   * `not_scrollable` explain a no-op.
   */
  status: ScrollStatus;
  /** Which element (or the window) the step targeted, when one was resolved. */
  target?: ScrollTargetSummary;
  /** Scrollable pixels left in the requested direction after the call. */
  remaining?: number;
  /** Operator/model-facing Chinese explanation for a non-`ok` — or a zero-displacement — result. */
  message?: string;
  /** Safe candidate selectors, only set when the outcome is `ambiguous_scroll_containers`. */
  candidates?: ScrollCandidateSummary[];
  /** Per-step measurements for a multi-step (`bottom` maxScrolls) scroll; never a bare summary. */
  steps?: Array<{ index: number; before: number; after: number; delta: number; amount?: number; remaining?: number; atTop?: boolean; atBottom?: boolean; reason?: string }>;
  /** Short internal reason code (e.g. `target_detached`), safe for logs. */
  reason?: string;
}

export interface BrowserWaitOptions {
  mode: 'selector' | 'text' | 'networkidle' | 'timeout';
  value?: string;
  timeoutMs?: number;
}

export interface BrowserWaitResult {
  url: string;
  title: string;
  ok: boolean;
  waitedMs: number;
}

export interface BrowserScreenshotOptions {
  fullPage?: boolean;
  scale?: number;
  clip?: { x: number; y: number; width: number; height: number };
  /** Overlay Set-of-Marks `[eN]` labels for the latest snapshot generation (Issue #26). */
  annotate?: boolean;
  /**
   * CSS selectors of elements to overlay so their contents never reach the captured image
   * (Issue #52 P1-6b). Playwright's `page.screenshot({ mask })` applies it; the CDP capture
   * path cannot mask, so a masked capture bypasses CDP and uses the Playwright path instead.
   */
  mask?: readonly string[];
}

export interface BrowserScreenshotSom {
  /** Generation id of the snapshot whose refs the labels correspond to. */
  snapshotId: string;
  /** One entry per drawn label; the model maps `[e1]` → `ref` through this list. */
  labels: Array<{ label: string; ref: string }>;
}

export interface BrowserScreenshotResult {
  metadata: BrowserScreenshotMetadata & { som?: BrowserScreenshotSom };
  base64: string;
}

/** Identity carried alongside a pointer highlight so the server can publish it on the run. */
export interface BrowserPointerEventContext {
  runId: string;
  nodeId: string;
  attempt: number;
}

export interface BrowserSelectResult extends BrowserActionResult {
  selected: string[];
}

export interface BrowserTargetDescription {
  summary: string;
  text: string;
  tag: string;
}

/** The control-plane relay a proxied session is registered on (Issue #57 M3a). */
export interface SelfhostEgressRelayOptions {
  /** The running relay that authorises each CONNECT and decides its egress. */
  relay: EgressRelay;
  /** Port the container dials on the relay (`SECONDLOOP_EGRESS_RELAY_PORT`, default 3111). */
  port?: number;
  /**
   * Hostname the container uses to reach the control plane (default `host.docker.internal`).
   * Must be a name: the container also gets it in `ExtraHosts` for native Linux Docker.
   */
  host?: string;
  /**
   * Resolve the workspace site rules for a new session, so the relay can route per hostname.
   * Absent means the session's own egress is the entire policy.
   */
  rules?: (
    workspaceId: string,
  ) => readonly ProxyRuleView[] | undefined | Promise<readonly ProxyRuleView[] | undefined>;
}

/**
 * The frozen egress decision for one session.
 *
 * Non-optional on `SessionRecord` so every SSRF gate reads one field instead of inferring the
 * mode from options; `direct` is the pre-Issue-57 behaviour.
 */
export interface SessionEgress {
  mode: EgressMode;
  /** Relay port the container dials. `0` in direct mode. */
  relayPort: number;
  /** SSRF tier (Spec §3): `R` means the remote proxy resolves DNS, so no local check. */
  tier: EgressTier;
}

/** One scoped SSRF exemption: a single host on a single port (Issue #57 R4 P1-9). */
export interface ExtraAllowedInternalHost {
  host: string;
  port: number;
}

/** Fixed fail-closed error when a relay-mode container cannot prove its SOCKS5 entry is up. */
export const EGRESS_CONTAINER_UNVERIFIED_MESSAGE =
  '浏览器容器未确认启用出口中继（镜像过旧或 /egress-status 校验失败），已按 fail-closed 销毁容器，避免静默直连泄露真实出口 IP';

export interface VerifyContainerEgressStatusOptions {
  /** Maximum attempts (default 3). */
  attempts?: number;
  /** Per-attempt timeout (default 3s). */
  timeoutMs?: number;
  /** Delay between attempts (default 500ms). */
  retryDelayMs?: number;
  /** Injected for tests; defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injected for tests; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Failure log sink; defaults to `console.warn`. Never receives the CDP token. */
  log?: (message: string) => void;
}

/**
 * Verify a relay-mode container actually enabled its in-container SOCKS5 entry
 * (Issue #57 R4 P1-11, hardened by M6 final validation).
 *
 * An old image that ignores `BROWSER_EGRESS_RELAY_PORT` would otherwise browse directly with
 * the host's real egress IP, so a failed verification must stay fail-closed — the caller
 * destroys the container. A slow host can need more than one 3s probe while the image starts,
 * so this retries up to 3 times (3s each, 500ms apart, ~10s ceiling). Only a payload with
 * `enabled === true` passes; `{enabled:false}`, 5xx, timeout and malformed payloads all keep
 * retrying and then throw the same fixed Chinese error.
 */
export async function verifyContainerEgressStatus(
  hostPort: number,
  cdpToken: string,
  options: VerifyContainerEgressStatusOptions = {},
): Promise<void> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const timeoutMs = options.timeoutMs ?? 3_000;
  const retryDelayMs = options.retryDelayMs ?? 500;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? ((message: string) => console.warn(message));
  let lastReason = 'unknown';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${String(hostPort)}/egress-status`, {
        headers: { 'x-secondloop-cdp-token': cdpToken },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
      const payload: unknown = await response.json();
      if (egressRelayStatusEnabled(payload)) return;
      lastReason =
        payload !== null && typeof payload === 'object' && 'enabled' in payload
          ? `enabled=${String((payload as { enabled?: unknown }).enabled)}`
          : 'unexpected payload';
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
    }
    const safeReason = lastReason.replaceAll(cdpToken, '[redacted]');
    log(`[egress-status] attempt ${String(attempt)}/${String(attempts)} failed: ${safeReason}`);
    if (attempt < attempts) await sleepImpl(retryDelayMs);
  }
  throw new Error(EGRESS_CONTAINER_UNVERIFIED_MESSAGE);
}

/**
 * True only when the container's authenticated `GET /egress-status` payload reports the
 * in-container SOCKS5 entry as enabled (`{ enabled: true, port }`). Any other shape — including
 * an old image's 404 page — is false, so the caller destroys the container instead of letting
 * Chromium dial the host's real network directly (Issue #57 R4 P1-11).
 */
export function egressRelayStatusEnabled(payload: unknown): boolean {
  if (payload === null || typeof payload !== 'object') return false;
  return (payload as { enabled?: unknown }).enabled === true;
}

/** Browser container presentation mode (Issue #57 M2): `BROWSER_MODE` in the container env. */
export type BrowserRuntimeMode = 'headless' | 'headful';

/** A fixed mode or a per-session resolver (Issue #57 UX R1 P1-3: workspace setting wins). */
export type BrowserRuntimeModeSource =
  | BrowserRuntimeMode
  | (() => BrowserRuntimeMode | Promise<BrowserRuntimeMode>);

/**
 * The exact `BROWSER_MODE` the container receives: explicit mode when given, `headless` otherwise.
 * A missing option must keep the pre-M2 container byte-for-byte, never a third state.
 */
export function resolveBrowserRuntimeMode(mode: BrowserRuntimeMode | undefined): BrowserRuntimeMode {
  return mode ?? 'headless';
}

/** Resolve the (possibly async, per-session) provider mode before building the container env. */
export async function resolveBrowserRuntimeModeForSession(
  source: BrowserRuntimeModeSource | undefined,
): Promise<BrowserRuntimeMode> {
  const mode = typeof source === 'function' ? await source() : source;
  return resolveBrowserRuntimeMode(mode);
}

/**
 * Local (no-Docker) browser launch request (Issue #183).
 *
 * The seam lets the existing provider reuse every non-Docker concern — the 19 MCP tools,
 * Auth-Wall L1-L3b, the concurrency pool, encrypted `storageState`, the Live View bridge and
 * the route/egress guard — while a desktop launch supplies a real, isolated, headed local
 * Chromium/Chrome/Edge instead of a container. The Docker path is untouched when this is
 * absent, so `#187`'s existing container tests keep their byte-for-byte behaviour.
 */
export interface LocalBrowserLaunchRequest {
  sessionId: string;
  workspaceId: string;
  ownerActorId: string;
  viewport: { width: number; height: number };
  initialState?: SerializedBrowserState;
  allowedDomains: readonly string[];
  deviceProfile?: DeviceProfileParams;
  initialUrl?: string;
  /**
   * Issue #183 R3 09: resolver for the page the provider considers the operator's foreground page.
   * The window controller asks this when every physical page reads hidden (e.g. just after a
   * minimize), so `show`/`bringToFront` returns to the tab the human left in front — not the
   * initial first tab.
   */
  getActivePage?: () => Page | null | undefined;
  /** Issue #183 R3 09: notified when the controller observes a new real foreground page. */
  onActivePageChange?: (page: Page) => void;
}

export interface LocalBrowserLaunchResult {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  /** Opaque reference persisted as `providerSessionRef` (e.g. the isolated user-data dir). */
  providerSessionRef: string;
  /**
   * Optional per-session window controller implementing the desktop window contract. R4-A also
   * hangs `ensureMinimized()` on this controller (Issue #183 R3 12), so the provider confirms the
   * first-navigation minimize through the same object it drives show/hide on.
   */
  window?:
    | (DesktopBrowserWindowPort & {
        ensureMinimized?: () => Promise<BrowserWindowState> | BrowserWindowState;
      })
    | undefined;
  /** Optional top-level minimize confirmation (Issue #183 R3 12; tolerated alongside `window`). */
  ensureMinimized?: () => Promise<BrowserWindowState> | BrowserWindowState;
  /** Best-effort teardown: close the browser and delete the isolated user-data dir. */
  cleanup(): Promise<void>;
}

export interface LocalBrowserLauncherSeam {
  launch(request: LocalBrowserLaunchRequest): Promise<LocalBrowserLaunchResult>;
  /**
   * Reclaim orphaned local user-data directories left by a crash (Issue #183 R1 01). When present
   * the provider's `reapOrphans()` MUST delegate here and never enumerate Docker containers.
   */
  reapOrphans?(): Promise<number>;
}

export interface SelfhostBrowserProviderOptions {
  docker: DockerEngine;
  /** Browser image tag, e.g. `secondloop-browser-image:dev`. */
  image: string;
  /**
   * Optional local (no-Docker) browser launcher (Issue #183). When present, `createSession`
   * launches a real headed local Chromium/Chrome/Edge instead of a Docker container. The
   * container-specific egress relay and container teardown paths are skipped; the route guard,
   * tools, auth-wall, encrypted state and Live View are reused unchanged.
   */
  localLauncher?: LocalBrowserLauncherSeam;
  /**
   * Called when a local browser session's window/connection ends unexpectedly (OS close, browser
   * crash). The provider has already persisted `closed`/released the slot and notified
   * `onSessionReleased`; this lets the server layer publish `browser_window_state { closed }` and
   * resolve any pending interruption/takeover promise. Best-effort; never throws.
   */
  onUnexpectedSessionClose?: (sessionId: string, reason: string) => void | Promise<void>;
  /**
   * Called whenever a desktop local browser window's lifecycle changes (show/hide/reopen/OS
   * close). The server layer publishes it as the run-scoped `browser_window_state` event; a
   * settings-page session (`runId === null`) has no run SSE and is simply skipped there.
   */
  onWindowStateChanged?: (info: {
    sessionId: string;
    state: BrowserWindowLifecycleState;
    available: boolean;
    visible: boolean;
    platform?: string;
    reason?: string;
    frameStalled?: boolean;
    stalledSinceMs?: number;
  }) => void | Promise<void>;
  /**
   * Issue #183 R2 02: incremental encrypted snapshot sink for a local session. Wired by the
   * server to the existing `browser-profile-store` (gzip + AES-256-GCM + AAD + state_version
   * CAS). Called at human-wait entry, after a key navigation, before hand-back, and best-effort
   * on disconnect. When absent, snapshots are simply not persisted (Docker path unchanged).
   */
  saveLocalSessionSnapshot?: (params: {
    workspaceId: string;
    ownerActorId: string;
    sessionId: string;
    profileId?: string;
    profileKey?: string;
    state: SerializedBrowserState;
    expiresAt?: string;
    /** Issue #183 R4 N3: the reopen generation captured before the export started. */
    expectedGeneration?: number;
  }) => Promise<void>;
  /** Load the encrypted snapshot for a local session (explicit profile, else session temp key). */
  loadLocalSessionSnapshot?: (params: {
    workspaceId: string;
    ownerActorId: string;
    sessionId: string;
    profileId?: string;
    profileKey?: string;
  }) => Promise<SerializedBrowserState | null>;
  /** Delete the session-private temporary snapshot (anonymous sessions only, on explicit release). */
  deleteLocalSessionSnapshot?: (params: {
    workspaceId: string;
    ownerActorId: string;
    sessionId: string;
  }) => Promise<void>;
  /**
   * Browser presentation mode (Issue #57 M2): `headless` runs Chrome with `--headless=new`,
   * `headful` presents the window on the image's Xvfb display. A resolver is invoked once per
   * new session, so the workspace `headfulModeAck` setting applies without a process restart
   * (Issue #57 UX R1 P1-3).
   */
  browserMode?: BrowserRuntimeModeSource;
  /**
   * Default device profile applied to every `createSession` (Issue #57 M6B).
   *
   * A caller's own `deviceProfile` is shallow-merged on top (caller wins per field), so the
   * operator-configured screen/locale/timezone works without every caller repeating it.
   */
  deviceProfile?: DeviceProfileParams;
  /** Root secret for Live View ticket HMACs. */
  signingSecret: string;
  /** Global concurrent browser-session ceiling (1..8; default 2). Queues past it; never evicts. */
  maxConcurrency?: number;
  /**
   * How long a queued `createSession` waits for a slot before failing (default 30min, safely
   * below the 40min MCP client timeout so the caller gets a real queue error).
   */
  queueTimeoutMs?: number;
  /** Docker network for the browser container (default: engine bridge). */
  network?: string;
  containerUser?: string;
  memoryMb?: number;
  cpus?: number;
  pidsLimit?: number;
  /** `/dev/shm` size in MiB for the browser container (default 512). */
  shmSizeMb?: number;
  /**
   * CDP connection factory. Defaults to `chromium.connectOverCDP`.
   * Overridable only so a unit test can exercise the slot/queue without a real container.
   */
  connectOverCDP?: (wsUrl: string) => Promise<Browser>;
  /**
   * Structured `{ host, port }` exemptions for hosts that are normally SSRF-blocked but must be
   * reachable for a controlled test/deploy (e.g. `host.docker.internal` on one test port).
   * Production leaves this empty. The exemption is bound to that single port and never applies
   * to a port in `blockedPorts()` (relay, CDP or any infrastructure port).
   */
  extraAllowedInternalHosts?: readonly ExtraAllowedInternalHost[];
  cdpReadyTimeoutMs?: number;
  /** Character budget for the CDP accessibility summary (Issue #30, default 3000). */
  axSummaryMaxChars?: number;
  /** Maximum interactive elements kept per snapshot after tier sorting (Issue #26, default 300). */
  snapshotElementCap?: number;
  /**
   * Host directories whose files `browser_file_upload` may read and feed to Playwright
   * `setInputFiles` (Issue #33). Empty means no uploads are permitted. A resolved host path
   * outside every entry is refused before it reaches the browser, so a compromised or buggy
   * resolver cannot turn the tool into an arbitrary host-file read.
   */
  allowedUploadDirs?: readonly string[];
  /**
   * Resolver used by the SSRF check. Defaults to `node:dns/promises` `lookup`.
   *
   * Overridable only so a test can prove the resolved-IP block without depending on real DNS
   * for a name that points at a private address.
   */
  resolveHost?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  /**
   * Control-plane egress relay (Issue #57 M3a).
   *
   * Absent — or a session created without an `egress` spec — keeps every container exactly as
   * it was before this milestone: same env, same argument list, same hosts file. A session that
   * carries `egress` gets the in-container SOCKS5 entry, the `host.docker.internal` hosts entry
   * and one registration on the relay.
   */
  egressRelay?: SelfhostEgressRelayOptions;
  /** Optional persistence of session rows to `browser_sessions`. */
  db?: RepositoryDb;
  /**
   * Local/private network policy mode. `selfhost` (default) allows operator-granted local
   * origins; `cloud` hard-blocks every loopback/private/LAN target without a prompt.
   */
  localNetworkMode?: BrowserLocalNetworkMode;
  /** Extra host-side infrastructure ports hard-blocked for local/private targets. */
  blockedLocalPorts?: readonly number[];
  /**
   * Non-loopback host interface addresses (from `os.networkInterfaces()`). The server passes
   * them so infrastructure ports bound on a public NIC IP are still hard-blocked; defaults to
   * this process's own non-internal interface addresses.
   */
  hostInterfaceIps?: readonly string[];
  /**
   * Ask the operator whether a local/private origin may be reached. The MCP gateway injects
   * its unified interruption channel here. Absent means deny (fail closed).
   */
  requestLocalAccess?: (request: LocalAccessRequest) => Promise<LocalAccessDecision>;
  /** Persist an "allow and remember" grant (server wires LocalAccessGrantStorePort here). */
  rememberLocalAccess?: (params: {
    workspaceId: string;
    ownerActorId: string;
    origin: string;
  }) => Promise<void> | void;
  /** Look up a persisted local-access grant. */
  hasLocalAccessGrant?: (params: {
    workspaceId: string;
    ownerActorId: string;
    origin: string;
  }) => Promise<boolean> | boolean;
  /**
   * Called right before a click lands, with normalized viewport coordinates (Issue #26).
   * Never surfaces in a model-visible tool result; the control plane publishes it as a
   * `browser_pointer` canvas event for Live Watch highlighter.
   */
  onPointerEvent?: (
    payload: BrowserPointerPayload,
    context?: BrowserPointerEventContext,
  ) => void | Promise<void>;
  /**
   * Browser queue telemetry (Issue #158). Only emitted for sessions that genuinely entered the
   * shared queue (never on the fast path); callbacks are best-effort and must not delay slot
   * acquisition or rejection.
   */
  onSessionQueued?: (info: BrowserQueueEventInfo) => void | Promise<void>;
  onSessionAcquired?: (info: BrowserQueueEventInfo) => void | Promise<void>;
  onSessionAbandoned?: (info: BrowserQueueEventInfo) => void | Promise<void>;
}

/** Identity carried by browser queue callbacks; absent when a session has no run context. */
export interface BrowserQueueEventInfo {
  runId: string;
  nodeId: string;
  attempt: number;
  itemKey?: string;
  /** Set on `onSessionQueued`: how many items were ahead when this one joined the queue. */
  waitingAhead?: number;
}

/** Optional per-call controls for `createSession` (slot queue cancellation/timeout). */
export interface CreateBrowserSessionOptions {
  /** Cancels a queued create while it is waiting for a free slot. */
  signal?: AbortSignal;
  /** Overrides the provider's `queueTimeoutMs` for this call. */
  timeoutMs?: number;
}

/** One entry in the suspended-takeover queue: a live session parked on a human. */
export interface SuspendedBrowserSession {
  sessionId: string;
  workspaceId: string;
  ownerActorId: string;
  mode: BrowserSessionMode;
  status: 'awaiting_human_login';
  profileId?: string;
  runContext?: { runId: string; nodeId: string; attempt: number; itemKey?: string };
  createdAt: string;
  suspendedAt: string;
  currentUrl?: string;
}

/**
 * Issue #183 R2 02: the DB-backed state of a *closed* local session, used by the window routes to
 * decide whether an OS-closed window can be reopened under the same `sessionId`.
 */
export interface RecoverableSessionRecord {
  sessionId: string;
  workspaceId: string;
  ownerActorId: string;
  mode: BrowserSessionMode;
  status: string;
  profileId?: string;
  runContext?: { runId: string; nodeId: string; attempt: number; itemKey?: string };
  allowedDomains: string[];
  closeReason?: string;
  lastUrl?: string;
  /** Issue #183 R2 N4: the persisted reopen generation to bump from, so it never resets to 1. */
  reopenGeneration?: number;
  expiresAt: string;
  /** True only for a closed local session closed by the OS/browser (not an explicit release). */
  recoverable: boolean;
}

/**
 * Issue #183 R2 10: a session's live position in the shared concurrency queue.
 * `waitingAhead` is the number of not-yet-settled waiters ahead of it (0 = next in line);
 * `queuePosition` is that count plus one (1-based). A priority resume waiter is placed before
 * every normal waiter, so a resumed session never reports a position behind an ordinary one.
 */
export interface BrowserQueueInfo {
  queued: boolean;
  waitingAhead: number;
  queuePosition: number;
}

/** Result of the non-blocking resume path: either already active, or queued with a `ready`. */
export type ResumeSessionQueueResult =
  | { status: 'resumed' }
  | { status: 'cancelled' }
  | { status: 'queued'; waitingAhead: number; queuePosition: number; ready: Promise<void> };

/** Internal prefix for an anonymous local session's temporary encrypted snapshot profile. */
export const LOCAL_SESSION_TEMP_PROFILE_PREFIX = '__session_tmp__:';

interface SessionRecord {
  handle: BrowserSessionHandle;
  containerId: string;
  hostPort: number;
  /** Per-session CDP token, also required by the in-container local-relay endpoint. */
  cdpToken: string;
  browser: Browser;
  context: BrowserContext;
  /** The active page (kept in sync with `activeTabId`). */
  page: Page;
  pages: Map<string, Page>;
  activeTabId: string;
  tabCounter: number;
  createdAtMs: number;
  lastActivityMs: number;
  /** Set while the session is parked in `awaiting_human_login` (suspended-takeover queue). */
  suspendedAtMs?: number;
  closing: boolean;
  /**
   * Issue #183 R2 07: the single, synchronously-claimed teardown promise for this record.
   * `context.close`, `browser.disconnected`, an initial-navigation failure and an explicit
   * `releaseInternal` all funnel through the same promise (keyed by object identity), so a
   * double signal produces exactly one `onUnexpectedSessionClose`, one `closed` SSE and one
   * slot release.
   */
  teardownPromise: Promise<void> | null;
  /**
   * Issue #183 R2 N5: monotonic per-record transition generation. Every park / resume / close
   * bumps it synchronously; an async snapshot or tab resync re-checks it before writing so a
   * slow earlier transition can never overwrite a newer one (e.g. a late park clobbering a
   * fresh resume, or a late resume re-activating a closed session).
   */
  transitionGeneration: number;
  /**
   * Issue #183 R2 09: the last page the operator/agent genuinely had in front (a real
   * `visibilityState === 'visible'` document or an explicit `switchTab`). On resume, when
   * every page reads `hidden` (e.g. because the window was minimized), the active page is
   * rediscovered from this instead of blindly taking the last-created tab.
   */
  lastForegroundPage?: Page;
  /** Issue #183 R2 02: authorization generation (bumped on reopen; invalidates old tickets). */
  sessionGeneration: number;
  /**
   * Local (no-Docker) teardown hook (Issue #183). Present only for a session launched through
   * the local browser seam; `releaseInternal` calls this instead of the Docker stop/remove path.
   */
  localCleanup?: () => Promise<void>;
  /**
   * Issue #183 R4 02: an explicit release reason observed while an OS-disconnect teardown was
   * already in flight (whose own reason would otherwise stay `user_closed`/recoverable). After the
   * current teardown settles the DB row is conditionally terminalized to this reason and the
   * session-private snapshot is deleted — a second explicit release must never be dropped.
   */
  explicitReleaseReason?: string;
  /**
   * Issue #183 R4-01: detach this record's `browser.disconnected` / `context.close` listeners.
   * Called on teardown so a LATE event from this (already-dead) browser/context can never be
   * mistaken for the live record that now shares the same session id (after a reopen).
   */
  detachGoneListeners?: () => void;
  /** Per-session desktop window controller for a local session (Issue #183). */
  windowController?: DesktopBrowserWindowPort;
  /** Issue #183 R1 08: per-session Live View frame/stall monitor, created lazily. */
  stallMonitor?: SessionStallMonitor;
  /** Cached window lifecycle state the stall detector reasons about (kept in sync on show/hide/close). */
  stallWindowState?: StallWindowState;
  /** Persistent CDP session used only by the stall probe; recreated when the active page changes. */
  stallProbeSession?: CDPSession;
  stallProbePage?: Page;
  /**
   * Issue #183 R3 08: low-frequency timer that re-reads the REAL window state while a viewer is
   * attached, so an OS manual minimize/restore (invisible to show/hide) reaches the stall monitor
   * even when no GET ever arrives, and a restored window is never permanently suppressed.
   */
  windowStatePoll?: ReturnType<typeof setInterval>;
  /**
   * Issue #183 R3 12: the launcher's `ensureMinimized()` confirmation hook (top-level property),
   * tolerated alongside the same method on `windowController`.
   */
  localEnsureMinimized?: () => Promise<BrowserWindowState> | BrowserWindowState;
  runContext?: CreateBrowserSessionParams['runContext'];
  /**
   * The device profile the context was created with, kept so a context re-created by
   * `injectState` (on a pristine page) reports the same locale/timezone/screen instead of
   * silently falling back to the container defaults of a fresh context.
   */
  deviceProfile?: DeviceProfileParams;
  /** The profile/start URL the session was opened for, when one was given. */
  initialUrl?: string;
  /**
   * Associated-domain trust-cookie allowlist resolved from the step's site rule (Issue #57).
   * Used as the default export scope so a device-trust export keeps the site's sibling-domain
   * cookies; the gateway may refine it once the first `goto` names the session's site.
   */
  trustCookieDomains?: readonly string[];
  /** The frozen egress decision for this session (Issue #57 M3a). */
  egress: SessionEgress;
  /**
   * Drops this session's registration on the control-plane relay. Mirrors `relayPorts`: the
   * token stops working the moment the session is torn down, even before the container is gone.
   */
  egressUnregister?: () => void;
  /** Loopback ports for which an in-container TCP relay is currently listening. */
  relayPorts: Set<number>;
  /** In-flight relay setups per loopback port, so concurrent requests share one POST. */
  relayPromises: Map<number, Promise<void>>;
  /** Abort controller for the navigation currently running (cancels dangling local prompts). */
  navigationAbort?: AbortController;
  /** Temporary same-origin bootstrap pages used to seed IndexedDB (never guarded/tabbed). */
  bootstrapPages: WeakSet<Page>;
  bootstrapInFlight: number;
  /** Generation id of the most recent snapshot; refs from an older generation fail fast (Issue #26). */
  snapshotGeneration?: string;
  /** Maps a ref minted inside an iframe to the live Frame used to re-locate it on click (Issue #26). */
  snapshotFrameByRef?: Map<string, Frame>;
  /** Ordered refs of the most recent snapshot, used to keep SoM label numbering stable. */
  snapshotRefOrder?: string[];
  /**
   * `[eN]` → snapshot ref map persisted by the most recent `annotate` screenshot, so a model
   * that echoes an SoM label back as a ref resolves to the real element (Issue #26 P2-2).
   * Cleared whenever a new snapshot generation is minted (labels expire with the generation).
   */
  snapshotSomLabels?: Map<string, string>;
  /** Refs whose owning iframe offset was unreachable: readable only, never clickable (Issue #26 P1-4). */
  snapshotUnclickableRefs?: Set<string>;
  /**
   * Stable fingerprint of the last snapshot's interactive refs (local keys without the
   * generation prefix). Unchanged means the previous generation can be reused so refs a
   * dedup-suppressed snapshot did not resend stay valid (Issue #32 P0-1).
   */
  snapshotFingerprint?: string;
  /**
   * Last pointer interaction (click / coordinate click) in top-document CSS px, tagged with
   * the page URL it happened on. The no-selector scroll heuristic uses it to find the inner
   * scroll container the operator just touched; the URL tag stops a stale point from a
   * previous page steering a scroll after navigation (防跨页陈旧误用).
   */
  lastInteraction?: { x: number; y: number; url: string; atMs: number; timeOrigin: number; pageRef: Page; handle: JSHandle<ScrollInPageResult> };
}

/**
 * The browser-context half of `scroll` (Issue #23 P1-4).
 *
 * Top-level and exportable so Playwright can serialize it into the page *and* unit tests can
 * call it against a DOM directly. It reads the target `selector`'s own scroll geometry when
 * one is given (not the window), and samples the visible text window around the current
 * scroll ratio instead of always slicing from the top — so a local scroll container or a
 * growing/virtual list produces a changing summary on real progress.
 */
export interface ScrollStateInPage {
  scrollY: number;
  scrollHeight: number;
  viewportHeight: number;
  visibleSummary: string;
}

export function readScrollStateInPage(selector: string | null): ScrollStateInPage {
  const g = globalThis as unknown as {
    document: any;
    innerHeight?: number;
    scrollY?: number;
  };
  const doc = g.document;
  const target = selector !== null && selector !== '' ? doc.querySelector(selector) : null;
  const scroller = target ?? doc.scrollingElement ?? doc.documentElement;
  const usingTarget = target !== null;
  const scrollHeight = Number(
    usingTarget ? (target.scrollHeight ?? 0) : (doc.documentElement?.scrollHeight ?? scroller?.scrollHeight ?? 0),
  );
  const viewportHeight = Number(
    usingTarget ? (target.clientHeight ?? 0) : (g.innerHeight ?? scroller?.clientHeight ?? 0),
  );
  const scrollY = Number(usingTarget ? (target.scrollTop ?? 0) : (g.scrollY ?? scroller?.scrollTop ?? 0));
  const textNode = target ?? doc.body ?? doc.documentElement;
  const text = String(textNode?.innerText ?? textNode?.textContent ?? '')
    .replace(/\s+/gu, ' ')
    .trim();
  const windowChars = 300;
  const maxScroll = Math.max(0, scrollHeight - viewportHeight);
  const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, scrollY / maxScroll)) : 0;
  const maxStart = Math.max(0, text.length - windowChars);
  const start = Math.floor(ratio * maxStart);
  return {
    scrollY,
    scrollHeight,
    viewportHeight,
    visibleSummary: text.slice(start, start + windowChars),
  };
}

export function scrollAtBottomInPage(selector: string | null): {
  scrollHeight: number;
  atBottom: boolean;
} {
  const g = globalThis as unknown as {
    document: any;
    innerHeight?: number;
    scrollY?: number;
  };
  const doc = g.document;
  const target = selector !== null && selector !== '' ? doc.querySelector(selector) : null;
  if (target !== null) {
    const scrollHeight = Number(target.scrollHeight ?? 0);
    const clientHeight = Number(target.clientHeight ?? 0);
    const scrollTop = Number(target.scrollTop ?? 0);
    return { scrollHeight, atBottom: Math.abs(scrollTop + clientHeight - scrollHeight) < 4 };
  }
  const scrollHeight = Number(doc.documentElement?.scrollHeight ?? 0);
  const innerHeight = Number(g.innerHeight ?? 0);
  const scrollY = Number(g.scrollY ?? 0);
  return { scrollHeight, atBottom: Math.abs(scrollY + innerHeight - scrollHeight) < 4 };
}

/**
 * One deterministic auth-wall verdict: which kind of challenge, the concrete cues that fired,
 * and whether a strong in-container close control exists (so the gateway may dismiss it once).
 *
 * Aliased to the core `AuthWallInfo` contract (Issue #57 M1/M5) so the detector verdict and the
 * snapshot's `authWall` payload are the same shape — no cast needed at the boundary.
 */
export type AuthWallDetection = AuthWallInfo;

/**
 * Configurable thresholds for the deterministic login-modal geometry pass (Issue #111 L1).
 *
 * Exported so callers/tests can tune them, and threaded through `page.evaluate` so the in-page
 * detector uses exactly these values. Defaults are the Issue #111 §1 reviewed constants.
 */
export interface AuthWallThresholds {
  /** Viewport sampling grid edge length: `grid × grid` `elementFromPoint` samples (5×5=25). */
  grid: number;
  /** `coveredRatio` at/above which a normally-sized auth control blocks. */
  blockCovered: number;
  /** `coveredRatio` at/above which an `aria-modal` auth control blocks. */
  blockAriaCovered: number;
  /** The candidate's own viewport area ratio required to block. */
  blockViewport: number;
  /** Lower edge of the "edge band" that yields a `medium` candidate for L3. */
  edgeLow: number;
  /** `hitRatio` needed for a small `aria-modal` password modal to block. */
  smallPasswordHit: number;
  /** Minimum rendered edge (px) of a QR code for it to count as a visible auth control. */
  qrMinPx: number;
}

/** Viewport sampling grid edge (5 → 25 `elementFromPoint` samples). */
export const AUTH_WALL_GRID = 5;
export const AUTH_WALL_BLOCK_COVERED = 0.35;
export const AUTH_WALL_BLOCK_ARIA_COVERED = 0.2;
export const AUTH_WALL_BLOCK_VIEWPORT = 0.08;
export const AUTH_WALL_EDGE_LOW = 0.15;
export const AUTH_WALL_SMALL_PASSWORD_HIT = 0.1;
export const AUTH_WALL_QR_MIN_PX = 96;

/** The reviewed default threshold set (Issue #111 §1). */
export const AUTH_WALL_THRESHOLDS: AuthWallThresholds = {
  grid: AUTH_WALL_GRID,
  blockCovered: AUTH_WALL_BLOCK_COVERED,
  blockAriaCovered: AUTH_WALL_BLOCK_ARIA_COVERED,
  blockViewport: AUTH_WALL_BLOCK_VIEWPORT,
  edgeLow: AUTH_WALL_EDGE_LOW,
  smallPasswordHit: AUTH_WALL_SMALL_PASSWORD_HIT,
  qrMinPx: AUTH_WALL_QR_MIN_PX,
};

/**
 * CSS selectors of sensitive form fields overlaid on every key / adjudication screenshot
 * (Issue #52 P1-6b / #112 L3b) so a typed secret, token or OTP is never captured in plaintext.
 * Shared by the gateway's key-shot capture and the provider's `screenshotForAdjudication`.
 */
export const SENSITIVE_SCREENSHOT_MASK_SELECTORS: readonly string[] = [
  'input[type="password"]',
  'input[autocomplete="one-time-code"]',
  ...['token', 'secret', 'key', 'otp', 'code', 'pass'].flatMap((needle) => [
    `input[name*="${needle}" i]`,
    `input[id*="${needle}" i]`,
    `input[aria-label*="${needle}" i]`,
    `textarea[name*="${needle}" i]`,
    `textarea[id*="${needle}" i]`,
    `textarea[aria-label*="${needle}" i]`,
  ]),
  // Elements that *display* a credential as text (e.g. <span class="api-key">). Narrower
  // needles than the form fields above so unrelated UI (a "keyboard" panel, etc.) is not blanked.
  ...['token', 'secret', 'api-key', 'apikey', 'otp', 'credential'].flatMap((needle) => [
    `[class*="${needle}" i]`,
    `[id*="${needle}" i]`,
  ]),
];

/**
 * Deterministic auth-wall detector (Issue #25 Cap2).
 *
 * Top-level and exportable so Playwright can serialize it into the page *and* unit tests can
 * call it against a DOM directly (the same pattern as `readScrollStateInPage`). It reads only
 * URL/DOM signals — never the model, never a screenshot — so the same page always yields the
 * same verdict.
 *
 * Precedence is captcha → slider → login modal → QR → login wall. A login overlay that carries a
 * strong close control (including a QR-code login popup) is a closable `login_modal` so the
 * gateway may try to dismiss it once; only a genuine, non-dismissable scan-to-login challenge is
 * reported as `qr`. Every challenge cue is fenced to a real overlay or a short blocked page, so a
 * footer "关注公众号 / 下载 App 二维码" on a readable article never fires. A readable page that
 * merely carries a `登录` link in its navigation returns `null`.
 */
export function detectAuthWall(
  input: string | { url?: string; thresholds?: AuthWallThresholds },
  legacyThresholds?: AuthWallThresholds,
): AuthWallDetection | null {
  const arg = typeof input === 'string' || input === null || input === undefined ? undefined : input;
  const url = typeof input === 'string' ? input : String(arg?.url ?? '');
  const thresholds: AuthWallThresholds =
    (typeof input === 'string' ? legacyThresholds : arg?.thresholds) ?? AUTH_WALL_THRESHOLDS;
  const g = globalThis as unknown as { document?: any };
  const doc = g.document;
  if (doc === null || doc === undefined || doc.body === null || doc.body === undefined) {
    return null;
  }
  const win = doc.defaultView ?? g;
  const qsa = (root: any, selector: string): any[] => {
    try {
      const found = root.querySelectorAll(selector);
      return found === null || found === undefined ? [] : Array.from(found as ArrayLike<any>);
    } catch {
      return [];
    }
  };
  const styleOf = (element: any): any => {
    try {
      return win.getComputedStyle(element);
    } catch {
      return null;
    }
  };
  const textOf = (node: any): string =>
    String((node && (node.innerText ?? node.textContent)) ?? '');
  // happy-dom/jsdom give every node a 0×0 rect (there is no layout engine), so a rect-size test
  // is only meaningful when the document itself was laid out. In a real browser `body` has a
  // positive box; in a fixture it is 0 and the style/ancestor checks carry the verdict.
  const layoutAvailable = (): boolean => {
    try {
      const bodyRect = doc.body.getBoundingClientRect?.();
      if (
        bodyRect !== undefined &&
        bodyRect !== null &&
        (bodyRect.height > 0 || bodyRect.width > 0)
      ) {
        return true;
      }
      const rootRect = doc.documentElement?.getBoundingClientRect?.();
      return (
        rootRect !== undefined &&
        rootRect !== null &&
        (rootRect.height > 0 || rootRect.width > 0)
      );
    } catch {
      return false;
    }
  };
  const hasLayout = layoutAvailable();
  // Visible only if the node and every ancestor is rendered (no `display:none` up the tree), is
  // not `visibility:hidden` / `opacity:0` / `aria-hidden`, and — when layout is measurable — has
  // a non-zero box. This drops a hidden wrapper's contents and invisible 0×0 v3 badges.
  const isVisible = (element: any): boolean => {
    if (element === null || element === undefined) return false;
    let node = element;
    while (node !== null && node !== undefined && node.nodeType === 1) {
      if (node.hidden === true) return false;
      try {
        if (node.getAttribute?.('aria-hidden') === 'true') return false;
      } catch {
        // A node that throws on attribute access simply contributes no cue.
      }
      const style = styleOf(node);
      if (style !== null && style !== undefined) {
        if (style.display === 'none') return false;
        if (style.visibility === 'hidden') return false;
        // Issue #111: an almost-transparent element (e.g. `opacity:0.001`) is not visible —
        // `parseFloat` catches the fractional cases `=== '0'` missed.
        if (style.opacity !== undefined && style.opacity !== '' && Number.parseFloat(style.opacity) <= 0.05) {
          return false;
        }
      }
      if (node === doc.body || node === doc.documentElement) break;
      node = node.parentElement;
    }
    if (hasLayout) {
      try {
        const rect = element.getBoundingClientRect();
        if (rect === null || rect === undefined || rect.width <= 0 || rect.height <= 0) {
          return false;
        }
      } catch {
        // Fall back to the style/ancestor verdict.
      }
    }
    return true;
  };
  const haystackOf = (element: any): string => {
    const parts: string[] = [];
    try {
      const cls = element.className;
      if (typeof cls === 'string') parts.push(cls);
      parts.push(String(element.id ?? ''));
      parts.push(String(element.getAttribute?.('aria-label') ?? ''));
      parts.push(String(element.getAttribute?.('title') ?? ''));
      parts.push(String(element.getAttribute?.('alt') ?? ''));
      parts.push(String(element.getAttribute?.('src') ?? ''));
      parts.push(String(element.getAttribute?.('name') ?? ''));
      parts.push(String(element.getAttribute?.('placeholder') ?? ''));
      parts.push(String(element.getAttribute?.('data-testid') ?? ''));
    } catch {
      // A hostile node that throws on attribute access simply contributes no cue.
    }
    return parts.join(' ').toLowerCase();
  };
  // Challenge vendor family from a frame src / body haystack (Issue #57 M5). Kept inside the
  // serialized in-page function so `page.evaluate` needs no module references.
  const vendorOf = (haystack: string): string | undefined => {
    const h = haystack.toLowerCase();
    if (/bytedance|snssdk|verifycenter|rmc\.bytedance/.test(h)) return 'bytedance';
    if (/geetest|gt-|gt_|nc_iconfont|nc-container|nc_container/.test(h)) return 'geetest';
    if (/challenges\.cloudflare|turnstile|cloudflare/.test(h)) return 'cloudflare';
    if (/hcaptcha/.test(h)) return 'hcaptcha';
    if (/recaptcha/.test(h)) return 'recaptcha';
    return undefined;
  };
  const strongCloseIn = (container: any): boolean => {
    const controls = qsa(
      container,
      'button, a, [role="button"], span, i, svg, [aria-label], [title], [class*="close"]',
    );
    for (const element of controls) {
      if (!isVisible(element)) continue;
      const aria = String(element.getAttribute?.('aria-label') ?? '').toLowerCase();
      const title = String(element.getAttribute?.('title') ?? '').toLowerCase();
      const label = textOf(element).trim();
      const cls = typeof element.className === 'string' ? element.className.toLowerCase() : '';
      if (/关闭|close|dismiss/.test(aria) || /关闭|close/.test(title)) return true;
      if (label === '×' || label === '✕' || label === '✖' || label === '关闭') return true;
      if (label.toLowerCase() === 'close') return true;
      if (/(^|[-_ ])close([-_ ]|$)|close-?(?:btn|button|icon)/.test(cls)) return true;
    }
    return false;
  };
  // A QR/close control only counts as a login challenge when it sits inside a login container
  // (overlay / login dialog / a form with a password field). Starting at `parentElement` keeps a
  // footer widget's own `qrcode` class from qualifying itself.
  const LOGIN_CONTAINER_SELECTOR =
    '[role="dialog"], dialog, [class*="modal"], [class*="dialog"], [class*="login"], [class*="signin"], [class*="passport"], [class*="overlay"], [class*="mask"], [class*="popup"]';
  const isInsideLoginContainer = (element: any): boolean => {
    let node = element?.parentElement ?? null;
    while (node !== null && node !== undefined && node.nodeType === 1) {
      if (node.tagName === 'FORM' && qsa(node, 'input[type="password"]').length > 0) {
        return true;
      }
      try {
        if (typeof node.matches === 'function' && node.matches(LOGIN_CONTAINER_SELECTOR)) return true;
      } catch {
        // An engine that rejects the selector simply contributes no match.
      }
      if (node === doc.body) break;
      node = node.parentElement;
    }
    return false;
  };

  const signals: string[] = [];
  const bodyRaw = textOf(doc.body) || '';
  const bodyText = bodyRaw.toLowerCase();
  const bodyShort = bodyRaw.trim().length < 400;
  const loginWord = /登录|登陆|sign\s?in|log\s?in|密码/.test(bodyText);
  const hasQrCopy = /扫码|二维码|qr\s?code/.test(bodyText);
  const urlText = String(url ?? '').toLowerCase();

  // 1) CAPTCHA challenge: a *visible, sized* verification frame/widget, or an explicit
  //    human-check sentence on a short blocked page. A bare `/captcha/i` (a footer disclaimer,
  //    a technical doc, this very issue page) must never fire.
  let captchaFrameUrl: string | undefined;
  const captchaFrame = qsa(doc, 'iframe').some((frame) => {
    const src = String(frame.getAttribute?.('src') ?? '');
    // R3 P0-4: precise verification hosts/paths only. Bare `bytedance|snssdk|verify|risk|challenge`
    // matched ordinary in-site iframes (e.g. a regular `*.bytedance.com` embed), turning every
    // page with such a frame into a captcha pause. Verified real hits still match:
    // `rmc.bytedance.com/verifycenter/captcha/v2` (verifycenter/captcha) and `verify.snssdk.com`.
    if (
      !/geetest|captcha|recaptcha|hcaptcha|turnstile|challenges\.cloudflare|verifycenter|rmc\.bytedance|verify\.snssdk|\/verify\/|\/challenge\//i.test(
        src,
      )
    ) {
      return false;
    }
    if (!isVisible(frame)) return false;
    captchaFrameUrl = src === '' ? undefined : src;
    return true;
  });
  const captchaWidget = qsa(doc, '[class],[id],[data-testid]').some((element) => {
    if (!isVisible(element)) return false;
    const tag = String(element.tagName ?? '').toLowerCase();
    // Phone/SMS login forms routinely put `verify-code` / `验证码` on a text input; those are
    // auth fields, not a human-verification widget. Only non-form-control widgets qualify.
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'option' || tag === 'label') {
      return false;
    }
    return /captcha|geetest|verify-?(?:box|slider|widget|captcha)|nc_container|nc-container|人机验证/.test(
      haystackOf(element),
    );
  });
  const captchaPhrase =
    /请完成.{0,8}验证|安全验证|人机验证|点击按钮进行验证|verify you are human|are you a robot|please (?:complete|verify)[^\n]{0,30}(?:captcha|verification)|confirm you are (?:a )?human/i;
  const captchaText = captchaPhrase.test(bodyText) && (bodyShort || captchaFrame || captchaWidget);
  if (captchaFrame || captchaWidget || captchaText) {
    if (captchaFrame) signals.push('captcha:iframe');
    if (captchaWidget) signals.push('captcha:widget');
    if (captchaText) signals.push('captcha:text');
    const frameVendor = captchaFrameUrl === undefined ? undefined : vendorOf(captchaFrameUrl);
    const captchaVendor = frameVendor ?? vendorOf(`${bodyText} ${urlText}`);
    return {
      kind: 'captcha',
      signals,
      closable: false,
      confidence: captchaFrame || captchaWidget ? 'high' : 'medium',
      ...(captchaVendor === undefined ? {} : { vendor: captchaVendor }),
      ...(captchaFrame && captchaFrameUrl !== undefined ? { frameUrl: captchaFrameUrl } : {}),
    };
  }

  // 2) Drag-to-verify slider / puzzle.
  const sliderWidget = qsa(doc, '[class],[id],[data-testid]').some((element) => {
    if (!isVisible(element)) return false;
    return /slide-?verify|slider-?verify|verify-?slider|nc_iconfont|nc-container|drag-?verify|拼图|滑块/.test(
      haystackOf(element),
    );
  });
  const sliderText = /拖动滑块|滑动验证|按住滑块|拖动滑块完成拼图|slide to verify/i.test(bodyText);
  // Geometric heuristic (Issue #57 M5 / R3 P0-4): a LOW-confidence guess only.
  // (1) It must sit in an overlay/dialog (`position:fixed|absolute` with a high zIndex, or
  //     role=dialog / aria-modal) or on a short blocked page — a normal readable page's
  //     carousel or drag card never qualifies. (2) Bare `slide`/`slider`/`draggable` matching is
  //     gone: only a verification-semantic widget, an `input[type=range]`, or a track + handle
  //     pair counts, and carousel class families are explicitly excluded. The gateway never
  //     parks on a `low` verdict alone (it emits a `challenge_detected` hint only).
  const isOverlayContext = (element: any): boolean => {
    let node = element;
    while (node !== null && node !== undefined && node.nodeType === 1) {
      const role = String(node.getAttribute?.('role') ?? '').toLowerCase();
      const modal = String(node.getAttribute?.('aria-modal') ?? '').toLowerCase();
      const nodeTag = String(node.tagName ?? '').toLowerCase();
      if (role === 'dialog' || modal === 'true' || nodeTag === 'dialog') return true;
      const style = styleOf(node);
      if (
        style !== null &&
        (style.position === 'fixed' || style.position === 'absolute') &&
        (Number.parseInt(String(style.zIndex ?? '0'), 10) || 0) >= 50
      ) {
        return true;
      }
      if (node === doc.body || node === doc.documentElement) break;
      node = node.parentElement;
    }
    return false;
  };
  const CAROUSEL_CLASS = /swiper|carousel|slick|splide|glide|owl-/i;
  const VERIFY_SEMANTIC =
    /slide-?verify|slider-?verify|verify-?(?:slider|drag|box|captcha|puzzle)|drag-?verify|captcha|puzzle|nc_(?:container|wrapper|slide)|滑块/i;
  const geometrySlider =
    !sliderWidget &&
    !sliderText &&
    qsa(
      doc,
      'input[type="range"], [class*="track"], [class*="slider"], [class*="drag"], [class*="verify"], [class*="captcha"], [class*="puzzle"], [class*="nc_"], [id*="verify"], [id*="captcha"], [data-testid*="verify"], [data-testid*="captcha"]',
    ).some((element) => {
      if (!isVisible(element)) return false;
      if (!bodyShort && !isOverlayContext(element)) return false;
      const haystack = haystackOf(element);
      if (CAROUSEL_CLASS.test(haystack)) return false;
      const tag = String(element.tagName ?? '').toLowerCase();
      const type = String(element.getAttribute?.('type') ?? '').toLowerCase();
      const isRange = tag === 'input' && type === 'range';
      const semanticVerify = VERIFY_SEMANTIC.test(haystack);
      const hasHandle = qsa(
        element,
        '[class*="handle"], [class*="thumb"], [class*="knob"], [class*="slider-btn"], [class*="drag-btn"], [class*="verify-btn"]',
      ).some((child) => isVisible(child));
      if (!isRange && !semanticVerify && !hasHandle) return false;
      let width = 0;
      let height = 0;
      try {
        const rect = element.getBoundingClientRect();
        width = rect?.width ?? 0;
        height = rect?.height ?? 0;
      } catch {
        return false;
      }
      return width > 200 && height > 40;
    });
  if (sliderWidget || sliderText || geometrySlider) {
    if (sliderWidget) signals.push('slider:widget');
    if (sliderText) signals.push('slider:text');
    if (geometrySlider) signals.push('slider:geometry');
    const sliderVendor = vendorOf(`${bodyText} ${urlText}`);
    return {
      kind: 'slider',
      signals,
      closable: false,
      confidence: sliderWidget || sliderText ? 'high' : 'low',
      ...(sliderVendor === undefined ? {} : { vendor: sliderVendor }),
    };
  }

  // 3) In-site login modal / overlay. Issue #111 L1: a login overlay becomes a `login_modal`
  //    only when it carries a REAL visible auth control (password / sized QR / SSO) AND its
  //    geometry actually obscures the viewport. A promo card / guide bar that merely contains
  //    the word `登录` (no auth control, no real occlusion) is NOT a wall — the old
  //    `isOverlay && hasLoginWordInContainer` no-auth-control branch is deleted.
  const dialogCandidates = qsa(
    doc,
    '[role="dialog"], dialog, [class*="modal"],[class*="dialog"],[class*="login"],[class*="signin"],[class*="passport"],[class*="overlay"],[class*="mask"]',
  );
  const viewportSize = (): { width: number; height: number } => {
    const width = Number(win.innerWidth ?? doc.documentElement?.clientWidth ?? 0);
    const height = Number(win.innerHeight ?? doc.documentElement?.clientHeight ?? 0);
    return { width: width > 0 ? width : 0, height: height > 0 ? height : 0 };
  };
  const rectOf = (element: any): { x: number; y: number; width: number; height: number } | null => {
    try {
      const r = element.getBoundingClientRect();
      if (r === null || r === undefined) return null;
      return {
        x: Number(r.left ?? r.x ?? 0),
        y: Number(r.top ?? r.y ?? 0),
        width: Number(r.width ?? 0),
        height: Number(r.height ?? 0),
      };
    } catch {
      return null;
    }
  };
  const overlapArea = (
    rect: { x: number; y: number; width: number; height: number },
    vp: { width: number; height: number },
  ): number => {
    const left = Math.max(0, rect.x);
    const top = Math.max(0, rect.y);
    const right = Math.min(vp.width, rect.x + rect.width);
    const bottom = Math.min(vp.height, rect.y + rect.height);
    const w = Math.max(0, right - left);
    const h = Math.max(0, bottom - top);
    return w * h;
  };
  const QR_KEYWORD = /qrcode|qr-code|qr_code|login-qr|scan-?login|扫码|二维码/;
  const SSO_PATTERN =
    /使用\s*(?:google|apple|github|微信|wechat|qq|企业|sso|飞书|钉钉|支付宝)|continue with|sign\s?in with|log\s?in with|单点登录|一键登录|企业登录|oauth/i;
  // A point is "covered" when it hits the container/its descendant OR a full-screen fixed
  // backdrop sibling. `backdrop` covers the whole viewport at a high layer; a decorative
  // pointer-events:none / non-fixed / body node never counts.
  const isFullScreenBackdrop = (element: any, container: any): boolean => {
    if (element === null || element === undefined) return false;
    const tagName = String(element.tagName ?? '').toLowerCase();
    if (tagName === 'body' || tagName === 'html') return false;
    // A wrapper that *contains* the candidate is not a sibling backdrop (P2-1).
    if (container !== null && container !== undefined && composedContainsInPage(element, container)) {
      return false;
    }
    const style = styleOf(element);
    // No computable style means we cannot prove it is a backdrop → fail closed (P2-1).
    if (style === null || style === undefined) return false;
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (style.pointerEvents === 'none') return false;
    if (
      style.opacity !== undefined &&
      style.opacity !== '' &&
      Number.parseFloat(style.opacity) <= 0.05
    ) {
      return false;
    }
    // Align with the spec's "full-screen fixed backdrop sibling": a fixed layer (or a high-z
    // absolute layer) only.
    const position = String(style.position ?? '');
    const zIndex = Number.parseInt(String(style.zIndex ?? '0'), 10) || 0;
    if (!(position === 'fixed' || (position === 'absolute' && zIndex >= 50))) return false;
    const rect = rectOf(element);
    if (rect === null) return false;
    const vp = viewportSize();
    const vpArea = vp.width * vp.height;
    if (vpArea <= 0) return false;
    return overlapArea(rect, vp) / vpArea >= 0.9;
  };
  const scrollLockedNow = (): boolean => {
    for (const node of [doc.body, doc.documentElement]) {
      const style = node !== null && node !== undefined ? styleOf(node) : null;
      if (
        style !== null &&
        style !== undefined &&
        (style.overflow === 'hidden' || style.overflowY === 'hidden')
      ) {
        return true;
      }
    }
    return false;
  };
  const composedContainsInPage = (ancestor: any, node: any): boolean => {
    let current = node;
    let guard = 0;
    while (current !== null && current !== undefined && guard < 200) {
      if (current === ancestor) return true;
      if (current.assignedSlot) {
        current = current.assignedSlot;
      } else {
        const parent = current.parentNode;
        if (parent === null || parent === undefined) return false;
        current = parent.nodeType === 11 && parent.host ? parent.host : parent;
      }
      guard += 1;
    }
    return false;
  };
  const round4 = (value: number): number => Math.round(value * 10000) / 10000;
  const sampleGeometry = (container: any): {
    viewportRatio: number;
    hitRatio: number;
    coveredRatio: number;
    hitSamples: number;
    hasBackdrop: boolean;
  } => {
    const vp = viewportSize();
    const rect = rectOf(container) ?? { x: 0, y: 0, width: 0, height: 0 };
    const vpArea = vp.width * vp.height;
    const viewportRatio = vpArea > 0 ? overlapArea(rect, vp) / vpArea : 0;
    const n = Math.max(1, Math.floor(Number(thresholds.grid) || 5));
    const total = n * n;
    let hitCount = 0;
    let coveredCount = 0;
    let hasBackdrop = false;
    if (vp.width > 0 && vp.height > 0) {
      for (let ix = 0; ix < n; ix += 1) {
        for (let iy = 0; iy < n; iy += 1) {
          const cx = ((ix + 0.5) / n) * vp.width;
          const cy = ((iy + 0.5) / n) * vp.height;
          let hit: any = doc.elementFromPoint ? doc.elementFromPoint(cx, cy) : null;
          let guard = 0;
          while (
            hit !== null &&
            hit !== undefined &&
            hit.shadowRoot !== null &&
            hit.shadowRoot !== undefined &&
            guard < 20
          ) {
            const inner = hit.shadowRoot.elementFromPoint
              ? hit.shadowRoot.elementFromPoint(cx, cy)
              : null;
            if (inner === null || inner === undefined || inner === hit) break;
            hit = inner;
            guard += 1;
          }
          if (hit === null || hit === undefined) continue;
          if (hit === container || composedContainsInPage(container, hit)) {
            hitCount += 1;
            coveredCount += 1;
            continue;
          }
          if (isFullScreenBackdrop(hit, container)) {
            coveredCount += 1;
            hasBackdrop = true;
          }
        }
      }
    }
    return {
      viewportRatio,
      hitRatio: total > 0 ? hitCount / total : 0,
      coveredRatio: total > 0 ? coveredCount / total : 0,
      hitSamples: hitCount,
      hasBackdrop,
    };
  };
  const edgeAnchor = (
    rect: { x: number; y: number; width: number; height: number },
    vp: { width: number; height: number },
  ): string => {
    if (vp.width <= 0 || vp.height <= 0) return 'center';
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const horiz = cx < vp.width * 0.33 ? 'left' : cx > vp.width * 0.67 ? 'right' : 'center';
    const vert = cy < vp.height * 0.33 ? 'top' : cy > vp.height * 0.67 ? 'bottom' : 'center';
    if (horiz === 'center' && vert === 'center') return 'center';
    if (horiz === 'center') return vert;
    if (vert === 'center') return horiz;
    return `${vert}-${horiz}`;
  };
  const evidenceFor = (
    kind: AuthWallKind,
    confidence: 'high' | 'medium' | 'low',
    evSignals: string[],
    candidate?: Record<string, unknown>,
  ): AuthWallEvidence => ({
    schemaVersion: 1,
    evaluatedAt: new Date().toISOString(),
    detector: 'rules',
    branch: kind,
    kind,
    confidence,
    signals: evSignals,
    ...(candidate === undefined
      ? {}
      : { candidate: candidate as AuthWallEvidence['candidate'] }),
  });
  // Issue #112: 手机号/短信验证码组合强墙识别（无密码框也算真实认证控件）。国内常见
  // 登录框只有「手机号/tel 输入框 + 验证码输入框/获取验证码按钮」，不能被当成无认证推广层。
  const phoneSmsAuthIn = (root: any): { phone: boolean; sms: boolean; getCode: boolean } => {
    const fields = qsa(root, 'input, textarea');
    const NON_TEXT_INPUT_TYPES = new Set([
      'hidden',
      'checkbox',
      'radio',
      'submit',
      'button',
      'reset',
      'file',
      'image',
      'range',
      'color',
      'date',
      'datetime-local',
      'month',
      'week',
      'time',
    ]);
    const haystackOfField = (element: any): string =>
      [
        element.getAttribute?.('type'),
        element.getAttribute?.('name'),
        element.getAttribute?.('id'),
        element.getAttribute?.('placeholder'),
        element.getAttribute?.('aria-label'),
        element.getAttribute?.('autocomplete'),
        element.getAttribute?.('title'),
      ]
        .filter((value) => value !== null && value !== undefined)
        .join(' ')
        .toLowerCase();
    let phone = false;
    let sms = false;
    for (const field of fields) {
      if (!isVisible(field)) continue;
      const tag = String(field.tagName ?? '').toLowerCase();
      const type = String(field.getAttribute?.('type') ?? '').toLowerCase();
      if (tag === 'input' && (NON_TEXT_INPUT_TYPES.has(type) || type === 'search')) continue;
      const hay = haystackOfField(field);
      // A single site-search box mentioning "手机号或验证码" is not an auth form.
      if (/搜索|search/.test(hay)) continue;
      const isPhone =
        type === 'tel' ||
        /(?:^|[^a-z])(?:phone|mobile|tel)(?:[^a-z]|$)|手机号?|电话号码?|请输入手机|手机验证/.test(
          hay,
        );
      const isSms =
        /one-time-code/.test(hay) ||
        /(?:^|[^a-z])(?:otp|sms[_-]?code|verify[_-]?code|verification[_-]?code)(?:[^a-z]|$)|验证码|校验码|动态码/.test(
          hay,
        );
      // Require distinct fields so one combined search/comment input cannot satisfy both.
      if (isPhone && !isSms) phone = true;
      if (isSms && !isPhone) sms = true;
    }
    const getCode = qsa(
      root,
      'button, a, [role="button"], input[type="button"], input[type="submit"], span, div',
    ).some((element) => {
      if (!isVisible(element)) return false;
      const label = `${textOf(element)} ${String(element.getAttribute?.('value') ?? '')} ${String(
        element.getAttribute?.('aria-label') ?? '',
      )}`.toLowerCase();
      if (label.length > 80) return false;
      return /获取验证码|发送验证码|获取短信验证码|发送短信验证码|重新获取|获取校验码|get\s?code|send\s?code|send\s?otp|get\s?otp/.test(
        label,
      );
    });
    return { phone, sms, getCode };
  };

  // The first edge-band candidate is kept so a later hard-blocking one still wins.
  let edgeCandidate: AuthWallDetection | null = null;
  for (const container of dialogCandidates) {
    if (!isVisible(container)) continue;
    const hasVisiblePassword = qsa(
      container,
      'input[type="password"], input[name*="password"]',
    ).some(isVisible);
    const hasVisibleQr = qsa(container, 'canvas, svg, img, [class], [id], [data-testid]').some(
      (element) => {
        if (!isVisible(element)) return false;
        if (!QR_KEYWORD.test(haystackOf(element))) return false;
        if (hasLayout) {
          const rect = rectOf(element);
          if (rect === null || rect.width < thresholds.qrMinPx || rect.height < thresholds.qrMinPx) {
            return false;
          }
        }
        return true;
      },
    );
    const hasVisibleSso =
      qsa(container, 'button, a, [role="button"], input[type="button"], input[type="submit"]').some(
        (element) => {
          if (!isVisible(element)) return false;
          const label = `${textOf(element)} ${String(element.getAttribute?.('value') ?? '')} ${haystackOf(element)}`.toLowerCase();
          return SSO_PATTERN.test(label);
        },
      ) ||
      qsa(container, 'iframe').some((frame) => {
        if (!isVisible(frame)) return false;
        return /oauth|sso|passport|accounts\.google|appleid|login\.microsoftonline/.test(
          String(frame.getAttribute?.('src') ?? '').toLowerCase(),
        );
      });
    const phoneSmsAuth = phoneSmsAuthIn(container);
    const hasVisiblePhoneSmsAuth = phoneSmsAuth.phone && (phoneSmsAuth.sms || phoneSmsAuth.getCode);
    const hasVisibleAuthControl =
      hasVisiblePassword || hasVisibleQr || hasVisibleSso || hasVisiblePhoneSmsAuth;
    const role = String(container.getAttribute?.('role') ?? '');
    const tagName = String(container.tagName ?? '').toLowerCase();
    const style = styleOf(container);
    const zIndex = Number.parseInt(String(style?.zIndex ?? '0'), 10) || 0;
    const positioned = style !== null && (style.position === 'fixed' || style.position === 'absolute');
    const looksDialog = role === 'dialog' || tagName === 'dialog';
    const looksOverlay = /modal|dialog|overlay|mask|popup|passport/.test(haystackOf(container));
    const isOverlay = looksDialog || looksOverlay || (positioned && zIndex >= 50);
    // A bare navigation `登录` link with a `login` class is not an overlay.
    if (!isOverlay) continue;
    const closable = strongCloseIn(container);
    const ariaModal = String(container.getAttribute?.('aria-modal') ?? '') === 'true';

    const baseSignals = (): string[] => {
      const out = ['login-modal'];
      if (hasVisiblePassword) out.push('password-input');
      if (hasVisibleQr) out.push('qr-in-modal');
      if (hasVisibleSso) out.push('sso-in-modal');
      if (hasVisiblePhoneSmsAuth) out.push('phone-sms-input');
      if (looksDialog) out.push('dialog');
      if (positioned && zIndex >= 50) out.push('high-z-overlay');
      if (closable) out.push('close-control');
      return out;
    };
    const evSignals = (): string[] => {
      const out = ['login_modal', 'login'];
      if (hasVisiblePassword) out.push('login_form');
      if (hasVisibleQr) out.push('qr');
      if (hasVisibleSso) out.push('sso');
      if (hasVisiblePhoneSmsAuth) out.push('verification');
      if (ariaModal) out.push('aria_modal');
      if (closable) out.push('overlay');
      return out;
    };
    const buildCandidate = (geometry: ReturnType<typeof sampleGeometry>, edge?: string): Record<string, unknown> => {
      const rect = rectOf(container);
      const roleLower = role.toLowerCase();
      const descriptor = roleLower !== '' ? `${tagName} role=${roleLower}` : tagName;
      return {
        descriptor,
        ...(rect === null ? {} : { rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }),
        viewportRatio: round4(geometry.viewportRatio),
        hitRatio: round4(geometry.hitRatio),
        coveredRatio: round4(geometry.coveredRatio),
        hitSamples: geometry.hitSamples,
        hasBackdrop: geometry.hasBackdrop,
        scrollLocked,
        ariaModal,
        hasVisiblePassword,
        hasVisibleQr,
        hasVisibleSso,
        hasVisibleAuthControl,
        closable,
        ...(edge === undefined ? {} : { edge }),
      };
    };

    // Geometry only when the document is laid out. In a layout-less DOM (unit fixtures) fall
    // back to the auth-control-and-overlay judgement — a real browser always has layout.
    if (!hasLayout) {
      if (!hasVisibleAuthControl) continue;
      // A forced QR (no password/SSO) with no close control: let the QR rule classify it.
      if (!hasVisiblePassword && !hasVisibleSso && hasVisibleQr && !closable) continue;
      return {
        kind: 'login_modal',
        signals: baseSignals(),
        closable,
        confidence: 'high',
        evidence: evidenceFor('login_modal', 'high', evSignals(), {
          hasVisiblePassword,
          hasVisibleQr,
          hasVisibleSso,
          hasVisibleAuthControl,
          closable,
        }),
      };
    }

    // A forced QR (no password/SSO) with no close control: let the QR rule classify it, even if
    // it geometrically blocks the whole viewport (a full-screen scan-to-login wall).
    if (!hasVisiblePassword && !hasVisibleSso && hasVisibleQr && !closable) continue;

    const geometry = sampleGeometry(container);
    const scrollLocked = scrollLockedNow();
    const blocking =
      hasVisibleAuthControl &&
      ((geometry.coveredRatio >= thresholds.blockCovered &&
        geometry.viewportRatio >= thresholds.blockViewport) ||
        (ariaModal &&
          geometry.coveredRatio >= thresholds.blockAriaCovered &&
          geometry.viewportRatio >= thresholds.blockViewport) ||
        (hasVisiblePassword &&
          ariaModal &&
          geometry.hitRatio >= thresholds.smallPasswordHit &&
          geometry.viewportRatio >= 0.05) ||
        (geometry.hasBackdrop &&
          scrollLocked &&
          geometry.coveredRatio >= thresholds.blockAriaCovered &&
          geometry.viewportRatio >= thresholds.blockViewport));

    if (blocking) {
      return {
        kind: 'login_modal',
        signals: baseSignals(),
        closable,
        confidence: 'high',
        evidence: evidenceFor('login_modal', 'high', evSignals(), buildCandidate(geometry)),
      };
    }
    // Edge band (medium confidence) with a visible auth control → hand to L3, never auto-park
    // as an indefinite wait on its own. `!blocking && coveredRatio >= edgeLow` also catches a
    // high coveredRatio that failed the viewport threshold (P2-3).
    if (hasVisibleAuthControl && !blocking && geometry.coveredRatio >= thresholds.edgeLow) {
      if (edgeCandidate === null) {
        const rect = rectOf(container) ?? { x: 0, y: 0, width: 0, height: 0 };
        const edge = edgeAnchor(rect, viewportSize());
        edgeCandidate = {
          kind: 'login_modal',
          signals: baseSignals(),
          closable,
          confidence: 'medium',
          evidence: evidenceFor('login_modal', 'medium', evSignals(), buildCandidate(geometry, edge)),
        };
      }
    }
    // No visible auth control, or not blocking and not an edge → this candidate is not a wall;
    // keep scanning (a genuine modal elsewhere in the tree must still win).
  }
  if (edgeCandidate !== null) return edgeCandidate;

  // 4) Scan-to-login QR challenge — only inside a login container, or on a short blocked page
  //    whose copy is login/QR. A footer app-download QR on a readable article never reaches this.
  const qrPattern = /qrcode|qr-code|qr_code|login-qr|scan-?login|扫码|二维码/;
  const qrWidget = qsa(doc, 'canvas, svg, img, [class], [id], [data-testid]').some((element) => {
    if (!isVisible(element)) return false;
    if (!qrPattern.test(haystackOf(element))) return false;
    return isInsideLoginContainer(element) || (bodyShort && hasQrCopy && loginWord);
  });
  const qrPhrase =
    /扫码登录|扫码.{0,4}登录|扫描二维码.{0,8}登录|请使用.{0,10}扫.{0,6}登录|扫一扫登录|scan\s?(?:the\s?)?qr.{0,12}(?:to\s?(?:log|sign)\s?in|登录)/i;
  const qrText = qrPhrase.test(bodyText) && bodyShort && loginWord;
  if (qrWidget || qrText) {
    if (qrWidget) signals.push('qr:widget');
    if (qrText) signals.push('qr:text');
    return { kind: 'qr', signals, closable: false, confidence: 'high' };
  }

  // 5) Full-page login wall: a visible password form, or a login-looking URL on a short blocked
  //    page that also shows a visible form/button. URL + a nav login button on a readable docs
  //    page is deliberately NOT a wall.
  const passwordInputs = qsa(doc, 'input[type="password"]').filter(isVisible);
  const loginButton = qsa(doc, 'button, input[type="submit"], [role="button"]').some((element) => {
    if (!isVisible(element)) return false;
    const label = `${textOf(element)} ${String(element.value ?? '')} ${haystackOf(element)}`.toLowerCase();
    return /登录|登陆|sign\s?in|log\s?in/.test(label);
  });
  const looksLoginUrl =
    /(?:^|[/?#&=._-])(login|signin|sign-in|sign_in|logon|passport|auth|sso|oauth|verify|captcha|challenge)(?:[/?#&=._-]|$)/.test(
      urlText,
    );
  const hasPasswordField = passwordInputs.length > 0;
  const docPhoneSmsAuth = phoneSmsAuthIn(doc);
  const hasPhoneSmsAuth = docPhoneSmsAuth.phone && (docPhoneSmsAuth.sms || docPhoneSmsAuth.getCode);
  const hasStrongAuthField = hasPasswordField || hasPhoneSmsAuth;
  const wallByForm = hasStrongAuthField && loginWord && bodyShort;
  const wallByUrlForm = looksLoginUrl && hasStrongAuthField;
  const wallByUrlShort = looksLoginUrl && loginButton && bodyShort;
  if (wallByForm || wallByUrlForm || wallByUrlShort) {
    if (looksLoginUrl) signals.push('url:login');
    if (hasPasswordField) signals.push('password-input');
    if (hasPhoneSmsAuth) signals.push('phone-sms-input');
    if (loginButton) signals.push('login-button');
    if (loginWord) signals.push('login-text');
    const wallEvidence = evidenceFor(
      'login_wall',
      'medium',
      [
        'login_wall',
        'login',
        ...(hasPasswordField || hasPhoneSmsAuth ? ['login_form'] : []),
      ],
      {
        hasVisiblePassword: hasPasswordField,
        hasVisibleAuthControl: hasStrongAuthField,
        closable: false,
      },
    );
    return {
      kind: 'login_wall',
      signals,
      closable: false,
      confidence: 'medium',
      evidence: wallEvidence,
    };
  }

  return null;
}

/**
 * Cross-origin login-wall fallback (Issue #25 P1 #3).
 *
 * `buildSnapshot` already collects iframe `url`/`title`/`text` through Playwright `page.frames()`
 * (cross-origin included), but `detectAuthWall` only runs in the main frame. When the main frame
 * yields no verdict, an auth-looking iframe (OAuth/SSO/passport) that itself carries login copy
 * still counts as a `login_wall`, so the gateway parks for a human instead of letting the model
 * loop on an unreadable frame. Pure DOM/string logic, so it unit-tests without a browser.
 */
export interface AuthWallFrameGeom {
  /** Whether the `<iframe>` element itself is rendered (display/visibility/opacity + box). */
  visible?: boolean;
  /** Rendered CSS width of the iframe element (viewport px). */
  width?: number;
  /** Rendered CSS height of the iframe element (viewport px). */
  height?: number;
  /** Whether the iframe box intersects the current viewport. */
  intersectsViewport?: boolean;
}

export interface AuthWallFrameSignal {
  url?: string;
  title?: string;
  text?: string;
  /**
   * Issue #111: the iframe element's geometry. When absent (a legacy pure call), the frame is
   * treated as eligible; when present, an invisible/small/offscreen frame is skipped so a
   * hidden OAuth/Turnstile iframe never fakes a wall.
   */
  geom?: AuthWallFrameGeom;
}

/** Strip credentials/query/fragment from a frame URL before it enters evidence/checkpoints. */
export function sanitizeAuthWallFrameUrl(raw: string): string | undefined {
  const text = String(raw ?? '').trim();
  if (text === '') return undefined;
  try {
    const url = new URL(text);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return `${url.origin}${url.pathname}`;
    }
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    const cut = text.replace(/^\/\/[^/]*@/, '').split(/[?#]/u)[0] ?? '';
    return cut === '' ? undefined : cut.slice(0, 256);
  }
}

export function detectAuthWallInFrames(
  frames: readonly AuthWallFrameSignal[] | undefined,
): AuthWallDetection | null {
  if (frames === undefined || frames.length === 0) return null;
  // Issue #111: a frame only counts when its iframe element is visible and large enough to be
  // a real login/slider surface (60×30 login, 120×60 slider). A `geom`-less legacy call stays
  // compatible (eligible), so existing callers never regress.
  const frameMeetsGeom = (frame: AuthWallFrameSignal, minW: number, minH: number): boolean => {
    const geom = frame.geom;
    if (geom === undefined) return true;
    if (geom.visible === false) return false;
    if (geom.intersectsViewport === false) return false;
    if (typeof geom.width === 'number' && geom.width < minW) return false;
    if (typeof geom.height === 'number' && geom.height < minH) return false;
    return true;
  };
  const authUrl =
    /(?:^|[/?#&=._-])(login|signin|sign-in|sign_in|logon|passport|auth|sso|oauth|verify|account)(?:[/?#&=._-]|$)/i;
  const loginCopy =
    /登录|登陆|sign\s?in|log\s?in|password|密码|continue with|verify your identity|authentication required/i;
  // Cross-origin challenge copy (Issue #57 M5): a verification iframe whose text asks for a
  // drag / human check is a slider WITHOUT requiring a login word alongside it.
  const sliderCopy = /拖动滑块|滑动验证|请完成验证|人机验证|安全验证|完成拼图|按住滑块|slide to verify/i;
  const vendorOf = (haystack: string): string | undefined => {
    const h = haystack.toLowerCase();
    if (/bytedance|snssdk|verifycenter|rmc\.bytedance/.test(h)) return 'bytedance';
    if (/geetest|gt-|gt_|nc_iconfont|nc-container|nc_container/.test(h)) return 'geetest';
    if (/challenges\.cloudflare|turnstile|cloudflare/.test(h)) return 'cloudflare';
    if (/hcaptcha/.test(h)) return 'hcaptcha';
    if (/recaptcha/.test(h)) return 'recaptcha';
    return undefined;
  };
  for (const frame of frames) {
    const frameUrl = String(frame.url ?? '');
    const frameText = `${frame.title ?? ''} ${frame.text ?? ''}`;
    if (sliderCopy.test(frameText) && frameMeetsGeom(frame, 120, 60)) {
      const vendor = vendorOf(`${frameUrl} ${frameText}`);
      return {
        kind: 'slider',
        signals: ['frame:slider-text'],
        closable: false,
        confidence: 'high',
        ...(sanitizeAuthWallFrameUrl(frameUrl) === undefined
          ? {}
          : { frameUrl: sanitizeAuthWallFrameUrl(frameUrl) as string }),
        ...(vendor === undefined ? {} : { vendor }),
      };
    }
  }
  for (const frame of frames) {
    const frameUrl = String(frame.url ?? '');
    const frameText = `${frame.title ?? ''} ${frame.text ?? ''}`;
    if (authUrl.test(frameUrl) && loginCopy.test(frameText) && frameMeetsGeom(frame, 60, 30)) {
      const sanitizedFrameUrl = sanitizeAuthWallFrameUrl(frameUrl);
      return {
        kind: 'login_wall',
        signals: ['frame:auth', 'frame:login-text'],
        closable: false,
        confidence: 'medium',
        ...(sanitizedFrameUrl === undefined ? {} : { frameUrl: sanitizedFrameUrl }),
      };
    }
  }
  return null;
}

/**
 * Measure an iframe element's auth-wall geometry (Issue #111 P0-1), shared by the snapshot path
 * and the post-action recheck so both agree.
 *
 * - Walks the ancestor chain (including shadow hosts) checking `hidden`, `aria-hidden="true"`,
 *   `display:none`, `visibility:hidden` and `opacity <= 0.05`.
 * - `width`/`height` are the rect's **intersection with the viewport** (not the full element
 *   size), and `intersectsViewport` is false when that intersection is empty.
 * - Returns `undefined` when the frame element cannot be measured (legacy compatibility: the
 *   frame stays eligible, matching the pre-geom behaviour).
 */
export async function measureFrameElementGeom(
  frame: Frame,
): Promise<AuthWallFrameGeom | undefined> {
  let handle: ElementHandle | null = null;
  try {
    handle = await frame.frameElement();
  } catch {
    return undefined;
  }
  try {
    const measured = await handle
      .evaluate((el: any) => {
        const win = el.ownerDocument?.defaultView ?? null;
        let hidden = false;
        let node: any = el;
        let guard = 0;
        while (node !== null && node !== undefined && node.nodeType === 1 && guard < 200) {
          if (node.hidden === true) {
            hidden = true;
            break;
          }
          try {
            if (node.getAttribute?.('aria-hidden') === 'true') {
              hidden = true;
              break;
            }
          } catch {
            // Attribute access failure contributes no hidden signal.
          }
          const cs = win ? win.getComputedStyle(node) : null;
          if (cs !== null && cs !== undefined) {
            if (cs.display === 'none' || cs.visibility === 'hidden') {
              hidden = true;
              break;
            }
            if (
              cs.opacity !== undefined &&
              cs.opacity !== '' &&
              Number.parseFloat(cs.opacity) <= 0.05
            ) {
              hidden = true;
              break;
            }
          }
          if (node === el.ownerDocument?.body || node === el.ownerDocument?.documentElement) {
            break;
          }
          const parent = node.parentElement;
          if (parent !== null && parent !== undefined) {
            node = parent;
          } else if (node.parentNode && node.parentNode.host) {
            node = node.parentNode.host;
          } else {
            node = null;
          }
          guard += 1;
        }
        const r = el.getBoundingClientRect();
        const vw = Number(
          win?.innerWidth ?? el.ownerDocument?.documentElement?.clientWidth ?? 0,
        );
        const vh = Number(
          win?.innerHeight ?? el.ownerDocument?.documentElement?.clientHeight ?? 0,
        );
        const boxWidth = Math.max(0, Number(r.right) - Number(r.left));
        const boxHeight = Math.max(0, Number(r.bottom) - Number(r.top));
        const intersectWidth = Math.max(
          0,
          Math.min(vw, Number(r.right)) - Math.max(0, Number(r.left)),
        );
        const intersectHeight = Math.max(
          0,
          Math.min(vh, Number(r.bottom)) - Math.max(0, Number(r.top)),
        );
        const intersectsViewport = intersectWidth > 0 && intersectHeight > 0;
        return {
          visible: !hidden && boxWidth > 0 && boxHeight > 0,
          width: intersectsViewport ? intersectWidth : 0,
          height: intersectsViewport ? intersectHeight : 0,
          intersectsViewport,
        };
      })
      .catch(() => null);
    if (measured === null) return undefined;
    return {
      visible: measured.visible,
      width: measured.width,
      height: measured.height,
      intersectsViewport: measured.intersectsViewport,
    };
  } catch {
    return undefined;
  } finally {
    if (handle !== null) {
      await handle.dispose().catch(() => undefined);
    }
  }
}

/**
 * Deterministic auth-wall detection against a live page (Issue #25 Cap2, reused by the #57 M5
 * post-action recheck).
 *
 * Runs the same exported detector the full snapshot attaches: the main frame's DOM first, then the
 * cross-origin iframe fallback (OAuth/SSO/passport/challenge frames). Callers that already have
 * frame text (`buildSnapshot`) pass it in; the lightweight recheck lets `page` supply it, so the
 * detection coverage is identical without building a whole snapshot (no element/ax/card pass).
 */
export async function collectAuthWallFrameSignals(
  page: Page,
  main: Frame,
): Promise<AuthWallFrameSignal[]> {
  const signals: AuthWallFrameSignal[] = [];
  let candidates: Array<{ frame: Frame; depth: number }>;
  try {
    candidates = page
      .frames()
      .filter((frame) => frame !== main)
      .map((frame) => {
        let depth = 0;
        let parent = frame.parentFrame();
        while (parent !== null) {
          depth += 1;
          parent = parent.parentFrame();
        }
        return { frame, depth };
      })
      .filter((entry) => entry.depth <= 2)
      .sort((a, b) => a.depth - b.depth);
  } catch {
    return signals;
  }
  let frameIndex = 0;
  for (const { frame } of candidates) {
    if (frameIndex >= 4) break;
    frameIndex += 1;
    let text = '';
    try {
      text = await frame.evaluate(() =>
        String(
          (globalThis as unknown as { document?: { body?: { innerText?: string } } }).document
            ?.body?.innerText ?? '',
        ).slice(0, 2000),
      );
    } catch {
      text = '';
    }
    if (text.trim() === '') continue;
    const title = await frame.title().catch(() => '');
    // Issue #111 P0-1: measure via the shared helper so the snapshot path and this recheck agree.
    const geom = await measureFrameElementGeom(frame);
    signals.push({ url: frame.url(), title, text, ...(geom === undefined ? {} : { geom }) });
  }
  return signals;
}

async function detectAuthWallOnPage(
  page: Page,
  frames?: readonly AuthWallFrameSignal[],
): Promise<AuthWallDetection | null> {
  const main = page.mainFrame();
  try {
    // Pass the thresholds through the single evaluate arg so the in-page detector uses exactly
    // the reviewed constants (Playwright only forwards one argument to the page function).
    const detected = (await page.evaluate(detectAuthWall as never, {
      url: main.url(),
      thresholds: AUTH_WALL_THRESHOLDS,
    } as never)) as AuthWallDetection | null;
    if (detected !== null && detected !== undefined) {
      // Issue #111: the in-page detector attaches a desensitised-by-construction evidence; run it
      // through the contract sanitizer so `AuthWallInfo.evidence` is always a sanitizer output.
      if (detected.evidence !== undefined) {
        const sanitizedEvidence = sanitizeAuthWallEvidence(detected.evidence);
        if (sanitizedEvidence === undefined) {
          delete detected.evidence;
        } else {
          detected.evidence = sanitizedEvidence;
        }
      }
      return detected;
    }
  } catch {
    // A page mid-navigation that refuses the evaluate falls back to the frame scan.
  }
  const frameSignals = frames ?? (await collectAuthWallFrameSignals(page, main));
  const frameVerdict = detectAuthWallInFrames(frameSignals);
  if (frameVerdict !== null && frameVerdict.evidence !== undefined) {
    const sanitizedEvidence = sanitizeAuthWallEvidence(frameVerdict.evidence);
    if (sanitizedEvidence === undefined) {
      delete frameVerdict.evidence;
    } else {
      frameVerdict.evidence = sanitizedEvidence;
    }
  }
  return frameVerdict;
}

/**
 * How long the post-click new-tab wait falls back to polling when no popup event arrives. A
 * `target="_blank"` / OAuth popup is delivered by the browser as a `page` event, so this short
 * fallback only covers an event that never fires — replacing the old fixed ~700ms spin.
 */
export const NEW_TAB_FALLBACK_MS = 150;

/**
 * Resolve a newly opened tab after an action, event-driven rather than a fixed spin.
 *
 * `scan` reports any tab not in `knownTabs`; `subscribe` registers a callback fired when the
 * browser opens a new `page` and returns its unsubscribe. We scan once immediately (a popup can
 * register synchronously during the click), then wait for the event and only fall back to a short
 * {@link NEW_TAB_FALLBACK_MS} poll if it never arrives. A click that opens nothing therefore no
 * longer burns ~700ms, while a click that does open a page still resolves it.
 */
export async function awaitNewTabOpen(
  scan: () => [string, Page] | undefined,
  subscribe: (listener: () => void) => () => void,
  timeoutMs: number,
): Promise<[string, Page] | undefined> {
  const already = scan();
  if (already !== undefined) return already;
  return await new Promise<[string, Page] | undefined>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    let unsubscribe: () => void = () => undefined;
    function finish(value: [string, Page] | undefined): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(value);
    }
    function onPage(): void {
      // The session's own `page` listener runs first (registered at session creation), so by the
      // time this fires the new tab is already in the page map that `scan` reads.
      const found = scan();
      if (found !== undefined) finish(found);
    }
    timer = setTimeout(() => finish(scan()), timeoutMs);
    unsubscribe = subscribe(onPage);
    // A page may have registered between the first scan and attaching the listener.
    const race = scan();
    if (race !== undefined) finish(race);
  });
}

/**
 * Issue #112 P0-1: obstruction-overlay detector for L3a→L2 clearing.
 *
 * `detectAuthWall` deliberately ignores no-auth promo/interference overlays (Issue #111 L1:
 * a promo card is not a wall), which made the L3a→L2 path unreachable in a real browser.
 * When an action is actually blocked (`obscured_action`) or the snapshot is mostly obscured
 * (`obscured_snapshot`), this separate detector finds a visible overlay that:
 *   - is an overlay/dialog/fixed-high-z surface,
 *   - carries NO auth/verification control at all (password/QR/SSO/phone+SMS/captcha/slider/
 *     auth iframe/aria-modal all fail closed),
 *   - has a real same-layer close control (not a close button inside a nested promo sub-banner),
 *   - and either covers part of the viewport or intercepts the elementFromPoint grid.
 * It tags the chosen container `data-sl-obstruction="1"` so the obstruction-mode L2 locate
 * step clicks the exact overlay that was probed, never another overlay on the page.
 */
export function detectObstructionOverlayInPage(input?: {
  url?: string;
  thresholds?: Partial<AuthWallThresholds>;
}): AuthWallDetection | null {
  // Self-contained for Playwright serialization: no module-level references inside.
  const g = globalThis as unknown as { document?: any; innerWidth?: number; innerHeight?: number };
  const doc = g.document;
  if (doc === null || doc === undefined || doc.body === null || doc.body === undefined) {
    return null;
  }
  const win = doc.defaultView ?? g;
  const qsa = (root: any, selector: string): any[] => {
    try {
      const found = root.querySelectorAll(selector);
      return found === null || found === undefined ? [] : Array.from(found as ArrayLike<any>);
    } catch {
      return [];
    }
  };
  const styleOf = (element: any): any => {
    try {
      return win.getComputedStyle(element);
    } catch {
      return null;
    }
  };
  const textOf = (node: any): string =>
    String((node && (node.innerText ?? node.textContent)) ?? '');
  const haystackOf = (element: any): string => {
    const parts: string[] = [];
    try {
      const cls = element.className;
      if (typeof cls === 'string') parts.push(cls);
      parts.push(String(element.id ?? ''));
      parts.push(String(element.getAttribute?.('aria-label') ?? ''));
      parts.push(String(element.getAttribute?.('title') ?? ''));
      parts.push(String(element.getAttribute?.('alt') ?? ''));
      parts.push(String(element.getAttribute?.('src') ?? ''));
      parts.push(String(element.getAttribute?.('name') ?? ''));
      parts.push(String(element.getAttribute?.('placeholder') ?? ''));
      parts.push(String(element.getAttribute?.('type') ?? ''));
      parts.push(String(element.getAttribute?.('autocomplete') ?? ''));
      parts.push(String(element.getAttribute?.('data-testid') ?? ''));
    } catch {
      // Ignore attribute-access failures.
    }
    return parts.join(' ').toLowerCase();
  };
  const layoutAvailable = (): boolean => {
    try {
      const bodyRect = doc.body.getBoundingClientRect?.();
      if (bodyRect !== undefined && bodyRect !== null && (bodyRect.height > 0 || bodyRect.width > 0)) {
        return true;
      }
      const rootRect = doc.documentElement?.getBoundingClientRect?.();
      return rootRect !== undefined && rootRect !== null && (rootRect.height > 0 || rootRect.width > 0);
    } catch {
      return false;
    }
  };
  const hasLayout = layoutAvailable();
  const isVisible = (element: any): boolean => {
    if (element === null || element === undefined) return false;
    let node = element;
    while (node !== null && node !== undefined && node.nodeType === 1) {
      if (node.hidden === true) return false;
      try {
        if (node.getAttribute?.('aria-hidden') === 'true') return false;
      } catch {
        // Ignore.
      }
      const style = styleOf(node);
      if (style !== null && style !== undefined) {
        if (style.display === 'none') return false;
        if (style.visibility === 'hidden') return false;
        if (
          style.opacity !== undefined &&
          style.opacity !== '' &&
          Number.parseFloat(style.opacity) <= 0.05
        ) {
          return false;
        }
      }
      if (node === doc.body || node === doc.documentElement) break;
      node = node.parentElement;
    }
    if (hasLayout) {
      try {
        const rect = element.getBoundingClientRect();
        if (rect === null || rect === undefined || rect.width <= 0 || rect.height <= 0) return false;
      } catch {
        // Fall through to the style verdict.
      }
    }
    return true;
  };
  const rectOf = (element: any): { x: number; y: number; width: number; height: number } | null => {
    try {
      const r = element.getBoundingClientRect();
      if (r === null || r === undefined) return null;
      return {
        x: Number(r.left ?? r.x ?? 0),
        y: Number(r.top ?? r.y ?? 0),
        width: Number(r.width ?? 0),
        height: Number(r.height ?? 0),
      };
    } catch {
      return null;
    }
  };
  const viewportSize = (): { width: number; height: number } => {
    const width = Number(win.innerWidth ?? doc.documentElement?.clientWidth ?? 0);
    const height = Number(win.innerHeight ?? doc.documentElement?.clientHeight ?? 0);
    return { width: width > 0 ? width : 0, height: height > 0 ? height : 0 };
  };
  const overlapArea = (
    rect: { x: number; y: number; width: number; height: number },
    vp: { width: number; height: number },
  ): number => {
    const left = Math.max(0, rect.x);
    const top = Math.max(0, rect.y);
    const right = Math.min(vp.width, rect.x + rect.width);
    const bottom = Math.min(vp.height, rect.y + rect.height);
    return Math.max(0, right - left) * Math.max(0, bottom - top);
  };
  const composedContains = (ancestor: any, node: any): boolean => {
    let current = node;
    let guard = 0;
    while (current !== null && current !== undefined && guard < 200) {
      if (current === ancestor) return true;
      if (current.assignedSlot) current = current.assignedSlot;
      else {
        const parent = current.parentNode;
        if (parent === null || parent === undefined) return false;
        current = parent.nodeType === 11 && parent.host ? parent.host : parent;
      }
      guard += 1;
    }
    return false;
  };
  const NON_TEXT_TYPES = new Set([
    'hidden',
    'checkbox',
    'radio',
    'submit',
    'button',
    'reset',
    'file',
    'image',
    'range',
    'color',
    'date',
    'datetime-local',
    'month',
    'week',
    'time',
  ]);
  const phoneSmsAuthIn = (root: any): boolean => {
    let phone = false;
    let sms = false;
    for (const field of qsa(root, 'input, textarea')) {
      if (!isVisible(field)) continue;
      const tag = String(field.tagName ?? '').toLowerCase();
      const type = String(field.getAttribute?.('type') ?? '').toLowerCase();
      if (tag === 'input' && (NON_TEXT_TYPES.has(type) || type === 'search')) continue;
      const hay = haystackOf(field);
      if (/搜索|search/.test(hay)) continue;
      const isPhone =
        type === 'tel' ||
        /(?:^|[^a-z])(?:phone|mobile|tel)(?:[^a-z]|$)|手机号?|电话号码?|请输入手机|手机验证/.test(
          hay,
        );
      const isSms =
        /one-time-code/.test(hay) ||
        /(?:^|[^a-z])(?:otp|sms[_-]?code|verify[_-]?code|verification[_-]?code)(?:[^a-z]|$)|验证码|校验码|动态码/.test(
          hay,
        );
      if (isPhone && !isSms) phone = true;
      if (isSms && !isPhone) sms = true;
    }
    const getCode = qsa(
      root,
      'button, a, [role="button"], input[type="button"], input[type="submit"], span, div',
    ).some((element) => {
      if (!isVisible(element)) return false;
      const label = `${textOf(element)} ${String(element.getAttribute?.('value') ?? '')} ${String(
        element.getAttribute?.('aria-label') ?? '',
      )}`.toLowerCase();
      if (label.length > 80) return false;
      return /获取验证码|发送验证码|获取短信验证码|发送短信验证码|重新获取|获取校验码|get\s?code|send\s?code|send\s?otp|get\s?otp/.test(
        label,
      );
    });
    return phone && (sms || getCode);
  };
  const QR_KEYWORD = /qrcode|qr-code|qr_code|login-qr|scan-?login|扫码|二维码/;
  const SSO_PATTERN =
    /使用\s*(?:google|apple|github|微信|wechat|qq|企业|sso|飞书|钉钉|支付宝)|continue with|sign\s?in with|log\s?in with|单点登录|一键登录|企业登录|oauth/i;
  const authControlIn = (container: any): boolean => {
    // Fail closed on an aria-modal login surface or any explicit auth/challenge cue.
    if (String(container.getAttribute?.('aria-modal') ?? '') === 'true') return true;
    const hay = `${haystackOf(container)} ${textOf(container).toLowerCase()}`;
    if (
      /captcha|geetest|verifycenter|verify-?(?:box|slider|widget)|人机验证|安全验证|滑动验证|拖动滑块|滑块|扫码登录|扫码.{0,4}登录/.test(
        hay,
      )
    ) {
      return true;
    }
    if (
      qsa(
        container,
        'input[type="password"], input[name*="password"], input[autocomplete="current-password"], input[type="tel"]',
      ).some(isVisible)
    ) {
      return true;
    }
    if (
      qsa(container, 'canvas, svg, img, [class], [id], [data-testid]').some(
        (el) => isVisible(el) && QR_KEYWORD.test(haystackOf(el)),
      )
    ) {
      return true;
    }
    const hasSso =
      qsa(container, 'button, a, [role="button"], input[type="button"], input[type="submit"]').some(
        (el) =>
          isVisible(el) &&
          SSO_PATTERN.test(
            `${textOf(el)} ${String(el.getAttribute?.('value') ?? '')} ${haystackOf(el)}`.toLowerCase(),
          ),
      ) ||
      qsa(container, 'iframe').some(
        (fr) =>
          isVisible(fr) &&
          /oauth|sso|passport|accounts\.google|appleid|login\.microsoftonline|captcha|geetest|recaptcha|hcaptcha|turnstile|verifycenter|challenge/i.test(
            String(fr.getAttribute?.('src') ?? '').toLowerCase(),
          ),
      );
    if (hasSso) return true;
    if (phoneSmsAuthIn(container)) return true;
    return false;
  };
  const NESTED_BANNER =
    /(?:^|[-_ ])(?:banner|promo|promotion|advert|ad)(?:[-_ ]|$)|sub-?(?:banner|promo)|通知条?|推广|广告|横幅|提示条/i;
  const sameLayer = (control: any, container: any): boolean => {
    let node = control.parentElement;
    let guard = 0;
    while (node !== null && node !== undefined && node !== container && guard < 40) {
      const cls = typeof node.className === 'string' ? node.className : '';
      const id = String(node.id ?? '');
      const role = String(node.getAttribute?.('role') ?? '').toLowerCase();
      if (role === 'dialog' || role === 'alertdialog') return false;
      if (NESTED_BANNER.test(`${cls} ${id}`)) return false;
      node = node.parentElement;
      guard += 1;
    }
    return true;
  };
  const findCloseControl = (
    container: any,
  ): { target: any; descriptor: string } | null => {
    const controls = qsa(
      container,
      'button, a, [role="button"], span, i, svg, [aria-label], [title], [class*="close"]',
    );
    for (const element of controls) {
      if (!isVisible(element)) continue;
      const aria = String(element.getAttribute?.('aria-label') ?? '').toLowerCase();
      const title = String(element.getAttribute?.('title') ?? '').toLowerCase();
      const label = textOf(element).trim();
      const cls = typeof element.className === 'string' ? element.className.toLowerCase() : '';
      const strong =
        /关闭|close|dismiss/.test(aria) ||
        /关闭|close/.test(title) ||
        label === '×' ||
        label === '✕' ||
        label === '✖' ||
        label === '关闭' ||
        label.toLowerCase() === 'close' ||
        /(^|[-_ ])close([-_ ]|$)|close-?(?:btn|button|icon)/.test(cls);
      if (!strong || !sameLayer(element, container)) continue;
      let target = element;
      let node = element;
      while (node !== null && node !== undefined && node.nodeType === 1 && node !== container) {
        const nodeTag = String(node.tagName ?? '').toLowerCase();
        const nodeRole = String(node.getAttribute?.('role') ?? '').toLowerCase();
        if (nodeTag === 'button' || nodeTag === 'a' || nodeRole === 'button') {
          target = node;
          break;
        }
        node = node.parentElement;
      }
      const targetTag = String(target.tagName ?? '').toLowerCase();
      const targetRole = String(target.getAttribute?.('role') ?? '').toLowerCase();
      return {
        target,
        descriptor: targetRole !== '' ? `${targetTag} role=${targetRole}` : targetTag,
      };
    }
    return null;
  };
  const thresholdGrid = Math.max(1, Math.floor(Number(input?.thresholds?.grid) || 5));
  // Clear stale obstruction tags from earlier probes before re-scanning.
  for (const stale of qsa(doc, '[data-sl-obstruction]')) {
    try {
      stale.removeAttribute('data-sl-obstruction');
    } catch {
      // Ignore immutable nodes.
    }
  }
  const containers = qsa(
    doc,
    '[role="dialog"], [role="alertdialog"], dialog, [class*="modal"], [class*="dialog"], [class*="overlay"], [class*="mask"], [class*="popup"], [class*="promo"], [class*="advert"], [class*="banner"], [class*="guide"], [class*="notice"], [class*="float"], [class*="toast"], [style*="position: fixed"], [style*="position:fixed"]',
  );
  const vp = viewportSize();
  const vpArea = vp.width * vp.height;
  for (const container of containers) {
    if (!isVisible(container)) continue;
    const tagName = String(container.tagName ?? '').toLowerCase();
    if (tagName === 'body' || tagName === 'html') continue;
    const role = String(container.getAttribute?.('role') ?? '');
    const style = styleOf(container);
    const zIndex = Number.parseInt(String(style?.zIndex ?? '0'), 10) || 0;
    const positioned =
      style !== null && (style.position === 'fixed' || style.position === 'absolute');
    const looksDialog = role === 'dialog' || role === 'alertdialog' || tagName === 'dialog';
    const looksOverlay = /modal|dialog|overlay|mask|popup|promo|advert|banner|guide|notice|float|toast/.test(
      haystackOf(container),
    );
    const isOverlay = looksDialog || looksOverlay || (positioned && zIndex >= 50);
    if (!isOverlay) continue;
    if (authControlIn(container)) continue;
    // A nested promo/notice inside a real auth/verification container must never be treated as
    // an obstruction we may close (closing it could be mistaken for dismissing the auth wall).
    let blockedByAuthAncestor = false;
    let ancestor = container.parentElement;
    let ancestorGuard = 0;
    while (
      ancestor !== null &&
      ancestor !== undefined &&
      ancestor !== doc.body &&
      ancestor !== doc.documentElement &&
      ancestorGuard < 40
    ) {
      const ancTag = String(ancestor.tagName ?? '').toLowerCase();
      const ancRole = String(ancestor.getAttribute?.('role') ?? '').toLowerCase();
      const ancHay = haystackOf(ancestor);
      const ancLooksSurface =
        ancRole === 'dialog' ||
        ancRole === 'alertdialog' ||
        ancTag === 'dialog' ||
        String(ancestor.getAttribute?.('aria-modal') ?? '') === 'true' ||
        /modal|dialog|overlay|mask|popup|login|signin|passport/.test(ancHay);
      if (ancLooksSurface && authControlIn(ancestor)) {
        blockedByAuthAncestor = true;
        break;
      }
      ancestor = ancestor.parentElement;
      ancestorGuard += 1;
    }
    if (blockedByAuthAncestor) continue;
    const close = findCloseControl(container);
    if (close === null) continue;
    let viewportRatio = 0;
    let hitRatio = 0;
    let coveredRatio = 0;
    let hitSamples = 0;
    if (hasLayout) {
      const rect = rectOf(container);
      if (rect === null) continue;
      viewportRatio = vpArea > 0 ? overlapArea(rect, vp) / vpArea : 0;
      const total = thresholdGrid * thresholdGrid;
      let hits = 0;
      let covered = 0;
      if (vp.width > 0 && vp.height > 0) {
        for (let ix = 0; ix < thresholdGrid; ix += 1) {
          for (let iy = 0; iy < thresholdGrid; iy += 1) {
            const cx = ((ix + 0.5) / thresholdGrid) * vp.width;
            const cy = ((iy + 0.5) / thresholdGrid) * vp.height;
            let hit: any = doc.elementFromPoint ? doc.elementFromPoint(cx, cy) : null;
            let guard = 0;
            while (hit?.shadowRoot?.elementFromPoint && guard < 20) {
              const inner = hit.shadowRoot.elementFromPoint(cx, cy);
              if (inner === null || inner === undefined || inner === hit) break;
              hit = inner;
              guard += 1;
            }
            if (hit === container || composedContains(container, hit)) {
              hits += 1;
              covered += 1;
            }
          }
        }
      }
      hitSamples = hits;
      hitRatio = total > 0 ? hits / total : 0;
      coveredRatio = total > 0 ? covered / total : 0;
      // Require at least some viewport overlap or one intercepted sample; a zero-box /
      // offscreen overlay is not obstructing the page.
      if (!(viewportRatio >= 0.01 || hitSamples >= 1)) continue;
    }
    try {
      container.setAttribute('data-sl-obstruction', '1');
    } catch {
      // Immutable node: locate will still re-find the overlay by scanning.
    }
    const round4 = (value: number): number => Math.round(value * 10000) / 10000;
    const descriptor = role !== '' ? `${tagName} role=${role.toLowerCase()}` : tagName;
    return {
      kind: 'login_modal',
      signals: ['obstruction-overlay', 'close-control'],
      closable: true,
      confidence: 'medium',
      evidence: {
        schemaVersion: 1,
        evaluatedAt: new Date().toISOString(),
        detector: 'rules',
        branch: 'login_modal',
        kind: 'login_modal',
        confidence: 'medium',
        signals: ['login_modal', 'login', 'overlay', 'modal'],
        candidate: {
          descriptor,
          viewportRatio: round4(viewportRatio),
          hitRatio: round4(hitRatio),
          coveredRatio: round4(coveredRatio),
          hitSamples,
          hasVisiblePassword: false,
          hasVisibleQr: false,
          hasVisibleSso: false,
          hasVisibleAuthControl: false,
          closable: true,
        } as AuthWallEvidence['candidate'],
      },
    };
  }
  return null;
}

/**
 * The browser-context half of the deterministic dismiss attempt (Issue #25 Cap2 → #111 L2).
 *
 * Same-layer locate: scan only real login overlays (the same `isOverlay` judgement `detectAuthWall`
 * uses, so a nav login/close button is never clicked), find a strong close control, and verify it
 * is a *same-layer* control — a `×` that lives inside a nested promo sub-banner must NOT be
 * clicked. The located control is tagged with `data-sl-dismiss="1"` so the provider can click it
 * with Playwright first (and fall back to one DOM click); `dismissAuthWallInPage` clicks it
 * directly for the layout-less unit path.
 */
const AUTH_WALL_DISMISS_ATTR = 'data-sl-dismiss';

export interface AuthWallLocateResult {
  found: boolean;
  sameLayerVerified: boolean;
  descriptor?: string;
  reason?: 'no_control' | 'same_layer_failed';
}

export function locateAuthWallDismissControlInPage(options?: {
  safeMode?: boolean;
  /** Issue #112 P0-1: allow a no-auth interference/promo overlay (tagged by the obstruction probe). */
  allowObstruction?: boolean;
}): AuthWallLocateResult {
  // Declared inside the function body (not a module const) so Playwright's function serialization
  // ships it into the page — a free module reference would be a ReferenceError there.
  const DISMISS_ATTR = 'data-sl-dismiss';
  const safeMode = options?.safeMode === true;
  const allowObstruction = options?.allowObstruction === true;
  const g = globalThis as unknown as { document?: any };
  const doc = g.document;
  if (doc === null || doc === undefined) {
    return { found: false, sameLayerVerified: false, reason: 'no_control' };
  }
  const win = doc.defaultView ?? g;
  const qsa = (root: any, selector: string): any[] => {
    try {
      const found = root.querySelectorAll(selector);
      return found === null || found === undefined ? [] : Array.from(found as ArrayLike<any>);
    } catch {
      return [];
    }
  };
  const styleOf = (element: any): any => {
    try {
      return win.getComputedStyle(element);
    } catch {
      return null;
    }
  };
  const textOf = (node: any): string =>
    String((node && (node.innerText ?? node.textContent)) ?? '');
  const layoutAvailable = (): boolean => {
    try {
      const bodyRect = doc.body.getBoundingClientRect?.();
      if (bodyRect !== undefined && bodyRect !== null && (bodyRect.height > 0 || bodyRect.width > 0)) {
        return true;
      }
      const rootRect = doc.documentElement?.getBoundingClientRect?.();
      return rootRect !== undefined && rootRect !== null && (rootRect.height > 0 || rootRect.width > 0);
    } catch {
      return false;
    }
  };
  const hasLayout = layoutAvailable();
  const isVisible = (element: any): boolean => {
    if (element === null || element === undefined) return false;
    let node = element;
    while (node !== null && node !== undefined && node.nodeType === 1) {
      if (node.hidden === true) return false;
      try {
        if (node.getAttribute?.('aria-hidden') === 'true') return false;
      } catch {
        // Ignore attribute-access failures.
      }
      const style = styleOf(node);
      if (style !== null && style !== undefined) {
        if (style.display === 'none') return false;
        if (style.visibility === 'hidden') return false;
        if (
          style.opacity !== undefined &&
          style.opacity !== '' &&
          Number.parseFloat(style.opacity) <= 0.05
        ) {
          return false;
        }
      }
      if (node === doc.body || node === doc.documentElement) break;
      node = node.parentElement;
    }
    if (hasLayout) {
      try {
        const rect = element.getBoundingClientRect();
        if (rect === null || rect === undefined || rect.width <= 0 || rect.height <= 0) return false;
      } catch {
        // Fall back to the style/ancestor verdict.
      }
    }
    return true;
  };
  const haystackOf = (element: any): string => {
    const parts: string[] = [];
    try {
      const cls = element.className;
      if (typeof cls === 'string') parts.push(cls);
      parts.push(String(element.id ?? ''));
      parts.push(String(element.getAttribute?.('aria-label') ?? ''));
      parts.push(String(element.getAttribute?.('title') ?? ''));
      parts.push(String(element.getAttribute?.('alt') ?? ''));
      parts.push(String(element.getAttribute?.('src') ?? ''));
      parts.push(String(element.getAttribute?.('name') ?? ''));
      parts.push(String(element.getAttribute?.('placeholder') ?? ''));
      parts.push(String(element.getAttribute?.('type') ?? ''));
      parts.push(String(element.getAttribute?.('autocomplete') ?? ''));
      parts.push(String(element.getAttribute?.('data-testid') ?? ''));
    } catch {
      // Ignore attribute-access failures.
    }
    return parts.join(' ').toLowerCase();
  };
  // P1-1: align auth-field haystack with `detectAuthWall` (name/placeholder/autocomplete included).
  const haystackOfField = (element: any): string =>
    [
      element.getAttribute?.('type'),
      element.getAttribute?.('name'),
      element.getAttribute?.('id'),
      element.getAttribute?.('placeholder'),
      element.getAttribute?.('aria-label'),
      element.getAttribute?.('autocomplete'),
      element.getAttribute?.('title'),
    ]
      .filter((value) => value !== null && value !== undefined)
      .join(' ')
      .toLowerCase();
  // A nested floating sub-banner / promo / notice inside the modal: its own `×` must not close
  // the parent login overlay.
  const NESTED_BANNER =
    /(?:^|[-_ ])(?:banner|promo|promotion|advert|ad)(?:[-_ ]|$)|sub-?(?:banner|promo)|通知条?|推广|广告|横幅|提示条/i;
  const QR_KEYWORD = /qrcode|qr-code|qr_code|login-qr|scan-?login|扫码|二维码/;
  const SSO_PATTERN =
    /使用\s*(?:google|apple|github|微信|wechat|qq|企业|sso|飞书|钉钉|支付宝)|continue with|sign\s?in with|log\s?in with|单点登录|一键登录|企业登录|oauth/i;
  const NON_TEXT_INPUT_TYPES = new Set([
    'hidden',
    'checkbox',
    'radio',
    'submit',
    'button',
    'reset',
    'file',
    'image',
    'range',
    'color',
    'date',
    'datetime-local',
    'month',
    'week',
    'time',
  ]);
  const hasGetCodeControl = (root: any): boolean =>
    qsa(
      root,
      'button, a, [role="button"], input[type="button"], input[type="submit"], span, div',
    ).some((el) => {
      if (!isVisible(el)) return false;
      const label = `${textOf(el)} ${String(el.getAttribute?.('value') ?? '')} ${String(
        el.getAttribute?.('aria-label') ?? '',
      )}`.toLowerCase();
      if (label.length > 80) return false;
      return /获取验证码|发送验证码|获取短信验证码|发送短信验证码|重新获取|获取校验码|get\s?code|send\s?code|send\s?otp|get\s?otp/.test(
        label,
      );
    });
  // P1-1 / P1-2: fail closed on every real auth/verification surface, both on the candidate
  // itself and on any containing overlay/dialog ancestor.
  const hasAuthControlIn = (root: any): boolean => {
    if (String(root.getAttribute?.('aria-modal') ?? '') === 'true') return true;
    const hay = `${haystackOf(root)} ${(textOf(root) || '').toLowerCase()}`;
    if (
      /captcha|geetest|verifycenter|verify-?(?:box|slider|widget)|人机验证|安全验证|滑动验证|拖动滑块|滑块|扫码登录|扫码.{0,4}登录/.test(
        hay,
      )
    ) {
      return true;
    }
    if (
      qsa(
        root,
        'input[type="password"], input[name*="password"], input[autocomplete="current-password"], input[type="tel"]',
      ).some(isVisible)
    ) {
      return true;
    }
    if (
      qsa(root, 'canvas, svg, img, [class], [id], [data-testid]').some(
        (el) => isVisible(el) && QR_KEYWORD.test(haystackOf(el)),
      )
    ) {
      return true;
    }
    const hasSso =
      qsa(root, 'button, a, [role="button"], input[type="button"], input[type="submit"]').some(
        (el) =>
          isVisible(el) &&
          SSO_PATTERN.test(
            `${textOf(el)} ${String(el.getAttribute?.('value') ?? '')} ${haystackOf(el)}`.toLowerCase(),
          ),
      ) ||
      qsa(root, 'iframe').some(
        (fr) =>
          isVisible(fr) &&
          /oauth|sso|passport|accounts\.google|appleid|login\.microsoftonline|captcha|geetest|recaptcha|hcaptcha|turnstile|verifycenter|challenge/.test(
            String(fr.getAttribute?.('src') ?? '').toLowerCase(),
          ),
      );
    if (hasSso) return true;
    let hasVisiblePhone = false;
    let hasVisibleSms = false;
    for (const field of qsa(root, 'input, textarea')) {
      if (!isVisible(field)) continue;
      const fieldTag = String(field.tagName ?? '').toLowerCase();
      const fieldType = String(field.getAttribute?.('type') ?? '').toLowerCase();
      if (
        fieldTag === 'input' &&
        (NON_TEXT_INPUT_TYPES.has(fieldType) || fieldType === 'search')
      ) {
        continue;
      }
      const fieldHay = haystackOfField(field);
      if (/搜索|search/.test(fieldHay)) continue;
      const isPhoneField =
        fieldType === 'tel' ||
        /(?:^|[^a-z])(?:phone|mobile|tel)(?:[^a-z]|$)|手机号?|电话号码?|请输入手机|手机验证/.test(
          fieldHay,
        );
      const isSmsField =
        /one-time-code/.test(fieldHay) ||
        /(?:^|[^a-z])(?:otp|sms[_-]?code|verify[_-]?code|verification[_-]?code)(?:[^a-z]|$)|验证码|校验码|动态码/.test(
          fieldHay,
        );
      if (isPhoneField && !isSmsField) hasVisiblePhone = true;
      if (isSmsField && !isPhoneField) hasVisibleSms = true;
    }
    return hasVisiblePhone && (hasVisibleSms || hasGetCodeControl(root));
  };
  const sameLayer = (control: any, container: any): boolean => {
    let node = control.parentElement;
    let guard = 0;
    while (node !== null && node !== undefined && node !== container && guard < 40) {
      const cls = typeof node.className === 'string' ? node.className : '';
      const id = String(node.id ?? '');
      const role = String(node.getAttribute?.('role') ?? '').toLowerCase();
      if (role === 'dialog' || role === 'alertdialog') return false;
      if (NESTED_BANNER.test(`${cls} ${id}`)) return false;
      node = node.parentElement;
      guard += 1;
    }
    return true;
  };
  // P1-2 (B1 regression): the default path must keep the original B1 scan scope; promo/guide
  // selectors are only considered in obstruction mode, after the same ancestor auth check.
  const scanned = qsa(
    doc,
    allowObstruction
      ? '[role="dialog"], [role="alertdialog"], dialog, [class*="modal"],[class*="dialog"],[class*="login"],[class*="signin"],[class*="passport"],[class*="overlay"],[class*="mask"],[class*="popup"],[class*="promo"],[class*="advert"],[class*="banner"],[class*="guide"],[class*="notice"],[class*="float"],[class*="toast"]'
      : '[role="dialog"], dialog, [class*="modal"],[class*="dialog"],[class*="login"],[class*="signin"],[class*="passport"],[class*="overlay"],[class*="mask"]',
  );
  const obstructionScanned: any[] = [];
  const containers: any[] = [];
  for (const el of [
    ...qsa(doc, '[data-sl-obstruction="1"]'),
    ...scanned,
    ...obstructionScanned,
  ]) {
    if (!containers.includes(el)) containers.push(el);
  }
  let sawStrong = false;
  let sawNestedReject = false;
  for (const container of containers) {
    if (!isVisible(container)) continue;
    const containerText = (textOf(container) || '').toLowerCase();
    const hasLogin =
      /登录|登陆|sign\s?in|log\s?in|密码|扫码/.test(containerText) ||
      qsa(container, 'input[type="password"]').length > 0;
    if (!hasLogin && !allowObstruction) continue;
    const role = String(container.getAttribute?.('role') ?? '');
    const tagName = String(container.tagName ?? '').toLowerCase();
    const style = styleOf(container);
    const zIndex = Number.parseInt(String(style?.zIndex ?? '0'), 10) || 0;
    const positioned =
      style !== null && (style.position === 'fixed' || style.position === 'absolute');
    const looksDialog =
      role === 'dialog' || role === 'alertdialog' || tagName === 'dialog';
    const looksOverlay = allowObstruction
      ? /modal|dialog|overlay|mask|popup|passport|promo|advert|banner|guide|notice|float|toast/.test(
          haystackOf(container),
        )
      : /modal|dialog|overlay|mask|popup|passport/.test(haystackOf(container));
    const taggedObstruction =
      allowObstruction && String(container.getAttribute?.('data-sl-obstruction') ?? '') === '1';
    const isOverlay = taggedObstruction || looksDialog || looksOverlay || (positioned && zIndex >= 50);
    if (!isOverlay) continue;
    // Issue #111 P1-3 / #112 P1-4/P1-1: safe mode must never click a control inside a real auth
    // surface — password/QR/SSO/phone+SMS, captcha/slider cues, or an `aria-modal` dialog are skipped.
    if (safeMode && hasAuthControlIn(container)) continue;
    // Issue #112 P1-2: never select a nested promo/notice child inside a real auth/verification
    // overlay, even in allowObstruction mode (mirrors detectObstructionOverlayInPage).
    let blockedByAuthAncestor = false;
    let ancestor = container.parentElement;
    let ancestorGuard = 0;
    while (
      ancestor !== null &&
      ancestor !== undefined &&
      ancestor !== doc.body &&
      ancestor !== doc.documentElement &&
      ancestorGuard < 40
    ) {
      const ancTag = String(ancestor.tagName ?? '').toLowerCase();
      const ancRole = String(ancestor.getAttribute?.('role') ?? '').toLowerCase();
      const ancHay = haystackOf(ancestor);
      const ancLooksSurface =
        ancRole === 'dialog' ||
        ancRole === 'alertdialog' ||
        ancTag === 'dialog' ||
        String(ancestor.getAttribute?.('aria-modal') ?? '') === 'true' ||
        /modal|dialog|overlay|mask|popup|login|signin|passport/.test(ancHay);
      if (ancLooksSurface && hasAuthControlIn(ancestor)) {
        blockedByAuthAncestor = true;
        break;
      }
      ancestor = ancestor.parentElement;
      ancestorGuard += 1;
    }
    if (blockedByAuthAncestor) continue;
    const controls = qsa(
      container,
      'button, a, [role="button"], span, i, svg, [aria-label], [title], [class*="close"]',
    );
    for (const element of controls) {
      if (!isVisible(element)) continue;
      const aria = String(element.getAttribute?.('aria-label') ?? '').toLowerCase();
      const title = String(element.getAttribute?.('title') ?? '').toLowerCase();
      const label = textOf(element).trim();
      const cls = typeof element.className === 'string' ? element.className.toLowerCase() : '';
      const strong =
        /关闭|close|dismiss/.test(aria) ||
        /关闭|close/.test(title) ||
        label === '×' ||
        label === '✕' ||
        label === '✖' ||
        label === '关闭' ||
        label.toLowerCase() === 'close' ||
        /(^|[-_ ])close([-_ ]|$)|close-?(?:btn|button|icon)/.test(cls);
      if (!strong) continue;
      sawStrong = true;
      if (!sameLayer(element, container)) {
        sawNestedReject = true;
        continue;
      }
      // Climb to a real clickable ancestor: an `<svg class="icon-close">` has no `.click()`.
      // Bounded by `container` (P1-3): never climb past the overlay and tag/click an unrelated
      // outer button/link.
      let target = element;
      let node = element;
      while (node !== null && node !== undefined && node.nodeType === 1 && node !== container) {
        const nodeTag = String(node.tagName ?? '').toLowerCase();
        const nodeRole = String(node.getAttribute?.('role') ?? '').toLowerCase();
        if (nodeTag === 'button' || nodeTag === 'a' || nodeRole === 'button') {
          target = node;
          break;
        }
        node = node.parentElement;
      }
      try {
        target.setAttribute(DISMISS_ATTR, '1');
      } catch {
        // An immutable node still reports a location; the click path will simply fail closed.
      }
      const targetTag = String(target.tagName ?? '').toLowerCase();
      const targetRole = String(target.getAttribute?.('role') ?? '').toLowerCase();
      const descriptor = targetRole !== '' ? `${targetTag} role=${targetRole}` : targetTag;
      return { found: true, sameLayerVerified: true, descriptor };
    }
  }
  return {
    found: false,
    sameLayerVerified: false,
    reason: sawStrong && sawNestedReject ? 'same_layer_failed' : 'no_control',
  };
}

/** Click the located (tagged) dismiss control with a DOM click; returns whether it clicked. */
export function domClickAuthWallDismissControlInPage(): boolean {
  const DISMISS_ATTR = 'data-sl-dismiss';
  const g = globalThis as unknown as { document?: any };
  const doc = g.document;
  if (doc === null || doc === undefined) return false;
  const win = doc.defaultView ?? g;
  const target = doc.querySelector(`[${DISMISS_ATTR}="1"]`);
  if (target === null || target === undefined) return false;
  try {
    if (typeof target.click === 'function') {
      target.click();
      return true;
    }
  } catch {
    // Fall through to the synthetic event below.
  }
  try {
    const MouseCtor = win.MouseEvent ?? (globalThis as unknown as { MouseEvent?: any }).MouseEvent;
    if (typeof target.dispatchEvent === 'function' && typeof MouseCtor === 'function') {
      target.dispatchEvent(new MouseCtor('click', { bubbles: true, cancelable: true }));
      return true;
    }
  } catch {
    // A hostile/immutable node cannot be clicked.
  }
  return false;
}

/** Remove the temporary `data-sl-dismiss` tag from every node (called in a `finally`). */
export function clearAuthWallDismissTagInPage(): void {
  const DISMISS_ATTR = 'data-sl-dismiss';
  const doc = (globalThis as unknown as { document?: any }).document;
  if (doc === null || doc === undefined) return;
  const nodes = doc.querySelectorAll(`[${DISMISS_ATTR}], [data-sl-obstruction]`);
  for (const node of Array.from(nodes as ArrayLike<any>)) {
    try {
      node.removeAttribute(DISMISS_ATTR);
      node.removeAttribute('data-sl-obstruction');
    } catch {
      // Ignore an immutable node.
    }
  }
}

/**
 * The single deterministic dismiss attempt against a DOM (unit path + backward-compatible
 * `dismissAuthWall`): locate the same-layer control, DOM-click it, and always clear the tag.
 */
export function dismissAuthWallInPage(): boolean {
  const located = locateAuthWallDismissControlInPage();
  if (!located.found || !located.sameLayerVerified) {
    clearAuthWallDismissTagInPage();
    return false;
  }
  const clicked = domClickAuthWallDismissControlInPage();
  clearAuthWallDismissTagInPage();
  return clicked;
}

/** The minimal page surface `performAuthWallDismiss` needs (a real Playwright `Page` fits). */
export interface AuthWallDismissPage {
  evaluate<T = unknown>(fn: any, arg?: any): Promise<T>;
  locator(selector: string): { first(): { click(options?: { timeout?: number }): Promise<void> } };
}

/** Result of one dismiss attempt (Issue #111 L2), used for evidence + reason reporting. */
export interface AuthWallDismissResult {
  attempted: boolean;
  allowed: boolean;
  clicked: boolean;
  clickMode?: 'selector' | 'js' | 'none';
  sameLayerVerified: boolean;
  outcome:
    | 'dismissed'
    | 'still_present'
    | 'blocked'
    | 'unchanged'
    | 'failed'
    | 'timeout'
    | 'skipped'
    | 'not_attempted';
  reasonCode?: string;
  controlDescriptor?: string;
  /** Evidence detail (Issue #111 P1-2): click attempts, poll count, settle window and post kind. */
  attempts?: number;
  polls?: number;
  settleMs?: number;
  afterKind?: AuthWallKind;
}

/**
 * Locate the same-layer close control, click it with Playwright first (`locator.click({timeout:800})`)
 * and fall back to ONE DOM click on failure, always clearing the temporary tag in `finally`.
 * Pure over the passed page surface, so it unit-tests against a fake page.
 */
export async function performAuthWallDismiss(
  page: AuthWallDismissPage,
  options?: { allowObstruction?: boolean; safeMode?: boolean },
): Promise<AuthWallDismissResult> {
  let located: AuthWallLocateResult | null = null;
  try {
    located = await page.evaluate<AuthWallLocateResult>(locateAuthWallDismissControlInPage, {
      safeMode: options?.safeMode !== false,
      allowObstruction: options?.allowObstruction === true,
    });
  } catch {
    located = null;
  }
  if (located === null || !located.found) {
    return {
      attempted: false,
      allowed: true,
      clicked: false,
      sameLayerVerified: false,
      outcome: 'skipped',
      reasonCode: located?.reason ?? 'no_control',
    };
  }
  if (!located.sameLayerVerified) {
    return {
      attempted: false,
      allowed: false,
      clicked: false,
      sameLayerVerified: false,
      outcome: 'blocked',
      reasonCode: 'same_layer_failed',
      ...(located.descriptor === undefined ? {} : { controlDescriptor: located.descriptor }),
    };
  }
  let clicked = false;
  let clickMode: 'selector' | 'js' | 'none' = 'none';
  try {
    await page.locator(`[${AUTH_WALL_DISMISS_ATTR}="1"]`).first().click({ timeout: 800 });
    clicked = true;
    clickMode = 'selector';
  } catch {
    try {
      clicked = await page.evaluate<boolean>(domClickAuthWallDismissControlInPage);
      if (clicked) clickMode = 'js';
    } catch {
      clicked = false;
    }
  } finally {
    try {
      await page.evaluate(clearAuthWallDismissTagInPage);
    } catch {
      // Clearing the tag must never mask the click outcome.
    }
  }
  return {
    attempted: true,
    allowed: true,
    clicked,
    clickMode,
    sameLayerVerified: true,
    attempts: 1,
    outcome: clicked ? 'dismissed' : 'failed',
    ...(clicked ? {} : { reasonCode: 'click_failed' }),
    ...(located.descriptor === undefined ? {} : { controlDescriptor: located.descriptor }),
  };
}

/** True only when a URL names an authentication path (login/passport/sso/oauth/verify/…). */
function looksLoginPathUrl(url: string): boolean {
  return /(?:^|[/?#&=._-])(login|signin|sign-in|sign_in|logon|passport|auth|sso|oauth|verify|captcha|challenge)(?:[/?#&=._-]|$)/i.test(
    String(url ?? ''),
  );
}

/** Decision of the fail-closed safe-dismiss gate (Issue #111 L2). */
export interface AuthWallSafeDismissDecision {
  allowed: boolean;
  reasonCode?: string;
}

/**
 * Fail-closed gate: auto-dismiss ONLY a non-blocking `login_modal` overlay that provably carries
 * no real auth control. Any visible password / QR / SSO control, `aria-modal`, a viewport coverage
 * at/above the edge band, a login-path URL, or a missing candidate evidence means the wall is
 * treated as a REAL wall (`unsafe_real_wall`) and must never be auto-clicked.
 */
export function allowSafeDismiss(
  authWall: AuthWallInfo | null | undefined,
  url?: string,
): AuthWallSafeDismissDecision {
  if (authWall === null || authWall === undefined) return { allowed: false, reasonCode: 'not_allowed' };
  if (authWall.kind !== 'login_modal') return { allowed: false, reasonCode: 'unsafe_real_wall' };
  const candidate = authWall.evidence?.candidate;
  if (candidate === undefined) return { allowed: false, reasonCode: 'unsafe_real_wall' };
  if (
    candidate.hasVisiblePassword === true ||
    candidate.hasVisibleQr === true ||
    candidate.hasVisibleSso === true ||
    candidate.hasVisibleAuthControl === true
  ) {
    return { allowed: false, reasonCode: 'unsafe_real_wall' };
  }
  if (candidate.ariaModal === true) return { allowed: false, reasonCode: 'unsafe_real_wall' };
  const covered = typeof candidate.coveredRatio === 'number' ? candidate.coveredRatio : 1;
  if (!(covered < AUTH_WALL_EDGE_LOW)) return { allowed: false, reasonCode: 'unsafe_real_wall' };
  if (url !== undefined && looksLoginPathUrl(url)) {
    return { allowed: false, reasonCode: 'unsafe_real_wall' };
  }
  if (authWall.closable !== true) return { allowed: false, reasonCode: 'no_control' };
  return { allowed: true };
}


/** The masked JPEG handed to the L3b visual adjudicator (Issue #112). */
export interface AuthWallAdjudicationScreenshot {
  base64: string;
  mimeType: string;
}

export interface SelfhostBrowserProvider extends BrowserProviderPort {
  /**
   * What this adapter can actually do (Issue #57 M1). Read by the settings UI and the run
   * planner instead of feature-sniffing; the gateway mirrors it on `GatewayProviderExtras`.
   */
  capabilities: BrowserProviderCapabilities;
  /** Trusted-layer escape hatch: the live Playwright page for a session (Live View / tests). */
  pageFor(sessionId: string): Promise<Page | null>;
  /** Trusted-layer escape hatch: the live Playwright context for a session. */
  contextFor(sessionId: string): Promise<BrowserContext | null>;
  /**
   * Issue #183: desktop local browser window control. Optional so Docker/headless fakes stay
   * valid; the window routes return `{ available:false, state:'unavailable' }` when absent.
   */
  getWindowState?(sessionId: string): Promise<BrowserWindowState>;
  showWindow?(sessionId: string, options?: ShowBrowserWindowOptions): Promise<BrowserWindowState>;
  hideWindow?(sessionId: string): Promise<BrowserWindowState>;
  /** Re-instantiate a local browser for an existing (closed) session id and re-hydrate state. */
  reopenWindow?(sessionId: string, options?: ShowBrowserWindowOptions): Promise<BrowserWindowState>;
  /**
   * Issue #183 R2 02: the DB-backed state of a closed local session for the window routes'
   * reopen path. Returns null for an unknown/foreign/non-local row (routes then 404/403).
   */
  getRecoverableSessionRecord?(sessionId: string): Promise<RecoverableSessionRecord | null>;
  /**
   * Issue #183 R2 02: rebuild a closed local session under the SAME `sessionId`, restoring the
   * encrypted snapshot, re-acquiring a slot, bumping the ticket generation and clearing
   * `closed_at`. Serialized per session id; fully rolls back on failure.
   */
  reopenLocalSession?(
    sessionId: string,
    auth: { workspaceId: string; ownerActorId: string; focus?: boolean },
  ): Promise<{ window: BrowserWindowState; ticket?: BrowserLiveViewTicket }>;
  /**
   * Issue #183 R3 02: owner-verified release that also works with NO in-memory record. A known DB
   * local `closed` row is transitioned from `user_closed` to the given terminal reason and its
   * private snapshot deleted, so an explicit release is never reopenable. Returns true when a row
   * was changed. Routes should prefer this over `releaseSession` when releasing a possibly-closed
   * session.
   */
  releaseClosedLocalSession?(
    sessionId: string,
    params: { workspaceId: string; ownerActorId: string; reason: string },
  ): Promise<boolean>;
  /**
   * Verify + atomically consume a one-time Live View ticket, bound to this session *and* to
   * its owner. Passing the session id is what stops a read-only ticket minted for session A
   * from driving session B.
   */
  consumeLiveViewTicket(
    ticket: string,
    sessionId: string,
    actorId: string,
    workspaceId: string,
  ): Promise<LiveViewTicketClaims>;
  /** Verify a Live View ticket's signature/expiry/binding without consuming it (embed GET). */
  verifyLiveViewTicket(ticket: string, sessionId: string): void;
  /**
   * Mark a live session's status. `awaiting_human_login` immediately releases its concurrency
   * slot and parks the session in the suspended-takeover queue; returning to `active` reacquires
   * a slot (waiting in queue if necessary) so the session resumes in place.
   */
  setSessionStatus(sessionId: string, status: BrowserSessionStatus): Promise<void>;
  /**
   * Issue #183 R2 10: the session's live position in the shared concurrency queue, or null when
   * it is not queued. A queued resume reports `queuePosition`/`waitingAhead` here.
   */
  getQueueInfo?(sessionId: string): BrowserQueueInfo | null;
  /**
   * Issue #183 R2 10: non-blocking hand-back. Returns `{status:'resumed'}` when a slot was free
   * (session now active), or `{status:'queued', waitingAhead, queuePosition, ready}` when the pool
   * is full; `ready` resolves only once the session actually becomes active again.
   */
  resumeSessionWithQueueStatus?(sessionId: string): Promise<ResumeSessionQueueResult>;
  /**
   * Issue #183 R1 08: the session's Live View frame/stall monitor, created lazily. The WS layer
   * passes it into `createLiveViewBridge` so frames feed one shared detector per session.
   */
  getSessionStallMonitor?(sessionId: string): SessionStallMonitor | null;
  /**
   * Issue #183 R1 08: real runtime telemetry for `GET /window` (frame health, active URL, tab
   * count, live queue position). Null when the session is not live.
   */
  getSessionRuntimeInfo?(sessionId: string): {
    lastFrameAtMs: number | null;
    frameStalled: boolean;
    stalledSinceMs: number | null;
    activeUrl?: string;
    tabCount: number;
    queuePosition?: number;
    waitingAhead?: number;
  } | null;
  /**
   * The suspended-takeover queue: live sessions parked in `awaiting_human_login`. They keep
   * their container but hold no running slot; the Live View completion routes resume them.
   */
  listSuspendedSessions(): SuspendedBrowserSession[];
  /** Create a session, waiting in the concurrency queue instead of failing when the pool is full. */
  createSession(
    params: CreateBrowserSessionParams,
    options?: CreateBrowserSessionOptions,
  ): Promise<BrowserSessionHandle>;
  /**
   * Record the resolved associated-domain trust-cookie allowlist for a live session (Issue #57
   * M3 final wiring): a session's first `goto` may be the first time its target site is known.
   */
  setTrustCookieDomains(sessionId: string, domains: readonly string[]): void;
  /** Observe sessions that were released, so an open Live View WebSocket can be closed. */
  onSessionReleased(listener: (sessionId: string, reason: string) => void): () => void;
  /**
   * Observe the session's active page changing (explicit tab switch, a goto, a new popup), so a
   * Live View bridge can re-attach its screencast and follow it (Issue #23 WP3).
   */
  onActivePageChanged(listener: (sessionId: string, page: Page) => void): () => void;
  /** Record user input activity so an attended session is not reaped; no-op if unknown. */
  noteUserActivity(sessionId: string): void;
  /** Stop and remove every tracked session container. Returns with the reaper still running. */
  cleanup(): Promise<void>;
  /** Full teardown: stop the reaper and remove every tracked container. */
  dispose(): Promise<void>;
  /** Remove containers with the browser-session label left behind by a prior crash. */
  reapOrphans(): Promise<number>;
  readonly maxConcurrency: number;
  /** Number of browser sessions currently holding a concurrency slot. */
  readonly liveCount: number;
  /**
   * Change the live ceiling (clamped to 1..8). Raising it wakes queued waiters immediately;
   * lowering it only gates future acquisitions and never kills running sessions (Issue #158).
   */
  setMaxConcurrency(next: number): void;

  /** Inject the gateway's unified local-access handler (replaces any configured callback). */
  setLocalAccessHandler(
    handler: ((request: LocalAccessRequest) => Promise<LocalAccessDecision>) | undefined,
  ): void;

  /** Navigate with a real `waitUntil` passthrough (kept off the base port signature). */
  goto(
    sessionId: string,
    url: string,
    timeoutMs?: number,
    waitUntil?: BrowserWaitUntil,
  ): Promise<BrowserActionResult>;
  /** Click with an optional light human-pacing flag (Issue #57 M5 P1-7); ref or selector alike. */
  click(
    sessionId: string,
    target: { ref?: string; selector?: string },
    options?: { humanize?: boolean },
  ): Promise<BrowserActionResult>;
  /** Fill with an optional light human-pacing flag (Issue #57 M5 P1-7); ref or selector alike. */
  fill(
    sessionId: string,
    target: { ref?: string; selector?: string },
    value: string,
    options?: { clear?: boolean; pressEnter?: boolean; humanize?: boolean },
  ): Promise<BrowserActionResult>;
  snapshot(
    sessionId: string,
    options?: { includeScreenshot?: boolean; mode?: 'text' | 'structured' },
  ): Promise<SelfhostBrowserSnapshot>;
  scroll(sessionId: string, options: BrowserScrollOptions): Promise<BrowserScrollResult>;
  pressKey(sessionId: string, key: string, modifiers?: string[]): Promise<BrowserActionResult>;
  waitFor(sessionId: string, options: BrowserWaitOptions): Promise<BrowserWaitResult>;
  back(sessionId: string): Promise<BrowserActionResult>;
  forward(sessionId: string): Promise<BrowserActionResult>;
  hover(
    sessionId: string,
    target: { ref?: string; selector?: string },
  ): Promise<BrowserActionResult>;
  select(
    sessionId: string,
    target: { ref?: string; selector?: string },
    values: string[],
  ): Promise<BrowserSelectResult>;
  /**
   * Set the files of a file `<input>` (Issue #33 `browser_file_upload`).
   *
   * `paths` are absolute **host** file paths already mapped from the Skill's sandbox paths by
   * the control plane (Playwright reads them client-side and streams the bytes to the remote
   * browser). Only files under an `allowedUploadDirs` entry are accepted; everything else is
   * refused before Playwright sees it.
   */
  setInputFiles(
    sessionId: string,
    target: { ref?: string; selector?: string },
    paths: string[],
  ): Promise<BrowserActionResult>;
  tabs(sessionId: string): Promise<BrowserTabInfo[]>;
  switchTab(sessionId: string, tabId: string): Promise<BrowserActionResult>;
  screenshot(
    sessionId: string,
    options?: BrowserScreenshotOptions,
  ): Promise<BrowserScreenshotResult>;
  /**
   * Issue #112 L3b: masked viewport JPEG (q58, max edge 1280) for on-demand visual
   * adjudication. Reuses `SENSITIVE_SCREENSHOT_MASK_SELECTORS`; never persisted to disk.
   */
  screenshotForAdjudication(sessionId: string): Promise<AuthWallAdjudicationScreenshot>;
  /**
   * Controlled normalized-coordinate click (Issue #26). `x`/`y` are 0..1 relative to the
   * current viewport (0,0 top-left); returns no coordinates to the caller.
   */
  clickAt(sessionId: string, x: number, y: number): Promise<BrowserActionResult>;
  /**
   * Resolve the clickable element under a normalized viewport coordinate via
   * `elementFromPoint`, collecting its text/aria/tag for the sensitive-action guard.
   */
  describePoint(sessionId: string, x: number, y: number): Promise<BrowserTargetDescription>;
  describeTarget(
    sessionId: string,
    target: { ref?: string; selector?: string },
  ): Promise<BrowserTargetDescription>;
  currentUrl(sessionId: string): Promise<string>;
  /**
   * One deterministic attempt to dismiss a detected login modal/overlay (Issue #25 Cap2).
   *
   * Returns true only when a strong close control inside a visible login overlay was clicked;
   * the gateway then re-snapshots to confirm. Returns false when nothing was clicked, so the
   * gateway pauses for human login instead of looping.
   */
  dismissAuthWall(sessionId: string): Promise<boolean>;
  /**
   * Issue #111 L2: the same deterministic dismiss attempt, but returning the full result
   * (same-layer verification, click mode, outcome, reason) so the gateway can record evidence.
   */
  dismissAuthWallDetailed(
    sessionId: string,
    options?: { allowObstruction?: boolean },
  ): Promise<AuthWallDismissResult>;
  /**
   * Issue #111: persist the sanitised auth-wall evidence to `browser_sessions.auth_wall_evidence`
   * (business write on the park/dismiss node). Best-effort; never throws out of the write.
   */
  persistAuthWallEvidence(
    sessionId: string,
    evidence: AuthWallEvidence | undefined,
  ): Promise<void>;
  /**
   * Deterministic auth-wall verdict for the live page (Issue #57 M5 post-action recheck).
   *
   * Runs the same detector a full snapshot would attach — main frame + cross-origin iframe
   * fallback — but without building the snapshot, so a click/fill re-check stays cheap. Returns
   * `null` when the page shows no wall.
   */
  detectAuthWallForSession(sessionId: string): Promise<AuthWallDetection | null>;
  /**
   * Issue #112 P0-1: find a no-auth interference/promo overlay for L3a→L2 clearing when
   * `detectAuthWall` intentionally returns null.
   */
  detectObstructionOverlayForSession(sessionId: string): Promise<AuthWallDetection | null>;
  /**
   * Export the session's 4/4 state scoped to one site.
   *
   * Never returns the whole context unconditionally: cookies, localStorage/IndexedDB origins
   * and sessionStorage are filtered to the explicit profile scope (`allowedDomains`) or, for
   * an anonymous/public-open session, the target/current page's registrable domain. A-site
   * credentials can therefore never be persisted into `auto.<B>`.
   */
  exportState(sessionId: string, options?: ExportStateOptions): Promise<SerializedBrowserState>;
  /**
   * Import a resolved site session into a live session before its first navigation.
   * Recreates the context with the filtered 4/4 state when the page is still pristine; on a
   * non-pristine session (e.g. after a search engine) injects scoped cookies plus
   * localStorage/sessionStorage init scripts and seeds IndexedDB via a temporary same-origin
   * page, so all four channels are restored before the target page loads.
   */
  injectState(
    sessionId: string,
    state: SerializedBrowserState,
    options?: { targetUrl?: string; preserveRootContext?: boolean },
  ): Promise<void>;
}

export interface ExportStateOptions {
  /** Target site URL the state is being saved for (defaults to the active page URL). */
  targetUrl?: string;
  /** Explicit profile scope; when present only these domains are exported. */
  allowedDomains?: readonly string[];
  /**
   * Associated-domain trust-cookie allowlist (Issue #57 M5), from the matching site rule's
   * `trustCookieDomains`. Widens the exported cookie/storage scope to `allowedDomains ∪
   * trustCookieDomains` so a site's device-trust cookies on sibling domains are not dropped.
   */
  trustCookieDomains?: readonly string[];
}

export interface BrowserStateScope {
  allowedDomains?: readonly string[];
  trustCookieDomains?: readonly string[];
  targetUrl?: string;
  targetDomain?: string;
}

/**
 * Filter a serialized browser state down to one site scope.
 *
 * Cookies match by their domain's registrable domain (or an explicit allowedDomains rule),
 * `storageState.origins` (localStorage + IndexedDB) and `sessionStorageByOrigin` by the
 * origin's hostname. Nothing outside the scope survives, so exporting or injecting state can
 * never carry another site's credentials across.
 */
export function filterBrowserStateForScope(
  state: SerializedBrowserState,
  scope: BrowserStateScope,
): SerializedBrowserState {
  // R3 P1-3: `allowedDomains` and `trustCookieDomains` are handled SEPARATELY. Merging them
  // into one list made an anonymous session (`allowedDomains: []`) with a trust list look like
  // an explicit profile scope, which dropped the target site's own cookies.
  const allowedDomains = [...(scope.allowedDomains ?? [])];
  const trustDomains: string[] = [];
  for (const raw of scope.trustCookieDomains ?? []) {
    const entry = String(raw ?? '')
      .trim()
      .toLowerCase();
    if (entry === '' || entry === '*' || (entry.includes('*') && !entry.startsWith('*.'))) {
      continue;
    }
    const cleaned = entry.startsWith('*.') ? entry.slice(2) : entry;
    // Fail-safe: a bare public suffix (`*.com`, `*.co.uk`) or a single label would widen the
    // scope to a whole TLD; registrableDomain() returns null for those, so they are ignored.
    if (cleaned === '' || cleaned.includes('*') || registrableDomain(cleaned) === null) continue;
    if (!trustDomains.includes(cleaned)) trustDomains.push(cleaned);
  }
  const targetDomains = new Set<string>();
  if (scope.targetDomain !== undefined && scope.targetDomain !== '') {
    const rd = registrableDomain(scope.targetDomain);
    if (rd !== null) targetDomains.add(rd);
  }
  if (scope.targetUrl !== undefined && scope.targetUrl !== '') {
    try {
      const rd = registrableDomain(new URL(scope.targetUrl).hostname);
      if (rd !== null) targetDomains.add(rd);
    } catch {
      // unparsable target URL: contributes no domain
    }
  }
  for (const entry of allowedDomains) {
    const cleaned = entry.startsWith('*.') ? entry.slice(2) : entry;
    const rd = registrableDomain(cleaned);
    if (rd !== null) targetDomains.add(rd);
  }
  const baseInScope = (host: string): boolean => {
    // An explicit profile/step scope is authoritative: a targetUrl never widens it.
    if (allowedDomains.length > 0) return matchesAllowedDomain(host, allowedDomains);
    const rd = registrableDomain(host);
    return rd !== null && targetDomains.has(rd);
  };
  const trustInScope = (host: string): boolean => {
    for (const domain of trustDomains) {
      if (host === domain || host.endsWith(`.${domain}`)) return true;
    }
    return false;
  };
  const inScope = (rawHost: string): boolean => {
    const host = normalizeHostname(rawHost);
    if (host === '') return false;
    return baseInScope(host) || trustInScope(host);
  };

  const cookies = (state.storageState.cookies ?? []).filter((cookie) => {
    const domainRaw = typeof cookie['domain'] === 'string' ? cookie['domain'].replace(/^\.+/u, '') : '';
    let host = normalizeHostname(domainRaw);
    if (host === '' && typeof cookie['url'] === 'string') {
      try {
        host = normalizeHostname(new URL(cookie['url']).hostname);
      } catch {
        host = '';
      }
    }
    return inScope(host);
  });
  const origins = (state.storageState.origins ?? []).filter((origin) => {
    try {
      return inScope(new URL(origin.origin).hostname);
    } catch {
      return false;
    }
  });
  const sessionStorageByOrigin: Record<string, Record<string, string>> = {};
  for (const [origin, items] of Object.entries(state.sessionStorageByOrigin ?? {})) {
    try {
      if (inScope(new URL(origin).hostname)) sessionStorageByOrigin[origin] = items;
    } catch {
      // drop unparsable origins
    }
  }
  return {
    schemaVersion: 1,
    storageState: { cookies, origins },
    sessionStorageByOrigin,
    capturedAt: state.capturedAt,
  };
}

/** Re-exported from `egress-guard.ts`, which now owns the three-tier SSRF rules. */
export { isMetadataLinkLocal } from './egress-guard.js';

/**
 * Light human pacing primitives (Issue #57 M5 / R3 P1-7).
 *
 * They live in the provider so `click` / `fill` can apply pacing to BOTH `ref` and `selector`
 * targets (refs only exist inside the provider). The gateway re-exports them unchanged. Global
 * default is OFF: the `humanize: false` paths perform exactly today's actions with zero extra
 * mouse events.
 */
export interface PacedLocator {
  fill(value: string): Promise<void>;
  pressSequentially(value: string, options?: { delay?: number }): Promise<void>;
  click(options?: { timeout?: number }): Promise<void>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
}

export interface PacedPage {
  mouse: {
    move(x: number, y: number, options?: { steps?: number }): Promise<void>;
    wheel(deltaX: number, deltaY: number): Promise<void>;
  };
}

export type PacedRng = () => number;
export type PacedSleep = (ms: number) => Promise<void>;

/** Short inputs (≤40 chars) are typed; longer ones keep the atomic `fill`. */
export const HUMANIZE_SHORT_INPUT_MAX = 40;

/** Typing delay centre ±40ms (60±40 → 20..100ms). */
export function humanizeTypeDelayMs(rng: PacedRng = Math.random): number {
  return 60 + Math.round((rng() * 2 - 1) * 40);
}

export async function paceFill(
  _page: PacedPage,
  locator: PacedLocator,
  value: string,
  options: { humanize: boolean; rng?: PacedRng; sleep?: PacedSleep },
): Promise<void> {
  if (!options.humanize || value.length === 0 || value.length > HUMANIZE_SHORT_INPUT_MAX) {
    await locator.fill(value);
    return;
  }
  const rng = options.rng ?? Math.random;
  await locator.pressSequentially(value, { delay: humanizeTypeDelayMs(rng) });
}

export async function paceClick(
  page: PacedPage,
  locator: PacedLocator,
  options: {
    humanize: boolean;
    rng?: PacedRng;
    sleep?: PacedSleep;
    /** Override the final click (e.g. the provider's bounded timeout). */
    click?: () => Promise<void>;
  },
): Promise<void> {
  const performClick = options.click ?? (() => locator.click());
  if (!options.humanize) {
    await performClick();
    return;
  }
  const rng = options.rng ?? Math.random;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const box = await locator.boundingBox().catch(() => null);
  if (box !== null) {
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const jitter = (): number => Math.round((rng() * 2 - 1) * 30); // ≤30px
    // Two approach moves with a small jitter, then the real click lands on the element.
    await page.mouse.move(cx - 24 + jitter(), cy - 18 + jitter(), { steps: 4 });
    await sleep(60 + Math.round(rng() * 80));
    await page.mouse.move(cx + jitter() * 0.4, cy + jitter() * 0.4, { steps: 6 });
    await sleep(40 + Math.round(rng() * 60));
  }
  await performClick();
}

export async function paceScroll(
  page: PacedPage,
  deltaY: number,
  options: { humanize: boolean; rng?: PacedRng; sleep?: PacedSleep; verify?: () => Promise<number> },
): Promise<void> {
  if (!options.humanize) {
    await page.mouse.wheel(0, deltaY);
    return;
  }
  const rng = options.rng ?? Math.random;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const steps = 2 + Math.floor(rng() * 4); // 2..5
  const per = deltaY / steps;
  for (let index = 0; index < steps; index += 1) {
    const room = await options.verify?.() ?? Infinity;
    if (room <= 0) break;
    const segment = Math.round(per * (index + 1)) - Math.round(per * index);
    if (segment) await page.mouse.wheel(0, Math.sign(segment) * Math.min(Math.abs(segment), room));
    await sleep(80 + Math.round(rng() * 120)); // 80..200ms
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A click point older than this is not reused to steer a scroll (stale layout). */
const CLICK_POINT_TTL_MS = 5 * 60 * 1000;

/** Snapshot payload budget kept below the 20 KiB MCP output window (Issue #30). */
const SNAPSHOT_PAYLOAD_BUDGET_BYTES = 18 * 1024;

function snapshotSerializedBytes(snapshot: SelfhostBrowserSnapshot): number {
  const { screenshotBase64: _screenshot, ...rest } = snapshot;
  void _screenshot;
  return Buffer.byteLength(JSON.stringify(rest), 'utf8');
}

function trimSnapshotText(
  snapshot: SelfhostBrowserSnapshot,
  field: 'accessibilityTree' | 'axSummary' | 'semanticOutline',
  limit: number,
): boolean {
  const current = snapshot[field];
  if (typeof current !== 'string' || current === '') return false;
  if (snapshotSerializedBytes(snapshot) <= limit) return false;
  let lo = 0;
  let hi = current.length;
  const target = snapshot as unknown as Record<string, unknown>;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    target[field] = current.slice(0, mid);
    if (snapshotSerializedBytes(snapshot) <= limit) lo = mid;
    else hi = mid - 1;
  }
  if (lo === 0) {
    // accessibilityTree is a required string field in the core contract; never delete it.
    if (field === 'accessibilityTree') target[field] = '';
    else delete target[field];
  } else {
    target[field] = current.slice(0, lo);
  }
  return true;
}

/**
 * Binary-search the longest prefix of a snapshot array that fits the budget, instead of
 * re-serializing the whole snapshot after each single pop (O(N²)).
 */
function trimSnapshotArray(
  snapshot: SelfhostBrowserSnapshot,
  field: 'elements' | 'cards',
  limit: number,
): boolean {
  const current = snapshot[field];
  if (!Array.isArray(current) || current.length === 0) return false;
  const original = current as unknown[];
  if (snapshotSerializedBytes(snapshot) <= limit) return false;
  const target = snapshot as unknown as Record<string, unknown>;
  let lo = 0;
  let hi = original.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    target[field] = original.slice(0, mid);
    if (snapshotSerializedBytes(snapshot) <= limit) lo = mid;
    else hi = mid - 1;
  }
  if (field === 'elements') {
    snapshot.elements = original.slice(0, lo) as SelfhostBrowserSnapshot['elements'];
    if (lo < original.length) snapshot.elementsTruncated = true;
  } else if (lo === 0) {
    delete snapshot.cards;
  } else {
    snapshot.cards = original.slice(0, lo) as BrowserSnapshotCard[];
  }
  return true;
}

/**
 * Keep the serialized snapshot under ~18 KiB by trimming the lowest-value fields first:
 * long text → axSummary/semanticOutline → frames → elements tail → cards tail.
 * Structured fields stay at the front of the JSON so a host that truncates middle never
 * drops them (Issue #30).
 */
function fitSnapshotPayload(snapshot: SelfhostBrowserSnapshot): SelfhostBrowserSnapshot {
  const limit = SNAPSHOT_PAYLOAD_BUDGET_BYTES;
  if (snapshotSerializedBytes(snapshot) <= limit) return snapshot;
  if (trimSnapshotText(snapshot, 'accessibilityTree', limit)) snapshot.truncated = true;
  trimSnapshotText(snapshot, 'semanticOutline', limit);
  trimSnapshotText(snapshot, 'axSummary', limit);
  while (snapshotSerializedBytes(snapshot) > limit && (snapshot.frames?.length ?? 0) > 1) {
    snapshot.frames?.pop();
  }
  if (snapshotSerializedBytes(snapshot) > limit && snapshot.frames !== undefined) {
    delete snapshot.frames;
  }
  trimSnapshotArray(snapshot, 'elements', limit);
  trimSnapshotArray(snapshot, 'cards', limit);
  if (snapshotSerializedBytes(snapshot) > limit && snapshot.tabs !== undefined) {
    delete snapshot.tabs;
  }
  return snapshot;
}

/**
 * Trim a cards array from the tail by whole cards until its JSON fits `maxChars`.
 *
 * Unlike text/links/table_json, `cards` must stay valid JSON so the model and the harness
 * fingerprint can parse it; `truncated: true` signals cards were dropped (Issue #30 P2-5).
 */
export function boundCardsJson(cards: unknown, maxChars: number): { content: string; truncated: boolean } {
  const list: unknown[] = Array.isArray(cards) ? cards : [];
  const full = JSON.stringify(list);
  if (full.length <= maxChars) return { content: full, truncated: false };
  const limit = Math.max(0, Math.floor(maxChars));
  if (limit < 2) return { content: '[]', truncated: true };
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (JSON.stringify(list.slice(0, mid)).length <= limit) lo = mid;
    else hi = mid - 1;
  }
  return { content: JSON.stringify(list.slice(0, lo)), truncated: true };
}

function boundSemanticOutline(text: string): string {
  const lines = String(text).split(/\r?\n/u);
  const kept: string[] = [];
  let total = 0;
  for (const rawLine of lines) {
    if (kept.length >= 120) break;
    const line = rawLine.length > 300 ? rawLine.slice(0, 300) : rawLine;
    if (total + line.length + 1 > 6_000) break;
    kept.push(line);
    total += line.length + 1;
  }
  return kept.join('\n');
}

/**
 * Whether `rawPath` is an absolute host file path inside one of `allowedDirs` (Issue #33).
 *
 * Pure and exported so the whitelist that guards `browser_file_upload` unit-tests without a
 * browser. Traversal is normalised away first (`/root/../etc` resolves outside the root), so a
 * `..` segment cannot smuggle an arbitrary host file past the prefix check.
 */
export function isAllowedUploadHostPath(
  rawPath: string,
  allowedDirs: readonly string[],
): boolean {
  if (typeof rawPath !== 'string' || rawPath === '' || rawPath.includes('\0')) return false;
  if (!isAbsolute(rawPath)) return false;
  const resolved = resolvePath(rawPath);
  return allowedDirs.some((dir) => {
    if (typeof dir !== 'string' || dir === '') return false;
    const root = resolvePath(dir);
    return resolved === root || resolved.startsWith(`${root}${sep}`);
  });
}

/**
 * Resolve each allowed upload root through symlinks so real-path containment checks compare
 * like with like.
 *
 * A configured root can itself be a symlink (macOS `/tmp` -> `/private/tmp`, or a symlinked
 * `SECONDLOOP_STORAGE_ROOT`). Comparing a `realpath`'d file against the unresolved root string
 * rejects every legitimate upload; roots that do not exist fall back to their lexical path.
 */
export async function resolveAllowedUploadDirs(dirs: readonly string[]): Promise<string[]> {
  const resolved: string[] = [];
  for (const dir of dirs) {
    if (typeof dir !== 'string' || dir === '') continue;
    const lexical = resolvePath(dir);
    resolved.push(await realpath(lexical).catch(() => lexical));
  }
  return resolved;
}

/**
 * Validate and resolve the host files `browser_file_upload` is allowed to read.
 *
 * Both the lexical path and its `realpath` must stay inside the (real-path-normalised) allowed
 * roots: a symlink sitting inside an allowed directory must not be able to point at
 * `/etc/hosts` and slip past a prefix-only check.
 */
export async function resolveAllowedUploadPaths(
  paths: readonly string[],
  allowedDirs: readonly string[],
  realAllowedDirs?: readonly string[],
): Promise<string[]> {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error('上传文件需要至少一个宿主文件路径');
  }
  if (allowedDirs.length === 0) {
    throw new Error('当前浏览器未配置可上传的素材目录，无法上传文件');
  }
  const realDirs = realAllowedDirs ?? (await resolveAllowedUploadDirs(allowedDirs));
  const hostPaths: string[] = [];
  for (const path of paths) {
    if (!isAllowedUploadHostPath(path, allowedDirs)) {
      const name = typeof path === 'string' ? basename(path) : String(path);
      throw new Error(`拒绝读取 ${name}：文件不在本运行共享素材或受控临时目录内`);
    }
    // Resolve symlinks and re-check containment: a symlink sitting inside an allowed root
    // could otherwise point at `/etc/passwd` and slip past a prefix-only string check.
    const real = await realpath(resolvePath(path)).catch(() => null);
    if (real === null) {
      throw new Error(`待上传的素材文件不存在或不可读：${basename(path)}`);
    }
    if (!isAllowedUploadHostPath(real, realDirs)) {
      throw new Error(`拒绝读取 ${basename(path)}：文件不在本运行共享素材或受控临时目录内`);
    }
    hostPaths.push(real);
  }
  for (const hostPath of hostPaths) {
    const info = await stat(hostPath).catch(() => null);
    if (info === null || !info.isFile()) {
      throw new Error(`待上传的素材文件不存在或不可读：${basename(hostPath)}`);
    }
  }
  return hostPaths;
}

const EXTRACT_SELECTOR_TIMEOUT_MS = 1_500;

/** Shared actionable tail of the selector-correction message (single source of truth). */
export const SELECTOR_CORRECTION_NEXT_STEP =
  "请改用标准 CSS 选择器（如 '.class'、'a[href]'）或 Playwright 选择器（如 'text=发布时间'），或省略 selector 做整页提取（mode:'text' / 'cards'）。";

/** Structured Chinese correction for an unparseable/unmatched extraction selector (Issue #32). */
export function buildSelectorCorrectionMessage(selector: string | undefined): string {
  const shown =
    selector === undefined || selector === ''
      ? ''
      : ` "${selector.length > 160 ? `${selector.slice(0, 160)}…` : selector}"`;
  return `选择器${shown} 无法解析或未匹配到任何元素：${SELECTOR_CORRECTION_NEXT_STEP}`;
}

function extractSelectorCorrection(selector: string): Error {
  return new Error(buildSelectorCorrectionMessage(selector));
}

/** Closed/crashed page errors must not be misreported as a bad selector (Issue #32 P2-2). */
function isPageUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Target page, context or browser has been closed|Target closed|has been closed|browser has disconnected|Browser has been closed|Page crashed|Target crashed|Session closed|连接已断开/u.test(
    message,
  );
}

/**
 * Resolve an extraction selector through Playwright's own engine (CSS + `:has-text()` + `text=`)
 * instead of page-side `document.querySelector` (Issue #32).
 */
async function resolveExtractScope(page: Page, selector: string): Promise<ElementHandle> {
  try {
    const handle = await page
      .locator(selector)
      .first()
      .elementHandle({ timeout: EXTRACT_SELECTOR_TIMEOUT_MS });
    if (handle === null) throw extractSelectorCorrection(selector);
    return handle;
  } catch (error) {
    if (isPageUnavailableError(error)) throw error;
    throw extractSelectorCorrection(selector);
  }
}

/** Local ref without the generation prefix; stable across generations for the same DOM. */
function snapshotLocalRef(ref: string, generation: string): string {
  const prefix = `${generation}:`;
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}

/** Interactive-ref fingerprint: unchanged DOM keeps the same generation and refs. */
function snapshotRefFingerprint(
  elements: Array<{ ref?: string }>,
  cards: Array<{ ref?: string }> | undefined,
  generation: string,
): string {
  const locals = (list?: Array<{ ref?: string }>): string[] =>
    (list ?? []).map((entry) => (entry.ref === undefined ? '' : snapshotLocalRef(entry.ref, generation)));
  return JSON.stringify({ elements: locals(elements), cards: locals(cards) });
}

/** Rewrite every `data-sl-ref` from one generation prefix to another (main frame + iframes). */
async function rewriteSnapshotRefPrefixInPage(
  page: Page,
  fromGeneration: string,
  toGeneration: string,
): Promise<void> {
  const fromPrefix = `${fromGeneration}:`;
  const toPrefix = `${toGeneration}:`;
  const rewriteInFrame = async (frame: Frame): Promise<void> => {
    await frame
      .evaluate(
        ({ fromPrefix: from, toPrefix: to }: { fromPrefix: string; toPrefix: string }) => {
          const doc = (globalThis as unknown as { document?: any }).document;
          if (!doc?.querySelectorAll) return;
          // Pierce open shadow roots: a shadow button's `data-sl-ref` lives outside the light
          // tree and a plain document.querySelectorAll would leave it on the old generation.
          const rewriteRoot = (root: any): void => {
            for (const element of Array.from(root.querySelectorAll('*')) as any[]) {
              const value = String(element.getAttribute?.('data-sl-ref') ?? '');
              if (value.startsWith(from)) {
                element.setAttribute('data-sl-ref', `${to}${value.slice(from.length)}`);
              }
              if (element.shadowRoot !== null && element.shadowRoot !== undefined) {
                rewriteRoot(element.shadowRoot);
              }
            }
          };
          rewriteRoot(doc);
        },
        { fromPrefix, toPrefix },
      )
      .catch(() => undefined);
  };
  await rewriteInFrame(page.mainFrame());
  await Promise.all(
    page
      .frames()
      .filter((frame) => frame !== page.mainFrame())
      .map(rewriteInFrame),
  );
}

function rewriteRefGeneration(ref: string | undefined, fromGeneration: string, toGeneration: string): string | undefined {
  if (ref === undefined) return undefined;
  const prefix = `${fromGeneration}:`;
  return ref.startsWith(prefix) ? `${toGeneration}:${ref.slice(prefix.length)}` : ref;
}

/** Self-contained in-page content extractor run against a resolved scope element (Issue #32). */
function extractContentFromRoot(root: any, extractMode: string): string {
  if (root === null || root === undefined) return '';
  const includeSelf = (tag: string): boolean =>
    typeof root.matches === 'function' && root.matches(tag) === true;
  if (extractMode === 'links') {
    const anchors = Array.from(root.querySelectorAll('a') as any[]);
    if (includeSelf('a')) anchors.unshift(root);
    return JSON.stringify(
      anchors.map((a: any) => ({
        text: (a.innerText || '').trim().slice(0, 200),
        href: a.href,
      })),
    );
  }
  if (extractMode === 'table_json') {
    const tables = Array.from(root.querySelectorAll('table') as any[]);
    if (includeSelf('table')) tables.unshift(root);
    return JSON.stringify(
      tables.map((table: any) =>
        Array.from(table.querySelectorAll('tr') as any[]).map((row: any) =>
          Array.from(row.querySelectorAll('th,td') as any[]).map((cell: any) =>
            (cell.innerText || '').trim(),
          ),
        ),
      ),
    );
  }
  return root.innerText ?? '';
}

export function createSelfhostBrowserProvider(
  options: SelfhostBrowserProviderOptions,
): SelfhostBrowserProvider {
  const isSignalAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;
  const sessions = new Map<string, SessionRecord>();
  /** In-flight container teardowns, so `cleanup`/`dispose` never return before removal. */
  const releasing = new Map<string, Promise<void>>();
  /**
   * Running-session semaphore (Issue #52 B-2).
   *
   * A live session holds one slot from creation until release, except while parked in
   * `awaiting_human_login`: that state immediately releases the slot so a human wait cannot
   * deadlock work queued behind it. Callers past the ceiling wait in FIFO order (resumes are
   * prioritised over new creations) instead of throwing on the spot.
   */
  interface SlotLease {
    id: string;
    released: boolean;
    /** True when this lease was handed over from the FIFO wait queue (Issue #158). */
    fromQueue?: boolean;
  }
  interface SlotWaiter {
    settled: boolean;
    priority: boolean;
    resolve: (lease: SlotLease) => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
    signal?: AbortSignal;
    onAbort?: () => void;
    /** Present only when this waiter is a real run-context session entering the queue. */
    queue?: BrowserQueueEventInfo;
    /**
     * Issue #183 R2 10: for a *resume* waiter, the session whose slot is being queued. Lets
     * `getQueueInfo(sessionId)` report its live position without exposing the waiter array.
     */
    sessionId?: string;
  }
  const heldSlots = new Set<string>();
  const slotWaiters: SlotWaiter[] = [];
  const sessionLeases = new Map<string, SlotLease>();
  const resumingSessions = new Map<string, Promise<void>>();
  const resumeAbortControllers = new Map<string, AbortController>();
  /** Issue #183 R2 02: per-session authorization generation (survives release/reopen). */
  const sessionGenerations = new Map<string, number>();
  /** Issue #183 R2 02: serializes concurrent `reopenLocalSession` calls for one session id. */
  const reopenLocks = new Map<string, Promise<{ window: BrowserWindowState; ticket?: BrowserLiveViewTicket }>>();
  let nextSlotId = 0;

  function makeLease(): SlotLease {
    nextSlotId += 1;
    const lease: SlotLease = { id: `slot-${String(nextSlotId)}`, released: false };
    heldSlots.add(lease.id);
    return lease;
  }

  function notifyQueue(
    listener: ((info: BrowserQueueEventInfo) => void | Promise<void>) | undefined,
    info: BrowserQueueEventInfo,
  ): void {
    if (listener === undefined) return;
    try {
      const result = listener(info);
      if (result !== undefined && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Queue telemetry must never break slot acquisition/abandonment.
    }
  }

  function cleanupWaiter(waiter: SlotWaiter): void {
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
  }

  function pumpSlotWaiters(): void {
    while (heldSlots.size < maxConcurrency && slotWaiters.length > 0) {
      const waiter = slotWaiters.shift();
      if (waiter === undefined) break;
      if (waiter.settled) continue;
      waiter.settled = true;
      cleanupWaiter(waiter);
      // Reserve the slot BEFORE notifying listeners (Issue #158 P1-3): a synchronous listener
      // may re-enter acquire/setMaxConcurrency, and it must observe the slot as already held.
      const lease = makeLease();
      if (waiter.queue !== undefined) lease.fromQueue = true;
      if (isSignalAborted(waiter.signal)) {
        releaseLease(lease, false);
        if (waiter.queue !== undefined) {
          notifyQueue(options.onSessionAbandoned, waiter.queue);
        }
        waiter.reject(new Error('browser session slot wait aborted'));
        continue;
      }
      if (waiter.queue !== undefined) {
        notifyQueue(options.onSessionAcquired, waiter.queue);
      }
      // A synchronous listener may abort the signal during onSessionAcquired; hand the lease
      // back instead of letting the aborted caller start a container.
      if (isSignalAborted(waiter.signal)) {
        releaseLease(lease, false);
        if (waiter.queue !== undefined) {
          notifyQueue(options.onSessionAbandoned, waiter.queue);
        }
        waiter.reject(new Error('browser session slot wait aborted'));
        continue;
      }
      waiter.resolve(lease);
    }
  }

  function acquireSlot(
    params: {
      priority?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
      queue?: BrowserQueueEventInfo;
      /** Issue #183 R2 10: the resuming session, so `getQueueInfo` can locate its waiter. */
      sessionId?: string;
    } = {},
  ): Promise<SlotLease> {
    if (params.signal?.aborted === true) {
      return Promise.reject(new Error('browser session slot wait aborted'));
    }
    if (heldSlots.size < maxConcurrency && slotWaiters.length === 0) {
      return Promise.resolve(makeLease());
    }
    return new Promise<SlotLease>((resolve, reject) => {
      const waiter: SlotWaiter = {
        settled: false,
        priority: params.priority === true,
        resolve,
        reject,
        ...(params.signal === undefined ? {} : { signal: params.signal }),
        ...(params.queue === undefined ? {} : { queue: params.queue }),
        ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
      };
      const timeoutMs = params.timeoutMs;
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          cleanupWaiter(waiter);
          const index = slotWaiters.indexOf(waiter);
          if (index >= 0) slotWaiters.splice(index, 1);
          if (waiter.queue !== undefined) {
            notifyQueue(options.onSessionAbandoned, waiter.queue);
          }
          reject(
            new Error(
              `browser session concurrency limit reached (max ${String(maxConcurrency)}); queued ${String(timeoutMs)}ms without a free slot`,
            ),
          );
        }, timeoutMs);
      }
      if (params.signal !== undefined) {
        waiter.onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          cleanupWaiter(waiter);
          const index = slotWaiters.indexOf(waiter);
          if (index >= 0) slotWaiters.splice(index, 1);
          if (waiter.queue !== undefined) {
            notifyQueue(options.onSessionAbandoned, waiter.queue);
          }
          reject(new Error('browser session slot wait aborted'));
        };
        params.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      if (waiter.priority) {
        const firstNormal = slotWaiters.findIndex((entry) => !entry.priority);
        if (firstNormal === -1) slotWaiters.push(waiter);
        else slotWaiters.splice(firstNormal, 0, waiter);
      } else {
        slotWaiters.push(waiter);
      }
      if (waiter.queue !== undefined) {
        const waitingAhead = slotWaiters.filter((entry) => !entry.settled).indexOf(waiter);
        notifyQueue(options.onSessionQueued, {
          ...waiter.queue,
          waitingAhead: Math.max(0, waitingAhead),
        });
      }
    });
  }

  function releaseLease(lease: SlotLease, pump = true): void {
    if (lease.released) return;
    lease.released = true;
    heldSlots.delete(lease.id);
    for (const [sessionId, current] of sessionLeases) {
      if (current === lease) sessionLeases.delete(sessionId);
    }
    if (pump) pumpSlotWaiters();
  }

  /** Issue #183 R2 10: the session's live queue position, or null when it is not queued. */
  function getQueueInfoImpl(sessionId: string): BrowserQueueInfo | null {
    const index = slotWaiters.findIndex((entry) => !entry.settled && entry.sessionId === sessionId);
    if (index < 0) return null;
    let waitingAhead = 0;
    for (let i = 0; i < index; i += 1) {
      if (!slotWaiters[i]!.settled) waitingAhead += 1;
    }
    return { queued: true, waitingAhead, queuePosition: waitingAhead + 1 };
  }

  /** Build the run-scoped queue identity for a resume waiter, if the record has a run context. */
  function resumeQueueInfo(
    runContext: SessionRecord['runContext'],
  ): BrowserQueueEventInfo | undefined {
    if (runContext === undefined) return undefined;
    return {
      runId: runContext.runId,
      nodeId: runContext.nodeId,
      attempt: runContext.attempt,
      ...(runContext.itemKey === undefined ? {} : { itemKey: runContext.itemKey }),
    };
  }

  function attachLease(sessionId: string, lease: SlotLease): void {
    if (!lease.released) sessionLeases.set(sessionId, lease);
  }

  /** Issue #183 R2 N5: bump and return the record's monotonic transition generation. */
  function bumpTransition(record: SessionRecord): number {
    record.transitionGeneration += 1;
    return record.transitionGeneration;
  }

  function releaseSessionLease(sessionId: string): void {
    const lease = sessionLeases.get(sessionId);
    if (lease === undefined) return;
    sessionLeases.delete(sessionId);
    releaseLease(lease);
  }

  function cancelAllSlotWaiters(reason: string): void {
    for (const waiter of slotWaiters.splice(0)) {
      if (waiter.settled) continue;
      waiter.settled = true;
      cleanupWaiter(waiter);
      if (waiter.queue !== undefined) {
        notifyQueue(options.onSessionAbandoned, waiter.queue);
      }
      waiter.reject(new Error(reason));
    }
  }
  /** Normalised host roots `browser_file_upload` may read from (Issue #33). */
  const allowedUploadDirs = (options.allowedUploadDirs ?? [])
    .filter((dir): dir is string => typeof dir === 'string' && dir !== '')
    .map((dir) => resolvePath(dir));
  /** Symlink-resolved roots, computed once on first upload and reused for containment. */
  let realAllowedUploadDirs: Promise<string[]> | null = null;
  const getRealAllowedUploadDirs = (): Promise<string[]> => {
    realAllowedUploadDirs ??= resolveAllowedUploadDirs(allowedUploadDirs);
    return realAllowedUploadDirs;
  };
  /** Listeners notified when a session is torn down, so an open Live View WS can close. */
  const releaseListeners = new Set<(sessionId: string, reason: string) => void>();
  /**
   * Listeners notified when a session's active page changes (explicit tab switch, a goto, or a
   * newly opened popup). The Live View bridge re-attaches its screencast to the new page so the
   * operator follows whatever the agent is looking at (Issue #23 WP3).
   */
  const activePageListeners = new Set<(sessionId: string, page: Page) => void>();
  function emitActivePage(record: SessionRecord, page: Page): void {
    for (const listener of activePageListeners) {
      try {
        listener(record.handle.sessionId, page);
      } catch {
        // A listener must never break the tool call that changed the page.
      }
    }
  }
  /** Publish a desktop window lifecycle change (Issue #183). Best-effort, never throws. */
  function emitWindowState(
    sessionId: string,
    state: BrowserWindowState,
    extra?: { frameStalled?: boolean; stalledSinceMs?: number },
  ): void {
    const listener = options.onWindowStateChanged;
    if (listener === undefined) return;
    try {
      const result = listener({
        sessionId,
        state: state.state,
        available: state.available,
        visible: state.visible,
        ...(state.platform === undefined ? {} : { platform: state.platform }),
        ...(state.reason === undefined ? {} : { reason: state.reason }),
        ...(extra?.frameStalled === undefined ? {} : { frameStalled: extra.frameStalled }),
        ...(extra?.stalledSinceMs === undefined ? {} : { stalledSinceMs: extra.stalledSinceMs }),
      });
      if (result !== undefined && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Observable only; never breaks the window action.
    }
  }

  /** Issue #183 R1 08: the session's frame/stall monitor (created on first use). */
  function ensureStallMonitor(record: SessionRecord): SessionStallMonitor {
    if (record.stallMonitor !== undefined) return record.stallMonitor;
    const sessionId = record.handle.sessionId;
    const monitor = createSessionStallMonitor({
      pollIntervalMs: 1000,
      probeTimeoutMs: 1500,
      windowState: record.stallWindowState ?? 'normal',
      onStallChange: (state: FrameStallState) => {
        const windowState = record.stallWindowState ?? 'normal';
        emitWindowState(
          sessionId,
          {
            available: record.windowController !== undefined,
            visible: windowState === 'normal',
            state: windowState,
          },
          {
            frameStalled: state.frameStalled,
            ...(state.stalledSinceMs === undefined
              ? {}
              : { stalledSinceMs: state.stalledSinceMs }),
          },
        );
      },
    });
    // A CDP liveness probe bound to the *currently active* page; the probe recreates its CDP
    // session when the active page switches, so it always probes the live document.
    const probe = createCdpStallProbe(async (method, params) => {
      const page = record.page;
      if (record.stallProbeSession === undefined || record.stallProbePage !== page) {
        await record.stallProbeSession?.detach().catch(() => undefined);
        record.stallProbeSession = undefined;
        record.stallProbePage = undefined;
        const cdp = await record.context.newCDPSession(page);
        record.stallProbeSession = cdp;
        record.stallProbePage = page;
      }
      return (record.stallProbeSession.send as unknown as CdpProbeSender)(method, params);
    }, 1500);
    // Issue #183 R3 08: before each scheduled probe, read the REAL window state and feed it to the
    // detector. A pure-WS client never issues GET /window, so without this an OS manual minimize
    // would look like a frozen frame (probe fails on a hidden page). Updating the cached state here
    // makes the detector's `afterWindowState !== 'normal'` check discard that probe instead of
    // reporting a stall.
    monitor.registerProbe(async () => {
      await refreshObservedWindowState(record);
      return probe();
    });
    record.stallMonitor = monitor;
    // Issue #183 R3 08: while a viewer is attached, reconcile the detector with the REAL window
    // state on a low-frequency tick. The stall probe itself only runs while the cached state says
    // `normal`, so without this an OS manual minimize would false-report a stall (the probe keeps
    // failing on a hidden page) and a subsequent restore would stay permanently suppressed (the
    // detector never probes a cached-minimized window again). Reading the real state here keeps
    // `stallWindowState` truthful for pure-WS clients that never issue GET /window.
    if (record.windowStatePoll === undefined) {
      const poll = setInterval(() => {
        if ((record.stallMonitor?.getViewerCount() ?? 0) <= 0) return;
        void refreshObservedWindowState(record);
      }, 1000);
      (poll as unknown as { unref?: () => void }).unref?.();
      record.windowStatePoll = poll;
    }
    return monitor;
  }

  /** Keep the stall detector's window state in sync with show/hide/close (Issue #183 R1 08). */
  function syncStallWindowState(record: SessionRecord, state: StallWindowState): void {
    record.stallWindowState = state;
    record.stallMonitor?.setWindowState(state);
  }

  /**
   * Issue #183 R2 08: reconcile the detector with a freshly-read real window state. Emits a
   * `browser_window_state` event only when the visible lifecycle state actually flips, so an OS
   * manual minimize/restore updates the stall monitor (never false-reporting a hidden window as
   * frozen) without spamming SSE on every read.
   */
  function syncObservedWindowState(record: SessionRecord, real: BrowserWindowState): void {
    if (!real.available) return;
    const prev = record.stallWindowState ?? 'normal';
    if (real.state === prev) return;
    syncStallWindowState(record, real.state as StallWindowState);
    emitWindowState(record.handle.sessionId, real);
  }

  /**
   * Issue #183 R3 08: read the REAL window state and reconcile the stall monitor. Returns nothing
   * (best-effort): a controller that throws or is gone simply leaves the cached state untouched.
   */
  async function refreshObservedWindowState(record: SessionRecord): Promise<void> {
    const controller = record.windowController;
    if (controller === undefined) return;
    try {
      const real = await controller.getWindowState();
      syncObservedWindowState(record, real);
    } catch {
      // A closed/gone window must never break the poll; the teardown path clears the monitor.
    }
  }

  /**
   * Issue #183 R2 12: after launch + first navigation, ask the window controller to confirm the
   * window is actually minimized (`ensureMinimized`). Some platforms ignore the launch minimize
   * request; this re-checks and updates the stall monitor. An `unavailable`/failed confirm is
   * surfaced rather than silently delivering a foreground window.
   *
   * Issue #183 R3 12: accept the hook either on the `window` controller (R4-A) or as the launch
   * result's top-level property, so the first-navigation re-check never silently no-ops.
   */
  async function confirmLocalWindowMinimized(record: SessionRecord): Promise<void> {
    const controller = record.windowController as
      | (DesktopBrowserWindowPort & {
          ensureMinimized?: () => Promise<BrowserWindowState> | BrowserWindowState;
        })
      | undefined;
    const ensureMinimized = controller?.ensureMinimized ?? record.localEnsureMinimized;
    if (ensureMinimized === undefined) return;
    try {
      const state = await ensureMinimized();
      if (state === undefined) return;
      if (!state.available) {
        // Degraded: the platform refused to minimize. Surface it instead of pretending success.
        emitWindowState(record.handle.sessionId, state);
        return;
      }
      syncObservedWindowState(record, state);
    } catch {
      // A window that cannot confirm minimize stays usable; never break session creation on it.
    }
  }

  /** Terminal cleanup: stop timers, drop probes (called from releaseInternal). */
  function disposeStallMonitor(record: SessionRecord): void {
    if (record.windowStatePoll !== undefined) {
      clearInterval(record.windowStatePoll);
      record.windowStatePoll = undefined;
    }
    record.stallMonitor?.dispose();
    record.stallMonitor = undefined;
    void record.stallProbeSession?.detach().catch(() => undefined);
    record.stallProbeSession = undefined;
    record.stallProbePage = undefined;
  }

  /** Issue #183 R1 08: real runtime health/telemetry merged into GET /window. */
  function getSessionRuntimeInfoImpl(sessionId: string): {
    lastFrameAtMs: number | null;
    frameStalled: boolean;
    stalledSinceMs: number | null;
    activeUrl?: string;
    tabCount: number;
    queuePosition?: number;
    waitingAhead?: number;
  } | null {
    const record = sessions.get(sessionId);
    if (record === undefined) return null;
    const health: LiveViewFrameHealth | undefined = record.stallMonitor?.getFrameHealth();
    let activeUrl: string | undefined;
    try {
      const url = record.page.url();
      if (url !== '' && url !== 'about:blank') activeUrl = url;
    } catch {
      activeUrl = undefined;
    }
    let tabCount = 0;
    for (const page of record.pages.values()) {
      if (!page.isClosed()) tabCount += 1;
    }
    const queue = getQueueInfoImpl(sessionId);
    return {
      lastFrameAtMs: health?.lastFrameAtMs ?? null,
      frameStalled: health?.frameStalled ?? false,
      stalledSinceMs: health?.stalledSinceMs ?? null,
      ...(activeUrl === undefined ? {} : { activeUrl }),
      tabCount,
      ...(queue === null
        ? {}
        : { queuePosition: queue.queuePosition, waitingAhead: queue.waitingAhead }),
    };
  }
  /**
   * Guardrail 4 (Issue #183): the local browser/window ended on its own (OS close, crash).
   * Notify the server layer (which resolves pending interruption/takeover promises and can
   * publish `browser_window_state`) and run the normal release path (slot, WS close, persist).
   */
  async function handleUnexpectedSessionClose(sessionId: string, reason: string): Promise<void> {
    const record = sessions.get(sessionId);
    if (record === undefined || record.closing || record.teardownPromise !== null) return;
    // Dedupe by record identity: `context.close` and `browser.disconnected` arriving in the same
    // tick both land here, but only the first claims `record.teardownPromise`, so the notify +
    // snapshot + closed SSE + release run exactly once.
    await requestTeardown(record, reason, true).catch(() => undefined);
  }
  /**
   * Stage all four storage channels (cookies, localStorage, sessionStorage, IndexedDB) into an
   * existing context BEFORE the first navigation, without replacing/closing it. This is the only
   * path a persistent (local) context can use: Playwright's `launchPersistentContext` silently
   * ignores `storageState`, and recreating the context would close the headed browser (Issue
   * #183 R1 03).
   */
  async function applyStateToContext(
    record: SessionRecord,
    scoped: SerializedBrowserState,
  ): Promise<void> {
    const cookies = (scoped.storageState.cookies ?? []) as unknown as Parameters<
      BrowserContext['addCookies']
    >[0];
    if (cookies.length > 0) await record.context.addCookies(cookies).catch(() => undefined);

    const storageByOrigin: Record<
      string,
      {
        localStorage: Array<{ name: string; value: string }>;
        sessionStorage: Record<string, string>;
      }
    > = {};
    for (const origin of scoped.storageState.origins ?? []) {
      const bucket = (storageByOrigin[origin.origin] ??= { localStorage: [], sessionStorage: {} });
      for (const entry of origin.localStorage ?? []) {
        bucket.localStorage.push({ name: entry.name, value: entry.value });
      }
    }
    for (const [origin, items] of Object.entries(scoped.sessionStorageByOrigin ?? {})) {
      const bucket = (storageByOrigin[origin] ??= { localStorage: [], sessionStorage: {} });
      for (const [key, value] of Object.entries(items)) bucket.sessionStorage[key] = value;
    }
    if (Object.keys(storageByOrigin).length > 0) {
      await record.context.addInitScript(
        (byOrigin: Record<
          string,
          {
            localStorage: Array<{ name: string; value: string }>;
            sessionStorage: Record<string, string>;
          }
        >) => {
          try {
            const g = globalThis as unknown as {
              location: { origin: string };
              localStorage: {
                getItem(key: string): string | null;
                setItem(key: string, value: string): void;
              };
              sessionStorage: {
                getItem(key: string): string | null;
                setItem(key: string, value: string): void;
              };
            };
            const bucket = byOrigin[g.location.origin];
            if (bucket === undefined) return;
            for (const entry of bucket.localStorage) {
              if (g.localStorage.getItem(entry.name) === null) {
                g.localStorage.setItem(entry.name, entry.value);
              }
            }
            for (const [key, value] of Object.entries(bucket.sessionStorage)) {
              if (g.sessionStorage.getItem(key) === null) g.sessionStorage.setItem(key, value);
            }
          } catch {
            // storage can be blocked on some origins; never break the page
          }
        },
        storageByOrigin,
      );
    }

    for (const origin of scoped.storageState.origins ?? []) {
      const databases = origin.indexedDB as unknown;
      if (!Array.isArray(databases) || databases.length === 0) continue;
      await seedIndexedDb(record, origin.origin, databases).catch(() => undefined);
    }
  }
  function normalizeMaxConcurrency(value: number, fallback: number): number {
    if (!Number.isFinite(value)) return fallback;
    return Math.min(8, Math.max(1, Math.floor(value)));
  }
  let maxConcurrency = normalizeMaxConcurrency(options.maxConcurrency ?? 2, 2);
  const queueTimeoutMs = Math.max(1, options.queueTimeoutMs ?? 1_800_000);
  // One stable capabilities object whose maxConcurrency getter reflects dynamic updates, so a
  // caller that cached `provider.capabilities` never sees a stale ceiling (Issue #158 P2-9).
  const capabilities: BrowserProviderCapabilities = {
    screencast: true,
    liveView: true,
    persistentProfile: 'encryptedState',
    proxy: true,
    proxyRemoteDns: true,
    captchaEvents: true,
    hitlHandoff: true,
    cdp: true,
    get maxConcurrency() {
      return maxConcurrency;
    },
  };
  const connectOverCDP =
    options.connectOverCDP ?? ((wsUrl: string) => chromium.connectOverCDP(wsUrl));
  const snapshotElementCap = Math.max(1, Math.floor(options.snapshotElementCap ?? 300));
  const axSummaryMaxChars = Math.max(200, Math.floor(options.axSummaryMaxChars ?? 3_000));
  const cdpReadyTimeoutMs = options.cdpReadyTimeoutMs ?? 20_000;
  const tickets: LiveViewTicketAuthority = createLiveViewTicketAuthority({
    signingSecret: options.signingSecret,
  });
  const exemptions = (options.extraAllowedInternalHosts ?? [])
    .map((entry) => ({ host: normalizeHostname(entry.host), port: entry.port }))
    .filter(
      (entry) =>
        entry.host !== '' && Number.isInteger(entry.port) && entry.port >= 1 && entry.port <= 65535,
    );

  const envBlockedPorts = (process.env.SECONDLOOP_BROWSER_BLOCKED_LOCAL_PORTS ?? '')
    .split(',')
    .map((entry) => Number(entry.trim()))
    .filter((entry) => Number.isInteger(entry) && entry > 0 && entry <= 65535);
  const staticBlockedPorts = new Set<number>(
    browserStaticBlockedPorts({
      ...(options.blockedLocalPorts === undefined
        ? {}
        : { blockedLocalPorts: options.blockedLocalPorts }),
      relayPort: options.egressRelay?.port ?? EGRESS_DEFAULT_RELAY_PORT,
      envBlockedPorts,
    }),
  );
  /**
   * Infrastructure ports plus every live session's dynamic host CDP port.
   *
   * Issue #57 M3a adds the control-plane relay port for every live relay-mode session: a page
   * must not be able to reach the relay itself and re-originate its own CONNECTs outside the
   * policy that authorised it.
   */
  function blockedPorts(): number[] {
    const ports = new Set<number>(staticBlockedPorts);
    for (const record of sessions.values()) {
      if (record.hostPort > 0) ports.add(record.hostPort);
      if (record.egress.mode === 'relay' && record.egress.relayPort > 0) {
        ports.add(record.egress.relayPort);
      }
    }
    return [...ports];
  }

  const defaultHostInterfaceIps: string[] = (() => {
    const addresses: string[] = [];
    try {
      for (const entries of Object.values(networkInterfaces())) {
        for (const entry of entries ?? []) {
          if (entry.internal) continue;
          const address = normalizeHostname(entry.address);
          if (address !== '' && !addresses.includes(address)) addresses.push(address);
        }
      }
    } catch {
      // No interface table available: keep the list empty.
    }
    return addresses;
  })();
  const configuredHostInterfaceIps =
    options.hostInterfaceIps === undefined
      ? defaultHostInterfaceIps
      : options.hostInterfaceIps.map((entry) => normalizeHostname(entry)).filter((entry) => entry !== '');
  function hostInterfaceIps(): readonly string[] {
    return configuredHostInterfaceIps;
  }

  const localAccess = createLocalAccessController({
    mode: options.localNetworkMode ?? 'selfhost',
    blockedPorts,
    hostInterfaceIps,
    ...(options.requestLocalAccess === undefined
      ? {}
      : { requestAccess: options.requestLocalAccess }),
    ...(options.rememberLocalAccess === undefined
      ? {}
      : {
          rememberGrant: (workspaceId: string, ownerActorId: string, origin: string) =>
            options.rememberLocalAccess?.({ workspaceId, ownerActorId, origin }),
        }),
    ...(options.hasLocalAccessGrant === undefined
      ? {}
      : {
          hasGrant: (workspaceId: string, ownerActorId: string, origin: string) =>
            options.hasLocalAccessGrant?.({ workspaceId, ownerActorId, origin }) ?? false,
        }),
  });

  // A dedicated user-defined network isolates the browser container from the Skill sandbox:
  // containers on different Docker networks cannot reach each other, so a Skill container can
  // never dial the browser's in-container 9223 CDP port even if it guesses the IP. A builtin
  // (`bridge`) is used verbatim; a custom name is created on demand.
  const BUILTIN_NETWORKS = new Set(['bridge', 'host', 'none', 'default']);
  const configuredNetwork = options.network;
  let networkReady = false;
  async function ensureNetwork(): Promise<string | undefined> {
    if (configuredNetwork === undefined || configuredNetwork === '') return undefined;
    if (networkReady) return configuredNetwork;
    if (!BUILTIN_NETWORKS.has(configuredNetwork) && !(await options.docker.networkExists(configuredNetwork))) {
      await options.docker.createNetwork(configuredNetwork);
    }
    networkReady = true;
    return configuredNetwork;
  }

  function isExempt(host: string, port: number): boolean {
    // Issue #57 R4 P1-9: an exemption is `{host, port}` scoped and can never whitelist an
    // infrastructure/relay port.
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    if (blockedPorts().includes(port)) return false;
    return exemptions.some((entry) => entry.host === host && entry.port === port);
  }

  /**
   * The session's injected resolver, or the real one. `egress-guard.ts` owns the checks; this
   * only supplies the test seam (`options.resolveHost`).
   */
  const egressResolver: EgressResolver | undefined = options.resolveHost;

  // ---------------------------------------------------------------------------
  // Local TCP relay (container loopback -> host.docker.internal)
  // ---------------------------------------------------------------------------

  async function relayRequest(
    record: SessionRecord,
    method: 'POST' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; payload: unknown }> {
    const response = await fetch(`http://127.0.0.1:${record.hostPort}${path}`, {
      method,
      headers: {
        'x-secondloop-cdp-token': record.cdpToken,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5_000),
    });
    const payload = (await response.json().catch(() => null)) as unknown;
    return { status: response.status, payload };
  }

  async function ensureRelay(record: SessionRecord, port: number): Promise<void> {
    // A local (no-Docker) session runs the browser directly on the host, so an approved loopback
    // target is reachable as-is: never POST the container `/local-relay` endpoint (hostPort is 0
    // for local sessions, so that request would fail or hit the wrong thing). Issue #183 R2 14.
    if (record.hostPort <= 0) return;
    if (record.egress.mode !== 'direct') {
      // Spec §3 ban 2: a proxied session must never use the in-container loopback relay. It
      // would re-originate the connection from inside the container, i.e. from the host's own
      // network, bypassing the relay that is supposed to authorise and route it.
      throw new Error('代理出口模式下已禁用容器内本机端口转发（本机/内网目标一律硬拦截）');
    }
    if (record.relayPorts.has(port)) return;
    const inFlight = record.relayPromises.get(port);
    if (inFlight !== undefined) return inFlight;
    const task = (async () => {
      const { status, payload } = await relayRequest(record, 'POST', '/local-relay', {
        listenPort: port,
        targetHost: 'host.docker.internal',
        targetPort: port,
        blockedPorts: blockedPorts(),
      });
      if (status !== 200 && status !== 201) {
        const detail =
          payload !== null && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string'
            ? (payload as { error: string }).error
            : `HTTP ${status}`;
        if (port < 1024) {
          throw new Error(
            `无法访问本机特权端口 ${port}：容器内以非特权用户运行，无法监听 1024 以下的端口；请改用 1024 以上端口或直接通过宿主机服务访问（${detail}）`,
          );
        }
        throw new Error(`本机端口转发失败（${port}）：${detail}`);
      }
      record.relayPorts.add(port);
    })().finally(() => {
      record.relayPromises.delete(port);
    });
    record.relayPromises.set(port, task);
    return task;
  }

  async function revokeRelays(record: SessionRecord): Promise<void> {
    await Promise.allSettled([...record.relayPromises.values()]);
    record.relayPromises.clear();
    for (const port of [...record.relayPorts]) {
      await relayRequest(record, 'DELETE', `/local-relay/${port}`).catch(() => undefined);
    }
    record.relayPorts.clear();
  }

  // ---------------------------------------------------------------------------
  // Control-plane egress relay (Issue #57 M3a)
  // ---------------------------------------------------------------------------

  /** Hostname the container dials to reach the control plane. */
  const egressRelayHost = options.egressRelay?.host ?? EGRESS_DEFAULT_RELAY_HOST;

  /**
   * Freeze this session's egress decision.
   *
   * The presence of `egress` on the create params is what turns the relay on, and its `kind` is
   * only the *default* route: a workspace whose global default is `direct` but whose site rules
   * send `douyin.com` through a pool still needs the relay, because Chromium's proxy is per
   * session and the per-hostname decision happens in the relay. Conversely a workspace with no
   * proxy configured sends no `egress` at all, so nothing about the container changes.
   */
  function resolveSessionEgress(params: CreateBrowserSessionParams): SessionEgress {
    const spec = params.egress;
    if (options.egressRelay === undefined || spec === undefined) {
      return { mode: 'direct', relayPort: 0, tier: 'D' };
    }
    const relayPort = options.egressRelay.port ?? EGRESS_DEFAULT_RELAY_PORT;
    return {
      mode: 'relay',
      relayPort,
      tier: egressTierFor({
        mode: 'relay',
        ...(spec.remoteDns === true ? { remoteDns: true } : {}),
      }),
    };
  }

  /**
   * Authorise this session's token on the relay, mirroring `revokeRelays` on the other side.
   *
   * The relay decides per CONNECT with `selectEgress`, so it is handed the whole routing input
   * (the session's own egress as the default, plus the workspace site rules when the server has
   * wired them) rather than a single pre-computed choice.
   */
  async function registerEgressRelay(
    record: SessionRecord,
    params: CreateBrowserSessionParams,
  ): Promise<void> {
    const relayOptions = options.egressRelay;
    if (relayOptions === undefined || record.egress.mode !== 'relay') return;
    // Lazy listen: a deployment that never configures a proxy never opens the relay port.
    await relayOptions.relay.ensureListening();
    const spec = params.egress;
    const rules = (await relayOptions.rules?.(params.workspaceId)) ?? [];
    record.egressUnregister = relayOptions.relay.registerSession({
      sessionId: record.handle.sessionId,
      token: record.cdpToken,
      policy: buildEgressSessionPolicy({
        sessionId: record.handle.sessionId,
        workspaceId: params.workspaceId,
        egress: spec,
        rules,
        allowedDomains: params.allowedDomains,
      }),
    });
  }

  // ---------------------------------------------------------------------------
  // Navigation gate
  // ---------------------------------------------------------------------------

  type ProviderNavigationDecision =
    | {
        allowed: true;
        url: string;
        host: string;
        origin: string;
        targetClass: 'public' | 'local_private';
        needsRelay: boolean;
        port: number;
      }
    | {
        allowed: false;
        reason:
          | 'invalid_url'
          | 'forbidden_protocol'
          | 'blocked_host'
          | 'domain_not_allowed'
          | 'local_access_denied';
        url: string;
        message: string;
      };

  /**
   * The navigation gate, run before every goto and again on the landed URL.
   *
   * Order: protocol -> local/private/hard-block policy (with operator grant) -> DNS-resolved
   * internal-address check for public hosts -> explicit operator scope. Public HTTP(S) hosts
   * are allowed freely unless the step configured an explicit domain scope
   * (`allowedDomains.length > 0`); `human_login` no longer gets a special relaxation — the
   * same public-open policy already lets an SSO hop leave the site's own domain.
   */
  async function decideNavigation(
    record: SessionRecord,
    rawUrl: string,
    decisionOptions: { prompt?: boolean; signal?: AbortSignal } = {},
  ): Promise<ProviderNavigationDecision> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return {
        allowed: false,
        reason: 'invalid_url',
        url: rawUrl,
        message: `无法解析网址：${rawUrl}`,
      };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        allowed: false,
        reason: 'forbidden_protocol',
        url: rawUrl,
        message: `禁止访问该协议（仅允许 http/https）：${rawUrl}`,
      };
    }
    const host = normalizeHostname(parsed.hostname);
    const port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);
    const exempt = isExempt(host, port);

    // The three-tier SSRF gate (Issue #57 M3a, Spec §3): hard blocks (metadata / internal
    // service names / infrastructure ports) first, then the DNS-resolved internal check, then —
    // in relay mode — the upgrade of every local/private target to a hard block. The operator
    // scope is checked afterwards because it is step policy rather than a network rule.
    let targetClass: 'public' | 'local_private' = 'public';
    if (!exempt) {
      const verdict = await guardEgressTarget({
        url: rawUrl,
        mode: record.egress.mode,
        ...(record.egress.tier === 'R' ? { remoteDns: true } : {}),
        localNetworkMode: localAccess.mode,
        portBlacklist: blockedPorts(),
        hostInterfaceIps: hostInterfaceIps(),
        ...(egressResolver === undefined ? {} : { resolve: egressResolver }),
      });
      if (!verdict.allowed) {
        return { allowed: false, reason: verdict.reason, url: rawUrl, message: verdict.message };
      }
      targetClass = verdict.targetClass;
    }

    // An explicit operator scope is enforced before any local-access prompt: asking the
    // operator to grant an origin the step is not allowed to visit is pointless.
    if (
      record.handle.allowedDomains.length > 0 &&
      !matchesAllowedDomain(host, record.handle.allowedDomains)
    ) {
      return {
        allowed: false,
        reason: 'domain_not_allowed',
        url: rawUrl,
        message: `该地址不在当前步骤允许访问的网站范围内：${host}`,
      };
    }

    if (!exempt && targetClass === 'local_private') {
      const access = await localAccess.ensureAccess({
        sessionId: record.handle.sessionId,
        workspaceId: record.handle.workspaceId,
        ownerActorId: record.handle.ownerActorId,
        url: rawUrl,
        allowPrompt: decisionOptions.prompt !== false,
        ...(record.runContext === undefined ? {} : { runContext: record.runContext }),
        ...(decisionOptions.signal === undefined ? {} : { signal: decisionOptions.signal }),
      });
      if (!access.allowed) {
        return {
          allowed: false,
          reason: access.reason === 'local_access_denied' ? 'local_access_denied' : 'blocked_host',
          url: rawUrl,
          message: access.message ?? `禁止访问该地址：${rawUrl}`,
        };
      }
      if (access.needsRelay === true && access.port !== undefined) {
        try {
          await ensureRelay(record, access.port);
        } catch (error) {
          return {
            allowed: false,
            reason: 'local_access_denied',
            url: rawUrl,
            message: error instanceof Error ? error.message : `本机端口转发失败（${access.port}）`,
          };
        }
      }
    }
    return {
      allowed: true,
      url: rawUrl,
      host,
      origin: parsed.origin,
      targetClass,
      needsRelay: false,
      port,
    };
  }

  function navigationError(decision: Extract<ProviderNavigationDecision, { allowed: false }>): Error {
    return new Error(`navigation rejected (${decision.reason}): ${decision.message}`);
  }

  function normalizeWaitUntil(value: unknown): BrowserWaitUntil | undefined {
    if (
      value === 'load' ||
      value === 'domcontentloaded' ||
      value === 'networkidle' ||
      value === 'commit'
    ) {
      return value;
    }
    return undefined;
  }

  /**
   * Navigate one session's page through the gate, before and after.
   *
   * The landed-URL re-check stays even though the route guard now stops redirects at the
   * first hop: it also catches a client-side (`location.replace`) hop that never produced an
   * interceptable navigation.
   */
  async function navigate(
    record: SessionRecord,
    url: string,
    timeoutMs?: number,
    waitUntil?: BrowserWaitUntil,
  ): Promise<BrowserActionResult> {
    touch(record);
    // A navigation that times out or fails while a redirect paused for a local-access grant
    // must abort that prompt, so no dangling checkpoint survives the failed goto.
    const controller = new AbortController();
    record.navigationAbort = controller;
    try {
      const decision = await decideNavigation(record, url, { signal: controller.signal });
      if (!decision.allowed) throw navigationError(decision);
      const timeout = Math.max(1_000, Math.min(timeoutMs ?? 30_000, 60_000));
      try {
        await record.page.goto(url, { waitUntil: waitUntil ?? 'domcontentloaded', timeout });
      } catch (error) {
        controller.abort();
        // A refused navigation leaves Chromium on its own error document, which then races
        // the next `goto`. Park the page on `about:blank` so the next tool call starts clean.
        const landed = record.page.url();
        if (!landed.startsWith('http://') && !landed.startsWith('https://')) {
          await record.page.goto('about:blank').catch(() => undefined);
        }
        const raw = error instanceof Error ? error.message : String(error);
        if (
          /ERR_BLOCKED_BY_CLIENT|ERR_FAILED|ERR_CONNECTION_REFUSED|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_CONNECTION_TIMED_OUT/u.test(
            raw,
          )
        ) {
          throw new Error(`无法访问该地址：${url}（连接被拒绝或目标不可达）`);
        }
        throw error;
      }
      const finalUrl = record.page.url();
      const finalDecision = await decideNavigation(record, finalUrl, { prompt: false });
      if (!finalDecision.allowed) {
        await record.page.goto('about:blank').catch(() => undefined);
        throw new Error(`navigation rejected (${finalDecision.reason}): ${finalDecision.message}`);
      }
      touch(record);
      const title = await record.page.title().catch(() => '');
      emitActivePage(record, record.page);
      return { url: finalUrl, title };
    } finally {
      if (record.navigationAbort === controller) record.navigationAbort = undefined;
    }
  }

  /** After a click/fill/Enter, refuse to keep a page that landed somewhere forbidden. */
  async function assertStillAllowed(record: SessionRecord, action: string): Promise<void> {
    const currentUrl = record.page.url();
    if (currentUrl === '' || currentUrl === 'about:blank') return;
    if (!currentUrl.startsWith('http://') && !currentUrl.startsWith('https://')) return;
    const decision = await decideNavigation(record, currentUrl, { prompt: false });
    if (decision.allowed) return;
    // Leaving the forbidden document rendered would keep its DOM readable to the Skill even
    // though the navigation was "rejected"; blank it before reporting the failure.
    await record.page.goto('about:blank').catch(() => undefined);
    throw new Error(`navigation rejected (${decision.reason}): ${action} 后页面落入禁止访问的地址：${decision.message}`);
  }

  function require(sessionId: string): SessionRecord {
    const record = sessions.get(sessionId);
    if (record === undefined) throw new Error(`browser session ${sessionId} not found`);
    return record;
  }

  function clearClick(record: SessionRecord): void {
    void record.lastInteraction?.handle.dispose().catch(() => undefined);
    record.lastInteraction = undefined;
  }

  async function captureClick(record: SessionRecord, point: { x: number; y: number } | null) {
    const page = record.page;
    if (!point) return;
    const url = page.url();
    const handle = await page.evaluateHandle(scrollInPage, {
      phase: 'click', direction: 'down', interactionPoint: point, capture: true,
    } satisfies ScrollInPageParams).catch(() => null);
    if (!handle) return;
    return async (success: boolean) => {
      const valid = success && record.page === page && url === page.url() &&
        await page.evaluate(scrollInPage, {
          phase: 'click' as const, direction: 'down' as const, interactionPoint: point, binding: handle,
        }).then((result) => result.status === 'ok').catch(() => false);
      const token = valid && await page.evaluate(readScrollDocTokenInPage).catch(() => null);
      if (token && token.href === url && record.page === page) {
        record.lastInteraction = { ...point, handle, pageRef: page, url, timeOrigin: token.timeOrigin, atMs: Date.now() };
      } else await handle.dispose().catch(() => undefined);
    };
  }

  function touch(record: SessionRecord): void {
    record.lastActivityMs = Date.now();
  }

  // ---------------------------------------------------------------------------
  // Tabs
  // ---------------------------------------------------------------------------

  function registerPage(record: SessionRecord, page: Page): string {
    for (const [tabId, existing] of record.pages) {
      if (existing === page) return tabId;
    }
    record.tabCounter += 1;
    const tabId = `t${record.tabCounter}`;
    record.pages.set(tabId, page);
    page.once('close', () => {
      if (record.pages.get(tabId) !== page) return;
      const wasActive = record.activeTabId === tabId;
      record.pages.delete(tabId);
      if (!wasActive) return;
      // Issue #183 护栏 2: closing the active page must resync the active page and notify Live
      // View, instead of leaving `record.page` dangling on a closed tab. Prefer the last
      // remaining non-bootstrap page; a new `page` event for it is not emitted by Playwright on
      // close, so we emit explicitly.
      const remaining = [...record.pages.entries()].filter(
        ([, candidate]) => !candidate.isClosed() && !record.bootstrapPages.has(candidate),
      );
      const next = remaining.at(-1);
      if (next !== undefined) {
        record.activeTabId = next[0];
        record.page = next[1];
        emitActivePage(record, next[1]);
        return;
      }
      // Zero pages left: conjure a fresh blank page through the normal lifecycle rather than
      // leaving the record pointing at a closed page. Best-effort; a torn-down context is a
      // no-op and the disconnect/close path finishes the teardown. Never conjure a page while a
      // teardown is in flight (Issue #183 R2 09: `closing`/`teardownPromise`) — that is an OS
      // close, not a live context that merely lost its last tab.
      void (async () => {
        try {
          if (record.closing || record.teardownPromise !== null) return;
          const fresh = await record.context.newPage();
          const freshTabId = registerPage(record, fresh);
          record.activeTabId = freshTabId;
          record.page = fresh;
          record.lastForegroundPage = fresh;
          emitActivePage(record, fresh);
        } catch {
          // context already gone; nothing left to resync
        }
      })();
    });
    return tabId;
  }

  function setActiveTab(record: SessionRecord, tabId: string): void {
    const page = record.pages.get(tabId);
    if (page === undefined) throw new Error(`标签页不存在：${tabId}`);
    // Issue #26 P1-5: snapshot refs are scoped to the page that minted them. Switching tabs
    // must invalidate the previous generation so a stale ref can never drive (or click into)
    // the background tab's iframe; the model has to re-snapshot on the new tab.
    if (record.page !== page) {
      record.snapshotGeneration = undefined;
      record.snapshotFrameByRef = undefined;
      record.snapshotRefOrder = undefined;
      record.snapshotSomLabels = undefined;
      record.snapshotUnclickableRefs = undefined;
    }
    record.activeTabId = tabId;
    record.page = page;
    // Issue #183 R2 09: an explicit switch marks this page as the operator's real foreground.
    record.lastForegroundPage = page;
    emitActivePage(record, page);
  }

  /**
   * Issue #183 R2 09: before a hand-back/resume, re-point the active page to the tab the operator
   * actually left in front. The operator may have switched or opened tabs while parked; without
   * this the next AI tool would drive a stale (possibly background or closed) page. Emits once and
   * invalidates the previous page's snapshot refs. A zero-live-page context is left to the
   * close/disconnect handler (that is an OS close, not a resume).
   */
  /**
   * Issue #183 R3 09: before hiding the window, record which page is genuinely visible
   * (`document.visibilityState === 'visible'`). When the window is minimized the page's own
   * visibility becomes `hidden`, so this is the only moment we can observe the operator's real
   * foreground tab. `resyncActivePageOnResume` and the launcher's `getActivePage` both prefer it,
   * so hiding on tab2 and showing again does not snap back to tab1.
   */
  async function captureForegroundPage(record: SessionRecord): Promise<void> {
    for (const page of record.pages.values()) {
      if (page.isClosed()) continue;
      let visible = false;
      try {
        const candidate = page as unknown as {
          evaluate?: (fn: () => boolean) => Promise<boolean>;
        };
        if (typeof candidate.evaluate === 'function') {
          visible = await candidate.evaluate(
            () =>
              (globalThis as unknown as { document?: { visibilityState?: string } }).document
                ?.visibilityState === 'visible',
          );
        }
      } catch {
        visible = false;
      }
      if (visible) {
        // Issue #183 R4 09: only RECORD the foreground page here. Do NOT mutate `activeTabId`/
        // `page` directly — that bypasses snapshot-ref invalidation and skips `emitActivePage`, so
        // Live View subscribers (and `browser-routes` window handling) would never learn the tab
        // changed. `resyncActivePageOnResume` re-points the active page through the normal switch
        // path (exactly one `emitActivePage` + ref invalidation) when the operator hands back.
        record.lastForegroundPage = page;
        return;
      }
    }
  }

  async function resyncActivePageOnResume(record: SessionRecord): Promise<void> {
    const candidates: Array<[string, Page]> = [];
    for (const [tabId, page] of record.pages) {
      if (page.isClosed() || record.bootstrapPages.has(page)) continue;
      candidates.push([tabId, page]);
    }
    if (candidates.length === 0) return;
    let chosen: [string, Page] | undefined;
    for (const entry of candidates) {
      // eslint-disable-next-line no-await-in-loop
      let visible = false;
      try {
        const candidate = entry[1] as unknown as {
          evaluate?: (fn: () => boolean) => Promise<boolean>;
        };
        if (typeof candidate.evaluate === 'function') {
          visible = await candidate.evaluate(
            () =>
              (globalThis as unknown as { document?: { visibilityState?: string } }).document
                ?.visibilityState === 'visible',
          );
        }
      } catch {
        visible = false;
      }
      if (visible) {
        chosen = entry;
        break;
      }
    }
    if (chosen === undefined) {
      // Every page reads hidden (window minimized / all tabs backgrounded). Prefer the page the
      // operator genuinely had in front, then the current active page, and only then the
      // last-created tab — never blindly take the last-created page (Issue #183 R2 09).
      const preferred =
        record.lastForegroundPage === undefined
          ? undefined
          : candidates.find(([, candidate]) => candidate === record.lastForegroundPage);
      const current = candidates.find(([, candidate]) => candidate === record.page);
      chosen = preferred ?? current ?? candidates.at(-1);
    } else {
      // A genuinely visible page is the real foreground; remember it for the next resume.
      record.lastForegroundPage = chosen[1];
    }
    if (chosen === undefined) return;
    const [tabId, page] = chosen;
    if (record.page === page && record.activeTabId === tabId) return;
    record.snapshotGeneration = undefined;
    record.snapshotFrameByRef = undefined;
    record.snapshotRefOrder = undefined;
    record.snapshotSomLabels = undefined;
    record.snapshotUnclickableRefs = undefined;
    record.activeTabId = tabId;
    record.page = page;
    emitActivePage(record, page);
  }

  /**
   * Issue #183 R2 10: start (or reuse) the slot-acquiring resume of a parked session. Returns
   * whether it had to join the queue and a `ready` promise that resolves only once the session
   * is genuinely `active` again (slot held, active tab resynced, snapshot saved). The queue
   * identity comes from `record.runContext`, so a full pool emits the same
   * `browser_queue_waiting` / `browser_queue_acquired` / `browser_queue_abandoned` events as a
   * fresh create.
   */
  function beginResume(
    sessionId: string,
    record: SessionRecord,
  ): { queued: boolean; ready: Promise<void> } {
    const controller = new AbortController();
    resumeAbortControllers.set(sessionId, controller);
    const queue = resumeQueueInfo(record.runContext);
    const fastAvailable = heldSlots.size < maxConcurrency && slotWaiters.length === 0;
    // Issue #183 R2 N5: claim this resume as the newest transition. Any park/resume that runs
    // after this bumps `transitionGeneration`, so the async checks below abandon a stale write.
    const transition = bumpTransition(record);
    const isCurrentTransition = (): boolean =>
      sessions.get(sessionId) === record &&
      !record.closing &&
      record.teardownPromise === null &&
      record.transitionGeneration === transition;
    const task = (async () => {
      let lease: SlotLease;
      try {
        lease = await acquireSlot({
          priority: true,
          signal: controller.signal,
          sessionId,
          ...(queue === undefined ? {} : { queue }),
        });
      } catch {
        return;
      }
      if (!isCurrentTransition()) {
        releaseLease(lease);
        return;
      }
      attachLease(sessionId, lease);
      await resyncActivePageOnResume(record);
      // Issue #183 R2 02: snapshot the operator's final state before handing the page back.
      await persistLocalSnapshot(record);
      // Issue #183 R2 N5: re-check AFTER the async resync + snapshot. A close or a newer park
      // bumped the generation meanwhile, so this late `active` write must be abandoned (never
      // resurrect a session the operator already closed or parked again).
      if (!isCurrentTransition()) {
        releaseLease(lease);
        return;
      }
      record.suspendedAtMs = undefined;
      record.handle.status = 'active';
      touch(record);
      await persistStatus(sessionId, 'active', false);
    })();
    resumingSessions.set(sessionId, task);
    void task
      .catch(() => undefined)
      .finally(() => {
        if (resumingSessions.get(sessionId) === task) resumingSessions.delete(sessionId);
        if (resumeAbortControllers.get(sessionId) === controller) {
          resumeAbortControllers.delete(sessionId);
        }
      });
    return { queued: !fastAvailable, ready: task };
  }

  async function listTabs(record: SessionRecord): Promise<BrowserTabInfo[]> {
    const tabs: BrowserTabInfo[] = [];
    for (const [tabId, page] of record.pages) {
      if (page.isClosed()) continue;
      const title = await page.title().catch(() => '');
      tabs.push({
        tabId,
        url: page.url(),
        title,
        active: tabId === record.activeTabId,
      });
    }
    return tabs;
  }

  /** Adapter from a session record to the pure {@link awaitNewTabOpen} waiter. */
  function awaitNewTab(
    record: SessionRecord,
    knownTabs: Set<string>,
    timeoutMs: number,
  ): Promise<[string, Page] | undefined> {
    return awaitNewTabOpen(
      () => [...record.pages.entries()].find(([tabId]) => !knownTabs.has(tabId)),
      (listener) => {
        record.context.on('page', listener);
        return () => {
          record.context.off('page', listener);
        };
      },
      timeoutMs,
    );
  }

  async function waitForCdp(hostPort: number, token: string, deadlineMs: number): Promise<string> {
    let lastError = 'unknown';
    while (Date.now() < deadlineMs) {
      try {
        const response = await fetch(
          `http://127.0.0.1:${hostPort}/json/version?token=${encodeURIComponent(token)}`,
          { signal: AbortSignal.timeout(2_000) },
        );
        if (response.ok) {
          const payload = (await response.json()) as { webSocketDebuggerUrl?: unknown };
          if (typeof payload.webSocketDebuggerUrl === 'string' && payload.webSocketDebuggerUrl !== '') {
            // The container reports its own advertised host; rewrite it to the loopback port
            // and append the per-session token the forwarder requires on the WS upgrade.
            const rewritten = (payload.webSocketDebuggerUrl as string).replace(
              /^ws:\/\/[^/]+/u,
              `ws://127.0.0.1:${hostPort}`,
            );
            const wsUrl = new URL(rewritten);
            wsUrl.searchParams.set('token', token);
            return wsUrl.toString();
          }
          lastError = 'no webSocketDebuggerUrl in /json/version';
        } else {
          lastError = `HTTP ${response.status}`;
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await sleep(150);
    }
    throw new Error(`browser CDP did not become ready on 127.0.0.1:${hostPort}: ${lastError}`);
  }

  /**
   * The request guard, installed at the CDP network layer.
   *
   * Deliberately NOT `context.route`: Playwright pauses only the requests it initiates and lets
   * Chromium follow a 3xx internally, so a redirect toward the metadata service was issued
   * before any post-hoc `page.url()` check could refuse it. `Fetch.enable` at the *Request*
   * stage pauses every request in the chain — including each redirect hop, which arrives with
   * `redirectedRequestId` set — before a byte leaves the container.
   */
  async function installRouteGuard(record: SessionRecord): Promise<void> {
    const guarded = new Map<Page, CDPSession>();

    /** True when this request may be sent. */
    async function allowsRequest(url: string, resourceType: string): Promise<boolean> {
      const isDocument = resourceType === 'Document' || resourceType === 'document';
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return false;
      }
      if (parsed.protocol === 'data:' || parsed.protocol === 'blob:' || parsed.protocol === 'about:') {
        // `data:`/`blob:` never reach the network. They are refused as a *document* because a
        // `data:text/html` navigation is a whole new origin the allowlist never saw.
        return !isDocument || parsed.protocol === 'about:';
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      const host = normalizeHostname(parsed.hostname);
      const port =
        parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port);

      if (isExempt(host, port)) {
        if (
          isDocument &&
          record.handle.allowedDomains.length > 0 &&
          !matchesAllowedDomain(host, record.handle.allowedDomains)
        ) {
          return false;
        }
        return true;
      }

      // Hard blocks, the resolved-IP check and the relay-mode local/private upgrade are the
      // same gate the navigation path uses (Issue #57 M3a), so a subresource and a document can
      // never disagree about whether an address is reachable.
      const verdict = await guardEgressTarget({
        url,
        mode: record.egress.mode,
        ...(record.egress.tier === 'R' ? { remoteDns: true } : {}),
        localNetworkMode: localAccess.mode,
        portBlacklist: blockedPorts(),
        hostInterfaceIps: hostInterfaceIps(),
        ...(egressResolver === undefined ? {} : { resolve: egressResolver }),
      });
      if (!verdict.allowed) return false;
      if (
        isDocument &&
        record.handle.allowedDomains.length > 0 &&
        !matchesAllowedDomain(host, record.handle.allowedDomains)
      ) {
        return false;
      }
      if (verdict.requestLocalAccess) {
        const access = await localAccess.ensureAccess({
          sessionId: record.handle.sessionId,
          workspaceId: record.handle.workspaceId,
          ownerActorId: record.handle.ownerActorId,
          url,
          // Only a top-level document navigation may pause for the operator; a cross-origin
          // subresource to an ungranted local origin is simply refused.
          allowPrompt: isDocument,
          ...(record.runContext === undefined ? {} : { runContext: record.runContext }),
          ...(record.navigationAbort === undefined ? {} : { signal: record.navigationAbort.signal }),
        }).catch(() => ({ allowed: false as const }));
        if (!access.allowed) return false;
        if (access.needsRelay === true && access.port !== undefined) {
          try {
            await ensureRelay(record, access.port);
          } catch {
            return false;
          }
        }
      }
      return true;
    }

    async function guardPage(page: Page): Promise<void> {
      if (guarded.has(page)) return;
      let session: CDPSession;
      try {
        session = await record.context.newCDPSession(page);
      } catch {
        return;
      }
      guarded.set(page, session);
      page.once('close', () => guarded.delete(page));
      session.on('Fetch.requestPaused', (event) => {
        void (async () => {
          const allow = await allowsRequest(event.request.url, event.resourceType).catch(() => false);
          if (allow) {
            await session.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => undefined);
          } else {
            await session
              .send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' })
              .catch(() => undefined);
          }
        })();
      });
      await session
        .send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
        .catch(() => undefined);
    }

    // Pop-ups (an OAuth tab, a `target="_blank"` link) get the same gate: a page nobody guarded
    // is a page with no SSRF protection at all. They are also registered as tabs so
    // `browser_tabs` / `browser_switch_tab` can reach them.
    record.context.on('page', (opened) => {
      // Temporary same-origin bootstrap pages (IndexedDB seeding) are not tabs and must not
      // get a raw CDP Fetch guard that would conflict with their Playwright route interception.
      if (record.bootstrapInFlight > 0 || record.bootstrapPages.has(opened)) {
        record.bootstrapPages.add(opened);
        return;
      }
      registerPage(record, opened);
      void guardPage(opened);
      emitActivePage(record, opened);
    });
    for (const page of record.context.pages()) await guardPage(page);
  }

  async function persistInsert(handle: BrowserSessionHandle, runContext?: CreateBrowserSessionParams['runContext']): Promise<void> {
    if (options.db === undefined) return;
    await options.db
      .insert(browserSessions)
      .values({
        id: handle.sessionId,
        workspaceId: handle.workspaceId,
        ownerActorId: handle.ownerActorId,
        profileId: handle.profileId ?? null,
        runId: runContext?.runId ?? null,
        nodeId: runContext?.nodeId ?? null,
        attempt: runContext?.attempt ?? null,
        mode: handle.mode,
        status: handle.status,
        providerKind: handle.providerKind,
        providerSessionRef: handle.providerSessionRef,
        allowedDomains: handle.allowedDomains,
        lastActivityAt: new Date(),
        expiresAt: new Date(handle.expiresAt),
      })
      .onConflictDoNothing();
  }

  /** Issue #183 R3 01: delete a candidate's just-inserted row after a pre-publication disconnect. */
  async function deleteSessionRow(sessionId: string): Promise<void> {
    if (options.db === undefined) return;
    try {
      await options.db.delete(browserSessions).where(eq(browserSessions.id, sessionId));
    } catch {
      // Best-effort: a missing/fake db or an already-gone row leaves nothing to clean.
    }
  }

  async function persistStatus(sessionId: string, status: BrowserSessionStatus, closed: boolean): Promise<void> {
    if (options.db === undefined) return;
    await options.db
      .update(browserSessions)
      .set({
        status,
        lastActivityAt: new Date(),
        ...(closed ? { closedAt: new Date() } : {}),
      })
      .where(eq(browserSessions.id, sessionId))
      .catch(() => undefined);
  }

  /** Issue #183 R2 02: persist the lightweight reopen metadata in `browser_sessions.checkpoint_meta`. */
  async function persistCheckpointMeta(
    sessionId: string,
    meta: Record<string, unknown>,
  ): Promise<void> {
    if (options.db === undefined) return;
    await options.db
      .update(browserSessions)
      .set({ checkpointMeta: meta })
      .where(eq(browserSessions.id, sessionId))
      .catch(() => undefined);
  }

  /**
   * Issue #183 R2 02 / R3 N4: flip a closed, unexpired, still-recoverable row back to `active` for
   * a reopen. The WHERE validates the full recoverability contract (workspace/owner, `closed`,
   * unexpired, `closeReason === 'user_closed'`, and the persisted generation still equals the one
   * the caller read). A stale generation (another instance already reopened + closed it) or an
   * explicitly released row yields ZERO affected rows, so this returns false and the caller
   * rolls back rather than attaching a browser to / minting a ticket for a terminal row.
   */
  async function persistReopenRow(
    sessionId: string,
    reopenGeneration: number,
    expectedGeneration: number,
    workspaceId: string,
    ownerActorId: string,
  ): Promise<boolean> {
    if (options.db === undefined) return true;
    const rows = await options.db
      .update(browserSessions)
      .set({
        status: 'active',
        closedAt: null,
        lastActivityAt: new Date(),
        // Issue #183 R2 N4: write the bumped generation on the same statement that flips
        // closed->active, so the persisted generation can never regress across a restart.
        checkpointMeta: { runtime: 'local', reopenGeneration },
      })
      .where(
        and(
          eq(browserSessions.id, sessionId),
          eq(browserSessions.workspaceId, workspaceId),
          eq(browserSessions.ownerActorId, ownerActorId),
          eq(browserSessions.status, 'closed'),
          gt(browserSessions.expiresAt, new Date()),
          sql`${browserSessions.checkpointMeta}->>'closeReason' = 'user_closed'`,
          sql`COALESCE((${browserSessions.checkpointMeta}->>'reopenGeneration')::int, 0) = ${expectedGeneration}`,
        ),
      )
      .returning({ id: browserSessions.id })
      .catch(() => [] as { id: string }[]);
    return rows.length > 0;
  }

  /** Read a closed local session row for the reopen path (Issue #183 R2 02). */
  async function readRecoverableRecord(sessionId: string): Promise<RecoverableSessionRecord | null> {
    if (options.db === undefined) return null;
    const rows = await options.db
      .select()
      .from(browserSessions)
      .where(eq(browserSessions.id, sessionId))
      .limit(1);
    const row = rows[0];
    if (row === undefined) return null;
    const meta = (row.checkpointMeta ?? {}) as {
      runtime?: string;
      closeReason?: string;
      lastUrl?: string;
      reopenGeneration?: number;
    };
    if (meta.runtime !== 'local') return null;
    const expiresMs =
      row.expiresAt instanceof Date ? row.expiresAt.getTime() : Date.parse(String(row.expiresAt));
    const unexpired = Number.isFinite(expiresMs) && expiresMs > Date.now();
    const recoverable =
      row.status === 'closed' &&
      unexpired &&
      (meta.closeReason === 'user_closed' || meta.closeReason === 'browser_disconnected');
    return {
      sessionId: row.id,
      workspaceId: row.workspaceId,
      ownerActorId: row.ownerActorId,
      mode: row.mode as BrowserSessionMode,
      status: row.status,
      ...(row.profileId === null || row.profileId === undefined ? {} : { profileId: row.profileId }),
      ...(row.runId === null || row.runId === undefined
        ? {}
        : {
            runContext: {
              runId: row.runId,
              nodeId: row.nodeId ?? '',
              attempt: row.attempt ?? 0,
            },
          }),
      allowedDomains: Array.isArray(row.allowedDomains) ? row.allowedDomains : [],
      ...(meta.closeReason === undefined ? {} : { closeReason: meta.closeReason }),
      ...(meta.lastUrl === undefined ? {} : { lastUrl: meta.lastUrl }),
      ...(typeof meta.reopenGeneration === 'number'
        ? { reopenGeneration: meta.reopenGeneration }
        : {}),
      expiresAt: row.expiresAt instanceof Date ? row.expiresAt.toISOString() : String(row.expiresAt),
      recoverable,
    };
  }

  /** Capture all four storage channels for a record, scoped exactly like `exportState`. */
  async function captureStateForRecord(
    record: SessionRecord,
    exportOptions?: ExportStateOptions,
  ): Promise<SerializedBrowserState> {
    const storageState = (await record.context.storageState({ indexedDB: true })) as SerializedBrowserState['storageState'];
    const sessionStorageByOrigin: Record<string, Record<string, string>> = {};
    for (const page of record.context.pages()) {
      let parsed: URL;
      try {
        parsed = new URL(page.url());
      } catch {
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      try {
        const entries = await page.evaluate(() => {
          const g = globalThis as unknown as {
            sessionStorage: { getItem(key: string): string | null; key(index: number): string | null; length: number };
          };
          const out: Record<string, string> = {};
          for (let index = 0; index < g.sessionStorage.length; index += 1) {
            const key = g.sessionStorage.key(index);
            if (key !== null) out[key] = g.sessionStorage.getItem(key) ?? '';
          }
          return out;
        });
        if (Object.keys(entries).length > 0) sessionStorageByOrigin[parsed.origin] = entries;
      } catch {
        // A page mid-navigation can reject evaluate; skip it rather than fail the export.
      }
    }
    const raw: SerializedBrowserState = {
      schemaVersion: 1,
      storageState,
      sessionStorageByOrigin,
      capturedAt: new Date().toISOString(),
    };
    const allowedDomains = exportOptions?.allowedDomains ?? record.handle.allowedDomains;
    const trustCookieDomains = exportOptions?.trustCookieDomains ?? record.trustCookieDomains;
    const trustScope =
      trustCookieDomains === undefined || trustCookieDomains.length === 0
        ? {}
        : { trustCookieDomains };
    if (allowedDomains.length > 0) {
      return filterBrowserStateForScope(raw, { allowedDomains, ...trustScope });
    }
    const profileBoundStartUrl =
      record.handle.profileId !== undefined ? record.initialUrl : undefined;
    const targetUrl = exportOptions?.targetUrl ?? profileBoundStartUrl ?? record.page.url();
    return filterBrowserStateForScope(raw, { targetUrl, ...trustScope });
  }

  /** Best-effort incremental encrypted snapshot for a local session (Issue #183 R2 02). */
  async function persistLocalSnapshot(record: SessionRecord): Promise<void> {
    const save = options.saveLocalSessionSnapshot;
    if (save === undefined) return;
    if (record.localCleanup === undefined || record.closing) return;
    // Issue #183 R4 N3: capture the CURRENT reopen generation BEFORE the (potentially slow)
    // export. A reopen advances the generation; this save must be dropped by the store if the
    // row has since moved on, so an old generation's late ciphertext can never overwrite the new
    // generation's snapshot.
    const expectedGeneration = sessionGenerations.get(record.handle.sessionId) ?? 0;
    try {
      const state = await captureStateForRecord(record);
      await save({
        workspaceId: record.handle.workspaceId,
        ownerActorId: record.handle.ownerActorId,
        sessionId: record.handle.sessionId,
        ...(record.handle.profileId === undefined ? {} : { profileId: record.handle.profileId }),
        state,
        expectedGeneration,
        ...(record.handle.expiresAt === undefined ? {} : { expiresAt: record.handle.expiresAt }),
      });
    } catch {
      // Snapshot capture is best-effort; a dead context simply keeps the previous snapshot.
    }
  }

  /** Bounded best-effort snapshot (used at disconnect, where the context may already be gone). */
  async function persistLocalSnapshotBounded(record: SessionRecord, timeoutMs: number): Promise<void> {
    await Promise.race([
      persistLocalSnapshot(record),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]).catch(() => undefined);
  }

  /**
   * Issue #183 R2 07: perform the actual teardown of a record assumed already claimed. Sets the
   * synchronous teardown side-effects (closing, slot free, listeners) then awaits the slower
   * cleanup. Never re-entered directly: callers go through `requestTeardown`.
   */
  async function runTeardownBody(record: SessionRecord, reason: string): Promise<void> {
    const sessionId = record.handle.sessionId;
    // Capture the last URL before teardown so a reopen can restore the page (Issue #183 R2 02).
    const closeLastUrl = (() => {
      try {
        const current = record.page.url();
        return current !== '' && current !== 'about:blank' ? current : undefined;
      } catch {
        return undefined;
      }
    })();
    record.closing = true;
    clearClick(record);
    // Issue #183 R4-01: detach this record's browser/context listeners now so a LATE event from
    // this dead instance can never be routed into a reopened instance sharing the same session id.
    record.detachGoneListeners?.();
    record.detachGoneListeners = undefined;
    sessions.delete(sessionId);
    // Issue #183 R1 08: stop the per-session stall monitor and drop its probe CDP session so no
    // polling timer or CDP session outlives the released browser.
    disposeStallMonitor(record);
    // Free the running slot immediately (before container teardown) so queued work proceeds.
    releaseSessionLease(sessionId);
    resumeAbortControllers.get(sessionId)?.abort();
    resumeAbortControllers.delete(sessionId);
    localAccess.forgetSession(sessionId);
    // Notify before the (slower) container teardown so an open Live View WebSocket stops
    // streaming a page that is about to disappear.
    for (const listener of releaseListeners) {
      try {
        listener(sessionId, reason);
      } catch {
        // a listener must never block the release
      }
    }
    // Withdraw the egress relay registration first (Issue #57 M3a): the token must stop working
    // before the container is even stopped, so no CONNECT can be authorised for a dead session.
    try {
      record.egressUnregister?.();
    } catch {
      // teardown must never fail on a registry that already lost the entry
    }
    record.egressUnregister = undefined;
    // Withdraw every loopback relay before the browser goes away, so a released session cannot
    // leave a host port reachable from a container nobody is watching.
    await revokeRelays(record).catch(() => undefined);
    // Close the Playwright connection first so the CDP websocket drops before the container is
    // stopped; then stop the container (graceful) and remove it. A locally launched session
    // (Issue #183) is torn down through its own cleanup (close browser + delete user-data dir).
    if (record.localCleanup !== undefined) {
      await record.localCleanup().catch(() => undefined);
    } else {
      await record.browser.close().catch(() => undefined);
      await options.docker.stopContainer(record.containerId, 5).catch(() => undefined);
      await options.docker.removeContainer(record.containerId).catch(() => undefined);
    }
    // Issue #183 R2 02: record the close reason so the window routes can tell an OS/browser close
    // (reopenable) from an explicit release/expiry (not reopenable). An explicit release of an
    // anonymous session also drops its private temporary snapshot.
    if (record.localCleanup !== undefined) {
      const osClosed = reason === 'browser_disconnected';
      await persistCheckpointMeta(sessionId, {
        runtime: 'local',
        closeReason: osClosed ? 'user_closed' : reason === '' ? 'release' : reason,
        ...(closeLastUrl === undefined ? {} : { lastUrl: closeLastUrl }),
        reopenGeneration: sessionGenerations.get(sessionId) ?? 0,
      });
      // Issue #183 R3 02/N3: an explicit release deletes the session-private snapshot ALWAYS —
      // including a session bound to an explicit profile (the private snapshot is reopen state, not
      // the account's login state). Internal failure rollbacks (`reopen_failed`/`creation_failed`)
      // MUST NOT delete it, or a failed reopen/creation could never be retried from its snapshot.
      const isExplicitRelease =
        !osClosed && reason !== 'reopen_failed' && reason !== 'creation_failed';
      if (isExplicitRelease) {
        await options
          .deleteLocalSessionSnapshot?.({
            workspaceId: record.handle.workspaceId,
            ownerActorId: record.handle.ownerActorId,
            sessionId,
          })
          .catch(() => undefined);
      }
    }
    await persistStatus(sessionId, 'closed', true);
  }

  /**
   * Issue #183 R2 07: claim the single teardown for `record` (by object identity) and run it
   * once. `unexpected` adds the OS-close prelude (notify + bounded snapshot + closed SSE) BEFORE
   * the synchronous teardown side-effects, so the last login state is captured while the page
   * still exists. A second concurrent signal reuses the same promise and never re-runs the
   * prelude — so one close yields one `onUnexpectedSessionClose`, one `closed` SSE, one release.
   */
  function requestTeardown(record: SessionRecord, reason: string, unexpected: boolean): Promise<void> {
    if (record.teardownPromise !== null) return record.teardownPromise;
    const sessionId = record.handle.sessionId;
    const task = (async () => {
      if (unexpected) {
        try {
          await options.onUnexpectedSessionClose?.(sessionId, reason);
        } catch {
          // resolving pending waits must never block teardown
        }
        await persistLocalSnapshotBounded(record, 1_500);
        syncStallWindowState(record, 'closed');
        emitWindowState(sessionId, {
          available: false,
          visible: false,
          state: 'closed',
          reason,
        });
      }
      await runTeardownBody(record, reason);
    })().finally(() => {
      if (releasing.get(sessionId) === task) releasing.delete(sessionId);
    });
    record.teardownPromise = task;
    releasing.set(sessionId, task);
    return task;
  }

  /**
   * Issue #183 R3 02: convert a closed, still-recoverable local row to a terminal close reason
   * (NOT `user_closed`) and delete its private snapshot. Conditional on `closeReason = 'user_closed'`
   * so a concurrent reopen that already flipped the row is left untouched (0 rows -> false).
   */
  async function markClosedLocalSessionTerminal(
    sessionId: string,
    workspaceId: string,
    ownerActorId: string,
    reason: string,
  ): Promise<boolean> {
    if (options.db === undefined) return false;
    const row = await readRecoverableRecord(sessionId);
    if (row === null) return false;
    if (row.workspaceId !== workspaceId || row.ownerActorId !== ownerActorId) {
      throw new Error('forbidden');
    }
    // Only the recoverable (`user_closed`) state is transitioned to terminal; anything else is
    // already terminal and needs no write.
    if (row.closeReason !== 'user_closed' && row.closeReason !== 'browser_disconnected') {
      return false;
    }
    const mergedMeta: Record<string, unknown> = {
      runtime: 'local',
      closeReason: reason,
      ...(row.lastUrl === undefined ? {} : { lastUrl: row.lastUrl }),
      reopenGeneration:
        typeof row.reopenGeneration === 'number' ? row.reopenGeneration : 0,
    };
    const rows = await options.db
      .update(browserSessions)
      .set({ checkpointMeta: mergedMeta, lastActivityAt: new Date() })
      .where(
        and(
          eq(browserSessions.id, sessionId),
          eq(browserSessions.workspaceId, workspaceId),
          eq(browserSessions.ownerActorId, ownerActorId),
          eq(browserSessions.status, 'closed'),
          sql`${browserSessions.checkpointMeta}->>'closeReason' IN ('user_closed', 'browser_disconnected')`,
        ),
      )
      .returning({ id: browserSessions.id });
    if (rows.length === 0) return false;
    await options
      .deleteLocalSessionSnapshot?.({
        workspaceId,
        ownerActorId,
        sessionId,
      })
      .catch(() => undefined);
    return true;
  }

  async function releaseInternal(
    sessionId: string,
    reason: string,
    ownerCheck?: { workspaceId: string; ownerActorId: string },
  ): Promise<void> {
    const record = sessions.get(sessionId);
    if (record === undefined) {
      // No in-memory record. For an owner-verified caller releasing a known DB local `closed` row
      // (Issue #183 R3 02), still transition it to a terminal close reason + delete its private
      // snapshot so it can no longer be reopened. Without an owner check we only wait out an
      // in-flight teardown — never mutate a row whose tenant we cannot prove.
      if (ownerCheck !== undefined) {
        await markClosedLocalSessionTerminal(
          sessionId,
          ownerCheck.workspaceId,
          ownerCheck.ownerActorId,
          reason === '' ? 'release' : reason,
        );
      }
      // A reaper or idle release may already be tearing this one down; wait for it so a
      // caller (or process exit) does not race the container removal.
      await releasing.get(sessionId)?.catch(() => undefined);
      return;
    }
    if (record.teardownPromise !== null) {
      // Issue #183 R4 02: an explicit release arrived while a teardown (typically the OS-disconnect
      // teardown whose reason is `browser_disconnected` -> `user_closed`) is already running. That
      // first teardown must not swallow this second, explicit intent. Record it, wait for the
      // running teardown, then conditionally terminalize the row to the explicit reason and delete
      // the session-private snapshot (so the row is no longer recoverable/reopenable).
      if (reason !== '') record.explicitReleaseReason = reason;
      await record.teardownPromise.catch(() => undefined);
      if (record.localCleanup !== undefined && record.explicitReleaseReason !== undefined) {
        // Issue #183 R5 02: check the terminal write's result. A DB failure above propagates; a
        // `false` result is only acceptable when a reliable recheck proves the row is already a
        // non-recoverable terminal state (gone, expired, or a terminal closeReason). A row still
        // recoverable, or one concurrently reopened to `active`, is a conflict the caller MUST see
        // — never a silent success.
        const applied = await markClosedLocalSessionTerminal(
          sessionId,
          record.handle.workspaceId,
          record.handle.ownerActorId,
          record.explicitReleaseReason,
        );
        if (!applied) {
          const after = await readRecoverableRecord(sessionId);
          const terminal =
            after === null || (after.status === 'closed' && after.recoverable === false);
          if (!terminal) {
            const conflict = new Error(
              'release not applied: session is still recoverable or was concurrently reopened',
            ) as Error & { code?: string };
            conflict.code = 'release_not_applied';
            throw conflict;
          }
        }
      }
      return;
    }
    await requestTeardown(record, reason, false).catch(() => undefined);
  }

  /** Issue #183 R2 02/04: present a reopened session's window, passing the caller's focus through. */
  async function presentReopenWindow(
    record: SessionRecord | undefined,
    focus: boolean | undefined,
  ): Promise<BrowserWindowState> {
    if (record === undefined || record.windowController === undefined) {
      return { available: false, visible: false, state: 'unavailable', reason: 'unsupported' };
    }
    // Never force focus:true (Issue #183 R2 04): pass the caller's intent straight through. An
    // omitted `focus` is forwarded as "no override" so the window controller's default applies.
    const next = await record.windowController.show(focus === undefined ? {} : { focus });
    syncStallWindowState(record, next.state);
    emitWindowState(record.handle.sessionId, next);
    return next;
  }

  /**
   * Issue #183 R2 05: a reopened closed session is not a live human wait, so its ticket is
   * READ-ONLY. Minting at the bumped generation still invalidates every pre-reopen ticket.
   */
  function mintReopenTicket(
    row: RecoverableSessionRecord,
    generation: number,
  ): BrowserLiveViewTicket | undefined {
    const minted = tickets.mint({
      sessionId: row.sessionId,
      actorId: row.ownerActorId,
      workspaceId: row.workspaceId,
      interactive: false,
      generation,
    });
    return {
      ticket: minted.ticket,
      sessionId: row.sessionId,
      embedUrl: `/api/browser/sessions/${encodeURIComponent(row.sessionId)}/live-view?ticket=${encodeURIComponent(minted.ticket)}`,
      expiresAt: minted.expiresAt,
      interactive: false,
    };
  }

  /** Issue #183 R2 02 / R3 02: restore a closed row + previous generation (and lastUrl) after failure. */
  async function restoreClosedAfterReopenFailure(
    sessionId: string,
    reopenGeneration: number,
    closeReason: string | undefined,
    lastUrl?: string | undefined,
  ): Promise<void> {
    await persistCheckpointMeta(sessionId, {
      runtime: 'local',
      closeReason: closeReason ?? 'user_closed',
      ...(lastUrl === undefined ? {} : { lastUrl }),
      reopenGeneration,
    });
    await persistStatus(sessionId, 'closed', true);
  }

  async function buildContext(
    browser: Browser,
    viewport: { width: number; height: number },
    initialState: SerializedBrowserState | undefined,
    allowedDomains: readonly string[],
    deviceProfile: DeviceProfileParams | undefined,
  ): Promise<BrowserContext> {
    // A profile that was not supplied yields `{ viewport }` (plus storageState when there is
    // state to restore) — the exact options this call used before device profiles existed.
    const context = await browser.newContext(buildContextOptions(viewport, initialState, deviceProfile));
    // Only origins in scope are restored, and only into an empty slot. Writing the whole
    // captured map on every same-origin document load used to overwrite whatever the app
    // itself had already written into `sessionStorage` during the session.
    const restorable: Record<string, Record<string, string>> = {};
    for (const [origin, items] of Object.entries(initialState?.sessionStorageByOrigin ?? {})) {
      let originUrl: URL;
      try {
        originUrl = new URL(origin);
      } catch {
        continue;
      }
      const host = normalizeHostname(originUrl.hostname);
      // An empty allowlist means "public open" (no explicit scope), so nothing is filtered.
      if (allowedDomains.length > 0 && !matchesAllowedDomain(host, allowedDomains)) continue;
      restorable[origin] = items;
    }
    if (Object.keys(restorable).length > 0) {
      await context.addInitScript((byOrigin: Record<string, Record<string, string>>) => {
        try {
          // `globalThis` keeps this callback free of DOM lib types (the control plane's
          // tsconfig has no `DOM`), while it still runs in the page where these exist.
          const g = globalThis as unknown as {
            location: { origin: string };
            sessionStorage: {
              setItem(key: string, value: string): void;
              getItem(key: string): string | null;
            };
          };
          const items = byOrigin[g.location.origin];
          if (items === undefined) return;
          for (const [key, value] of Object.entries(items)) {
            // `getItem === null` only: a key the page already set this session is newer
            // than the snapshot and must win.
            if (g.sessionStorage.getItem(key) === null) g.sessionStorage.setItem(key, value);
          }
        } catch {
          // sessionStorage can be blocked on some pages; ignore rather than break the doc.
        }
      }, restorable);
    }
    return context;
  }

  /**
   * Seed IndexedDB databases for one origin using a temporary same-origin page.
   *
   * The bootstrap page is created without the CDP Fetch guard or tab registration, and its
   * navigation is answered locally by Playwright's route fulfilment, so the target site is
   * never actually requested. Records are added with `add` (never `put`), keeping any slot the
   * page already populated.
   */
  async function seedIndexedDb(
    record: SessionRecord,
    originUrl: string,
    databases: unknown[],
  ): Promise<void> {
    record.bootstrapInFlight += 1;
    let page: Page;
    try {
      page = await record.context.newPage();
      record.bootstrapPages.add(page);
    } finally {
      record.bootstrapInFlight -= 1;
    }
    try {
      await page.route('**/*', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><body></body></html>',
        }),
      );
      await page.goto(`${originUrl}/__secondloop_idb_bootstrap__`, {
        waitUntil: 'domcontentloaded',
        timeout: 10_000,
      });
      await page.evaluate(async (dbs: unknown[]) => {
        const idb = (globalThis as unknown as { indexedDB: any }).indexedDB;
        if (idb === undefined) return;
        const decode = (encoded: any): any => {
          if (encoded === null || typeof encoded !== 'object') return undefined;
          if ('v' in encoded) {
            const v = encoded.v;
            if (v === 'undefined') return undefined;
            if (v === 'NaN') return Number.NaN;
            if (v === 'Infinity') return Number.POSITIVE_INFINITY;
            if (v === '-Infinity') return Number.NEGATIVE_INFINITY;
            if (v === '-0') return -0;
            if (v === 'null') return null;
            return undefined;
          }
          if (typeof encoded.d === 'string') return new Date(encoded.d);
          if (typeof encoded.n === 'string') {
            try {
              return BigInt(encoded.n);
            } catch {
              return undefined;
            }
          }
          if (encoded.r !== null && typeof encoded.r === 'object') {
            try {
              return new RegExp(String(encoded.r.pattern ?? ''), String(encoded.r.flags ?? ''));
            } catch {
              return undefined;
            }
          }
          if (typeof encoded.b === 'string') {
            try {
              const bin = atob(encoded.b);
              const bytes = new Uint8Array(bin.length);
              for (let index = 0; index < bin.length; index += 1) bytes[index] = bin.charCodeAt(index);
              return bytes.buffer;
            } catch {
              return undefined;
            }
          }
          return undefined;
        };
        for (const rawDb of dbs as any[]) {
          if (
            rawDb === null ||
            typeof rawDb !== 'object' ||
            typeof rawDb.name !== 'string' ||
            rawDb.name === ''
          ) {
            continue;
          }
          const version = typeof rawDb.version === 'number' && rawDb.version > 0 ? rawDb.version : 1;
          const stores: any[] = Array.isArray(rawDb.stores) ? rawDb.stores : [];
          const openRequest = idb.open(rawDb.name, version);
          openRequest.onupgradeneeded = () => {
            const db = openRequest.result;
            for (const store of stores) {
              if (typeof store?.name !== 'string' || db.objectStoreNames.contains(store.name)) continue;
              const options: Record<string, unknown> = { autoIncrement: store.autoIncrement === true };
              if (store.keyPathArray !== undefined) options['keyPath'] = store.keyPathArray;
              else if (store.keyPath !== undefined) options['keyPath'] = store.keyPath;
              const objectStore = db.createObjectStore(store.name, options);
              for (const index of Array.isArray(store.indexes) ? store.indexes : []) {
                if (typeof index?.name !== 'string' || objectStore.indexNames.contains(index.name)) continue;
                try {
                  objectStore.createIndex(index.name, index.keyPathArray ?? index.keyPath, {
                    unique: index.unique === true,
                    multiEntry: index.multiEntry === true,
                  });
                } catch {
                  // skip an index that cannot be recreated
                }
              }
            }
          };
          const db = await new Promise<any>((resolve) => {
            openRequest.onsuccess = () => resolve(openRequest.result);
            openRequest.onerror = () => resolve(null);
          });
          if (db === null) continue;
          try {
            const storeNames = [...db.objectStoreNames];
            if (storeNames.length === 0) continue;
            const tx = db.transaction(storeNames, 'readwrite');
            for (const store of stores) {
              if (typeof store?.name !== 'string' || !db.objectStoreNames.contains(store.name)) continue;
              const objectStore = tx.objectStore(store.name);
              const inlineKey = objectStore.keyPath !== null;
              for (const record of Array.isArray(store.records) ? store.records : []) {
                let value = record?.value;
                if (value === undefined && record?.valueEncoded !== undefined) {
                  value = decode(record.valueEncoded);
                }
                if (value === undefined && record?.valueEncoded !== undefined) continue;
                let key = record?.key;
                if (key === undefined && record?.keyEncoded !== undefined) {
                  key = decode(record.keyEncoded);
                }
                await new Promise<void>((resolve) => {
                  try {
                    const request =
                      !inlineKey && key !== undefined
                        ? objectStore.add(value, key)
                        : objectStore.add(value);
                    request.onsuccess = () => resolve();
                    request.onerror = () => resolve();
                  } catch {
                    resolve();
                  }
                });
              }
            }
            await new Promise<void>((resolve) => {
              tx.oncomplete = () => resolve();
              tx.onerror = () => resolve();
              tx.onabort = () => resolve();
            });
          } finally {
            try {
              db.close();
            } catch {
              // ignore
            }
          }
        }
      }, databases);
    } finally {
      record.bootstrapPages.delete(page);
      await page.close().catch(() => undefined);
    }
  }

  async function createSessionInternal(
    params: CreateBrowserSessionParams,
    lease: SlotLease,
    signal?: AbortSignal,
  ): Promise<BrowserSessionHandle> {
    if (options.localLauncher !== undefined) {
      return await createLocalSessionInternal(params, lease, signal);
    }
    const sessionId = randomUUID();
    const now = Date.now();
    // Issue #30: no in-run session lifetime cap. The container lives until the job ends or is
    // aborted (releaseJobSession / releaseSession), not until a wall-clock or idle timer fires.
    const reportedExpiresAtMs = now + Math.max(1, params.maxDurationSec) * 1000;
    const containerName = `secondloop-browser-${sessionId}`;
    const networkName = await ensureNetwork();
    // Per-session CDP token: the forwarder rejects any request without it, so a Skill
    // container that reaches the mapped port still cannot speak CDP. Never leaves this
    // process (never written to the workspace or handed to a Skill).
    const cdpToken = randomBytes(24).toString('base64url');
    // Issue #57 M3a: the only per-container egress state is *coordinates* — the SOCKS5 entry
    // port, the relay host and the relay port. No proxy credential ever enters this container.
    const egress = resolveSessionEgress(params);

    // Issue #57 UX R1 P1-3: resolve once per new session; the workspace setting (via the
    // injected resolver) must win over the deployment default without a process restart.
    const containerBrowserMode = await resolveBrowserRuntimeModeForSession(options.browserMode);
    if (isSignalAborted(signal)) {
      throw new Error('browser session creation aborted');
    }
    const containerId = await options.docker.createContainer(containerName, {
      image: options.image,
      workspaceDir: '/opt/browser-image',
      env: {
        BROWSER_CDP_TOKEN: cdpToken,
        // Issue #57 M2: `headless` / `headful` selects `--headless=new` vs the Xvfb display
        // inside the image; the entrypoint rejects anything else.
        BROWSER_MODE: containerBrowserMode,
        ...(egress.mode === 'relay'
          ? {
              BROWSER_EGRESS_PORT: String(EGRESS_DEFAULT_CONTAINER_PORT),
              BROWSER_EGRESS_HOST: egressRelayHost,
              BROWSER_EGRESS_RELAY_PORT: String(egress.relayPort),
            }
          : {}),
      },
      user: options.containerUser ?? '10001',
      // Matches the control-plane default (config.ts): 1 GiB OOM-killed the renderer on a
      // heavy headful flow (douyin home -> profile -> video detail), surfacing as
      // `Target crashed`. Keep this fallback in sync with the config default.
      memoryMb: options.memoryMb ?? 2048,
      cpus: options.cpus ?? 1,
      // Matches the control-plane default (config.ts): headful Chrome 159 needs ~185 tasks
      // at idle and ~280 with loaded pages, so 256 starved renderer forks (Issue #57
      // regression: `Target crashed`). Keep this fallback in sync with the config default.
      pidsLimit: options.pidsLimit ?? 1024,
      mounts: [],
      ...(networkName === undefined ? {} : { network: networkName }),
      shmSizeMb: options.shmSizeMb ?? 512,
      exposedPorts: ['9223/tcp'],
      // The browser's CDP is reachable only from host loopback; a Skill container cannot
      // route to 127.0.0.1 on the host, so it cannot speak CDP directly.
      portBindings: { '9223/tcp': { hostIp: '127.0.0.1' } },
      // Native Linux Docker has no built-in `host.docker.internal`; `host-gateway` maps it to
      // the daemon's bridge gateway. Docker Desktop / OrbStack already resolve the name, so the
      // entry is harmless there and a direct-mode container keeps an untouched hosts file.
      ...(egress.mode === 'relay' && egressRelayHost === EGRESS_DEFAULT_RELAY_HOST
        ? { extraHosts: [EGRESS_HOST_GATEWAY_ENTRY] }
        : {}),
      labels: {
        'secondloop.role': 'browser-session',
        'secondloop.session': sessionId,
      },
    });

    let browser: Browser | undefined;
    /** Drops the relay registration if the session never reached `sessions.set`. */
    let pendingEgressUnregister: (() => void) | undefined;
    try {
      await options.docker.startContainer(containerId);
      const runtime = await waitForRuntime(containerId);
      const hostPort = runtime;
      const wsUrl = await waitForCdp(hostPort, cdpToken, Date.now() + cdpReadyTimeoutMs);
      // Issue #57 R4 P1-11: a relay session must prove the image started the in-container
      // SOCKS5 entry before any page navigation; otherwise an old image silently dials direct.
      if (egress.mode === 'relay') {
        await verifyContainerEgressStatus(hostPort, cdpToken);
      }
      try {
        browser = await connectOverCDP(wsUrl);
      } catch (error) {
        // Playwright echoes the endpoint URL on a connection failure, and that URL carries
        // the per-session CDP token. Strip it before the message can reach a log.
        const detail = (error instanceof Error ? error.message : String(error)).replaceAll(
          cdpToken,
          '[redacted]',
        );
        throw new Error(`browser CDP connection failed: ${detail}`);
      }

      const deviceProfile = resolveSessionDeviceProfile(options.deviceProfile, params.deviceProfile);
      const viewport = params.viewport ?? DEFAULT_VIEWPORT;
      // An explicit profile's state is filtered to its allowedDomains scope before it ever
      // reaches a context; a public-open profile keeps its own state untouched.
      const scopedInitialState =
        params.initialState === undefined
          ? undefined
          : params.allowedDomains.length > 0
            ? filterBrowserStateForScope(params.initialState, {
                allowedDomains: params.allowedDomains,
              })
            : params.initialState;
      const context = await buildContext(browser, viewport, scopedInitialState, params.allowedDomains, deviceProfile);
      const page = await context.newPage();
      const handle: BrowserSessionHandle = {
        sessionId,
        providerKind: 'selfhost_playwright',
        workspaceId: params.workspaceId,
        ownerActorId: params.ownerActorId,
        ...(params.profileId === undefined ? {} : { profileId: params.profileId }),
        mode: params.mode,
        status: 'active',
        allowedDomains: params.allowedDomains,
        viewport,
        providerSessionRef: containerId,
        createdAt: iso(now),
        expiresAt: iso(reportedExpiresAtMs),
      };
      const record: SessionRecord = {
        handle,
        containerId,
        hostPort,
        cdpToken,
        browser,
        context,
        page,
        pages: new Map([['t1', page]]),
        activeTabId: 't1',
        tabCounter: 1,
        createdAtMs: now,
        lastActivityMs: now,
        closing: false,
        sessionGeneration: 0,
        teardownPromise: null,
        transitionGeneration: 0,
        ...(params.runContext === undefined ? {} : { runContext: params.runContext }),
        ...(params.initialUrl === undefined ? {} : { initialUrl: params.initialUrl }),
        ...(params.trustCookieDomains === undefined || params.trustCookieDomains.length === 0
          ? {}
          : { trustCookieDomains: [...params.trustCookieDomains] }),
        ...(deviceProfile === undefined ? {} : { deviceProfile }),
        egress,
        relayPorts: new Set<number>(),
        relayPromises: new Map<number, Promise<void>>(),
        bootstrapPages: new WeakSet<Page>(),
        bootstrapInFlight: 0,
      };
      await installRouteGuard(record);
      // Re-check immediately before registering (Issue #158 P1-3): an abort during container
      // start/CDP/context setup must tear down the still-unregistered container and free the
      // slot instead of leaving an orphan the gateway's session map cannot see.
      if (isSignalAborted(signal)) {
        throw new Error('browser session creation aborted');
      }
      sessions.set(sessionId, record);
      attachLease(sessionId, lease);
      // Before the first navigation: Chromium already has its `--proxy-server`, so the token has
      // to be authorised before any page can issue a request through the relay.
      await registerEgressRelay(record, params);
      pendingEgressUnregister = record.egressUnregister;

      if (params.initialUrl !== undefined && params.initialUrl !== '') {
        await navigate(record, params.initialUrl);
      }
      await persistInsert(handle, params.runContext);
      return handle;
    } catch (error) {
      try {
        pendingEgressUnregister?.();
      } catch {
        // a failed creation must not fail on teardown
      }
      if (browser !== undefined) await browser.close().catch(() => undefined);
      await options.docker.removeContainer(containerId).catch(() => undefined);
      sessions.delete(sessionId);
      releaseSessionLease(sessionId);
      throw error;
    }

    async function waitForRuntime(id: string): Promise<number> {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const info = await options.docker.inspectRuntime(id).catch(() => null);
        const binding = info?.ports['9223/tcp']?.[0];
        if (binding !== undefined && binding.hostPort > 0) return binding.hostPort;
        await sleep(30);
      }
      throw new Error('browser container did not publish a CDP host port');
    }
  }

  /**
   * Create a session backed by a locally launched (no-Docker) browser via the injected seam.
   *
   * Mirrors the tail of the Docker path — same handle, route guard, encrypted-state-scoped
   * context and persisted row — but the launcher owns the actual browser (a real headed local
   * Chromium/Chrome/Edge) and its isolated user-data directory. Egress relay is skipped (a local
   * browser is direct by definition); the CDP route guard still enforces the allowlist/SSRF policy.
   */
  async function createLocalSessionInternal(
    params: CreateBrowserSessionParams,
    lease: SlotLease,
    signal?: AbortSignal,
    reuse?: {
      sessionId: string;
      generation: number;
      expectedClosedStatus?: boolean;
      /** The reopened generation the caller read from the DB (for the N4 conditional commit). */
      expectedGeneration?: number;
      /** Old recoverable metadata to restore if the candidate disconnects before publication. */
      restoreOnFailure?: { closeReason?: string; lastUrl?: string };
    },
  ): Promise<BrowserSessionHandle> {
    const launcher = options.localLauncher;
    if (launcher === undefined) throw new Error('local browser launcher is not configured');
    const sessionId = reuse?.sessionId ?? randomUUID();
    const sessionGeneration = reuse?.generation ?? 0;
    const now = Date.now();
    const reportedExpiresAtMs = now + Math.max(1, params.maxDurationSec) * 1000;
    const deviceProfile = resolveSessionDeviceProfile(options.deviceProfile, params.deviceProfile);
    const viewport = params.viewport ?? DEFAULT_VIEWPORT;
    const scopedInitialState =
      params.initialState === undefined
        ? undefined
        : params.allowedDomains.length > 0
          ? filterBrowserStateForScope(params.initialState, {
              allowedDomains: params.allowedDomains,
            })
          : params.initialState;
    const egress: SessionEgress = { mode: 'direct', relayPort: 0, tier: 'D' };
    // A local browser cannot enforce a frozen proxy egress: refusing here prevents silently
    // exposing the host's real egress IP (Issue #183 R1 14). Beyond node/pool, a `direct` route
    // that still resolves DNS remotely, or a snapshot that carries unsupported workspace/proxy
    // site rules (mode relay / non-empty rules), is also rejected — pure direct stays usable.
    assertLocalEgressSupported(params.egress);
    // Issue #183 R3 14: also consult the REAL workspace rules callback (same source the container
    // path feeds the relay at L5166). A pure-direct local launch cannot honour per-host proxy/site
    // rules, so any non-empty rule set (or a failed read) must fail closed — never silently connect
    // from the host's own egress IP.
    if (options.egressRelay?.rules !== undefined) {
      let workspaceRules: readonly unknown[] | undefined;
      try {
        workspaceRules = await options.egressRelay.rules(params.workspaceId);
      } catch (error) {
        throw new Error(
          `本机（local）浏览器读取工作区代理规则失败，已按 fail-closed 中止启动：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (workspaceRules !== undefined && workspaceRules.length > 0) {
        const needsRemoteDns = workspaceRules.some(
          (rule) => (rule as { remoteDns?: unknown }).remoteDns === true,
        );
        throw new Error(
          needsRemoteDns
            ? '本机（local）浏览器不支持工作区站点规则的远程 DNS 解析，已拒绝启动：请改用容器模式或移除远程解析规则'
            : '本机（local）浏览器不支持工作区代理/站点出口规则，已拒绝启动：请改用容器模式或清空站点规则',
        );
      }
    }
    if (isSignalAborted(signal)) throw new Error('browser session creation aborted');
    // Issue #183 R3 09: the window controller asks for the operator's real foreground page when
    // every physical page reads hidden (e.g. right after a minimize). The record does not exist
    // yet at launch time, so hand the controller a live resolver over a mutable holder.
    let recordForWindow: SessionRecord | undefined;
    const launched: LocalBrowserLaunchResult = await launcher.launch({
      sessionId,
      workspaceId: params.workspaceId,
      ownerActorId: params.ownerActorId,
      viewport,
      ...(scopedInitialState === undefined ? {} : { initialState: scopedInitialState }),
      allowedDomains: params.allowedDomains,
      ...(deviceProfile === undefined ? {} : { deviceProfile }),
      ...(params.initialUrl === undefined ? {} : { initialUrl: params.initialUrl }),
      getActivePage: () => recordForWindow?.lastForegroundPage ?? recordForWindow?.page,
      onActivePageChange: (activePage) => {
        if (recordForWindow !== undefined) recordForWindow.lastForegroundPage = activePage;
      },
    });
    const { browser, context, page } = launched;
    // Issue #183 R3 01: attach object-level disconnect listeners IMMEDIATELY after launch, BEFORE
    // any critical await. A disconnect during navigation / ensureMinimized / the DB commit would
    // otherwise be missed (the old listener was only attached after publication), leaving a zombie
    // candidate holding a slot. Until `publishedSession` is set we only mark the candidate aborted
    // and check that flag after every await; from publication on we route to the single teardown.
    let candidateDisconnected = false;
    let publishedSession = false;
    let candidateRecord: SessionRecord | undefined;
    const candidateGone = (): void => {
      if (!publishedSession) {
        candidateDisconnected = true;
        return;
      }
      // Issue #183 R4-01: only tear down the record THIS closure owns. A late `disconnected`/
      // `close` from an OLD browser/context after the id was reopened must never reach the new
      // generation's record (`sessions.get(sessionId)` now points at the new one).
      if (candidateRecord === undefined || sessions.get(sessionId) !== candidateRecord) return;
      void handleUnexpectedSessionClose(sessionId, 'browser_disconnected');
    };
    browser.on('disconnected', candidateGone);
    context.on('close', candidateGone);
    const assertCandidateAlive = (): void => {
      if (candidateDisconnected) {
        throw new Error('browser disconnected before local session creation committed');
      }
    };
    try {
      const handle: BrowserSessionHandle = {
        sessionId,
        providerKind: 'selfhost_playwright',
        workspaceId: params.workspaceId,
        ownerActorId: params.ownerActorId,
        ...(params.profileId === undefined ? {} : { profileId: params.profileId }),
        mode: params.mode,
        status: 'active',
        allowedDomains: params.allowedDomains,
        viewport,
        providerSessionRef: launched.providerSessionRef,
        createdAt: iso(now),
        expiresAt: iso(reportedExpiresAtMs),
      };
      const record: SessionRecord = {
        handle,
        containerId: launched.providerSessionRef,
        hostPort: 0,
        cdpToken: '',
        browser,
        context,
        page,
        pages: new Map<string, Page>(),
        activeTabId: '',
        tabCounter: 0,
        createdAtMs: now,
        lastActivityMs: now,
        closing: false,
        sessionGeneration,
        teardownPromise: null,
        transitionGeneration: 0,
        localCleanup: launched.cleanup,
        ...(launched.window === undefined ? {} : { windowController: launched.window }),
        ...(params.runContext === undefined ? {} : { runContext: params.runContext }),
        ...(params.initialUrl === undefined ? {} : { initialUrl: params.initialUrl }),
        ...(params.trustCookieDomains === undefined || params.trustCookieDomains.length === 0
          ? {}
          : { trustCookieDomains: [...params.trustCookieDomains] }),
        ...(deviceProfile === undefined ? {} : { deviceProfile }),
        egress,
        relayPorts: new Set<number>(),
        relayPromises: new Map<number, Promise<void>>(),
        bootstrapPages: new WeakSet<Page>(),
        bootstrapInFlight: 0,
        ...(launched.ensureMinimized === undefined
          ? {}
          : { localEnsureMinimized: launched.ensureMinimized }),
      };
      // Issue #183 R3 09: expose the record to the launcher's getActivePage/onActivePageChange
      // resolvers wired above.
      recordForWindow = record;
      // Issue #183 R4-01: bind the candidate listeners to THIS record and remember how to detach
      // them on teardown, so a late old-instance event cannot tear down a reopened new instance.
      candidateRecord = record;
      record.detachGoneListeners = () => {
        try {
          browser.off('disconnected', candidateGone);
        } catch {
          // already detached / emitter gone
        }
        try {
          context.off('close', candidateGone);
        } catch {
          // already detached / emitter gone
        }
      };
      // Seed the stall detector's window state from the real controller (local windows launch
      // minimized), so a viewer never false-positives as stalled on a hidden window.
      if (launched.window !== undefined) {
        const initialWindow = await launched.window.getWindowState().catch(() => undefined);
        if (initialWindow !== undefined) record.stallWindowState = initialWindow.state;
      }
      assertCandidateAlive();
      // Register the initial page through the normal tab lifecycle so it carries the same
      // close-resync handler as later tabs (Issue #183 护栏 2 — an OS close of the only tab was
      // previously unhandled).
      record.activeTabId = registerPage(record, page);
      await installRouteGuard(record);
      if (isSignalAborted(signal)) throw new Error('browser session creation aborted');
      assertCandidateAlive();
      // `launchPersistentContext` ignores `storageState`, so restore cookies/localStorage/
      // sessionStorage/IndexedDB into the persistent context before the first navigation
      // (Issue #183 R1 03). Never recreates or closes the headed context.
      if (scopedInitialState !== undefined) {
        await applyStateToContext(record, scopedInitialState);
      }
      assertCandidateAlive();
      if (params.initialUrl !== undefined && params.initialUrl !== '') {
        await navigate(record, params.initialUrl);
      }
      assertCandidateAlive();
      // Issue #183 R2 12: confirm the OS actually minimized the launched window at the first
      // post-navigation checkpoint (some platforms ignore the launch minimize request).
      await confirmLocalWindowMinimized(record);
      assertCandidateAlive();
      // --- Commit point (Issue #183 R2 02 / R3 01): nothing above published this session, its
      // lease or its generation. Commit the DB row FIRST, then expose the live session. A
      // disconnect at ANY point before publication (including inside these DB awaits) is captured
      // by the early listeners and rolled back here, so a dead candidate never holds a slot or
      // leaves a half-committed row. ---
      if (reuse === undefined) {
        await persistInsert(handle, params.runContext);
        // Mark this row as a local session so the window routes' reopen path only accepts local
        // rows, and seed the reopen generation.
        await persistCheckpointMeta(sessionId, { runtime: 'local', reopenGeneration: sessionGeneration });
        if (candidateDisconnected) {
          // The candidate died during the commit: the row is invalid, delete it and abort.
          await deleteSessionRow(sessionId);
          throw new Error('browser disconnected before local session creation committed');
        }
      } else {
        const expectedGeneration = reuse.expectedGeneration ?? Math.max(0, sessionGeneration - 1);
        const updated = await persistReopenRow(
          sessionId,
          sessionGeneration,
          expectedGeneration,
          params.workspaceId,
          params.ownerActorId,
        );
        if (!updated) {
          throw new Error('reopen failed: session row is no longer closed/recoverable');
        }
        if (candidateDisconnected) {
          // R3 01: restore the old closed row + generation/lastUrl so the reopen stays retryable.
          await restoreClosedAfterReopenFailure(
            sessionId,
            expectedGeneration,
            reuse.restoreOnFailure?.closeReason,
            reuse.restoreOnFailure?.lastUrl,
          );
          throw new Error('browser disconnected before local session creation committed');
        }
      }
      // Publish: the session is now genuinely live. Only from here can callers observe it.
      // Setting `publishedSession` first makes a racing disconnect route to the single teardown
      // path (Issue #183 R2 07) rather than the pre-commit abort flag.
      publishedSession = true;
      sessions.set(sessionId, record);
      attachLease(sessionId, lease);
      sessionGenerations.set(sessionId, sessionGeneration);
      return handle;
    } catch (error) {
      // A failure before the commit never exposed the record; if it was already published (a
      // post-commit await threw) tear it down via the single teardown path instead of ad-hoc
      // cleanup, so listeners/slot/snapshot accounting stays single-owner (Issue #183 R2 02/07).
      const published = sessions.get(sessionId);
      if (published !== undefined) {
        await requestTeardown(published, 'creation_failed', false).catch(() => undefined);
      } else {
        await launched.cleanup().catch(() => undefined);
        releaseSessionLease(sessionId);
        releaseLease(lease);
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Screenshot capture (JPEG q55–60, max edge ≤ 1280)
  // ---------------------------------------------------------------------------

  /** Publish a pointer highlight just before a click lands (Issue #26). */
  async function emitPointerEvent(
    record: SessionRecord,
    tool: BrowserPointerPayload['tool'],
    nx: number,
    ny: number,
    viewport: { width: number; height: number },
  ): Promise<void> {
    const listener = options.onPointerEvent;
    if (listener === undefined) return;
    const payload: BrowserPointerPayload = {
      browserSessionId: record.handle.sessionId,
      tool,
      nx: Math.min(1, Math.max(0, Number.isFinite(nx) ? nx : 0)),
      ny: Math.min(1, Math.max(0, Number.isFinite(ny) ? ny : 0)),
      vw: viewport.width,
      vh: viewport.height,
    };
    try {
      await listener(payload, record.runContext);
    } catch {
      // A highlight is observability only; it must never break the click.
    }
  }

  /**
   * Read the refs currently left in the DOM for the most recent snapshot generation.
   *
   * Never mints a generation: refs are read from `data-sl-ref` attributes carrying the
   * generation prefix, including accessible iframe documents with their frame offset added
   * back into top-page coordinates.
   */
  async function collectLiveSnapshotRefs(
    record: SessionRecord,
    generation: string,
  ): Promise<LiveSomElement[]> {
    const collected = new Map<string, LiveSomElement>();
    const append = (list: LiveSomElement[]): void => {
      for (const element of list) {
        if (!collected.has(element.ref)) collected.set(element.ref, element);
      }
    };
    try {
      const main = await record.page.evaluate(collectLiveSomElementsInPage, { generation });
      append(Array.isArray(main) ? main : []);
    } catch {
      // A page mid-navigation simply yields no refs.
    }
    const frames = new Set<Frame>();
    if (record.snapshotFrameByRef !== undefined) {
      for (const frame of record.snapshotFrameByRef.values()) frames.add(frame);
    }
    for (const frame of frames) {
      if (frame.isDetached()) continue;
      let list: LiveSomElement[] = [];
      try {
        const result = await frame.evaluate(collectLiveSomElementsInPage, { generation });
        if (Array.isArray(result)) list = result;
      } catch {
        list = [];
      }
      if (list.length === 0) continue;
      const offset = await frameOffset(frame);
      if (offset === null) continue;
      for (const element of list) {
        element.rect = offsetRect(element.rect, offset);
        element.inViewport = isInViewport(element.rect, record.handle.viewport);
      }
      append(list);
    }
    return [...collected.values()];
  }

  /** Keep SoM labels in the same order as the snapshot's ref list. */
  function orderLiveRefs(record: SessionRecord, refs: LiveSomElement[]): LiveSomElement[] {
    const order = record.snapshotRefOrder ?? [];
    if (order.length === 0) return refs;
    const indexOf = new Map(order.map((ref, index) => [ref, index]));
    return refs
      .map((element, index) => ({ element, index }))
      .sort((a, b) => {
        const ai = indexOf.get(a.element.ref);
        const bi = indexOf.get(b.element.ref);
        if (ai !== undefined && bi !== undefined) return ai - bi;
        if (ai !== undefined) return -1;
        if (bi !== undefined) return 1;
        return a.index - b.index;
      })
      .map((entry) => entry.element);
  }

  async function captureScreenshot(
    record: SessionRecord,
    screenshotOptions: BrowserScreenshotOptions = {},
  ): Promise<BrowserScreenshotResult> {
    const page = record.page;
    const viewport = record.handle.viewport;
    if (screenshotOptions.annotate === true && record.snapshotGeneration === undefined) {
      throw new Error('尚未获取页面快照，请先调用 browser_snapshot 获取元素引用后再使用 annotate 截图。');
    }
    const url = page.url();
    const title = await page.title().catch(() => '');
    const scroll = await page
      .evaluate(() => {
        const g = globalThis as unknown as { scrollX?: number; scrollY?: number };
        return { x: Number(g.scrollX ?? 0), y: Number(g.scrollY ?? 0) };
      })
      .catch(() => ({ x: 0, y: 0 }));

    const maxEdge = 1280;
    const fullPage = screenshotOptions.fullPage === true;
    let base64 = '';
    let captured = false;
    let transform: ScreenshotTransform = {
      scale: 1,
      scroll,
      fullPage,
      viewport: { width: viewport.width, height: viewport.height },
    };
    try {
      const client = await record.context.newCDPSession(page);
      try {
        const metrics = (await client.send('Page.getLayoutMetrics')) as unknown as {
          cssContentSize?: { width?: number; height?: number };
          contentSize?: { width?: number; height?: number };
        };
        const content = metrics.cssContentSize ?? metrics.contentSize ?? {
          width: viewport.width,
          height: viewport.height,
        };
        let width = fullPage ? Math.ceil(Number(content.width) || viewport.width) : viewport.width;
        let height = fullPage
          ? Math.ceil(Number(content.height) || viewport.height)
          : viewport.height;
        let x = 0;
        let y = 0;
        if (screenshotOptions.clip !== undefined) {
          x = screenshotOptions.clip.x;
          y = screenshotOptions.clip.y;
          width = screenshotOptions.clip.width;
          height = screenshotOptions.clip.height;
        } else if (!fullPage) {
          // Issue #26 P1-2: a scale-only *viewport* capture still sends a CDP clip, and CDP's
          // clip origin is document-relative — anchor it at the current scroll so the capture
          // shows what the user sees. `transform.clip` is NOT recorded for this case, so
          // `viewportRectToScreenshotPx` uses the scroll origin and adds no scroll offset.
          x = scroll.x;
          y = scroll.y;
        }
        let scale = Math.min(1, maxEdge / Math.max(width, height, 1));
        if (
          typeof screenshotOptions.scale === 'number' &&
          screenshotOptions.scale > 0 &&
          screenshotOptions.scale < 1
        ) {
          scale = Math.min(scale, screenshotOptions.scale);
        }
        // A masked capture must never go through CDP: `Page.captureScreenshot` has no mask
        // support, so it would leak the sensitive cells. Fall through to the Playwright path
        // below, which applies `mask`. Every masked capture therefore fails safe to Playwright.
        if (
          screenshotOptions.mask === undefined &&
          (fullPage || screenshotOptions.clip !== undefined || screenshotOptions.scale !== undefined)
        ) {
          const shot = (await client.send('Page.captureScreenshot', {
            format: 'jpeg',
            quality: 58,
            clip: { x, y, width, height, scale },
            captureBeyondViewport: fullPage,
          })) as { data?: string };
          if (typeof shot.data === 'string' && shot.data !== '') {
            base64 = shot.data;
            captured = true;
            transform = {
              scale,
              scroll,
              fullPage,
              // Only an explicit user clip may pin the transform origin to the clip (otherwise
              // the viewport/full-page scroll origin applies). Setting it for a scale-only
              // viewport capture shifted every SoM box by `scroll * scale` (#26 P1-2).
              ...(screenshotOptions.clip !== undefined
                ? { clip: { x, y, width, height } }
                : {}),
              viewport: { width: viewport.width, height: viewport.height },
            };
          }
        }
      } finally {
        await client.detach().catch(() => undefined);
      }
    } catch {
      // Fall back to Playwright's own screenshot below.
    }
    if (!captured) {
      // Playwright is the only path that can mask elements (Issue #52 P1-6b): a masked CDP
      // capture is skipped above, so a sensitive-page frame lands here with `mask` applied.
      const maskLocators =
        screenshotOptions.mask !== undefined && screenshotOptions.mask.length > 0
          ? screenshotOptions.mask.map((selector) => page.locator(selector))
          : undefined;
      const buffer = await page
        .screenshot({
          type: 'jpeg',
          quality: 58,
          ...(fullPage ? { fullPage: true } : {}),
          ...(maskLocators === undefined ? {} : { mask: maskLocators }),
        })
        .catch(() => null);
      if (buffer === null) throw new Error('无法截取页面截图');
      base64 = Buffer.from(buffer).toString('base64');
    }
    let som: BrowserScreenshotSom | undefined;
    if (screenshotOptions.annotate === true) {
      const generation = record.snapshotGeneration;
      if (generation === undefined) {
        throw new Error('尚未获取页面快照，请先调用 browser_snapshot 获取元素引用后再使用 annotate 截图。');
      }
      const live = orderLiveRefs(record, await collectLiveSnapshotRefs(record, generation));
      const annotated = await annotateScreenshotWithSom(base64, live, { transform });
      base64 = annotated.base64;
      som = {
        snapshotId: generation,
        labels: annotated.labels.map((placement) => ({
          label: placement.label,
          ref: placement.ref,
        })),
      };
      // P2-2: persist the `[eN]` → ref map for this generation so a ref echoed back as a
      // label resolves in locateTarget. buildSnapshot clears it when a new generation is minted.
      record.snapshotSomLabels = new Map(
        annotated.labels.map((placement) => [placement.label, placement.ref] as const),
      );
    }
    const metadata: BrowserScreenshotMetadata & { som?: BrowserScreenshotSom } = {
      url,
      title,
      viewport: { ...viewport },
      scroll,
      fullPage,
      mimeType: BROWSER_SCREENSHOT_MIME,
      ...(som === undefined ? {} : { som }),
    };
    return { metadata, base64 };
  }

  /**
   * Offset from an iframe's document viewport to the top-page viewport (Issue #26).
   *
   * Walks up the frame chain summing each owning iframe's `getBoundingClientRect()` (relative
   * to its parent frame's viewport) through the live frame element. Returns null when any
   * owning frame element cannot be reached (detached/sandboxed), so the caller marks the
   * frame's elements non-clickable instead of inventing a coordinate.
   */
  async function frameOffset(frame: Frame): Promise<Offset | null> {
    const rects: Offset[] = [];
    let current: Frame | null = frame;
    const main = frame.page().mainFrame();
    while (current !== null && current !== main) {
      const handle = await current.frameElement().catch(() => null);
      if (handle === null) return null;
      const rect = await handle
        .evaluate((element: any) => {
          const box = element.getBoundingClientRect();
          return { x: box.left, y: box.top };
        })
        .catch(() => null);
      await handle.dispose().catch(() => undefined);
      if (rect === null || rect === undefined) return null;
      rects.push(rect as Offset);
      current = current.parentFrame();
    }
    return accumulateFrameOffsets(rects);
  }

  /**
   * Resolve a click/fill/describe target to a Playwright locator, rejecting a ref minted by an
   * older snapshot generation immediately (Issue #26) and routing iframe refs to the live
   * `Frame` recorded at collection time.
   */
  function locateTarget(
    record: SessionRecord,
    target: { ref?: string; selector?: string },
  ): { locator: Locator; frame: Frame | null } {
    if (target.selector !== undefined && target.selector !== '') {
      return { locator: record.page.locator(target.selector).first(), frame: null };
    }
    if (target.ref !== undefined && target.ref !== '') {
      // Issue #26 P2-2: the model may echo an SoM `[eN]` label as the ref. Resolve it through
      // the label map persisted for the current generation before the staleness/iframe checks.
      const ref = resolveSomLabel(record.snapshotSomLabels, target.ref) ?? target.ref;
      if (record.snapshotUnclickableRefs?.has(ref) === true) {
        throw new Error(
          '该元素位于无法访问的 iframe 中（坐标不可得），仅可读，无法点击；请重新获取页面快照或改用主页面上的可交互元素。',
        );
      }
      if (isRefStale(ref, record.snapshotGeneration)) {
        throw new Error('ref 过期，请重新获取页面快照（快照世代已更新）');
      }
      const frame = record.snapshotFrameByRef?.get(ref) ?? null;
      const base = frame !== null ? frame : record.page;
      return {
        locator: base.locator(`[data-sl-ref=${JSON.stringify(ref)}]`).first(),
        frame,
      };
    }
    throw new Error('an element ref or CSS selector is required');
  }

  /**
   * 1–2s actionability preflight (Issue #26): bounded count, scroll into view, then a
   * same-document `elementFromPoint` hit test at the target centre. A missing element fails
   * with "未找到" instead of waiting 10s; a covered element fails with a Chinese diagnosis of
   * what covers it. `pointer-events:none` decorations never hit-test, so they cannot be
   * reported as occluders.
   */
  async function preflightAction(locator: Locator): Promise<void> {
    const count = await Promise.race([
      locator.count().catch(() => 0),
      sleep(1_000).then(() => -1),
    ]);
    if (count === 0) throw new Error('未找到目标元素（可能已过期，请重新获取页面快照）');
    await locator.scrollIntoViewIfNeeded({ timeout: 1_000 }).catch(() => undefined);
    const diag = (await locator
      .evaluate(
        (element: any) => {
          const box = element.getBoundingClientRect();
          if (box.width <= 0 || box.height <= 0) return { kind: 'zero' };
          const doc = element.ownerDocument;
          const view = doc?.defaultView ?? null;
          const cx = box.left + box.width / 2;
          const cy = box.top + box.height / 2;
          if (
            view !== null &&
            (cx < 0 || cy < 0 || cx > view.innerWidth || cy > view.innerHeight)
          ) {
            return { kind: 'offscreen' };
          }
          // Pierce nested open shadow roots: elementFromPoint retargets an inner node to its
          // shadow host, so drill into each shadowRoot until the deepest real hit (#26 P1-6a).
          const pierce = (start: any): any => {
            let hit = start;
            let guard = 0;
            while (
              hit !== null &&
              hit !== undefined &&
              hit.shadowRoot !== null &&
              hit.shadowRoot !== undefined &&
              guard < 20
            ) {
              const inner = hit.shadowRoot.elementFromPoint
                ? hit.shadowRoot.elementFromPoint(cx, cy)
                : null;
              if (inner === null || inner === undefined || inner === hit) break;
              hit = inner;
              guard += 1;
            }
            return hit;
          };
          const top = pierce(doc?.elementFromPoint ? doc.elementFromPoint(cx, cy) : null);
          if (top === null || top === undefined) return { kind: 'none' };
          // Composed-tree ancestor walk: a shadow root's host and a slot's assigned node are
          // transparent boundaries, so a hit that is the target / descendant / ancestor across
          // shadow+slot projection is the target, not an obscurer (#26 P1-6a).
          const composedParent = (node: any): any => {
            if (node === null || node === undefined) return null;
            if (node.assignedSlot) return node.assignedSlot;
            const parent = node.parentNode;
            if (parent === null || parent === undefined) return null;
            if (parent.nodeType === 11 && parent.host) return parent.host;
            return parent;
          };
          const composedContains = (ancestor: any, node: any): boolean => {
            let current = node;
            let guard = 0;
            while (current !== null && current !== undefined && guard < 200) {
              if (current === ancestor) return true;
              current = composedParent(current);
              guard += 1;
            }
            return false;
          };
          if (composedContains(element, top) || composedContains(top, element)) {
            return { kind: 'ok' };
          }
          const style = view !== null ? view.getComputedStyle(top) : null;
          if (style !== null && style !== undefined && style.pointerEvents === 'none') {
            return { kind: 'ok' };
          }
          const role =
            (top.getAttribute('role') ?? '') !== ''
              ? top.getAttribute('role')
              : String(top.tagName ?? '').toLowerCase();
          const label = String(
            top.getAttribute('aria-label') ||
              top.getAttribute('title') ||
              top.innerText ||
              '',
          )
            .trim()
            .slice(0, 30);
          return { kind: 'obscured', role, label };
        },
        undefined,
        { timeout: 1_500 },
      )
      .catch(() => ({ kind: 'unknown' }))) as {
      kind: string;
      role?: string;
      label?: string;
    };
    if (diag.kind === 'zero' || diag.kind === 'offscreen' || diag.kind === 'none') {
      throw new Error('未找到目标元素（可能已过期，请重新获取页面快照）');
    }
    if (diag.kind === 'obscured') {
      const label =
        diag.label !== undefined && diag.label !== ''
          ? `${diag.role ?? '元素'}「${diag.label}」`
          : (diag.role ?? '元素');
      throw new Error(`该元素被 ${label} 遮挡，请先关闭上层弹窗或请求人工登录`);
    }
  }

  /** Translate a Playwright action error into a bounded, fixed Chinese diagnosis (Issue #26 P1-3). */
  function actionError(error: unknown, verb: string): Error {
    const raw = error instanceof Error ? error.message : String(error);
    if (
      /timeout|intercept|not visible|not stable|outside of the viewport|failed to scroll|element is not|detached/i.test(
        raw,
      )
    ) {
      // Map the failure category to a fixed sentence. Never echo the raw Playwright message:
      // it can carry the `[data-sl-ref=…]` selector, CSS classes or an English stack.
      let reason = '目标元素当前不可交互';
      if (/intercept|obscur/i.test(raw)) reason = '目标元素被上层弹窗或遮罩遮挡';
      else if (/detached|not attached/i.test(raw)) reason = '目标元素已从页面移除';
      else if (/not visible|hidden/i.test(raw)) reason = '目标元素当前不可见';
      else if (/outside of the viewport|failed to scroll/i.test(raw)) reason = '目标元素不在可视区域';
      else if (/timeout/i.test(raw)) reason = '操作等待超时';
      return new Error(`${verb}未完成：${reason}，请重新获取页面快照或先关闭上层弹窗后再试。`);
    }
    return error instanceof Error ? error : new Error(raw);
  }

  // ---------------------------------------------------------------------------
  // Snapshot
  // ---------------------------------------------------------------------------

  async function buildSnapshot(
    record: SessionRecord,
    snapshotOptions?: { includeScreenshot?: boolean; mode?: 'text' | 'structured' },
  ): Promise<SelfhostBrowserSnapshot> {
    touch(record);
    const page = record.page;
    // Capture the prior snapshot state *before* this build overwrites `record` below.
    const previousGeneration = record.snapshotGeneration;
    const previousFingerprint = record.snapshotFingerprint;
    const previousSomLabels = record.snapshotSomLabels;
    const generation = createSnapshotGeneration();
    const mainOptions: CollectSnapshotOptions = {
      mode: snapshotOptions?.mode ?? 'text',
      cap: snapshotElementCap,
      refPrefix: `${generation}:`,
    };
    const main = await page.evaluate<CollectSnapshotResult, CollectSnapshotOptions>(
      collectSnapshotInPage,
      mainOptions,
    );

    const elements: RawSnapshotElement[] = [...main.elements];
    let elementsTruncated = main.truncated;
    const snapshotFrameByRef = new Map<string, Frame>();
    const snapshotUnclickableRefs = new Set<string>();

    // Visible iframe content, depth ≤ 2, cross-origin included via Playwright frames. Elements
    // inside accessible frames reuse the same collector with a frame-scoped ref prefix and a
    // rect shifted into top-page coordinates by the accumulated frame-element offset.
    const frames: BrowserSnapshotFrame[] = [];
    // Issue #111 P0-1: the public `frames` shape stays unchanged, while the auth-wall detector
    // receives its own signals carrying each iframe's measured geometry (visibility + viewport
    // intersection) so the snapshot path applies the same 60×30 / 120×60 gate as the recheck.
    const authWallFrameSignals: AuthWallFrameSignal[] = [];
    const frameCandidates = page
      .frames()
      .filter((frame) => frame !== page.mainFrame())
      .map((frame) => {
        let depth = 0;
        let parent = frame.parentFrame();
        while (parent !== null) {
          depth += 1;
          parent = parent.parentFrame();
        }
        return { frame, depth };
      })
      .filter((entry) => entry.depth <= 2)
      .sort((a, b) => a.depth - b.depth);
    let frameIndex = 0;
    for (const { frame } of frameCandidates) {
      if (frameIndex >= 4) break;
      const currentIndex = frameIndex;
      frameIndex += 1;
      const remaining = Math.max(0, snapshotElementCap - elements.length);
      let collected: CollectSnapshotResult | null = null;
      try {
        collected = await frame.evaluate<CollectSnapshotResult, CollectSnapshotOptions>(
          collectSnapshotInPage,
          {
            mode: 'text',
            cap: remaining,
            refPrefix: `${generation}:f${currentIndex}:`,
          },
        );
      } catch {
        collected = null;
      }
      let text = collected?.bodyText ?? '';
      if (text.trim() === '') {
        try {
          text = await frame.evaluate(() =>
            String(
              (globalThis as unknown as { document?: { body?: { innerText?: string } } }).document
                ?.body?.innerText ?? '',
            ).slice(0, 2000),
          );
        } catch {
          text = '';
        }
      }
      if (text.trim() !== '') {
        const title = await frame.title().catch(() => '');
        frames.push({ path: frame.url(), url: frame.url(), title, text: text.slice(0, 2000) });
        const geom = await measureFrameElementGeom(frame);
        authWallFrameSignals.push({
          url: frame.url(),
          title,
          text: text.slice(0, 2000),
          ...(geom === undefined ? {} : { geom }),
        });
      }
      if (collected !== null) {
        elementsTruncated = elementsTruncated || collected.truncated;
      }
      if (collected !== null && collected.elements.length > 0 && remaining > 0) {
        const offset = await frameOffset(frame);
        const framePath = `f${currentIndex}:${frame.url()}`;
        for (const element of collected.elements) {
          if (offset !== null) {
            element.rect = offsetRect(element.rect as SnapshotRect, offset);
            element.inViewport = isInViewport(element.rect, record.handle.viewport);
            snapshotFrameByRef.set(element.ref, frame);
          } else {
            // Issue #26 P1-4: no reachable iframe offset means there is no valid top-page
            // coordinate — drop the frame-local rect entirely and never register the ref as
            // clickable, so a later locateTarget fails fast in Chinese instead of clicking
            // a stale local coordinate.
            element.clickable = false;
            delete element.rect;
            element.name = `${element.name}（iframe 坐标不可得，仅可读）`.slice(0, 120);
            snapshotUnclickableRefs.add(element.ref);
          }
          element.frame = framePath;
          elements.push(element);
        }
      }
    }
    record.snapshotGeneration = generation;
    record.snapshotFrameByRef = snapshotFrameByRef;
    record.snapshotRefOrder = elements.map((element) => element.ref);
    record.snapshotUnclickableRefs = snapshotUnclickableRefs;
    // A new generation invalidates any previous annotate `[eN]` labels (P2-2).
    record.snapshotSomLabels = undefined;

    // Issue #30: site-agnostic card grouping (semantic markup first, repeated structure
    // fallback). Runs after the element pass so interactive card roots can carry their refs.
    let cards: BrowserSnapshotCard[] | undefined;
    let semanticOutline: string | undefined;
    if (snapshotOptions?.mode === 'structured') {
      try {
        const collected = await page.evaluate(collectCardsInPage, {
          rootSelector: null,
          cap: 30,
          refPrefix: `${generation}:`,
          markListRoot: true,
        });
        if (Array.isArray(collected) && collected.length > 0) cards = collected;
      } catch {
        cards = undefined;
      }
      if (cards !== undefined) {
        try {
          const listLocator = page.locator('[data-sl-list="1"]').first();
          if ((await listLocator.count()) > 0) {
            const outline = await listLocator.ariaSnapshot({ timeout: 1_500 });
            if (typeof outline === 'string' && outline.trim() !== '') {
              semanticOutline = boundSemanticOutline(outline);
            }
          }
        } catch {
          semanticOutline = undefined;
        }
      }
    }

    // Issue #32 P0-1: reuse the previous snapshot generation when the interactive-ref
    // fingerprint is unchanged. The refs already returned in an earlier snapshot therefore
    // stay valid even when the gateway suppresses this payload as a same-page duplicate.
    const fingerprint = snapshotRefFingerprint(elements, cards, generation);
    let effectiveGeneration = generation;
    if (previousGeneration !== undefined && previousFingerprint === fingerprint) {
      effectiveGeneration = previousGeneration;
      await rewriteSnapshotRefPrefixInPage(page, generation, effectiveGeneration);
      for (const element of elements) {
        const rewritten = rewriteRefGeneration(element.ref, generation, effectiveGeneration);
        if (rewritten !== undefined) element.ref = rewritten;
      }
      if (cards !== undefined) {
        for (const card of cards) {
          const rewritten = rewriteRefGeneration(
            (card as { ref?: string }).ref,
            generation,
            effectiveGeneration,
          );
          if (rewritten !== undefined) (card as { ref?: string }).ref = rewritten;
        }
      }
      const rewrittenFrameByRef = new Map<string, Frame>();
      for (const [ref, frame] of snapshotFrameByRef) {
        const rewritten = rewriteRefGeneration(ref, generation, effectiveGeneration);
        if (rewritten !== undefined) rewrittenFrameByRef.set(rewritten, frame);
      }
      const rewrittenUnclickableRefs = new Set<string>();
      for (const ref of snapshotUnclickableRefs) {
        const rewritten = rewriteRefGeneration(ref, generation, effectiveGeneration);
        if (rewritten !== undefined) rewrittenUnclickableRefs.add(rewritten);
      }
      record.snapshotFrameByRef = rewrittenFrameByRef;
      record.snapshotRefOrder = elements.map((element) => element.ref);
      record.snapshotUnclickableRefs = rewrittenUnclickableRefs;
      record.snapshotGeneration = effectiveGeneration;
      // Keep the `[eN]` labels minted for this reused generation.
      record.snapshotSomLabels = previousSomLabels;
    } else {
      record.snapshotFingerprint = fingerprint;
    }

    // P2-1: bounded CDP accessibility tree summary (Shadow DOM / aria-labelledby aware); the
    // DOM extraction above stays the fallback if the CDP call fails. Issue #30 denoise: skip
    // InlineTextBox noise and StaticText already contained in its parent's name.
    let axSummary: string | undefined;
    try {
      const axClient = await record.context.newCDPSession(page);
      try {
        const tree = (await axClient.send('Accessibility.getFullAXTree')) as unknown as {
          nodes?: Array<{
            nodeId?: string;
            parentId?: string;
            ignored?: boolean;
            role?: { value?: unknown };
            name?: { value?: unknown };
          }>;
        };
        const nodes = tree.nodes ?? [];
        const byId = new Map<string, { role: string; name: string }>();
        for (const node of nodes) {
          if (typeof node.nodeId !== 'string') continue;
          byId.set(node.nodeId, {
            role: typeof node.role?.value === 'string' ? node.role.value : '',
            name: typeof node.name?.value === 'string' ? node.name.value.replace(/\s+/gu, ' ').trim() : '',
          });
        }
        const lines: string[] = [];
        const seenStaticText = new Set<string>();
        let total = 0;
        for (const node of nodes) {
          if (node.ignored === true) continue;
          const role = typeof node.role?.value === 'string' ? node.role.value : '';
          const name =
            typeof node.name?.value === 'string'
              ? node.name.value.replace(/\s+/gu, ' ').trim()
              : '';
          if (role === '' || role === 'none' || role === 'generic' || name === '') continue;
          if (role === 'InlineTextBox') continue;
          if (role === 'StaticText') {
            const parent = typeof node.parentId === 'string' ? byId.get(node.parentId) : undefined;
            if (parent !== undefined && parent.role !== 'StaticText' && parent.name.includes(name)) {
              continue;
            }
            if (seenStaticText.has(name)) continue;
            seenStaticText.add(name);
          }
          const line = `${role}: ${name.slice(0, 120)}`;
          if (total + line.length > axSummaryMaxChars) break;
          lines.push(line);
          total += line.length + 1;
        }
        if (lines.length > 0) axSummary = lines.join('\n');
      } finally {
        await axClient.detach().catch(() => undefined);
      }
    } catch {
      // DOM extraction remains the fallback.
    }

    let screenshotBase64: string | undefined;
    if (snapshotOptions?.includeScreenshot === true) {
      const shot = await captureScreenshot(record, {}).catch(() => null);
      if (shot !== null) screenshotBase64 = shot.base64;
    }

    // Issue #25 Cap2: attach the deterministic auth-wall verdict. Runs in-page (real DOM) via
    // the exported detector; a page mid-navigation that refuses the evaluate simply yields no
    // verdict rather than failing the whole snapshot.
    const authWall: BrowserPageSnapshot['authWall'] =
      (await detectAuthWallOnPage(page, authWallFrameSignals)) ?? undefined;

    const tabs = await listTabs(record);
    const bodyText = String(main.bodyText ?? '');
    // Structured fields come before long text (Issue #30); `visibleText` duplicates
    // `accessibilityTree` verbatim and is omitted to keep the 20 KiB window useful.
    const snapshot: SelfhostBrowserSnapshot = {
      url: main.url,
      title: main.title,
      snapshotId: effectiveGeneration,
      elementsTruncated,
      ...(cards === undefined ? {} : { cards }),
      elements: elements as unknown as BrowserSnapshotElement[],
      ...(axSummary === undefined ? {} : { axSummary }),
      ...(semanticOutline === undefined ? {} : { semanticOutline }),
      ...(tabs === undefined ? {} : { tabs }),
      ...(frames.length > 0 ? { frames } : {}),
      accessibilityTree: bodyText,
      truncated: bodyText.length >= 12_000,
      ...(authWall === undefined ? {} : { authWall }),
    };
    const fitted = fitSnapshotPayload(snapshot);
    if (screenshotBase64 !== undefined) fitted.screenshotBase64 = screenshotBase64;
    return fitted;
  }

  return {
    get maxConcurrency() {
      return maxConcurrency;
    },

    get liveCount() {
      return heldSlots.size;
    },

    setMaxConcurrency(next) {
      maxConcurrency = normalizeMaxConcurrency(next, maxConcurrency);
      pumpSlotWaiters();
    },

    setLocalAccessHandler(handler) {
      localAccess.setRequestHandler(handler);
    },

    async createSession(
      params: CreateBrowserSessionParams,
      createOptions?: CreateBrowserSessionOptions,
    ): Promise<BrowserSessionHandle> {
      const queue =
        params.runContext === undefined
          ? undefined
          : {
              runId: params.runContext.runId,
              nodeId: params.runContext.nodeId,
              attempt: params.runContext.attempt,
              ...(params.runContext.itemKey === undefined
                ? {}
                : { itemKey: params.runContext.itemKey }),
            };
      const lease = await acquireSlot({
        ...(createOptions?.signal === undefined ? {} : { signal: createOptions.signal }),
        timeoutMs: createOptions?.timeoutMs ?? queueTimeoutMs,
        ...(queue === undefined ? {} : { queue }),
      });
      let abandonedEmitted = false;
      const emitAbandonedOnce = (): void => {
        if (abandonedEmitted || lease.fromQueue !== true || queue === undefined) return;
        abandonedEmitted = true;
        notifyQueue(options.onSessionAbandoned, queue);
      };
      // The waiter may have been handed a lease by setMaxConcurrency, and the caller then
      // aborted synchronously before this continuation resumed (Issue #158 P1-3). The abort
      // listener was already removed during handover, so check here and return the lease.
      if (isSignalAborted(createOptions?.signal)) {
        emitAbandonedOnce();
        releaseLease(lease);
        throw new Error('browser session slot wait aborted');
      }
      try {
        return await createSessionInternal(params, lease, createOptions?.signal);
      } catch (error) {
        releaseLease(lease);
        if (isSignalAborted(createOptions?.signal)) emitAbandonedOnce();
        throw error;
      }
    },

    get capabilities() {
      return capabilities;
    },

    async getSession(sessionId: string): Promise<BrowserSessionHandle | null> {
      const record = sessions.get(sessionId);
      if (record === undefined) return null;
      if (record.closing) return { ...record.handle, status: 'closed' };
      return record.handle;
    },

    async setSessionStatus(sessionId: string, status: BrowserSessionStatus): Promise<void> {
      const record = sessions.get(sessionId);
      if (record === undefined || record.closing) return;
      const previous = record.handle.status;
      if (status === 'awaiting_human_login') {
        // A park is ALWAYS a new transition: bump synchronously (even when the status already reads
        // `awaiting`) so any in-flight resume — including one that already holds the slot — is
        // invalidated and cannot later flip the status back to `active` (N5).
        const transition = bumpTransition(record);
        if (previous !== 'awaiting_human_login') {
          // Issue #183 R2 02: snapshot state before entering a human wait.
          await persistLocalSnapshot(record);
          if (
            sessions.get(sessionId) !== record ||
            record.closing ||
            record.teardownPromise !== null ||
            record.transitionGeneration !== transition
          ) {
            // A resume/close happened during the snapshot: drop this late park write so it can
            // never release the slot or flip the status back to awaiting after the fact (N5).
            return;
          }
          record.suspendedAtMs = Date.now();
          // A human wait must never hold a running slot: release it synchronously so queued
          // creations can proceed while the operator works in Live View.
          releaseSessionLease(sessionId);
        }
        // A park wins over an in-flight resume: abort it (the generation bump above also drops any
        // late resume write).
        resumeAbortControllers.get(sessionId)?.abort();
        resumeAbortControllers.delete(sessionId);
        record.handle.status = status;
        touch(record);
        await persistStatus(sessionId, status, false);
        return;
      }
      if (previous === 'awaiting_human_login' && status === 'active') {
        // Issue #183 R3 10: if a resume to the same target (`active`) is already queued/in flight,
        // reuse its promise instead of minting a NEW transition — minting one here would bump the
        // generation and self-cancel the earlier resume (probe 2). Only a genuinely new
        // transition bumps, and `beginResume` does that exactly once.
        const pending = resumingSessions.get(sessionId);
        if (pending !== undefined) {
          // Issue #183 R4 10: joining an existing resume ONLY waits for that same result. Capture
          // the transition generation BEFORE awaiting; if a new park lands meanwhile it bumps the
          // generation (and cancels the old wait), and the old promise completing must NOT then
          // see `awaiting_human_login` and start a fresh resume that overrides the newer park.
          const joinGeneration = record.transitionGeneration;
          await pending.catch(() => undefined);
          const latest = sessions.get(sessionId);
          if (
            latest === undefined ||
            latest !== record ||
            latest.closing ||
            latest.transitionGeneration !== joinGeneration ||
            latest.handle.status !== 'awaiting_human_login'
          ) {
            return;
          }
          const { ready } = beginResume(sessionId, latest);
          await ready.catch(() => undefined);
          return;
        }
        const { ready } = beginResume(sessionId, record);
        await ready.catch(() => undefined);
        return;
      }
      // A plain status change (or `active` while not parked): claim a new transition so any
      // in-flight park snapshot is invalidated and cannot re-park after the fact.
      bumpTransition(record);
      record.suspendedAtMs = undefined;
      record.handle.status = status;
      touch(record);
      await persistStatus(sessionId, status, false);
    },

    getQueueInfo(sessionId: string): BrowserQueueInfo | null {
      return getQueueInfoImpl(sessionId);
    },

    getSessionStallMonitor(sessionId: string): SessionStallMonitor | null {
      const record = sessions.get(sessionId);
      if (record === undefined || record.closing) return null;
      return ensureStallMonitor(record);
    },

    getSessionRuntimeInfo(sessionId: string) {
      return getSessionRuntimeInfoImpl(sessionId);
    },

    async resumeSessionWithQueueStatus(sessionId: string): Promise<ResumeSessionQueueResult> {
      const record = sessions.get(sessionId);
      if (record === undefined || record.closing) return { status: 'resumed' };
      // Issue #183 R3 10 (probe 2): reuse an already pending resume to the same target BEFORE
      // bumping the transition generation. A `setSessionStatus('active')` immediately followed by
      // this call must join the same queued promise — bumping here would invalidate and cancel it.
      const existing = resumingSessions.get(sessionId);
      if (existing !== undefined) {
        const info = getQueueInfoImpl(sessionId);
        if (info !== null) {
          return {
            status: 'queued',
            waitingAhead: info.waitingAhead,
            queuePosition: info.queuePosition,
            ready: existing,
          };
        }
        await existing.catch(() => undefined);
        const latest = sessions.get(sessionId);
        if (latest !== undefined && !latest.closing && latest.handle.status === 'active') {
          return { status: 'resumed' };
        }
        return { status: 'cancelled' };
      }
      if (record.handle.status !== 'awaiting_human_login') {
        // Not parked (status reads `active` while a park snapshot is still in flight): a resume
        // request is itself a transition, so bump to invalidate that late park write.
        bumpTransition(record);
        return { status: 'resumed' };
      }
      const { queued, ready } = beginResume(sessionId, record);
      if (!queued) {
        await ready.catch(() => undefined);
        const latest = sessions.get(sessionId);
        if (latest !== undefined && !latest.closing && latest.handle.status === 'active') {
          return { status: 'resumed' };
        }
        return { status: 'cancelled' };
      }
      const info = getQueueInfoImpl(sessionId);
      return {
        status: 'queued',
        waitingAhead: info?.waitingAhead ?? 0,
        queuePosition: info?.queuePosition ?? 1,
        ready,
      };
    },

    listSuspendedSessions(): SuspendedBrowserSession[] {
      const entries: SuspendedBrowserSession[] = [];
      for (const record of sessions.values()) {
        if (record.closing || record.handle.status !== 'awaiting_human_login') continue;
        let currentUrl: string | undefined;
        try {
          const url = record.page.url();
          if (url !== '' && url !== 'about:blank') currentUrl = url;
        } catch {
          currentUrl = undefined;
        }
        entries.push({
          sessionId: record.handle.sessionId,
          workspaceId: record.handle.workspaceId,
          ownerActorId: record.handle.ownerActorId,
          mode: record.handle.mode,
          status: 'awaiting_human_login',
          ...(record.handle.profileId === undefined ? {} : { profileId: record.handle.profileId }),
          ...(record.runContext === undefined ? {} : { runContext: record.runContext }),
          createdAt: record.handle.createdAt,
          suspendedAt: iso(record.suspendedAtMs ?? record.lastActivityMs),
          ...(currentUrl === undefined ? {} : { currentUrl }),
        });
      }
      entries.sort(
        (a, b) => a.suspendedAt.localeCompare(b.suspendedAt) || a.sessionId.localeCompare(b.sessionId),
      );
      return entries;
    },

    setTrustCookieDomains(sessionId: string, domains: readonly string[]): void {
      const record = sessions.get(sessionId);
      if (record === undefined || record.closing) return;
      record.trustCookieDomains = domains.length === 0 ? undefined : [...domains];
      touch(record);
    },

    onSessionReleased(listener: (sessionId: string, reason: string) => void): () => void {
      releaseListeners.add(listener);
      return () => releaseListeners.delete(listener);
    },

    onActivePageChanged(listener: (sessionId: string, page: Page) => void): () => void {
      activePageListeners.add(listener);
      return () => activePageListeners.delete(listener);
    },

    noteUserActivity(sessionId: string): void {
      const record = sessions.get(sessionId);
      if (record === undefined || record.closing) return;
      touch(record);
    },

    async releaseSession(sessionId: string, reason: string): Promise<void> {
      await releaseInternal(sessionId, reason);
    },

    /**
     * Issue #183 R3 02: owner-verified release for the routes. Unlike {@link releaseSession} it can
     * still act when no in-memory record exists: a known DB local `closed` row is transitioned from
     * the recoverable `user_closed` state to the given terminal reason and its private snapshot is
     * deleted, so an explicit release can never be reopened. Returns true when it changed a row.
     */
    async releaseClosedLocalSession(
      sessionId: string,
      params: { workspaceId: string; ownerActorId: string; reason: string },
    ): Promise<boolean> {
      const record = sessions.get(sessionId);
      if (record !== undefined) {
        if (
          record.handle.workspaceId !== params.workspaceId ||
          record.handle.ownerActorId !== params.ownerActorId
        ) {
          return false;
        }
        await releaseInternal(sessionId, params.reason, {
          workspaceId: params.workspaceId,
          ownerActorId: params.ownerActorId,
        });
        return true;
      }
      return await markClosedLocalSessionTerminal(
        sessionId,
        params.workspaceId,
        params.ownerActorId,
        params.reason === '' ? 'release' : params.reason,
      );
    },

    async exportState(
      sessionId: string,
      exportOptions?: ExportStateOptions,
    ): Promise<SerializedBrowserState> {
      const record = require(sessionId);
      touch(record);
      return captureStateForRecord(record, exportOptions);
    },

    async issueLiveViewTicket(params: IssueLiveViewTicketParams): Promise<BrowserLiveViewTicket> {
      const record = require(params.sessionId);
      // Ownership is asserted in the port, not only in the route: a caller that reaches this
      // method by another path must not be able to mint a ticket for someone else's session.
      if (
        record.handle.workspaceId !== params.workspaceId ||
        record.handle.ownerActorId !== params.actorId
      ) {
        throw new Error('live view ticket requested for a session owned by another actor');
      }
      const { ticket, expiresAt } = tickets.mint({
        sessionId: params.sessionId,
        actorId: params.actorId,
        workspaceId: params.workspaceId,
        interactive: params.interactive,
        generation: record.sessionGeneration,
        ...(params.ttlSec === undefined ? {} : { ttlSec: params.ttlSec }),
      });
      return {
        ticket,
        sessionId: params.sessionId,
        embedUrl: `/api/browser/sessions/${encodeURIComponent(params.sessionId)}/live-view?ticket=${encodeURIComponent(ticket)}`,
        expiresAt,
        interactive: params.interactive,
      };
    },

    async consumeLiveViewTicket(
      ticket: string,
      sessionId: string,
      actorId: string,
      workspaceId: string,
    ): Promise<LiveViewTicketClaims> {
      // `sessionId` is part of the expectation, so a ticket minted for session A can never
      // drive session B even when both belong to the same actor. The generation pins it to the
      // current reopen generation, so a pre-reopen ticket is refused even though its HMAC/expiry
      // still validate (Issue #183 R2 02).
      return tickets.consume(ticket, {
        sessionId,
        actorId,
        workspaceId,
        generation: sessionGenerations.get(sessionId) ?? 0,
      });
    },

    verifyLiveViewTicket(ticket: string, sessionId: string): void {
      tickets.verify(ticket, { sessionId, generation: sessionGenerations.get(sessionId) ?? 0 });
    },

    async goto(
      sessionId: string,
      url: string,
      timeoutMs?: number,
      waitUntil?: BrowserWaitUntil,
    ): Promise<BrowserActionResult> {
      const record = require(sessionId);
      const result = await navigate(record, url, timeoutMs, normalizeWaitUntil(waitUntil));
      // A navigation invalidates any click point taken on the previous document.
      clearClick(record);
      // Issue #183 R2 02: a key navigation is a snapshot boundary for a local session.
      if (record.localCleanup !== undefined) {
        const current = (() => {
          try {
            return record.page.url();
          } catch {
            return '';
          }
        })();
        if (current !== '' && current !== 'about:blank') {
          await persistLocalSnapshot(record);
        }
      }
      return result;
    },

    async snapshot(
      sessionId: string,
      snapshotOptions?: { includeScreenshot?: boolean; mode?: 'text' | 'structured' },
    ): Promise<SelfhostBrowserSnapshot> {
      return buildSnapshot(require(sessionId), snapshotOptions);
    },

    async dismissAuthWall(sessionId: string): Promise<boolean> {
      const record = require(sessionId);
      touch(record);
      const result = await performAuthWallDismiss(
        record.page as unknown as AuthWallDismissPage,
      ).catch(() => null);
      touch(record);
      return result?.clicked === true;
    },

    async dismissAuthWallDetailed(
      sessionId: string,
      options?: { allowObstruction?: boolean },
    ): Promise<AuthWallDismissResult> {
      const record = require(sessionId);
      touch(record);
      const result = await performAuthWallDismiss(
        record.page as unknown as AuthWallDismissPage,
        options,
      ).catch(
        (): AuthWallDismissResult => ({
          attempted: false,
          allowed: false,
          clicked: false,
          sameLayerVerified: false,
          outcome: 'failed',
          reasonCode: 'click_failed',
        }),
      );
      touch(record);
      return result;
    },

    async persistAuthWallEvidence(
      sessionId: string,
      evidence: AuthWallEvidence | undefined,
    ): Promise<void> {
      if (options.db === undefined || evidence === undefined) return;
      const sanitized = sanitizeAuthWallEvidence(evidence);
      if (sanitized === undefined) return;
      await options.db
        .update(browserSessions)
        .set({ authWallEvidence: sanitized, lastActivityAt: new Date() })
        .where(eq(browserSessions.id, sessionId))
        .catch(() => undefined);
    },

    async detectAuthWallForSession(sessionId: string): Promise<AuthWallDetection | null> {
      const record = require(sessionId);
      return detectAuthWallOnPage(record.page);
    },

    async detectObstructionOverlayForSession(sessionId: string): Promise<AuthWallDetection | null> {
      const record = require(sessionId);
      touch(record);
      try {
        const detected = (await record.page.evaluate(detectObstructionOverlayInPage as never, {
          url: record.page.url(),
          thresholds: AUTH_WALL_THRESHOLDS,
        } as never)) as AuthWallDetection | null;
        if (detected === null || detected === undefined) return null;
        if (detected.evidence !== undefined) {
          const sanitized = sanitizeAuthWallEvidence(detected.evidence);
          if (sanitized === undefined) delete detected.evidence;
          else detected.evidence = sanitized;
        }
        return detected;
      } catch {
        return null;
      }
    },

    async click(
      sessionId: string,
      target: { ref?: string; selector?: string },
      clickOptions?: { humanize?: boolean },
    ): Promise<BrowserActionResult> {
      const record = require(sessionId);
      touch(record);
      const knownTabs = new Set(record.pages.keys());
      // Issue #26: quick-fail preflight (stale ref / not found / obscured) before the 2s click.
      // Navigation/loading timeouts stay on `goto`; this only bounds the actionability wait.
      const { locator } = locateTarget(record, target);
      await preflightAction(locator);
      // Issue #26: report the click point for Live Watch just before the click lands. The
      // event never enters the model-visible result; it only drives the transient highlight.
      const viewport = record.page.viewportSize() ?? record.handle.viewport;
      const box = await locator.boundingBox({ timeout: 1_000 }).catch(() => null);
      if (box !== null) {
        const normalized = cssPointToNormalized(
          { x: box.x + box.width / 2, y: box.y + box.height / 2 },
          viewport,
        );
        await emitPointerEvent(record, 'browser_click', normalized.nx, normalized.ny, viewport);
      }
      const finishClick = await captureClick(record, box && { x: box.x + box.width / 2, y: box.y + box.height / 2 });
      try {
        // R3 P1-7: pacing lives here so `ref` and `selector` targets both get it. OFF (the
        // global default) runs exactly the previous `locator.click({timeout:2000})`.
        await paceClick(
          record.page as unknown as PacedPage,
          locator as unknown as PacedLocator,
          {
            humanize: clickOptions?.humanize === true,
            click: () => locator.click({ timeout: 2_000 }),
          },
        );
      } catch (error) {
        await finishClick?.(false);
        throw actionError(error, '点击');
      }
      clearClick(record);
      await finishClick?.(true);
      // A click can open a new tab / popup (`target="_blank"`, OAuth window). Wait for it
      // event-driven (150ms fallback) so the result can tell the agent about it immediately,
      // without the old fixed ~700ms spin when the click opens nothing.
      let newTab: BrowserNewTabInfo | undefined;
      const opened = await awaitNewTab(record, knownTabs, NEW_TAB_FALLBACK_MS);
      if (opened !== undefined) {
        const [tabId, openedPage] = opened;
        await openedPage.waitForLoadState('domcontentloaded', { timeout: 2_000 }).catch(() => undefined);
        newTab = {
          tabId,
          url: openedPage.url(),
          title: await openedPage.title().catch(() => ''),
        };
      }
      await assertStillAllowed(record, 'click');
      touch(record);
      const title = await record.page.title().catch(() => '');
      return { url: record.page.url(), title, ...(newTab === undefined ? {} : { newTab }) };
    },

    async clickAt(sessionId: string, x: number, y: number): Promise<BrowserActionResult> {
      const record = require(sessionId);
      touch(record);
      if (!isValidNormalizedPoint(x, y)) {
        throw new Error('坐标点击需要归一化坐标 x、y（0 到 1 之间，基准为当前视口）');
      }
      // Domain-policy pre-check: a coordinate click must never land on a page that is no
      // longer allowed (e.g. a forbidden redirect slipped in) before any input is emitted.
      const currentUrl = record.page.url();
      if (currentUrl.startsWith('http://') || currentUrl.startsWith('https://')) {
        const decision = await decideNavigation(record, currentUrl, { prompt: false });
        if (!decision.allowed) {
          throw new Error(
            `navigation rejected (${decision.reason}): 坐标点击前域名策略预检未通过：${decision.message}`,
          );
        }
      } else if (currentUrl !== '' && currentUrl !== 'about:blank') {
        throw new Error('当前页面地址不在允许点击的网页范围内');
      }
      const viewport = record.page.viewportSize() ?? record.handle.viewport;
      const point = normalizedToCssPoint({ nx: x, ny: y }, viewport);
      await emitPointerEvent(record, 'browser_click_at', x, y, viewport);
      const knownTabs = new Set(record.pages.keys());
      const finishClick = await captureClick(record, point);
      try {
        await record.page.mouse.click(point.x, point.y);
      } catch (error) {
        await finishClick?.(false);
        throw actionError(error, '点击');
      }
      clearClick(record);
      await finishClick?.(true);
      let newTab: BrowserNewTabInfo | undefined;
      const opened = await awaitNewTab(record, knownTabs, NEW_TAB_FALLBACK_MS);
      if (opened !== undefined) {
        const [tabId, openedPage] = opened;
        await openedPage.waitForLoadState('domcontentloaded', { timeout: 2_000 }).catch(() => undefined);
        newTab = {
          tabId,
          url: openedPage.url(),
          title: await openedPage.title().catch(() => ''),
        };
      }
      await assertStillAllowed(record, 'click_at');
      touch(record);
      const title = await record.page.title().catch(() => '');
      return { url: record.page.url(), title, ...(newTab === undefined ? {} : { newTab }) };
    },

    async describePoint(sessionId: string, x: number, y: number): Promise<BrowserTargetDescription> {
      const record = require(sessionId);
      touch(record);
      if (!isValidNormalizedPoint(x, y)) {
        throw new Error('坐标需要归一化 x、y（0 到 1 之间，基准为当前视口）');
      }
      const viewport = record.page.viewportSize() ?? record.handle.viewport;
      const point = normalizedToCssPoint({ nx: x, ny: y }, viewport);
      let frame: Frame = record.page.mainFrame();
      let localPoint = { x: point.x, y: point.y };
      for (let depth = 0; depth < 3; depth += 1) {
        const result = (await frame.evaluate(
          ({ px, py }: { px: number; py: number }) => {
            const g = globalThis as unknown as { document?: any };
            const doc = g.document;
            let hit: any = doc?.elementFromPoint ? doc.elementFromPoint(px, py) : null;
            // Issue #26 P0-1: elementFromPoint retargets an element inside an open shadow root
            // to its host (which usually has no descendant text), so a sensitive button would
            // reverse-resolve to an empty summary and bypass the keyword gate. Pierce each
            // nested open shadow root down to the deepest real hit before reading it.
            let shadowGuard = 0;
            while (
              hit !== null &&
              hit !== undefined &&
              hit.shadowRoot !== null &&
              hit.shadowRoot !== undefined &&
              shadowGuard < 20
            ) {
              const inner = hit.shadowRoot.elementFromPoint
                ? hit.shadowRoot.elementFromPoint(px, py)
                : null;
              if (inner === null || inner === undefined || inner === hit) break;
              hit = inner;
              shadowGuard += 1;
            }
            if (hit === null || hit === undefined) {
              return { kind: 'element', summary: '', text: '', tag: '' };
            }
            if (String(hit.tagName ?? '').toLowerCase() === 'iframe') {
              const box = hit.getBoundingClientRect();
              return {
                kind: 'iframe',
                rect: {
                  x: Number(box.left ?? 0),
                  y: Number(box.top ?? 0),
                  width: Number(box.width ?? 0),
                  height: Number(box.height ?? 0),
                },
                label: String(hit.getAttribute?.('title') ?? hit.getAttribute?.('aria-label') ?? ''),
              };
            }
            let container: any = hit;
            try {
              const clickable = hit.closest?.(
                'button, a, [role="button"], [role="link"], label, summary, input, textarea, select, [onclick], [tabindex]:not([tabindex="-1"])',
              );
              if (clickable !== null && clickable !== undefined) {
                container = clickable;
              } else {
                // Climb the composed tree (through a shadow root's host and slots) so a clickable
                // ancestor that wraps the shadow tree is still found (Issue #26 P0-1).
                const composedParentOf = (node: any): any => {
                  if (node === null || node === undefined) return null;
                  if (node.assignedSlot) return node.assignedSlot;
                  const parent = node.parentNode;
                  if (parent === null || parent === undefined) return null;
                  if (parent.nodeType === 11 && parent.host) return parent.host;
                  return parent;
                };
                let node: any = hit;
                let climb = 0;
                while (node !== null && node !== undefined && climb < 6) {
                  const style = doc.defaultView?.getComputedStyle?.(node);
                  if (style !== null && style !== undefined && style.cursor === 'pointer') {
                    container = node;
                    break;
                  }
                  node = composedParentOf(node);
                  climb += 1;
                }
              }
            } catch {
              container = hit;
            }
            const clean = (value: unknown): string =>
              value === null || value === undefined
                ? ''
                : String(value).replace(/\s+/gu, ' ').trim();
            const text = clean(container.innerText ?? hit.innerText ?? container.textContent).slice(0, 200);
            const attrs = ['aria-label', 'title', 'placeholder', 'alt', 'name', 'id']
              .map((attr) => clean(container.getAttribute?.(attr)))
              .filter((value) => value !== '');
            const tag = String(container.tagName ?? hit.tagName ?? '').toLowerCase();
            const type = tag === 'input' ? String(container.type ?? '').toLowerCase() : '';
            const sensitiveType = ['pass', 'word'].join('');
            const rawValue =
              tag === 'input' || tag === 'textarea' || tag === 'select'
                ? clean(container.value).slice(0, 100)
                : '';
            const value = type === sensitiveType || type === 'hidden' ? '' : rawValue;
            const parts = [text, ...attrs, value].filter((entry) => entry !== '');
            return { kind: 'element', summary: parts.join(' ').slice(0, 200), text, tag };
          },
          { px: localPoint.x, py: localPoint.y },
        )) as
          | { kind: 'element'; summary: string; text: string; tag: string }
          | {
              kind: 'iframe';
              rect: { x: number; y: number; width: number; height: number };
              label: string;
            };
        if (result.kind === 'element') {
          return { summary: result.summary, text: result.text, tag: result.tag };
        }
        let nextFrame: Frame | undefined;
        for (const child of frame.childFrames()) {
          const handle = await child.frameElement().catch(() => null);
          if (handle === null) continue;
          const box = await handle
            .evaluate((element: any) => {
              const rect = element.getBoundingClientRect();
              return {
                x: Number(rect.left ?? 0),
                y: Number(rect.top ?? 0),
                width: Number(rect.width ?? 0),
                height: Number(rect.height ?? 0),
              };
            })
            .catch(() => null);
          await handle.dispose().catch(() => undefined);
          if (
            box !== null &&
            box.x === result.rect.x &&
            box.y === result.rect.y &&
            box.width === result.rect.width &&
            box.height === result.rect.height
          ) {
            nextFrame = child;
            break;
          }
        }
        if (nextFrame === undefined) {
          const label = result.label.trim().slice(0, 120);
          return { summary: label, text: label, tag: 'iframe' };
        }
        localPoint = {
          x: localPoint.x - result.rect.x,
          y: localPoint.y - result.rect.y,
        };
        frame = nextFrame;
      }
      return { summary: '', text: '', tag: '' };
    },

    async fill(
      sessionId: string,
      target: { ref?: string; selector?: string },
      value: string,
      fillOptions?: { clear?: boolean; pressEnter?: boolean; humanize?: boolean },
    ): Promise<BrowserActionResult> {
      const record = require(sessionId);
      touch(record);
      // Issue #26: same quick-fail preflight as click; bound the fill/type wait to 2s.
      const { locator } = locateTarget(record, target);
      await preflightAction(locator);
      try {
        // R3 P1-7: pacing lives here so `ref` and `selector` targets both get it. OFF runs
        // exactly the previous fill/type path.
        const humanize = fillOptions?.humanize === true;
        const pacedPage = record.page as unknown as PacedPage;
        const pacedLocator = locator as unknown as PacedLocator;
        const shortHumanized =
          humanize && value.length > 0 && value.length <= HUMANIZE_SHORT_INPUT_MAX;
        if (fillOptions?.clear === false) {
          await locator.click({ timeout: 2_000 });
          if (shortHumanized) {
            await paceFill(pacedPage, pacedLocator, value, { humanize: true });
          } else {
            await locator.pressSequentially(value);
          }
        } else if (shortHumanized) {
          await locator.fill('', { timeout: 2_000 });
          await paceFill(pacedPage, pacedLocator, value, { humanize: true });
        } else {
          await locator.fill(value, { timeout: 2_000 });
        }
        if (fillOptions?.pressEnter === true) {
          await locator.press('Enter');
          // Enter is a navigation trigger: a search box that posts to an internal host must be
          // caught here, because `press` bypasses `goto` entirely.
          await assertStillAllowed(record, 'fill+Enter');
        }
      } catch (error) {
        throw actionError(error, '填写');
      }
      touch(record);
      return { url: record.page.url(), title: await record.page.title().catch(() => '') };
    },

    async scroll(sessionId: string, scrollOptions: BrowserScrollOptions): Promise<BrowserScrollResult> {
      const record = require(sessionId);
      touch(record);
      const page = record.page;
      const direction = scrollOptions.direction;
      const maxScrolls = Math.max(
        1,
        Math.min(scrollOptions.maxScrolls ?? (direction === 'bottom' ? 12 : 1), 30),
      );
      const amount =
        typeof scrollOptions.amount === 'number' && scrollOptions.amount > 0
          ? scrollOptions.amount
          : undefined;
      const selector = scrollOptions.selector ?? null;
      const humanize = scrollOptions.humanize === true;
      // Only reuse the last click point on the same document (a reload changes timeOrigin), when
      // it is recent and the page is visible, so a stale/reloaded-layout point cannot steer
      // this scroll into the wrong container.
      const interaction = record.lastInteraction;
      let interactionPoint: { x: number; y: number } | null = null;
      if (
        selector === null && interaction !== undefined &&
        Date.now() - interaction.atMs <= CLICK_POINT_TTL_MS &&
        interaction.url === page.url() &&
        interaction.pageRef === page
      ) {
        const token = await page.evaluate(readScrollDocTokenInPage).catch(() => null);
        if (
          token !== null &&
          token.visibility === 'visible' &&
          token.timeOrigin === interaction.timeOrigin &&
          token.href === interaction.url
        ) {
          interactionPoint = { x: interaction.x, y: interaction.y };
        }
      }

      const baseParams: ScrollInPageParams = {
        phase: 'resolve',
        direction: direction as ScrollDirection,
        amount: amount ?? null,
        selector,
        interactionPoint,
      };
      const binding = await page.evaluateHandle(scrollInPage, {
        ...baseParams, capture: true,
        ...(interactionPoint ? { interaction: interaction?.handle } : {}),
      });
      try {
        const resolved = await binding.evaluate(({ held: _held, ...result }) => result);
        const resolveMessage = scrollStatusMessage(resolved.status, {
          direction: direction as ScrollDirection,
          ...(selector === null ? {} : { selector }),
          ...(resolved.reason === undefined ? {} : { reason: resolved.reason }),
          ...(resolved.candidates === undefined ? {} : { candidates: resolved.candidates }),
        });

        const title = await page.title().catch(() => '');
        const beforeState = resolved.before ?? {
          scrollTop: 0,
          scrollHeight: 0,
          viewportHeight: 0,
          visibleSummary: '',
          atTop: true,
          atBottom: true,
          remaining: 0,
        };

        // A resolution miss or ambiguity never scrolls and never substitutes the window.
        if (resolved.status !== 'ok' || resolved.descriptor === undefined) {
          touch(record);
          return {
            url: page.url(),
            title,
            scrollY: beforeState.scrollTop,
            scrollHeight: beforeState.scrollHeight,
            viewportHeight: beforeState.viewportHeight,
            contentChanged: false,
            visibleSummary: beforeState.visibleSummary,
            moved: false,
            delta: 0,
            before: beforeState.scrollTop,
            after: beforeState.scrollTop,
            atTop: beforeState.atTop,
            atBottom: beforeState.atBottom,
            status: resolved.status,
            ...(resolved.reason === undefined ? {} : { reason: resolved.reason }),
            ...(resolved.target === undefined ? {} : { target: resolved.target }),
            ...(resolved.candidates === undefined ? {} : { candidates: resolved.candidates }),
            remaining: beforeState.remaining,
            ...(resolveMessage === undefined ? {} : { message: resolveMessage }),
          };
        }

        const steps: NonNullable<BrowserScrollResult['steps']> = [];
        let last = beforeState;
        let detached = false;
        const op = async (phase: 'scroll' | 'measure' | 'hit', wheelPoint?: { x: number; y: number }) => {
          const result = await page.evaluate(scrollInPage, {
            phase, binding, direction, amount, wheelPoint,
          }).catch(() => null);
          if (!result || result.reason === 'target_detached') detached = true;
          if (result?.after) last = result.after;
          else if (result?.before) last = result.before;
          return result;
        };
        const settle = async () => {
          // A 200ms append must be observable even when the first two frames are identical.
          for (let i = 0; !detached && i < 8; i += 1) {
            const prev = last;
            await sleep(120);
            await op('measure');
            if (i >= 2 && last.scrollTop === prev.scrollTop && last.scrollHeight === prev.scrollHeight) break;
          }
        };
        const paced = humanize && (direction === 'down' || direction === 'up');
        for (let index = 0; index < (paced ? 1 : maxScrolls); index += 1) {
          const start = last;
          const distance = direction === 'top' || direction === 'bottom' ? start.remaining :
            amount ?? Math.floor(start.viewportHeight * 0.9);
          if (paced && resolved.hitPoint) {
            const point = resolved.hitPoint;
            await page.mouse.move(point.x, point.y);
            await paceScroll(page as unknown as PacedPage, direction === 'up' ? -distance : distance, {
              humanize: true,
              verify: async () => {
                const hit = await op('hit', point);
                return hit?.hitPoint && !detached ? last.remaining : 0;
              },
            });
            if (!detached) await op('measure');
          }
          if (!detached && last.scrollTop === start.scrollTop && last.remaining > 0) await op('scroll');
          await settle();
          const delta = last.scrollTop - start.scrollTop;
          const reason = detached ? 'target_detached' : delta ? 'moved' :
            last.remaining <= 0 ? 'already_at_boundary' : 'no_displacement';
          steps.push({ index, amount: distance, before: start.scrollTop, after: last.scrollTop, delta,
            remaining: last.remaining, atTop: last.atTop, atBottom: last.atBottom, reason });
          if (detached || last.remaining <= 0 || (!delta && last.scrollHeight === start.scrollHeight)) break;
        }
        touch(record);
        const delta = last.scrollTop - beforeState.scrollTop;
        const moved = delta !== 0;
        const status: ScrollStatus = detached ? 'not_scrollable' : !moved && last.remaining <= 0 ? 'already_at_boundary' : 'ok';
        const reason = detached ? 'target_detached' : moved ? 'moved' : status === 'ok' ? 'no_displacement' : status;
        const message = scrollStatusMessage(status, { direction, moved, delta, reason });
        return {
          url: page.url(), title, scrollY: last.scrollTop, scrollHeight: last.scrollHeight,
          viewportHeight: last.viewportHeight, visibleSummary: last.visibleSummary,
          contentChanged: last.scrollHeight !== beforeState.scrollHeight || last.visibleSummary !== beforeState.visibleSummary,
          moved, delta, before: beforeState.scrollTop, after: last.scrollTop,
          atTop: last.atTop, atBottom: last.atBottom, status, reason, target: resolved.target,
          remaining: last.remaining, steps, message,
        };
      } finally {
        if (humanize) await binding.evaluate((result) => result.held?.removeGuard?.()).catch(() => undefined);
        await binding.dispose().catch(() => undefined);
      }
    },

    async pressKey(sessionId: string, key: string, modifiers?: string[]): Promise<BrowserActionResult> {
      const record = require(sessionId);
      touch(record);
      const allowedModifiers = ['Control', 'Shift', 'Alt', 'Meta'];
      const cleanModifiers = (modifiers ?? []).filter((entry) => allowedModifiers.includes(entry));
      const combo = [...cleanModifiers, key].join('+');
      await record.page.keyboard.press(combo);
      await sleep(150);
      await assertStillAllowed(record, 'press_key');
      touch(record);
      return { url: record.page.url(), title: await record.page.title().catch(() => '') };
    },

    async waitFor(sessionId: string, waitOptions: BrowserWaitOptions): Promise<BrowserWaitResult> {
      const record = require(sessionId);
      touch(record);
      const page = record.page;
      const timeout = Math.max(100, Math.min(waitOptions.timeoutMs ?? 10_000, 60_000));
      const started = Date.now();
      try {
        if (waitOptions.mode === 'timeout') {
          await sleep(Math.min(timeout, 30_000));
        } else if (waitOptions.mode === 'selector') {
          if (waitOptions.value === undefined || waitOptions.value === '') {
            throw new Error('等待元素需要提供选择器');
          }
          await page.waitForSelector(waitOptions.value, { timeout, state: 'visible' });
        } else if (waitOptions.mode === 'text') {
          if (waitOptions.value === undefined || waitOptions.value === '') {
            throw new Error('等待文本需要提供文本内容');
          }
          const text = waitOptions.value;
          await page.waitForFunction(
            (needle: string) => {
              const g = globalThis as unknown as { document?: { body?: { innerText?: string } } };
              return String(g.document?.body?.innerText ?? '').includes(needle);
            },
            text,
            { timeout },
          );
        } else {
          await page.waitForLoadState('networkidle', { timeout });
        }
      } catch (error) {
        if (error instanceof Error && /等待(元素|文本)/u.test(error.message)) throw error;
        throw new Error(`等待页面条件超时（${waitOptions.mode}${waitOptions.value === undefined ? '' : `：${waitOptions.value}`}）`);
      }
      touch(record);
      return {
        url: page.url(),
        title: await page.title().catch(() => ''),
        ok: true,
        waitedMs: Date.now() - started,
      };
    },

    async back(sessionId: string): Promise<BrowserActionResult> {
      const record = require(sessionId);
      touch(record);
      const page = record.page;
      let response;
      try {
        // `commit` rather than `domcontentloaded`: a history entry restored from bfcache
        // never fires DOMContentLoaded again, so waiting for it times out on a real back.
        response = await page.goBack({ waitUntil: 'commit', timeout: 15_000 });
      } catch (error) {
        throw new Error(`后退失败：${error instanceof Error ? error.message : String(error)}`);
      }
      await page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(() => undefined);
      await assertStillAllowed(record, 'back');
      touch(record);
      clearClick(record);
      return {
        url: page.url(),
        title: await page.title().catch(() => ''),
        ...(response === null ? { notice: '没有可后退的历史记录' } : {}),
      };
    },

    async forward(sessionId: string): Promise<BrowserActionResult> {
      const record = require(sessionId);
      touch(record);
      const page = record.page;
      let response;
      try {
        response = await page.goForward({ waitUntil: 'commit', timeout: 15_000 });
      } catch (error) {
        throw new Error(`前进失败：${error instanceof Error ? error.message : String(error)}`);
      }
      await page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(() => undefined);
      await assertStillAllowed(record, 'forward');
      touch(record);
      clearClick(record);
      return {
        url: page.url(),
        title: await page.title().catch(() => ''),
        ...(response === null ? { notice: '没有可前进的历史记录' } : {}),
      };
    },

    async hover(
      sessionId: string,
      target: { ref?: string; selector?: string },
    ): Promise<BrowserActionResult> {
      const record = require(sessionId);
      touch(record);
      // Issue #26 P1-5: same quick-fail location path as click/fill — a stale-generation or
      // inaccessible-iframe ref fails fast in Chinese instead of a 10s blind Playwright wait.
      const { locator } = locateTarget(record, target);
      try {
        await locator.hover({ timeout: 2_000 });
      } catch (error) {
        throw actionError(error, '悬停');
      }
      touch(record);
      return { url: record.page.url(), title: await record.page.title().catch(() => '') };
    },

    async select(
      sessionId: string,
      target: { ref?: string; selector?: string },
      values: string[],
    ): Promise<BrowserSelectResult> {
      const record = require(sessionId);
      touch(record);
      const { locator } = locateTarget(record, target);
      let selected: string[];
      try {
        selected = await locator.selectOption(values, { timeout: 2_000 });
      } catch (error) {
        throw actionError(error, '选择下拉项');
      }
      touch(record);
      return {
        url: record.page.url(),
        title: await record.page.title().catch(() => ''),
        selected,
      };
    },

    async setInputFiles(
      sessionId: string,
      target: { ref?: string; selector?: string },
      paths: string[],
    ): Promise<BrowserActionResult> {
      const record = require(sessionId);
      touch(record);
      // Map + whitelist before Playwright reads anything: a path outside the shared-asset /
      // controlled-temp roots, or a relative path, is refused here rather than after a read.
      const hostPaths = await resolveAllowedUploadPaths(
        paths,
        allowedUploadDirs,
        await getRealAllowedUploadDirs(),
      );
      const { locator } = locateTarget(record, target);
      try {
        await locator.setInputFiles(hostPaths, { timeout: 5_000 });
      } catch (error) {
        throw actionError(error, '上传文件');
      }
      touch(record);
      return { url: record.page.url(), title: await record.page.title().catch(() => '') };
    },

    async tabs(sessionId: string): Promise<BrowserTabInfo[]> {
      const record = require(sessionId);
      touch(record);
      return listTabs(record);
    },

    async switchTab(sessionId: string, tabId: string): Promise<BrowserActionResult> {
      const record = require(sessionId);
      touch(record);
      setActiveTab(record, tabId);
      await record.page.bringToFront().catch(() => undefined);
      touch(record);
      return { url: record.page.url(), title: await record.page.title().catch(() => '') };
    },

    async screenshot(
      sessionId: string,
      screenshotOptions?: BrowserScreenshotOptions,
    ): Promise<BrowserScreenshotResult> {
      const record = require(sessionId);
      touch(record);
      return captureScreenshot(record, screenshotOptions);
    },

    async screenshotForAdjudication(sessionId: string): Promise<AuthWallAdjudicationScreenshot> {
      const record = require(sessionId);
      touch(record);
      const shot = await captureScreenshot(record, {
        mask: SENSITIVE_SCREENSHOT_MASK_SELECTORS,
      });
      let base64 = shot.base64;
      // The masked path uses Playwright (CDP cannot mask), which does not apply the CDP
      // capture's max-edge scale; shrink to <=1280px here so adjudication stays cheap and
      // bounded even on a wide viewport. Any decode failure returns the masked original.
      try {
        const { createCanvas, loadImage } = await import('@napi-rs/canvas');
        const image = await loadImage(Buffer.from(base64, 'base64'));
        const maxEdge = Math.max(image.width, image.height);
        if (maxEdge > 1280) {
          const ratio = 1280 / maxEdge;
          const width = Math.max(1, Math.round(image.width * ratio));
          const height = Math.max(1, Math.round(image.height * ratio));
          const canvas = createCanvas(width, height);
          const context = canvas.getContext('2d');
          context.drawImage(image, 0, 0, width, height);
          base64 = Buffer.from(canvas.toBuffer('image/jpeg', 58)).toString('base64');
        }
      } catch {
        // Keep the masked original if decoding/encoding is unavailable.
      }
      return {
        base64,
        mimeType: shot.metadata.mimeType || BROWSER_SCREENSHOT_MIME,
      };
    },

    async describeTarget(
      sessionId: string,
      target: { ref?: string; selector?: string },
    ): Promise<BrowserTargetDescription> {
      const record = require(sessionId);
      touch(record);
      // P0-3: resolve with the same Playwright locator engine `click`/`fill` use, so
      // Playwright-only selectors (`text=立即支付`, `button:has-text("删除")`,
      // `role=button[name="发布"]`) describe the exact element that would be clicked.
      // Issue #26: stale refs fail fast and iframe refs route through their recorded Frame.
      const { locator } = locateTarget(record, target);
      const count = await locator.count();
      if (count === 0) throw new Error('未找到目标元素');
      return locator.evaluate(
        (element) => {
          const container =
            (element as any).closest?.('button, a, [role="button"], label, summary') ?? element;
          const text = String(
            (container as any).innerText ?? (element as any).innerText ?? '',
          )
            .trim()
            .slice(0, 200);
          const attrs = ['aria-label', 'title', 'placeholder', 'name', 'id']
            .map((attr) => (element.getAttribute(attr) ?? '').trim())
            .filter((value) => value !== '');
          const tag = String(element.tagName ?? '').toLowerCase();
          const type = tag === 'input' ? String((element as any).type ?? '') : '';
          const rawValue =
            tag === 'input' || tag === 'textarea' || tag === 'select'
              ? String((element as any).value ?? '').trim().slice(0, 100)
              : '';
          const value = type === 'password' ? '' : rawValue;
          const parts = [text, ...attrs, value].filter((entry) => entry !== '');
          return {
            summary: parts.join(' ').slice(0, 200),
            text,
            tag,
          };
        },
        undefined,
        { timeout: 1_000 },
      );
    },

    async currentUrl(sessionId: string): Promise<string> {
      const record = require(sessionId);
      return record.page.url();
    },

    async injectState(
      sessionId: string,
      state: SerializedBrowserState,
      injectOptions?: { targetUrl?: string; preserveRootContext?: boolean },
    ): Promise<void> {
      const record = require(sessionId);
      touch(record);
      // Defense in depth: never inject another site's credentials. Filter the state to the
      // explicit profile scope or the target page's registrable domain before it is applied.
      const allowedDomains = record.handle.allowedDomains;
      const scoped = filterBrowserStateForScope(state, {
        ...(allowedDomains.length > 0 ? { allowedDomains } : {}),
        ...(injectOptions?.targetUrl === undefined ? {} : { targetUrl: injectOptions.targetUrl }),
      });
      const currentUrl = record.page.url();
      const pristine = currentUrl === '' || currentUrl === 'about:blank' || !currentUrl.startsWith('http');
      // Issue #183 R2 03: a persistent local context MUST never be replaced/closed by an
      // injection — doing so closes the headed browser (kills the persistent root). The gateway
      // now passes `preserveRootContext: true` for the first-site injection; a local session is
      // additionally detected by its `localCleanup`. In both cases apply state in place even on
      // a pristine (about:blank) page.
      const preserveRootContext =
        injectOptions?.preserveRootContext === true || record.localCleanup !== undefined;
      if (pristine && !preserveRootContext) {
        // Recreate the context with the scoped storage state so cookies, localStorage,
        // IndexedDB and sessionStorage are all present before the first navigation.
        const oldContext = record.context;
        const newContext = await buildContext(
          record.browser,
          record.handle.viewport,
          scoped,
          record.handle.allowedDomains,
          record.deviceProfile,
        );
        record.context = newContext;
        record.pages.clear();
        const page = await newContext.newPage();
        record.tabCounter += 1;
        const tabId = `t${record.tabCounter}`;
        record.pages.set(tabId, page);
        record.activeTabId = tabId;
        record.page = page;
        await oldContext.close().catch(() => undefined);
        await installRouteGuard(record);
        return;
      }

      // Non-pristine (e.g. the agent first opened a search engine): the page is still on
      // another origin, so all four channels must be staged for the target origin before the
      // next navigation. A pristine page on a persistent local context also lands here so the
      // root context is preserved (Issue #183 R2 03).
      await applyStateToContext(record, scoped);
    },

    async extract(params: BrowserExtractParams): Promise<{ content: string; truncated: boolean; url: string }> {
      const record = require(params.sessionId);
      touch(record);
      const mode: BrowserExtractMode = params.mode ?? 'text';
      const maxChars = params.maxChars ?? 16_000;
      const selector =
        params.selector !== undefined && params.selector !== '' ? params.selector : null;
      if (mode === 'cards') {
        // Same self-contained collector as browser_snapshot({mode:'structured'}).cards.
        let cards: ReturnType<typeof collectCardsInPage>;
        if (selector === null) {
          cards = await record.page.evaluate(collectCardsInPage, {
            rootSelector: null,
            cap: 30,
          });
        } else {
          // Resolve the scope through Playwright (CSS + :has-text() + text=), then point the
          // in-page collector at that exact element via a temporary generic marker attribute.
          // Limitation (Issue #32 P2-4): `collectCardsInPage` uses document.querySelector, so a
          // scope element *inside* an open shadow root can be located by Playwright but the
          // marker lookup cannot see it and returns [] — use a light-DOM ancestor instead.
          const scope = await resolveExtractScope(record.page, selector);
          const marker = `sl-extract-root-${randomUUID()}`;
          try {
            await scope.evaluate((element: any, value: string) => {
              element.setAttribute('data-sl-extract-root', value);
            }, marker);
            cards = await record.page.evaluate(collectCardsInPage, {
              rootSelector: `[data-sl-extract-root="${marker}"]`,
              cap: 30,
            });
          } finally {
            await scope
              .evaluate((element: any) => {
                element.removeAttribute('data-sl-extract-root');
              })
              .catch(() => undefined);
            await scope.dispose().catch(() => undefined);
          }
        }
        const bounded = boundCardsJson(cards, maxChars);
        return {
          content: bounded.content,
          truncated: bounded.truncated,
          url: record.page.url(),
        };
      }
      const rootHandle =
        selector === null
          ? await record.page.evaluateHandle(
              () =>
                (globalThis as unknown as { document?: { body?: unknown } }).document?.body ??
                null,
            )
          : await resolveExtractScope(record.page, selector);
      try {
        // `text` and a deliberately simple `markdown` both take the readable text; a real
        // markdown serialiser can come later without changing the tool contract.
        const content = await rootHandle.evaluate(extractContentFromRoot, mode);
        const truncated = content.length > maxChars;
        return {
          content: truncated ? content.slice(0, maxChars) : content,
          truncated,
          url: record.page.url(),
        };
      } finally {
        await rootHandle.dispose().catch(() => undefined);
      }
    },

    async pageFor(sessionId: string): Promise<Page | null> {
      return sessions.get(sessionId)?.page ?? null;
    },

    async contextFor(sessionId: string): Promise<BrowserContext | null> {
      return sessions.get(sessionId)?.context ?? null;
    },

    async getWindowState(sessionId: string): Promise<BrowserWindowState> {
      const record = sessions.get(sessionId);
      const controller = record?.windowController;
      if (record === undefined || controller === undefined) {
        return { available: false, visible: false, state: 'unavailable', reason: 'unsupported' };
      }
      const real = await controller.getWindowState();
      // Issue #183 R2 08: an OS-level manual minimize/restore is invisible to the show/hide
      // commands, so reconcile the stall detector with the real window whenever it is read.
      syncObservedWindowState(record, real);
      return real;
    },

    async showWindow(
      sessionId: string,
      showOptions?: ShowBrowserWindowOptions,
    ): Promise<BrowserWindowState> {
      const record = sessions.get(sessionId);
      const controller = record?.windowController;
      if (record === undefined || controller === undefined) {
        return { available: false, visible: false, state: 'unavailable', reason: 'unsupported' };
      }
      const next = await controller.show(showOptions);
      syncStallWindowState(record, next.state);
      emitWindowState(sessionId, next);
      return next;
    },

    async hideWindow(sessionId: string): Promise<BrowserWindowState> {
      const record = sessions.get(sessionId);
      const controller = record?.windowController;
      if (record === undefined || controller === undefined) {
        return { available: false, visible: false, state: 'unavailable', reason: 'unsupported' };
      }
      // Issue #183 R3 09: capture the truly visible tab BEFORE hiding — once minimized every
      // page reads hidden and the operator's real foreground tab would be lost.
      await captureForegroundPage(record);
      const next = await controller.hide();
      syncStallWindowState(record, next.state);
      emitWindowState(sessionId, next);
      return next;
    },

    async reopenWindow(
      sessionId: string,
      options?: ShowBrowserWindowOptions,
    ): Promise<BrowserWindowState> {
      const record = sessions.get(sessionId);
      if (record !== undefined && record.windowController !== undefined) {
        // Issue #183 R2 04: pass the caller's focus through instead of forcing focus:true — an
        // operator reopening into the background must not steal focus.
        const next = await record.windowController.show(options);
        syncStallWindowState(record, next.state);
        emitWindowState(sessionId, next);
        return next;
      }
      // A fully closed session is re-instantiated by the local runtime before calling this
      // (which recreates the record); reaching here means it is genuinely unavailable.
      return { available: false, visible: false, state: 'unavailable', reason: 'closed' };
    },

    async getRecoverableSessionRecord(
      sessionId: string,
    ): Promise<RecoverableSessionRecord | null> {
      return readRecoverableRecord(sessionId);
    },

    async reopenLocalSession(
      sessionId: string,
      auth: { workspaceId: string; ownerActorId: string; focus?: boolean },
    ): Promise<{ window: BrowserWindowState; ticket?: BrowserLiveViewTicket }> {
      // Serialize concurrent reopens for one id (double-click): the second call joins the first.
      const inFlight = reopenLocks.get(sessionId);
      if (inFlight !== undefined) return inFlight;
      const task = (async (): Promise<{ window: BrowserWindowState; ticket?: BrowserLiveViewTicket }> => {
        const live = sessions.get(sessionId);
        if (live !== undefined && !live.closing) {
          // Already live (e.g. the first of two reopens already rebuilt it): just present it,
          // honoring the caller's focus (Issue #183 R2 04).
          const state = await presentReopenWindow(live, auth.focus);
          return { window: state };
        }
        if (options.localLauncher === undefined) {
          throw new Error('local browser launcher is not configured');
        }
        const row = await readRecoverableRecord(sessionId);
        if (row === null) throw new Error('session not found');
        if (row.workspaceId !== auth.workspaceId || row.ownerActorId !== auth.ownerActorId) {
          throw new Error('forbidden');
        }
        if (!row.recoverable) throw new Error('session is not reopenable');
        // Wait for any in-flight teardown of the previous generation before rebuilding.
        await releasing.get(sessionId)?.catch(() => undefined);

        const remainingSec = Math.max(
          1,
          Math.floor((Date.parse(row.expiresAt) - Date.now()) / 1000),
        );
        let snapshot: SerializedBrowserState | null = null;
        if (options.loadLocalSessionSnapshot !== undefined) {
          snapshot = await options
            .loadLocalSessionSnapshot({
              workspaceId: row.workspaceId,
              ownerActorId: row.ownerActorId,
              sessionId,
              ...(row.profileId === undefined ? {} : { profileId: row.profileId }),
            })
            .catch(() => null);
        }
        // Issue #183 R2 N4: bump from the PERSISTED generation so a reopen after a restart never
        // resets to 1 (which would let a stale pre-restart ticket through).
        const persistedGen =
          typeof row.reopenGeneration === 'number'
            ? row.reopenGeneration
            : (sessionGenerations.get(sessionId) ?? 0);
        const generation = persistedGen + 1;
        const lease = await acquireSlot({
          priority: true,
          ...(row.runContext === undefined
            ? {}
            : {
                queue: {
                  runId: row.runContext.runId,
                  nodeId: row.runContext.nodeId,
                  attempt: row.runContext.attempt,
                  ...(row.runContext.itemKey === undefined
                    ? {}
                    : { itemKey: row.runContext.itemKey }),
                },
              }),
        });
        const params: CreateBrowserSessionParams = {
          workspaceId: row.workspaceId,
          ownerActorId: row.ownerActorId,
          mode: row.mode,
          allowedDomains: row.allowedDomains,
          maxDurationSec: remainingSec,
          idleTimeoutSec: remainingSec,
          ...(row.profileId === undefined ? {} : { profileId: row.profileId }),
          ...(row.lastUrl === undefined ? {} : { initialUrl: row.lastUrl }),
          ...(snapshot === null ? {} : { initialState: snapshot }),
          ...(row.runContext === undefined ? {} : { runContext: row.runContext }),
        };
        try {
          await createLocalSessionInternal(params, lease, undefined, {
            sessionId,
            generation,
            // R3 N4: the conditional commit verifies the persisted generation still equals what we
            // read, so a concurrent reopen+close makes this instance's commit affect 0 rows.
            expectedGeneration: persistedGen,
            // R3 01/02: if the candidate disconnects before publication, restore the ORIGINAL
            // recoverable metadata (closeReason + lastUrl) so the row stays fully retryable.
            restoreOnFailure: { closeReason: row.closeReason, lastUrl: row.lastUrl },
          });
        } catch (error) {
          releaseLease(lease);
          throw error;
        }
        // createLocalSessionInternal has committed (row active, session live, generation set).
        // Any failure from here must ROLL BACK to a closed row + previous generation so the
        // reopen is retryable and never reports a fake success (Issue #183 R2 02).
        const record = sessions.get(sessionId);
        try {
          const window = await presentReopenWindow(record, auth.focus);
          // R3 02: a window that refuses to come back (`unavailable`) is a FAILURE — roll back
          // instead of continuing to mint a ticket for a session the operator cannot see.
          if (window.available === false) {
            throw new Error('reopen failed: window unavailable');
          }
          const ticket = mintReopenTicket(row, generation);
          return ticket === undefined ? { window } : { window, ticket };
        } catch (error) {
          if (record !== undefined) {
            await requestTeardown(record, 'reopen_failed', false).catch(() => undefined);
          } else {
            releaseLease(lease);
          }
          sessionGenerations.set(sessionId, persistedGen);
          // R3 02: preserve the anonymous private snapshot — do NOT delete it on a rollback — so
          // the original user_closed state + lastUrl + reopenGeneration remain retryable.
          await restoreClosedAfterReopenFailure(sessionId, persistedGen, row.closeReason, row.lastUrl);
          throw error;
        }
      })();
      reopenLocks.set(sessionId, task);
      try {
        return await task;
      } finally {
        if (reopenLocks.get(sessionId) === task) reopenLocks.delete(sessionId);
      }
    },

    async cleanup(): Promise<void> {
      for (const sessionId of [...sessions.keys()]) {
        await releaseInternal(sessionId, 'cleanup').catch(() => undefined);
      }
      // Fire-and-forget releases (reaper, idle timeout) may still be in flight.
      await Promise.allSettled([...releasing.values()]);
    },

    async dispose(): Promise<void> {
      cancelAllSlotWaiters('browser provider disposed');
      for (const controller of resumeAbortControllers.values()) controller.abort();
      resumeAbortControllers.clear();
      await this.cleanup();
    },

    async reapOrphans(): Promise<number> {
      // Local adapter: only reclaim orphaned local user-data dirs, never touch Docker (a Docker
      // reap here could stop another workspace's live browser). Issue #183 R1 01.
      if (options.localLauncher !== undefined && options.localLauncher.reapOrphans !== undefined) {
        return await options.localLauncher.reapOrphans();
      }
      const ids = await options.docker.listContainersByLabel(BROWSER_ROLE_LABEL).catch(() => []);
      let removed = 0;
      for (const id of ids) {
        if ([...sessions.values()].some((record) => record.containerId === id)) continue;
        await options.docker.stopContainer(id, 3).catch(() => undefined);
        const gone = await options.docker.removeContainer(id).catch(() => false);
        if (gone) removed += 1;
      }
      return removed;
    },
  };
}
