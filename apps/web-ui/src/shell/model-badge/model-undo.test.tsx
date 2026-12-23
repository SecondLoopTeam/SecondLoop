// @vitest-environment happy-dom
import React, { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMutations } from '@secondloop/core';
import type { GraphIR, GraphMutation, ModelView, ProviderView, SkillSummary, StepNode } from '@secondloop/core';
import { NodeDetailDrawer } from '../NodeDetailDrawer.js';
import type { NodeDetailDrawerProps } from '../NodeDetailDrawer.js';
import { buildModelCatalog } from './catalog.js';

/**
 * A model switch must be one undo step, and undoing it must restore the previous binding.
 *
 * The real stack is a cursor on the server (`undo_seq`); the client never holds the undone
 * state. What the client *must* guarantee is the shape the stack stores: a pick is a single
 * `updateStep` batch that goes through the same `applyMutations` engine the server runs. So
 * this harness is that engine plus the one-row-per-batch stack the undo table is, and the
 * assertions are on the graph before and after — the same facts a server-side undo restores.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = vi.fn(
    async () =>
      new Response(JSON.stringify({ name: 'browser-agent', body: '# 浏览器智能体' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  ) as unknown as typeof fetch;
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  globalThis.fetch = originalFetch;
});

function provider(): ProviderView {
  return {
    id: 'p1',
    name: 'Anthropic 官方',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    hasApiKey: true,
    enabled: true,
    sortOrder: 0,
    source: 'db',
    modelCounts: { llm: 1, image: 0, tts: 0, asr: 0, video: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function model(over: Partial<ModelView> = {}): ModelView {
  return {
    id: 'm1',
    providerId: 'p1',
    providerName: 'Anthropic 官方',
    modelKey: 'claude-sonnet-4-5',
    displayName: 'Claude Sonnet 4.5',
    kind: 'llm',
    protocol: 'anthropic',
    protocolInherited: true,
    capabilities: {
      vision: 'true',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
      contextWindow: 200_000,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
    },
    defaults: {},
    visionState: 'true',
    enabled: true,
    sortOrder: 0,
    source: 'db',
    ...over,
  };
}

const catalog = buildModelCatalog([model()], [provider()], { llmModelId: 'm1' });

function initialGraph(): GraphIR {
  const step: StepNode = {
    id: 'step-1',
    nodeType: 'step',
    label: '抓取网页与视觉分析',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'browser-agent', skillVersion: '1' },
    inputs: [{ slot: 'in', label: 'in', required: true, dataType: { media: 'text', cardinality: 'single' } }],
    outputs: [{ slot: 'out', label: 'out', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    config: {},
  };
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'entry', nodeType: 'artifact', label: '入口', dataType: { media: 'text', cardinality: 'single' } },
      step,
      { id: 'art-1', nodeType: 'artifact', label: '产物', dataType: { media: 'markdown', cardinality: 'single' } },
    ],
    edges: [
      { id: 'e1', source: 'entry', target: 'step-1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 'step-1', target: 'art-1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

const skill: SkillSummary = {
  uri: 'skill://browser-agent',
  name: 'browser-agent',
  description: '浏览器智能体',
  role: 'business',
  allowedTools: ['browser_goto', 'browser_screenshot'],
  executionTier: 'agentic',
  inputs: [],
  outputs: [],
  configSchema: [],
};

const noop = (): void => undefined;

function drawerProps(graph: GraphIR, onApplyDirect: (m: GraphMutation[], label: string) => void): NodeDetailDrawerProps {
  const node = graph.nodes.find((candidate) => candidate.id === 'step-1') as StepNode;
  return {
    node,
    graph,
    run: null,
    events: [],
    runtimes: {},
    streams: {},
    skills: [skill],
    skillOptions: [],
    browserProfiles: [],
    previews: {},
    previewErrors: {},
    initialTab: 'settings',
    modelCatalog: catalog,
    modelCatalogError: null,
    onReloadModelCatalog: noop,
    onClose: noop,
    onSelectNode: noop,
    onPropose: noop,
    onApplyDirect,
    onConverse: noop,
    onOpenReview: noop,
    onOpenLogin: noop,
    onCreateProfile: noop,
    onRerun: noop,
    onSteer: noop,
    onAbort: noop,
    onLoadPreview: noop,
    onReplaceArtifact: noop,
    onRestoreArtifact: noop,
    onUploadSourceAsset: async () => undefined,
  };
}

describe('a model switch is one undo step', () => {
  it('undoes back to the previous binding', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    /** The stack the undo table is: one row per applied batch. */
    const undoStack: GraphIR[] = [];
    let latest = initialGraph();
    const seen: GraphIR[] = [];
    let undoModelSwitch: () => void = () => undefined;

    function Harness(): React.ReactElement {
      const [graph, setGraph] = useState<GraphIR>(latest);
      const stack = useRef<GraphIR[]>(undoStack);
      const apply = (mutations: GraphMutation[], _label: string): void => {
        stack.current.push(graph);
        const applied = applyMutations(graph, mutations, { origin: 'user' }).graph;
        latest = applied;
        seen.push(applied);
        setGraph(applied);
      };
      undoModelSwitch = (): void => {
        const previous = stack.current.pop();
        if (previous === undefined) return;
        latest = previous;
        setGraph(previous);
      };
      return <NodeDetailDrawer {...drawerProps(graph, apply)} />;
    }

    act(() => root.render(<Harness />));
    const trigger = (): Element | null => container.querySelector('[data-model-select="llm"]');
    expect(trigger()?.textContent).toContain('跟随默认');

    act(() => trigger()?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    act(() =>
      container
        .querySelector('[data-model-option="m1"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );

    // One gesture, one stored state: exactly what one undo entry means.
    expect(seen).toHaveLength(1);
    const pinned = latest.nodes.find((node) => node.id === 'step-1') as StepNode;
    expect(pinned.models).toEqual({ llm: { modelId: 'm1', source: 'user_selected' } });
    expect(trigger()?.textContent).toContain('Claude Sonnet 4.5');

    act(() => undoModelSwitch());
    const restored = latest.nodes.find((node) => node.id === 'step-1') as StepNode;
    expect(restored.models).toBeUndefined();
    expect(trigger()?.textContent).toContain('跟随默认');
  });

  /**
   * R1 P1-1: a legacy `config.model` is a second pin the model centre cannot see. Restoring the
   * default has to clear it in the same batch, or `resolveStepModels` keeps resolving the old
   * wire name and 「跟随默认」 is a lie. Asserted on the graph the same `applyMutations` engine
   * the server runs produces — not on the patch text.
   */
  it('clears the legacy config.model when the default is restored', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    const legacyGraph: GraphIR = applyMutations(initialGraph(), [
      {
        kind: 'updateStep',
        nodeId: 'step-1',
        patch: { executionTier: 'fast', config: { model: 'gpt-4.1', tone: '温柔' } },
      },
    ]).graph;
    let current = legacyGraph;

    function Harness(): React.ReactElement {
      return (
        <NodeDetailDrawer
          {...drawerProps(legacyGraph, (mutations) => {
            current = applyMutations(current, mutations, { origin: 'user' }).graph;
          })}
        />
      );
    }

    act(() => root.render(<Harness />));
    act(() =>
      container
        .querySelector('[data-model-reset="true"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );

    const step = current.nodes.find((node) => node.id === 'step-1') as StepNode;
    expect(Object.prototype.hasOwnProperty.call(step.config, 'model')).toBe(false);
    // The other parameters are carried through untouched, never dropped by the rewrite.
    expect(step.config).toEqual({ tone: '温柔' });
    expect(step.models).toBeUndefined();
  });
});