// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasStreamEvent, GraphIR, GraphMutation, StepNode } from '@secondloop/core';
import { NodeDetailDrawer } from './NodeDetailDrawer.js';
import type { NodeDetailDrawerProps } from './NodeDetailDrawer.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Issue #93: a skill step's 「设置与指令」 tab carries the mounted-MCP section (empty state,
 * mounted cards, tool scope narrowing, cache switch), and its 「执行记录」 tab prints the
 * scrubbed MCP tool-call timeline with collapsed/expanded/failure states.
 */

const noop = (): void => undefined;

function skillStep(over: Partial<StepNode> = {}): StepNode {
  return {
    id: 'skill-1',
    nodeType: 'step',
    label: '跨源客户反馈调研与建单',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'feedback-research', skillVersion: '1' },
    inputs: [],
    outputs: [],
    config: {},
    ...over,
  };
}

function graphWith(node: StepNode): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [node],
    edges: [],
  };
}

function baseProps(
  node: StepNode,
  over: Partial<NodeDetailDrawerProps> = {},
): NodeDetailDrawerProps {
  return {
    node,
    graph: graphWith(node),
    run: null,
    events: [],
    runtimes: {},
    streams: {},
    skills: [],
    skillOptions: [],
    browserProfiles: [],
    previews: {},
    previewErrors: {},
    initialTab: 'settings',
    onClose: noop,
    onSelectNode: noop,
    onPropose: noop,
    onApplyDirect: noop,
    onOpenReview: noop,
    onOpenLogin: noop,
    onCreateProfile: noop,
    onRerun: noop,
    onAbort: noop,
    onLoadPreview: noop,
    onReplaceArtifact: noop,
    onRestoreArtifact: noop,
    onUploadSourceAsset: async () => undefined,
    ...over,
  };
}

const roots: Array<{ unmount(): void }> = [];

afterEach(() => {
  for (const item of roots.splice(0)) item.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function flush(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  await flush();
  roots.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/mcp/servers') && !url.includes('/tools')) {
      return json({
        servers: [
          {
            id: 'srv-notion',
            name: 'Notion 官方 MCP',
            description: '检索与更新 Notion',
            status: 'ready',
            enabled: true,
            authorization: { status: 'authorized' },
            toolCount: { total: 2, enabled: 2 },
          },
          {
            id: 'srv-github',
            name: 'GitHub 本地 MCP',
            status: 'ready',
            enabled: true,
            authorization: null,
            toolCount: { total: 2, enabled: 2 },
          },
          {
            id: 'srv-off',
            name: '停用服务器',
            status: 'disabled',
            enabled: false,
            authorization: null,
            toolCount: { total: 0, enabled: 0 },
          },
        ],
      });
    }
    if (url.includes('/api/mcp/servers/srv-notion/tools')) {
      return json({
        tools: [
          {
            name: 'query_database',
            description: '查询数据库',
            readOnlyHint: true,
            dangerousHint: false,
            enabled: true,
          },
          {
            name: 'create_page',
            description: '创建页面',
            readOnlyHint: false,
            dangerousHint: true,
            enabled: true,
          },
        ],
      });
    }
    if (url.includes('/api/mcp/servers/srv-github/tools')) {
      return json({
        tools: [
          {
            name: 'search_issues',
            description: '搜索 Issue',
            readOnlyHint: true,
            dangerousHint: false,
            enabled: true,
          },
          {
            name: 'create_issue',
            description: '创建 Issue',
            readOnlyHint: false,
            dangerousHint: true,
            enabled: true,
          },
        ],
      });
    }
    if (url.includes('/api/mcp/servers/srv-off/tools')) {
      return json({ tools: [] });
    }
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function lastMutation(onApplyDirect: ReturnType<typeof vi.fn>): GraphMutation {
  const calls = onApplyDirect.mock.calls;
  const mutations = calls.at(-1)?.[0] as GraphMutation[] | undefined;
  if (mutations === undefined || mutations.length === 0) throw new Error('no mutation sent');
  return mutations[0]!;
}

describe('NodeDetailDrawer — 设置与指令 · 已挂载 MCP', () => {
  beforeEach(() => {
    installFetch();
  });

  it('renders the empty-state guide and adds a server through an updateStep mutation', async () => {
    const onApplyDirect = vi.fn();
    const node = skillStep();
    const container = await mount(
      <NodeDetailDrawer {...baseProps(node, { onApplyDirect })} />,
    );

    expect(container.querySelector('[data-mcp-mounts-empty="true"]')).not.toBeNull();
    expect(container.textContent).toContain('还没有挂载 MCP 服务器');
    const addButton = container.querySelector<HTMLButtonElement>('[data-mcp-add-open]');
    expect(addButton?.textContent).toContain('+ 添加 MCP 服务器');

    act(() => {
      addButton?.click();
    });
    await flush();

    const notionOption = container.querySelector<HTMLButtonElement>(
      '[data-mcp-add-server="srv-notion"]',
    );
    expect(notionOption).not.toBeNull();
    act(() => {
      notionOption?.click();
    });

    expect(onApplyDirect).toHaveBeenCalledTimes(1);
    const mutation = lastMutation(onApplyDirect);
    expect(mutation.kind).toBe('updateStep');
    if (mutation.kind !== 'updateStep') throw new Error('expected updateStep');
    expect((mutation.patch as { mcpServers?: unknown }).mcpServers).toEqual([
      { serverId: 'srv-notion' },
    ]);
  });

  it('renders mounted cards with status, scope switch, search, checkboxes and removal', async () => {
    const onApplyDirect = vi.fn();
    const node = skillStep({
      mcpServers: [
        { serverId: 'srv-notion' },
        { serverId: 'srv-github', allowedTools: ['search_issues'] },
        { serverId: 'srv-off' },
      ],
    });
    const container = await mount(
      <NodeDetailDrawer {...baseProps(node, { onApplyDirect })} />,
    );

    expect(container.querySelector('[data-mcp-mount="srv-notion"]')).not.toBeNull();
    expect(container.querySelector('[data-mcp-mount="srv-github"]')).not.toBeNull();
    expect(container.textContent).toContain('Notion 官方 MCP');
    expect(container.querySelector('[data-mcp-mount="srv-off"]')?.textContent).toContain('已停用');

    const notionAll = container.querySelector<HTMLButtonElement>(
      '[data-mcp-scope="all"][data-mcp-scope-server="srv-notion"]',
    );
    expect(notionAll?.textContent).toContain('全部已启用工具（共 2 个）');
    const githubCustom = container.querySelector<HTMLButtonElement>(
      '[data-mcp-scope="custom"][data-mcp-scope-server="srv-github"]',
    );
    expect(githubCustom?.textContent).toContain('仅限指定工具（已选 1 / 2）');

    // Switching Notion from all to a custom scope starts with every enabled tool checked.
    const notionCustom = container.querySelector<HTMLButtonElement>(
      '[data-mcp-scope="custom"][data-mcp-scope-server="srv-notion"]',
    );
    act(() => {
      notionCustom?.click();
    });
    let mutation = lastMutation(onApplyDirect);
    if (mutation.kind !== 'updateStep') throw new Error('expected updateStep');
    expect(
      (mutation.patch as { mcpServers?: Array<{ serverId: string; allowedTools?: string[] }> })
        .mcpServers,
    ).toEqual([
      { serverId: 'srv-notion', allowedTools: ['query_database', 'create_page'] },
      { serverId: 'srv-github', allowedTools: ['search_issues'] },
      { serverId: 'srv-off' },
    ]);

    // GitHub's custom scope expands search + compact checkbox list with risk badges.
    const search = container.querySelector<HTMLInputElement>(
      '[data-mcp-tool-search="srv-github"]',
    );
    expect(search).not.toBeNull();
    const githubList = container.querySelector('[data-mcp-tool-scope-list="srv-github"]');
    expect(githubList?.textContent).toContain('只读');
    expect(githubList?.textContent).toContain('可能修改数据');

    setInputValue(search!, 'create');
    expect(
      container.querySelector('[data-mcp-tool-check="srv-github:search_issues"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-mcp-tool-check="srv-github:create_issue"]'),
    ).not.toBeNull();

    // Unchecking the remaining selected tool narrows `allowedTools` to [].
    setInputValue(search!, 'search');
    const checkbox = container.querySelector<HTMLInputElement>(
      '[data-mcp-tool-check="srv-github:search_issues"]',
    );
    expect(checkbox?.checked).toBe(true);
    act(() => {
      checkbox?.click();
    });
    mutation = lastMutation(onApplyDirect);
    if (mutation.kind !== 'updateStep') throw new Error('expected updateStep');
    const mounts = (
      mutation.patch as { mcpServers?: Array<{ serverId: string; allowedTools?: string[] }> }
    ).mcpServers;
    expect(mounts?.find((mount) => mount.serverId === 'srv-github')?.allowedTools).toEqual([]);

    // Removing a mount sends the remaining list.
    const removeNotion = container.querySelector<HTMLButtonElement>(
      '[data-mcp-remove="srv-notion"]',
    );
    act(() => {
      removeNotion?.click();
    });
    mutation = lastMutation(onApplyDirect);
    if (mutation.kind !== 'updateStep') throw new Error('expected updateStep');
    expect(
      (mutation.patch as { mcpServers?: Array<{ serverId: string }> }).mcpServers?.map(
        (mount) => mount.serverId,
      ),
    ).toEqual(['srv-github', 'srv-off']);
  });

  it('defaults 允许复用缓存 off and toggles allowCache through updateStep', async () => {
    const onApplyDirect = vi.fn();
    const node = skillStep({ mcpServers: [{ serverId: 'srv-notion' }] });
    const container = await mount(
      <NodeDetailDrawer {...baseProps(node, { onApplyDirect })} />,
    );

    const toggle = container.querySelector<HTMLButtonElement>('[data-mcp-allow-cache] button');
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).toContain('默认每次运行实时调用外部 MCP 工具');

    act(() => {
      toggle?.click();
    });
    expect(onApplyDirect).toHaveBeenCalledTimes(1);
    const mutation = lastMutation(onApplyDirect);
    if (mutation.kind !== 'updateStep') throw new Error('expected updateStep');
    expect((mutation.patch as { allowCache?: boolean }).allowCache).toBe(true);
  });
});

function mcpEvent(
  seq: number,
  kind: string,
  payload: Record<string, unknown>,
): CanvasStreamEvent {
  return {
    runId: 'run-1',
    nodeId: 'skill-1',
    attempt: 1,
    seq,
    ts: seq,
    kind: kind as CanvasStreamEvent['kind'],
    payload,
  };
}

describe('NodeDetailDrawer — 执行记录 · MCP 工具调用明细', () => {
  beforeEach(() => {
    installFetch();
  });

  it('folds calls, expands scrubbed input without break-all, and shows failure reasons', async () => {
    const events: CanvasStreamEvent[] = [
      mcpEvent(1, 'mcp_tool_started', {
        serverName: 'Notion 官方 MCP',
        toolName: 'query_database',
        readOnly: true,
        inputSummary: '{"database_id":"db_***9a2f","filter":"status:open"}',
      }),
      mcpEvent(2, 'mcp_tool_finished', {
        serverName: 'Notion 官方 MCP',
        toolName: 'query_database',
        readOnly: true,
        durationMs: 210,
        isError: false,
        inputSummary: '{"database_id":"db_***9a2f","filter":"status:open"}',
        outputSummary: '共返回 12 条记录（已脱敏）',
      }),
      mcpEvent(3, 'mcp_tool_started', {
        serverName: 'GitHub 本地 MCP',
        toolName: 'search_issues',
        readOnly: true,
      }),
      mcpEvent(4, 'mcp_tool_finished', {
        serverName: 'GitHub 本地 MCP',
        toolName: 'search_issues',
        readOnly: true,
        durationMs: 340,
        isError: false,
      }),
      mcpEvent(5, 'mcp_tool_started', {
        serverName: 'GitHub 本地 MCP',
        toolName: 'create_issue',
        readOnly: false,
        inputSummary: '{"title":"***","body":"***"}',
      }),
      mcpEvent(6, 'mcp_tool_finished', {
        serverName: 'GitHub 本地 MCP',
        toolName: 'create_issue',
        readOnly: false,
        durationMs: 85,
        isError: true,
        errorMessage: '参数校验未通过：缺少必填字段 title（AI 已自动修正重试）',
      }),
    ];
    const node = skillStep({ mcpServers: [{ serverId: 'srv-notion' }] });
    const container = await mount(
      <NodeDetailDrawer
        {...baseProps(node, { initialTab: 'history', events })}
      />,
    );

    const section = container.querySelector('[data-mcp-tool-calls="true"]');
    expect(section).not.toBeNull();
    const summary = section?.querySelector('[data-mcp-calls-summary="true"]');
    expect(summary?.textContent).toContain('失败');
    expect(summary?.textContent).toContain('635ms');
    expect(summary?.textContent).toContain('共调用 3 次 MCP 工具');

    const calls = container.querySelectorAll('[data-mcp-call]');
    expect(calls).toHaveLength(3);
    expect(container.querySelector('[data-mcp-call-status="failed"]')?.textContent).toContain(
      '失败 · 85ms',
    );
    expect(container.querySelectorAll('[data-mcp-call-panel="true"]')).toHaveLength(0);

    // Expand the first call: scrubbed input is pre-wrapped, never break-all.
    const firstToggle = calls[0]?.querySelector<HTMLButtonElement>('[data-mcp-call-toggle]');
    act(() => {
      firstToggle?.click();
    });
    const panel = calls[0]?.querySelector('[data-mcp-call-panel="true"]');
    expect(panel?.textContent).toContain('脱敏入参');
    expect(panel?.textContent).toContain('共返回 12 条记录（已脱敏）');
    const pre = panel?.querySelector<HTMLPreElement>('[data-mcp-call-input="true"]');
    expect(pre?.textContent).toContain('db_***9a2f');
    expect(pre?.className).toContain('whitespace-pre-wrap');
    expect(pre?.className).toContain('break-words');
    expect(pre?.className).not.toContain('break-all');

    // Expand the failed call: Chinese failure reason sits in the danger-ink box.
    const failedCall = container.querySelector('[data-mcp-call-status="failed"]');
    const failedToggle = failedCall?.querySelector<HTMLButtonElement>('[data-mcp-call-toggle]');
    act(() => {
      failedToggle?.click();
    });
    const errorBox = failedCall?.querySelector('[data-mcp-call-error="true"]');
    expect(errorBox?.textContent).toContain('参数校验未通过：缺少必填字段 title');
    expect(errorBox?.className).toContain('text-danger-ink');
    expect(errorBox?.innerHTML).not.toContain('break-all');
  });

  it('clears the previous run MCP calls immediately when switching runs even if the new trace fails', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/runs/run-1/nodes/skill-1/trace')) {
        return json({
          nodeId: 'skill-1',
          events: [
            mcpEvent(1, 'mcp_tool_started', {
              serverName: 'Notion 官方 MCP',
              toolName: 'query_database',
              readOnly: true,
            }),
            mcpEvent(2, 'mcp_tool_finished', {
              serverName: 'Notion 官方 MCP',
              toolName: 'query_database',
              readOnly: true,
              durationMs: 120,
              isError: false,
            }),
          ],
        });
      }
      if (url.includes('/api/runs/run-2/nodes/skill-1/trace')) {
        return json({ error: 'trace read failed' }, 500);
      }
      return json({}, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    const node = skillStep({ mcpServers: [{ serverId: 'srv-notion' }] });
    const run = (runId: string) => ({
      runId,
      workspaceId: 'ws',
      graphId: 'g-1',
      graphVersion: 1,
      runNumber: 1,
      status: 'succeeded' as const,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      lastSeq: 2,
      nodes: [],
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({
      unmount: () => {
        act(() => root.unmount());
        container.remove();
      },
    });
    await act(async () => {
      root.render(
        <NodeDetailDrawer {...baseProps(node, { initialTab: 'history', run: run('run-1') })} />,
      );
    });
    await flush();
    expect(container.querySelector('[data-mcp-call="query_database"]')).not.toBeNull();

    await act(async () => {
      root.render(
        <NodeDetailDrawer {...baseProps(node, { initialTab: 'history', run: run('run-2') })} />,
      );
    });
    await flush();
    expect(container.querySelector('[data-mcp-call="query_database"]')).toBeNull();
    expect(container.querySelector('[data-mcp-tool-calls="true"]')).toBeNull();
    expect(container.textContent).not.toContain('query_database');
  });

  it('wraps long server names and risk badges without squeezing the tool name out of view', async () => {
    const longServer = '示例·文档读写服务（华东生产集群）';
    const longTool = 'write_document_with_approval_workflow';
    const events: CanvasStreamEvent[] = [
      mcpEvent(1, 'mcp_tool_started', {
        serverName: longServer,
        toolName: longTool,
        readOnly: false,
      }),
      mcpEvent(2, 'mcp_tool_finished', {
        serverName: longServer,
        toolName: longTool,
        readOnly: false,
        durationMs: 74,
        isError: true,
        errorMessage: '写入被拒绝',
      }),
    ];
    const node = skillStep({ mcpServers: [{ serverId: 'srv-docs' }] });
    const container = await mount(
      <NodeDetailDrawer {...baseProps(node, { initialTab: 'history', events })} />,
    );

    const call = container.querySelector(`[data-mcp-call="${longTool}"]`);
    const toggle = call?.querySelector<HTMLButtonElement>('[data-mcp-call-toggle]');
    const header = toggle?.firstElementChild as HTMLElement | null;
    expect(header?.className).toContain('flex-wrap');

    // The full tool name is rendered and hoverable via title, not silently shortened.
    const toolCode = toggle?.querySelector('code');
    expect(toolCode?.textContent).toBe(longTool);
    expect(toolCode?.getAttribute('title')).toBe(longTool);

    // The status/duration pill stays fixed on the right and is not part of the wrapping row.
    const statusPill = toggle?.lastElementChild as HTMLElement | null;
    expect(statusPill?.className).toContain('shrink-0');
    expect(statusPill?.textContent).toContain('失败 · 74ms');
    expect(header?.contains(statusPill)).toBe(false);
  });
});
