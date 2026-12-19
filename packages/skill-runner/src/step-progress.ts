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
 */

/** The three thresholds, resolved from env with product-owner defaults. */
export interface ProgressLimits {
  /** Consecutive identical errors that mean "stuck". */
  errRepeat: number;
  /** Consecutive identical results that mean "no progress". */
  noProgress: number;
  /** The relaxed ceiling for scroll results. */
  scrollNoProgress: number;
}

/** Product-owner defaults (Issue #23 WP2). */
export const DEFAULT_ERR_REPEAT_LIMIT = 5;
export const DEFAULT_NO_PROGRESS_LIMIT = 6;
export const DEFAULT_SCROLL_NO_PROGRESS_LIMIT = 8;
/** Unattended stall wait before the control plane auto-stops a run (10 minutes). */
export const DEFAULT_STALL_UNATTENDED_TIMEOUT_MS = 600_000;

export const STEP_ERR_REPEAT_LIMIT_ENV = 'SECONDLOOP_STEP_ERR_REPEAT_LIMIT';
export const STEP_NO_PROGRESS_LIMIT_ENV = 'SECONDLOOP_STEP_NO_PROGRESS_LIMIT';
export const STEP_NO_PROGRESS_LIMIT_SCROLL_ENV = 'SECONDLOOP_STEP_NO_PROGRESS_LIMIT_SCROLL';
export const STALL_UNATTENDED_TIMEOUT_MS_ENV = 'SECONDLOOP_STALL_UNATTENDED_TIMEOUT_MS';

function readPositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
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
  };
}

/** Resolve the unattended stall timeout (ms) from an environment object. */
export function resolveStallUnattendedTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return readPositiveInt(env[STALL_UNATTENDED_TIMEOUT_MS_ENV], DEFAULT_STALL_UNATTENDED_TIMEOUT_MS);
}

/**
 * Normalize an error message so the same failure reported with a different timestamp, id or
 * temp path counts as the same error.
 *
 * The substitutions are deliberately coarse: dropping too much could merge two real errors,
 * but the guard only fires after several *consecutive* repeats, so a lost distinction costs
 * at most a slightly earlier nudge, never a wrong hard stop on the first occurrence.
 */
export function normalizeErrorFingerprint(message: string): string {
  return message
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/gu, '<ts>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, '<uuid>')
    .replace(/\b\d{10,}\b/gu, '<num>')
    .replace(/\/tmp\/[^\s'"]+/gu, '<tmp>')
    .replace(/\/workspace\/mcp-output\/[^\s'"]+/gu, '<mcp-output>')
    .replace(/\b\d+ms\b/gu, '<duration>')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 400);
}

/** Whether a tool name is one of the scroll tools (bare or MCP-qualified). */
export function isScrollToolName(name: string): boolean {
  const bare = name.startsWith('mcp__') ? name.slice(name.lastIndexOf('__') + 2) : name;
  return bare === 'browser_scroll';
}

/** The outcome of recording one completed tool call. */
export interface ProgressOutcome {
  tripped: boolean;
  kind?: 'error' | 'no_progress';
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
}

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

  constructor(limits: ProgressLimits = resolveProgressLimits()) {
    this.limits = limits;
  }

  /** Reset both streaks (e.g. after an operator hint resumed the step). */
  reset(): void {
    this.lastErrorFp = undefined;
    this.errorStreak = 0;
    this.lastProgressFp = undefined;
    this.noProgressStreak = 0;
  }

  record(params: RecordProgressParams): ProgressOutcome {
    if (params.isError) {
      // An error breaks the result-state streak: the same success fingerprint before and
      // after an error is not evidence of a loop.
      this.lastProgressFp = undefined;
      this.noProgressStreak = 0;
      const fp = normalizeErrorFingerprint(params.errorText ?? '');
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
      // missed nudge, and the wall-clock/token bounds still cap a genuinely stuck step.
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
}
