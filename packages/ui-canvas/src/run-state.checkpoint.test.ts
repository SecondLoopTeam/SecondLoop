import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent, GraphIR } from '@secondloop/core';
import { deriveNodeStreams, toolActionLabel } from './run-state.js';

/**
 * A browser checkpoint is published against the *step* node, but the step's completion
 * arrives as an `artifact_ready` under the *artifact* it fills. Without the graph edge mapping
 * the step's checkpoint never cleared, so the card kept saying "需要登录" long after success.
 */

function graph(): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'step-1',
        nodeType: 'step',
        label: '研究',
        kind: 'skill',
        executionTier: 'agentic',
        skillRef: { skillId: 'web-researcher', skillVersion: '0.1.0' },
        config: {},
        inputs: [],
        outputs: [],
        budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
      },
      { id: 'art-1', nodeType: 'artifact', label: '报告', dataType: { media: 'markdown', cardinality: 'single' } },
    ],
    edges: [
      { id: 'e1', source: 'step-1', target: 'art-1', direction: 'step_to_artifact', slot: 'report', kind: 'data' },
    ],
  } as unknown as GraphIR;
}

function events(): CanvasStreamEvent[] {
  return [
    {
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      seq: 1,
      ts: 1,
      kind: 'checkpoint_waiting',
      payload: { checkpointKind: 'browser_login', reason: '需要扫码登录' },
    } as CanvasStreamEvent,
    {
      runId: 'run-1',
      nodeId: 'art-1',
      attempt: 1,
      seq: 2,
      ts: 2,
      kind: 'artifact_ready',
      payload: { artifactId: 'a1' },
    } as CanvasStreamEvent,
  ];
}

function checkpointEvent(
  kind: string,
  payload: Record<string, unknown>,
  seq = 1,
): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId: 'step-1',
    attempt: 1,
    seq,
    ts: seq,
    kind: 'checkpoint_waiting',
    payload: { checkpointKind: kind, ...payload },
  } as CanvasStreamEvent;
}

function terminalEvent(kind: string, seq = 2): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId: 'step-1',
    attempt: 1,
    seq,
    ts: seq,
    kind,
    payload: {},
  } as CanvasStreamEvent;
}

describe('deriveNodeStreams browser_login clearing', () => {
  it('clears the producer step checkpoint when its artifact is ready', () => {
    const streams = deriveNodeStreams(events(), graph());
    expect(streams['step-1']?.checkpoint).toBeUndefined();
    expect(streams['step-1']?.waiting).toBe(false);
  });

  it('keeps the checkpoint while the step has not produced its artifact', () => {
    const onlyCheckpoint = deriveNodeStreams(events().slice(0, 1), graph());
    expect(onlyCheckpoint['step-1']?.checkpoint?.checkpointKind).toBe('browser_login');
  });
});

describe('deriveNodeStreams unified checkpoint fields', () => {
  it('whitelists the extended browser_login fields and drops unknown ones', () => {
    const streams = deriveNodeStreams([
      checkpointEvent('browser_login', {
        checkpointId: 'cp-1',
        browserSessionId: 'sess-1',
        profileKey: 'auto.douyin.com',
        reason: '需要扫码登录',
        loginUrl: 'https://www.douyin.com/login',
        currentUrl: 'https://www.douyin.com/',
        stepLabel: '打开站点',
        profileDisplayName: '抖音',
        hint: '请在弹出的窗口完成扫码',
        siteDomain: 'douyin.com',
        waitTimeoutSec: 300,
        deadlineAt: '2026-12-05T02:28:00.000Z',
        suspended: true,
        unknownField: 'drop-me',
      }),
    ]);
    const stream = streams['step-1'];
    expect(stream?.waiting).toBe(true);
    expect(stream?.checkpoint).toEqual({
      checkpointKind: 'browser_login',
      checkpointId: 'cp-1',
      browserSessionId: 'sess-1',
      profileKey: 'auto.douyin.com',
      reason: '需要扫码登录',
      loginUrl: 'https://www.douyin.com/login',
      currentUrl: 'https://www.douyin.com/',
      stepLabel: '打开站点',
      profileDisplayName: '抖音',
      hint: '请在弹出的窗口完成扫码',
      siteDomain: 'douyin.com',
      waitTimeoutSec: 300,
      deadlineAt: '2026-12-05T02:28:00.000Z',
      suspended: true,
    });
    expect(stream?.checkpoint).not.toHaveProperty('unknownField');
  });

  it('derives local_network_access fields and marks the step waiting', () => {
    const streams = deriveNodeStreams([
      checkpointEvent('local_network_access', {
        checkpointId: 'cp-2',
        browserSessionId: 'sess-1',
        reason: '需要访问本地开发服务器',
        origin: 'http://localhost:3000',
        host: 'localhost',
        port: 3000,
        protocol: 'http:',
        siteDomain: 'localhost',
        currentUrl: 'http://localhost:3000/',
        waitTimeoutSec: 300,
        deadlineAt: '2026-12-05T02:28:00.000Z',
      }),
    ]);
    const stream = streams['step-1'];
    expect(stream?.waiting).toBe(true);
    expect(stream?.checkpoint).toEqual({
      checkpointKind: 'local_network_access',
      checkpointId: 'cp-2',
      browserSessionId: 'sess-1',
      reason: '需要访问本地开发服务器',
      origin: 'http://localhost:3000',
      host: 'localhost',
      port: 3000,
      protocol: 'http:',
      siteDomain: 'localhost',
      currentUrl: 'http://localhost:3000/',
      waitTimeoutSec: 300,
      deadlineAt: '2026-12-05T02:28:00.000Z',
    });
  });

  it('derives sensitive_action fields and marks the step waiting', () => {
    const streams = deriveNodeStreams([
      checkpointEvent('sensitive_action', {
        checkpointId: 'cp-3',
        browserSessionId: 'sess-1',
        reason: '即将提交订单',
        action: '点击「提交订单」',
        targetSite: 'shop.example.com',
        intent: '完成用户下单流程',
        elementSummary: '按钮：提交订单',
        siteDomain: 'example.com',
        stepLabel: '下单',
      }),
    ]);
    const stream = streams['step-1'];
    expect(stream?.waiting).toBe(true);
    expect(stream?.checkpoint).toEqual({
      checkpointKind: 'sensitive_action',
      checkpointId: 'cp-3',
      browserSessionId: 'sess-1',
      reason: '即将提交订单',
      action: '点击「提交订单」',
      targetSite: 'shop.example.com',
      intent: '完成用户下单流程',
      elementSummary: '按钮：提交订单',
      siteDomain: 'example.com',
      stepLabel: '下单',
    });
  });
});

describe('deriveNodeStreams unified checkpoint clearing', () => {
  const kinds = ['browser_login', 'local_network_access', 'sensitive_action'] as const;

  it.each(kinds)('clears a %s checkpoint on a terminal node event', (kind) => {
    for (const terminal of ['node_failed', 'node_aborted', 'node_skipped']) {
      const streams = deriveNodeStreams([
        checkpointEvent(kind, { reason: '等待人工处理' }, 1),
        terminalEvent(terminal, 2),
      ]);
      expect(streams['step-1']?.waiting).toBe(false);
      expect(streams['step-1']?.checkpoint).toBeUndefined();
    }
  });

  it.each(kinds)('clears the producing step %s checkpoint when its artifact is ready', (kind) => {
    const streams = deriveNodeStreams(
      [
        checkpointEvent(kind, { reason: '等待人工处理' }, 1),
        {
          runId: 'run-1',
          nodeId: 'art-1',
          attempt: 1,
          seq: 2,
          ts: 2,
          kind: 'artifact_ready',
          payload: { artifactId: 'a1' },
        } as CanvasStreamEvent,
      ],
      graph(),
    );
    expect(streams['step-1']?.waiting).toBe(false);
    expect(streams['step-1']?.checkpoint).toBeUndefined();
  });
});

describe('deriveNodeStreams checkpoint_resolved clearing', () => {
  function resolvedEvent(
    payload: Record<string, unknown>,
    seq = 2,
    nodeId = 'step-1',
  ): CanvasStreamEvent {
    return {
      runId: 'run-1',
      nodeId,
      attempt: 1,
      seq,
      ts: seq,
      kind: 'checkpoint_resolved',
      payload,
    } as CanvasStreamEvent;
  }

  it('clears the waiting checkpoint by checkpointId immediately after an in-place decision', () => {
    const streams = deriveNodeStreams([
      checkpointEvent('browser_login', { checkpointId: 'cp-1', reason: '需要扫码登录' }, 1),
      resolvedEvent(
        { checkpointId: 'cp-1', checkpointKind: 'browser_login', decision: 'login_completed' },
        2,
      ),
    ]);
    expect(streams['step-1']?.waiting).toBe(false);
    expect(streams['step-1']?.checkpoint).toBeUndefined();
  });

  it('does not clear a newer checkpoint when a stale resolve names an older id', () => {
    const streams = deriveNodeStreams([
      checkpointEvent('browser_login', { checkpointId: 'cp-2', reason: '需要扫码登录' }, 1),
      resolvedEvent({ checkpointId: 'cp-1', checkpointKind: 'browser_login', decision: 'resumed' }, 2),
    ]);
    expect(streams['step-1']?.waiting).toBe(true);
    expect(streams['step-1']?.checkpoint?.checkpointId).toBe('cp-2');
  });

  it('falls back to nodeId + attempt for a legacy checkpoint without an id', () => {
    const streams = deriveNodeStreams([
      checkpointEvent('browser_login', { reason: '需要扫码登录' }, 1),
      resolvedEvent({ checkpointKind: 'browser_login', decision: 'login_completed' }, 2),
    ]);
    expect(streams['step-1']?.waiting).toBe(false);
    expect(streams['step-1']?.checkpoint).toBeUndefined();
  });
});

describe('deriveNodeStreams checkpoint_resolved keeps cleared state through tool events', () => {
  it('does not resurrect the old checkpoint on later tool_start / tool_end', () => {
    const streams = deriveNodeStreams([
      checkpointEvent('browser_login', { checkpointId: 'cp-1', reason: '需要扫码登录' }, 1),
      {
        runId: 'run-1',
        nodeId: 'step-1',
        attempt: 1,
        seq: 2,
        ts: 2,
        kind: 'checkpoint_resolved',
        payload: {
          checkpointId: 'cp-1',
          checkpointKind: 'browser_login',
          decision: 'login_completed',
        },
      } as CanvasStreamEvent,
      {
        runId: 'run-1',
        nodeId: 'step-1',
        attempt: 1,
        seq: 3,
        ts: 3,
        kind: 'tool_start',
        payload: { toolName: 'browser_scroll', toolCallId: 't1', detail: '向下滚动页面' },
      } as CanvasStreamEvent,
      {
        runId: 'run-1',
        nodeId: 'step-1',
        attempt: 1,
        seq: 4,
        ts: 4,
        kind: 'tool_end',
        payload: { toolName: 'browser_scroll', toolCallId: 't1' },
      } as CanvasStreamEvent,
    ]);
    expect(streams['step-1']?.waiting).toBe(false);
    expect(streams['step-1']?.checkpoint).toBeUndefined();
    expect(streams['step-1']?.tools).toHaveLength(1);
  });

  it.each(['browser_login', 'local_network_access', 'sensitive_action'] as const)(
    'clears a %s checkpoint by checkpointId immediately',
    (kind) => {
      const streams = deriveNodeStreams([
        checkpointEvent(kind, { checkpointId: 'cp-9', reason: '等待人工处理' }, 1),
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 2,
          ts: 2,
          kind: 'checkpoint_resolved',
          payload: { checkpointId: 'cp-9', checkpointKind: kind, decision: 'resolved' },
        } as CanvasStreamEvent,
      ]);
      expect(streams['step-1']?.waiting).toBe(false);
      expect(streams['step-1']?.checkpoint).toBeUndefined();
    },
  );
});

describe('deriveNodeStreams tool_start detail and labels', () => {
  it('keeps the redacted Chinese detail from tool_start', () => {
    const streams = deriveNodeStreams([
      {
        runId: 'run-1',
        nodeId: 'step-1',
        attempt: 1,
        seq: 1,
        ts: 1,
        kind: 'tool_start',
        payload: { toolName: 'browser_scroll', toolCallId: 't1', detail: '向下滚动页面' },
      } as CanvasStreamEvent,
    ]);
    expect(streams['step-1']?.tools[0]).toMatchObject({
      id: 't1',
      name: 'browser_scroll',
      status: 'running',
      detail: '向下滚动页面',
    });
  });

  it('maps raw browser tool names to plain Chinese action labels', () => {
    expect(toolActionLabel('browser_goto')).toBe('打开网页');
    expect(toolActionLabel('browser_snapshot')).toBe('检查页面');
    expect(toolActionLabel('browser_scroll')).toBe('滚动页面');
    expect(toolActionLabel('browser_press_key')).toBe('按下按键');
    expect(toolActionLabel('browser_switch_tab')).toBe('切换标签页');
    expect(toolActionLabel('browser_screenshot')).toBe('查看页面截图');
    expect(toolActionLabel('mcp__browser__browser_screenshot')).toBe('查看页面截图');
    expect(toolActionLabel('unknown_tool')).toBe('调用工具');
  });

  it('maps sandbox-local tool names to plain Chinese action labels (Issue #23 WP5)', () => {
    expect(toolActionLabel('read_file')).toBe('读取输入内容');
    expect(toolActionLabel('write_file')).toBe('保存中间结果');
    expect(toolActionLabel('copy_file')).toBe('整理输出文件');
    expect(toolActionLabel('check_control')).toBe('检查人工指令');
  });
});

/**
 * Issue #23 WP2: a `stalled` step checkpoint must reach the card intact (kind, reason, the
 * recent actions and the auto-stop deadline) so the later 2A decision UI can render it.
 */
describe('deriveNodeStreams stalled checkpoint', () => {
  it('keeps the step waiting and surfaces the stall fields', () => {
    const streams = deriveNodeStreams(
      [
        checkpointEvent('stalled', {
          checkpointId: 'cp-stall',
          stallReason: '连续 8 次滚动没有变化',
          recentActions: ['browser_scroll https://x/list', 'browser_scroll https://x/list'],
          currentUrl: 'https://x/list',
          deadlineAtMs: 1_700_000_600_000,
        }),
      ],
      graph(),
    );
    const checkpoint = streams['step-1']?.checkpoint;
    expect(streams['step-1']?.waiting).toBe(true);
    expect(checkpoint?.checkpointKind).toBe('stalled');
    expect(checkpoint?.stallReason).toContain('没有变化');
    expect(checkpoint?.recentActions).toEqual(['browser_scroll https://x/list', 'browser_scroll https://x/list']);
    expect(checkpoint?.deadlineAtMs).toBe(1_700_000_600_000);
  });

  it('clears the stalled checkpoint when it is resolved', () => {
    const streams = deriveNodeStreams(
      [
        checkpointEvent('stalled', { checkpointId: 'cp-stall', stallReason: 'x' }, 1),
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 2,
          ts: 2,
          kind: 'checkpoint_resolved',
          payload: { checkpointId: 'cp-stall', checkpointKind: 'stalled', decision: 'resumed' },
        } as CanvasStreamEvent,
      ],
      graph(),
    );
    expect(streams['step-1']?.checkpoint).toBeUndefined();
    expect(streams['step-1']?.waiting).toBe(false);
  });
});

describe('browser_session_started (Issue #23 WP3 即建即见)', () => {
  it('records the live browser session id and first URL on the step stream', () => {
    const streams = deriveNodeStreams(
      [
        {
          runId: 'run-1',
          nodeId: 'step-1',
          attempt: 1,
          seq: 1,
          ts: 1,
          kind: 'browser_session_started',
          payload: { browserSessionId: 'sess-1', currentUrl: 'https://www.douyin.com/user/1' },
        } as CanvasStreamEvent,
      ],
      graph(),
    );
    expect(streams['step-1']?.browserSessionId).toBe('sess-1');
    expect(streams['step-1']?.browserCurrentUrl).toBe('https://www.douyin.com/user/1');
  });
});

describe('deriveNodeStreams live browser URL (P1-3)', () => {
  const ev = (
    kind: CanvasStreamEvent['kind'],
    seq: number,
    payload: Record<string, unknown>,
  ): CanvasStreamEvent => ({ runId: 'run-1', nodeId: 'step-1', attempt: 1, seq, ts: seq, kind, payload });

  it('moves browserCurrentUrl to the page a navigation tool landed on', () => {
    const streams = deriveNodeStreams([
      ev('browser_session_started', 1, { browserSessionId: 's1', currentUrl: 'about:blank' }),
      ev('tool_start', 2, { toolName: 'browser_goto', toolCallId: 't1' }),
      ev('tool_end', 3, {
        toolName: 'browser_goto',
        toolCallId: 't1',
        ok: true,
        currentUrl: 'https://www.douyin.com/user/MS4wLjAB',
      }),
    ]);
    expect(streams['step-1']?.browserCurrentUrl).toBe('https://www.douyin.com/user/MS4wLjAB');
  });

  it('keeps the last known URL when a tool_end carries no currentUrl', () => {
    const streams = deriveNodeStreams([
      ev('browser_session_started', 1, { browserSessionId: 's1', currentUrl: 'https://a.example/x' }),
      ev('tool_end', 2, { toolName: 'browser_snapshot', toolCallId: 't1', ok: true }),
    ]);
    expect(streams['step-1']?.browserCurrentUrl).toBe('https://a.example/x');
  });
});

describe('deriveNodeStreams node_aborted usage (Issue #25 UX R1)', () => {
  const ev = (
    kind: CanvasStreamEvent['kind'],
    seq: number,
    payload: Record<string, unknown>,
  ): CanvasStreamEvent => ({ runId: 'run-1', nodeId: 'step-1', attempt: 1, seq, ts: seq, kind, payload });

  it('folds the usage the abort payload carries into the step stream', () => {
    // The backend's abort path writes the exact usage it counted onto `node_aborted`; the
    // card reads it from the live stream, so it must not be dropped until a refetch.
    const streams = deriveNodeStreams([
      ev('node_started', 1, {}),
      ev('node_aborted', 2, {
        error: '操作员手动中止本次运行',
        usage: { promptTokens: 800, completionTokens: 220, durationMs: 8000, estimatedCostUsdMicros: 2600 },
      }),
    ]);
    expect(streams['step-1']?.usage?.tokens).toBe(1020);
    expect(streams['step-1']?.usage?.durationMs).toBe(8000);
    expect(streams['step-1']?.usage?.estimatedCostUsdMicros).toBe(2600);
    // The abort also clears the waiting checkpoint like any other terminal event.
    expect(streams['step-1']?.waiting).toBe(false);
  });

  it('leaves usage undefined when an abort carried none', () => {
    const streams = deriveNodeStreams([ev('node_aborted', 1, { error: '操作员手动中止本次运行' })]);
    expect(streams['step-1']?.usage).toBeUndefined();
  });
});
