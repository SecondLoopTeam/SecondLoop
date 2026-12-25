import type { SkillEvolutionNodeState } from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';

/**
 * Client-side helpers for the asynchronous background Skill evolution (Issue #42 P1-5).
 *
 * Evolution runs after the main run reaches a terminal state, so the canvas needs a bounded,
 * gentle poll to notice a server-side draft revision/proposal change without a manual reload.
 *
 * Issue #68 D6: the old 90s bound was shorter than the real 90–190s evolution runtime, so the
 * canvas stopped looking before the proposal landed. The follow window is now 10 minutes (the
 * claim lease) anchored at the later of the node finish time and the run terminal time, and a
 * live `running` attempt keeps the poll going even past the window.
 */
export const EVOLUTION_POLL_DELAYS_MS = [2_000, 4_000, 8_000, 15_000] as const;
/** Follow window after the anchor: matches the 10-minute claim lease. */
export const EVOLUTION_FOLLOW_WINDOW_MS = 10 * 60_000;

export const EVOLUTION_CONFLICT_MESSAGE =
  '草稿已被更新（版本冲突），已同步最新草稿与优化状态，请重试。';

/**
 * Delay before the next poll attempt, or `null` once the follow window elapsed and nothing is
 * still running.
 *
 * `active` is true while a node carries a `running` attempt: the engine is still working, so
 * the poll must not stop at the window edge. The delay itself is always clamped at 15s.
 */
export function evolutionPollDelayMs(
  elapsedMs: number,
  attempt: number,
  options: { active?: boolean; windowMs?: number } = {},
): number | null {
  const windowMs = options.windowMs ?? EVOLUTION_FOLLOW_WINDOW_MS;
  if (!Number.isFinite(elapsedMs)) return null;
  if (options.active !== true && elapsedMs >= windowMs) return null;
  const index = Math.min(
    Math.max(Number.isInteger(attempt) ? attempt : 0, 0),
    EVOLUTION_POLL_DELAYS_MS.length - 1,
  );
  return EVOLUTION_POLL_DELAYS_MS[index] ?? null;
}

/**
 * The polling anchor: the later of the run's terminal time and the latest node finish time.
 *
 * Evolution is triggered when a node finishes, not when the run ends; anchoring to whichever
 * happened later keeps the 10-minute window measured from the point the engine can start.
 * Returns `null` when neither timestamp is known yet.
 */
export function evolutionFollowAnchorMs(input: {
  runTerminalAt?: number | null;
  nodeFinishedAts?: readonly (number | null | undefined)[];
}): number | null {
  const candidates: number[] = [];
  if (typeof input.runTerminalAt === 'number' && Number.isFinite(input.runTerminalAt)) {
    candidates.push(input.runTerminalAt);
  }
  for (const value of input.nodeFinishedAts ?? []) {
    if (typeof value === 'number' && Number.isFinite(value)) candidates.push(value);
  }
  if (candidates.length === 0) return null;
  return Math.max(...candidates);
}

function sameAttempt(
  left: SkillEvolutionNodeState['latestAttempt'],
  right: SkillEvolutionNodeState['latestAttempt'],
): boolean {
  return (
    left?.id === right?.id &&
    left?.status === right?.status &&
    left?.finishedAt === right?.finishedAt &&
    left?.acknowledgedAt === right?.acknowledgedAt
  );
}

/**
 * Whether a node's evolution is genuinely in flight.
 *
 * An expired claim lease leaves `running` in place with `lastInterrupted`; that one is no
 * longer active, so it must neither keep the 10-minute follow poll alive nor show the
 * 「正在后台优化技能…」 pulse (Issue #68 P2-7 ③).
 */
export function evolutionNodeActive(state: SkillEvolutionNodeState | undefined): boolean {
  if (state?.running === undefined || state.running.lastInterrupted !== undefined) return false;
  // F1c converges an expired-claim running attempt to a failed attempt with reasonCode
  // `interrupted`; if a legacy payload still carries `running`, that interrupted outcome is
  // still not an active optimisation and must not pulse or keep the poll alive.
  const latest = state.latestAttempt;
  if (latest?.status === 'failed' && latest.reasonCode === 'interrupted') return false;
  return true;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

/** Issue #110: version lifecycle, active pointer, trial progress and rollback/freeze changes. */
function sameVersionState(
  left: SkillEvolutionNodeState,
  right: SkillEvolutionNodeState,
): boolean {
  return (
    sameJson(left.activeVersion, right.activeVersion) &&
    sameJson(left.versions, right.versions) &&
    sameJson(left.trial, right.trial) &&
    sameJson(left.lastRollback, right.lastRollback) &&
    sameJson(left.frozen, right.frozen)
  );
}

function sameRunning(
  left: SkillEvolutionNodeState['running'],
  right: SkillEvolutionNodeState['running'],
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return (
    left.attemptId === right.attemptId &&
    left.startedAt === right.startedAt &&
    left.lastInterrupted?.acquiredAt === right.lastInterrupted?.acquiredAt &&
    left.lastInterrupted?.expiredAt === right.lastInterrupted?.expiredAt
  );
}

/**
 * Whether the server's per-node evolution state has any change worth repainting.
 *
 * Issue #68 D6 expands the comparison surface beyond the original four fields: a new/removed
 * `running` attempt, the latest attempt id/status, `unreadCount`, the pending record's
 * `acknowledgedAt`/status, and the first record id of the records list all trigger a repaint.
 * Without this, a read-mark or a new record would not refresh the canvas.
 */
export function evolutionStateChanged(
  previous: Readonly<Record<string, SkillEvolutionNodeState>> | null | undefined,
  next: Readonly<Record<string, SkillEvolutionNodeState>> | null | undefined,
  previousRecords?: readonly { id: string }[] | null,
  nextRecords?: readonly { id: string }[] | null,
): boolean {
  const before = previous ?? {};
  const after = next ?? {};
  const nodeKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const nodeId of nodeKeys) {
    const left = before[nodeId];
    const right = after[nodeId];
    if (left === undefined || right === undefined) return true;
    if (left.pending?.id !== right.pending?.id) return true;
    if (left.pending?.summary !== right.pending?.summary) return true;
    if (left.pending?.acknowledgedAt !== right.pending?.acknowledgedAt) return true;
    if (left.pending?.status !== right.pending?.status) return true;
    if (left.applied?.proposalId !== right.applied?.proposalId) return true;
    if (left.applied?.summary !== right.applied?.summary) return true;
    if ((left.unreadCount ?? 0) !== (right.unreadCount ?? 0)) return true;
    if (!sameRunning(left.running, right.running)) return true;
    if (!sameAttempt(left.latestAttempt, right.latestAttempt)) return true;
    if (!sameVersionState(left, right)) return true;
  }
  const previousFirst = previousRecords?.[0]?.id;
  const nextFirst = nextRecords?.[0]?.id;
  if (previousRecords !== undefined || nextRecords !== undefined) {
    if (previousFirst !== nextFirst) return true;
  }
  return false;
}

/** Whether a failed accept/restore lost the draft revision race (409 revision_conflict). */
export function isEvolutionRevisionConflict(cause: unknown): boolean {
  return (
    cause instanceof ApiRequestError &&
    cause.status === 409 &&
    cause.message === 'revision_conflict'
  );
}
