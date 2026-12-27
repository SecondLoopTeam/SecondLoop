import type {
  SkillEvolutionNodeState,
  SkillEvolutionRecordView,
  SkillVersionEvent,
  SkillVersionView,
} from '@secondloop/core';
import { formatSkillVersionLabel } from '../lib/evolution-status.js';

export interface EvolutionToastEntry {
  key: string;
  nodeId: string;
  kind: 'applied' | 'failed' | 'rolled_back';
  recordId?: string;
  rollbackReason?: string;
  restoredVersionLabel?: string;
}

function rollbackEventReason(event: SkillVersionEvent): string | undefined {
  const detail = event.detail;
  if (typeof detail !== 'object' || detail === null) return undefined;
  for (const key of ['reason', 'reasonMessage', 'message', 'summary', 'reasonCode']) {
    const value = detail[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

function rollbackRestoredLabel(
  state: SkillEvolutionNodeState,
  event: SkillVersionEvent,
  versionsByNode: Readonly<Record<string, readonly SkillVersionView[]>>,
  nodeId: string,
): string | undefined {
  const pool: SkillVersionView[] = [
    ...(versionsByNode[nodeId] ?? []),
    ...(state.versions ?? []),
    ...(state.activeVersion === undefined ? [] : [state.activeVersion]),
  ];
  const targetId = event.baselineVersionId ?? event.versionId ?? state.activeVersion?.id;
  if (targetId !== undefined) {
    const version = pool.find((candidate) => candidate.id === targetId);
    if (version !== undefined) return formatSkillVersionLabel(version);
  }
  if (state.activeVersion !== undefined) return formatSkillVersionLabel(state.activeVersion);
  return undefined;
}

/**
 * Issue #153 UX bug 1: only a system degradation rollback (`actor === 'auto'`) earns the red
 * persistent 「自动回滚 · 需确认」 alert. A manual 「恢复到此版本」 records a `rolled_back`
 * event with `actor === 'manual'` (and legacy events may omit the actor) — those must never
 * surface as the auto-rollback warning; the manual restore path shows its own light toast.
 */
export function collectEvolutionToastEntries(params: {
  evolutionNodes: Readonly<Record<string, SkillEvolutionNodeState>>;
  evolutionRecordList: readonly SkillEvolutionRecordView[];
  versionsByNode: Readonly<Record<string, readonly SkillVersionView[]>>;
}): EvolutionToastEntry[] {
  const { evolutionNodes, evolutionRecordList, versionsByNode } = params;
  const entries: EvolutionToastEntry[] = [];
  for (const [nodeId, state] of Object.entries(evolutionNodes)) {
    if (state.applied !== undefined) {
      const record = evolutionRecordList.find(
        (item) => item.kind === 'proposal' && item.id === state.applied?.proposalId,
      );
      entries.push({
        key: `applied:${state.applied.proposalId}`,
        nodeId,
        kind: 'applied',
        ...(record === undefined ? {} : { recordId: record.id }),
      });
    }
    const latest = state.latestAttempt;
    if (latest?.status === 'failed') {
      const record = evolutionRecordList.find(
        (item) => item.kind === 'attempt' && item.id === latest.id,
      );
      entries.push({
        key: `failed:${latest.id}`,
        nodeId,
        kind: 'failed',
        ...(record === undefined ? {} : { recordId: record.id }),
      });
    }
    const lastRollback = state.lastRollback;
    if (
      lastRollback !== undefined &&
      lastRollback.kind === 'rolled_back' &&
      lastRollback.actor === 'auto'
    ) {
      const rollbackReason = rollbackEventReason(lastRollback);
      const restoredVersionLabel = rollbackRestoredLabel(
        state,
        lastRollback,
        versionsByNode,
        nodeId,
      );
      entries.push({
        key: `rolled_back:${lastRollback.id}`,
        nodeId,
        kind: 'rolled_back',
        ...(rollbackReason === undefined ? {} : { rollbackReason }),
        ...(restoredVersionLabel === undefined ? {} : { restoredVersionLabel }),
      });
    }
  }
  return entries;
}
