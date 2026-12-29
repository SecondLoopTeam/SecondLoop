/**
 * Result-state progress tracking for the trusted outer harness (Issue #23 WP2).
 *
 * The old anti-idle guard only watched browser tools and only compared "tool name + args".
 * That missed the failing case entirely (a model re-reading the same file or re-scrolling a
 * page that never grows is stuck no matter what the arguments are) and risked killing a
 * legitimate long scroll that repeats the same `browser_scroll` call while the page keeps
 * producing new items.
 *
 * This module judges **results**, not calls:
 *
 * - an *error* streak: the same normalized error message repeated `errRepeat` times;
 * - a *no-progress* streak: the same result fingerprint repeated `noProgress` times, with a
 *   larger `scrollNoProgress` ceiling for scroll because a scroll that keeps moving the
 *   viewport (or loading new rows) is real work even when the call itself repeats.
 *
 * Any change to either fingerprint resets its streak, so the thresholds only ever fire on a
 * genuine loop. Keeping this pure (fingerprints are strings supplied by the caller) is what
 * lets the thresholds and the streak arithmetic be tested without a browser or a container.
 *
 * Issue #25 Cap3 adds a *sliding window* alongside the streaks. The streaks cannot see a
 * model that alternates tools or CSS selectors on one blocked page (every call differs), so
 * the window judges the *result state* instead: staying on the same URL with no growth in
 * page content, scroll position or output artifacts for `stallWindowSteps` steps (or
 * `stallWindowMs` of wall clock) trips the same soft pause. The streaks stay as a second,
 * narrower net. A legitimate long scroll keeps growing its position/content and never trips.
 */

/** The thresholds, resolved from env with product-owner defaults. */
export interface ProgressLimits {
  /** Consecutive identical errors that mean "stuck". */
  errRepeat: number;
  /** Consecutive identical results that mean "no progress". */
  noProgress: number;
  /** The relaxed ceiling for scroll results. */
  scrollNoProgress: number;
  /** Sliding-window length in steps for the same-page stall detector (Issue #25 Cap3). */
  stallWindowSteps: number;
  /** Sliding-window wall clock in ms for the same-page stall detector (Issue #25 Cap3). */
  stallWindowMs: number;
}

/** Product-owner defaults (Issue #23 WP2). */
export const DEFAULT_ERR_REPEAT_LIMIT = 5;
export const DEFAULT_NO_PROGRESS_LIMIT = 6;
export const DEFAULT_SCROLL_NO_PROGRESS_LIMIT = 8;
/**
 * Sliding-window defaults (Issue #25 Cap3): the issue asks for a window of roughly 8–12 steps
 * or 30–60 seconds. Ten steps / 45 s sits in the middle of both envelopes.
 */
export const DEFAULT_STALL_WINDOW_STEPS = 10;
export const DEFAULT_STALL_WINDOW_MS = 45_000;

export const STEP_ERR_REPEAT_LIMIT_ENV = 'SECONDLOOP_STEP_ERR_REPEAT_LIMIT';
export const STEP_NO_PROGRESS_LIMIT_ENV = 'SECONDLOOP_STEP_NO_PROGRESS_LIMIT';
export const STEP_NO_PROGRESS_LIMIT_SCROLL_ENV = 'SECONDLOOP_STEP_NO_PROGRESS_LIMIT_SCROLL';
export const STEP_STALL_WINDOW_STEPS_ENV = 'SECONDLOOP_STEP_STALL_WINDOW_STEPS';
export const STEP_STALL_WINDOW_MS_ENV = 'SECONDLOOP_STEP_STALL_WINDOW_MS';

/**
 * The smallest sane sliding-window settings (Issue #25 P2#2). A one/two-step window or a
 * sub-second wall clock would trip on the very first fruitless step, so an out-of-range env
 * value is clamped up to these floors instead of being honoured.
 */
export const MIN_STALL_WINDOW_STEPS = 2;
export const MIN_STALL_WINDOW_MS = 5_000;

function readPositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  // Accept only a plain positive integer: `Number.parseInt('10abc', 10)` silently drops the
  // suffix, and a typo must not shrink a guard threshold to something absurd.
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Read an int and clamp it up to a safe minimum (an env value below `min` is too small). */
function readMinBoundedInt(raw: string | undefined, fallback: number, min: number): number {
  const value = readPositiveInt(raw, fallback);
  return value < min ? min : value;
}

/** Resolve the thresholds from an environment object. Pure, so it can be tested directly. */
export function resolveProgressLimits(env: NodeJS.ProcessEnv = process.env): ProgressLimits {
  return {
    errRepeat: readPositiveInt(env[STEP_ERR_REPEAT_LIMIT_ENV], DEFAULT_ERR_REPEAT_LIMIT),
    noProgress: readPositiveInt(env[STEP_NO_PROGRESS_LIMIT_ENV], DEFAULT_NO_PROGRESS_LIMIT),
    scrollNoProgress: readPositiveInt(
      env[STEP_NO_PROGRESS_LIMIT_SCROLL_ENV],
      DEFAULT_SCROLL_NO_PROGRESS_LIMIT,
    ),
    stallWindowSteps: readMinBoundedInt(
      env[STEP_STALL_WINDOW_STEPS_ENV],
      DEFAULT_STALL_WINDOW_STEPS,
      MIN_STALL_WINDOW_STEPS,
    ),
    stallWindowMs: readMinBoundedInt(
      env[STEP_STALL_WINDOW_MS_ENV],
      DEFAULT_STALL_WINDOW_MS,
      MIN_STALL_WINDOW_MS,
    ),
  };
}

/**
 * Normalize an error message so the same failure reported with a different timestamp, id,
 * temp path or CSS selector counts as the same error.
 *
 * Issue #25 Cap3 extends the substitutions to the volatile parts of a browser failure: the
 * dynamic CSS selectors the model retries with (`[data-sl-ref="e1"]`, `.semi-icon-close`,
 * `#login-panel`, `[id^=..]`, `[class*=..]`) and bare element refs (`e12`). Two retries that
 * differ only in the selector are the *same* failure and must accumulate — this was the Run #9
 * miss where every selector change reset the error streak to 1. Only the volatile part is
 * dropped: the tool name (folded in by the tracker) and the non-selector words stay, so two
 * genuinely different errors are not merged.
 */
export function normalizeErrorFingerprint(message: string): string {
  return message
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/gu, '<ts>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, '<uuid>')
    // Whole CSS attribute selectors: [data-sl-ref="e1"], [id^=..], [class*=..]
    .replace(/\[[^\]]*\]/gu, '<selector>')
    // Bare element refs the snapshot hands out: e1, e2, …
    .replace(/\be\d+\b/gu, '<selector>')
    // CSS id selectors. Skip a leading `/`, `#`, `.` or word char (so `/#/route` and `#`
    // inside a fragment are left alone).
    .replace(/(?<![\w/.#-])#[A-Za-z_][\w-]*/gu, '<selector>')
    // CSS class selectors. The lookbehind keeps a file extension (`a.json`, `x.log`) and a
    // domain (`example.com`) intact — only a `.token` that starts a selector is replaced.
    .replace(/(?<![\w/.-])\.(?!\d)[A-Za-z_][\w-]*/gu, '<selector>')
    // Collapse a compound selector (`<selector> <selector>`, `.a > .b`) into one token so a
    // descendant/child selector and a single class selector normalize the same way.
    .replace(/<selector>(?:[\s>+~,]+<selector>)+/gu, '<selector>')
    .replace(/\b\d{10,}\b/gu, '<num>')
    .replace(/\/tmp\/[^\s'"]+/gu, '<tmp>')
    .replace(/\/workspace\/mcp-output\/[^\s'"]+/gu, '<mcp-output>')
    // Windows variants: the same volatile shapes with backslashes OR forward slashes and a
    // drive prefix (plus the extended-length `\\?\` form), so a Windows failure fingerprint
    // does not churn on the host path alone.
    .replace(/(?<![\w])[A-Za-z]:[\\/][^\s'"]*[\\/]mcp-output[\\/][^\s'"]+/gu, '<mcp-output>')
    .replace(/(?<![\w])[A-Za-z]:[\\/]Temp[\\/][^\s'"]+/gu, '<tmp>')
    .replace(/(["'])(?:(?<![\w])[A-Za-z]:[\\/]|\\\\\?[\\/]|\/\/\?\/)[^"']*\1/gu, '<win-path>')
    .replace(/(?:(?<![\w])[A-Za-z]:[\\/]|\\\\\?[\\/]|\/\/\?\/)[^\r\n"']*[ \t][^\r\n"'\\/]*[\\/][^\r\n"']*$/gu, '<win-path>')
    .replace(/(?:\\\\\?[\\/]|\/\/\?\/)[^\s'"]+/gu, '<win-path>')
    .replace(/(?<![\w])[A-Za-z]:[\\/][^\s'"]+/gu, '<win-path>')
    .replace(/\b\d+ms\b/gu, '<duration>')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 400);
}

/** The bare tool name without the `mcp__<server>__` qualification. */
function bareToolName(name: string): string {
  return name.startsWith('mcp__') ? name.slice(name.lastIndexOf('__') + 2) : name;
}

/** Whether a tool name is one of the scroll tools (bare or MCP-qualified). */
export function isScrollToolName(name: string): boolean {
  return bareToolName(name) === 'browser_scroll';
}

/** Bare names of the constant MCP gateway read-only discovery tools. */
const MCP_READONLY_META_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'list_mcp_servers',
  'search_mcp_tools',
  'get_mcp_tool_schema',
]);

/**
 * True for a read-only MCP discovery call (`list_mcp_servers` / `search_mcp_tools` /
 * `get_mcp_tool_schema`), bare or `mcp__<server>__`-qualified. These are neutral for the
 * progress guards: seeing the same listing twice is not loop evidence, and learning about
 * servers is not task progress.
 */
export function isMcpReadOnlyMetaToolName(name: string): boolean {
  return MCP_READONLY_META_TOOL_NAMES.has(bareToolName(name));
}

/** True for the MCP gateway's `call_mcp_tool` proxy, bare or namespaced. */
export function isMcpCallToolName(name: string): boolean {
  return bareToolName(name) === 'call_mcp_tool';
}

/**
 * The result-state signal the harness reports for one completed tool call (Issue #25 Cap3).
 *
 * It is deliberately about *results*, never call signatures: a snapshot that keeps returning
 * the same element count, a scroll pinned at the same position with `contentChanged: false`,
 * the same URL/domain and no new artifact mean the page has not really moved on, whichever
 * tools the model picked.
 */
export interface StepObservation {
  /** The page URL the tool reported, or the last known one carried forward. */
  url?: string;
  /**
   * The interactive-element count a `browser_snapshot` returned. Kept separate from
   * `extractEntryCount` on purpose: a page with 120 clickable elements must not stop an extract
   * that grows 25 → 35 → 45 entries from counting as progress, and vice-versa.
   */
  snapshotElementCount?: number;
  /**
   * The extract size for a `browser_extract` result — non-empty line count for prose, JSON
   * array/entry count for `links`/`table_json`, or character count for a single-line result.
   * Its own counter, never shared with `snapshotElementCount`.
   */
  extractEntryCount?: number;
  /** Scroll position after a scroll, in px. */
  scrollY?: number;
  /** Total scrollable document height after a scroll, in px. */
  scrollHeight?: number;
  /** The scroll result's own "did the content change" flag. */
  contentChanged?: boolean;
  /** A bounded visible-text summary; a change means the viewport content moved. */
  visibleSummary?: string;
  /** The number of output artifacts present after this step (a new one is progress). */
  artifactCount?: number;
  /** Injected clock (epoch ms) so the window can be tested without waiting real time. */
  nowMs?: number;
}

/** The outcome of recording one completed tool call. */
export interface ProgressOutcome {
  tripped: boolean;
  kind?: 'error' | 'no_progress' | 'same_page_stall';
  /** Chinese operator-facing reason, only when tripped. */
  reason?: string;
  /** The streak length that produced this outcome. */
  streak: number;
}

export interface RecordProgressParams {
  toolName: string;
  isError: boolean;
  /** The raw error text, required when `isError`. */
  errorText?: string;
  /** The result fingerprint; omitted/undefined means "cannot fingerprint, treat as progress". */
  fingerprint?: string;
  /** The result-state observation for the sliding-window same-page detector. */
  observation?: StepObservation;
  /**
   * Identity of the assistant turn / parallel tool-call batch this result belongs to.
   * Multiple calls sharing a key are one step in the sliding window.
   */
  stepKey?: string;
  /**
   * A normalized content fingerprint used only by the sliding window's "new content is
   * progress" channel. Left undefined for tools/results where a change is not a reliable
   * content signal (dynamic wait/scroll/screenshot output, duplicate hints, truncated text).
   */
  windowFingerprint?: string;
}

/** The `host + path + query` key the window uses to detect a real navigation (hash dropped). */
function urlKeyOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}${parsed.search}`.toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

/**
 * The minimum number of no-progress steps before the wall clock can trip the window.
 *
 * A single long `browser_wait` (say 60 s) must not be read as a stall; it takes at least a
 * few fruitless steps *and* the elapsed window before time alone ends the step. Raised to 5
 * (Issue #25 P1#2) so a slow-reasoning model filling three same-page form fields (each turn
 * 15–20 s, no URL change) is not killed the moment the 45 s window elapses.
 */
const MIN_WINDOW_STEPS_FOR_TIME = 5;

/**
 * The pure streak tracker. Feed it one record per completed tool call; it tells you when the
 * same error or the same result has repeated enough to suspect a stuck step.
 */
export class ProgressTracker {
  private readonly limits: ProgressLimits;
  private lastErrorFp?: string;
  private errorStreak = 0;
  private lastProgressFp?: string;
  private noProgressStreak = 0;

  // Sliding-window state (Issue #25 Cap3). A "window" opens on the first browser result and
  // resets whenever a real result-state advance is seen; if it survives `stallWindowSteps`
  // fruitless steps (or the wall clock), the same page is circling.
  private windowActive = false;
  private winUrlKey?: string;
  private winStepsSinceProgress = 0;
  private winStartMs = 0;
  private winMaxSnapshotElementCount = Number.NEGATIVE_INFINITY;
  private winMaxExtractEntryCount = Number.NEGATIVE_INFINITY;
  private winMaxScrollY = Number.NEGATIVE_INFINITY;
  private winMaxScrollHeight = Number.NEGATIVE_INFINITY;
  private winLastVisible?: string;
  /** The batch key of the last counted window step, so a parallel batch counts once. */
  private winLastStepKey?: string;
  /** Content fingerprints already seen per tool in this window; only new ones are progress. */
  private winSeenFingerprintsByTool = new Map<string, Set<string>>();
  /** Highest output-artifact count seen this run; a new artifact is progress. */
  private maxArtifactSeen = Number.NEGATIVE_INFINITY;

  constructor(limits: ProgressLimits = resolveProgressLimits()) {
    this.limits = limits;
  }

  /** Reset both streaks and the sliding window (e.g. after an operator hint resumed the step). */
  reset(): void {
    this.lastErrorFp = undefined;
    this.errorStreak = 0;
    this.lastProgressFp = undefined;
    this.noProgressStreak = 0;
    this.windowActive = false;
    this.winUrlKey = undefined;
    this.winStepsSinceProgress = 0;
    this.winStartMs = 0;
    this.winMaxSnapshotElementCount = Number.NEGATIVE_INFINITY;
    this.winMaxExtractEntryCount = Number.NEGATIVE_INFINITY;
    this.winMaxScrollY = Number.NEGATIVE_INFINITY;
    this.winMaxScrollHeight = Number.NEGATIVE_INFINITY;
    this.winLastVisible = undefined;
    this.winLastStepKey = undefined;
    this.winSeenFingerprintsByTool.clear();
    this.maxArtifactSeen = Number.NEGATIVE_INFINITY;
  }

  record(params: RecordProgressParams): ProgressOutcome {
    // Read-only MCP discovery calls are neutral: they neither prove task progress (must not
    // refresh the stall window) nor indicate a loop when repeated (must not trip the
    // no-progress streak). Errors still feed the error streak below.
    if (!params.isError && isMcpReadOnlyMetaToolName(params.toolName)) {
      return { tripped: false, streak: 0 };
    }

    // The sliding window is judged first, independently of the streaks: it is the only guard
    // that can catch a model alternating tools/selectors on one blocked page.
    if (params.observation !== undefined) {
      const windowOutcome = this.evaluateWindow(
        params.observation,
        params.toolName,
        params.windowFingerprint,
        params.stepKey,
      );
      if (windowOutcome !== undefined) return windowOutcome;
    }

    if (params.isError) {
      // An error breaks the result-state streak: the same success fingerprint before and
      // after an error is not evidence of a loop.
      this.lastProgressFp = undefined;
      this.noProgressStreak = 0;
      const fp = `${bareToolName(params.toolName)}::${normalizeErrorFingerprint(params.errorText ?? '')}`;
      if (fp === this.lastErrorFp) this.errorStreak += 1;
      else {
        this.lastErrorFp = fp;
        this.errorStreak = 1;
      }
      if (this.errorStreak >= this.limits.errRepeat) {
        return {
          tripped: true,
          kind: 'error',
          reason: `连续 ${this.errorStreak} 次相同的工具错误，疑似卡死`,
          streak: this.errorStreak,
        };
      }
      return { tripped: false, streak: this.errorStreak };
    }

    // A success clears the error streak.
    this.lastErrorFp = undefined;
    this.errorStreak = 0;

    const fingerprint = params.fingerprint;
    if (fingerprint === undefined) {
      // No stable fingerprint: never treat as a repeat. A wrong hard stop is worse than a
      // missed nudge; every known tool has a fingerprint, and the operator can always stop.
      this.lastProgressFp = undefined;
      this.noProgressStreak = 0;
      return { tripped: false, streak: 0 };
    }

    if (fingerprint === this.lastProgressFp) this.noProgressStreak += 1;
    else {
      this.lastProgressFp = fingerprint;
      this.noProgressStreak = 1;
    }
    const limit = isScrollToolName(params.toolName)
      ? this.limits.scrollNoProgress
      : this.limits.noProgress;
    if (this.noProgressStreak >= limit) {
      return {
        tripped: true,
        kind: 'no_progress',
        reason: `连续 ${this.noProgressStreak} 次工具调用结果没有变化（页面没有进展），疑似卡死`,
        streak: this.noProgressStreak,
      };
    }
    return { tripped: false, streak: this.noProgressStreak };
  }

  /**
   * Judge one result-state observation against the sliding window.
   *
   * Returns a `same_page_stall` outcome when the page has made no real advance for the whole
   * window, otherwise `undefined` (and updates the window baselines).
   */
  private evaluateWindow(
    obs: StepObservation,
    toolName: string,
    windowFingerprint: string | undefined,
    stepKey: string | undefined,
  ): ProgressOutcome | undefined {
    const now = obs.nowMs ?? Date.now();

    // A new artifact is progress no matter which tool produced it.
    let artifactProgress = false;
    if (obs.artifactCount !== undefined && obs.artifactCount > this.maxArtifactSeen) {
      this.maxArtifactSeen = obs.artifactCount;
      artifactProgress = true;
    }

    const hasUrl = obs.url !== undefined && obs.url !== '';
    if (!hasUrl) {
      // Non-browser step. It never advances the browser window (a file read is not circling
      // a page), but a freshly produced artifact or a new MCP result content fingerprint is
      // real progress and resets the window clock.
      if (this.windowActive) {
        const mcpProgress =
          windowFingerprint !== undefined &&
          this.recordWindowFingerprint(toolName, windowFingerprint);
        if (artifactProgress || mcpProgress) this.restartWindowTimer(now, stepKey);
      }
      return undefined;
    }

    const urlKey = urlKeyOf(obs.url as string);
    if (!this.windowActive || urlKey !== this.winUrlKey) {
      // First browser result, or a real navigation: baseline every dimension afresh.
      this.startWindow(urlKey, obs, now, toolName, windowFingerprint, stepKey);
      return undefined;
    }

    // Same page. Advance each dimension's own high-water mark independently, so an alternating
    // snapshot/scroll cannot wipe the other dimension's baseline (Issue #25 P1#2 "漏检"): the
    // snapshot sets `winMaxSnapshotElementCount`, the scroll sets `winMaxScrollY`, and neither
    // resets the other. A genuine advance on any dimension is progress and restarts the clock.
    let progressed = artifactProgress;
    if (
      obs.snapshotElementCount !== undefined &&
      obs.snapshotElementCount > this.winMaxSnapshotElementCount
    ) {
      this.winMaxSnapshotElementCount = obs.snapshotElementCount;
      progressed = true;
    }
    if (
      obs.extractEntryCount !== undefined &&
      obs.extractEntryCount > this.winMaxExtractEntryCount
    ) {
      this.winMaxExtractEntryCount = obs.extractEntryCount;
      progressed = true;
    }
    if (obs.scrollY !== undefined && obs.scrollY > this.winMaxScrollY) {
      this.winMaxScrollY = obs.scrollY;
      progressed = true;
    }
    if (obs.scrollHeight !== undefined && obs.scrollHeight > this.winMaxScrollHeight) {
      this.winMaxScrollHeight = obs.scrollHeight;
      progressed = true;
    }
    if (obs.visibleSummary !== undefined && obs.visibleSummary !== this.winLastVisible) {
      this.winLastVisible = obs.visibleSummary;
      progressed = true;
    }
    if (obs.contentChanged === true) {
      // The provider itself says the content moved (e.g. a virtual list pinned at fixed
      // geometry but scrolling new rows into view): that is real work, not a stall.
      progressed = true;
    }
    if (windowFingerprint !== undefined) {
      // New *content* is progress, but only the first time it appears in this window: a
      // fingerprint already seen (A↔B oscillation) proves the page is not moving on, so it
      // must not reset the window. This is an extra channel on top of the monotonic
      // high-water marks above, never a replacement for them.
      if (this.recordWindowFingerprint(toolName, windowFingerprint)) progressed = true;
    }

    if (progressed) {
      this.winStepsSinceProgress = 0;
      this.winStartMs = now;
      this.winLastStepKey = stepKey;
      return undefined;
    }

    // Calls from the same assistant turn / parallel batch are one step: only the first
    // no-progress result in a batch advances the counter.
    const sameStep = stepKey !== undefined && stepKey === this.winLastStepKey;
    if (!sameStep) {
      this.winStepsSinceProgress += 1;
      this.winLastStepKey = stepKey;
    }
    const elapsedMs = now - this.winStartMs;
    const trippedBySteps = this.winStepsSinceProgress >= this.limits.stallWindowSteps;
    const trippedByTime =
      elapsedMs >= this.limits.stallWindowMs &&
      this.winStepsSinceProgress >= MIN_WINDOW_STEPS_FOR_TIME;
    if (trippedBySteps || trippedByTime) {
      return {
        tripped: true,
        kind: 'same_page_stall',
        reason: `最近 ${this.winStepsSinceProgress} 步停留在同一页面且没有实质进展，疑似卡死`,
        streak: this.winStepsSinceProgress,
      };
    }
    return undefined;
  }

  /** Record a content fingerprint for a tool in this window; true only for a first sighting. */
  private recordWindowFingerprint(toolName: string, windowFingerprint: string): boolean {
    const toolKey = bareToolName(toolName);
    let seen = this.winSeenFingerprintsByTool.get(toolKey);
    if (seen === undefined) {
      seen = new Set<string>();
      this.winSeenFingerprintsByTool.set(toolKey, seen);
    }
    if (seen.has(windowFingerprint)) return false;
    seen.add(windowFingerprint);
    return true;
  }

  /** Open (or re-open) the window with this step's values as the new per-dimension baselines. */
  private startWindow(
    urlKey: string,
    obs: StepObservation,
    now: number,
    toolName: string,
    windowFingerprint: string | undefined,
    stepKey: string | undefined,
  ): void {
    this.windowActive = true;
    this.winUrlKey = urlKey;
    this.winStepsSinceProgress = 0;
    this.winStartMs = now;
    this.winMaxSnapshotElementCount = obs.snapshotElementCount ?? Number.NEGATIVE_INFINITY;
    this.winMaxExtractEntryCount = obs.extractEntryCount ?? Number.NEGATIVE_INFINITY;
    this.winMaxScrollY = obs.scrollY ?? Number.NEGATIVE_INFINITY;
    this.winMaxScrollHeight = obs.scrollHeight ?? Number.NEGATIVE_INFINITY;
    this.winLastVisible = obs.visibleSummary;
    this.winLastStepKey = stepKey;
    this.winSeenFingerprintsByTool.clear();
    if (windowFingerprint !== undefined) {
      this.winSeenFingerprintsByTool.set(bareToolName(toolName), new Set([windowFingerprint]));
    }
  }

  /** Restart the window clock without discarding the domain/content baselines. */
  private restartWindowTimer(now: number, stepKey?: string): void {
    this.winStepsSinceProgress = 0;
    this.winStartMs = now;
    this.winLastStepKey = stepKey;
  }
}
