import { describe, expect, it } from 'vitest';
import {
  badgeForTask,
  badgesFromTasks,
  capsuleStageLabel,
  capsuleStatus,
  visibleCapsuleTasks,
} from './useStepEditTasks.js';
import type { StepEditTaskSummary } from './useStepEditTaskStream.js';

/**
 * Pure projections feeding the canvas badge and mini capsule (Issue #82 WP2B / 2A). No network,
 * no React: these pin the four-state mapping, the refresh-derived badge map and the "which task
 * does the capsule follow" rule.
 */

function task(over: Partial<StepEditTaskSummary> = {}): StepEditTaskSummary {
  return {
    id: 't1',
    graphId: 'g1',
    nodeId: 'step-1',
    status: 'running',
    round: 1,
    baseRevision: 3,
    instruction: '把价格转人民币',
    errorCode: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...over,
  };
}

describe('badgeForTask', () => {
  it('maps queued/running(round 1) to blue editing', () => {
    expect(badgeForTask(task({ status: 'queued' }))).toMatchObject({ state: 'editing' });
    expect(badgeForTask(task({ status: 'running', round: 1 }))).toMatchObject({ state: 'editing' });
  });

  it('maps a multi-round run and paused_repair to amber repairing with the round', () => {
    expect(badgeForTask(task({ status: 'running', round: 3 }))).toMatchObject({
      state: 'repairing',
      round: 3,
    });
    expect(badgeForTask(task({ status: 'paused_repair', round: 2 }))).toMatchObject({
      state: 'repairing',
      round: 2,
    });
  });

  it('maps ready to the highlighted confirm state', () => {
    expect(badgeForTask(task({ status: 'ready' }))).toMatchObject({ state: 'ready' });
  });

  it('maps stopped/failed to the gentle incomplete state', () => {
    expect(badgeForTask(task({ status: 'stopped' }))).toMatchObject({ state: 'incomplete' });
    expect(badgeForTask(task({ status: 'failed' }))).toMatchObject({ state: 'incomplete' });
  });

  it('drops settled/abandoned tasks', () => {
    for (const status of ['applied', 'abandoned', 'expired']) {
      expect(badgeForTask(task({ status }))).toBeNull();
    }
  });
});

describe('badgesFromTasks', () => {
  it('indexes the badge by node id', () => {
    const map = badgesFromTasks([
      task({ id: 'a', nodeId: 'step-1', status: 'running' }),
      task({ id: 'b', nodeId: 'step-2', status: 'ready' }),
    ]);
    expect(map['step-1']).toMatchObject({ state: 'editing', taskId: 'a' });
    expect(map['step-2']).toMatchObject({ state: 'ready', taskId: 'b' });
  });
});

describe('visibleCapsuleTasks', () => {
  it('hides the capsule of the step focused in the open AI edit drawer', () => {
    const tasks = [
      task({ id: 'a', nodeId: 'step-1', status: 'running' }),
      task({ id: 'b', nodeId: 'step-2', status: 'running' }),
    ];
    expect(visibleCapsuleTasks(tasks, 'step-1').map((entry) => entry.id)).toEqual(['b']);
    expect(visibleCapsuleTasks(tasks, 'step-2').map((entry) => entry.id)).toEqual(['a']);
  });

  it('shows every capsule again when no drawer is focused on that step', () => {
    const tasks = [
      task({ id: 'a', nodeId: 'step-1', status: 'running' }),
      task({ id: 'b', nodeId: 'step-2', status: 'running' }),
    ];
    expect(visibleCapsuleTasks(tasks, null).map((entry) => entry.id)).toEqual(['a', 'b']);
    // A drawer focused on an unrelated node does not hide this task's capsule.
    expect(visibleCapsuleTasks(tasks, 'step-9').map((entry) => entry.id)).toEqual(['a', 'b']);
  });
});

describe('capsule copy', () => {
  it('names the real stage in plain words', () => {
    expect(capsuleStageLabel(task({ status: 'running', round: 1 }))).toBe('AI 正在修改');
    expect(capsuleStageLabel(task({ status: 'running', round: 2 }))).toBe('第 2 轮修复中');
    expect(capsuleStageLabel(task({ status: 'queued' }))).toBe('排队中');
    expect(capsuleStageLabel(task({ status: 'paused_repair', round: 3 }))).toContain('第 3 轮');
  });

  it('maps onto the shared capsule status vocabulary', () => {
    expect(capsuleStatus(task({ status: 'queued' }))).toBe('running');
    expect(capsuleStatus(task({ status: 'running', round: 1 }))).toBe('running');
    expect(capsuleStatus(task({ status: 'running', round: 2 }))).toBe('repairing');
    expect(capsuleStatus(task({ status: 'paused_repair' }))).toBe('paused');
    expect(capsuleStatus(task({ status: 'stopping' }))).toBe('stopped');
  });
});
