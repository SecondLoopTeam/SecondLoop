import type { SkillEvolutionNodeState } from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';

/**
 * Client-side helpers for the asynchronous background Skill evolution (Issue #42 P1-5).
 *
 * Evolution runs after the main run reaches a terminal state, so the canvas needs a bounded,
 * gentle poll to notice a server-side draft revision/proposal change without a manual reload.
 */
export const EVOLUTION_POLL_DELAYS_MS = [2_000, 4_000, 8_000, 15_000] as const;
export const EVOLUTION_POLL_WINDOW_MS = 90_000;

export const EVOLUTION_CONFLICT_MESSAGE =
  '草稿已被更新（版本冲突），已同步最新草稿与优化状态，请重试。';

/** Delay before the next poll attempt, or `null` once the bounded window has elapsed. */
export function evolutionPollDelayMs(elapsedMs: number, attempt: number): number | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs >= EVOLUTION_POLL_WINDOW_MS) return null;
  const index = Math.min(
    Math.max(Number.isInteger(attempt) ? attempt : 0, 0),
    EVOLUTION_POLL_DELAYS_MS.length - 1,
  );
  return EVOLUTION_POLL_DELAYS_MS[index] ?? null;
}

/** Whether the server's per-node evolution state has a new/changed applied or pending entry. */
export function evolutionStateChanged(
  previous: Readonly<Record<string, SkillEvolutionNodeState>> | null | undefined,
  next: Readonly<Record<string, SkillEvolutionNodeState>> | null | undefined,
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
    if (left.applied?.proposalId !== right.applied?.proposalId) return true;
    if (left.applied?.summary !== right.applied?.summary) return true;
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
