/**
 * Pure helpers behind the read-only Live Watch (Issue #23 WP3) and the 2A stall window
 * (Issue #23 WP2).
 *
 * The two rules these encode are user-visible and must not drift into a component:
 * - the top-bar state pill says exactly one of 观看 / 正在暂停 / 人工接管, never an English token;
 * - a stall decision deadline reads as a plain Chinese countdown, and past zero it says the
 *   system will auto-stop rather than showing a negative number.
 */
import type { LiveLogEntry } from '@secondloop/core';

/** The four states the Live Watch top bar can be in. */
export type LiveWatchPhase = 'connecting' | 'readonly' | 'pausing' | 'interactive';

export interface PhasePill {
  text: string;
  /** Tailwind classes for the capsule's ground + ink. */
  cls: string;
  /** Tailwind class for the status dot. */
  dot: string;
}

const PHASE_PILL: Record<LiveWatchPhase, PhasePill> = {
  connecting: {
    text: '正在连接实时画面…',
    cls: 'bg-surface-sunken text-text-secondary',
    dot: 'bg-warning',
  },
  readonly: {
    text: '只读观看中',
    cls: 'bg-accent-soft text-accent-ink',
    dot: 'bg-accent',
  },
  pausing: {
    text: '正在暂停，等待当前动作完成…',
    cls: 'bg-warning-soft text-warning-ink',
    dot: 'bg-warning',
  },
  interactive: {
    text: '人工接管中',
    cls: 'bg-success-soft text-success-ink',
    dot: 'bg-success',
  },
};

/** The top-bar state pill for a Live Watch phase. */
export function liveWatchPhasePill(phase: LiveWatchPhase): PhasePill {
  return PHASE_PILL[phase];
}

/**
 * The 2A window's title, chosen by why the checkpoint opened.
 *
 * A cumulative-token soft limit and a genuine no-progress stall both park the step on a
 * `stalled` checkpoint, but they ask the operator different questions: "confirm you want to
 * keep spending" vs "the step looks stuck, step in". The soft-limit path writes a reason that
 * names 保护软上限, so that phrase selects the budget title; every other reason is a real stall.
 */
export function stalledDecisionTitle(stallReason: string | undefined): string {
  return stallReason !== undefined && /保护软上限|用量已达保护/u.test(stallReason)
    ? '用量已达保护提醒，需要确认'
    : '疑似卡住，需要人工介入';
}

export interface StallDeadline {
  text: string;
  expired: boolean;
}

/**
 * The unattended-timer line under a `stalled` decision window.
 *
 * `deadlineAtMs` is an absolute epoch-ms deadline the backend enriched the checkpoint with.
 * A missing/invalid deadline degrades to a neutral sentence instead of a bogus countdown.
 */
export function stalledDeadlineText(deadlineAtMs: number | undefined, now: number): StallDeadline {
  if (deadlineAtMs === undefined || !Number.isFinite(deadlineAtMs)) {
    return { text: '若长时间无人处理，系统会自动安全停止该步骤', expired: false };
  }
  const remainingMs = deadlineAtMs - now;
  if (remainingMs <= 0) {
    return { text: '等待人工确认已超时，系统正在自动安全停止该步骤', expired: true };
  }
  const totalSeconds = Math.round(remainingMs / 1000);
  const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  return { text: `若 ${minutes}:${seconds} 内无人处理，系统将自动安全停止该步骤`, expired: false };
}

/**
 * A short, always-single-line current-URL label for the Live Watch top bar.
 *
 * The full URL is kept in a `title` tooltip and the visible span is `truncate` + `min-w-0`, so
 * a very long URL never pushes the right-hand buttons off the bar. This only trims a trailing
 * slash for display; the ellipsis is CSS's job.
 */
export function displayUrl(url: string | undefined): string {
  if (url === undefined) return '';
  const trimmed = url.trim();
  if (trimmed.length === 0) return '';
  return trimmed.replace(/([^/])\/+$/u, '$1');
}

/**
 * Whether the floating read-only Live Watch must step aside for a full-screen viewer.
 *
 * Two viewers of the same browser session each open a screencast and draw the same page twice
 * (Run #6's overlapping video). When a login viewer or the 2A decision window is showing the
 * *same* session, the floating overlay hides; it reappears once the big window closes and the
 * step is still running.
 */
export function liveWatchSuppressed(
  target: { sessionId: string } | null,
  opts: { loginSessionId?: string; stalledSessionId?: string },
): boolean {
  if (target === null) return false;
  const { sessionId } = target;
  return sessionId === opts.loginSessionId || sessionId === opts.stalledSessionId;
}

/**
 * Drop back-to-back identical rows from the Live Watch log.
 *
 * The stream emits one `tool_start` per call and the model frequently polls with the same
 * action (wait / snapshot / check-control) several times in a row. Rendering each copy turns
 * the panel into a wall of identical lines and buries the one failure that matters, so a run
 * of rows with the same phase, summary and status collapses to the first. Distinct actions are
 * never merged: the operator still sees every real step.
 */
export function filterNoiseLog(entries: readonly LiveLogEntry[]): LiveLogEntry[] {
  const filtered: LiveLogEntry[] = [];
  for (const entry of entries) {
    const last = filtered.at(-1);
    if (
      last !== undefined &&
      last.summaryZh === entry.summaryZh &&
      last.phase === entry.phase &&
      last.status === entry.status
    ) {
      continue;
    }
    filtered.push(entry);
  }
  return filtered;
}

/** How many failing rows sit at the tail of the log before the first success. */
export function trailingFailureStreak(entries: readonly LiveLogEntry[]): number {
  let streak = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    if (entry.status !== 'fail') break;
    streak += 1;
  }
  return streak;
}

export type TakeoverBarReason = 'auth_wall' | 'repeated_failure';

export interface TakeoverBar {
  show: boolean;
  reason: TakeoverBarReason | null;
  /** The prominent Chinese sentence the bar prints. Empty when the bar is hidden. */
  text: string;
  /** The button label. Empty when the bar is hidden. */
  actionText: string;
}

/** Consecutive failures that count as "the step is stuck and needs a human". */
const REPEATED_FAILURE_THRESHOLD = 2;

/**
 * The top/bottom highlight bar that offers a one-click takeover (Cap2 × Cap4, Issue #25).
 *
 * A deterministic `browser_login` checkpoint (auth wall) is the strongest signal and gets the
 * login-specific wording. Failing that, several consecutive failed actions mean the agent is
 * likely stuck behind an overlay it cannot dismiss, so offer the same takeover entry without
 * pretending a login wall was detected.
 */
export function takeoverBar(
  entries: readonly LiveLogEntry[],
  options: { authWall?: boolean; threshold?: number } = {},
): TakeoverBar {
  if (options.authWall === true) {
    return {
      show: true,
      reason: 'auth_wall',
      text: '检测到登录遮罩，点此我来登录/接管',
      actionText: '我来登录/接管',
    };
  }
  const streak = trailingFailureStreak(entries);
  const threshold = options.threshold ?? REPEATED_FAILURE_THRESHOLD;
  if (streak >= threshold) {
    return {
      show: true,
      reason: 'repeated_failure',
      text: `连续 ${String(streak)} 次操作失败，页面可能被遮挡或卡住，点此我来接管`,
      actionText: '我来接管',
    };
  }
  return { show: false, reason: null, text: '', actionText: '' };
}
