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
 * 4. the accumulating draft graph,
 * 5. the validation conflicts,
 * 6. the settled / paused / failed outcome.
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

const entryNode: GraphMutation = {
  kind: 'addArtifact',
  node: {
    id: 'entry',
    nodeType: 'artifact',
    label: '入口 · 指定账号',
    dataType: { media: 'text', cardinality: 'single' },
    sourceInput: { value: '抖音账号' },
  },
};

const fetchStep: GraphMutation = {
  kind: 'addStep',
  node: {
    id: 'fetch',
    nodeType: 'step',
    label: '抓取视频列表',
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
    // The heartbeat's larger content count wins; no percentage or ETA is ever derived.
    expect(state.contentChars).toBe(320);
    expect(state.heartbeat).toEqual({
      elapsedMs: 4_000,
      contentChars: 320,
      reasoningChars: 11,
      idleMs: 200,
    });
  });

  it('accumulates the draft graph across draft_ready batches and ignores a replayed batch', () => {
    const batch: BuildStreamEvent[] = [
      ev({ kind: 'draft_ready', round: 0, mutations: [entryNode, fetchStep, connectEdge] }),
    ];
    const afterFirst = fold(batch);
    expect(afterFirst.draftGraph?.nodes.map((n) => n.id).sort()).toEqual(['entry', 'fetch']);
    expect(afterFirst.draftGraph?.edges.map((e) => e.id)).toEqual(['e1']);

    // A second progressive batch adds one more node.
    const afterSecond = projectBuildEvent(
      afterFirst,
      ev({
        kind: 'draft_ready',
        round: 0,
        mutations: [
          {
            kind: 'addStep',
            node: {
              id: 'summarize',
              nodeType: 'step',
              label: '汇总导出表格',
              kind: 'light',
              executionTier: 'fast',
              inputs: [],
              outputs: [],
              config: {},
            },
          },
        ],
      }),
    );
    expect(afterSecond.draftGraph?.nodes).toHaveLength(3);

    // Re-delivering the exact first batch (an afterSeq boundary replay) must not duplicate.
    const afterReplay = batch.reduce(projectBuildEvent, afterSecond);
    expect(afterReplay.draftGraph?.nodes).toHaveLength(3);
    expect(afterReplay.draftGraph?.edges).toHaveLength(1);
  });

  it('records validation conflicts and enters the repairing state', () => {
    const state = fold([
      ev({ kind: 'draft_ready', round: 0, mutations: [entryNode, fetchStep, connectEdge] }),
      ev({ kind: 'validation', round: 1, ok: false, conflicts: ['fetch', 'digg_count 类型不匹配'], reason: '字段类型冲突' }),
      ev({ kind: 'repair_round', round: 1, reason: '检测到「抓取」输出与「汇总」输入不匹配' }),
    ]);

    expect(state.status).toBe('repairing');
    expect(state.validation?.ok).toBe(false);
    expect(state.validation?.conflicts).toEqual(['fetch', 'digg_count 类型不匹配']);
    expect(state.repairReason).toBe('检测到「抓取」输出与「汇总」输入不匹配');
    expect(state.roundLog).toEqual([{ round: 1, reason: '检测到「抓取」输出与「汇总」输入不匹配' }]);
    expect(state.stages.find((s) => s.key === 'validating')?.status).toBe('active');
  });

  it('settles into a complete timeline with a summary', () => {
    const state = fold([
      ev({ kind: 'ability_loaded', skillCount: 3, accountCount: 1, durationMs: 300 }),
      ev({ kind: 'draft_ready', round: 0, mutations: [entryNode, fetchStep, connectEdge] }),
      ev({ kind: 'validation', round: 0, ok: true, conflicts: [] }),
      ev({ kind: 'applied', graphId: 'graph-1', stepCount: 4, edgeCount: 3 }),
      ev({ kind: 'settled', graphId: 'graph-1', stepCount: 4, edgeCount: 3, repairRounds: 0, durationMs: 24_000 }),
    ]);

    expect(state.status).toBe('settled');
    expect(state.stages.every((s) => s.status === 'done')).toBe(true);
    expect(state.settled).toEqual({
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

  it('leaves a pause when the job resumes (round_started after continue)', () => {
    const paused = fold([
      ev({ kind: 'paused', round: 3, reasonType: 'max_rounds', reason: '连续 3 轮未通过校验' }),
    ]);
    const resumed = projectBuildEvent(paused, ev({ kind: 'round_started', round: 4 }));
    expect(resumed.status).toBe('repairing');
    expect(resumed.round).toBe(4);
  });
});
