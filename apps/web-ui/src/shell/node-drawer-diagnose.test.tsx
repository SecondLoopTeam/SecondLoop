// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GraphIR, RunView, SkillSummary, StepNode } from '@secondloop/core';
import type { SkillOption } from '@secondloop/ui-canvas';
import { NodeDetailDrawer } from './NodeDetailDrawer.js';
import type { NodeDetailDrawerProps } from './NodeDetailDrawer.js';

/**
 * Issue #95 WP5 · S7b — the failed-step detail drawer's diagnosis entry.
 *
 * A `skill` step whose failure is not `external` offers 「按本次报错 AI 诊断修复」; an external
 * failure shows a retry-only prompt with no AI entry; a `light` step never shows the entry.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const noop = (): void => undefined;
const mounted: Array<{ unmount(): void }> = [];

function graph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'step-1',
        nodeType: 'step',
        label: '抓取商品详情',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'xhs', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 8192 },
      },
      {
        id: 'step-2',
        nodeType: 'step',
        label: '轻量整理',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: { mode: 'builtin_transform', transformOp: 'format_transform' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxTokens: 8192 },
      },
      {
        id: 'art-1',
        nodeType: 'artifact',
        label: '商品详情',
        dataType: { media: 'text', cardinality: 'single' },
      },
    ],
    edges: [
      { id: 'e1', source: 'step-1', target: 'art-1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

const skill: SkillSummary = {
  uri: 'skill://xhs',
  name: 'xhs',
  description: '抓取商品详情',
  role: 'business',
  allowedTools: [],
  executionTier: 'fast',
  inputs: [],
  outputs: [],
  configSchema: [],
};
const skillOption: SkillOption = {
  skillId: 'xhs',
  name: 'xhs',
  description: '抓取商品详情',
  executionTier: 'fast',
  inputs: [],
  outputs: [],
  configSchema: [],
};

function failedRun(nodeId: string, failureClass?: 'skill' | 'external' | 'unknown'): RunView {
  return {
    runId: 'run-1',
    workspaceId: 'ws',
    graphId: 'g-1',
    graphVersion: 1,
    runNumber: 3,
    status: 'failed',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastSeq: 10,
    nodes: [
      {
        nodeId,
        nodeType: 'step',
        state: 'failed',
        attempt: 1,
        error: '技能脚本语法错误：unexpected indentation',
        ...(failureClass === undefined ? {} : { failureClass }),
      },
    ],
  };
}

function props(node: StepNode, over: Partial<NodeDetailDrawerProps> = {}): NodeDetailDrawerProps {
  return {
    node,
    graph: graph(),
    run: failedRun(node.id, 'skill'),
    events: [],
    runtimes: {},
    streams: {},
    skills: [skill],
    skillOptions: [skillOption],
    browserProfiles: [],
    previews: {},
    previewErrors: {},
    onClose: noop,
    onSelectNode: noop,
    onPropose: noop,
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

const stepNode = (id: string): StepNode => graph().nodes.find((n) => n.id === id) as StepNode;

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

afterEach(() => {
  for (const item of mounted.splice(0)) item.unmount();
  document.body.innerHTML = '';
});

describe('NodeDetailDrawer — Issue #95 diagnose entry', () => {
  it('offers the AI diagnose entry on a skill failure and calls onDiagnoseFailure', async () => {
    const onDiagnoseFailure = vi.fn();
    const container = await mount(
      <NodeDetailDrawer {...props(stepNode('step-1'), { onDiagnoseFailure })} />,
    );
    const entry = container.querySelector('[data-node-diagnose="true"]') as HTMLButtonElement | null;
    expect(entry).not.toBeNull();
    expect(entry?.textContent).toContain('按本次报错 AI 诊断修复');
    await act(async () => {
      entry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onDiagnoseFailure).toHaveBeenCalledWith('step-1');
    expect(container.querySelector('[data-node-external-failure="true"]')).toBeNull();
  });

  it('shows a retry-only prompt and no AI entry for an external failure', async () => {
    const onDiagnoseFailure = vi.fn();
    const container = await mount(
      <NodeDetailDrawer
        {...props(stepNode('step-1'), {
          onDiagnoseFailure,
          run: failedRun('step-1', 'external'),
        })}
      />,
    );
    expect(container.querySelector('[data-node-diagnose="true"]')).toBeNull();
    const external = container.querySelector('[data-node-external-failure="true"]');
    expect(external).not.toBeNull();
    expect(external?.textContent).toContain('外部故障');
    expect(container.textContent).toContain('仅重试此步');
  });

  it('never shows the diagnose entry on a light step', () => {
    const onDiagnoseFailure = vi.fn();
    const html = renderToStaticMarkup(
      <NodeDetailDrawer
        {...props(stepNode('step-2'), {
          onDiagnoseFailure,
          run: failedRun('step-2', 'skill'),
        })}
      />,
    );
    expect(html).not.toContain('data-node-diagnose="true"');
    expect(html).not.toContain('按本次报错 AI 诊断修复');
  });
});
