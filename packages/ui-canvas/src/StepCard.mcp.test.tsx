import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { StepFlowData } from './graph-to-flow.js';

/** Issue #89: an MCP step card shows the MCP badge plus its server name and tool name. */

const noop = (): void => undefined;

function runtime(): CanvasRuntimeValue {
  return {
    onRerun: noop,
    onAbort: noop,
    onSteer: noop,
    onDecision: noop,
    onOpenTrace: noop,
    onOpenAgent: noop,
    onOpenReview: noop,
    onOpenLogin: noop,
    onSelectNode: noop,
    onEditArtifactType: noop,
    onEditSourceInput: noop,
    onUploadSourceAsset: async () => undefined,
    onLoadPreview: noop,
    runId: null,
    lod: 'detail',
    runtimes: {},
    streams: {},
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

function data(over: Partial<StepFlowData> = {}): StepFlowData {
  return {
    nodeType: 'step',
    label: '检索 Notion 需求库',
    typeState: 'valid',
    kind: 'mcp',
    executionTier: 'fast',
    mcpServerId: 'srv-notion',
    mcpServerName: 'Notion 官方 MCP',
    mcpToolName: 'query_database',
    inputPorts: [],
    outputPorts: [],
    branchOutputs: [],
    ghost: false,
    ...over,
  };
}

function render(dataOver: Partial<StepFlowData> = {}): string {
  return renderToStaticMarkup(
    React.createElement(
      ReactFlowProvider,
      null,
      React.createElement(
        CanvasRuntimeContext.Provider,
        { value: runtime() },
        React.createElement(StepCard, {
          id: 'mcp-1',
          data: data(dataOver),
          selected: false,
          type: 'step',
          dragging: false,
          zIndex: 0,
          isConnectable: true,
          positionAbsoluteX: 0,
          positionAbsoluteY: 0,
          deletable: true,
          draggable: true,
          selectable: true,
        } as never),
      ),
    ),
  );
}

describe('StepCard — MCP step', () => {
  it('prints the server name and tool name on a dedicated binding line', () => {
    const html = render();
    expect(html).toContain('data-mcp-binding="true"');
    expect(html).toContain('data-mcp-server="srv-notion"');
    expect(html).toContain('data-mcp-tool="query_database"');
    expect(html).toContain('Notion 官方 MCP · query_database');
  });

  it('shows the concise ready status without a source prefix', () => {
    const html = render();
    expect(html).toContain('>等待中<');
    expect(html).not.toContain('MCP · 等待中');
  });

  it('draws no binding line for a non-MCP step', () => {
    const html = render({
      kind: 'light',
      mcpServerId: undefined,
      mcpServerName: undefined,
      mcpToolName: undefined,
    });
    expect(html).not.toContain('data-mcp-binding');
  });
});

describe('StepCard — skill step mounted MCP badge', () => {
  function skillData(servers: StepFlowData['mcpServers']): Partial<StepFlowData> {
    return {
      kind: 'skill',
      mcpServerId: undefined,
      mcpServerName: undefined,
      mcpToolName: undefined,
      mcpServers: servers,
    };
  }

  it('prints one server name in the bottom strip with data-mcp-servers', () => {
    const html = render(
      skillData([{ serverId: 'srv-notion', name: 'Notion 官方 MCP' }]),
    );
    expect(html).toContain('data-mcp-servers="Notion 官方 MCP"');
    expect(html).toContain('MCP · Notion 官方 MCP');
    expect(html).toContain('min-w-0 truncate');
  });

  it('prints two server names joined by dots', () => {
    const html = render(
      skillData([
        { serverId: 'srv-notion', name: 'Notion 官方 MCP' },
        { serverId: 'srv-github', name: 'GitHub 本地 MCP' },
      ]),
    );
    expect(html).toContain('MCP · Notion 官方 MCP · GitHub 本地 MCP');
  });

  it('folds a third server to +1 while keeping the full list in the title', () => {
    const html = render(
      skillData([
        { serverId: 'srv-notion', name: 'Notion 官方 MCP' },
        { serverId: 'srv-github', name: 'GitHub 本地 MCP' },
        { serverId: 'srv-feishu', name: '飞书文档 MCP' },
      ]),
    );
    expect(html).toContain('MCP · Notion 官方 MCP · GitHub 本地 MCP +1');
    expect(html).toContain(
      'title="MCP · Notion 官方 MCP · GitHub 本地 MCP · 飞书文档 MCP"',
    );
  });

  it('draws no MCP strip when the skill step has no mounted servers', () => {
    const html = render(skillData(undefined));
    expect(html).not.toContain('data-mcp-servers');
  });
});
