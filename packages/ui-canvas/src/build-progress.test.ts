import { describe, expect, it } from 'vitest';
import type { BuildEvent, BuildStreamEvent, GraphMutation } from '@secondloop/core';
import { initBuildProgress, projectBuildEvent } from './build-progress.js';

/**
 * The projection is the one place the six observable facts the build UI shows are derived
 * from the raw event stream, so these tests drive events in order and assert the exact fact
 * each one is supposed to produce:
 *
 * 1. the four-step stage timeline,
 * 2. the accumulated reasoning text,
 * 3. the received-character heartbeat,
 * 4. the draft graph (round replacement + same-round append),
 * 5. the validation conflicts and the per-round round log,
 * 6. the settled / paused / failed outcome and the reset-on-retry semantics.
 *
 * All round numbers are 1-based, matching the shared protocol in the rework brief.
 */

const CREATION = 'job-1';

let seq = 0;
function ev(event: BuildEvent): BuildStreamEvent {
  seq += 1;
  return { ...event, seq, ts: 1_000 + seq, creationId: CREATION } as BuildStreamEvent;
}

function fold(events: BuildStreamEvent[]) {
  return events.reduce(projectBuildEvent, initBuildProgress('graph-1'));
}

const entryNode = (label = '入口 · 指定账号'): GraphMutation => ({
  kind: 'addArtifact',
  node: {
    id: 'entry',
    nodeType: 'artifact',
    label,
    dataType: { media: 'text', cardinality: 'single' },
    sourceInput: { value: '抖音账号' },
  },
});

const fetchStep = (label = '抓取视频列表'): GraphMutation => ({
  kind: 'addStep',
  node: {
    id: 'fetch',
    nodeType: 'step',
    label,
    kind: 'light',
    executionTier: 'fast',
    inputs: [],
    outputs: [],
    config: {},
  },
});

const ghostStep: GraphMutation = {
  kind: 'addStep',
  node: {
    id: 'ghost',
    nodeType: 'step',
    label: '已删除的中间步骤',
    kind: 'light',
    executionTier: 'fast',
    inputs: [],
    outputs: [],
    config: {},
  },
};

const connectEdge: GraphMutation = {
  kind: 'connect',
  edge: { id: 'e1', source: 'entry', target: 'fetch', slot: 'in', kind: 'data' },
};

describe('projectBuildEvent', () => {
  it('builds the four-step timeline from ability_loaded and stage events', () => {
    const state = fold([
      ev({ kind: 'stage', phase: 'loading_capabilities', status: 'started' }),
      ev({ kind: 'ability_loaded', skillCount: 6, accountCount: 2, durationMs: 420 }),
      ev({ kind: 'stage', phase: 'drafting', status: 'started' }),
    ]);

    expect(state.stages.map((s) => s.key)).toEqual(['ability', 'drafting', 'validating', 'finalizing']);
    expect(state.stages[0]?.status).toBe('done');
    expect(state.stages[0]?.meta).toBe('6 个技能 · 2 个已连账号');
    expect(state.stages[0]?.durationMs).toBe(420);
    expect(state.stages[1]?.status).toBe('active');
    expect(state.stages[2]?.status).toBe('pending');
    expect(state.phase).toBe('drafting');
  });

  it('accumulates the reasoning text and honest received-character counts', () => {
    const state = fold([
      ev({ kind: 'reasoning_delta', text: '先识别平台，' }),
      ev({ kind: 'reasoning_delta', text: '再规划四步流水线。' }),
      ev({ kind: 'content_delta', chars: 120 }),
      ev({ kind: 'heartbeat', elapsedMs: 4_000, contentChars: 320, reasoningChars: 11, idleMs: 200 }),
    ]);

    expect(state.reasoning).toBe('先识别平台，再规划四步流水线。');
    expect(state.reasoningChars).toBe(15);
    expect(state.contentChars).toBe(320);
    expect(state.heartbeat).toEqual({
      elapsedMs: 4_000,
      contentChars: 320,
      reasoningChars: 11,
      idleMs: 200,
    });
  });

  it('appends same-round draft_ready batches and ignores a replayed batch', () => {
    const batch: BuildStreamEvent[] = [
      ev({ kind: 'draft_ready', round: 1, mutations: [entryNode(), fetchStep(), connectEdge] }),
    ];
    const afterFirst = fold(batch);
    expect(afterFirst.draftGraph?.nodes.map((n) => n.id).sort()).toEqual(['entry', 'fetch']);
    expect(afterFirst.draftGraph?.edges.map((e) => e.id)).toEqual(['e1']);

    // A second progressive batch in the same round adds one more node.
    const afterSecond = projectBuildEvent(
      afterFirst,
      ev({ kind: 'draft_ready', round: 1, mutations: [{ kind: 'addStep', node: ghostStep.node }] }),
    );
    expect(afterSecond.draftGraph?.nodes).toHaveLength(3);

    // Re-delivering the exact first batch (an afterSeq boundary replay) must not duplicate.
    const afterReplay = batch.reduce(projectBuildEvent, afterSecond);
    expect(afterReplay.draftGraph?.nodes).toHaveLength(3);
    expect(afterReplay.draftGraph?.edges).toHaveLength(1);
  });

  it('replaces the whole draft on a new round (updates same-id nodes, drops removed nodes)', () => {
    const round1 = fold([
      ev({
        kind: 'draft_ready',
        round: 1,
        mutations: [entryNode('入口 v1'), fetchStep('抓取 v1'), ghostStep, connectEdge],
      }),
    ]);
    expect(round1.draftGraph?.nodes.map((n) => n.id).sort()).toEqual(['entry', 'fetch', 'ghost']);

    // Round 2 is a complete replacement: `entry`/`fetch` keep their ids with new labels and
    // `ghost` is gone. The old bug filtered same-id adds, keeping the stale round-1 nodes.
    const round2 = projectBuildEvent(
      round1,
      ev({
        kind: 'draft_ready',
        round: 2,
        mutations: [entryNode('入口 v2'), fetchStep('抓取 v2'), connectEdge],
      }),
    );
    expect(round2.draftGraph?.nodes.map((n) => n.id).sort()).toEqual(['entry', 'fetch']);
    const entry = round2.draftGraph?.nodes.find((n) => n.id === 'entry');
    expect(entry?.label).toBe('入口 v2');
    expect(round2.status).toBe('repairing');
  });

  it('records validation conflicts, enters repairing, and keeps one round-log entry per round', () => {
    const state = fold([
      ev({ kind: 'draft_ready', round: 1, mutations: [entryNode(), fetchStep(), connectEdge] }),
      ev({ kind: 'validation', round: 1, ok: false, conflicts: ['fetch', 'digg_count 类型不匹配'], reason: '字段类型冲突' }),
      ev({ kind: 'repair_round', round: 1, reason: '检测到「抓取」输出与「汇总」输入不匹配' }),
    ]);

    expect(state.status).toBe('repairing');
    expect(state.validation?.ok).toBe(false);
    expect(state.validation?.conflicts).toEqual(['fetch', 'digg_count 类型不匹配']);
    expect(state.repairReason).toBe('检测到「抓取」输出与「汇总」输入不匹配');
    // validation + repair_round for one round collapse to a single entry, preferring the
    // human repair reason.
    expect(state.roundLog).toEqual([{ round: 1, reason: '检测到「抓取」输出与「汇总」输入不匹配' }]);
    expect(state.stages.find((s) => s.key === 'validating')?.status).toBe('active');
  });

  it('logs all three failed rounds even when only validation (no repair_round) is emitted', () => {
    const state = fold([
      ev({ kind: 'validation', round: 1, ok: false, conflicts: ['a'], reason: '第 1 轮冲突' }),
      ev({ kind: 'validation', round: 2, ok: false, conflicts: ['b'], reason: '第 2 轮冲突' }),
      ev({ kind: 'validation', round: 3, ok: false, conflicts: ['c'], reason: '第 3 轮冲突' }),
      ev({ kind: 'paused', round: 3, reasonType: 'max_rounds', reason: '连续 3 轮未通过校验' }),
    ]);
    expect(state.status).toBe('paused');
    expect(state.roundLog.map((entry) => entry.round)).toEqual([1, 2, 3]);
    expect(state.roundLog.map((entry) => entry.reason)).toEqual(['第 1 轮冲突', '第 2 轮冲突', '第 3 轮冲突']);
  });

  it('fully resets the projection on a fresh generation (initial create / retry)', () => {
    const before = fold([
      ev({ kind: 'stage', phase: 'loading_capabilities', status: 'started' }),
      ev({ kind: 'reasoning_delta', text: '旧的思考' }),
      ev({ kind: 'draft_ready', round: 1, mutations: [entryNode(), fetchStep(), connectEdge] }),
      ev({ kind: 'validation', round: 1, ok: false, conflicts: ['x'], reason: '旧冲突' }),
      ev({ kind: 'repair_round', round: 1, reason: '旧修复原因' }),
      ev({ kind: 'paused', round: 1, reasonType: 'duplicate', reason: '旧暂停' }),
    ]);
    expect(before.draftGraph).not.toBeNull();
    expect(before.roundLog).toHaveLength(1);

    // `retry` re-emits loading_capabilities started → the whole projection starts over.
    const retried = projectBuildEvent(
      before,
      ev({ kind: 'stage', phase: 'loading_capabilities', status: 'started' }),
    );
    expect(retried.draftGraph).toBeNull();
    expect(retried.draftRound).toBeNull();
    expect(retried.reasoning).toBe('');
    expect(retried.roundLog).toEqual([]);
    expect(retried.validation).toBeNull();
    expect(retried.repairReason).toBeNull();
    expect(retried.failed).toBeNull();
    expect(retried.round).toBe(0);
    expect(retried.status).toBe('running');
    expect(retried.stages[0]?.status).toBe('active');
    expect(retried.stages[1]?.status).toBe('pending');
  });

  it('does not reset history when continuing (round_started, no loading_capabilities)', () => {
    const paused = fold([
      ev({ kind: 'reasoning_delta', text: '保留的思考' }),
      ev({ kind: 'validation', round: 3, ok: false, conflicts: ['c'], reason: '第 3 轮冲突' }),
      ev({ kind: 'paused', round: 3, reasonType: 'max_rounds', reason: '连续 3 轮未通过校验' }),
    ]);
    const resumed = projectBuildEvent(paused, ev({ kind: 'round_started', round: 4 }));
    expect(resumed.status).toBe('repairing');
    expect(resumed.round).toBe(4);
    expect(resumed.reasoning).toBe('保留的思考');
    expect(resumed.roundLog).toEqual([{ round: 3, reason: '第 3 轮冲突' }]);
  });

  it('keeps the repairing state on a second-round draft and settles into a summary', () => {
    const firstDraft = fold([
      ev({ kind: 'ability_loaded', skillCount: 3, accountCount: 1, durationMs: 300 }),
      ev({ kind: 'draft_ready', round: 1, mutations: [entryNode(), fetchStep(), connectEdge] }),
      ev({ kind: 'validation', round: 1, ok: false, conflicts: ['fetch'], reason: '字段冲突' }),
      ev({ kind: 'repair_round', round: 1, reason: '正在修复' }),
      ev({ kind: 'round_started', round: 2 }),
      ev({ kind: 'draft_ready', round: 2, mutations: [entryNode(), fetchStep(), connectEdge] }),
    ]);
    expect(firstDraft.status).toBe('repairing');

    const settled = fold([
      ev({ kind: 'ability_loaded', skillCount: 3, accountCount: 1, durationMs: 300 }),
      ev({ kind: 'draft_ready', round: 1, mutations: [entryNode(), fetchStep(), connectEdge] }),
      ev({ kind: 'validation', round: 1, ok: true, conflicts: [] }),
      ev({ kind: 'applied', graphId: 'graph-1', stepCount: 2, edgeCount: 1 }),
      ev({ kind: 'settled', graphId: 'graph-1', stepCount: 4, edgeCount: 3, repairRounds: 0, durationMs: 24_000 }),
    ]);
    expect(settled.status).toBe('settled');
    expect(settled.stages.every((s) => s.status === 'done')).toBe(true);
    expect(settled.settled).toEqual({
      graphId: 'graph-1',
      stepCount: 4,
      edgeCount: 3,
      repairRounds: 0,
      durationMs: 24_000,
    });
  });

  it('routes soft-pause and failure to their recovery states', () => {
    const paused = fold([
      ev({ kind: 'repair_round', round: 2, reason: '字段类型冲突' }),
      ev({ kind: 'paused', round: 3, reasonType: 'max_rounds', reason: '连续 3 轮未通过校验' }),
    ]);
    expect(paused.status).toBe('paused');
    expect(paused.pauseType).toBe('max_rounds');
    expect(paused.repairReason).toBe('连续 3 轮未通过校验');

    const failed = fold([ev({ kind: 'failed', message: '上游模型鉴权失败', code: '401' })]);
    expect(failed.status).toBe('failed');
    expect(failed.failed).toEqual({ message: '上游模型鉴权失败', code: '401' });
  });

  it('does not revert drafting to active when reasoning arrives after the first draft', () => {
    const afterDraft = fold([
      ev({ kind: 'ability_loaded', skillCount: 2, accountCount: 1, durationMs: 200 }),
      ev({ kind: 'reasoning_delta', text: '先识别平台，' }),
      ev({
        kind: 'draft_ready',
        round: 1,
        mutations: [entryNode(), fetchStep(), connectEdge],
      }),
    ]);
    expect(afterDraft.stages.find((stage) => stage.key === 'drafting')?.status).toBe('done');
    expect(afterDraft.stages.find((stage) => stage.key === 'validating')?.status).toBe('active');

    // Round 2 repair streams fresh reasoning; step 2 must stay done and step 3 stay active.
    const round2 = projectBuildEvent(afterDraft, ev({ kind: 'round_started', round: 2 }));
    const withRepairReasoning = projectBuildEvent(
      round2,
      ev({ kind: 'reasoning_delta', text: '修复字段映射。' }),
    );
    expect(withRepairReasoning.reasoning).toBe('先识别平台，修复字段映射。');
    expect(withRepairReasoning.reasoningChars).toBe('先识别平台，修复字段映射。'.length);
    expect(withRepairReasoning.stages.find((stage) => stage.key === 'drafting')?.status).toBe(
      'done',
    );
    expect(withRepairReasoning.stages.find((stage) => stage.key === 'validating')?.status).toBe(
      'active',
    );
    expect(withRepairReasoning.status).toBe('repairing');
  });
});
