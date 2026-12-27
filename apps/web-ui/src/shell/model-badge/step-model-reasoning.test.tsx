// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMutations } from '@secondloop/core';
import type {
  GraphIR,
  GraphMutation,
  ModelView,
  ProviderView,
  ReasoningEffort,
  SkillSummary,
  StepModelSource,
  StepNode,
} from '@secondloop/core';
import { NodeDetailDrawer } from '../NodeDetailDrawer.js';
import { StepModelSection } from './StepModelSection.js';
import type { NodeDetailDrawerProps } from '../NodeDetailDrawer.js';
import { buildModelCatalog } from './catalog.js';
import type { ModelCatalog } from './types.js';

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

function provider(over: Partial<ProviderView> = {}): ProviderView {
  return {
    id: 'p1',
    name: '渠道 A',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    hasApiKey: true,
    enabled: true,
    sortOrder: 0,
    source: 'db',
    modelCounts: { llm: 6, image: 0, tts: 0, asr: 0, video: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function model(over: Partial<ModelView> = {}): ModelView {
  return {
    id: 'm-gpt56',
    providerId: 'p1',
    providerName: '渠道 A',
    modelKey: 'gpt-5.6-sol',
    displayName: '极限模型',
    kind: 'llm',
    protocol: 'openai',
    protocolInherited: true,
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
    defaults: {},
    visionState: 'unknown',
    enabled: true,
    sortOrder: 0,
    source: 'db',
    ...over,
  };
}

const models: ModelView[] = [
  model(),
  model({
    id: 'm-opus56',
    modelKey: 'claude-opus-5-6',
    displayName: '不可关模型',
    protocol: 'anthropic',
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: true, tiers: ['low', 'medium', 'high', 'xhigh', 'max'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
  }),
  model({
    id: 'm-opus45',
    modelKey: 'claude-opus-4-5',
    displayName: '高档模型',
    protocol: 'anthropic',
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
  }),
  model({
    id: 'm-gemini4',
    modelKey: 'gemini-4-neon',
    displayName: 'Gemini 4',
    protocol: 'gemini',
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: true, tiers: ['low', 'medium', 'high', 'xhigh'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
  }),
  model({
    id: 'm-gemini3',
    modelKey: 'gemini-3',
    displayName: 'Gemini 3',
    protocol: 'gemini',
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: true, tiers: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
  }),
  model({
    id: 'm-flash',
    modelKey: 'gemini-2.5-flash',
    displayName: 'Gemini Flash',
    protocol: 'gemini',
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: true, tiers: ['none', 'low', 'medium', 'high'] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
  }),
  model({
    id: 'm-4o',
    modelKey: 'gpt-4o',
    displayName: 'GPT-4o',
    protocol: 'openai',
    capabilities: {
      vision: 'unknown',
      toolCall: true,
      reasoning: { supported: false, tiers: [] },
      inputModalities: ['text'],
      outputModalities: ['text'],
    },
  }),
];

const catalog: ModelCatalog = buildModelCatalog(models, [provider()], { llmModelId: 'm-opus45' });

function skill(over: Partial<SkillSummary> = {}): SkillSummary {
  return {
    uri: 'skill://browser-agent',
    name: 'browser-agent',
    description: '浏览器智能体',
    role: 'business',
    allowedTools: ['browser_goto'],
    executionTier: 'agentic',
    inputs: [],
    outputs: [],
    configSchema: [],
    ...over,
  };
}

function stepNode(over: Partial<StepNode> = {}): StepNode {
  return {
    id: 'step-1',
    nodeType: 'step',
    label: '思考档位夹逼步骤',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'browser-agent', skillVersion: '1' },
    inputs: [],
    outputs: [],
    config: {},
    ...over,
  } as StepNode;
}

function graphOf(node: StepNode): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'entry', nodeType: 'artifact', label: '入口', dataType: { media: 'text', cardinality: 'single' } },
      node,
      { id: 'art-1', nodeType: 'artifact', label: '产物', dataType: { media: 'markdown', cardinality: 'single' } },
    ],
    edges: [
      { id: 'e1', source: 'entry', target: node.id, direction: 'artifact_to_step', slot: 'in', kind: 'data' },
    ],
  };
}

const noop = (): void => undefined;

function baseProps(node: StepNode, over: Partial<NodeDetailDrawerProps> = {}): NodeDetailDrawerProps {
  return {
    node,
    graph: graphOf(node),
    run: null,
    events: [],
    runtimes: {},
    streams: {},
    skills: [skill()],
    skillOptions: [],
    skillAvailability: { loaded: true, knownSkillIds: new Set(['browser-agent']) },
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

function mount(element: React.ReactElement): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(element));
  return container;
}

function openSection(
  node: StepNode,
  over: Partial<NodeDetailDrawerProps> = {},
): HTMLDivElement {
  return mount(<NodeDetailDrawer {...baseProps(node, over)} />);
}

function click(element: Element | null): void {
  if (element === null) throw new Error('element not found');
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function pickModel(container: HTMLElement, modelId: string): void {
  click(container.querySelector('[data-model-select="llm"]'));
  click(container.querySelector(`[data-model-option="${modelId}"]`));
}

function effortSelect(container: HTMLElement): HTMLSelectElement {
  const select = container.querySelector('[data-model-effort-select="true"]');
  if (select === null) throw new Error('effort select not found');
  return select as HTMLSelectElement;
}

function effortValue(container: HTMLElement): string {
  return effortSelect(container).value;
}

function chooseEffort(container: HTMLElement, effort: ReasoningEffort): void {
  const select = effortSelect(container);
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    if (setter === undefined) select.value = effort;
    else setter.call(select, effort);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function effortLabels(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('[data-model-effort-select="true"] option')).map(
    (option) => option.textContent?.trim() ?? '',
  );
}

function pinned(
  modelId: string,
  reasoningEffort?: ReasoningEffort,
  source: StepModelSource = 'user_selected',
): StepNode {
  return stepNode({
    models: {
      llm: {
        modelId,
        source,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      },
    },
  });
}

describe('StepModelSection · dynamic reasoning tiers', () => {
  it('offers the registry tiers for the effective model', () => {
    const gpt = openSection(pinned('m-gpt56'));
    expect(effortLabels(gpt)).toEqual([
      '继承模型默认',
      '关闭',
      '低',
      '中',
      '高',
      '超高',
      '极限',
    ]);
    expect(effortLabels(gpt)).not.toContain('极低');

    const opus56 = openSection(pinned('m-opus56'));
    expect(effortLabels(opus56)).toEqual(['继承模型默认', '低', '中', '高', '超高', '极限']);
    expect(opus56.querySelector('[data-model-effort-note="true"]')?.textContent).toContain(
      '该模型不支持完全关闭思考，最低为低',
    );
    expect(opus56.querySelector('[data-model-effort-select="true"] option[value="none"]')).toBeNull();

    const opus45 = openSection(pinned('m-opus45'));
    expect(effortLabels(opus45)).toEqual(['继承模型默认', '关闭', '低', '中', '高']);

    const gemini4 = openSection(pinned('m-gemini4'));
    expect(effortLabels(gemini4)).toEqual(['继承模型默认', '低', '中', '高', '超高']);
    expect(gemini4.querySelector('[data-model-effort-note="true"]')?.textContent).toContain(
      '该模型不支持完全关闭思考，最低为低',
    );

    const flash = openSection(pinned('m-flash'));
    expect(effortLabels(flash)).toEqual(['继承模型默认', '关闭', '低', '中', '高']);

    const classic = openSection(pinned('m-4o'));
    expect(classic.querySelector('[data-model-effort-select="true"]')).toBeNull();
    expect(classic.querySelector('[data-model-effort-note="true"]')?.textContent).toContain(
      '该模型不支持思考强度调节',
    );
  });

  it('hides the selector and explains why for a classic non-reasoning model', () => {
    const container = openSection(pinned('m-4o'));
    expect(container.querySelector('[data-model-effort-select="true"]')).toBeNull();
    expect(container.querySelector('[data-model-effort-note="true"]')?.textContent).toBe(
      '该模型不支持思考强度调节',
    );
  });

  it('falls back to the full 7 tiers when the catalogue failed or the model is unknown', () => {
    const failed = openSection(pinned('m-gpt56'), {
      modelCatalog: null,
      modelCatalogError: '模型清单加载失败',
    });
    expect(effortLabels(failed)).toEqual([
      '继承模型默认',
      '关闭',
      '极低',
      '低',
      '中',
      '高',
      '超高',
      '极限',
    ]);

    const unknown = openSection(stepNode({ models: { llm: { modelId: 'ghost', source: 'user_selected' } } }));
    expect(effortLabels(unknown)).toEqual([
      '继承模型默认',
      '关闭',
      '极低',
      '低',
      '中',
      '高',
      '超高',
      '极限',
    ]);
  });
});

describe('StepModelSection · clamping on model switch', () => {
  it('clamps max down to high and writes the clamped tier in the same updateStep batch', () => {
    const onApplyDirect = vi.fn();
    const container = openSection(pinned('m-gpt56', 'max'), { onApplyDirect });

    expect(effortValue(container)).toBe('max');

    pickModel(container, 'm-opus45');

    expect(onApplyDirect).toHaveBeenCalledTimes(1);
    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: {
            models: {
              llm: { modelId: 'm-opus45', source: 'user_selected', reasoningEffort: 'high' },
            },
          },
        },
      ],
      '指定本步模型',
    );
    expect(container.querySelector('[data-model-effort-clamp="true"]')?.textContent).toBe(
      '所选模型不支持「极限」，已调整为「高」',
    );
    expect(effortValue(container)).toBe('high');
  });

  it('keeps the inline notice visible after the clamped write lands in the graph', () => {
    let current = pinned('m-gpt56', 'max');
    const batches: GraphMutation[][] = [];
    function Harness(): React.ReactElement {
      const [node, setNode] = React.useState<StepNode>(current);
      const apply = (mutations: GraphMutation[]): void => {
        batches.push(mutations);
        current = applyMutations(graphOf(node), mutations, {
          origin: 'user',
          validate: false,
        }).graph.nodes.find((candidate) => candidate.id === node.id) as StepNode;
        setNode(current);
      };
      return <NodeDetailDrawer {...baseProps(node, { onApplyDirect: apply })} />;
    }
    const container = mount(<Harness />);

    pickModel(container, 'm-opus45');

    expect(batches).toHaveLength(1);
    expect(current.models?.llm?.reasoningEffort).toBe('high');
    expect(container.querySelector('[data-model-effort-clamp="true"]')?.textContent).toBe(
      '所选模型不支持「极限」，已调整为「高」',
    );
    expect(effortValue(container)).toBe('high');
  });

  it('clamps an explicit 关闭 to the lowest thinking tier on a non-disable model', () => {
    const onApplyDirect = vi.fn();
    const container = openSection(pinned('m-opus45', 'none'), { onApplyDirect });

    pickModel(container, 'm-opus56');

    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: {
            models: {
              llm: { modelId: 'm-opus56', source: 'user_selected', reasoningEffort: 'low' },
            },
          },
        },
      ],
      '指定本步模型',
    );
    expect(container.querySelector('[data-model-effort-clamp="true"]')?.textContent).toBe(
      '该模型不支持完全关闭思考，已调整为「低」',
    );
    expect(effortValue(container)).toBe('low');
  });

  it('never clamps a non-none tier down to 关闭', () => {
    const onApplyDirect = vi.fn();
    const maxToXhigh = openSection(pinned('m-gpt56', 'max'), { onApplyDirect });
    pickModel(maxToXhigh, 'm-gemini4');
    const maxPatch = onApplyDirect.mock.calls[0]?.[0]?.[0]?.patch as Record<string, any>;
    expect(maxPatch.models.llm.reasoningEffort).toBe('xhigh');
    expect(maxPatch.models.llm.reasoningEffort).not.toBe('none');
    expect(maxToXhigh.querySelector('[data-model-effort-clamp="true"]')?.textContent).toBe(
      '所选模型不支持「极限」，已调整为「超高」',
    );

    const minimalApply = vi.fn();
    const second = openSection(pinned('m-gemini3', 'minimal'), { onApplyDirect: minimalApply });
    pickModel(second, 'm-opus45');
    const minimalPatch = minimalApply.mock.calls[0]?.[0]?.[0]?.patch as Record<string, any>;
    expect(minimalPatch.models.llm.reasoningEffort).toBe('low');
    expect(minimalPatch.models.llm.reasoningEffort).not.toBe('none');
    expect(second.querySelector('[data-model-effort-clamp="true"]')?.textContent).toBe(
      '所选模型不支持「极低」，已调整为「低」',
    );
  });

  it('keeps the agent_recommended source when re-picking the same model clamps its tier', () => {
    const onApplyDirect = vi.fn();
    const container = openSection(pinned('m-opus45', 'max', 'agent_recommended'), {
      onApplyDirect,
    });

    pickModel(container, 'm-opus45');

    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: {
            models: {
              llm: {
                modelId: 'm-opus45',
                source: 'agent_recommended',
                reasoningEffort: 'high',
              },
            },
          },
        },
      ],
      '指定本步模型',
    );
  });

  it('omits reasoningEffort when the clamped value is default', () => {
    const onApplyDirect = vi.fn();
    const container = openSection(pinned('m-gpt56', 'high'), { onApplyDirect });

    pickModel(container, 'm-4o');

    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: { models: { llm: { modelId: 'm-4o', source: 'user_selected' } } },
        },
      ],
      '指定本步模型',
    );
    expect(container.querySelector('[data-model-effort-select="true"]')).toBeNull();
  });
});

function legacyPinned(modelId: string, rawEffort: string): StepNode {
  return stepNode({
    models: {
      llm: {
        modelId,
        source: 'user_selected',
        reasoningEffort: rawEffort as ReasoningEffort,
      },
    },
  });
}

describe('StepModelSection · legacy off normalization', () => {
  it('displays 关闭 with no clamp notice on a closable model', () => {
    const container = openSection(legacyPinned('m-opus45', 'off'));

    const select = effortSelect(container);
    expect(select.value).toBe('none');
    expect(select.querySelector('option[value="none"]')?.textContent?.trim()).toBe('关闭');
    expect(container.querySelector('[data-model-effort-clamp="true"]')).toBeNull();
    expect(container.textContent).not.toContain('undefined');
  });

  it('clamps legacy off to the lowest thinking tier with a Chinese notice on a non-disable model', () => {
    const container = openSection(legacyPinned('m-opus56', 'off'));

    expect(effortValue(container)).toBe('low');
    expect(container.querySelector('[data-model-effort-clamp="true"]')?.textContent).toBe(
      '该模型不支持完全关闭思考，已调整为「低」',
    );
    expect(container.textContent).not.toContain('undefined');
  });

  it('treats a legacy off binding as unchanged when 关闭 is clicked again', () => {
    const onApplyDirect = vi.fn();
    const container = openSection(legacyPinned('m-opus45', 'off'), { onApplyDirect });

    chooseEffort(container, 'none');
    expect(onApplyDirect).not.toHaveBeenCalled();

    chooseEffort(container, 'low');
    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: {
            models: {
              llm: { modelId: 'm-opus45', source: 'user_selected', reasoningEffort: 'low' },
            },
          },
        },
      ],
      '修改思考强度',
    );
  });

  it('normalizes legacy off arriving from an external graph update', () => {
    const onApplyDirect = vi.fn();
    let updateNode: (node: StepNode) => void = () => undefined;
    function Harness(): React.ReactElement {
      const [node, setNode] = React.useState<StepNode>(pinned('m-opus45', 'high'));
      updateNode = setNode;
      return <NodeDetailDrawer {...baseProps(node, { onApplyDirect })} />;
    }
    const container = mount(<Harness />);

    act(() => updateNode(legacyPinned('m-opus45', 'off')));
    expect(effortValue(container)).toBe('none');
    expect(container.querySelector('[data-model-effort-clamp="true"]')).toBeNull();
    expect(container.textContent).not.toContain('undefined');

    act(() => updateNode(legacyPinned('m-opus56', 'off')));
    expect(effortValue(container)).toBe('low');
    expect(container.querySelector('[data-model-effort-clamp="true"]')?.textContent).toBe(
      '该模型不支持完全关闭思考，已调整为「低」',
    );
    expect(container.textContent).not.toContain('undefined');
    expect(onApplyDirect).not.toHaveBeenCalled();
  });
});

describe('StepModelSection · external updates and default semantics', () => {
  it('shows the clamped tier and notice when an external update carries an unsupported tier', () => {
    const onApplyDirect = vi.fn();
    let updateNode: (node: StepNode) => void = () => undefined;
    function Harness(): React.ReactElement {
      const [node, setNode] = React.useState<StepNode>(pinned('m-opus45', 'high'));
      updateNode = setNode;
      return <NodeDetailDrawer {...baseProps(node, { onApplyDirect })} />;
    }
    const container = mount(<Harness />);

    act(() => updateNode(pinned('m-opus45', 'max')));
    expect(container.querySelector('[data-model-effort-clamp="true"]')?.textContent).toBe(
      '所选模型不支持「极限」，已调整为「高」',
    );
    expect(effortValue(container)).toBe('high');
    expect(onApplyDirect).not.toHaveBeenCalled();
  });

  it('writes no reasoningEffort field when 继承模型默认 is selected', () => {
    const onApplyDirect = vi.fn();
    const container = openSection(pinned('m-opus45', 'high'), { onApplyDirect });

    chooseEffort(container, 'default');

    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: { models: { llm: { modelId: 'm-opus45', source: 'user_selected' } } },
        },
      ],
      '继承模型默认思考强度',
    );
  });
});

describe('StepModelSection · disabled states', () => {
  it('disables the effort select when the section is read-only', () => {
    const container = openSection(pinned('m-gpt56'), { readOnly: true });

    expect(effortSelect(container).disabled).toBe(true);
  });

  it('inherits the disabled state from an enclosing disabled fieldset', () => {
    const container = mount(
      <fieldset disabled>
        <StepModelSection
          node={pinned('m-gpt56')}
          skill={skill()}
          catalog={catalog}
          error={null}
          skillListLoaded={true}
          readOnly={false}
          onReload={noop}
          onApply={noop}
        />
      </fieldset>,
    );

    const select = effortSelect(container);
    expect(select.tagName).toBe('SELECT');
    expect(select.disabled).toBe(false);
    // happy-dom does not implement <fieldset disabled> inheritance for :disabled, so assert
    // the native select sits inside the disabled fieldset — browsers block interaction there.
    expect(select.closest('fieldset[disabled]')).not.toBeNull();
  });
});
