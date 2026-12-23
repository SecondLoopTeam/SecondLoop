// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PreflightItem, PreflightReport } from '@secondloop/core';
import { RunPreflightDialog } from './RunPreflightDialog.js';

/**
 * Issue #89 S3: the run-preflight dialog's MCP blocks.
 *
 * - an availability block (`category: 'mcp'`, `action.open-mcp`) offers a single jump-to-settings
 *   button that reads "重新授权" for an OAuth-expired reason;
 * - a destructive drift block (`action.adapt-mcp-step`) offers "手动调整" + "让 AI 一键适配此步骤"
 *   and wires both to their callbacks with the step id / a prefilled hint.
 */

const noop = (): void => undefined;

const report: PreflightReport = {
  blocks: [
    {
      id: 'block:mcp:auth',
      severity: 'block',
      category: 'mcp',
      title: '飞书文档 MCP 授权已过期',
      message: '步骤「写入飞书多维表格」依赖该服务的 OAuth 授权，当前已失效',
      action: { kind: 'open-mcp', serverId: 'srv-feishu' },
    } satisfies PreflightItem,
    {
      id: 'block:mcp:drift',
      severity: 'block',
      category: 'mcp',
      title: '工具结构已变化 · create_record',
      message: '必填参数已更新（新增 app_token），当前步骤参数映射不再匹配',
      action: { kind: 'adapt-mcp-step', nodeId: 'node-2' },
    } satisfies PreflightItem,
  ],
  suggestions: [],
  blockedEdgeIds: [],
};

const mounted: Array<{ unmount(): void }> = [];
afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
});

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

function click(container: HTMLElement, selector: string): void {
  const el = container.querySelector<HTMLElement>(selector);
  if (el === null) throw new Error(`missing ${selector}`);
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('RunPreflightDialog — MCP blocks', () => {
  it('renders the S3 MCP block layout with both drift actions', async () => {
    const container = await mount(
      <RunPreflightDialog report={report} onAction={noop} onRunAnyway={noop} onClose={noop} />,
    );
    expect(container.querySelector('[data-preflight-group="mcp"]')).not.toBeNull();
    expect(container.textContent).toContain('MCP 服务器（阻断运行）');
    expect(container.textContent).toContain('飞书文档 MCP 授权已过期');
    expect(container.textContent).toContain('去设置中心重新授权');
    expect(container.textContent).toContain('工具结构已变化');
    expect(container.textContent).toContain('破坏性变更');
    expect(container.textContent).toContain('手动调整');
    expect(container.textContent).toContain('让 AI 一键适配此步骤');
  });

  it('routes the availability block to the MCP settings callback', async () => {
    const onOpenMcp = vi.fn();
    const container = await mount(
      <RunPreflightDialog
        report={report}
        onAction={noop}
        onRunAnyway={noop}
        onClose={noop}
        onOpenMcp={onOpenMcp}
      />,
    );
    click(container, '[data-mcp-preflight-open]');
    expect(onOpenMcp).toHaveBeenCalledTimes(1);
    expect(onOpenMcp.mock.calls[0]?.[1]).toBe('srv-feishu');
  });

  it('routes AI re-adapt with a prefilled hint and manual adjust with the node id', async () => {
    const onAdaptMcpStep = vi.fn();
    const onManualFixMcp = vi.fn();
    const container = await mount(
      <RunPreflightDialog
        report={report}
        onAction={noop}
        onRunAnyway={noop}
        onClose={noop}
        onAdaptMcpStep={onAdaptMcpStep}
        onManualFixMcp={onManualFixMcp}
      />,
    );
    click(container, '[data-mcp-preflight-adapt]');
    expect(onAdaptMcpStep).toHaveBeenCalledTimes(1);
    const [item, nodeId, prefill] = onAdaptMcpStep.mock.calls[0]!;
    expect((item as PreflightItem).id).toBe('block:mcp:drift');
    expect(nodeId).toBe('node-2');
    expect(prefill).toContain('工具结构已变化');

    click(container, '[data-mcp-preflight-manual]');
    expect(onManualFixMcp).toHaveBeenCalledTimes(1);
    expect(onManualFixMcp.mock.calls[0]?.[1]).toBe('node-2');
  });

  it('falls back to onAction(focus) for manual adjust when no MCP callback is wired', async () => {
    const onAction = vi.fn();
    const container = await mount(
      <RunPreflightDialog report={report} onAction={onAction} onRunAnyway={noop} onClose={noop} />,
    );
    click(container, '[data-mcp-preflight-manual]');
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction.mock.calls[0]?.[1]).toEqual({ kind: 'focus', nodeId: 'node-2', edgeIds: [] });
  });
});
