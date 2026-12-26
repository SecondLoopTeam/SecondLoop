import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { StepFlowData } from './graph-to-flow.js';
import type { NodeCheckpoint, NodeStream } from './run-state.js';

/**
 * The step card is the first thing an operator sees when a browser step pauses, so each of
 * the three unified checkpoint kinds has to name its state and action in plain Chinese.
 */

const noop = (): void => undefined;

function runtime(
  checkpoint: NodeCheckpoint | undefined,
  over: { state?: 'waiting_approval' | 'running' | 'aborted' | 'failed'; stream?: Partial<NodeStream> } = {},
): CanvasRuntimeValue {
  const state = over.state ?? 'waiting_approval';
  return {
    onRerun: noop,
    onAbort: noop,
    onSteer: noop,
    onDecision: noop,
    onOpenTrace: noop,
    onOpenAgent: noop,
    onOpenReview: noop,
    onOpenLogin: noop,
    onOpenLiveWatch: noop,
    onOpenStalled: noop,
    onSelectNode: noop,
    onEditArtifactType: noop,
    onEditSourceInput: noop,
    onUploadSourceAsset: async () => undefined,
    onLoadPreview: noop,
    runId: 'run-1',
    lod: 'detail',
    runtimes: {
      n1: {
        state,
        attempt: 1,
        awaitingApproval: state === 'waiting_approval',
        branchCandidates: [],
      },
    },
    streams: {
      n1: {
        attempt: 1,
        text: '',
        tools: [],
        waiting: checkpoint !== undefined,
        lastSeq: 1,
        fromCache: false,
        edited: false,
        ...(checkpoint === undefined ? {} : { checkpoint }),
        ...over.stream,
      },
    },
    previews: {},
    previewErrors: {},
    selectedNodeId: null,
    highlight: {
      addedNodes: [],
      modifiedNodeIds: [],
      removedNodes: [],
      addedEdges: [],
      modifiedEdgeIds: [],
      removedEdges: [],
    },
    diagnostics: [],
  } as CanvasRuntimeValue;
}

function stepData(): StepFlowData {
  return {
    nodeType: 'step',
    label: '浏览器步骤',
    typeState: 'valid',
    kind: 'skill',
    executionTier: 'agentic',
    budget: { maxTokens: 1 },
    inputPorts: [],
    outputPorts: [],
    branchOutputs: [],
    ghost: false,
  };
}

function renderRuntime(rt: CanvasRuntimeValue): string {
  const data = stepData();
  return renderToStaticMarkup(
    React.createElement(
      ReactFlowProvider,
      null,
      React.createElement(
        CanvasRuntimeContext.Provider,
        { value: rt },
        React.createElement(StepCard, { id: 'n1', data, selected: false } as never),
      ),
    ),
  );
}

function render(checkpoint: NodeCheckpoint): string {
  return renderRuntime(runtime(checkpoint));
}

describe('StepCard unified browser checkpoints', () => {
  it('shows site, reason and the login action for browser_login', () => {
    const html = render({
      checkpointKind: 'browser_login',
      siteDomain: 'douyin.com',
      reason: '需要扫码登录',
    });
    expect(html).toContain('需要登录');
    expect(html).toContain('站点：douyin.com');
    expect(html).toContain('需要扫码登录');
    expect(html).toContain('打开登录窗口');
  });

  it('shows origin, reason and the grant action for local_network_access', () => {
    const html = render({
      checkpointKind: 'local_network_access',
      origin: 'http://localhost:3000',
      reason: '需要访问本地开发服务器',
    });
    expect(html).toContain('等待本地地址授权');
    expect(html).toContain('地址：http://localhost:3000');
    expect(html).toContain('需要访问本地开发服务器');
    expect(html).toContain('处理授权');
  });

  it('shows the action summary and confirmation action for sensitive_action', () => {
    const html = render({
      checkpointKind: 'sensitive_action',
      action: '点击「提交订单」',
      intent: '完成下单',
      reason: '即将提交订单',
    });
    expect(html).toContain('等待高危操作确认');
    expect(html).toContain('点击「提交订单」');
    expect(html).toContain('完成下单');
    expect(html).toContain('确认操作');
  });
});

describe('StepCard long checkpoint payloads stay one plain summary', () => {
  const longRaw =
    'https://example.com/very/long/raw/detail?token=secret at Object.<anonymous> (/tmp/stack.ts:42:13) ' +
    '这是一段很长的原始检查点说明，不应该整段回显在卡片正文里，应该只在右侧抽屉或弹窗里展示完整明细。';

  function expectSummaryShell(html: string): void {
    const summaryTag = /<p[^>]*data-checkpoint-summary="true"[^>]*>/u.exec(html)?.[0] ?? '';
    expect(summaryTag).toContain('break-words');
    expect(summaryTag).toContain('line-clamp-3');
    expect(summaryTag).toContain('whitespace-normal');
  }

  it('summarises a long browser_login reason without echoing the raw text', () => {
    const html = render({
      checkpointKind: 'browser_login',
      siteDomain: 'douyin.com',
      reason: longRaw,
    });
    expect(html).not.toContain(longRaw);
    expect(html).not.toContain('token=secret');
    expect(html).toContain('站点：douyin.com 需要登录，请打开登录窗口完成登录');
    expect(html).toContain('打开登录窗口');
    expectSummaryShell(html);
  });

  it('summarises a long local_network_access reason without echoing the raw text', () => {
    const html = render({
      checkpointKind: 'local_network_access',
      origin: 'http://localhost:3000',
      reason: longRaw,
    });
    expect(html).not.toContain(longRaw);
    expect(html).not.toContain('token=secret');
    expect(html).toContain('地址：http://localhost:3000');
    expect(html).toContain('该步骤需要访问本地地址，授权后才能继续');
    expect(html).toContain('处理授权');
    expectSummaryShell(html);
  });

  it('summarises a long sensitive_action payload without echoing raw action/intent text', () => {
    const html = render({
      checkpointKind: 'sensitive_action',
      action: longRaw,
      intent: longRaw,
      reason: longRaw,
    });
    expect(html).not.toContain(longRaw);
    expect(html).not.toContain('token=secret');
    expect(html).toContain('即将执行高危操作：该步骤即将执行不可撤销的操作');
    expect(html).toContain('确认操作');
    expectSummaryShell(html);
  });

  it('bounds a long host/origin fallback so the authorization summary stays readable', () => {
    const longHost = `${'very-long-internal-host-'.repeat(4)}example.internal`;
    const html = render({
      checkpointKind: 'local_network_access',
      origin: `http://${longHost}:3000/${'path/'.repeat(20)}`,
      host: longHost,
      reason: longRaw,
    });
    expect(html).not.toContain(longHost);
    expect(html).toContain('该步骤需要访问本地地址，授权后才能继续');
    expect(html).toContain('…');
    expect(html).toContain('处理授权');
    expectSummaryShell(html);
    const summary =
      /<p[^>]*data-checkpoint-summary="true"[^>]*>([^<]*)<\/p>/u.exec(html)?.[1] ?? '';
    expect(summary.length).toBeLessThan(80);
  });

  it('summarises a long stalled reason without echoing the raw text', () => {
    const html = render({
      checkpointKind: 'stalled',
      stallReason: longRaw,
      recentActions: ['向下滚动页面'],
    });
    expect(html).not.toContain(longRaw);
    expect(html).not.toContain('token=secret');
    expect(html).toContain('需要人工介入');
    expect(html).toContain('这一步可能卡住了，需要你来决定怎么继续。');
    expect(html).toContain('处理');
    expectSummaryShell(html);
  });
});

describe('StepCard running tool label', () => {
  it('maps a raw tool name to a Chinese action label when no detail is present', () => {
    const html = renderRuntime(
      runtime(undefined, {
        state: 'running',
        stream: { tools: [{ id: 't1', name: 'browser_screenshot', status: 'running' }] },
      }),
    );
    expect(html).toContain('查看页面截图');
    expect(html).not.toContain('browser_screenshot');
  });

  it('prefers the Chinese detail from tool_start over the raw tool name', () => {
    const html = renderRuntime(
      runtime(undefined, {
        state: 'running',
        stream: {
          tools: [
            { id: 't1', name: 'browser_scroll', status: 'running', detail: '向下滚动页面' },
          ],
        },
      }),
    );
    expect(html).toContain('向下滚动页面');
    expect(html).not.toContain('browser_scroll');
  });
});

describe('StepCard live watch + 2A stall (Issue #23)', () => {
  it('offers "观看实时画面" on a running step once browser_session_started gives it a session', () => {
    const html = renderRuntime(
      runtime(undefined, {
        state: 'running',
        stream: { browserSessionId: 'sess-1', browserCurrentUrl: 'https://www.douyin.com/user/x' },
      }),
    );
    expect(html).toContain('观看实时画面');
    expect(html).toContain('data-open-live-watch="true"');
  });

  it('does not offer the watch entry on a running step with no browser session', () => {
    const html = renderRuntime(runtime(undefined, { state: 'running', stream: {} }));
    expect(html).not.toContain('观看实时画面');
  });

  it('shows a 需要人工介入 highlight with the Chinese stall reason for a stalled checkpoint', () => {
    const html = render({
      checkpointKind: 'stalled',
      stallReason: '连续 6 次操作后页面没有实质变化',
      recentActions: ['向下滚动页面'],
    });
    expect(html).toContain('需要人工介入');
    expect(html).toContain('连续 6 次操作后页面没有实质变化');
    expect(html).toContain('处理');
  });

  it('shows 人工接管中 for an operator_takeover checkpoint', () => {
    const html = render({ checkpointKind: 'operator_takeover' });
    expect(html).toContain('人工接管中');
    expect(html).toContain('打开接管画面');
  });
});

describe('StepCard aborted terminal state (Issue #25 UX R1)', () => {
  it('shows 已中止 and gentle copy instead of the red failure state', () => {
    const html = renderRuntime(runtime(undefined, { state: 'aborted' }));
    expect(html).toContain('已中止');
    expect(html).toContain('已中止，可按需重试');
    // An operator stop must never look like a crash.
    expect(html).not.toContain('执行失败');
    expect(html).not.toContain('这一步没有跑成功');
    expect(html).not.toContain('bg-step-fail-bg');
    expect(html).not.toContain('border-step-fail-border');
  });

  it('shows the persisted token usage on an aborted card', () => {
    const html = renderRuntime(
      runtime(undefined, {
        state: 'aborted',
        stream: { usage: { durationMs: 8000, tokens: 1020 } },
      }),
    );
    expect(html).toContain('1,020 tok');
    expect(html).toContain('8.0 s');
  });

  it('still renders a true failure as 执行失败', () => {
    const html = renderRuntime(runtime(undefined, { state: 'failed' }));
    expect(html).toContain('执行失败');
  });
});
