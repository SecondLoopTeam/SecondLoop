import { describe, expect, it } from 'vitest';
import {
  cacheHitCount,
  deriveNodeStreams,
  describeSkipReason,
  formatCost,
  formatDuration,
  formatRunLabel,
  runtimesFromRunView,
  toolActionSummary,
  totalRunDurationMs,
  totalRunTokens,
} from './run-state.js';

/**
 * The card and top-bar formatters. Each case pins a string the design prints verbatim —
 * `12.4 s`, `$0.0012`, `第 14 次 · 10:28 · 待拍板` — because the string *is* the contract
 * here: a wrong unit, or a truncated UUID where an ordinal belongs, is the regression.
 */

describe('formatDuration', () => {
  it('uses milliseconds below a second and seconds with one decimal above', () => {
    expect(formatDuration(840)).toBe('840 ms');
    expect(formatDuration(12_400)).toBe('12.4 s');
  });

  it('switches to minutes so a long step does not read as three digits of seconds', () => {
    expect(formatDuration(95_000)).toBe('1m 35s');
  });
});

describe('formatCost', () => {
  it('keeps four decimals under a cent, which is where sandbox runs actually land', () => {
    expect(formatCost(1_200)).toBe('$0.0012');
  });

  it('rounds to cents once the amount is worth cents', () => {
    expect(formatCost(2_410_000)).toBe('$2.41');
  });
});

describe('formatRunLabel', () => {
  const labels = { waiting_approval: '待拍板', succeeded: '已完成' };

  it('prints the ordinal, the clock time and the status word, not a run id', () => {
    const label = formatRunLabel(
      { runNumber: 14, createdAt: '2026-12-05T02:28:00.000Z', status: 'waiting_approval' },
      labels,
      'Asia/Shanghai',
    );
    expect(label).toBe('第 14 次 · 10:28 · 待拍板');
  });

  it('falls back to the raw status when no label is registered', () => {
    const label = formatRunLabel(
      { runNumber: 1, createdAt: '2026-12-05T02:28:00.000Z', status: 'aborted' },
      labels,
      'Asia/Shanghai',
    );
    expect(label).toBe('第 1 次 · 10:28 · aborted');
  });
});

describe('totalRunDurationMs', () => {
  it('sums each step’s elapsed time, preferring the view field then usage', () => {
    const run = {
      nodes: [
        { nodeId: 'a', nodeType: 'step', state: 'succeeded', attempt: 1, durationMs: 1200 },
        { nodeId: 'b', nodeType: 'step', state: 'succeeded', attempt: 1, usage: { durationMs: 800 } },
        { nodeId: 'c', nodeType: 'step', state: 'skipped', attempt: 1 },
      ],
    } as never;
    expect(totalRunDurationMs(run)).toBe(2000);
  });

  it('ignores an artifact that repeats its step’s duration', () => {
    // `buildRunView` stamps the same `durationMs` on the step and the artifact it fills;
    // summing both doubled the run total (11.0 s of work reported as 22.0 s).
    const run = {
      nodes: [
        { nodeId: 's1', nodeType: 'step', state: 'succeeded', attempt: 1, durationMs: 11_000 },
        { nodeId: 'a1', nodeType: 'artifact', state: 'succeeded', attempt: 1, durationMs: 11_000 },
      ],
    } as never;
    expect(totalRunDurationMs(run)).toBe(11_000);
  });

  it('treats a node that reported nothing as zero rather than NaN', () => {
    const run = {
      nodes: [{ nodeId: 'a', nodeType: 'step', state: 'queued', attempt: 1 }],
    } as never;
    expect(totalRunDurationMs(run)).toBe(0);
  });

  it('falls back to the wall-clock span for a failed step that reported no duration', () => {
    // A container that died before finishing leaves no usage report, so both `durationMs`
    // and `usage.durationMs` are absent. The view still has the start/finish marks; using
    // them keeps a run that really ran for ~12s from reading "0.0 秒".
    const run = {
      nodes: [
        { nodeId: 'ok', nodeType: 'step', state: 'succeeded', attempt: 1, durationMs: 5000 },
        {
          nodeId: 'bad',
          nodeType: 'step',
          state: 'failed',
          attempt: 1,
          startedAt: '2026-12-05T02:28:00.000Z',
          finishedAt: '2026-12-05T02:28:12.500Z',
        },
      ],
    } as never;
    expect(totalRunDurationMs(run)).toBe(17_500);
  });

  it('also covers an aborted step and a failed step that reported only zeros', () => {
    const run = {
      nodes: [
        {
          nodeId: 'gone',
          nodeType: 'step',
          state: 'aborted',
          attempt: 1,
          durationMs: 0,
          usage: { durationMs: 0 },
          startedAt: '2026-12-05T02:28:00.000Z',
          finishedAt: '2026-12-05T02:28:03.000Z',
        },
      ],
    } as never;
    expect(totalRunDurationMs(run)).toBe(3000);
  });

  it('keeps a non-zero usage even when the view’s durationMs is zero', () => {
    const run = {
      nodes: [
        {
          nodeId: 'partial',
          nodeType: 'step',
          state: 'succeeded',
          attempt: 1,
          durationMs: 0,
          usage: { durationMs: 4200 },
        },
      ],
    } as never;
    expect(totalRunDurationMs(run)).toBe(4200);
  });

  it('does not invent a duration for a succeeded step that genuinely reported zero', () => {
    const run = {
      nodes: [
        {
          nodeId: 'instant',
          nodeType: 'step',
          state: 'succeeded',
          attempt: 1,
          startedAt: '2026-12-05T02:28:00.000Z',
          finishedAt: '2026-12-05T02:28:09.000Z',
        },
      ],
    } as never;
    // A success with no reported time stays zero: a timestamp pair alone is not proof the
    // step measured its own cost, and guessing here would restate the bug in the other direction.
    expect(totalRunDurationMs(run)).toBe(0);
  });
});

describe('totalRunTokens', () => {
  it('sums prompt+completion across step nodes and includes an aborted step', () => {
    const run = {
      nodes: [
        {
          nodeId: 'ok',
          nodeType: 'step',
          state: 'succeeded',
          attempt: 1,
          usage: { promptTokens: 300, completionTokens: 140 },
        },
        {
          nodeId: 'gone',
          nodeType: 'step',
          state: 'aborted',
          attempt: 1,
          usage: { promptTokens: 800, completionTokens: 220 },
        },
      ],
    } as never;
    expect(totalRunTokens(run)).toBe(1460);
  });

  it('does not double-count the artifact that repeats its step’s usage', () => {
    const run = {
      nodes: [
        { nodeId: 's1', nodeType: 'step', state: 'succeeded', attempt: 1, usage: { promptTokens: 100, completionTokens: 50 } },
        { nodeId: 'a1', nodeType: 'artifact', state: 'succeeded', attempt: 1, usage: { promptTokens: 100, completionTokens: 50 } },
      ],
    } as never;
    expect(totalRunTokens(run)).toBe(150);
  });

  it('treats a step that reported no usage as zero', () => {
    const run = {
      nodes: [{ nodeId: 's', nodeType: 'step', state: 'queued', attempt: 1 }],
    } as never;
    expect(totalRunTokens(run)).toBe(0);
  });
});

describe('cacheHitCount', () => {  it('counts only step nodes explicitly marked as served from cache', () => {
    const run = {
      nodes: [
        { nodeId: 'a', nodeType: 'step', state: 'succeeded', attempt: 1, fromCache: true },
        { nodeId: 'b', nodeType: 'step', state: 'succeeded', attempt: 1, fromCache: false },
        { nodeId: 'c', nodeType: 'step', state: 'succeeded', attempt: 1 },
        // An artifact inherits `fromCache` from its step; counting it doubled the badge.
        { nodeId: 'd', nodeType: 'artifact', state: 'succeeded', attempt: 1, fromCache: true },
      ],
    } as never;
    expect(cacheHitCount(run)).toBe(1);
  });
});

describe('describeSkipReason', () => {
  it('turns every planner tag into a sentence, so the card shows no enum name', () => {
    for (const tag of ['stale', 'not_reachable', 'branch_not_selected', 'pruned']) {
      const text = describeSkipReason(tag);
      expect(text).not.toBe(tag);
      // The card prints this verbatim; ASCII identifiers there are the regression.
      expect(text).toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it('falls back to plain language for a reason it does not know', () => {
    expect(describeSkipReason('some_future_reason')).toBe('本次运行未计算此节点');
  });

  it('describes a human-relay skip in plain Chinese', () => {
    expect(describeSkipReason('relayed')).toBe('已人工接力跳过');
  });
});

describe('runtimesFromRunView', () => {
  /**
   * The card's readout is elapsed time, and a refreshed page reads it from here.
   *
   * `sandboxSeconds` is container time, which is zero for an LLM step — most of the graph.
   * Deriving the duration from it alone made every such step show "0 ms" after a refresh
   * while the live stream had shown the real number.
   */
  it('prefers the reported elapsed time over the container seconds', () => {
    const runtimes = runtimesFromRunView({
      nodes: [
        {
          nodeId: 'write-note',
          state: 'succeeded',
          attempt: 1,
          usage: {
            promptTokens: 694,
            completionTokens: 783,
            sandboxSeconds: 0,
            modelCalls: 1,
            durationMs: 6512,
          },
        },
      ],
    } as never);

    expect(runtimes['write-note']?.usage?.durationMs).toBe(6512);
  });

  it('carries the AI-original id and URL so the card can guard 对比/恢复', () => {
    const runtimes = runtimesFromRunView({
      nodes: [
        {
          nodeId: 'art-1',
          state: 'succeeded',
          attempt: 1,
          aiOriginalArtifactId: 'ai-orig-1',
          aiOriginalArtifactUrl: '/api/artifacts/ai-orig-1',
        },
        { nodeId: 'art-2', state: 'succeeded', attempt: 1 },
      ],
    } as never);

    expect(runtimes['art-1']?.aiOriginalArtifactId).toBe('ai-orig-1');
    expect(runtimes['art-1']?.aiOriginalArtifactUrl).toBe('/api/artifacts/ai-orig-1');
    // Absent on the view stays absent, so the guard is `!== undefined` and not truthiness.
    expect(runtimes['art-2']?.aiOriginalArtifactId).toBeUndefined();
  });

  it('carries the branch outcome so a losing candidate can fold', () => {
    // A rejected candidate keeps its artifact — it had to exist for the operator to
    // compare — so the card cannot infer "pruned" from state alone the way it can for a
    // skipped node. Without this flag both covers stayed on the canvas looking live.
    const runtimes = runtimesFromRunView({
      nodes: [
        { nodeId: 'varA', state: 'succeeded', attempt: 1, branchOutcome: 'selected' },
        { nodeId: 'varB', state: 'succeeded', attempt: 1, branchOutcome: 'rejected' },
      ],
    } as never);

    expect(runtimes['varA']?.branchOutcome).toBe('selected');
    expect(runtimes['varB']?.branchOutcome).toBe('rejected');
  });

  it('carries fromCache and cacheSourceRunId so a refreshed page shows the reuse pill', () => {
    const runtimes = runtimesFromRunView({
      nodes: [
        {
          nodeId: 'step-cached',
          nodeType: 'step',
          state: 'succeeded',
          attempt: 1,
          fromCache: true,
          cacheSourceRunId: 'run-source-7',
        },
        {
          nodeId: 'step-fresh',
          nodeType: 'step',
          state: 'succeeded',
          attempt: 1,
          fromCache: false,
        },
      ],
    } as never);

    expect(runtimes['step-cached']?.fromCache).toBe(true);
    expect(runtimes['step-cached']?.cacheSourceRunId).toBe('run-source-7');
    expect(runtimes['step-fresh']?.fromCache).toBe(false);
    expect(runtimes['step-fresh']?.cacheSourceRunId).toBeUndefined();
  });

  it('carries the produced media files so the card can count a real list (Issue #169)', () => {
    const runtimes = runtimesFromRunView({
      nodes: [
        {
          nodeId: 'img-list',
          state: 'succeeded',
          attempt: 1,
          mediaUrls: ['/a.png', '/b.png'],
          items: [{ url: '/a.png' }, { url: '/b.png' }],
        },
        { nodeId: 'img-empty', state: 'succeeded', attempt: 1 },
      ],
    } as never);

    expect(runtimes['img-list']?.mediaUrls).toEqual(['/a.png', '/b.png']);
    expect(runtimes['img-list']?.items).toHaveLength(2);
    // Absent stays absent (not an empty array), so the card's `?.length` fallbacks work.
    expect(runtimes['img-empty']?.mediaUrls).toBeUndefined();
    expect(runtimes['img-empty']?.items).toBeUndefined();
  });
});

describe('deriveNodeStreams cache source run id (P2-1)', () => {
  it('records sourceRunId from the artifact_ready payload when the result came from cache', () => {
    const streams = deriveNodeStreams([
      {
        runId: 'run-2',
        nodeId: 'art-1',
        attempt: 1,
        seq: 1,
        ts: 1000,
        kind: 'artifact_ready',
        payload: { fromCache: true, sourceRunId: 'run-source-7' },
      },
      {
        runId: 'run-2',
        nodeId: 'art-2',
        attempt: 1,
        seq: 2,
        ts: 2000,
        kind: 'artifact_ready',
        payload: { fromCache: false },
      },
    ]);
    expect(streams['art-1']?.fromCache).toBe(true);
    expect(streams['art-1']?.cacheSourceRunId).toBe('run-source-7');
    expect(streams['art-2']?.fromCache).toBe(false);
    expect(streams['art-2']?.cacheSourceRunId).toBeUndefined();
  });

  it('does not mark a same-run replay as cross-run cache reuse (P0-4)', () => {
    const streams = deriveNodeStreams([
      {
        runId: 'run-2',
        nodeId: 'art-1',
        attempt: 1,
        seq: 1,
        ts: 1000,
        kind: 'artifact_ready',
        payload: { fromCache: true, sourceRunId: 'run-2', artifactId: 'own-row' },
      },
    ]);
    expect(streams['art-1']?.fromCache).toBe(false);
    expect(streams['art-1']?.cacheSourceRunId).toBeUndefined();
  });

  it('still marks a different source run as cross-run cache reuse', () => {
    const streams = deriveNodeStreams([
      {
        runId: 'run-2',
        nodeId: 'art-1',
        attempt: 1,
        seq: 1,
        ts: 1000,
        kind: 'artifact_ready',
        payload: { fromCache: true, sourceRunId: 'run-1', artifactId: 'old-row' },
      },
    ]);
    expect(streams['art-1']?.fromCache).toBe(true);
    expect(streams['art-1']?.cacheSourceRunId).toBe('run-1');
  });
});

describe('toolActionSummary', () => {
  it('keeps a Chinese browser action summary the gateway already wrote', () => {
    // The p23-live fixture's detail is a full Chinese action phrase; the card and the Live
    // Watch top bar both show it verbatim.
    expect(toolActionSummary('browser_goto', '打开抖音用户主页并定位最近作品列表')).toBe(
      '打开抖音用户主页并定位最近作品列表',
    );
    expect(toolActionSummary('browser_goto', '打开 www.douyin.com/user/example')).toBe(
      '打开 www.douyin.com/user/example',
    );
  });

  it('never leaks a raw workspace path into the capsule — falls back to the Chinese label', () => {
    // Run #6 showed a raw `input/config.json` in the running capsule. A sandbox tool reports
    // its relative path as the detail; the capsule must read as an action, not a filename.
    expect(toolActionSummary('read_file', 'input/config.json')).toBe('读取输入内容');
    expect(toolActionSummary('read_file', 'input/upstream/target/target.txt')).toBe('读取输入内容');
    expect(toolActionSummary('write_file', 'output/report.json')).toBe('保存中间结果');
    expect(toolActionSummary('copy_file', '/workspace/output/cover.png')).toBe('整理输出文件');
  });

  it('drops an English-only detail rather than exposing an untranslated token', () => {
    expect(toolActionSummary('browser_wait', 'networkidle')).toBe('等待页面');
    expect(toolActionSummary('browser_scroll', 'down')).toBe('滚动页面');
  });

  it('uses the action label alone when no detail was reported', () => {
    expect(toolActionSummary('browser_snapshot')).toBe('检查页面');
    expect(toolActionSummary('read_file', undefined)).toBe('读取输入内容');
  });
});

describe('deriveNodeStreams — browser_scroll end detail (Live Watch top bar)', () => {
  it('syncs the real scroll result onto the running capsule by call id', () => {
    const streams = deriveNodeStreams([
      { runId: 'r', nodeId: 'n1', attempt: 1, seq: 1, ts: 1, kind: 'tool_start', payload: { toolCallId: 'c1', toolName: 'browser_scroll', detail: '向下滚动页面' } },
      { runId: 'r', nodeId: 'n1', attempt: 1, seq: 2, ts: 2, kind: 'tool_end', payload: { toolCallId: 'c1', toolName: 'browser_scroll', detail: '向下滚动页面（实际位移 720px，目标内部容器）' } },
    ]);
    const tool = streams['n1']?.tools.at(-1);
    expect(tool?.status).toBe('succeeded');
    expect(tool?.detail).toContain('位移');
    expect(tool?.detail).toContain('720');
  });

  it('leaves another tool’s start detail untouched', () => {
    const streams = deriveNodeStreams([
      { runId: 'r', nodeId: 'n1', attempt: 1, seq: 1, ts: 1, kind: 'tool_start', payload: { toolCallId: 'c2', toolName: 'browser_goto', detail: '打开 www.douyin.com/user/x' } },
      { runId: 'r', nodeId: 'n1', attempt: 1, seq: 2, ts: 2, kind: 'tool_end', payload: { toolCallId: 'c2', toolName: 'browser_goto', detail: '完成' } },
    ]);
    const tool = streams['n1']?.tools.at(-1);
    expect(tool?.detail).toBe('打开 www.douyin.com/user/x');
  });

  it('does not guess when the end has no call id', () => {
    const streams = deriveNodeStreams([
      { runId: 'r', nodeId: 'n1', attempt: 1, seq: 1, ts: 1, kind: 'tool_start', payload: { toolName: 'browser_scroll', detail: '向下滚动页面' } },
      { runId: 'r', nodeId: 'n1', attempt: 1, seq: 2, ts: 2, kind: 'tool_end', payload: { toolName: 'browser_scroll', detail: '向下滚动页面（实际位移 5px）' } },
    ]);
    const tool = streams['n1']?.tools.at(-1);
    expect(tool?.detail).toBe('向下滚动页面');
  });
});


describe('deriveNodeStreams — concurrent duplicate call id', () => {
  it('does not cross-write scroll detail when two tools share one call id', () => {
    const streams = deriveNodeStreams([
      { runId: 'r', nodeId: 'n1', attempt: 1, seq: 1, ts: 1, kind: 'tool_start', payload: { toolCallId: 'dup', toolName: 'browser_scroll', detail: '向下滚动页面' } },
      { runId: 'r', nodeId: 'n1', attempt: 1, seq: 2, ts: 2, kind: 'tool_start', payload: { toolCallId: 'dup', toolName: 'browser_click', detail: '点击按钮' } },
      { runId: 'r', nodeId: 'n1', attempt: 1, seq: 3, ts: 3, kind: 'tool_end', payload: { toolCallId: 'dup', toolName: 'browser_scroll', detail: '向下滚动页面（实际位移 5px）' } },
    ]);
    const tools = streams['n1']?.tools ?? [];
    const scroll = tools.find((t) => t.name === 'browser_scroll');
    const click = tools.find((t) => t.name === 'browser_click');
    expect(scroll?.detail).toBe('向下滚动页面');
    expect(click?.detail).toBe('点击按钮');
    expect(click?.status).toBe('running');
    expect(scroll?.status).toBe('succeeded');
  });
});

/**
 * Issue #133: item-scoped events belong to the per-item progress matrix, never the parent
 * node stream. A cached child's `artifact_ready` used to paint the whole artifact card as
 * reused and clear a waiting checkpoint on its producer.
 */
describe('deriveNodeStreams item-scoped event isolation (Issue #133)', () => {
  const graph = {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'step-1',
        nodeType: 'step',
        label: '并发步骤',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'x', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 1 },
      },
      {
        id: 'art-1',
        nodeType: 'artifact',
        label: '结果',
        dataType: { media: 'json', cardinality: 'list' },
      },
    ],
    edges: [
      {
        id: 'e1',
        source: 'step-1',
        target: 'art-1',
        direction: 'step_to_artifact',
        slot: 'out',
        kind: 'data',
      },
    ],
  } as never;

  it('does not let an item cache hit set the whole artifact cache flag', () => {
    const itemOnly = deriveNodeStreams(
      [
        {
          runId: 'r',
          nodeId: 'art-1',
          attempt: 1,
          itemKey: 'e1',
          seq: 1,
          ts: 1,
          kind: 'artifact_ready',
          payload: { fromCache: true, sourceRunId: 'run-old', artifactId: 'old', itemKey: 'e1' },
        },
      ],
      graph,
    );
    expect(itemOnly['art-1']?.fromCache ?? false).toBe(false);

    const streams = deriveNodeStreams(
      [
        {
          runId: 'r',
          nodeId: 'art-1',
          attempt: 1,
          itemKey: 'e1',
          seq: 1,
          ts: 1,
          kind: 'artifact_ready',
          payload: { fromCache: true, sourceRunId: 'run-old', artifactId: 'old', itemKey: 'e1' },
        },
        {
          runId: 'r',
          nodeId: 'art-1',
          attempt: 1,
          seq: 2,
          ts: 2,
          kind: 'artifact_ready',
          payload: { fromCache: false, artifactId: 'agg' },
        },
      ],
      graph,
    );
    expect(streams['art-1']?.fromCache).toBe(false);
    expect(streams['art-1']?.cacheSourceRunId).toBeUndefined();
  });

  it('does not let an item artifact_ready clear the parent waiting checkpoint', () => {
    const streams = deriveNodeStreams(
      [
        {
          runId: 'r',
          nodeId: 'step-1',
          attempt: 1,
          seq: 1,
          ts: 1,
          kind: 'checkpoint_waiting',
          payload: { checkpointKind: 'browser_login' },
        },
        {
          runId: 'r',
          nodeId: 'art-1',
          attempt: 1,
          itemKey: 'e1',
          seq: 2,
          ts: 2,
          kind: 'artifact_ready',
          payload: { fromCache: true, itemKey: 'e1' },
        },
      ],
      graph,
    );
    expect(streams['step-1']?.waiting).toBe(true);
    expect(streams['step-1']?.checkpoint?.checkpointKind).toBe('browser_login');
  });

  it('does not let an item checkpoint_waiting paint the parent artifact waiting', () => {
    const streams = deriveNodeStreams(
      [
        {
          runId: 'r',
          nodeId: 'art-1',
          attempt: 1,
          itemKey: 'e1',
          seq: 1,
          ts: 1,
          kind: 'checkpoint_waiting',
          payload: { checkpointKind: 'stalled', itemKey: 'e1' },
        },
      ],
      graph,
    );
    expect(streams['art-1']?.waiting ?? false).toBe(false);
    expect(streams['art-1']?.checkpoint).toBeUndefined();
  });
});


describe('browser queue telemetry (Issue #159)', () => {
  const graph = {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'step-1', nodeType: 'step', label: '并发步骤' },
      { id: 'art-1', nodeType: 'artifact', label: '结果' },
    ],
    edges: [
      {
        id: 'e-out',
        source: 'step-1',
        target: 'art-1',
        direction: 'step_to_artifact',
        slot: 'out',
        kind: 'data',
      },
    ],
  } as never;

  it('tracks a node-level browser queue wait and clears it on acquire', () => {
    const waiting = deriveNodeStreams(
      [
        {
          runId: 'r',
          nodeId: 'step-1',
          attempt: 1,
          seq: 1,
          ts: 1,
          kind: 'browser_queue_waiting',
          payload: { waitingAhead: 2 },
        },
      ],
      graph,
    );
    expect(waiting['step-1']?.browserWaiting).toBe(true);
    expect(waiting['step-1']?.browserWaitingAhead).toBe(2);

    const acquired = deriveNodeStreams(
      [
        {
          runId: 'r',
          nodeId: 'step-1',
          attempt: 1,
          seq: 1,
          ts: 1,
          kind: 'browser_queue_waiting',
          payload: { waitingAhead: 2 },
        },
        {
          runId: 'r',
          nodeId: 'step-1',
          attempt: 1,
          seq: 2,
          ts: 2,
          kind: 'browser_queue_acquired',
          payload: {},
        },
      ],
      graph,
    );
    expect(acquired['step-1']?.browserWaiting).toBe(false);
  });

  it('isolates item queue waits by itemKey and never pollutes the parent stream', () => {
    const streams = deriveNodeStreams(
      [
        {
          runId: 'r',
          nodeId: 'step-1',
          attempt: 1,
          seq: 1,
          ts: 1,
          kind: 'browser_queue_waiting',
          payload: { waitingAhead: 3 },
        },
        {
          runId: 'r',
          nodeId: 'step-1',
          itemKey: 'e1',
          attempt: 1,
          seq: 2,
          ts: 2,
          kind: 'browser_queue_waiting',
          payload: { waitingAhead: 1 },
        },
        {
          runId: 'r',
          nodeId: 'step-1',
          itemKey: 'e2',
          attempt: 1,
          seq: 3,
          ts: 3,
          kind: 'browser_queue_waiting',
          payload: { waitingAhead: 2 },
        },
        {
          runId: 'r',
          nodeId: 'step-1',
          itemKey: 'e1',
          attempt: 1,
          seq: 4,
          ts: 4,
          kind: 'browser_queue_acquired',
          payload: { itemKey: 'e1' },
        },
      ],
      graph,
    );
    expect(streams['step-1']?.browserWaiting).toBe(true);
    expect(streams['step-1']?.text).toBe('');
    expect(streams['step-1']?.itemBrowserQueue).toEqual({
      e1: { waiting: false, attempt: 1 },
      e2: { waiting: true, waitingAhead: 2, attempt: 1 },
    });
  });

  it('clears the producer step queue when the real output artifact reports artifact_ready', () => {
    const streams = deriveNodeStreams(
      [
        {
          runId: 'r',
          nodeId: 'step-1',
          itemKey: 'e1',
          attempt: 1,
          seq: 1,
          ts: 1,
          kind: 'browser_queue_waiting',
          payload: { itemKey: 'e1' },
        },
        {
          runId: 'r',
          nodeId: 'art-1',
          itemKey: 'e1',
          attempt: 1,
          seq: 2,
          ts: 2,
          kind: 'artifact_ready',
          payload: { itemKey: 'e1' },
        },
      ],
      graph,
    );
    expect(streams['step-1']?.itemBrowserQueue).toEqual({
      e1: { waiting: false, attempt: 1 },
    });
    expect(streams['art-1']?.itemBrowserQueue).toBeUndefined();
    expect(streams['step-1']?.fromCache ?? false).toBe(false);
  });

  it('ignores a late waiting event from an older attempt and accepts the newer attempt', () => {
    const streams = deriveNodeStreams(
      [
        {
          runId: 'r',
          nodeId: 'step-1',
          itemKey: 'e1',
          attempt: 2,
          seq: 1,
          ts: 1,
          kind: 'browser_queue_waiting',
          payload: { itemKey: 'e1', waitingAhead: 1 },
        },
        {
          runId: 'r',
          nodeId: 'step-1',
          itemKey: 'e1',
          attempt: 1,
          seq: 2,
          ts: 2,
          kind: 'browser_queue_waiting',
          payload: { itemKey: 'e1', waitingAhead: 9 },
        },
        {
          runId: 'r',
          nodeId: 'step-1',
          itemKey: 'e1',
          attempt: 2,
          seq: 3,
          ts: 3,
          kind: 'browser_queue_acquired',
          payload: { itemKey: 'e1' },
        },
      ],
      graph,
    );
    expect(streams['step-1']?.itemBrowserQueue).toEqual({
      e1: { waiting: false, attempt: 2 },
    });
  });
});
