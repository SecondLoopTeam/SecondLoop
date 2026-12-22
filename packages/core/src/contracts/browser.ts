/**
 * Browser automation contracts shared by every adapter (self-hosted Chromium,
 * future managed cloud browsers) and by the control plane.
 *
 * Pure TypeScript only: no Node builtins, no third-party SDKs. `scripts/check-core-purity.mjs`
 * enforces this because the cloud control plane runs on workerd. Everything here is either a
 * closed union, an interface, or a small pure function over Web-standard globals.
 *
 * Trust boundary reminder: `SerializedBrowserState` is decrypted login material. It lives
 * only in the trusted control plane / gateway memory. It must never reach a Skill sandbox,
 * the browser UI, or a log line.
 */

// ---------------------------------------------------------------------------
// Closed status / mode unions
// ---------------------------------------------------------------------------

export type BrowserProfileStatus = 'pending_login' | 'active' | 'expired' | 'revoked';

export type BrowserSessionMode = 'automation' | 'human_login';

export type BrowserSessionStatus =
  | 'creating'
  | 'active'
  | 'awaiting_human_login'
  | 'releasing'
  | 'closed'
  | 'failed';

/**
 * Which backend produced a session. Kept on the handle so the control plane and the metering
 * layer can tell a self-hosted container from a managed-cloud session without downcasting.
 */
export type BrowserProviderKind =
  | 'selfhost_playwright'
  | 'cloud_hyperbrowser'
  | 'cloud_browserbase'
  | 'cloud_steel';

// ---------------------------------------------------------------------------
// Serialized 4/4 state
// ---------------------------------------------------------------------------

/**
 * The full browser login snapshot: HttpOnly cookies, `localStorage`, `sessionStorage` and
 * IndexedDB (including custom `keyPath` stores).
 *
 * `storageState` mirrors Playwright's `storageState({ indexedDB: true })` payload exactly so
 * it can be handed to `browser.newContext({ storageState })` without a translation layer.
 * `sessionStorage` is not part of that payload by spec, so it is captured separately per
 * origin and reinjected through an init script on restore.
 */
export interface SerializedBrowserState {
  schemaVersion: 1;
  /** Playwright `storageState({ indexedDB: true })` structured payload. */
  storageState: {
    cookies: Array<Record<string, unknown>>;
    origins: Array<{
      origin: string;
      localStorage?: Array<{ name: string; value: string }>;
      indexedDB?: Array<Record<string, unknown>>;
    }>;
  };
  /** Keys are full origins, e.g. "https://app.example.com", not bare hostnames. */
  sessionStorageByOrigin: Record<string, Record<string, string>>;
  capturedAt: string;
}

// ---------------------------------------------------------------------------
// Profiles / sessions / live view / snapshots
// ---------------------------------------------------------------------------

export interface BrowserProfileSummary {
  id: string;
  workspaceId: string;
  ownerActorId: string;
  profileKey: string;
  displayName: string;
  startUrl: string;
  /** Exact domain or `*.example.com` subdomain rule; enforced on every navigation. */
  allowedDomains: string[];
  status: BrowserProfileStatus;
  /** Managed-cloud profile id, when the backend persists state remotely. */
  remoteProfileRef?: string;
  stateVersion: number;
  lastVerifiedAt?: string;
  expiresAt?: string;
  updatedAt: string;
}

export interface BrowserSessionHandle {
  sessionId: string;
  providerKind: BrowserProviderKind;
  workspaceId: string;
  ownerActorId: string;
  profileId?: string;
  mode: BrowserSessionMode;
  status: BrowserSessionStatus;
  allowedDomains: string[];
  viewport: { width: number; height: number };
  /** Container id or remote session id. Audit/billing only — never handed to a Skill. */
  providerSessionRef: string;
  createdAt: string;
  expiresAt: string;
}

export interface BrowserLiveViewTicket {
  ticket: string;
  sessionId: string;
  /** Same-origin iframe URL, e.g. `/api/browser/sessions/:id/live-view?ticket=...`. */
  embedUrl: string;
  expiresAt: string;
  interactive: boolean;
}

/**
 * The kinds of authentication wall a deterministic detector can recognise (Issue #25 Cap2).
 *
 * `login_wall`: the whole page/route is a login gate. `login_modal`: an in-site dialog/overlay
 * asks to log in while content sits behind it. `captcha`: a verification challenge blocks the
 * page. `qr`: a scan-to-login QR code is shown. `slider`: a drag-to-verify slider is shown.
 */
export type AuthWallKind = 'login_wall' | 'login_modal' | 'captcha' | 'qr' | 'slider';

/**
 * Detector confidence for an auth-wall verdict (Issue #57 M5).
 *
 * `high` = explicit challenge widget/frame or in-frame verification copy; `medium` =
 * body-text only on a short page; `low` = the geometric main-frame heuristic.
 */
export type AuthWallConfidence = 'high' | 'medium' | 'low';

/**
 * One deterministic auth-wall verdict carried by a browser snapshot {@link BrowserPageSnapshot.authWall}.
 *
 * Present only when a wall was detected from URL/DOM signals (not from the model). `signals`
 * names the concrete cues, `closable` is true only when a strong in-container close control
 * exists, and the Issue #57 M5 fields add how confidently / which vendor / which frame it came
 * from. Additive only: existing `kind`/`signals`/`closable` semantics are unchanged.
 */
export interface AuthWallInfo {
  kind: AuthWallKind;
  signals: string[];
  closable: boolean;
  /** Detector confidence (Issue #57 M5). Absent on older providers; treat as `high`. */
  confidence?: AuthWallConfidence;
  /** Recognised challenge vendor family, when the detector identified one. */
  vendor?: string;
  /** Cross-origin challenge frame URL the verdict came from, when applicable. */
  frameUrl?: string;
}

/**
 * Where an element's accessible name came from (Issue #30), following the accname order.
 *
 * `text` means the name is just the element's own text — an unlabeled icon keeps its raw
 * text and never pretends to carry a semantic label.
 */
export type AccessibleNameSource =
  | 'aria-labelledby'
  | 'aria-label'
  | 'label'
  | 'alt'
  | 'title'
  | 'svg-title'
  | 'placeholder'
  | 'testid'
  | 'value'
  | 'text';

/**
 * One metric/label pair extracted from a card (Issue #30).
 *
 * Labels come only from page-provided semantics; when none exist the metric is reported
 * honestly with `label: null` / `labelSource: 'none'` / `paired: false` rather than guessed.
 */
export interface BrowserSnapshotMetric {
  label: string | null;
  labelSource:
    | 'aria-label'
    | 'aria-labelledby'
    | 'title'
    | 'alt'
    | 'svg-title'
    | 'label'
    | 'sibling-text'
    | 'none';
  /** Raw value text, e.g. "5883" or "12.4万". */
  value: string;
  /** True when label and value come from the same minimal container. */
  paired: boolean;
}

/** One card/list item in a structured snapshot (Issue #30, site-agnostic grouping). */
export interface BrowserSnapshotCard {
  title: string;
  text: string;
  href?: string;
  metrics?: BrowserSnapshotMetric[];
  /** Accessible names of icon-like elements inside the card (no visible text of their own). */
  labels?: string[];
  /** How the group was identified: semantic markup, repeated structure, or class hint. */
  groupBy?: 'semantic' | 'repeated' | 'class-hint';
  /** Temporary element ref of the card root, when it is an interactive element. */
  ref?: string;
}

/** Structured page snapshot returned by the `browser_snapshot` tool. */
export interface BrowserPageSnapshot {
  url: string;
  title: string;
  /** Readable text / accessibility summary, bounded to the per-tool output budget. */
  accessibilityTree: string;
  /** Interactive elements carrying stable temporary refs (e1, e2, …). */
  elements: Array<{
    ref: string;
    role: string;
    name: string;
    tag: string;
    inputType?: string;
    /** Where `name` came from; absent on older providers and treated as `'text'`. */
    nameSource?: AccessibleNameSource;
    /** Raw aria-label when it differs from `name`. */
    ariaLabel?: string;
    /** Raw title attribute when non-empty and different from `name`. */
    title?: string;
    /**
     * Bounding box in CSS viewport pixels (Issue #26). Relative to the top-left of the
     * current viewport; when the snapshot is taken as a full-page capture the provider adds
     * the scroll offset so the rect lines up with the full-page image instead.
     */
    rect?: { x: number; y: number; width: number; height: number };
    /** Whether the element currently intersects the visible viewport. */
    inViewport?: boolean;
    /** Whether the element is actually visible (not `display:none`, `visibility:hidden`, zero-size). */
    visible?: boolean;
    /** Description of the upper element that hit-tests over this one, when it is covered. */
    obscuredBy?: string;
    /** False when the element cannot be reached by `ref` (e.g. inside a cross-origin frame). */
    clickable?: boolean;
    /** Serialized frame path identifying a same-origin/accessible iframe; absent for the main frame. */
    frame?: string;
  }>;
  /**
   * Snapshot generation identifier (Issue #26). Refs belong to one generation; a click
   * carrying a ref from an older snapshot fails fast with a "请先重新获取页面快照" diagnosis.
   */
  snapshotId?: string;
  /** Optional viewport screenshot, base64-encoded. */
  screenshotBase64?: string;
  /**
   * Deterministic auth-wall signal (Issue #25 Cap2), set by the provider's snapshot builder.
   *
   * Present only when a login wall / modal / captcha / QR / slider was detected from
   * URL/DOM signals that do not depend on the model being able to see. `signals` names the
   * concrete cues that fired; `closable` is true only when a strong in-container close
   * control exists, so the gateway may try to dismiss it once before pausing for a human.
   */
  authWall?: AuthWallInfo;
}

/**
 * One row in the Live Watch log stream (Issue #25 Cap4).
 *
 * The overlay and the execution-record drawer share this shape, both derived from the same
 * `canvas_events` stream — there is no second channel. `phase` is an operator-facing stage
 * label, `summaryZh` the one-line action, `detailZh` an optional longer (already de-identified)
 * explanation. `status` distinguishes a completed action from a failed one.
 */
export interface LiveLogEntry {
  /** Event timestamp (epoch ms). */
  ts: number;
  /** Operator-facing stage label (e.g. 执行操作 / 分析中). */
  phase: string;
  /** Browser/tool name, when the entry describes a concrete tool action. */
  tool?: string;
  status: 'ok' | 'fail';
  /** One-line Chinese action summary. */
  summaryZh: string;
  /** Optional longer Chinese detail, already free of engineering tokens. */
  detailZh?: string;
}

/**
 * The kinds of human intervention a browser step can park on.
 *
 * `browser_login`: a login wall, 2FA prompt, QR scan or CAPTCHA needs the operator in the
 * Live View. `local_network_access`: a self-hosted run wants to reach a loopback/LAN origin
 * and needs an explicit allow/deny decision. `sensitive_action`: an irreversible write is
 * about to run and needs confirmation. `account_selection`: an unbound browser step targets a
 * site with two or more account environments and needs the operator to pick one (Issue #47 3A).
 * `challenge`: a deterministic slider/captcha "安全验证" handoff (Issue #57 M5), surfaced as an
 * amber takeover bar distinct from the blue login flow.
 */
export type BrowserCheckpointKind =
  | 'browser_login'
  | 'local_network_access'
  | 'sensitive_action'
  | 'account_selection'
  | 'challenge';

/**
 * Fields every browser checkpoint carries, regardless of why it paused.
 *
 * `checkpointId` is optional on the wire only for backwards compatibility with checkpoints
 * persisted before the unified protocol; the gateway always populates it so concurrent or
 * successive pauses on the same session never collide.
 */
export interface BrowserCheckpointBase {
  checkpointKind: BrowserCheckpointKind;
  /** Unique id for this pause, used to route a decision back to the waiting tool call. */
  checkpointId?: string;
  browserSessionId: string;
  /** Run / step node / attempt the checkpoint belongs to, so the control plane can publish
   * a canvas `checkpoint_waiting` event against the right card. */
  runId: string;
  nodeId: string;
  /**
   * Per-item identity of the job (Issue #52 stage B review P0-4). Two items of one node both
   * run attempt 1, so without it an operator decision aimed at one item's pause could release
   * its sibling's browser.
   */
  itemKey?: string;
  attempt: number;
  /** Human-friendly name of the step the checkpoint belongs to, for the drawer's heading. */
  stepLabel?: string;
  reason: string;
  currentUrl?: string;
  /** Registrable site domain (e.g. `douyin.com`) the pause concerns, when known. */
  siteDomain?: string;
  /** How long the backend will wait for a human decision before releasing the container, in seconds. */
  waitTimeoutSec?: number;
  /** ISO timestamp of when that wait window closes, so the drawer can count down precisely. */
  deadlineAt?: string;
  /** `true` once the online wait window elapsed and the browser container was released; the
   * checkpoint then stays pending until the operator answers later and resumes the step. */
  suspended?: boolean;
  profileKey?: string;
}

/**
 * The structured payload the gateway publishes as a `checkpoint_waiting` event when the page
 * hits a login wall, 2FA prompt or CAPTCHA and the Skill calls `request_human_login`.
 */
export interface BrowserLoginCheckpointVariant extends BrowserCheckpointBase {
  checkpointKind: 'browser_login';
  /** The profile's configured login entry URL, so the drawer can show "去登录" guidance. */
  loginUrl?: string;
  /** The profile's display name, so the operator knows which account to log into. */
  profileDisplayName?: string;
  /** Operator-facing hint passed through from `request_human_login`, in plain Chinese. */
  hint?: string;
}

/**
 * A self-hosted run wants to navigate to a loopback/LAN origin and needs the operator to
 * choose allow-once / allow-and-remember / deny.
 */
export interface LocalNetworkAccessCheckpoint extends BrowserCheckpointBase {
  checkpointKind: 'local_network_access';
  /** Exact normalized origin, e.g. `http://localhost:3000`. */
  origin: string;
  host: string;
  port: number;
  /** URL scheme, e.g. `http:` or `https:`. */
  protocol: string;
}

/** An irreversible write action is about to run and needs operator confirmation. */
export interface SensitiveActionCheckpoint extends BrowserCheckpointBase {
  checkpointKind: 'sensitive_action';
  /** Short action summary, e.g. "点击「确认支付」". */
  action: string;
  /** Site the action targets, when known. */
  targetSite?: string;
  /** Why the agent believes the action is needed, in plain Chinese. */
  intent?: string;
  /** Visible label / selector summary of the element that would be clicked. */
  elementSummary?: string;
}

/**
 * One account the operator can pick from when an unbound browser step pauses on a
 * multi-account site (Issue #47 3A). Metadata only — never login state.
 */
export interface AccountSelectionCandidate {
  profileKey: string;
  alias: string;
  status: 'active' | 'expired' | 'pending_login';
  legacyAuto?: boolean;
  description?: string;
}

/**
 * An unbound browser step targets a site with >= 2 account environments and must not silently
 * pick one. The operator chooses a candidate; the chosen `profileKey` is returned as
 * `selectedProfileKey` on `resolveInterruption` (Issue #47 3A runtime fail-closed).
 */
export interface AccountSelectionCheckpoint extends BrowserCheckpointBase {
  checkpointKind: 'account_selection';
  /** The real accounts the operator can choose between, metadata only. */
  candidates: AccountSelectionCandidate[];
}

/**
 * A deterministic slider/captcha "安全验证" challenge detected mid-step (Issue #57 M5).
 *
 * Deliberately a sibling of `browser_login`, not a replacement: it drives the amber takeover bar
 * (no auto-solve, no auto-retry) and resolves with `challenge_solved_trust` /
 * `challenge_solved_once` / `stopped`. Shares all identity/timing fields from
 * {@link BrowserCheckpointBase} (`currentUrl` is the page URL, `siteDomain` the registrable
 * domain).
 */
export interface ChallengeCheckpoint extends BrowserCheckpointBase {
  checkpointKind: 'challenge';
  /** Operator-facing guidance shown in the takeover dialog. */
  hint?: string;
  /** Which deterministic wall kind triggered the challenge (slider / captcha / …). */
  challengeKind: AuthWallKind;
  /** Recognised challenge vendor family, when the detector identified one. */
  vendor?: string;
  /** Detector confidence. */
  confidence?: AuthWallConfidence;
  /** Cross-origin challenge frame URL, when the verdict came from a child frame. */
  frameUrl?: string;
}

/**
 * The decision recorded on a `checkpoint_resolved` event / returned by the interruption routes
 * (Issue #57 M5 closes the union with the challenge outcomes).
 */
export type BrowserCheckpointDecision =
  | 'login_completed'
  | 'resumed'
  | 'stopped'
  | 'suspended_for_later'
  | 'aborted'
  | 'allow_once'
  | 'allow_remember'
  | 'deny'
  | 'approve'
  | 'cancel'
  | 'select'
  | 'challenge_solved_trust'
  | 'challenge_solved_once';

/**
 * Unified in-run human pause protocol for every browser intervention.
 *
 * Discriminated on `checkpointKind`; each variant adds only the fields its UI needs while
 * sharing identity, session, run location and timing fields.
 */
export type BrowserCheckpoint =
  | BrowserLoginCheckpointVariant
  | LocalNetworkAccessCheckpoint
  | SensitiveActionCheckpoint
  | AccountSelectionCheckpoint
  | ChallengeCheckpoint;

/** Backwards-compatible alias for the login variant of the unified checkpoint union. */
export type BrowserLoginCheckpoint = Extract<
  BrowserCheckpoint,
  { checkpointKind: 'browser_login' }
>;

/**
 * An operator has requested to pause a running step and take over the live browser (Issue #23
 * WP4). It is a *step* checkpoint (see `StepCheckpointKind`), not one of the three browser
 * intervention kinds, so it is published through its own callback rather than
 * {@link BrowserCheckpoint}. The browser tool that was about to run is parked until the
 * operator hands control back (`resumed`) or stops the step.
 */
export interface OperatorTakeoverCheckpoint {
  checkpointKind: 'operator_takeover';
  /** Unique id for this pause, so a decision routes back to the parked tool call. */
  checkpointId?: string;
  browserSessionId: string;
  runId: string;
  nodeId: string;
  /** Per-item identity of the job (Issue #52 stage B review P0-4). */
  itemKey?: string;
  attempt: number;
  /** Human-friendly name of the step the takeover belongs to. */
  stepLabel?: string;
  reason: string;
  currentUrl?: string;
  /** Registrable site domain (e.g. `douyin.com`) the takeover concerns, when known. */
  siteDomain?: string;
  /** Absolute deadline (epoch ms) after which an idle takeover auto-stops. */
  deadlineAtMs?: number;
  profileKey?: string;
}

/**
 * Info about a tab opened as a side effect of an action (a link with `target=_blank` or an
 * OAuth popup). `browser_click` returns it so the agent can switch to the new tab at once.
 */
export interface BrowserNewTabInfo {
  tabId: string;
  url: string;
  title: string;
}

/** MIME type used for `browser_screenshot` image blocks. */
export const BROWSER_SCREENSHOT_MIME = 'image/jpeg';

/** MCP `image` content block returned by `browser_screenshot`. */
export interface BrowserImageBlock {
  type: 'image';
  /** Base64-encoded image bytes (never redacted). */
  data: string;
  mimeType: string;
}

/** Text block that carries the screenshot metadata alongside the image. */
export interface BrowserTextBlock {
  type: 'text';
  text: string;
}

/** Content blocks a browser tool result can carry (screenshots emit `[text, image]`). */
export type BrowserToolContentBlock = BrowserTextBlock | BrowserImageBlock;

/** Screenshot metadata accompanying the image block. */
export interface BrowserScreenshotMetadata {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  scroll: { x: number; y: number };
  fullPage: boolean;
  mimeType: string;
}

/**
 * Narrow Chinese keyword table for irreversible high-risk web actions.
 *
 * The gateway's safety net matches these against a click target's visible text/aria-label
 * before running `browser_click` or `browser_fill(pressEnter=true)`. Deliberately excludes
 * read/navigation/login words (搜索/查询/筛选/翻页/展开/关闭/登录/继续) so routine browsing
 * never pauses.
 */
export const SENSITIVE_ACTION_KEYWORDS: readonly string[] = [
  '发布',
  '发送',
  '提交订单',
  '立即购买',
  '支付',
  '付款',
  '下单',
  '删除',
  '注销',
  '解绑',
  '修改密码',
  '确认退出',
];

// ---------------------------------------------------------------------------
// Pure validation helpers
// ---------------------------------------------------------------------------

/**
 * Strip brackets and any port, lowercase, and drop a trailing root dot. A hostname is
 * otherwise compared verbatim, so `App.Example.com.` and `app.example.com` agree.
 */
export function normalizeHostname(host: string): string {
  let value = host.trim().toLowerCase();
  if (value.startsWith('[')) {
    // Bracketed IPv6 literal, e.g. "[::1]" or "[::1]:9222".
    const end = value.indexOf(']');
    value = end >= 0 ? value.slice(1, end) : value.slice(1);
  } else {
    // A single colon followed only by digits is host:port; leave an unbracketed IPv6 literal
    // (two or more colons) intact so it can still be recognised as an IP.
    const colonCount = value.split(':').length - 1;
    if (colonCount === 1) {
      const colon = value.indexOf(':');
      if (/^\d+$/u.test(value.slice(colon + 1))) value = value.slice(0, colon);
    }
  }
  if (value.endsWith('.')) value = value.slice(0, -1);
  return value;
}

/**
 * Allowlist match. A plain entry (`example.com`) matches only the apex; a wildcard entry
 * (`*.example.com`) matches any subdomain but not the apex — the same semantics CSP applies,
 * so an operator who wants both lists both.
 */
export function matchesAllowedDomain(host: string, allowedDomains: readonly string[]): boolean {
  const target = normalizeHostname(host);
  if (target === '') return false;
  for (const raw of allowedDomains) {
    const entry = normalizeHostname(raw);
    if (entry === '') continue;
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(2);
      if (suffix === '') continue;
      if (target.endsWith(`.${suffix}`)) return true;
    } else if (target === entry) {
      return true;
    }
  }
  return false;
}

function ipv4InBlockedRange(octets: readonly number[]): boolean {
  const [a = 0, b = 0] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10/8
  if (a === 127) return true; // loopback 127/8
  if (a === 169 && b === 254) return true; // link-local incl. 169.254.169.254 metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a >= 224 && a <= 239) return true; // 224.0.0.0/4 multicast
  if (a >= 240) return true; // 240.0.0.0/4 reserved (incl. 255.255.255.255 broadcast)
  return false;
}

/** True for a dotted IPv4 literal inside a loopback/private/link-local block. */
export function isBlockedIpv4Literal(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return false;
    const value = Number(part);
    if (value < 0 || value > 255) return false;
    octets.push(value);
  }
  return ipv4InBlockedRange(octets);
}

/**
 * Expand an IPv6 literal (any legal form, including `::` compression, a dotted IPv4 tail and
 * a `%zone` suffix) into its 16 bytes. Returns `null` for anything that is not a literal.
 *
 * Expanding first is what makes the mapped/compressed forms comparable: `::1`, `0:0:0:0:0:0:0:1`
 * and `::ffff:127.0.0.1` all have to reach the same verdict as the plain forms, and a
 * string-prefix check cannot do that.
 */
function ipv6Bytes(host: string): number[] | null {
  let value = host;
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (!value.includes(':')) return null;

  // A dotted IPv4 tail (`::ffff:169.254.169.254`) is written as two hex groups internally.
  const lastColon = value.lastIndexOf(':');
  const tail = value.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(tail)) return null;
    const octets = tail.split('.').map((part) => Number(part));
    if (octets.some((octet) => octet > 255)) return null;
    const high = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16);
    const low = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
    value = `${value.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = value.split('::');
  if (halves.length > 2) return null;
  const head = (halves[0] ?? '') === '' ? [] : (halves[0] as string).split(':');
  const tailGroups = halves.length === 2 ? ((halves[1] ?? '') === '' ? [] : (halves[1] as string).split(':')) : [];
  let groups: string[];
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    groups = head;
  } else {
    const fill = 8 - head.length - tailGroups.length;
    if (fill < 0) return null;
    groups = [...head, ...Array.from({ length: fill }, () => '0'), ...tailGroups];
  }
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/u.test(group)) return null;
    const parsed = Number.parseInt(group, 16);
    bytes.push((parsed >> 8) & 0xff, parsed & 0xff);
  }
  return bytes.length === 16 ? bytes : null;
}

/**
 * True for an IPv6 literal inside a loopback/private/link-local block, including the
 * IPv4-mapped (`::ffff:a.b.c.d`) and deprecated IPv4-compatible (`::a.b.c.d`) forms that
 * Chromium still dials. Skipping the mapped form was a real SSRF hole: `[::ffff:169.254.169.254]`
 * reached the metadata endpoint while every lexical check said "public".
 */
function isBlockedIpv6Literal(host: string): boolean {
  if (!host.includes(':')) return false;
  const bytes = ipv6Bytes(host);
  if (bytes === null) return false;
  const at = (index: number): number => bytes[index] ?? 0;

  // IPv4-mapped `::ffff:a.b.c.d` — the mapped IPv4 decides.
  if (bytes.slice(0, 10).every((byte) => byte === 0) && at(10) === 0xff && at(11) === 0xff) {
    return ipv4InBlockedRange([at(12), at(13), at(14), at(15)]);
  }
  // IPv4-compatible `::a.b.c.d` (and `::` / `::1` as the all-zero edge of that family).
  if (bytes.slice(0, 12).every((byte) => byte === 0)) {
    if (at(12) === 0 && at(13) === 0 && at(14) === 0 && at(15) <= 1) return true;
    return ipv4InBlockedRange([at(12), at(13), at(14), at(15)]);
  }
  if ((at(0) & 0xfe) === 0xfc) return true; // fc00::/7 unique-local
  if (at(0) === 0xfe && (at(1) & 0xc0) === 0x80) return true; // fe80::/10 link-local
  // NAT64 well-known prefix `64:ff9b::/96` (and the local-use `64:ff9b:1::/48` prefix): a
  // translated address can reach an IPv4 host through a NAT64 gateway, so block the prefix.
  if (at(0) === 0x00 && at(1) === 0x64 && at(2) === 0xff && at(3) === 0x9b) {
    if (bytes.slice(4, 12).every((byte) => byte === 0)) return true;
    if (at(4) === 0x00 && at(5) === 0x01) return true;
  }
  if (at(0) === 0xff) return true; // ff00::/8 multicast
  return false;
}

const BLOCKED_INTERNAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'host.docker.internal',
  'gateway.docker.internal',
  'app',
  'postgres',
  'inngest',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

/** Suffixes that only ever name something inside a private network or a dev machine. */
const BLOCKED_INTERNAL_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
  '.metadata.goog',
];

/**
 * Lexical SSRF pre-check for a hostname.
 *
 * This catches literal loopback/private IPs and internal service names before any socket is
 * opened. It is NOT sufficient on its own: a public hostname can resolve to a private
 * address (DNS rebinding), so the gateway must repeat this check against the DNS-resolved IP
 * inside Playwright's request interception. Kept in core so self-hosted and cloud adapters
 * share one definition of "obviously internal".
 *
 * A single-label host (`redis`, `secondloop-postgres-1`) is always blocked: no public site is
 * named that way, so it can only be a container/service name resolved by the Docker network.
 * Enumerating the six names this deployment happens to use was the bug — every other service
 * in the compose file was reachable.
 */
export function isBlockedHostLikelyInternal(host: string): boolean {
  const normalized = normalizeHostname(host);
  if (normalized === '') return true;
  if (BLOCKED_INTERNAL_HOSTNAMES.has(normalized)) return true;
  if (BLOCKED_INTERNAL_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return true;
  if (isBlockedIpv4Literal(normalized) || isBlockedIpv6Literal(normalized)) return true;
  // No dot and no colon: a bare service name on some network, never a public FQDN.
  if (!normalized.includes('.') && !normalized.includes(':')) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Navigation target policy (public / local-private / hard-block)
// ---------------------------------------------------------------------------

/**
 * How a navigation target is classified before any socket is opened.
 *
 * - `hard_block`: never allowed, never offered to the operator (non-http(s) top-level
 *   protocols, cloud metadata, internal infrastructure service names/ports).
 * - `local_private`: loopback/private/LAN/local names. On self-hosted deployments this pauses
 *   for an explicit operator grant; on cloud deployments it is promoted to `hard_block`.
 * - `public`: any other http(s) host, allowed freely unless an explicit scope narrows it.
 */
export type BrowserNavigationTargetClass = 'hard_block' | 'local_private' | 'public';

/** `selfhost` allows operator-granted local access; `cloud` hard-blocks all of it. */
export type BrowserLocalNetworkMode = 'selfhost' | 'cloud';

export interface ClassifyNavigationTargetParams {
  url: string;
  /**
   * Host-side infrastructure ports that must never be reachable, e.g. control-plane, DB, CDP.
   * Only enforced when the target actually reaches this host (loopback/private/local host or
   * one of `hostInterfaceIps`); a public site on port 3000 stays `public`.
   */
  portBlacklist?: readonly number[] | ReadonlySet<number>;
  /**
   * Non-loopback IPs assigned to this host's network interfaces (from `os.networkInterfaces()`).
   * A target matching one of these is the host itself: it is hard-blocked when its port is in
   * `portBlacklist` or when `mode === 'cloud'`.
   */
  hostInterfaceIps?: readonly string[];
  /** Defaults to `selfhost`. */
  mode?: BrowserLocalNetworkMode;
}

/** Internal service hostnames that are always hard-blocked, in every deployment mode. */
const HARD_BLOCKED_INTERNAL_HOSTNAMES = new Set([
  'host.docker.internal',
  'gateway.docker.internal',
  'app',
  'postgres',
  'inngest',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

function ipv4Octets(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** True for cloud metadata endpoints (link-local 169.254.0.0/16 and provider hostnames). */
function isCloudMetadataHost(host: string): boolean {
  if (
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'instance-data'
  ) {
    return true;
  }
  const octets = ipv4Octets(host);
  if (octets !== null && octets[0] === 169 && octets[1] === 254) return true;
  if (host.includes(':')) {
    const bytes = ipv6Bytes(host);
    if (bytes === null) return false;
    // IPv4-mapped (`::ffff:a.b.c.d`) and IPv4-compatible (`::a.b.c.d`) forms.
    let mapped: number[] | null = null;
    if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
      mapped = bytes.slice(12, 16);
    } else if (bytes.slice(0, 12).every((byte) => byte === 0)) {
      mapped = bytes.slice(12, 16);
    }
    if (mapped !== null && mapped[0] === 169 && mapped[1] === 254) return true;
  }
  return false;
}

function effectivePort(parsed: URL): number {
  if (parsed.port !== '') return Number(parsed.port);
  return parsed.protocol === 'https:' ? 443 : 80;
}

function portIsBlacklisted(
  port: number,
  blacklist: readonly number[] | ReadonlySet<number> | undefined,
): boolean {
  if (blacklist === undefined) return false;
  if (Array.isArray(blacklist)) return blacklist.includes(port);
  return (blacklist as ReadonlySet<number>).has(port);
}

function hostMatchesInterfaceIps(
  host: string,
  interfaceIps: readonly string[] | undefined,
): boolean {
  if (interfaceIps === undefined) return false;
  for (const candidate of interfaceIps) {
    if (normalizeHostname(candidate) === host) return true;
  }
  return false;
}

/**
 * Classify a navigation target for the browser access policy.
 *
 * Order matters: invalid URL / non-http(s) protocol first, then cloud metadata and internal
 * infrastructure names (always hard-blocked). The infrastructure port blacklist applies only
 * when the target actually reaches this host — a loopback/private/LAN host or one of
 * `hostInterfaceIps` — so a public site on a non-standard port (e.g. `https://example.com:3000`)
 * stays `public`. In `cloud` mode every local/private target and every host-interface IP is
 * promoted to `hard_block`, so cloud never offers a local-access grant. Explicit operator
 * scopes are enforced separately by `evaluateBrowserNavigation`.
 */
export function classifyNavigationTarget(
  params: ClassifyNavigationTargetParams,
): BrowserNavigationTargetClass {
  const mode = params.mode ?? 'selfhost';
  let parsed: URL;
  try {
    parsed = new URL(params.url);
  } catch {
    return 'hard_block';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'hard_block';

  const host = normalizeHostname(parsed.hostname);
  if (host === '') return 'hard_block';

  if (HARD_BLOCKED_INTERNAL_HOSTNAMES.has(host)) return 'hard_block';
  if (isCloudMetadataHost(host)) return 'hard_block';

  const port = effectivePort(parsed);
  const portBlocked = portIsBlacklisted(port, params.portBlacklist);

  // The host's own non-loopback interface IP (e.g. a LAN or public NIC address): its
  // infrastructure ports are still SecondLoop's own services, and cloud hard-blocks it.
  if (hostMatchesInterfaceIps(host, params.hostInterfaceIps)) {
    if (mode === 'cloud' || portBlocked) return 'hard_block';
  }

  if (isBlockedHostLikelyInternal(host)) {
    if (mode === 'cloud') return 'hard_block';
    if (portBlocked) return 'hard_block';
    return 'local_private';
  }
  return 'public';
}

/**
 * The controlled browser tools a Skill declares to be browser-capable.
 *
 * Shared so the control plane (token issuance) and the web UI ("this step needs a login")
 * cannot drift apart: a tool added here becomes browser-capable in both places at once.
 */
export const BROWSER_TOOL_NAMES: readonly string[] = [
  // The original six Phase 1 tools keep their order for stable diffs and test assertions.
  'browser_goto',
  'browser_snapshot',
  'browser_click',
  'browser_fill',
  'browser_extract',
  'request_human_login',
  // General autonomous interaction tools added by the Issue #20 redesign.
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
  // Issue #26: controlled normalized-coordinate click for vision-capable models only.
  'browser_click_at',
  // Issue #33: upload a shared asset file into a file <input> via Playwright setInputFiles.
  'browser_file_upload',
];

/** True when a Skill's declared tools include any controlled browser tool. */
export function skillDeclaresBrowserTools(allowedTools: readonly string[]): boolean {
  return allowedTools.some(
    (tool) => BROWSER_TOOL_NAMES.includes(tool) || tool.startsWith('mcp__browser'),
  );
}

export type BrowserNavigationDecision =
  | { allowed: true; url: string; host: string }
  | {
      allowed: false;
      reason: 'invalid_url' | 'forbidden_protocol' | 'blocked_host' | 'domain_not_allowed';
      url: string;
    };

/**
 * The single navigation gate the gateway runs before every `goto` and again on each redirect.
 *
 * Order matters: protocol first (so `file:///etc/passwd` never reaches host logic), then the
 * lexical internal-host block, then the operator's domain allowlist. Any http(s) host that
 * survives all three is a legitimate target.
 */
export function evaluateBrowserNavigation(
  rawUrl: string,
  allowedDomains: readonly string[],
): BrowserNavigationDecision {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: 'invalid_url', url: rawUrl };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { allowed: false, reason: 'forbidden_protocol', url: rawUrl };
  }
  const host = normalizeHostname(parsed.hostname);
  if (isBlockedHostLikelyInternal(host)) {
    return { allowed: false, reason: 'blocked_host', url: rawUrl };
  }
  if (!matchesAllowedDomain(host, allowedDomains)) {
    return { allowed: false, reason: 'domain_not_allowed', url: rawUrl };
  }
  return { allowed: true, url: rawUrl, host };
}

/**
 * Structural type guard for a decrypted snapshot. Used by stores before handing state to a
 * browser context so a corrupt row fails loudly instead of launching an empty context that
 * silently loses the login.
 */
export function isSerializedBrowserState(value: unknown): value is SerializedBrowserState {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1) return false;
  const storageState = record.storageState;
  if (typeof storageState !== 'object' || storageState === null) return false;
  const state = storageState as Record<string, unknown>;
  if (!Array.isArray(state.cookies) || !Array.isArray(state.origins)) return false;
  const byOrigin = record.sessionStorageByOrigin;
  if (typeof byOrigin !== 'object' || byOrigin === null || Array.isArray(byOrigin)) return false;
  return typeof record.capturedAt === 'string';
}
