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

  it('carries the MCP source badge in the subtitle', () => {
    const html = render();
    expect(html).toContain('MCP · 就绪');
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
