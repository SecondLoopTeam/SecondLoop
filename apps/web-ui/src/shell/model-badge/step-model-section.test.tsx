// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  GraphIR,
  GraphMutation,
  ModelView,
  ProviderView,
  SkillSummary,
  StepNode,
} from '@secondloop/core';
import { applyMutations } from '@secondloop/core';
import { NodeDetailDrawer } from '../NodeDetailDrawer.js';
import type { NodeDetailDrawerProps } from '../NodeDetailDrawer.js';
import { buildModelCatalog } from './catalog.js';
import type { ModelCatalog } from './types.js';

/**
 * 使用模型 in the node drawer (Issue #63, T2-C), exercised through the real drawer.
 *
 * Every assertion is about the *write*: the section is only worth drawing if a pick produces
 * exactly the `updateStep` patch the contract expects, one batch per gesture, through the
 * direct (undoable) path rather than the agent's preview sheet.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

/**
 * The drawer reads a public skill's body over the network when the step has no variant yet.
 * Stubbed here so a mount never dials a real control plane; nothing in this file is about that
 * request.
 */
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

async function mount(element: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(element));
  roots.push(root);
  return container;
}

function click(element: Element | null): void {
  if (element === null) throw new Error('element not found');
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function query(container: HTMLElement, selector: string): HTMLElement | null {
  return container.querySelector(selector);
}

function provider(over: Partial<ProviderView> = {}): ProviderView {
  return {
    id: 'p1',
    name: 'Anthropic 官方',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    hasApiKey: true,
    enabled: true,
    sortOrder: 0,
    source: 'db',
    modelCounts: { llm: 2, image: 1, tts: 0, asr: 0, video: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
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
    defaults: { reasoningEffort: 'medium' },
    purposeNote: '擅长网页视觉理解与精细文案改写',
    visionState: 'true',
    enabled: true,
    sortOrder: 0,
    source: 'db',
    ...over,
  };
}

const catalog: ModelCatalog = buildModelCatalog(
  [
    model(),
    model({
      id: 'm2',
      providerId: 'p2',
      providerName: 'OneAPI 团队中转',
      modelKey: 'deepseek-r1',
      displayName: 'DeepSeek R1',
      capabilities: {
        vision: 'false',
        toolCall: true,
        reasoning: { supported: true, tiers: ['low', 'medium', 'high'] },
        contextWindow: 128_000,
        inputModalities: ['text'],
        outputModalities: ['text'],
      },
      purposeNote: '适合深度推理与结构化内容生成',
      visionState: 'false',
      sortOrder: 0,
    }),
    model({
      id: 'img1',
      modelKey: 'gpt-image-1',
      displayName: 'GPT-Image-1',
      kind: 'image',
      capabilities: {
        vision: 'unknown',
        toolCall: false,
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: ['image'],
      },
      purposeNote: undefined,
      visionState: 'unknown',
    }),
    // A second image model, so a manual pick can move off an agent-recommended one.
    model({
      id: 'img2',
      modelKey: 'gpt-image-2',
      displayName: 'GPT-Image-2',
      kind: 'image',
      capabilities: {
        vision: 'unknown',
        toolCall: false,
        reasoning: { supported: false, tiers: [] },
        inputModalities: ['text'],
        outputModalities: ['image'],
      },
      purposeNote: undefined,
      visionState: 'unknown',
      sortOrder: 1,
    }),
    // A legacy name the model library knows, for the 切换到模型库 action.
    model({ id: 'm4', modelKey: 'gpt-4.1', displayName: 'GPT-4.1', providerName: 'OpenAI 兼容' }),
  ],
  [provider(), provider({ id: 'p2', name: 'OneAPI 团队中转', sortOrder: 1 })],
  { llmModelId: 'm1', imageModelId: 'img1' },
);

function browserSkill(over: Partial<SkillSummary> = {}): SkillSummary {
  return {
    uri: 'skill://browser-agent',
    name: 'browser-agent',
    description: '浏览器智能体：抓取网页并理解截图',
    role: 'business',
    allowedTools: ['browser_goto', 'browser_screenshot', 'generate_image'],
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
    label: '生成图文并配封面图',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'browser-agent', skillVersion: '1' },
    inputs: [],
    outputs: [],
    config: {},
    ...over,
  } as StepNode;
}

const transformStep = (): StepNode =>
  stepNode({
    id: 'step-2',
    label: '合规校对',
    kind: 'light',
    executionTier: 'fast',
    skillRef: undefined,
    lightSpec: { mode: 'builtin_transform', transformOp: 'format_transform' },
  });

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
    skills: [browserSkill()],
    skillOptions: [],
    skillAvailability: { loaded: true, knownSkillIds: new Set(['browser-agent', 'xhs']) },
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

async function openSection(
  node: StepNode,
  over: Partial<NodeDetailDrawerProps> = {},
): Promise<HTMLDivElement> {
  return mount(<NodeDetailDrawer {...baseProps(node, over)} />);
}

function pickModel(container: HTMLElement, slot: 'llm' | 'image', modelId: string): void {
  click(query(container, `[data-model-select="${slot}"]`));
  click(query(container, `[data-model-option="${modelId}"]`));
}

function chooseEffort(container: HTMLElement, effort: string): void {
  const select = query(container, '[data-model-effort-select="true"]') as HTMLSelectElement | null;
  if (select === null) throw new Error('effort select not found');
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    if (setter === undefined) select.value = effort;
    else setter.call(select, effort);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('使用模型 · language slot', () => {
  it('writes an explicit `user_selected` binding for a picked model', async () => {
    const onApplyDirect = vi.fn();
    const onPropose = vi.fn();
    const container = await openSection(stepNode(), { onApplyDirect, onPropose });

    expect(query(container, '[data-step-models="true"]')).not.toBeNull();
    expect(query(container, '[data-model-source-badge="default"]')?.textContent).toBe('跟随默认');

    pickModel(container, 'llm', 'm1');

    // One gesture, one batch: that is one entry on the server's undo stack.
    expect(onApplyDirect).toHaveBeenCalledTimes(1);
    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: { models: { llm: { modelId: 'm1', source: 'user_selected' } } },
        },
      ],
      '指定本步模型',
    );
    expect(onPropose).not.toHaveBeenCalled();
  });

  it('offers 跟随默认 first, grouped by channel with capability chips', async () => {
    const container = await openSection(stepNode());
    click(query(container, '[data-model-select="llm"]'));

    const panel = query(container, '[data-model-select-panel="llm"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain('跟随默认（Claude Sonnet 4.5）');
    expect(panel?.textContent).toContain('Anthropic 官方');
    expect(panel?.textContent).toContain('OneAPI 团队中转');
    // Capability hints: modality, context, truncated purpose note.
    expect(panel?.textContent).toContain('多模态');
    expect(panel?.textContent).toContain('200K');
    expect(panel?.textContent).toContain('128K');
    expect(panel?.textContent).toContain('擅长网页视觉理解与精细文案改写');
    // A disabled model is not an option the runtime would accept.
    expect(query(container, '[data-model-option="img1"]')).toBeNull();
  });

  it('restores the default with `models: null`', async () => {
    const onApplyDirect = vi.fn();
    const pinned = stepNode({ models: { llm: { modelId: 'm1', source: 'user_selected' } } });
    const container = await openSection(pinned, { onApplyDirect });

    expect(query(container, '[data-model-source-badge="user_selected"]')?.textContent).toBe(
      '手动指定',
    );
    click(query(container, '[data-model-reset="true"]'));

    expect(onApplyDirect).toHaveBeenCalledWith(
      [{ kind: 'updateStep', nodeId: 'step-1', patch: { models: null } }],
      '恢复默认模型',
    );
  });

  it('writes the single-step thinking tier into the llm slot', async () => {
    const onApplyDirect = vi.fn();
    const pinned = stepNode({ models: { llm: { modelId: 'm1', source: 'user_selected' } } });
    const container = await openSection(pinned, { onApplyDirect });

    chooseEffort(container, 'medium');

    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: {
            models: { llm: { modelId: 'm1', source: 'user_selected', reasoningEffort: 'medium' } },
          },
        },
      ],
      '修改思考强度',
    );
  });

  it('keeps an agent-recommended model labelled as such when only the tier changes', async () => {
    const onApplyDirect = vi.fn();
    const recommended = stepNode({
      models: { llm: { modelId: 'm1', source: 'agent_recommended' } },
    });
    const container = await openSection(recommended, { onApplyDirect });

    expect(query(container, '[data-model-source-badge="agent_recommended"]')?.textContent).toBe(
      '主 Agent 推荐',
    );
    chooseEffort(container, 'low');

    const patch = onApplyDirect.mock.calls[0]?.[0]?.[0]?.patch;
    expect(patch).toEqual({
      models: { llm: { modelId: 'm1', source: 'agent_recommended', reasoningEffort: 'low' } },
    });
  });
});

describe('使用模型 · image slot', () => {
  it('appears only for a step whose skill is granted `generate_image`', async () => {
    const withImage = await openSection(stepNode(), {
      skills: [browserSkill({ allowedTools: ['browser_goto', 'browser_screenshot'] })],
    });
    expect(query(withImage, '[data-model-slot="image"]')).toBeNull();

    const container = await openSection(stepNode());
    expect(query(container, '[data-model-slot="image"]')).not.toBeNull();
    expect(query(container, '[data-model-slot="image"]')?.textContent).toContain('跟随默认生图模型');
  });

  it('writes the image slot without touching the language one', async () => {
    const onApplyDirect = vi.fn();
    const container = await openSection(stepNode(), { onApplyDirect });

    pickModel(container, 'image', 'img1');

    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: { models: { image: { modelId: 'img1', source: 'user_selected' } } },
        },
      ],
      '指定本步生图模型',
    );
  });
});

describe('使用模型 · builtin transform', () => {
  it('renders no model block at all for a deterministic transform', async () => {
    const container = await openSection(transformStep());
    expect(query(container, '[data-step-models="true"]')).toBeNull();
    expect(container.textContent).not.toContain('使用模型');
    // The rest of the step's settings still render.
    expect(container.textContent).toContain('变换类型');
  });
});

describe('使用模型 · need-vision hint', () => {
  it('shows the amber hint when the effective model cannot see images', async () => {
    const onApplyDirect = vi.fn();
    const pinned = stepNode({ models: { llm: { modelId: 'm2', source: 'user_selected' } } });
    const container = await openSection(pinned, { onApplyDirect });

    const hint = query(container, '[data-vision-warning="true"]');
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toContain(
      '该步骤依赖页面截图，所选模型不支持多模态看图，可能影响执行准确度',
    );
  });

  it('warns on the default model too, and never blocks the save', async () => {
    const onApplyDirect = vi.fn();
    const container = await openSection(stepNode(), {
      onApplyDirect,
      modelCatalog: buildModelCatalog(
        [model({ id: 'm2', modelKey: 'deepseek-r1', displayName: 'DeepSeek R1', visionState: 'false' })],
        [provider()],
        { llmModelId: 'm2' },
      ),
    });

    expect(query(container, '[data-vision-warning="true"]')).not.toBeNull();
    // The hint is advice: picking a model still writes normally.
    pickModel(container, 'llm', 'm2');
    expect(onApplyDirect).toHaveBeenCalledTimes(1);
  });

  it('stays quiet for a text-only step or a model that can see', async () => {
    const textStep = stepNode({
      skillRef: { skillId: 'xhs', skillVersion: '1' },
      models: { llm: { modelId: 'm2', source: 'user_selected' } },
    });
    const quiet = await openSection(textStep, {
      skills: [browserSkill({ name: 'xhs', allowedTools: ['browser_extract'] })],
    });
    expect(query(quiet, '[data-vision-warning="true"]')).toBeNull();

    const seeing = await openSection(
      stepNode({ models: { llm: { modelId: 'm1', source: 'user_selected' } } }),
    );
    expect(query(seeing, '[data-vision-warning="true"]')).toBeNull();
  });
});

describe('使用模型 · legacy config.model', () => {
  it('names the old model and switches it into the library in one patch', async () => {
    const onApplyDirect = vi.fn();
    const legacy = stepNode({
      executionTier: 'fast',
      config: { model: 'gpt-4.1', tone: '温柔' },
    });
    const container = await openSection(legacy, { onApplyDirect });

    expect(container.textContent).toContain('旧模型名（已匹配渠道模型）：gpt-4.1');
    click(query(container, '[data-switch-to-model-library="true"]'));

    // `config.model` is dropped in the same batch, so no legacy shadow survives the switch.
    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: {
            config: { tone: '温柔' },
            models: { llm: { modelId: 'm4', source: 'user_selected' } },
          },
        },
      ],
      '切换到模型库',
    );
  });

  it('says 未纳入渠道管理 for a name the library does not know', async () => {
    const legacy = stepNode({ executionTier: 'fast', config: { model: 'some-dead-model' } });
    const container = await openSection(legacy);
    expect(container.textContent).toContain('旧模型名（未纳入渠道管理）：some-dead-model');
  });
});

/**
 * R1 P1-1: the legacy `config.model` is a second, invisible pin. Every model write must clear
 * it in the same batch, or `resolveStepModels` keeps honouring the old wire name — 「跟随默认」
 * would resolve to the legacy model instead of the workspace default.
 */
describe('使用模型 · legacy shadow removal', () => {
  const legacyStep = (): StepNode =>
    stepNode({ executionTier: 'fast', config: { model: 'gpt-4.1', tone: '温柔' } });

  it('drops config.model in the same batch when the operator follows the default', async () => {
    const onApplyDirect = vi.fn();
    const container = await openSection(legacyStep(), { onApplyDirect });

    click(query(container, '[data-model-select="llm"]'));
    click(query(container, '[data-model-option=""]'));

    // `config` is a copy minus `model`: the other parameters travel untouched, and the old
    // wire name cannot outlive the slot it shadows.
    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: { config: { tone: '温柔' }, models: { llm: { source: 'default' } } },
        },
      ],
      '恢复默认模型',
    );
  });

  it('drops config.model when only the thinking tier changes', async () => {
    const onApplyDirect = vi.fn();
    const container = await openSection(legacyStep(), { onApplyDirect });

    chooseEffort(container, 'low');

    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: {
            config: { tone: '温柔' },
            models: { llm: { source: 'default', reasoningEffort: 'low' } },
          },
        },
      ],
      '修改思考强度',
    );
  });

  it('offers 恢复默认 on a legacy-only step and clears both the shadow and the slots', async () => {
    const onApplyDirect = vi.fn();
    const container = await openSection(legacyStep(), { onApplyDirect });

    click(query(container, '[data-model-reset="true"]'));

    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: { config: { tone: '温柔' }, models: null },
        },
      ],
      '恢复默认模型',
    );
  });

  it('leaves a step with no legacy pin alone beyond the slot patch', async () => {
    const onApplyDirect = vi.fn();
    const container = await openSection(stepNode(), { onApplyDirect });

    pickModel(container, 'llm', 'm1');

    // No `config` key at all: a whole-object config write from a possibly stale copy would be a
    // needless risk for a step that has nothing to clean up.
    const patch = onApplyDirect.mock.calls[0]?.[0]?.[0]?.patch;
    expect(patch).toEqual({ models: { llm: { modelId: 'm1', source: 'user_selected' } } });
  });
});

describe('使用模型 · catalogue failure', () => {
  it('keeps both slots visible when the model list fails, and retries on demand', async () => {
    const onReloadModelCatalog = vi.fn();
    const container = await openSection(stepNode(), {
      modelCatalog: null,
      modelCatalogError: '模型清单加载失败',
      onReloadModelCatalog,
    });

    // The section does not collapse: the language slot stays, with a placeholder picker.
    expect(query(container, '[data-step-models="true"]')).not.toBeNull();
    expect(query(container, '[data-model-slot="llm"]')).not.toBeNull();
    const llmPlaceholder = query(container, '[data-model-placeholder="llm"]');
    expect(llmPlaceholder?.textContent).toContain('模型清单加载失败，可重试');
    expect(query(container, '[data-model-select="llm"]')).toBeNull();

    // The image slot stays too (this step is granted the image tool) but its picker degrades.
    expect(query(container, '[data-model-placeholder="image"]')?.textContent).toContain(
      '模型清单加载失败，可重试',
    );
    expect(query(container, '[data-model-select="image"]')).toBeNull();

    // The step's own thinking override needs no catalogue, so it stays usable.
    const effort = query(container, '[data-model-effort-select="true"]') as HTMLSelectElement | null;
    expect(effort?.disabled).toBe(false);

    // The rest of the drawer keeps working: the instruction editor is still there.
    expect(query(container, '[data-skill-markdown-editor="true"]')).not.toBeNull();

    const retries = container.querySelectorAll('[data-model-reload="true"]');
    expect(retries.length).toBeGreaterThan(0);
    click(retries[0] ?? null);
    expect(onReloadModelCatalog).toHaveBeenCalledTimes(1);
  });

  it('says it is loading until the first read answers, without a retry to press', async () => {
    const container = await openSection(stepNode(), { modelCatalog: null });
    expect(query(container, '[data-model-placeholder="llm"]')?.textContent).toContain(
      '模型清单加载中…',
    );
    expect(query(container, '[data-model-placeholder="image"]')?.textContent).toContain(
      '模型清单加载中…',
    );
    expect(container.querySelector('[data-model-reload="true"]')).toBeNull();
  });

  it('keeps the image slot in a loading state until the skill list has loaded', async () => {
    const container = await openSection(stepNode(), {
      skills: [],
      skillAvailability: { loaded: false, knownSkillIds: new Set<string>() },
    });

    // "not read yet" must not be drawn as "this step generates no image".
    const imageSlot = query(container, '[data-model-slot="image"]');
    expect(imageSlot).not.toBeNull();
    expect(query(container, '[data-model-placeholder="image"]')?.textContent).toContain(
      '技能信息加载中…',
    );
    expect(query(container, '[data-model-select="image"]')).toBeNull();

    // Once the list is loaded and the skill does not grant the tool, the slot goes away.
    const loaded = await openSection(stepNode(), {
      skills: [browserSkill({ allowedTools: ['browser_goto'] })],
      skillAvailability: { loaded: true, knownSkillIds: new Set(['browser-agent']) },
    });
    expect(query(loaded, '[data-model-slot="image"]')).toBeNull();
  });
});

describe('使用模型 · stale-overwrite protection', () => {
  function harness(initial: StepNode, onApplyDirect: () => void) {
    let update: (node: StepNode) => void = () => undefined;
    function Harness(): React.ReactElement {
      const [current, setCurrent] = React.useState<StepNode>(initial);
      update = setCurrent;
      return <NodeDetailDrawer {...baseProps(current, { onApplyDirect })} />;
    }
    return { Harness, applyExternal: (node: StepNode) => update(node) };
  }

  it('follows an external binding change while the operator has not touched the slot', async () => {
    const { Harness, applyExternal } = harness(stepNode(), vi.fn());
    const container = await mount(<Harness />);

    expect(query(container, '[data-model-select="llm"]')?.textContent).toContain('跟随默认');

    // Undo / the agent / another surface pins a model while the drawer stays open.
    act(() => applyExternal(stepNode({ models: { llm: { modelId: 'm2', source: 'agent_recommended' } } })));

    expect(query(container, '[data-model-select="llm"]')?.textContent).toContain('DeepSeek R1');
    expect(query(container, '[data-model-source-badge="agent_recommended"]')?.textContent).toBe(
      '主 Agent 推荐',
    );
  });

  it('does not wipe a just-made choice when a props refresh still carries the old binding', async () => {
    const { Harness, applyExternal } = harness(stepNode(), vi.fn());
    const container = await mount(<Harness />);

    pickModel(container, 'llm', 'm1');
    expect(query(container, '[data-model-select="llm"]')?.textContent).toContain('Claude Sonnet 4.5');

    // A re-render from an unrelated prop change (a run poll, a pin click) must not revert it.
    act(() => applyExternal(stepNode()));
    expect(query(container, '[data-model-select="llm"]')?.textContent).toContain('Claude Sonnet 4.5');

    // A real external change (the write landing, or an undo) still wins.
    act(() => applyExternal(stepNode({ models: { llm: { modelId: 'm2', source: 'user_selected' } } })));
    expect(query(container, '[data-model-select="llm"]')?.textContent).toContain('DeepSeek R1');
  });
});
/**
 * R2 P0: a step whose jsonb `config` is missing (or null) white-screened the whole drawer —
 * the legacy-key check called `hasOwnProperty` on `undefined`. Rendering must treat that as
 * "no config", and every write path must stay free of a `config` key it has nothing to send.
 */
describe('使用模型 · missing config (R2 P0)', () => {
  const withoutConfig = (): StepNode => {
    const node = { ...stepNode() } as Record<string, unknown>;
    delete node['config'];
    return node as unknown as StepNode;
  };

  it('renders the section and writes a pick when node.config is missing', async () => {
    const onApplyDirect = vi.fn();
    const container = await openSection(withoutConfig(), { onApplyDirect });

    expect(query(container, '[data-step-models="true"]')).not.toBeNull();
    expect(query(container, '[data-legacy-model="true"]')).toBeNull();

    pickModel(container, 'llm', 'm1');
    expect(onApplyDirect).toHaveBeenCalledWith(
      [
        {
          kind: 'updateStep',
          nodeId: 'step-1',
          patch: { models: { llm: { modelId: 'm1', source: 'user_selected' } } },
        },
      ],
      '指定本步模型',
    );
    // No `config` key is invented for a step that has none.
    expect(onApplyDirect.mock.calls[0]?.[0]?.[0]?.patch).not.toHaveProperty('config');
  });

  it('restores the default without reading a missing config', async () => {
    const onApplyDirect = vi.fn();
    const pinned = {
      ...withoutConfig(),
      models: { llm: { modelId: 'm1', source: 'user_selected' } },
    } as StepNode;
    const container = await openSection(pinned, { onApplyDirect });

    click(query(container, '[data-model-reset="true"]'));
    expect(onApplyDirect).toHaveBeenCalledWith(
      [{ kind: 'updateStep', nodeId: 'step-1', patch: { models: null } }],
      '恢复默认模型',
    );
  });

  it('renders a light inline-prompt step whose config is missing (fixture s-1 shape)', async () => {
    const onApplyDirect = vi.fn();
    const light: StepNode = {
      ...stepNode(),
      kind: 'light',
      executionTier: 'fast',
      skillRef: undefined,
      lightSpec: { mode: 'inline_prompt', prompt: '总结上游内容' },
      models: { llm: { modelId: 'm1', source: 'user_selected' } },
    } as StepNode;
    delete (light as unknown as Record<string, unknown>)['config'];

    const container = await openSection(light, { onApplyDirect });
    expect(query(container, '[data-step-models="true"]')).not.toBeNull();
    click(query(container, '[data-model-reset="true"]'));
    expect(onApplyDirect).toHaveBeenCalledWith(
      [{ kind: 'updateStep', nodeId: 'step-1', patch: { models: null } }],
      '恢复默认模型',
    );
  });

  it('switches models and writes image bindings when config is null', async () => {
    const onApplyDirect = vi.fn();
    const nullConfig = {
      ...stepNode(),
      config: null,
      models: { llm: { modelId: 'm1', source: 'user_selected' } },
    } as unknown as StepNode;
    const container = await openSection(nullConfig, { onApplyDirect });

    pickModel(container, 'llm', 'm2');
    pickModel(container, 'image', 'img1');

    expect(onApplyDirect.mock.calls[0]?.[0]?.[0]?.patch).toEqual({
      models: { llm: { modelId: 'm2', source: 'user_selected' } },
    });
    expect(onApplyDirect.mock.calls[1]?.[0]?.[0]?.patch).toEqual({
      models: { image: { modelId: 'img1', source: 'user_selected' } },
    });
  });
});

/**
 * 3A: the image slot follows the grants that actually apply to the step — the variant's own
 * SKILL.md frontmatter when it declares `allowedTools`, else the base skill's list.
 */
describe('使用模型 · variant allowedTools (3A)', () => {
  const variantNode = (markdown: string): StepNode =>
    stepNode({
      skillRef: {
        skillId: 'browser-agent',
        skillVersion: '1',
        variant: {
          baseSkillId: 'browser-agent',
          baseSkillVersion: '1',
          variantId: 'v1',
          skillMarkdown: markdown,
          inputs: [],
          outputs: [],
        },
      },
    });

  it('shows no image slot for a plain browser-agent step', async () => {
    const plain = await openSection(stepNode(), {
      skills: [browserSkill({ allowedTools: ['browser_goto', 'browser_screenshot'] })],
    });
    expect(query(plain, '[data-model-slot="image"]')).toBeNull();
  });

  it('shows the image slot when the variant declares generate_image (fixture s-3)', async () => {
    const base = browserSkill({ allowedTools: ['browser_goto', 'browser_screenshot'] });
    const container = await openSection(
      variantNode(
        [
          '---',
          'name: browser-agent',
          'allowedTools:',
          '  - browser_goto',
          '  - browser_screenshot',
          '  - generate_image',
          '---',
          '# 定制版浏览器智能体',
        ].join('\n'),
      ),
      { skills: [base] },
    );

    expect(query(container, '[data-model-slot="image"]')).not.toBeNull();
    expect(query(container, '[data-model-select="image"]')).not.toBeNull();
  });

  it('reads a flow-sequence declaration too', async () => {
    const base = browserSkill({ allowedTools: ['browser_goto'] });
    const container = await openSection(
      variantNode('---\nallowedTools: [browser_goto, generate_image]\n---\nbody'),
      { skills: [base] },
    );
    expect(query(container, '[data-model-slot="image"]')).not.toBeNull();
  });

  it('hides the slot when the variant drops generate_image from the base list', async () => {
    const base = browserSkill({ allowedTools: ['browser_goto', 'generate_image'] });
    const container = await openSection(
      variantNode('---\nallowedTools: [browser_goto]\n---\nbody'),
      { skills: [base] },
    );
    expect(query(container, '[data-model-slot="image"]')).toBeNull();
  });

  it('falls back to the base skill when the variant declares no allowedTools', async () => {
    const base = browserSkill({ allowedTools: ['browser_goto'] });
    const container = await openSection(
      variantNode('---\nname: browser-agent\ndescription: 只改了文案\n---\nbody'),
      { skills: [base] },
    );
    expect(query(container, '[data-model-slot="image"]')).toBeNull();
  });

  it('falls back to the base skill when the variant frontmatter cannot be parsed', async () => {
    const base = browserSkill({ allowedTools: ['browser_goto', 'generate_image'] });
    const container = await openSection(
      variantNode('---\nallowedTools: generate_image\n---\nbody'),
      { skills: [base] },
    );
    expect(query(container, '[data-model-slot="image"]')).not.toBeNull();
  });
});

/**
 * R2 P1: the image slot's source badge must report `models.image.source`, not a guess from the
 * local draft. An agent-recommended image model reads 主 Agent 推荐 until the operator picks,
 * and only a real pick writes `user_selected`.
 */
describe('使用模型 · image slot source badge (R2 P1)', () => {
  function Harness(props: { initial: StepNode; batches: GraphMutation[][] }): React.ReactElement {
    const [node, setNode] = React.useState(props.initial);
    const apply = (mutations: GraphMutation[]): void => {
      props.batches.push(mutations);
      const applied = applyMutations(graphOf(node), mutations, {
        origin: 'user',
        validate: false,
      }).graph;
      const next = applied.nodes.find((candidate) => candidate.id === node.id) as StepNode;
      setNode(next);
    };
    return <NodeDetailDrawer {...baseProps(node, { onApplyDirect: apply })} />;
  }

  const agentPicked = (): StepNode =>
    stepNode({ models: { image: { modelId: 'img1', source: 'agent_recommended' } } });

  const imageBadge = (container: HTMLElement): HTMLElement | null =>
    query(container, '[data-model-slot="image"] [data-model-source-badge]');

  it('renders 主 Agent 推荐 for an agent-recommended image model', async () => {
    const container = await mount(<Harness initial={agentPicked()} batches={[]} />);

    const badge = imageBadge(container);
    expect(badge?.getAttribute('data-model-source-badge')).toBe('agent_recommended');
    expect(badge?.textContent).toBe('主 Agent 推荐');
    // The header states the step's own origin too — the same recommendation.
    expect(query(container, '[data-step-models="true"] > div [data-model-source-badge]')?.textContent).toBe(
      '主 Agent 推荐',
    );
  });

  it('turns 手动指定 only after a manual pick, with the explicit payload', async () => {
    const batches: GraphMutation[][] = [];
    const container = await mount(<Harness initial={agentPicked()} batches={batches} />);

    pickModel(container, 'image', 'img2');

    expect(batches[0]).toEqual([
      {
        kind: 'updateStep',
        nodeId: 'step-1',
        patch: { models: { image: { modelId: 'img2', source: 'user_selected' } } },
      },
    ]);
    const badge = imageBadge(container);
    expect(badge?.getAttribute('data-model-source-badge')).toBe('user_selected');
    expect(badge?.textContent).toBe('手动指定');
  });

  it('returns to 跟随默认 when the operator picks 跟随默认 for the image slot', async () => {
    const batches: GraphMutation[][] = [];
    const container = await mount(<Harness initial={agentPicked()} batches={batches} />);

    click(query(container, '[data-model-select="image"]'));
    click(query(container, '[data-model-option=""]'));

    expect(batches[0]).toEqual([
      {
        kind: 'updateStep',
        nodeId: 'step-1',
        patch: { models: { image: { source: 'default' } } },
      },
    ]);
    const badge = imageBadge(container);
    expect(badge?.getAttribute('data-model-source-badge')).toBe('default');
    expect(badge?.textContent).toBe('跟随默认');
  });

  it('returns to 跟随默认 when 恢复默认 clears the slots', async () => {
    const batches: GraphMutation[][] = [];
    const container = await mount(<Harness initial={agentPicked()} batches={batches} />);

    click(query(container, '[data-model-reset="true"]'));

    expect(batches[0]).toEqual([
      { kind: 'updateStep', nodeId: 'step-1', patch: { models: null } },
    ]);
    expect(imageBadge(container)?.getAttribute('data-model-source-badge')).toBe('default');
    expect(query(container, '[data-model-select="image"]')?.textContent).toContain(
      '跟随默认生图模型（GPT-Image-1）',
    );
  });
});
