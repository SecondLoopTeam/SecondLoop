import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent, GraphIR, RunView, SkillSummary, StepNode } from '@secondloop/core';
import {
  DEFAULT_TRANSFORM_OP,
  STEP_STATUS_LABEL,
  TRANSFORM_OP_LABEL,
  TRANSFORM_OPS,
  artifactFailureMessage,
  buildMcpToolCalls,
  buildTraceTimeline,
  mcpMountStatusView,
  consumerStepsOf,
  downstreamArtifactsOf,
  filterTraceEventsForItem,
  formatDurationZh,
  isApprovalPoint,
  producerStepOf,
  stepPurpose,
  stepStatusKey,
  translateToolDetail,
  upstreamArtifactsOf,
  usageLine,
} from './node-detail-helpers.js';

/**
 * The drawer's behaviour is mostly pure: which nodes an edge links, how a run status reads,
 * and — most importantly — how a raw event log becomes a human timeline. These tests pin the
 * translation boundary so no English event kind can leak onto the screen.
 */

function event(
  seq: number,
  kind: CanvasStreamEvent['kind'],
  payload: Record<string, unknown> = {},
  nodeId = 'art-1',
): CanvasStreamEvent {
  return { runId: 'run-1', nodeId, attempt: 1, seq, ts: seq, kind, payload };
}

/** entry → step1 → art1 → step2 */
function graph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'entry', nodeType: 'artifact', label: '入口需求', dataType: { media: 'text', cardinality: 'single' } },
      {
        id: 'step-1',
        nodeType: 'step',
        label: '改写文案',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'xhs', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 8192 },
      },
      { id: 'art-1', nodeType: 'artifact', label: '首图文案', dataType: { media: 'markdown', cardinality: 'single' } },
      {
        id: 'step-2',
        nodeType: 'step',
        label: '合规校对',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: { mode: 'inline_prompt', prompt: '校对' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 8192 },
      },
    ],
    edges: [
      { id: 'e1', source: 'entry', target: 'step-1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 'step-1', target: 'art-1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e3', source: 'art-1', target: 'step-2', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
    ],
  };
}

describe('graph links', () => {
  it('resolves a step’s upstream inputs and downstream outputs', () => {
    const g = graph();
    expect(upstreamArtifactsOf(g, 'step-1').map((n) => n.id)).toEqual(['entry']);
    expect(downstreamArtifactsOf(g, 'step-1').map((n) => n.id)).toEqual(['art-1']);
  });

  it('finds the producer step of an artifact and its consumers', () => {
    const g = graph();
    expect(producerStepOf(g, 'art-1')?.id).toBe('step-1');
    expect(consumerStepsOf(g, 'art-1').map((n) => n.id)).toEqual(['step-2']);
  });

  it('checks only the first data output for approval-point status', () => {
    const g = graph();
    expect(isApprovalPoint(g, 'step-1')).toBe(false);
    expect(isApprovalPoint(g, 'art-1')).toBe(false);
    const multi: GraphIR = {
      ...g,
      nodes: [
        ...g.nodes,
        { id: 'art-2', nodeType: 'artifact', label: '第二输出', dataType: { media: 'text', cardinality: 'single' }, requiresApproval: true },
        { id: 'art-branch', nodeType: 'artifact', label: '分支', dataType: { media: 'text', cardinality: 'single' }, requiresApproval: true },
      ],
      edges: [
        ...g.edges,
        { id: 'e-extra-data', source: 'step-1', target: 'art-2', direction: 'step_to_artifact', slot: 'out2', kind: 'data' },
        { id: 'e-extra-branch', source: 'step-1', target: 'art-branch', direction: 'step_to_artifact', slot: 'branch', kind: 'branch' },
      ],
    };
    expect(isApprovalPoint(multi, 'step-1')).toBe(false);
    expect(isApprovalPoint(multi, 'art-2')).toBe(true);
    const firstApproval: GraphIR = {
      ...multi,
      nodes: multi.nodes.map((node) =>
        node.id === 'art-1' && node.nodeType === 'artifact'
          ? { ...node, requiresApproval: true }
          : node,
      ),
    };
    expect(isApprovalPoint(firstApproval, 'step-1')).toBe(true);
  });
});

describe('stepPurpose', () => {
  it('describes an MCP step as a direct tool call with no model tokens, not a skill package', () => {
    const text = stepPurpose(
      {
        id: 'mcp-1',
        nodeType: 'step',
        label: '检索知识库（MCP）',
        kind: 'mcp',
        executionTier: 'fast',
        inputs: [],
        outputs: [],
        config: {},
        mcp: { serverId: 'srv-1', toolName: 'search_docs', arguments: {} },
      },
      undefined,
    );
    expect(text).toBe('这一步会直接调用所选 MCP 服务器的工具并输出结果，不消耗大模型 Token。');
    expect(text).not.toContain('技能包');
  });

  it('describes a skill step with mounted MCP servers as an autonomous step composing them on demand', () => {
    const text = stepPurpose(
      {
        id: 'skill-mcp-1',
        nodeType: 'step',
        label: '自主检索',
        kind: 'skill',
        executionTier: 'fast',
        inputs: [],
        outputs: [],
        config: {},
        mcpServers: [{ serverId: 'srv-1' }, { serverId: 'srv-2' }],
      },
      undefined,
    );
    expect(text).toContain('自主技能步骤');
    expect(text).toContain('已挂载 2 个 MCP 服务器');
    expect(text).toContain('运行时按需组合调用');
  });

  it('keeps the skill description and notes mounted MCP servers when both exist', () => {
    const text = stepPurpose(
      {
        id: 'skill-mcp-2',
        nodeType: 'step',
        label: '自主检索',
        kind: 'skill',
        executionTier: 'fast',
        inputs: [],
        outputs: [],
        config: {},
        mcpServers: [{ serverId: 'srv-1' }],
      },
      {
        uri: 'skill://search',
        name: '检索技能',
        description: '检索并整理资料',
        role: 'business',
        allowedTools: [],
        executionTier: 'fast',
        inputs: [],
        outputs: [],
        configSchema: [],
      },
    );
    expect(text).toContain('检索并整理资料');
    expect(text).toContain('已挂载 1 个 MCP 服务器');
    expect(text).toContain('运行时按需组合调用');
  });
});

describe('stepPurpose — plain Chinese intro (Issue #159)', () => {
  const skillWith = (description: string): SkillSummary => ({
    uri: 'skill://browser',
    name: '浏览器操作',
    description,
    role: 'business',
    allowedTools: [],
    executionTier: 'fast',
    inputs: [],
    outputs: [],
    configSchema: [],
  });

  it('prefers a Chinese skill description and strips workspace paths', () => {
    const node = graph().nodes.find((candidate) => candidate.id === 'step-1') as StepNode;
    expect(stepPurpose(node, skillWith('抓取评论并写入 /workspace/output/comments.json'))).toBe(
      '抓取评论并写入',
    );
  });

  it('ignores the default English browser-agent objective and uses a Chinese one', () => {
    const node = {
      ...(graph().nodes.find((candidate) => candidate.id === 'step-1') as StepNode),
      config: { objective: '打开每个视频的详情页并整理高赞评论' },
    };
    expect(stepPurpose(node, skillWith(''))).toBe('打开每个视频的详情页并整理高赞评论');
    const defaultEnglish = {
      ...node,
      config: { objective: "Complete the operator's web task and organize the results." },
    };
    expect(stepPurpose(defaultEnglish, skillWith(''))).toBe('这一步使用技能包处理上游输入并产出结果。');
  });
});

describe('status and formatting', () => {
  it('maps a failed step to failed but keeps an aborted step as its own key', () => {
    // An operator stop must not read as a crash: it maps to 已中止, not 失败.
    expect(stepStatusKey('aborted')).toBe('aborted');
    expect(stepStatusKey('failed')).toBe('failed');
    expect(STEP_STATUS_LABEL.aborted).toBe('已中止');
    expect(STEP_STATUS_LABEL.failed).toBe('失败');
    expect(stepStatusKey('waiting_approval', { loginWaiting: true })).toBe('needs_login');
    expect(stepStatusKey('succeeded')).toBe('succeeded');
    expect(stepStatusKey(undefined)).toBe('ready');
  });

  it('formats durations in Chinese rather than the raw `12.4 s`', () => {
    expect(formatDurationZh(12_400)).toBe('12.4 秒');
    expect(formatDurationZh(840)).toBe('840 毫秒');
    expect(formatDurationZh(65_000)).toBe('1 分 05 秒');
  });

  it('builds a usage line that omits unreported measurements', () => {
    expect(usageLine({ durationMs: 12_400, tokens: 1234, estimatedCostUsdMicros: 30_000 })).toBe(
      '耗时 12.4 秒 · 1,234 Token · 费用 $0.03',
    );
    expect(usageLine({ durationMs: 500 })).toBe('耗时 500 毫秒');
    expect(usageLine(undefined)).toBe('');
  });

  it('sums prompt+completion when the report carries no pre-summed `tokens` (drawer overview after refresh)', () => {
    // The run view carries a server `UsageReport` (`promptTokens`/`completionTokens`, no
    // `tokens`). The drawer overview reads it directly, so the line must still show the count.
    expect(
      usageLine({
        durationMs: 4200,
        promptTokens: 320,
        completionTokens: 160,
        estimatedCostUsdMicros: 1200,
      }),
    ).toBe('耗时 4.2 秒 · 480 Token · 费用 $0.0012');
  });

  it('prefers a real accumulated `tokens` over prompt+completion when both are present', () => {
    expect(usageLine({ tokens: 500, promptTokens: 320, completionTokens: 160 })).toBe('500 Token');
  });
});

describe('light transform options', () => {
  it('defaults to a legal format_transform, never the removed to_markdown', () => {
    expect(DEFAULT_TRANSFORM_OP).toBe('format_transform');
    expect(TRANSFORM_OPS).toContain('format_transform');
  });

  it('labels every op in Chinese with no English enum exposed', () => {
    for (const op of TRANSFORM_OPS) {
      expect(TRANSFORM_OP_LABEL[op]).not.toMatch(/[a-z_]/);
    }
  });
});

describe('buildTraceTimeline', () => {
  it('renders every event kind as a Chinese timeline line', () => {
    const timeline = buildTraceTimeline([
      event(1, 'node_started'),
      event(2, 'tool_start', { toolName: 'browser_navigate' }),
      event(3, 'tool_end', { status: 'succeeded' }),
      event(4, 'artifact_ready', { fromCache: false }),
      event(5, 'node_failed', { message: '模型返回了空内容' }),
    ]);
    const titles = timeline.map((entry) => entry.title);
    expect(titles).toContain('开始执行');
    expect(titles).toContain('打开网页');
    expect(titles).toContain('保存产出');
    expect(titles).toContain('失败');
    // No raw English event kind or tool name survives.
    const joined = JSON.stringify(timeline);
    for (const raw of ['assistant_delta', 'tool_update', 'node_skipped', 'browser_navigate', 'artifact_ready']) {
      expect(joined).not.toContain(raw);
    }
  });

  it('collapses a run of model deltas into one line', () => {
    const timeline = buildTraceTimeline([
      event(1, 'assistant_delta', { delta: '你' }),
      event(2, 'assistant_delta', { delta: '好' }),
      event(3, 'assistant_delta', { delta: '呀' }),
    ]);
    expect(timeline).toHaveLength(1);
    expect(timeline[0]?.title).toBe('模型正在生成内容…');
  });

  it('translates a skipped reason into readable Chinese', () => {
    const timeline = buildTraceTimeline([event(9, 'node_skipped', { reason: 'stale' })]);
    expect(timeline[0]?.title).toBe('已跳过');
    expect(timeline[0]?.detail).toContain('上游已改动');
  });

  it('marks a cache hit as a distinct success line', () => {
    const timeline = buildTraceTimeline([event(1, 'artifact_ready', { fromCache: true })]);
    expect(timeline[0]?.title).toBe('已复用缓存结果（未重跑）');
    expect(timeline[0]?.tone).toBe('success');
  });

  it('translates a node_failed error through describeRunError instead of leaking it raw', () => {
    const timeline = buildTraceTimeline([event(1, 'node_failed', { message: 'fetch failed' })]);
    expect(timeline[0]?.title).toBe('失败');
    expect(timeline[0]?.detail).toBe('连不上模型服务，请检查设置里的 Base URL 与网络');
    expect(timeline[0]?.detail).not.toBe('fetch failed');
  });

  it('filters timeline entries by itemKey and shows browser queue events in Chinese', () => {
    const itemEvent = (seq: number, itemKey: string, kind: CanvasStreamEvent['kind'], payload: Record<string, unknown> = {}) =>
      ({ ...event(seq, kind, payload), itemKey }) as CanvasStreamEvent;
    const timeline = buildTraceTimeline(
      [
        event(1, 'node_started'),
        itemEvent(2, 'e1', 'browser_queue_waiting', { waitingAhead: 2 }),
        itemEvent(3, 'e2', 'browser_queue_waiting', { waitingAhead: 1 }),
        itemEvent(4, 'e1', 'browser_queue_acquired'),
      ],
      { itemKey: 'e1' },
    );
    expect(timeline.map((entry) => entry.title)).toEqual([
      '开始执行',
      '排队等浏览器',
      '已拿到浏览器窗口',
    ]);
    expect(timeline[1]?.detail).toBe('前面还有 2 条');
  });

  it('renders an abort as a neutral 已中止 line, not a red error', () => {
    // An operator stop is not a failure; a red dot and 执行失败 would misreport it.
    const timeline = buildTraceTimeline([
      event(1, 'node_aborted', { error: '操作员手动中止本次运行' }),
    ]);
    expect(timeline[0]?.title).toBe('已中止');
    expect(timeline[0]?.tone).toBe('wait');
  });

  it('keeps a Chinese checkpoint reason but replaces an English enum with a Chinese fallback', () => {
    const timeline = buildTraceTimeline([
      event(1, 'checkpoint_waiting', { checkpointKind: 'browser_login', reason: 'browser_login_required' }),
      event(2, 'checkpoint_waiting', { reason: '请在弹出的窗口完成登录' }),
    ]);
    expect(timeline[0]?.title).toBe('等待人工登录/验证');
    expect(timeline[0]?.detail).toBe('需要人工处理，请按提示完成确认');
    expect(timeline[0]?.detail).not.toContain('browser_login_required');
    expect(timeline[1]?.title).toBe('等待人工确认');
    expect(timeline[1]?.detail).toBe('请在弹出的窗口完成登录');
  });

  it('titles each unified browser checkpoint kind in Chinese', () => {
    const timeline = buildTraceTimeline([
      event(1, 'checkpoint_waiting', { checkpointKind: 'browser_login', reason: '请完成登录' }),
      event(2, 'checkpoint_waiting', { checkpointKind: 'local_network_access', reason: '需要访问本地地址' }),
      event(3, 'checkpoint_waiting', { checkpointKind: 'sensitive_action', reason: '即将提交订单' }),
    ]);
    expect(timeline.map((entry) => entry.title)).toEqual([
      '等待人工登录/验证',
      '等待本地地址授权',
      '等待高危操作确认',
    ]);
  });

  it('summarises every new browser tool in plain Chinese', () => {
    const cases: Array<[string, string]> = [
      ['browser_scroll', '滚动页面'],
      ['browser_press_key', '按下按键'],
      ['browser_switch_tab', '切换标签页'],
      ['browser_tabs', '切换标签页'],
      ['browser_screenshot', '查看页面截图'],
      ['browser_wait', '等待页面'],
      ['browser_back', '后退'],
      ['browser_forward', '前进'],
      ['browser_hover', '悬停'],
      ['browser_select', '下拉选择'],
      ['request_sensitive_action', '请求确认高危操作'],
      ['browser_snapshot', '检查页面'],
      ['browser_goto', '打开网页'],
    ];
    for (const [toolName, title] of cases) {
      const timeline = buildTraceTimeline([event(1, 'tool_start', { toolName })]);
      expect(timeline[0]?.title).toBe(title);
    }
  });
});

describe('artifactFailureMessage', () => {
  function runWith(nodes: RunView['nodes']): RunView {
    return {
      runId: 'run-1',
      workspaceId: 'ws',
      graphId: 'g-1',
      graphVersion: 1,
      runNumber: 1,
      status: 'failed',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      lastSeq: 1,
      nodes,
    };
  }

  it('returns null when the artifact node did not fail and has no error', () => {
    const run = runWith([{ nodeId: 'art-1', state: 'succeeded', attempt: 1 }]);
    expect(artifactFailureMessage(graph(), 'art-1', run)).toBeNull();
    expect(artifactFailureMessage(graph(), 'art-1', null)).toBeNull();
  });

  it('uses the artifact node’s own error and flags model-config failures', () => {
    const run = runWith([{ nodeId: 'art-1', state: 'failed', attempt: 1, error: 'fetch failed' }]);
    const failure = artifactFailureMessage(graph(), 'art-1', run);
    expect(failure).toEqual({
      message: '连不上模型服务，请检查设置里的 Base URL 与网络',
      modelConfig: true,
      rawError: 'fetch failed',
    });
  });

  it('attributes a missing artifact error to the producing step', () => {
    const run = runWith([
      { nodeId: 'art-1', state: 'failed', attempt: 1 },
      { nodeId: 'step-1', state: 'failed', attempt: 1, error: 'fetch failed' },
    ]);
    const failure = artifactFailureMessage(graph(), 'art-1', run);
    expect(failure).toEqual({
      message: '上游「改写文案」执行失败：连不上模型服务，请检查设置里的 Base URL 与网络',
      modelConfig: true,
      rawError: 'fetch failed',
    });
  });

  it('keeps business failures out of the model-settings shortcut', () => {
    const run = runWith([
      {
        nodeId: 'art-1',
        state: 'failed',
        attempt: 1,
        error: 'cannot read output manifest at /tmp/run/out.json',
      },
    ]);
    const failure = artifactFailureMessage(graph(), 'art-1', run);
    expect(failure?.message).toBe('这个节点没有产出约定的产物文件，请重跑一次');
    expect(failure?.modelConfig).toBe(false);
  });

  it('falls back to a plain Chinese retry sentence when no error was recorded', () => {
    const run = runWith([
      { nodeId: 'art-1', state: 'failed', attempt: 1 },
      { nodeId: 'step-1', state: 'succeeded', attempt: 1 },
    ]);
    expect(artifactFailureMessage(graph(), 'art-1', run)).toEqual({
      message: '这个产物没有运行成功，请重试',
      modelConfig: false,
    });
  });
});

describe('buildTraceTimeline — browser tool titles and detail', () => {
  it('maps each controlled browser tool to its specific Chinese action', () => {
    const timeline = buildTraceTimeline([
      event(1, 'tool_start', { toolName: 'browser_goto' }),
      event(2, 'tool_start', { toolName: 'browser_snapshot' }),
      event(3, 'tool_start', { toolName: 'browser_click' }),
      event(4, 'tool_start', { toolName: 'browser_fill' }),
      event(5, 'tool_start', { toolName: 'browser_extract' }),
      event(6, 'tool_start', { toolName: 'request_human_login' }),
    ]);
    expect(timeline.map((entry) => entry.title)).toEqual([
      '打开网页',
      '检查页面',
      '点击页面元素',
      '填写页面表单',
      '提取网页信息',
      '请求人工登录',
    ]);
    // No raw English tool name may survive into a title.
    const joined = JSON.stringify(timeline);
    for (const raw of ['browser_goto', 'browser_snapshot', 'request_human_login']) {
      expect(joined).not.toContain(raw);
    }
  });

  it('also titles namespaced MCP browser tools by their action', () => {
    const timeline = buildTraceTimeline([
      event(1, 'tool_start', { toolName: 'mcp__browser__browser_snapshot' }),
      event(2, 'tool_start', { toolName: 'mcp__browser__browser_goto' }),
    ]);
    expect(timeline[0]?.title).toBe('检查页面');
    expect(timeline[1]?.title).toBe('打开网页');
  });

  it('shows the Chinese tool detail under the action line', () => {
    const timeline = buildTraceTimeline([
      event(1, 'tool_start', { toolName: 'browser_goto', detail: '打开 example.com/pricing' }),
      event(2, 'tool_start', { toolName: 'browser_fill', detail: '填写 #q' }),
    ]);
    expect(timeline[0]?.detail).toBe('打开 example.com/pricing');
    expect(timeline[1]?.detail).toBe('填写 #q');
  });

  it('shows the redacted failure reason on a failed tool_end, translated to Chinese', () => {
    const timeline = buildTraceTimeline([
      event(1, 'tool_end', { status: 'failed', detail: '页面需要登录后才能访问' }),
    ]);
    expect(timeline[0]?.title).toBe('工具调用失败');
    expect(timeline[0]?.tone).toBe('error');
    expect(timeline[0]?.detail).toBe('页面需要登录后才能访问');
  });

  it('turns an English failure reason into a Chinese message, never a bare error', () => {
    const timeline = buildTraceTimeline([
      event(1, 'tool_end', { status: 'failed', detail: 'navigation rejected: https://evil.example/x' }),
    ]);
    expect(timeline[0]?.title).toBe('工具调用失败');
    expect(timeline[0]?.detail).toBeTruthy();
    expect(timeline[0]?.detail).not.toContain('navigation rejected');
    expect(/[\u4e00-\u9fff]/u.test(timeline[0]?.detail ?? '')).toBe(true);
  });

  it('leaves detail undefined on a successful tool_end with no reason shown', () => {
    const timeline = buildTraceTimeline([event(1, 'tool_end', { status: 'succeeded' })]);
    expect(timeline[0]?.title).toBe('工具调用完成');
    expect(timeline[0]?.detail).toBeUndefined();
  });

  it('leaves detail undefined when the tool event carries none', () => {
    const timeline = buildTraceTimeline([event(1, 'tool_start', { toolName: 'browser_snapshot' })]);
    expect(timeline[0]?.title).toBe('检查页面');
    expect(timeline[0]?.detail).toBeUndefined();
  });
});

describe('pure Chinese execution log (P1-5)', () => {
  it('covers every one of the 17 browser tools with a Chinese title', () => {
    const cases: Array<[string, string]> = [
      ['browser_goto', '打开网页'],
      ['browser_snapshot', '检查页面'],
      ['browser_click', '点击页面元素'],
      ['browser_fill', '填写页面表单'],
      ['browser_extract', '提取网页信息'],
      ['request_human_login', '请求人工登录'],
      ['browser_scroll', '滚动页面'],
      ['browser_press_key', '按下按键'],
      ['browser_wait', '等待页面'],
      ['browser_back', '后退'],
      ['browser_forward', '前进'],
      ['browser_hover', '悬停'],
      ['browser_select', '下拉选择'],
      ['browser_tabs', '切换标签页'],
      ['browser_switch_tab', '切换标签页'],
      ['browser_screenshot', '查看页面截图'],
      ['request_sensitive_action', '请求确认高危操作'],
    ];
    for (const [toolName, title] of cases) {
      const timeline = buildTraceTimeline([event(1, 'tool_start', { toolName })]);
      expect(timeline[0]?.title).toBe(title);
      expect(timeline[0]?.title).not.toMatch(/[A-Za-z_]/u);
    }
  });

  it('maps English enum parameters in tool details to Chinese', () => {
    const timeline = buildTraceTimeline([
      event(1, 'tool_start', { toolName: 'browser_scroll', detail: '滚动页面（down）' }),
      event(2, 'tool_start', { toolName: 'browser_wait', detail: '等待页面（networkidle）' }),
      event(3, 'tool_start', { toolName: 'browser_extract', detail: '提取（table_json）' }),
      event(4, 'tool_start', { toolName: 'browser_press_key', detail: '按下按键 Enter' }),
      event(5, 'tool_start', { toolName: 'browser_scroll', detail: 'browser_scroll' }),
    ]);
    expect(timeline[0]?.detail).toBe('滚动页面（向下）');
    expect(timeline[1]?.detail).toBe('等待页面（网络空闲）');
    expect(timeline[2]?.detail).toBe('提取（表格数据）');
    expect(timeline[3]?.detail).toBe('按下按键 回车键');
    // A bare raw tool name detail is dropped instead of leaking `browser_scroll`.
    expect(timeline[4]?.detail).toBeUndefined();
    for (const entry of timeline) {
      expect(entry.detail ?? '').not.toMatch(/down|networkidle|table_json|browser_scroll/u);
    }
  });

  it('keeps an already-Chinese detail verbatim and translates standalone enums', () => {
    expect(translateToolDetail('打开 example.com 首页')).toBe('打开 example.com 首页');
    expect(translateToolDetail('networkidle')).toBe('网络空闲');
    expect(translateToolDetail('browser_wait')).toBeUndefined();
  });

  it('renders a resolved checkpoint as a success line without raw English', () => {
    const timeline = buildTraceTimeline([
      event(1, 'checkpoint_resolved', {
        checkpointId: 'cp-1',
        checkpointKind: 'local_network_access',
        decision: 'allow_once',
      }),
    ]);
    expect(timeline[0]?.title).toBe('人工处理已完成');
    expect(timeline[0]?.tone).toBe('success');
    expect(JSON.stringify(timeline)).not.toContain('local_network_access');
  });
});

describe('buildTraceTimeline — Issue #23 full-action Chinese log', () => {
  it('titles every sandbox-local tool in real Chinese, never the raw identifier', () => {
    const cases: Array<[string, string]> = [
      ['read_file', '读取输入内容'],
      ['write_file', '保存中间结果'],
      ['copy_file', '整理输出文件'],
      ['check_control', '检查人工指令'],
      ['list_files', '查看文件列表'],
      ['run_shell', '执行命令'],
    ];
    for (const [toolName, title] of cases) {
      const timeline = buildTraceTimeline([event(1, 'tool_start', { toolName })]);
      expect(timeline[0]?.title).toBe(title);
      expect(timeline[0]?.title).not.toMatch(/[a-z_]/u);
    }
  });

  it('shows the redacted relative path of a sandbox tool under its action', () => {
    const timeline = buildTraceTimeline([
      event(1, 'tool_start', { toolName: 'read_file', path: 'input/brief.json' }),
    ]);
    expect(timeline[0]?.title).toBe('读取输入内容');
    expect(timeline[0]?.detail).toBe('input/brief.json');
  });

  it('names the tool on a completed sandbox tool_end, and keeps the failure reason', () => {
    const timeline = buildTraceTimeline([
      event(1, 'tool_end', { toolName: 'read_file', ok: true }),
      event(2, 'tool_end', { toolName: 'read_file', ok: false, error: 'cannot read input/brief.json' }),
    ]);
    expect(timeline[0]?.title).toBe('读取输入内容完成');
    expect(timeline[0]?.tone).toBe('info');
    expect(timeline[1]?.title).toBe('读取输入内容失败');
    expect(timeline[1]?.tone).toBe('error');
    expect(/[\u4e00-\u9fff]/u.test(timeline[1]?.detail ?? '')).toBe(true);
    expect(timeline[1]?.detail).not.toBe('cannot read input/brief.json');
  });

  it('renders each coarse model phase in Chinese and collapses repeats', () => {
    const timeline = buildTraceTimeline([
      event(1, 'assistant_delta', { phase: 'analyzing' }),
      event(2, 'assistant_delta', { phase: 'analyzing' }),
      event(3, 'assistant_delta', { phase: 'tool_call' }),
      event(4, 'assistant_delta', { phase: 'generating' }),
      event(5, 'assistant_delta', { phase: 'waiting_human' }),
    ]);
    expect(timeline.map((entry) => entry.title)).toEqual([
      '正在分析下一步',
      '正在调用工具',
      '模型正在生成内容…',
      '等待人工介入',
    ]);
    // No English phase token may survive.
    const joined = JSON.stringify(timeline);
    for (const raw of ['analyzing', 'tool_call', 'generating', 'waiting_human']) {
      expect(joined).not.toContain(raw);
    }
  });

  it('titles a stalled checkpoint with its Chinese reason and recent actions', () => {
    const timeline = buildTraceTimeline([
      event(1, 'checkpoint_waiting', {
        checkpointKind: 'stalled',
        stallReason: '连续 6 次操作后页面没有实质变化',
        recentActions: ['向下滚动页面', '向下滚动页面'],
      }),
      event(2, 'checkpoint_waiting', { checkpointKind: 'operator_takeover', stallReason: '人工接管中' }),
    ]);
    expect(timeline[0]?.title).toBe('疑似卡住，等待人工介入');
    expect(timeline[0]?.detail).toBe('连续 6 次操作后页面没有实质变化');
    expect(timeline[0]?.tone).toBe('wait');
    expect(timeline[1]?.title).toBe('人工接管中');
    expect(JSON.stringify(timeline)).not.toContain('stalled');
    expect(JSON.stringify(timeline)).not.toContain('operator_takeover');
  });

  it('keeps a full trail when a step fails, including the recorded action lines', () => {
    const timeline = buildTraceTimeline([
      event(1, 'node_started'),
      event(2, 'tool_start', { toolName: 'read_file', path: 'input/brief.json' }),
      event(3, 'tool_end', { toolName: 'read_file', ok: true }),
      event(4, 'assistant_delta', { phase: 'tool_call' }),
      event(5, 'node_failed', { message: 'cannot read output manifest at /tmp/run/out.json' }),
    ]);
    const titles = timeline.map((entry) => entry.title);
    expect(titles).toEqual([
      '开始执行',
      '读取输入内容',
      '读取输入内容完成',
      '正在调用工具',
      '失败',
    ]);
    const failed = timeline.at(-1);
    expect(failed?.tone).toBe('error');
    // The failure record survives with a Chinese message, never the raw host path.
    expect(failed?.detail).not.toContain('/tmp/run');
    expect(JSON.stringify(timeline)).not.toContain('read_file');
  });
});

describe('buildTraceTimeline — vision downgrade (Issue #25 Cap1)', () => {
  it('renders a vision_downgraded reason as a clear Chinese line without engineering tokens', () => {
    const timeline = buildTraceTimeline([
      event(1, 'vision_downgraded', { reason: '模型拒绝图片输入，已自动切换纯结构化模式继续' }),
    ]);
    expect(timeline).toHaveLength(1);
    expect(timeline[0]?.title).toBe('已切换纯结构化模式');
    expect(timeline[0]?.detail).toBe('模型拒绝图片输入，已自动切换纯结构化模式继续');
    expect(timeline[0]?.tone).toBe('info');
    expect(JSON.stringify(timeline)).not.toContain('vision_downgraded');
  });

  it('still shows a downgrade line when the reason is missing', () => {
    const timeline = buildTraceTimeline([event(1, 'vision_downgraded')]);
    expect(timeline[0]?.title).toBe('已切换纯结构化模式');
    expect(timeline[0]?.detail).toBeUndefined();
  });
});

describe('dynamic MCP mounts and tool-call events (Issue #93)', () => {
  it('maps mounted server states to ready / abnormal / disabled tones', () => {
    expect(mcpMountStatusView({ enabled: true, status: 'ready' })).toEqual({
      tone: 'success',
      label: '已就绪',
    });
    expect(mcpMountStatusView({ enabled: true, status: 'error' })).toEqual({
      tone: 'danger',
      label: '连接异常',
    });
    expect(
      mcpMountStatusView({ enabled: true, status: 'ready', authorization: { status: 'expired' } }),
    ).toEqual({ tone: 'danger', label: '授权异常' });
    expect(mcpMountStatusView({ enabled: false, status: 'disabled' })).toEqual({
      tone: 'muted',
      label: '已停用',
    });
    expect(mcpMountStatusView(undefined).tone).toBe('danger');
  });

  it('folds started/finished events into one call row with duration, summaries and failure', () => {
    const events: CanvasStreamEvent[] = [
      {
        ...event(1, 'mcp_tool_started' as CanvasStreamEvent['kind'], {
          serverName: 'Notion 官方 MCP',
          toolName: 'query_database',
          readOnly: true,
          inputSummary: '{"database_id":"db_***"}',
        }, 'step-1'),
      },
      {
        ...event(2, 'mcp_tool_finished' as CanvasStreamEvent['kind'], {
          serverName: 'Notion 官方 MCP',
          toolName: 'query_database',
          durationMs: 210,
          isError: false,
          outputSummary: '返回 12 条记录',
        }, 'step-1'),
      },
      {
        ...event(3, 'mcp_tool_finished' as CanvasStreamEvent['kind'], {
          serverName: 'GitHub 本地 MCP',
          toolName: 'create_issue',
          readOnly: false,
          durationMs: 85,
          isError: true,
          errorMessage: '参数校验未通过',
        }, 'step-1'),
      },
    ];
    const calls = buildMcpToolCalls(events);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      serverName: 'Notion 官方 MCP',
      toolName: 'query_database',
      readOnly: true,
      status: 'success',
      durationMs: 210,
      inputSummary: '{"database_id":"db_***"}',
      outputSummary: '返回 12 条记录',
    });
    expect(calls[1]).toMatchObject({
      toolName: 'create_issue',
      readOnly: false,
      status: 'failed',
      durationMs: 85,
      errorMessage: '参数校验未通过',
    });
  });
});

describe('buildTraceTimeline — browser_scroll result summary', () => {
  it('shows the real displacement under the completed scroll action', () => {
    const timeline = buildTraceTimeline([
      event(1, 'tool_end', {
        toolName: 'browser_scroll',
        detail: '向下滚动页面（实际位移 720px，目标内部容器）',
      }),
    ]);
    expect(timeline[0]?.title).toBe('滚动页面完成');
    expect(timeline[0]?.detail).toContain('位移');
    expect(timeline[0]?.detail).toContain('720');
  });

  it('shows a not-moved outcome and redacts any selector token', () => {
    const timeline = buildTraceTimeline([
      event(1, 'tool_end', {
        toolName: 'browser_scroll',
        detail: '向下滚动页面（实际位移 0px，目标 div#comments.col，未滚动）',
      }),
    ]);
    expect(timeline[0]?.detail).toContain('未滚动');
    expect(timeline[0]?.detail).not.toContain('div#comments');
  });

  it('does not duplicate the static action label on a legacy scroll end', () => {
    const timeline = buildTraceTimeline([
      event(1, 'tool_end', { toolName: 'browser_scroll', detail: '向下滚动页面' }),
    ]);
    expect(timeline[0]?.title).toBe('滚动页面完成');
    expect(timeline[0]?.detail).toBeUndefined();
  });

  it('does not surface a scroll-looking detail on a different tool', () => {
    const timeline = buildTraceTimeline([
      event(1, 'tool_end', { toolName: 'browser_wait', detail: '向下滚动页面（实际位移 9px）' }),
    ]);
    expect(timeline[0]?.detail).toBeUndefined();
  });
});


describe('filterTraceEventsForItem — shared timeline + MCP scope (Issue #159 R1)', () => {
  it('keeps node-level events and only the selected item across both views', () => {
    const events: CanvasStreamEvent[] = [
      { ...event(1, 'node_started', {}, 'step-1') },
      {
        ...event(2, 'mcp_tool_started' as CanvasStreamEvent['kind'], {
          serverName: 'Notion',
          toolName: 'query_e1',
          toolCallId: 'call-e1',
        }, 'step-1'),
        itemKey: 'e1',
      },
      {
        ...event(3, 'mcp_tool_started' as CanvasStreamEvent['kind'], {
          serverName: 'Notion',
          toolName: 'query_e2',
          toolCallId: 'call-e2',
        }, 'step-1'),
        itemKey: 'e2',
      },
      {
        ...event(4, 'browser_queue_waiting' as CanvasStreamEvent['kind'], { waitingAhead: 1 }, 'step-1'),
        itemKey: 'e1',
      },
    ];
    const scoped = filterTraceEventsForItem(events, 'e1');
    expect(scoped.map((entry) => entry.seq)).toEqual([1, 2, 4]);
    expect(buildMcpToolCalls(scoped).map((call) => call.toolName)).toEqual(['query_e1']);
    expect(buildTraceTimeline(scoped).map((entry) => entry.title)).toEqual([
      '开始执行',
      '排队等浏览器',
    ]);
    expect(filterTraceEventsForItem(events, '')).toHaveLength(4);
  });
});
