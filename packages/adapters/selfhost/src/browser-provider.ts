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
  type Page,
} from 'playwright-core';
import type {
  AccessibleNameSource,
  AuthWallKind,
  BrowserActionResult,
  BrowserExtractMode,
  BrowserExtractParams,
  BrowserLiveViewTicket,
  BrowserLocalNetworkMode,
  BrowserNewTabInfo,
  BrowserPageSnapshot,
  BrowserPointerPayload,
  BrowserProviderPort,
  BrowserScreenshotMetadata,
  BrowserSessionHandle,
  BrowserSessionMode,
  BrowserSessionStatus,
  BrowserSnapshotCard as CoreBrowserSnapshotCard,
  CreateBrowserSessionParams,
  IssueLiveViewTicketParams,
  SerializedBrowserState,
} from '@secondloop/core';
import {
  BROWSER_SCREENSHOT_MIME,
  isBlockedHostLikelyInternal,
  matchesAllowedDomain,
  normalizeHostname,
  registrableDomain,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { browserSessions } from '@secondloop/db/schema';
import { eq } from 'drizzle-orm';
import type { DockerEngine } from './docker.js';
import {
  classifyBrowserTarget,
  createLocalAccessController,
  type LocalAccessDecision,
  type LocalAccessRequest,
} from './browser-local-access.js';
import {
  createLiveViewTicketAuthority,
  type LiveViewTicketAuthority,
  type LiveViewTicketClaims,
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

export interface SelfhostBrowserProviderOptions {
  docker: DockerEngine;
  /** Browser image tag, e.g. `secondloop-browser-image:dev`. */
  image: string;
  /** Root secret for Live View ticket HMACs. */
  signingSecret: string;
  /** Global concurrent browser-session ceiling (1..8; default 2). Queues past it; never evicts. */
  maxConcurrency?: number;
  /** How long a queued `createSession` waits for a slot before failing (default 120s). */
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
   * Hosts that are normally SSRF-blocked but must be reachable for a controlled test/deploy
   * (e.g. `host.docker.internal`). Production leaves this empty so internal names stay blocked.
   */
  extraAllowedInternalHosts?: string[];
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
  runContext?: CreateBrowserSessionParams['runContext'];
  /** The profile/start URL the session was opened for, when one was given. */
  initialUrl?: string;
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
 */
export interface AuthWallDetection {
  kind: AuthWallKind;
  signals: string[];
  closable: boolean;
}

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
export function detectAuthWall(url: string): AuthWallDetection | null {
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
        if (style.opacity === '0') return false;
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
  const captchaFrame = qsa(doc, 'iframe').some((frame) => {
    const src = String(frame.getAttribute?.('src') ?? '').toLowerCase();
    if (!/geetest|captcha|recaptcha|hcaptcha|turnstile|challenges\.cloudflare/.test(src)) return false;
    return isVisible(frame);
  });
  const captchaWidget = qsa(doc, '[class],[id],[data-testid]').some((element) => {
    if (!isVisible(element)) return false;
    return /captcha|geetest|verify-?(?:code|box)|nc_container|nc-container|人机验证|验证码/.test(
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
    return { kind: 'captcha', signals, closable: false };
  }

  // 2) Drag-to-verify slider / puzzle.
  const sliderWidget = qsa(doc, '[class],[id],[data-testid]').some((element) => {
    if (!isVisible(element)) return false;
    return /slide-?verify|slider-?verify|verify-?slider|nc_iconfont|nc-container|drag-?verify|拼图|滑块/.test(
      haystackOf(element),
    );
  });
  const sliderText = /拖动滑块|滑动验证|按住滑块|拖动滑块完成拼图|slide to verify/i.test(bodyText);
  if (sliderWidget || sliderText) {
    if (sliderWidget) signals.push('slider:widget');
    if (sliderText) signals.push('slider:text');
    return { kind: 'slider', signals, closable: false };
  }

  // 3) In-site login modal / overlay: a dialog/fixed high-z container with login content. A QR
  //    login popup with a strong close control lands here as a closable `login_modal`, so the
  //    gateway's one-close-then-pause path is used instead of an unclosable `qr` verdict.
  const dialogCandidates = qsa(
    doc,
    '[role="dialog"], dialog, [class*="modal"],[class*="dialog"],[class*="login"],[class*="signin"],[class*="passport"],[class*="overlay"],[class*="mask"]',
  );
  for (const container of dialogCandidates) {
    if (!isVisible(container)) continue;
    const containerText = (textOf(container) || '').toLowerCase();
    const hasLoginWordInContainer = /登录|登陆|sign\s?in|log\s?in|密码|扫码/.test(containerText);
    const hasPasswordInput =
      qsa(container, 'input[type="password"]').length > 0 ||
      qsa(container, 'input[name*="password"]').length > 0;
    const hasQrInContainer = qsa(container, 'canvas, svg, img, [class], [id], [data-testid]').some(
      (element) => {
        if (!isVisible(element)) return false;
        return /qrcode|qr-code|qr_code|login-qr|scan-?login|扫码|二维码/.test(haystackOf(element));
      },
    );
    const role = String(container.getAttribute?.('role') ?? '');
    const tagName = String(container.tagName ?? '').toLowerCase();
    const style = styleOf(container);
    const zIndex = Number.parseInt(String(style?.zIndex ?? '0'), 10) || 0;
    const positioned = style !== null && (style.position === 'fixed' || style.position === 'absolute');
    const looksDialog = role === 'dialog' || tagName === 'dialog';
    const looksOverlay = /modal|dialog|overlay|mask|popup|passport/.test(haystackOf(container));
    const isOverlay = looksDialog || looksOverlay || (positioned && zIndex >= 50);
    // Only a real overlay (or one carrying a password field) counts as a modal; a bare
    // navigation `登录` link with a `login` class must never be mistaken for one.
    const isLoginModal = (hasPasswordInput && isOverlay) || (isOverlay && hasLoginWordInContainer);
    if (!isLoginModal) continue;
    const closable = strongCloseIn(container);
    // A pure QR challenge (no password field) with no close control is a forced scan-to-login
    // wall, not a dismissable modal; let the QR rule classify it.
    if (!hasPasswordInput && hasQrInContainer && !closable) continue;
    signals.push('login-modal');
    if (hasPasswordInput) signals.push('password-input');
    if (hasQrInContainer) signals.push('qr-in-modal');
    if (looksDialog) signals.push('dialog');
    if (positioned && zIndex >= 50) signals.push('high-z-overlay');
    if (closable) signals.push('close-control');
    return { kind: 'login_modal', signals, closable };
  }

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
    return { kind: 'qr', signals, closable: false };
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
  const wallByForm = hasPasswordField && loginWord && bodyShort;
  const wallByUrlForm = looksLoginUrl && hasPasswordField;
  const wallByUrlShort = looksLoginUrl && loginButton && bodyShort;
  if (wallByForm || wallByUrlForm || wallByUrlShort) {
    if (looksLoginUrl) signals.push('url:login');
    if (hasPasswordField) signals.push('password-input');
    if (loginButton) signals.push('login-button');
    if (loginWord) signals.push('login-text');
    return { kind: 'login_wall', signals, closable: false };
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
export interface AuthWallFrameSignal {
  url?: string;
  title?: string;
  text?: string;
}

export function detectAuthWallInFrames(
  frames: readonly AuthWallFrameSignal[] | undefined,
): AuthWallDetection | null {
  if (frames === undefined || frames.length === 0) return null;
  const authUrl =
    /(?:^|[/?#&=._-])(login|signin|sign-in|sign_in|logon|passport|auth|sso|oauth|verify|account)(?:[/?#&=._-]|$)/i;
  const loginCopy =
    /登录|登陆|sign\s?in|log\s?in|password|密码|continue with|verify your identity|authentication required/i;
  for (const frame of frames) {
    const frameUrl = String(frame.url ?? '');
    const frameText = `${frame.title ?? ''} ${frame.text ?? ''}`;
    if (authUrl.test(frameUrl) && loginCopy.test(frameText)) {
      return { kind: 'login_wall', signals: ['frame:auth', 'frame:login-text'], closable: false };
    }
  }
  return null;
}

/**
 * The browser-context half of the single deterministic dismiss attempt (Issue #25 Cap2).
 *
 * Top-level and exportable for the same reason as `detectAuthWall`: Playwright serializes it
 * into the page and unit tests run it against a DOM. It scans only real login overlays (the same
 * `isOverlay` judgement `detectAuthWall` uses, so it never clicks a nav login/close button), and
 * for each strong close control climbs to the nearest `button`/`a`/`[role=button]` or dispatches
 * a synthetic bubbling click — an SVG icon has no `.click()`. A candidate that cannot be clicked
 * is skipped (`continue`) rather than aborting the whole pass.
 */
export function dismissAuthWallInPage(): boolean {
  const g = globalThis as unknown as { document?: any };
  const doc = g.document;
  if (doc === null || doc === undefined) return false;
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
        if (style.opacity === '0') return false;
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
    } catch {
      // Ignore attribute-access failures.
    }
    return parts.join(' ').toLowerCase();
  };
  const containers = qsa(
    doc,
    '[role="dialog"], dialog, [class*="modal"],[class*="dialog"],[class*="login"],[class*="signin"],[class*="passport"],[class*="overlay"],[class*="mask"]',
  );
  for (const container of containers) {
    if (!isVisible(container)) continue;
    const containerText = (textOf(container) || '').toLowerCase();
    const hasLogin =
      /登录|登陆|sign\s?in|log\s?in|密码|扫码/.test(containerText) ||
      qsa(container, 'input[type="password"]').length > 0;
    if (!hasLogin) continue;
    // Reuse the detector's overlay judgement so a header/nav `close` control is never clicked.
    const role = String(container.getAttribute?.('role') ?? '');
    const tagName = String(container.tagName ?? '').toLowerCase();
    const style = styleOf(container);
    const zIndex = Number.parseInt(String(style?.zIndex ?? '0'), 10) || 0;
    const positioned = style !== null && (style.position === 'fixed' || style.position === 'absolute');
    const looksDialog = role === 'dialog' || tagName === 'dialog';
    const looksOverlay = /modal|dialog|overlay|mask|popup|passport/.test(haystackOf(container));
    const isOverlay = looksDialog || looksOverlay || (positioned && zIndex >= 50);
    if (!isOverlay) continue;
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
      // Climb to a real clickable ancestor: an `<svg class="icon-close">` has no `.click()`.
      let target = element;
      let node = element;
      while (node !== null && node !== undefined && node.nodeType === 1) {
        const nodeTag = String(node.tagName ?? '').toLowerCase();
        const nodeRole = String(node.getAttribute?.('role') ?? '').toLowerCase();
        if (nodeTag === 'button' || nodeTag === 'a' || nodeRole === 'button') {
          target = node;
          break;
        }
        node = node.parentElement;
      }
      try {
        if (typeof target.click === 'function') {
          target.click();
          return true;
        }
      } catch {
        // Fall through to the synthetic event below.
      }
      try {
        const MouseCtor =
          win.MouseEvent ?? (globalThis as unknown as { MouseEvent?: any }).MouseEvent;
        if (typeof target.dispatchEvent === 'function' && typeof MouseCtor === 'function') {
          target.dispatchEvent(new MouseCtor('click', { bubbles: true, cancelable: true }));
          return true;
        }
      } catch {
        // A hostile/immutable node: try the next candidate instead of aborting the whole pass.
      }
      // This candidate could not be clicked; keep scanning rather than giving up.
      continue;
    }
  }
  return false;
}

export interface SelfhostBrowserProvider extends BrowserProviderPort {
  /** Trusted-layer escape hatch: the live Playwright page for a session (Live View / tests). */
  pageFor(sessionId: string): Promise<Page | null>;
  /** Trusted-layer escape hatch: the live Playwright context for a session. */
  contextFor(sessionId: string): Promise<BrowserContext | null>;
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
   * The suspended-takeover queue: live sessions parked in `awaiting_human_login`. They keep
   * their container but hold no running slot; the Live View completion routes resume them.
   */
  listSuspendedSessions(): SuspendedBrowserSession[];
  /** Create a session, waiting in the concurrency queue instead of failing when the pool is full. */
  createSession(
    params: CreateBrowserSessionParams,
    options?: CreateBrowserSessionOptions,
  ): Promise<BrowserSessionHandle>;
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
    options?: { targetUrl?: string },
  ): Promise<void>;
}

export interface ExportStateOptions {
  /** Target site URL the state is being saved for (defaults to the active page URL). */
  targetUrl?: string;
  /** Explicit profile scope; when present only these domains are exported. */
  allowedDomains?: readonly string[];
}

export interface BrowserStateScope {
  allowedDomains?: readonly string[];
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
  const allowedDomains = scope.allowedDomains ?? [];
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
  const inScope = (rawHost: string): boolean => {
    const host = normalizeHostname(rawHost);
    if (host === '') return false;
    // An explicit profile/step scope is authoritative: a targetUrl never widens it.
    if (allowedDomains.length > 0) return matchesAllowedDomain(host, allowedDomains);
    const rd = registrableDomain(host);
    return rd !== null && targetDomains.has(rd);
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

/**
 * Dotted IPv4 form of an IPv4-mapped IPv6 literal (`::ffff:169.254.169.254` or its hex pair
 * `::ffff:a9fe:a9fe`), or `null` when the address is not an IPv4-mapped literal.
 *
 * `normalizeHostname` keeps the literal form, so this is the only place that has to understand
 * the mapping. Both the dotted and the compressed-hex spellings must resolve to the same IPv4
 * address, otherwise a mapped cloud-metadata address slips past the link-local check.
 */
function ipv4MappedDotted(host: string): string | null {
  const match = /^(?:::ffff:|0:0:0:0:0:ffff:)(.+)$/u.exec(host);
  if (match === null) return null;
  const tail = match[1] ?? '';
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(tail)) return tail;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(tail);
  if (hex === null) return null;
  const high = Number.parseInt(hex[1] ?? '0', 16);
  const low = Number.parseInt(hex[2] ?? '0', 16);
  return `${String(high >> 8)}.${String(high & 0xff)}.${String(low >> 8)}.${String(low & 0xff)}`;
}

/** Private, loopback, link-local, CGNAT or unspecified IPv4 space. */
function isPrivateOrMetadataIpv4(address: string): boolean {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const a = parts[0] ?? -1;
  const b = parts[1] ?? -1;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  return false;
}

/**
 * True when an address is cloud metadata / link-local (and, for IPv4-mapped IPv6 literals,
 * any mapped private space). Used to refuse a `.local`/`.internal` host or IP literal before
 * the operator is prompted, so a domain resolving to `169.254.169.254` — in dotted, compressed
 * hex, or `::ffff:` mapped form — is hard-blocked instead of being grantable.
 */
export function isMetadataLinkLocal(address: string): boolean {
  const host = normalizeHostname(address);
  if (host === '') return false;
  if (host === 'fd00:ec2::254') return true;
  const mapped = ipv4MappedDotted(host);
  if (mapped !== null) return isPrivateOrMetadataIpv4(mapped);
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((part) => /^\d{1,3}$/u.test(part))) {
    // Plain IPv4 literals keep the narrow metadata-only rule so LAN/loopback literals remain
    // grantable through the local-access flow rather than being mislabelled metadata.
    return Number(parts[0]) === 169 && Number(parts[1]) === 254;
  }
  if (host.includes(':')) {
    // Legacy IPv4-compatible forms (`::a9fe:a9fe`) that the strict mapped parser above rejects.
    const match = /([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(host);
    if (match !== null && (host.includes('::ffff:') || host.startsWith('::'))) {
      const high = Number.parseInt(match[1] ?? '0', 16);
      return ((high >> 8) & 0xff) === 169 && (high & 0xff) === 254;
    }
  }
  return false;
}

function isIpLiteralHost(host: string): boolean {
  const normalized = normalizeHostname(host);
  if (normalized.includes(':')) return true;
  const parts = normalized.split('.');
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/u.test(part));
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
  }
  interface SlotWaiter {
    settled: boolean;
    priority: boolean;
    resolve: (lease: SlotLease) => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
    signal?: AbortSignal;
    onAbort?: () => void;
  }
  const heldSlots = new Set<string>();
  const slotWaiters: SlotWaiter[] = [];
  const sessionLeases = new Map<string, SlotLease>();
  const resumingSessions = new Map<string, Promise<void>>();
  const resumeAbortControllers = new Map<string, AbortController>();
  let nextSlotId = 0;

  function makeLease(): SlotLease {
    nextSlotId += 1;
    const lease: SlotLease = { id: `slot-${String(nextSlotId)}`, released: false };
    heldSlots.add(lease.id);
    return lease;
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
      waiter.resolve(makeLease());
    }
  }

  function acquireSlot(
    params: { priority?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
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
      };
      const timeoutMs = params.timeoutMs;
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (waiter.settled) return;
          waiter.settled = true;
          cleanupWaiter(waiter);
          const index = slotWaiters.indexOf(waiter);
          if (index >= 0) slotWaiters.splice(index, 1);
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
    });
  }

  function releaseLease(lease: SlotLease): void {
    if (lease.released) return;
    lease.released = true;
    heldSlots.delete(lease.id);
    for (const [sessionId, current] of sessionLeases) {
      if (current === lease) sessionLeases.delete(sessionId);
    }
    pumpSlotWaiters();
  }

  function attachLease(sessionId: string, lease: SlotLease): void {
    if (!lease.released) sessionLeases.set(sessionId, lease);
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
  const maxConcurrency = Math.min(8, Math.max(1, Math.floor(options.maxConcurrency ?? 2)));
  const queueTimeoutMs = Math.max(1, options.queueTimeoutMs ?? 120_000);
  const connectOverCDP =
    options.connectOverCDP ?? ((wsUrl: string) => chromium.connectOverCDP(wsUrl));
  const snapshotElementCap = Math.max(1, Math.floor(options.snapshotElementCap ?? 300));
  const axSummaryMaxChars = Math.max(200, Math.floor(options.axSummaryMaxChars ?? 3_000));
  const cdpReadyTimeoutMs = options.cdpReadyTimeoutMs ?? 20_000;
  const tickets: LiveViewTicketAuthority = createLiveViewTicketAuthority({
    signingSecret: options.signingSecret,
  });
  const exemptions = new Set(
    (options.extraAllowedInternalHosts ?? []).map((host) => normalizeHostname(host)),
  );

  const envBlockedPorts = (process.env.SECONDLOOP_BROWSER_BLOCKED_LOCAL_PORTS ?? '')
    .split(',')
    .map((entry) => Number(entry.trim()))
    .filter((entry) => Number.isInteger(entry) && entry > 0 && entry <= 65535);
  const staticBlockedPorts = new Set<number>([
    ...DEFAULT_BLOCKED_LOCAL_PORTS,
    ...(options.blockedLocalPorts ?? []),
    ...envBlockedPorts,
  ]);
  /** Infrastructure ports plus every live session's dynamic host CDP port. */
  function blockedPorts(): number[] {
    const ports = new Set<number>(staticBlockedPorts);
    for (const record of sessions.values()) {
      if (record.hostPort > 0) ports.add(record.hostPort);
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

  function isExempt(host: string): boolean {
    return exemptions.has(host);
  }

  /**
   * Resolve a host and refuse it if *any* A/AAAA record is internal.
   *
   * The lexical check alone cannot see a public name pointing at `127.0.0.1` (DNS
   * rebinding) or at `169.254.169.254` (`*.nip.io`). Every intercepted request and every
   * navigation runs through here, so the answer comes from the resolver rather than the
   * string. Unresolvable hosts fail closed: they could not be reached anyway.
   */
  async function resolveAndCheckHost(
    host: string,
  ): Promise<{ ok: true } | { ok: false; detail: string }> {
    if (isExempt(host)) return { ok: true };
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await (options.resolveHost?.(host) ??
        lookup(host, { all: true, verbatim: true }));
    } catch (error) {
      return { ok: false, detail: `unresolved (${error instanceof Error ? error.message : String(error)})` };
    }
    if (addresses.length === 0) return { ok: false, detail: 'no addresses' };
    for (const entry of addresses) {
      if (isBlockedHostLikelyInternal(entry.address)) {
        return { ok: false, detail: `resolves to internal address ${entry.address}` };
      }
    }
    return { ok: true };
  }

  /**
   * Domain-form local/private hosts (`.local`, `.internal`, `.home.arpa`, single-label names)
   * are grantable, but must never be allowed to resolve to a cloud metadata address.
   * `*.localhost` is browser-defined loopback and skips DNS; IP literals are checked directly.
   */
  async function localHostResolvesToMetadata(host: string): Promise<boolean> {
    if (isExempt(host)) return false;
    if (host === 'localhost' || host.endsWith('.localhost')) return false;
    if (isIpLiteralHost(host)) return isMetadataLinkLocal(host);
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await (options.resolveHost?.(host) ??
        lookup(host, { all: true, verbatim: true }));
    } catch {
      return false;
    }
    return addresses.some((entry) => isMetadataLinkLocal(entry.address));
  }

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
    const exempt = isExempt(host);

    // Hard blocks (metadata, internal service names, infrastructure ports on internal or
    // host-interface addresses) are decided before anything else and never reach the operator.
    let preClass: 'hard_block' | 'local_private' | 'public' = 'public';
    if (!exempt) {
      preClass = classifyBrowserTarget({
        url: rawUrl,
        mode: localAccess.mode,
        portBlacklist: blockedPorts(),
        hostInterfaceIps: hostInterfaceIps(),
      });
      if (preClass === 'hard_block') {
        return {
          allowed: false,
          reason: 'blocked_host',
          url: rawUrl,
          message: `禁止访问该地址：${rawUrl}（属于禁止访问的协议、云元数据、内部服务名或本机基础设施端口，不可放行）`,
        };
      }
      if (preClass === 'public') {
        // DNS rebinding check runs before the scope check, so a public name that resolves
        // into a private range is always reported as blocked_host.
        const resolved = await resolveAndCheckHost(host);
        if (!resolved.ok) {
          return {
            allowed: false,
            reason: 'blocked_host',
            url: rawUrl,
            message: `禁止访问该地址：${host}（解析到内网地址，${resolved.detail}）`,
          };
        }
      } else if (await localHostResolvesToMetadata(host)) {
        // A domain-form local/private host must never be grantable if it resolves to the
        // cloud metadata range.
        return {
          allowed: false,
          reason: 'blocked_host',
          url: rawUrl,
          message: `禁止访问该地址：${host}（解析到云元数据地址，安全策略硬阻断）`,
        };
      }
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

    if (!exempt && preClass === 'local_private') {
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
      targetClass: exempt || preClass === 'public' ? 'public' : 'local_private',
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
      record.pages.delete(tabId);
      if (record.activeTabId === tabId) {
        const next = [...record.pages.entries()].at(-1);
        if (next !== undefined) {
          record.activeTabId = next[0];
          record.page = next[1];
        }
      }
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
    emitActivePage(record, page);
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

      if (isExempt(host)) {
        if (
          isDocument &&
          record.handle.allowedDomains.length > 0 &&
          !matchesAllowedDomain(host, record.handle.allowedDomains)
        ) {
          return false;
        }
        return true;
      }

      // Hard blocks and an explicit operator scope are decided before any local-access pause.
      const preClass = classifyBrowserTarget({
        url,
        mode: localAccess.mode,
        portBlacklist: blockedPorts(),
        hostInterfaceIps: hostInterfaceIps(),
      });
      if (preClass === 'hard_block') return false;
      if (preClass === 'public') {
        // Resolved-IP check on every public request: the lexical test above cannot see a
        // public name that resolves into a private range.
        const resolved = await resolveAndCheckHost(host);
        if (!resolved.ok) return false;
      }
      if (
        isDocument &&
        record.handle.allowedDomains.length > 0 &&
        !matchesAllowedDomain(host, record.handle.allowedDomains)
      ) {
        return false;
      }
      if (preClass === 'local_private') {
        if (await localHostResolvesToMetadata(host)) return false;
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

  async function releaseInternal(sessionId: string, reason: string): Promise<void> {
    const record = sessions.get(sessionId);
    if (record === undefined) {
      // A reaper or idle release may already be tearing this one down; wait for it so a
      // caller (or process exit) does not race the container removal.
      await releasing.get(sessionId)?.catch(() => undefined);
      return;
    }
    if (record.closing) {
      await releasing.get(sessionId)?.catch(() => undefined);
      return;
    }
    record.closing = true;
    sessions.delete(sessionId);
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
    const task = (async () => {
      // Withdraw every loopback relay before the browser goes away, so a released session
      // cannot leave a host port reachable from a container nobody is watching.
      await revokeRelays(record).catch(() => undefined);
      // Close the Playwright connection first so the CDP websocket drops before the container
      // is stopped; then stop the container (graceful) and remove it.
      await record.browser.close().catch(() => undefined);
      await options.docker.stopContainer(record.containerId, 5).catch(() => undefined);
      await options.docker.removeContainer(record.containerId).catch(() => undefined);
      await persistStatus(sessionId, 'closed', true);
    })().finally(() => releasing.delete(sessionId));
    releasing.set(sessionId, task);
    await task;
    void reason;
  }

  async function buildContext(
    browser: Browser,
    viewport: { width: number; height: number },
    initialState: SerializedBrowserState | undefined,
    allowedDomains: readonly string[],
  ): Promise<BrowserContext> {
    const contextOptions: Parameters<Browser['newContext']>[0] = { viewport };
    if (initialState !== undefined) {
      // `SerializedBrowserState.storageState` is the same payload Playwright emits; the
      // core type widens cookie fields to `Record<string, unknown>` on purpose (zero Node
      // dependency), so re-narrow it here where the concrete Playwright shape is required.
      contextOptions.storageState = initialState.storageState as unknown as typeof contextOptions.storageState;
    }
    const context = await browser.newContext(contextOptions);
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
  ): Promise<BrowserSessionHandle> {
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

    const containerId = await options.docker.createContainer(containerName, {
      image: options.image,
      workspaceDir: '/opt/browser-image',
      env: { BROWSER_CDP_TOKEN: cdpToken },
      user: options.containerUser ?? '10001',
      memoryMb: options.memoryMb ?? 1024,
      cpus: options.cpus ?? 1,
      pidsLimit: options.pidsLimit ?? 256,
      mounts: [],
      ...(networkName === undefined ? {} : { network: networkName }),
      shmSizeMb: options.shmSizeMb ?? 512,
      exposedPorts: ['9223/tcp'],
      // The browser's CDP is reachable only from host loopback; a Skill container cannot
      // route to 127.0.0.1 on the host, so it cannot speak CDP directly.
      portBindings: { '9223/tcp': { hostIp: '127.0.0.1' } },
      labels: {
        'secondloop.role': 'browser-session',
        'secondloop.session': sessionId,
      },
    });

    let browser: Browser | undefined;
    try {
      await options.docker.startContainer(containerId);
      const runtime = await waitForRuntime(containerId);
      const hostPort = runtime;
      const wsUrl = await waitForCdp(hostPort, cdpToken, Date.now() + cdpReadyTimeoutMs);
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

      const viewport = params.viewport ?? { width: 1280, height: 800 };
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
      const context = await buildContext(browser, viewport, scopedInitialState, params.allowedDomains);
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
        ...(params.runContext === undefined ? {} : { runContext: params.runContext }),
        ...(params.initialUrl === undefined ? {} : { initialUrl: params.initialUrl }),
        relayPorts: new Set<number>(),
        relayPromises: new Map<number, Promise<void>>(),
        bootstrapPages: new WeakSet<Page>(),
        bootstrapInFlight: 0,
      };
      await installRouteGuard(record);
      sessions.set(sessionId, record);
      attachLease(sessionId, lease);

      if (params.initialUrl !== undefined && params.initialUrl !== '') {
        await navigate(record, params.initialUrl);
      }
      await persistInsert(handle, params.runContext);
      return handle;
    } catch (error) {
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
        await sleep(150);
      }
      throw new Error('browser container did not publish a CDP host port');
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
    let authWall: BrowserPageSnapshot['authWall'];
    try {
      const detected = (await page.evaluate(detectAuthWall, main.url)) as AuthWallDetection | null;
      if (detected !== null && detected !== undefined) authWall = detected;
    } catch {
      // Deterministic detection is best-effort.
    }
    // Cross-origin fallback (Issue #25 P1 #3): when the main frame has no verdict, a login
    // iframe we already read via `page.frames()` may still carry the wall.
    if (authWall === undefined) {
      const frameWall = detectAuthWallInFrames(frames);
      if (frameWall !== null) authWall = frameWall;
    }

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
    maxConcurrency,

    setLocalAccessHandler(handler) {
      localAccess.setRequestHandler(handler);
    },

    async createSession(
      params: CreateBrowserSessionParams,
      createOptions?: CreateBrowserSessionOptions,
    ): Promise<BrowserSessionHandle> {
      const lease = await acquireSlot({
        ...(createOptions?.signal === undefined ? {} : { signal: createOptions.signal }),
        timeoutMs: createOptions?.timeoutMs ?? queueTimeoutMs,
      });
      try {
        return await createSessionInternal(params, lease);
      } catch (error) {
        releaseLease(lease);
        throw error;
      }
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
        if (previous !== 'awaiting_human_login') {
          record.suspendedAtMs = Date.now();
          // A human wait must never hold a running slot: release it synchronously so queued
          // creations can proceed while the operator works in Live View.
          releaseSessionLease(sessionId);
        }
        resumeAbortControllers.get(sessionId)?.abort();
        resumeAbortControllers.delete(sessionId);
        record.handle.status = status;
        touch(record);
        await persistStatus(sessionId, status, false);
        return;
      }
      if (previous === 'awaiting_human_login' && status === 'active') {
        for (;;) {
          const pending = resumingSessions.get(sessionId);
          if (pending === undefined) break;
          await pending;
          const latest = sessions.get(sessionId);
          if (latest === undefined || latest.closing || latest.handle.status === 'active') return;
          if (latest.handle.status !== 'awaiting_human_login') return;
        }
        const controller = new AbortController();
        resumeAbortControllers.set(sessionId, controller);
        const task = (async () => {
          let lease: SlotLease;
          try {
            lease = await acquireSlot({ priority: true, signal: controller.signal });
          } catch {
            return;
          }
          if (sessions.get(sessionId) !== record || record.closing) {
            releaseLease(lease);
            return;
          }
          attachLease(sessionId, lease);
          record.suspendedAtMs = undefined;
          record.handle.status = 'active';
          touch(record);
          await persistStatus(sessionId, 'active', false);
        })();
        resumingSessions.set(sessionId, task);
        try {
          await task;
        } finally {
          resumingSessions.delete(sessionId);
          resumeAbortControllers.delete(sessionId);
        }
        return;
      }
      record.suspendedAtMs = undefined;
      record.handle.status = status;
      touch(record);
      await persistStatus(sessionId, status, false);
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

    async exportState(
      sessionId: string,
      exportOptions?: ExportStateOptions,
    ): Promise<SerializedBrowserState> {
      const record = require(sessionId);
      touch(record);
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
      // P0-1: never export the whole context. An explicit profile / step scope exports only
      // its allowedDomains; an anonymous public-open session exports only the target site's
      // registrable domain (defaults to the active page URL the operator just logged in on).
      const allowedDomains = exportOptions?.allowedDomains ?? record.handle.allowedDomains;
      if (allowedDomains.length > 0) {
        return filterBrowserStateForScope(raw, { allowedDomains });
      }
      // A profile-bound human_login session (settings pre-login / re-login) may finish on a
      // third-party OAuth page; its own start URL decides the site scope so the site's
      // cookies are not lost and the OAuth page's credentials are not exported.
      const profileBoundStartUrl =
        record.handle.profileId !== undefined ? record.initialUrl : undefined;
      const targetUrl = exportOptions?.targetUrl ?? profileBoundStartUrl ?? record.page.url();
      return filterBrowserStateForScope(raw, { targetUrl });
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
      // drive session B even when both belong to the same actor.
      return tickets.consume(ticket, { sessionId, actorId, workspaceId });
    },

    verifyLiveViewTicket(ticket: string, sessionId: string): void {
      tickets.verify(ticket, { sessionId });
    },

    async goto(
      sessionId: string,
      url: string,
      timeoutMs?: number,
      waitUntil?: BrowserWaitUntil,
    ): Promise<BrowserActionResult> {
      return navigate(require(sessionId), url, timeoutMs, normalizeWaitUntil(waitUntil));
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
      const clicked = await record.page.evaluate(dismissAuthWallInPage).catch(() => false);
      touch(record);
      return clicked === true;
    },

    async click(sessionId: string, target: { ref?: string; selector?: string }): Promise<BrowserActionResult> {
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
      try {
        await locator.click({ timeout: 2_000 });
      } catch (error) {
        throw actionError(error, '点击');
      }
      // A click can open a new tab / popup (`target="_blank"`, OAuth window). Give it a moment
      // to register so the result can tell the agent about it immediately.
      let newTab: BrowserNewTabInfo | undefined;
      const deadline = Date.now() + 700;
      while (Date.now() < deadline) {
        const opened = [...record.pages.entries()].find(([tabId]) => !knownTabs.has(tabId));
        if (opened !== undefined) {
          const [tabId, openedPage] = opened;
          await openedPage.waitForLoadState('domcontentloaded', { timeout: 2_000 }).catch(() => undefined);
          newTab = {
            tabId,
            url: openedPage.url(),
            title: await openedPage.title().catch(() => ''),
          };
          break;
        }
        await sleep(50);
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
      try {
        await record.page.mouse.click(point.x, point.y);
      } catch (error) {
        throw actionError(error, '点击');
      }
      let newTab: BrowserNewTabInfo | undefined;
      const deadline = Date.now() + 700;
      while (Date.now() < deadline) {
        const opened = [...record.pages.entries()].find(([tabId]) => !knownTabs.has(tabId));
        if (opened !== undefined) {
          const [tabId, openedPage] = opened;
          await openedPage.waitForLoadState('domcontentloaded', { timeout: 2_000 }).catch(() => undefined);
          newTab = {
            tabId,
            url: openedPage.url(),
            title: await openedPage.title().catch(() => ''),
          };
          break;
        }
        await sleep(50);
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
      fillOptions?: { clear?: boolean; pressEnter?: boolean },
    ): Promise<BrowserActionResult> {
      const record = require(sessionId);
      touch(record);
      // Issue #26: same quick-fail preflight as click; bound the fill/type wait to 2s.
      const { locator } = locateTarget(record, target);
      await preflightAction(locator);
      try {
        if (fillOptions?.clear === false) {
          await locator.click({ timeout: 2_000 });
          await locator.pressSequentially(value);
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
      // Snapshot the pre-scroll content so `contentChanged` reflects this scroll, not the
      // page's baseline. A scroll pinned at the bottom of a dead page leaves both unchanged.
      const before = await page.evaluate(readScrollStateInPage, selector);
      for (let index = 0; index < maxScrolls; index += 1) {
        const step = await page.evaluate(
          (params: {
            direction: string;
            amount: number | null;
            selector: string | null;
          }) => {
            const g = globalThis as unknown as {
              document: any;
              innerHeight: number;
              scrollY: number;
              scrollTo(x: number, y: number): void;
              scrollBy(x: number, y: number): void;
            };
            const stepPx = params.amount ?? Math.floor(g.innerHeight * 0.9);
            if (params.selector !== null) {
              const element = g.document.querySelector(params.selector);
              if (element !== null) {
                if (params.direction === 'top') element.scrollTop = 0;
                else if (params.direction === 'bottom') element.scrollTop = element.scrollHeight;
                else if (params.direction === 'up') element.scrollTop -= stepPx;
                else element.scrollTop += stepPx;
                return {
                  scrollY: Number(element.scrollTop ?? 0),
                  scrollHeight: Number(element.scrollHeight ?? 0),
                  viewportHeight: Number(element.clientHeight ?? 0),
                };
              }
            }
            if (params.direction === 'top') g.scrollTo(0, 0);
            else if (params.direction === 'bottom') {
              g.scrollTo(0, Number(g.document.documentElement.scrollHeight ?? 0));
            } else if (params.direction === 'up') g.scrollBy(0, -stepPx);
            else g.scrollBy(0, stepPx);
            return {
              scrollY: Number(g.scrollY ?? 0),
              scrollHeight: Number(g.document.documentElement.scrollHeight ?? 0),
              viewportHeight: Number(g.innerHeight ?? 0),
            };
          },
          { direction, amount: amount ?? null, selector },
        );
        if (direction === 'bottom' && index < maxScrolls - 1) {
          await sleep(350);
          const after = await page.evaluate(scrollAtBottomInPage, selector);
          if (after.atBottom && after.scrollHeight <= step.scrollHeight) break;
        }
      }
      touch(record);
      // `final` reads the target element's own scroll position/height when a selector was
      // given (not the window's always-zero scrollY), so local scroll containers and virtual
      // lists fingerprint on real movement (Issue #23 P1-4).
      const final = await page.evaluate(readScrollStateInPage, selector);
      return {
        url: page.url(),
        title: await page.title().catch(() => ''),
        scrollY: final.scrollY,
        scrollHeight: final.scrollHeight,
        viewportHeight: final.viewportHeight,
        contentChanged:
          final.scrollHeight !== before.scrollHeight ||
          final.visibleSummary !== before.visibleSummary,
        visibleSummary: final.visibleSummary,
      };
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
      injectOptions?: { targetUrl?: string },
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
      if (pristine) {
        // Recreate the context with the scoped storage state so cookies, localStorage,
        // IndexedDB and sessionStorage are all present before the first navigation.
        const oldContext = record.context;
        const newContext = await buildContext(
          record.browser,
          record.handle.viewport,
          scoped,
          record.handle.allowedDomains,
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
      // next navigation.
      const cookies = (scoped.storageState.cookies ?? []) as unknown as Parameters<BrowserContext['addCookies']>[0];
      if (cookies.length > 0) await record.context.addCookies(cookies).catch(() => undefined);

      const storageByOrigin: Record<
        string,
        {
          localStorage: Array<{ name: string; value: string }>;
          sessionStorage: Record<string, string>;
        }
      > = {};
      for (const origin of scoped.storageState.origins ?? []) {
        const bucket = (storageByOrigin[origin.origin] ??= {
          localStorage: [],
          sessionStorage: {},
        });
        for (const entry of origin.localStorage ?? []) {
          bucket.localStorage.push({ name: entry.name, value: entry.value });
        }
      }
      for (const [origin, items] of Object.entries(scoped.sessionStorageByOrigin ?? {})) {
        const bucket = (storageByOrigin[origin] ??= {
          localStorage: [],
          sessionStorage: {},
        });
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
                localStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
                sessionStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
              };
              const bucket = byOrigin[g.location.origin];
              if (bucket === undefined) return;
              for (const entry of bucket.localStorage) {
                // Only empty slots: a value the page already wrote is newer than the snapshot.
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

      // IndexedDB: Playwright has no public API to seed an existing context, so a temporary
      // same-origin page (synthetic HTML fulfilled locally; never a real network request)
      // writes the records before the target page loads.
      for (const origin of scoped.storageState.origins ?? []) {
        const databases = origin.indexedDB as unknown;
        if (!Array.isArray(databases) || databases.length === 0) continue;
        await seedIndexedDb(record, origin.origin, databases).catch(() => undefined);
      }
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
