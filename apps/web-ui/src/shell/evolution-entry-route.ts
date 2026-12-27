import type { SkillEvolutionNodeState } from '@secondloop/core';

export interface EvolutionRecordEntryFocus {
  nodeId: string;
  recordId?: string;
  runId?: string;
}

export type EvolutionEntryRoute =
  | { kind: 'history'; nodeId: string }
  | { kind: 'suggestions'; focus: EvolutionRecordEntryFocus };

/**
 * Issue #153: route a canvas evolution-card click to the right surface.
 *
 * An applied auto-optimisation card (`✨ 已自动优化`) opens the step's 「修改历史」 tab so the
 * operator sees the real version timeline. Pending and failed cards stay in the 「优化建议」
 * inbox and keep the complete focus (nodeId + recordId) instead of dropping it.
 */
export function evolutionEntryRoute(
  focus: EvolutionRecordEntryFocus,
  state: SkillEvolutionNodeState | undefined,
): EvolutionEntryRoute {
  const applied = state?.applied;
  const appliedAuto = applied?.origin === 'auto_evolution' ? applied : undefined;
  const pendingLive =
    state?.pending?.origin === 'auto_evolution' && state.pending.expiredReason === undefined
      ? state.pending
      : undefined;
  if (
    appliedAuto !== undefined &&
    (focus.recordId === appliedAuto.proposalId ||
      (focus.recordId === undefined && pendingLive === undefined))
  ) {
    return { kind: 'history', nodeId: focus.nodeId };
  }
  return { kind: 'suggestions', focus };
}
