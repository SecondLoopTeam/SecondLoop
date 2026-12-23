import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  DataTypeSpec,
  GraphIR,
  GraphNode,
  ModelCapabilities,
  ModelReadiness,
  PortSpec,
  ReasoningEffort,
  RunModelCatalog,
  RunModelCatalogEntry,
  RunModelSnapshotV1,
  StartRunModelOverrides,
  StepModelSnapshot,
  StepNode,
  WorkflowExportModelRequirement,
  WorkflowExportV2,
} from '../index.js';
import {
  applyModelOverridesToSteps,
  buildModelSnapshotV1,
  evaluateModelPreflight,
  evaluatePreflight,
  modelCapabilitiesFingerprint,
  resolveRunModels,
} from '../index.js';

/**
 * Issue #64 (Ticket 3) model lifecycle pure logic:
 * resolution + readiness, preflight blocks/alternatives/vision hints, one-run overrides and
 * the credential-free frozen snapshot.
 */

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };
const IMG: DataTypeSpec = { media: 'image', cardinality: 'single' };

function caps(overrides: Partial<ModelCapabilities> = {}): ModelCapabilities {
  return {
    vision: 'unknown',
    toolCall: true,
    reasoning: { supported: false, tiers: [] },
    inputModalities: ['text'],
    outputModalities: ['text'],
    ...overrides,
  };
}

function catalogEntry(
  overrides: Partial<RunModelCatalogEntry> & Pick<RunModelCatalogEntry, 'modelId' | 'modelKey'>,
): RunModelCatalogEntry {
  return {
    displayName: overrides.modelKey,
    kind: 'llm',
    providerId: 'p-main',
    providerName: '主渠道',
    protocol: 'openai',
    enabled: true,
    providerEnabled: true,
    capabilities: caps(),
    visionState: 'unknown',
    ...overrides,
  };
}

const GOOD_LLM = catalogEntry({
  modelId: 'm-sonnet',
  modelKey: 'claude-sonnet',
  displayName: 'Sonnet',
  visionState: 'true',
  capabilities: caps({ vision: 'true' }),
});
const DEFAULT_LLM = catalogEntry({
  modelId: 'm-default',
  modelKey: 'gpt-4.1',
  displayName: 'GPT-4.1',
  defaults: { reasoningEffort: 'low', temperature: 0.7 },
});
const MINI_LLM = catalogEntry({
  modelId: 'm-mini',
  modelKey: 'gpt-4o-mini',
  displayName: 'GPT-4o mini',
});
const VISIONLESS_LLM = catalogEntry({
  modelId: 'm-text-only',
  modelKey: 'deepseek-v3',
  displayName: 'DeepSeek V3',
  visionState: 'false',
  capabilities: caps({ vision: 'false' }),
});
const DISABLED_LLM = catalogEntry({
  modelId: 'm-dead',
  modelKey: 'gpt-4-old',
  displayName: '旧模型',
  enabled: false,
});
const PROVIDER_DISABLED_LLM = catalogEntry({
  modelId: 'm-off-channel',
  modelKey: 'off-channel',
  displayName: '停用渠道模型',
  providerEnabled: false,
});
const NO_KEY_LLM = catalogEntry({
  modelId: 'm-nokey',
  modelKey: 'nokey-model',
  displayName: '缺凭据模型',
});
const IMAGE_GOOD = catalogEntry({
  modelId: 'm-image',
  modelKey: 'gemini-image',
  displayName: 'Gemini Image',
  kind: 'image',
  capabilities: caps({ inputModalities: ['text'], outputModalities: ['image'] }),
});
const IMAGE_OTHER = catalogEntry({
  modelId: 'm-image-2',
  modelKey: 'flux-1',
  displayName: 'FLUX 1',
  kind: 'image',
  providerId: 'p-img',
  providerName: '生图渠道',
  capabilities: caps({ outputModalities: ['image'] }),
});
const IMAGE_DISABLED = catalogEntry({
  modelId: 'm-image-dead',
  modelKey: 'old-image',
  displayName: '旧生图模型',
  kind: 'image',
  enabled: false,
  capabilities: caps({ outputModalities: ['image'] }),
});

const CATALOG: RunModelCatalog = {
  models: [
    GOOD_LLM,
    DEFAULT_LLM,
    MINI_LLM,
    VISIONLESS_LLM,
    DISABLED_LLM,
    PROVIDER_DISABLED_LLM,
    NO_KEY_LLM,
    IMAGE_GOOD,
    IMAGE_OTHER,
    IMAGE_DISABLED,
  ],
  defaults: { llm: 'm-default', image: 'm-image' },
};

/** Everything the catalogue can actually serve, except the deliberately broken entries. */
function readySet(extra: readonly ModelReadiness[] = []): ModelReadiness[] {
  const results: ModelReadiness[] = [
    { ref: 'm-sonnet', ok: true },
    { ref: 'm-default', ok: true },
    { ref: 'm-mini', ok: true },
    { ref: 'm-text-only', ok: true },
    { ref: 'm-dead', ok: false, reason: 'disabled' },
    { ref: 'm-off-channel', ok: false, reason: 'disabled' },
    { ref: 'm-nokey', ok: false, reason: 'no_key', message: '该渠道还没有配置 API Key。' },
    { ref: 'm-image', ok: true },
    { ref: 'm-image-2', ok: true },
    { ref: 'm-image-dead', ok: false, reason: 'disabled' },
    ...extra,
  ];
  return results;
}

function port(slot: string, media: DataTypeSpec = MD): PortSpec {
  return { slot, label: slot, required: true, dataType: media };
}

function artifact(id: string, label: string, dataType: DataTypeSpec = MD): ArtifactNode {
  return { id, nodeType: 'artifact', label, dataType };
}

function step(overrides: Partial<StepNode> & Pick<StepNode, 'id' | 'label'>): StepNode {
  return {
    nodeType: 'step',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'writer', skillVersion: '1.0.0' },
    inputs: [port('in')],
    outputs: [port('out')],
    config: {},
    budget: { maxTokens: 8192 },
    ...overrides,
  };
}

function lightStep(
  id: string,
  label: string,
  mode: 'inline_prompt' | 'builtin_transform',
): StepNode {
  return step({
    id,
    label,
    kind: 'light',
    executionTier: 'fast',
    skillRef: undefined,
    lightSpec: mode === 'inline_prompt' ? { mode, prompt: '写一段' } : { mode, transformOp: 'format_transform' },
  });
}

function graph(nodes: GraphNode[], edges: GraphIR['edges']): GraphIR {
  return { graphId: 'graph-model-preflight', version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

function stepGraph(node: StepNode, outputData: DataTypeSpec = MD): GraphIR {
  const entryId = `${node.id}-entry`;
  const outId = `${node.id}-out`;
  const inputSlot = node.inputs[0]?.slot ?? 'in';
  const outputSlot = node.outputs[0]?.slot ?? 'out';
  return graph(
    [artifact(entryId, '入口素材', node.inputs[0]?.dataType ?? MD), node, artifact(outId, '产物', outputData)],
    [
      {
        id: `${node.id}-e-in`,
        source: entryId,
        target: node.id,
        direction: 'artifact_to_step',
        slot: inputSlot,
        kind: 'data',
      },
      {
        id: `${node.id}-e-out`,
        source: node.id,
        target: outId,
        direction: 'step_to_artifact',
        slot: outputSlot,
        kind: 'data',
      },
    ],
  );
}

describe('resolveRunModels', () => {
  it('inherits the workspace default when the step follows it', () => {
    const result = resolveRunModels(stepGraph(step({ id: 's', label: '写作' })), CATALOG, readySet());
    const llm = result.byStepId['s']?.llm;

    expect(result.ok).toBe(true);
    expect(llm).toMatchObject({
      modelId: 'm-default',
      displayName: 'GPT-4.1',
      status: 'ready',
    });
  });

  it('reports missing when no default language model is configured', () => {
    const result = resolveRunModels(
      stepGraph(step({ id: 's', label: '写作' })),
      { models: CATALOG.models, defaults: {} },
      readySet(),
    );
    expect(result.ok).toBe(false);
    expect(result.byStepId['s']?.llm).toMatchObject({ status: 'missing' });
    expect(result.byStepId['s']?.llm?.reason).toContain('尚未设置默认语言模型');
  });

  it('resolves a step binding, an image binding and a legacy config.model pin', () => {
    const bound = step({
      id: 's-bound',
      label: '绑定步骤',
      models: {
        llm: { modelId: 'm-sonnet', source: 'user_selected', reasoningEffort: 'high', temperature: 0.3 },
        image: { modelId: 'm-image', source: 'agent_recommended' },
      },
    });
    const boundResult = resolveRunModels(stepGraph(bound, IMG), CATALOG, readySet());
    expect(boundResult.ok).toBe(true);
    expect(boundResult.byStepId['s-bound']?.llm).toMatchObject({
      modelId: 'm-sonnet',
      status: 'ready',
      reasoningEffort: 'high',
      temperature: 0.3,
      source: 'user_selected',
    });
    expect(boundResult.byStepId['s-bound']?.image).toMatchObject({
      modelId: 'm-image',
      status: 'ready',
    });

    const legacy = lightStep('s-legacy', '旧步骤', 'inline_prompt');
    legacy.config = { model: 'gpt-4o-mini' };
    const legacyResult = resolveRunModels(stepGraph(legacy), CATALOG, readySet());
    expect(legacyResult.ok).toBe(true);
    expect(legacyResult.byStepId['s-legacy']?.llm?.modelId).toBe('m-mini');
  });

  it('distinguishes missing, disabled, provider_disabled, provider_incomplete and kind_mismatch', () => {
    const byId = (modelId: string): StepNode =>
      step({
        id: `s-${modelId}`,
        label: modelId,
        models: { llm: { modelId, source: 'user_selected' } },
      });
    const result = resolveRunModels(
      stepGraph(byId('m-gone')),
      CATALOG,
      readySet(),
    );
    expect(result.byStepId['s-m-gone']?.llm).toMatchObject({ status: 'missing', modelId: 'm-gone' });

    const statuses: Array<[string, string]> = [
      ['m-dead', 'disabled'],
      ['m-off-channel', 'provider_disabled'],
      ['m-nokey', 'provider_incomplete'],
      ['m-image', 'kind_mismatch'],
    ];
    for (const [modelId, expected] of statuses) {
      const one = resolveRunModels(stepGraph(byId(modelId)), CATALOG, readySet());
      const llm = one.byStepId[`s-${modelId}`]?.llm;
      expect(llm?.status, modelId).toBe(expected);
      expect(llm?.reason.length, modelId).toBeGreaterThan(0);
    }
    const noKey = resolveRunModels(stepGraph(byId('m-nokey')), CATALOG, readySet())
      .byStepId['s-m-nokey']?.llm;
    expect(noKey?.reason).toContain('API Key');
  });

  it('applies preflight readiness from an equivalent map as well as the raw ready() array', () => {
    const node = step({
      id: 's',
      label: '写作',
      models: { llm: { modelId: 'm-nokey', source: 'user_selected' } },
    });
    const map = new Map(readySet().map((entry) => [entry.ref, entry]));
    const fromMap = resolveRunModels(stepGraph(node), CATALOG, map);
    const fromArray = resolveRunModels(stepGraph(node), CATALOG, readySet());
    expect(fromMap.byStepId['s']?.llm?.status).toBe('provider_incomplete');
    expect(fromArray.byStepId['s']?.llm?.status).toBe('provider_incomplete');
  });

  it('applies one-run overrides without mutating the draft graph', () => {
    const original = stepGraph(
      step({
        id: 's',
        label: '写作',
        models: { llm: { modelId: 'm-dead', source: 'user_selected' } },
      }),
    );
    const before = JSON.stringify(original);
    const overrides: StartRunModelOverrides = { s: { llmModelId: 'm-good' } };
    // m-good is a ready catalogue entry for this test only.
    const catalog = {
      ...CATALOG,
      models: [...CATALOG.models, catalogEntry({ modelId: 'm-good', modelKey: 'good-model', displayName: 'Good' })],
    };
    const result = resolveRunModels(original, catalog, readySet([{ ref: 'm-good', ok: true }]), overrides);

    expect(result.byStepId['s']?.llm).toMatchObject({ modelId: 'm-good', status: 'ready' });
    expect(JSON.stringify(original)).toBe(before);

    const patched = applyModelOverridesToSteps(original, overrides);
    expect(JSON.stringify(original)).toBe(before);
    const patchedNode = patched.nodes.find((candidate) => candidate.id === 's');
    expect(patchedNode?.nodeType === 'step' ? patchedNode.models?.llm?.modelId : undefined).toBe('m-good');
    // A step with no model binding also accepts a one-run override.
    const bare = stepGraph(step({ id: 's', label: '写作' }));
    const barePatched = resolveRunModels(bare, catalog, readySet([{ ref: 'm-good', ok: true }]), {
      s: { llmModelId: 'm-good' },
    });
    expect(barePatched.byStepId['s']?.llm?.modelId).toBe('m-good');
  });

  it('skips model slots for a deterministic builtin_transform step', () => {
    const transform = lightStep('s-transform', '整理', 'builtin_transform');
    const result = resolveRunModels(stepGraph(transform), CATALOG, []);
    expect(result.ok).toBe(true);
    expect(result.byStepId['s-transform']?.llm).toBeUndefined();
    expect(result.byStepId['s-transform']?.image).toBeUndefined();
  });
});

describe('evaluateModelPreflight', () => {
  it('blocks every non-ready slot with filtered same-kind alternatives', () => {
    const llmStep = step({
      id: 's-llm',
      label: '写作步骤',
      models: { llm: { modelId: 'm-dead', source: 'user_selected' } },
    });
    const imageStep = step({
      id: 's-image',
      label: '生图步骤',
      executionTier: 'fast',
      models: {
        llm: { modelId: 'm-sonnet', source: 'user_selected' },
        image: { modelId: 'm-image-dead', source: 'user_selected' },
      },
      outputs: [port('out', IMG)],
    });
    const g = graph(
      [
        artifact('a-entry', '入口'),
        llmStep,
        artifact('a-mid', '中间产物'),
        imageStep,
        artifact('a-final', '成品图', IMG),
      ],
      [
        { id: 'e1', source: 'a-entry', target: 's-llm', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
        { id: 'e2', source: 's-llm', target: 'a-mid', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
        { id: 'e3', source: 'a-mid', target: 's-image', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
        { id: 'e4', source: 's-image', target: 'a-final', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      ],
    );
    const report = evaluateModelPreflight({ graph: g, catalog: CATALOG, readySet: readySet() });

    expect(report.blocks).toHaveLength(2);
    expect(report.affectedSteps).toHaveLength(2);
    const llmBlock = report.blocks.find((block) => block.id === 'block:model:preflight:llm')!;
    expect(llmBlock).toMatchObject({
      severity: 'block',
      category: 'model',
      title: '步骤模型不可用',
      action: { kind: 'open-models' },
    });
    expect(llmBlock.affectedSteps).toHaveLength(1);
    const llmAffected = llmBlock.affectedSteps[0]!;
    expect(llmAffected).toMatchObject({
      stepId: 's-llm',
      stepLabel: '写作步骤',
      slot: 'llm',
      modelId: 'm-dead',
      status: 'disabled',
    });
    expect(llmAffected.alternatives.map((entry) => entry.modelId)).toEqual([
      'm-sonnet',
      'm-default',
      'm-mini',
      'm-text-only',
    ]);
    expect(llmAffected.alternatives.some((entry) => entry.kind !== 'llm')).toBe(false);
    expect(llmAffected.alternatives.some((entry) => entry.modelId === 'm-dead')).toBe(false);
    expect(llmBlock.alternatives.every((entry) => entry.kind === 'llm')).toBe(true);
    expect(llmBlock.message).toContain('写作步骤');

    const imageBlock = report.blocks.find((block) => block.id === 'block:model:preflight:image')!;
    const imageAffected = imageBlock.affectedSteps[0]!;
    expect(imageAffected).toMatchObject({
      stepId: 's-image',
      stepLabel: '生图步骤',
      slot: 'image',
      modelId: 'm-image-dead',
      status: 'disabled',
    });
    expect(imageAffected.alternatives.map((entry) => entry.modelId)).toEqual([
      'm-image',
      'm-image-2',
    ]);
    expect(imageBlock.alternatives.every((entry) => entry.kind === 'image')).toBe(true);
    expect(imageBlock.message).toContain('生图步骤');
  });

  it('does not report a block once a one-run override makes every slot ready', () => {
    const node = step({
      id: 's',
      label: '写作',
      models: { llm: { modelId: 'm-dead', source: 'user_selected' } },
    });
    const report = evaluateModelPreflight({
      graph: stepGraph(node),
      catalog: CATALOG,
      readySet: readySet(),
      modelOverrides: { s: { llmModelId: 'm-sonnet' } },
    });
    expect(report.blocks).toEqual([]);
    expect(report.resolved.ok).toBe(true);
  });

  it('gives a non-blocking vision suggestion when an image-reading step uses a text-only model', () => {
    const node = step({
      id: 's-vision',
      label: '看图写作',
      inputs: [port('image', IMG)],
      models: { llm: { modelId: 'm-text-only', source: 'user_selected' } },
    });
    const report = evaluateModelPreflight({
      graph: stepGraph(node),
      catalog: CATALOG,
      readySet: readySet(),
    });
    expect(report.blocks).toEqual([]);
    expect(report.resolved.byStepId['s-vision']?.visionSuggest).toBe(true);
    expect(report.suggestions).toHaveLength(1);
    expect(report.suggestions[0]).toMatchObject({
      id: 'suggest:model:vision:s-vision',
      severity: 'suggest',
      category: 'model',
      title: '模型可能不支持看图',
      stepId: 's-vision',
      stepLabel: '看图写作',
      modelId: 'm-text-only',
      displayName: 'DeepSeek V3',
    });
    expect(report.suggestions[0]?.message).toContain('看图写作');
  });

  it('derives a vision suggestion from a skill-derived visionStepIds entry without an image input port', () => {
    // Review P2-1: the suggestion must come from `catalog.visionStepIds`, not from a step whose
    // inputs happen to carry an image port — that is the skill-derived path the run gate uses.
    const node = step({
      id: 's-x',
      label: '技能步骤',
      models: { llm: { modelId: 'm-text-only', source: 'user_selected' } },
    });
    const report = evaluateModelPreflight({
      graph: stepGraph(node),
      catalog: { ...CATALOG, visionStepIds: ['s-x'] },
      readySet: readySet(),
    });
    expect(report.blocks).toEqual([]);
    expect(report.suggestions).toHaveLength(1);
    expect(report.suggestions[0]).toMatchObject({
      id: 'suggest:model:vision:s-x',
      severity: 'suggest',
      category: 'model',
      stepId: 's-x',
      modelId: 'm-text-only',
      displayName: 'DeepSeek V3',
    });
    expect(report.resolved.ok).toBe(true);
  });

  it('does not suggest vision for a text-only step or a vision-capable model', () => {
    const textOnlyStep = step({
      id: 's-text',
      label: '纯文字',
      models: { llm: { modelId: 'm-text-only', source: 'user_selected' } },
    });
    expect(
      evaluateModelPreflight({ graph: stepGraph(textOnlyStep), catalog: CATALOG, readySet: readySet() })
        .suggestions,
    ).toEqual([]);

    const visionStep = step({
      id: 's-vision',
      label: '看图',
      inputs: [port('image', IMG)],
      models: { llm: { modelId: 'm-sonnet', source: 'user_selected' } },
    });
    expect(
      evaluateModelPreflight({ graph: stepGraph(visionStep), catalog: CATALOG, readySet: readySet() })
        .suggestions,
    ).toEqual([]);
  });
});

describe('buildModelSnapshotV1', () => {
  it('freezes every step with effective reasoning/temperature and no credential or endpoint', () => {
    const pinned = step({
      id: 's-draft',
      label: '初稿',
      models: {
        llm: { modelId: 'm-sonnet', source: 'user_selected', reasoningEffort: 'high', temperature: 0.3 },
        image: { modelId: 'm-image', source: 'user_selected' },
      },
      outputs: [port('out', IMG)],
    });
    const followDefault = step({ id: 's-final', label: '终稿' });
    const transform = lightStep('s-transform', '整理', 'builtin_transform');
    const g = graph(
      [pinned, followDefault, transform],
      [],
    );
    const resolved = resolveRunModels(g, CATALOG, readySet());
    // Pinned step declares image output, so the image slot is included too.
    expect(resolved.byStepId['s-draft']?.image?.status).toBe('ready');

    const now = new Date('2026-06-01T08:00:00.000Z');
    const snapshot = buildModelSnapshotV1(g, resolved, { defaults: CATALOG.defaults }, now);

    expect(snapshot.version).toBe(1);
    expect(snapshot.resolvedAt).toBe('2026-06-01T08:00:00.000Z');
    expect(snapshot.defaults).toEqual({ llm: 'm-default', image: 'm-image' });
    expect(Object.keys(snapshot.steps)).toEqual(['s-draft', 's-final', 's-transform']);
    expect(snapshot.steps['s-draft']?.llm).toMatchObject({
      modelId: 'm-sonnet',
      modelKey: 'claude-sonnet',
      displayName: 'Sonnet',
      providerId: 'p-main',
      providerName: '主渠道',
      protocol: 'openai',
      reasoningEffort: 'high',
      temperature: 0.3,
      capabilitiesFingerprint: modelCapabilitiesFingerprint(GOOD_LLM.capabilities),
    });
    expect(snapshot.steps['s-draft']?.image).toMatchObject({
      modelId: 'm-image',
      displayName: 'Gemini Image',
      temperature: null,
    });
    // Follow-default step inherits temperature 0.7; its unsupported `low` on the
    // non-reasoning gpt-4.1 clamps to `default` before freezing.
    expect(snapshot.steps['s-final']?.llm).toMatchObject({
      modelId: 'm-default',
      reasoningEffort: 'default',
      temperature: 0.7,
    });
    expect(snapshot.steps['s-transform']).toEqual({});

    const json = JSON.stringify(snapshot);
    expect(json).not.toMatch(/apiKey|api_key|baseUrl|base_url|https?:\/\//u);
    const keys = new Set<string>();
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        value.forEach(visit);
      } else if (value !== null && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) {
          keys.add(key);
          visit(child);
        }
      }
    };
    visit(snapshot);
    for (const forbidden of ['apiKey', 'api_key', 'baseUrl', 'base_url']) {
      expect(keys.has(forbidden)).toBe(false);
    }
  });

  function snapshotFor(
    entry: RunModelCatalogEntry,
    options: { override?: ReasoningEffort; defaultEffort?: ReasoningEffort } = {},
  ): StepModelSnapshot | undefined {
    const entryWithDefaults: RunModelCatalogEntry = {
      ...entry,
      ...(options.defaultEffort === undefined
        ? {}
        : { defaults: { ...(entry.defaults ?? {}), reasoningEffort: options.defaultEffort } }),
    };
    const node = step({
      id: 's-clamp',
      label: '夹逼',
      models: {
        llm: {
          modelId: entry.modelId,
          source: 'user_selected',
          ...(options.override === undefined ? {} : { reasoningEffort: options.override }),
        },
      },
    });
    const g = stepGraph(node);
    const catalog: RunModelCatalog = {
      models: [entryWithDefaults],
      defaults: { llm: entry.modelId },
    };
    const resolved = resolveRunModels(
      g,
      catalog,
      readySet([{ ref: entry.modelId, ok: true }]),
    );
    const snapshot = buildModelSnapshotV1(
      g,
      resolved,
      { defaults: catalog.defaults },
      new Date('2026-06-01T00:00:00.000Z'),
    );
    return snapshot.steps['s-clamp']?.llm;
  }

  it('normalises a legacy off reasoning default to none in the snapshot', () => {
    const entry = catalogEntry({
      modelId: 'm-gpt56',
      modelKey: 'gpt-5.6-sol',
      protocol: 'openai',
    });
    const slot = snapshotFor(entry, { defaultEffort: 'off' as unknown as ReasoningEffort });
    expect(slot?.reasoningEffort).toBe('none');
  });

  it('clamps xhigh to high on a model whose ceiling is high', () => {
    const entry = catalogEntry({ modelId: 'm-o3', modelKey: 'o3', protocol: 'openai' });
    expect(snapshotFor(entry, { override: 'xhigh' })?.reasoningEffort).toBe('high');
  });

  it('never clamps a non-none request down to none', () => {
    const entry = catalogEntry({
      modelId: 'm-deepseek',
      modelKey: 'deepseek-v4',
      protocol: 'openai',
    });
    expect(snapshotFor(entry, { override: 'medium' })?.reasoningEffort).toBe('low');
    expect(snapshotFor(entry, { override: 'max' })?.reasoningEffort).toBe('max');
  });

  it('omits reasoningEffort when neither the step nor the model specifies one', () => {
    const entry = catalogEntry({
      modelId: 'm-mini-clamp',
      modelKey: 'gpt-4o-mini',
      protocol: 'openai',
    });
    const slot = snapshotFor(entry);
    expect(slot).toBeDefined();
    expect(slot !== undefined && 'reasoningEffort' in slot).toBe(false);
  });

  it('keeps default as default and clamps model defaults too', () => {
    const entry = catalogEntry({
      modelId: 'm-gpt54',
      modelKey: 'gpt-5.4',
      protocol: 'openai',
    });
    expect(snapshotFor(entry, { override: 'default' })?.reasoningEffort).toBe('default');
    expect(snapshotFor(entry, { defaultEffort: 'max' })?.reasoningEffort).toBe('xhigh');
  });
});

describe('workflow export v2 types', () => {
  type ForbiddenKey = 'apiKey' | 'api_key' | 'baseUrl' | 'base_url';
  type HasNoForbiddenKey<T> = Extract<keyof T, ForbiddenKey> extends never ? true : false;

  // Compile-time assertions: a forbidden key on any of these types turns the constant into
  // `false`, which `tsc` rejects.
  const _stepSnapshotSafe: HasNoForbiddenKey<StepModelSnapshot> = true;
  const _runSnapshotSafe: HasNoForbiddenKey<RunModelSnapshotV1> = true;
  const _exportRequirementSafe: HasNoForbiddenKey<WorkflowExportModelRequirement> = true;
  const _exportV2Safe: HasNoForbiddenKey<WorkflowExportV2> = true;

  it('keeps credential fields off the export contract and models a sanitised requirement', () => {
    const requirement: WorkflowExportModelRequirement = {
      kind: 'llm',
      modelKey: 'claude-sonnet',
      displayName: 'Sonnet',
      capabilities: { contextWindow: 200_000, vision: 'true', inputModalities: ['text', 'image'] },
    };
    expect(requirement.kind).toBe('llm');
    expect([_stepSnapshotSafe, _runSnapshotSafe, _exportRequirementSafe, _exportV2Safe]).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });
});

describe('deprecated role check is no longer consulted by evaluatePreflight', () => {
  it('emits no legacy model role block for old callers without a model catalogue', () => {
    const stepNode = step({ id: 's', label: '写作' });
    const report = evaluatePreflight({
      graph: stepGraph(stepNode),
      settings: null,
      skills: [],
      skillsUnavailable: false,
      browserProfiles: [],
    });
    expect(report.blocks.map((block) => block.id)).not.toContain('block:model:agent');
  });
});
