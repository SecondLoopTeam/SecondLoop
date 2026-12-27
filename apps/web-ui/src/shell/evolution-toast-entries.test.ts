import { describe, expect, it } from 'vitest';
import type {
  SkillEvolutionNodeState,
  SkillVersionEvent,
  SkillVersionView,
} from '@secondloop/core';
import { collectEvolutionToastEntries } from './evolution-toast-entries.js';

function version(id: string, versionNumber: number): SkillVersionView {
  return {
    id,
    workspaceId: 'ws',
    graphId: 'g1',
    nodeId: 's1',
    contentHash: id,
    status: versionNumber === 2 ? 'active' : 'rolled_back',
    origin: 'auto_evolution',
    versionNumber,
    createdAt: `2026-01-0${String(versionNumber)}T00:00:00.000Z`,
  } as SkillVersionView;
}

function rollbackEvent(actor: SkillVersionEvent['actor']): SkillVersionEvent {
  return {
    id: 'evt-rollback',
    workspaceId: 'ws',
    graphId: 'g1',
    nodeId: 's1',
    kind: 'rolled_back',
    ...(actor === undefined ? {} : { actor }),
    baselineVersionId: 'skv-2',
    detail: { reason: '连续失败触发自动回滚' },
    createdAt: '2026-01-04T00:00:00.000Z',
  };
}

function stateWith(event: SkillVersionEvent): SkillEvolutionNodeState {
  return { lastRollback: event, activeVersion: version('skv-2', 2) };
}

const versionsByNode = {
  s1: [version('skv-2', 2), version('skv-5', 5)],
};

describe('collectEvolutionToastEntries — manual restore vs auto rollback (Issue #153 UX bug 1)', () => {
  it('never emits the red rolled_back alert for a manual restore event', () => {
    const entries = collectEvolutionToastEntries({
      evolutionNodes: { s1: stateWith(rollbackEvent('manual')) },
      evolutionRecordList: [],
      versionsByNode,
    });
    expect(entries.filter((entry) => entry.kind === 'rolled_back')).toEqual([]);
  });

  it('treats legacy events without an actor as non-auto (no red alert)', () => {
    const entries = collectEvolutionToastEntries({
      evolutionNodes: { s1: stateWith(rollbackEvent(undefined)) },
      evolutionRecordList: [],
      versionsByNode,
    });
    expect(entries.filter((entry) => entry.kind === 'rolled_back')).toEqual([]);
  });

  it('keeps the red rolled_back alert for system degradation rollbacks (actor auto)', () => {
    const entries = collectEvolutionToastEntries({
      evolutionNodes: { s1: stateWith(rollbackEvent('auto')) },
      evolutionRecordList: [],
      versionsByNode,
    });
    const rollback = entries.find((entry) => entry.kind === 'rolled_back');
    expect(rollback).toBeDefined();
    expect(rollback?.nodeId).toBe('s1');
    expect(rollback?.restoredVersionLabel).toBe('第 2 版');
    expect(rollback?.rollbackReason).toBe('连续失败触发自动回滚');
  });
});
