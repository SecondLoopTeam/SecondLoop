// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GraphIR, GraphMutation, StepNode } from '@secondloop/core';
import { NodeDetailDrawer } from './NodeDetailDrawer.js';
import type { NodeDetailDrawerProps } from './NodeDetailDrawer.js';

/**
 * Issue #89: the 400px step drawer's MCP configuration tab. It reads the enabled server + tool
 * catalogue and the selected tool's inputSchema, renders one row per argument (required/optional),
 * defaults "跳过缓存" by read/write, and commits one `updateStep` patch onto the top-level
 * `StepNode.mcp` field (never `config.mcp`).
 */

const noop = (): void => undefined;

function mcpStep(): StepNode {
  return {
    id: 'mcp-1',
    nodeType: 'step',
    label: '检索 Notion 需求库',
    kind: 'mcp',
    executionTier: 'fast',
    mcp: {
      serverId: 'srv-notion',
      toolName: 'query_database',
      arguments: { database_id: '{{env:NOTION_DB_ID}}' },
    },
    inputs: [{ slot: 'in', label: 'in', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    outputs: [{ slot: 'out', label: 'out', required: true, dataType: { media: 'json', cardinality: 'list' } }],
    config: {},
  };
}

function graph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'entry', nodeType: 'artifact', label: '入口', dataType: { media: 'markdown', cardinality: 'single' } },
      mcpStep(),
      { id: 'art-1', nodeType: 'artifact', label: '产物', dataType: { media: 'json', cardinality: 'list' } },
    ],
    edges: [
      { id: 'e1', source: 'entry', target: 'mcp-1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 'mcp-1', target: 'art-1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

function baseProps(over: Partial<NodeDetailDrawerProps> = {}): NodeDetailDrawerProps {
  return {
    node: mcpStep(),
    graph: graph(),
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

const mounted: Array<{ unmount(): void }> = [];
afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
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
  mounted.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

function installFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/mcp/servers?enabledOnly=true')) {
        return json({
          servers: [
            {
              id: 'srv-notion',
              name: 'Notion 官方 MCP',
              description: '读写 Notion',
              status: 'ready',
              toolCount: { total: 2, enabled: 2 },
            },
          ],
        });
      }
      if (url.includes('/tools/query_database/schema')) {
        return json({
          schema: {
            name: 'query_database',
            inputSchema: {
              type: 'object',
              properties: {
                database_id: { type: 'string', description: '数据库 ID' },
                filter_keywords: { type: 'string' },
              },
              required: ['database_id'],
            },
          },
        });
      }
      if (url.includes('/tools')) {
        return json({
          tools: [
            { name: 'query_database', description: '查询数据库', readOnlyHint: true, enabled: true },
            { name: 'create_page', description: '创建页面', readOnlyHint: false, dangerousHint: true, enabled: true },
          ],
        });
      }
      return json({}, 404);
    }),
  );
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('NodeDetailDrawer — MCP step configuration', () => {
  beforeEach(() => {
    installFetch();
  });

  it('renders the bound server, tool, schema-driven argument fields and the cache toggle', async () => {
    const container = await mount(<NodeDetailDrawer {...baseProps()} />);

    const server = container.querySelector<HTMLSelectElement>('[data-mcp-server-select]');
    expect(server?.value).toBe('srv-notion');

    const tool = container.querySelector<HTMLSelectElement>('[data-mcp-tool-select]');
    expect(tool?.value).toBe('query_database');

    const databaseId = container.querySelector<HTMLInputElement>('[data-mcp-arg="database_id"]');
    expect(databaseId?.value).toBe('{{env:NOTION_DB_ID}}');
    const filter = container.querySelector<HTMLInputElement>('[data-mcp-arg="filter_keywords"]');
    expect(filter).not.toBeNull();
    // The required marker is rendered for schema-required keys.
    expect(container.textContent).toContain('必填');
    expect(container.textContent).toContain('可选');
    // A read-only tool defaults "跳过缓存" on.
    const toggle = container.querySelector('[data-mcp-nocache-toggle]');
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
    // The interpolation token is surfaced as a chip.
    expect(container.querySelector('[data-mcp-arg-tokens="database_id"]')?.textContent).toContain(
      '{{env:NOTION_DB_ID}}',
    );
  });

  it('saves an edited mapping and skip-cache onto the top-level mcp field', async () => {
    const onApplyDirect = vi.fn<(mutations: GraphMutation[], label: string) => void>();
    const container = await mount(<NodeDetailDrawer {...baseProps({ onApplyDirect })} />);

    const filter = container.querySelector<HTMLInputElement>('[data-mcp-arg="filter_keywords"]');
    if (filter === null) throw new Error('filter field missing');
    setInputValue(filter, '{{待同步需求清单.keywords}}');

    const save = container.querySelector<HTMLButtonElement>('[data-mcp-save]');
    expect(save).not.toBeNull();
    act(() => {
      save?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onApplyDirect).toHaveBeenCalledTimes(1);
    const [mutations, label] = onApplyDirect.mock.calls[0]!;
    expect(label).toBe('配置 MCP 步骤');
    expect(mutations).toHaveLength(1);
    const mutation = mutations[0]!;
    expect(mutation.kind).toBe('updateStep');
    if (mutation.kind !== 'updateStep') throw new Error('expected updateStep');
    expect(mutation.nodeId).toBe('mcp-1');
    expect(mutation.patch.mcp).toEqual({
      serverId: 'srv-notion',
      toolName: 'query_database',
      arguments: {
        database_id: '{{env:NOTION_DB_ID}}',
        filter_keywords: '{{待同步需求清单.keywords}}',
      },
      noCache: true,
    });
    // Never writes duplicate config.mcp.
    expect(mutation.patch.config).toBeUndefined();
  });
});
