import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  BrowserProfileSummary,
  DataTypeSpec,
  GraphIR,
  GraphNode,
  ModelCapabilities,
  ModelReadiness,
  PortSpec,
  ProviderSettingsView,
  RunModelCatalog,
  RunModelCatalogEntry,
  SettingsResponse,
  SkillSummary,
  StepNode,
} from '../index.js';
import type { EvaluatePreflightInput } from './preflight.js';
import { evaluatePreflight, requiredRolesForGraph } from './preflight.js';

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };
const JSON_TYPE: DataTypeSpec = { media: 'json', cardinality: 'single' };
const IMG: DataTypeSpec = { media: 'image', cardinality: 'single' };

function port(
  slot: string,
  media: DataTypeSpec['media'] = 'markdown',
  extra: Partial<DataTypeSpec> = {},
): PortSpec {
  return {
    slot,
    label: slot,
    required: true,
    dataType: { media, cardinality: 'single', ...extra },
  };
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
    lightSpec:
      mode === 'inline_prompt'
        ? { mode, prompt: '写一段话' }
        : { mode, transformOp: 'format_transform' },
  });
}

function graph(nodes: GraphNode[], edges: GraphIR['edges']): GraphIR {
  return {
    graphId: 'graph-preflight',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes,
    edges,
  };
}

function stepGraph(
  stepNode: StepNode,
  options: {
    entryData?: DataTypeSpec;
    outputData?: DataTypeSpec;
    entryLabel?: string;
    outputLabel?: string;
  } = {},
): GraphIR {
  const entryId = `${stepNode.id}-entry`;
  const outId = `${stepNode.id}-out`;
  const inputSlot = stepNode.inputs[0]?.slot ?? 'in';
  const outputSlot = stepNode.outputs[0]?.slot ?? 'out';
  return graph(
    [
      artifact(entryId, options.entryLabel ?? '入口素材', options.entryData ?? MD),
      stepNode,
      artifact(outId, options.outputLabel ?? '产物', options.outputData ?? MD),
    ],
    [
      {
        id: `${stepNode.id}-e-in`,
        source: entryId,
        target: stepNode.id,
        direction: 'artifact_to_step',
        slot: inputSlot,
        kind: 'data',
      },
      {
        id: `${stepNode.id}-e-out`,
        source: stepNode.id,
        target: outId,
        direction: 'step_to_artifact',
        slot: outputSlot,
        kind: 'data',
      },
    ],
  );
}

function skill(name: string, overrides: Partial<SkillSummary> = {}): SkillSummary {
  return {
    uri: `skill://${name}`,
    name,
    description: '',
    role: 'business',
    allowedTools: [],
    executionTier: 'agentic',
    inputs: [],
    outputs: [],
    configSchema: [],
    ...overrides,
  };
}

function providerView(): ProviderSettingsView {
  return {
    protocol: 'openai',
    baseUrl: 'https://example.com/v1',
    defaultModel: 'model',
    hasApiKey: true,
    source: 'ui',
    inheritAgent: false,
    advancedParams: {},
  };
}

function settings(
  ready: Partial<SettingsResponse['ready']> = {},
): SettingsResponse {
  return {
    agent: providerView(),
    fastText: providerView(),
    image: providerView(),
    ready: { agent: true, fastText: true, image: true, ...ready },
  };
}

function profile(
  overrides: Partial<BrowserProfileSummary> &
    Pick<BrowserProfileSummary, 'profileKey' | 'displayName' | 'status'>,
): BrowserProfileSummary {
  return {
    id: 'profile-1',
    workspaceId: 'ws',
    ownerActorId: 'actor',
    startUrl: 'https://example.com',
    allowedDomains: ['example.com'],
    stateVersion: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function input(
  overrides: Partial<EvaluatePreflightInput> & Pick<EvaluatePreflightInput, 'graph'>,
): EvaluatePreflightInput {
  return {
    settings: settings(),
    skills: [skill('writer'), skill('browser-skill', { allowedTools: ['browser_goto'], executionTier: 'fast' })],
    skillsUnavailable: false,
    browserProfiles: [],
    ...overrides,
  };
}

function modelCaps(overrides: Partial<ModelCapabilities> = {}): ModelCapabilities {
  return {
    vision: 'unknown',
    toolCall: true,
    reasoning: { supported: false, tiers: [] },
    inputModalities: ['text'],
    outputModalities: ['text'],
    ...overrides,
  };
}

function modelEntry(
  overrides: Partial<RunModelCatalogEntry> &
    Pick<RunModelCatalogEntry, 'modelId' | 'modelKey'>,
): RunModelCatalogEntry {
  return {
    displayName: overrides.modelKey,
    kind: 'llm',
    providerId: 'p-main',
    providerName: '主渠道',
    protocol: 'openai',
    enabled: true,
    providerEnabled: true,
    capabilities: modelCaps(),
    visionState: 'unknown',
    ...overrides,
  };
}

describe('evaluatePreflight structure', () => {
  it('blocks an empty graph with a fixed id and no action', () => {
    const report = evaluatePreflight(input({ graph: graph([], []) }));
    expect(report.blocks).toEqual([
      {
        id: 'block:structure:empty',
        severity: 'block',
        category: 'structure',
        title: '工作流为空',
        message: '这张工作流还没有节点，先添加一个入口节点再运行',
      },
    ]);
    expect(report.suggestions).toEqual([]);
    expect(report.blockedEdgeIds).toEqual([]);
  });

  it('blocks a graph with only an artifact and no executable step', () => {
    const report = evaluatePreflight(
      input({ graph: graph([artifact('entry', '入口素材')], []) }),
    );
    expect(report.blocks).toHaveLength(1);
    expect(report.blocks[0]).toMatchObject({
      id: 'block:structure:no-steps',
      category: 'structure',
      message: '这张工作流还没有可执行的步骤，先添加一个处理步骤再运行',
    });
    expect(report.blocks[0]?.action).toBeUndefined();
  });

  it('turns validateGraph issues into focusable Chinese blocks', () => {
    const stepNode = step({ id: 'step-write', label: '写作步骤' });
    const entry = artifact('entry', '入口素材');
    const out = artifact('out', '产物');
    const report = evaluatePreflight(
      input({
        graph: graph(
          [entry, stepNode, out],
          [
            {
              id: 'e-bad',
              source: 'entry',
              target: 'step-write',
              direction: 'artifact_to_step',
              slot: 'wrong-slot',
              kind: 'data',
            },
            {
              id: 'e-out',
              source: 'step-write',
              target: 'out',
              direction: 'step_to_artifact',
              slot: 'out',
              kind: 'data',
            },
          ],
        ),
      }),
    );

    expect(report.blocks).toHaveLength(1);
    const block = report.blocks[0]!;
    expect(block.id).toBe('block:structure:unknown_slot:e-bad');
    expect(block.category).toBe('structure');
    expect(block.title).toBe('连线接口异常');
    expect(block.message).toBe('步骤「写作步骤」的连线接口不存在');
    expect(block.action).toEqual({ kind: 'focus', edgeIds: ['e-bad'] });
    expect(report.blockedEdgeIds).toEqual(['e-bad']);
  });
});

describe('evaluatePreflight types', () => {
  it('blocks an incompatible connection and exposes its edge as blocked', () => {
    const stepNode = step({
      id: 'step-cover',
      label: '生成封面配图',
      inputs: [port('in', 'image')],
    });
    const report = evaluatePreflight(input({ graph: stepGraph(stepNode) }));

    expect(report.blocks).toHaveLength(1);
    const block = report.blocks[0]!;
    expect(block.id).toBe('block:type:step-cover-e-in:media');
    expect(block.category).toBe('type');
    expect(block.title).toBe('连线内容格式不匹配');
    expect(block.message).toBe('「入口素材」与「生成封面配图」内容格式不匹配');
    expect(block.action).toEqual({ kind: 'focus', edgeIds: ['step-cover-e-in'] });
    expect(report.blockedEdgeIds).toEqual(['step-cover-e-in']);
  });

  it('dedupes blockedEdgeIds when several blocks point at the same edge', () => {
    const stepNode = step({
      id: 'step-dup',
      label: '写作步骤',
      inputs: [port('in', 'image')],
    });
    const entry = artifact('entry', '入口素材');
    const out = artifact('out', '产物');
    const report = evaluatePreflight(
      input({
        graph: graph(
          [entry, stepNode, out],
          [
            {
              id: 'e-dup',
              source: 'entry',
              target: 'step-dup',
              direction: 'artifact_to_step',
              slot: 'in',
              kind: 'data',
            },
            {
              id: 'e-dup',
              source: 'entry',
              target: 'step-dup',
              direction: 'artifact_to_step',
              slot: 'in',
              kind: 'data',
            },
            {
              id: 'e-out',
              source: 'step-dup',
              target: 'out',
              direction: 'step_to_artifact',
              slot: 'out',
              kind: 'data',
            },
          ],
        ),
      }),
    );

    expect(report.blocks.map((block) => block.id)).toEqual([
      'block:structure:duplicate_edge_id:e-dup',
      'block:type:e-dup:media',
      'block:type:e-dup:media:2',
    ]);
    expect(report.blockedEdgeIds).toEqual(['e-dup']);
  });

  it('turns a warning into a suggestion instead of a block', () => {
    const stepNode = step({
      id: 'step-fields',
      label: '写作步骤',
      inputs: [port('in', 'json', { requiredFields: { coverPrompt: 'string' } })],
    });
    const report = evaluatePreflight(
      input({ graph: stepGraph(stepNode, { entryData: JSON_TYPE }) }),
    );

    expect(report.blocks).toEqual([]);
    expect(report.suggestions).toHaveLength(1);
    expect(report.suggestions[0]).toMatchObject({
      id: 'suggest:type:step-fields-e-in:fields',
      severity: 'suggest',
      category: 'fields',
      message: '「入口素材」缺少「写作步骤」需要的部分字段，可能影响后续处理',
    });
    expect(report.suggestions[0]?.action).toEqual({
      kind: 'focus',
      edgeIds: ['step-fields-e-in'],
    });
    expect(report.suggestions[0]?.message).not.toContain('coverPrompt');
    expect(report.blockedEdgeIds).toEqual([]);
  });
});

describe('evaluatePreflight skills', () => {
  it('blocks a step whose public skill is missing', () => {
    const stepNode = step({
      id: 'step-missing',
      label: '写作步骤',
      executionTier: 'fast',
      skillRef: { skillId: 'missing-skill', skillVersion: '1.0.0' },
    });
    const report = evaluatePreflight(input({ graph: stepGraph(stepNode) }));

    expect(report.blocks).toHaveLength(1);
    expect(report.blocks[0]).toMatchObject({
      id: 'block:skill:step-missing',
      category: 'skill',
      title: '技能不可用',
      message: '步骤「写作步骤」引用的技能当前不可用，请重新选择技能',
      action: { kind: 'focus', nodeId: 'step-missing', edgeIds: [] },
    });
  });

  it('does not require a public skill when the step carries a private variant', () => {
    const stepNode = step({
      id: 'step-variant',
      label: '改写步骤',
      executionTier: 'fast',
      skillRef: {
        skillId: 'missing-skill',
        skillVersion: '1.0.0',
        variant: {
          baseSkillId: 'missing-skill',
          baseSkillVersion: '1.0.0',
          variantId: 'variant-1',
          skillMarkdown: 'body',
          inputs: [port('in')],
          outputs: [port('out')],
        },
      },
    });
    const report = evaluatePreflight(input({ graph: stepGraph(stepNode), skills: [] }));
    expect(report.blocks).toEqual([]);
  });

  it('reports a single retryable block when the skill list cannot be read', () => {
    const stepNode = step({ id: 'step-skill', label: '写作步骤' });
    const report = evaluatePreflight(
      input({ graph: stepGraph(stepNode), skills: [], skillsUnavailable: true }),
    );

    expect(report.blocks).toHaveLength(1);
    expect(report.blocks[0]).toMatchObject({
      id: 'block:skill:unavailable',
      category: 'skill',
      title: '技能列表暂时无法读取',
      action: { kind: 'retry-skills' },
    });
  });

  it('does not report an unreadable skill list when no step validates a skill', () => {
    const stepNode = lightStep('step-light', '整理文案', 'builtin_transform');
    const report = evaluatePreflight(
      input({ graph: stepGraph(stepNode), skills: [], skillsUnavailable: true }),
    );
    expect(report.blocks).toEqual([]);
  });
});

describe('requiredRolesForGraph', () => {
  it('requires agent for an agentic step', () => {
    const stepNode = step({ id: 's', label: '写作步骤', executionTier: 'agentic' });
    expect(requiredRolesForGraph(graph([stepNode], []), [])).toEqual(['agent']);
  });

  it('requires fast text for a fast skill step', () => {
    const stepNode = step({ id: 's', label: '写作步骤', executionTier: 'fast' });
    expect(requiredRolesForGraph(graph([stepNode], []), [])).toEqual(['fast_text']);
  });

  it('requires fast text for an inline prompt light step', () => {
    const stepNode = lightStep('s', '写一段话', 'inline_prompt');
    expect(requiredRolesForGraph(graph([stepNode], []), [])).toEqual(['fast_text']);
  });

  it('does not require fast text for a deterministic builtin transform', () => {
    const stepNode = lightStep('s', '整理文案', 'builtin_transform');
    expect(requiredRolesForGraph(graph([stepNode], []), [])).toEqual([]);
  });

  it('requires image when a skill declares generate_image', () => {
    const stepNode = step({ id: 's', label: '生图步骤', executionTier: 'fast' });
    const generate = skill('writer', { allowedTools: ['generate_image'] });
    expect(requiredRolesForGraph(graph([stepNode], []), [generate])).toEqual([
      'fast_text',
      'image',
    ]);
  });

  it('requires image when a produced artifact is an image, but not for an entry image', () => {
    const stepNode = lightStep('s', '整理文案', 'builtin_transform');
    stepNode.outputs = [port('out', 'image')];
    const produced = artifact('out', '成品图', IMG);
    const producedGraph = graph(
      [stepNode, produced],
      [
        {
          id: 'e-out',
          source: 's',
          target: 'out',
          direction: 'step_to_artifact',
          slot: 'out',
          kind: 'data',
        },
      ],
    );
    expect(requiredRolesForGraph(producedGraph, [])).toEqual(['image']);

    const entryImage = artifact('entry', '入口图片', IMG);
    expect(requiredRolesForGraph(graph([entryImage], []), [])).toEqual([]);
  });
});

describe('evaluatePreflight model readiness', () => {
  const OK_LLM = modelEntry({ modelId: 'm-ok', modelKey: 'ok-llm', displayName: '可用语言模型' });
  const OK_IMAGE = modelEntry({
    modelId: 'm-image',
    modelKey: 'ok-image',
    displayName: '可用生图模型',
    kind: 'image',
    capabilities: modelCaps({ outputModalities: ['image'] }),
  });

  function readyAll(catalog: RunModelCatalog): ModelReadiness[] {
    return catalog.models.map((entry) => ({ ref: entry.modelId, ok: true }));
  }

  it('reports no model findings when every step slot is ready', () => {
    const stepNode = step({ id: 's-ok', label: '写作步骤' });
    const catalog: RunModelCatalog = { models: [OK_LLM], defaults: { llm: 'm-ok' } };
    const report = evaluatePreflight(
      input({
        graph: stepGraph(stepNode),
        modelCatalog: catalog,
        modelReadySet: readyAll(catalog),
      }),
    );
    expect(report.blocks).toEqual([]);
    expect(report.suggestions).toEqual([]);
  });

  it('blocks a step whose default language model is missing', () => {
    const stepNode = step({ id: 's-missing', label: '写作步骤' });
    const catalog: RunModelCatalog = { models: [], defaults: {} };
    const report = evaluatePreflight(
      input({ graph: stepGraph(stepNode), modelCatalog: catalog, modelReadySet: [] }),
    );
    expect(report.blocks).toHaveLength(1);
    expect(report.blocks[0]).toMatchObject({
      id: 'block:model:preflight:llm',
      severity: 'block',
      category: 'model',
      title: '步骤模型不可用',
      action: { kind: 'open-models' },
    });
    const affected = report.blocks[0]?.affectedSteps?.[0];
    expect(affected).toMatchObject({
      stepId: 's-missing',
      stepLabel: '写作步骤',
      slot: 'llm',
      status: 'missing',
    });
    expect(affected?.reason).toContain('尚未设置默认语言模型');
    expect(report.blocks[0]?.alternatives).toEqual([]);
  });

  it('blocks a step bound to a deleted model', () => {
    const stepNode = step({
      id: 's-gone',
      label: '写作步骤',
      models: { llm: { modelId: 'm-gone', source: 'user_selected' } },
    });
    const catalog: RunModelCatalog = { models: [OK_LLM], defaults: { llm: 'm-ok' } };
    const report = evaluatePreflight(
      input({
        graph: stepGraph(stepNode),
        modelCatalog: catalog,
        modelReadySet: readyAll(catalog),
      }),
    );
    expect(report.blocks).toHaveLength(1);
    expect(report.blocks[0]?.affectedSteps?.[0]).toMatchObject({
      stepId: 's-gone',
      modelId: 'm-gone',
      status: 'missing',
    });
    expect(report.blocks[0]?.affectedSteps?.[0]?.reason).toContain('不存在');
  });

  it('blocks a step bound to a disabled model', () => {
    const disabled = modelEntry({
      modelId: 'm-dead',
      modelKey: 'dead',
      displayName: '旧模型',
      enabled: false,
    });
    const stepNode = step({
      id: 's-dead',
      label: '写作步骤',
      models: { llm: { modelId: 'm-dead', source: 'user_selected' } },
    });
    const catalog: RunModelCatalog = { models: [disabled, OK_LLM], defaults: { llm: 'm-ok' } };
    const report = evaluatePreflight(
      input({
        graph: stepGraph(stepNode),
        modelCatalog: catalog,
        modelReadySet: [
          { ref: 'm-dead', ok: false, reason: 'disabled' },
          { ref: 'm-ok', ok: true },
        ],
      }),
    );
    expect(report.blocks).toHaveLength(1);
    expect(report.blocks[0]?.affectedSteps?.[0]).toMatchObject({
      stepId: 's-dead',
      slot: 'llm',
      status: 'disabled',
    });
    expect(report.blocks[0]?.affectedSteps?.[0]?.reason).toContain('已停用');
  });

  it('blocks a step whose channel is disabled', () => {
    const providerOff = modelEntry({
      modelId: 'm-off',
      modelKey: 'off-channel',
      displayName: '停用渠道模型',
      providerEnabled: false,
    });
    const stepNode = step({
      id: 's-off',
      label: '写作步骤',
      models: { llm: { modelId: 'm-off', source: 'user_selected' } },
    });
    const catalog: RunModelCatalog = { models: [providerOff, OK_LLM], defaults: { llm: 'm-ok' } };
    const report = evaluatePreflight(
      input({
        graph: stepGraph(stepNode),
        modelCatalog: catalog,
        modelReadySet: readyAll(catalog),
      }),
    );
    expect(report.blocks).toHaveLength(1);
    expect(report.blocks[0]?.affectedSteps?.[0]).toMatchObject({
      stepId: 's-off',
      status: 'provider_disabled',
    });
    expect(report.blocks[0]?.affectedSteps?.[0]?.reason).toContain('渠道');
  });

  it('blocks a step whose channel has no API key', () => {
    const noKey = modelEntry({
      modelId: 'm-nokey',
      modelKey: 'nokey',
      displayName: '缺凭据模型',
    });
    const stepNode = step({
      id: 's-nokey',
      label: '写作步骤',
      models: { llm: { modelId: 'm-nokey', source: 'user_selected' } },
    });
    const catalog: RunModelCatalog = { models: [noKey, OK_LLM], defaults: { llm: 'm-ok' } };
    const report = evaluatePreflight(
      input({
        graph: stepGraph(stepNode),
        modelCatalog: catalog,
        modelReadySet: [
          { ref: 'm-nokey', ok: false, reason: 'no_key', message: '该渠道还没有配置 API Key。' },
          { ref: 'm-ok', ok: true },
        ],
      }),
    );
    expect(report.blocks).toHaveLength(1);
    expect(report.blocks[0]?.affectedSteps?.[0]).toMatchObject({
      stepId: 's-nokey',
      status: 'provider_incomplete',
    });
    expect(report.blocks[0]?.affectedSteps?.[0]?.reason).toContain('API Key');
  });

  it('blocks a slot whose bound model kind does not match', () => {
    const stepNode = step({
      id: 's-kind',
      label: '写作步骤',
      models: { llm: { modelId: 'm-image', source: 'user_selected' } },
    });
    const catalog: RunModelCatalog = {
      models: [OK_LLM, OK_IMAGE],
      defaults: { llm: 'm-ok' },
    };
    const report = evaluatePreflight(
      input({
        graph: stepGraph(stepNode),
        modelCatalog: catalog,
        modelReadySet: readyAll(catalog),
      }),
    );
    expect(report.blocks).toHaveLength(1);
    expect(report.blocks[0]?.affectedSteps?.[0]).toMatchObject({
      stepId: 's-kind',
      slot: 'llm',
      modelId: 'm-image',
      status: 'kind_mismatch',
    });
    expect(report.blocks[0]?.affectedSteps?.[0]?.reason).toContain('不匹配');
  });

  it('offers only same-kind enabled ready alternatives, excluding the original', () => {
    const dead = modelEntry({
      modelId: 'm-dead',
      modelKey: 'dead',
      displayName: '旧模型',
      enabled: false,
    });
    const okOther = modelEntry({ modelId: 'm-ok-2', modelKey: 'ok-2', displayName: '备用语言模型' });
    const providerOff = modelEntry({
      modelId: 'm-provider-off',
      modelKey: 'provider-off',
      providerEnabled: false,
    });
    const noKey = modelEntry({ modelId: 'm-nokey', modelKey: 'nokey' });
    const stepNode = step({
      id: 's-alt',
      label: '写作步骤',
      models: { llm: { modelId: 'm-dead', source: 'user_selected' } },
    });
    const catalog: RunModelCatalog = {
      models: [dead, OK_LLM, okOther, providerOff, noKey, OK_IMAGE],
      defaults: { llm: 'm-ok' },
    };
    const report = evaluatePreflight(
      input({
        graph: stepGraph(stepNode),
        modelCatalog: catalog,
        modelReadySet: [
          { ref: 'm-dead', ok: false, reason: 'disabled' },
          { ref: 'm-ok', ok: true },
          { ref: 'm-ok-2', ok: true },
          { ref: 'm-provider-off', ok: true },
          { ref: 'm-nokey', ok: false, reason: 'no_key' },
          { ref: 'm-image', ok: true },
        ],
      }),
    );
    expect(report.blocks).toHaveLength(1);
    const affected = report.blocks[0]?.affectedSteps?.[0];
    expect(affected?.alternatives.map((candidate) => candidate.modelId)).toEqual([
      'm-ok',
      'm-ok-2',
    ]);
    expect(affected?.alternatives.every((candidate) => candidate.kind === 'llm')).toBe(true);
    expect(affected?.alternatives.some((candidate) => candidate.modelId === 'm-dead')).toBe(false);
    expect(report.blocks[0]?.alternatives?.every((candidate) => candidate.kind === 'llm')).toBe(
      true,
    );
  });

  it('only suggests (never blocks) when an image-reading step uses a text-only model', () => {
    const textOnly = modelEntry({
      modelId: 'm-text',
      modelKey: 'deepseek-v3',
      displayName: 'DeepSeek V3',
      visionState: 'false',
      capabilities: modelCaps({ vision: 'false' }),
    });
    const stepNode = step({
      id: 's-vision',
      label: '看图写作',
      inputs: [port('in', 'image')],
      models: { llm: { modelId: 'm-text', source: 'user_selected' } },
    });
    const catalog: RunModelCatalog = { models: [textOnly], defaults: { llm: 'm-text' } };
    const report = evaluatePreflight(
      input({
        graph: stepGraph(stepNode, { entryData: IMG }),
        modelCatalog: catalog,
        modelReadySet: readyAll(catalog),
      }),
    );
    expect(report.blocks).toEqual([]);
    expect(report.suggestions).toHaveLength(1);
    expect(report.suggestions[0]).toMatchObject({
      id: 'suggest:model:vision:s-vision',
      severity: 'suggest',
      category: 'model',
      title: '模型可能不支持看图',
      stepId: 's-vision',
      stepLabel: '看图写作',
      modelId: 'm-text',
      displayName: 'DeepSeek V3',
    });
    expect(report.suggestions[0]?.message).toContain('看图写作');
  });

  it('does not block a builtin transform even when no model is configured', () => {
    const stepNode = lightStep('step-transform', '整理文案', 'builtin_transform');
    const report = evaluatePreflight(
      input({
        graph: stepGraph(stepNode),
        modelCatalog: { models: [], defaults: {} },
        modelReadySet: [],
      }),
    );
    expect(report.blocks).toEqual([]);
    expect(report.suggestions).toEqual([]);
  });

  it('does not fall back to the deprecated global role check without a model catalogue', () => {
    const stepNode = step({ id: 'step-agent', label: '写作步骤' });
    const report = evaluatePreflight(
      input({ graph: stepGraph(stepNode), settings: null }),
    );
    expect(report.blocks).toEqual([]);
  });
});

describe('evaluatePreflight browser accounts', () => {
  const browserStep = (key?: string): StepNode =>
    step({
      id: 'step-browser',
      label: '抓取网页素材',
      executionTier: 'fast',
      skillRef: { skillId: 'browser-skill', skillVersion: '1.0.0' },
      ...(key === undefined ? {} : { config: { browserProfileKey: key } }),
    });

  it('only suggests when the bound account does not exist, never blocks', () => {
    const report = evaluatePreflight(
      input({ graph: stepGraph(browserStep('acc-missing')) }),
    );
    expect(report.blocks).toEqual([]);
    expect(report.suggestions).toHaveLength(1);
    expect(report.suggestions[0]).toMatchObject({
      id: 'suggest:browser:step-browser:missing-account',
      severity: 'suggest',
      category: 'browser',
      title: '绑定的网站会话不存在',
      message: '步骤「抓取网页素材」绑定的网站会话不存在，仍可直接运行，运行时将忽略该绑定并按网站自动匹配',
      action: { kind: 'open-accounts', profileKey: 'acc-missing' },
    });
  });

  it.each(['pending_login', 'expired', 'revoked'] as const)(
    'only suggests when the bound account is %s, never blocks',
    (status) => {
      const report = evaluatePreflight(
        input({
          graph: stepGraph(browserStep('acc-1')),
          browserProfiles: [
            profile({
              profileKey: 'acc-1',
              displayName: '小红书主账号',
              status,
            }),
          ],
        }),
      );
      expect(report.blocks).toEqual([]);
      expect(report.suggestions).toHaveLength(1);
      expect(report.suggestions[0]).toMatchObject({
        id: 'suggest:browser:step-browser:inactive-account',
        severity: 'suggest',
        category: 'browser',
        title: '网站会话需重新登录',
        message: '步骤「抓取网页素材」绑定的网站会话「小红书主账号」尚未登录或已失效，仍可直接运行，遇到登录页时会提示你人工登录',
        action: { kind: 'open-accounts', profileKey: 'acc-1' },
      });
    },
  );

  it('passes when the bound account is active', () => {
    const report = evaluatePreflight(
      input({
        graph: stepGraph(browserStep('acc-1')),
        browserProfiles: [
          profile({
            profileKey: 'acc-1',
            displayName: '小红书主账号',
            status: 'active',
          }),
        ],
      }),
    );
    expect(report.blocks).toEqual([]);
    expect(report.suggestions).toEqual([]);
  });

  it.each([undefined, ''])(
    'passes quietly without requiring login when browserProfileKey is %s',
    (key) => {
      const report = evaluatePreflight(input({ graph: stepGraph(browserStep(key)) }));
      expect(report.blocks).toEqual([]);
      expect(report.suggestions).toEqual([]);
    },
  );

  it('skips browser checks when the referenced skill is missing', () => {
    const report = evaluatePreflight(
      input({
        graph: stepGraph(browserStep('acc-missing')),
        skills: [],
      }),
    );
    expect(report.blocks.map((block) => block.category)).toEqual(['skill']);
    expect(report.suggestions).toEqual([]);
  });
});

describe('evaluatePreflight ordering and stable ids', () => {
  it('orders blocks structure → type → skill → model → browser', () => {
    const entry = artifact('art-entry', '入口素材');
    const out = artifact('art-out', '成品图', IMG);
    const skillStep = step({
      id: 'step-skill',
      label: '技能步骤',
      executionTier: 'agentic',
      skillRef: { skillId: 'missing-skill', skillVersion: '1.0.0' },
      inputs: [port('in', 'markdown')],
      outputs: [port('out', 'image')],
    });
    const browserStep = step({
      id: 'step-browser',
      label: '网页步骤',
      executionTier: 'fast',
      skillRef: { skillId: 'browser-skill', skillVersion: '1.0.0' },
      inputs: [port('in2', 'image')],
      outputs: [port('out2', 'markdown')],
      config: { browserProfileKey: 'acc-missing' },
    });
    const graphUnderTest = graph(
      [entry, skillStep, out, browserStep],
      [
        {
          id: 'e-bad-structure',
          source: 'art-entry',
          target: 'step-skill',
          direction: 'artifact_to_step',
          slot: 'wrong-slot',
          kind: 'data',
        },
        {
          id: 'e-out',
          source: 'step-skill',
          target: 'art-out',
          direction: 'step_to_artifact',
          slot: 'out',
          kind: 'data',
        },
        {
          id: 'e-type',
          source: 'art-entry',
          target: 'step-browser',
          direction: 'artifact_to_step',
          slot: 'in2',
          kind: 'data',
        },
      ],
    );

    const emptyModelCatalog: RunModelCatalog = { models: [], defaults: {} };
    const report = evaluatePreflight(
      input({
        graph: graphUnderTest,
        settings: settings({ agent: false, fastText: false, image: false }),
        browserProfiles: [],
        modelCatalog: emptyModelCatalog,
        modelReadySet: [],
      }),
    );

    expect(report.blocks.map((block) => block.id)).toEqual([
      'block:structure:unknown_slot:e-bad-structure',
      'block:type:e-type:media',
      'block:skill:step-skill',
      'block:model:preflight:llm',
      'block:model:preflight:image',
    ]);
    expect(report.blocks.map((block) => block.category)).toEqual([
      'structure',
      'type',
      'skill',
      'model',
      'model',
    ]);
    // A missing or inactive account binding is a gentle suggestion, never a blocking item.
    expect(report.suggestions.map((item) => item.id)).toContain(
      'suggest:browser:step-browser:missing-account',
    );

    const texts = report.blocks.flatMap((block) => [block.title, block.message]).join('\n');
    expect(texts).not.toMatch(/markdown|json|single|list|design|runtime|agent edit|dryRun|GraphDiff|DataType/i);
    for (const id of [
      'art-entry',
      'art-out',
      'step-skill',
      'step-browser',
      'e-bad-structure',
      'e-type',
      'missing-skill',
      'browser-skill',
      'acc-missing',
    ]) {
      expect(texts).not.toContain(id);
    }

    expect(
      evaluatePreflight(
        input({
          graph: graphUnderTest,
          settings: settings({ agent: false, fastText: false, image: false }),
          browserProfiles: [],
          modelCatalog: emptyModelCatalog,
          modelReadySet: [],
        }),
      ),
    ).toEqual(report);
  });

  it('orders type warnings before browser suggestions', () => {
    const stepNode = step({
      id: 'step-browser',
      label: '抓取网页素材',
      executionTier: 'fast',
      skillRef: { skillId: 'browser-skill', skillVersion: '1.0.0' },
      inputs: [port('in', 'json', { requiredFields: { coverPrompt: 'string' } })],
      config: { browserProfileKey: 'acc-missing' },
    });
    const report = evaluatePreflight(
      input({ graph: stepGraph(stepNode, { entryData: JSON_TYPE }) }),
    );
    expect(report.blocks).toEqual([]);
    expect(report.suggestions.map((item) => item.id)).toEqual([
      'suggest:type:step-browser-e-in:fields',
      'suggest:browser:step-browser:missing-account',
    ]);
    expect(report.suggestions.map((item) => item.category)).toEqual(['fields', 'browser']);
  });
});

describe('evaluatePreflight shared settings (2A)', () => {
  function validGraph(): GraphIR {
    return stepGraph(step({ id: 'step-write', label: '写作步骤' }));
  }

  function board(overrides: Partial<import('../index.js').BlackboardSnapshot> = {}) {
    return {
      version: 1,
      contentHash: 'hash',
      entries: {} as Record<string, unknown>,
      assetUris: {} as Record<string, string>,
      ...overrides,
    };
  }

  it('is silent when every shared parameter has a value and no slot is pending', () => {
    const report = evaluatePreflight(
      input({
        graph: validGraph(),
        blackboard: board({ entries: { brand: '科技极客' } }),
      }),
    );
    expect(report.blocks).toEqual([]);
    expect(report.suggestions).toEqual([]);
  });

  it('suggests a non-secret shared parameter whose value is empty', () => {
    const report = evaluatePreflight(
      input({
        graph: validGraph(),
        blackboard: board({ entries: { target: '', brand: '科技极客' } }),
      }),
    );
    expect(report.suggestions).toHaveLength(1);
    expect(report.suggestions[0]).toMatchObject({
      id: 'suggest:shared:param:target',
      severity: 'suggest',
      category: 'fields',
      title: '共享参数待填写',
    });
    expect(report.suggestions[0]?.message).toContain('target');
  });

  it('suggests a secret parameter that was never filled', () => {
    const report = evaluatePreflight(
      input({
        graph: validGraph(),
        blackboard: board({
          params: [{ key: 'accessToken', secret: true }],
          secretRefs: { accessToken: { vaultId: 'v1', version: 1, filled: false } },
        }),
      }),
    );
    expect(report.suggestions.map((item) => item.id)).toEqual([
      'suggest:shared:param:accessToken',
    ]);
  });

  it('stays quiet for a secret parameter once filled', () => {
    const report = evaluatePreflight(
      input({
        graph: validGraph(),
        blackboard: board({
          params: [{ key: 'accessToken', secret: true }],
          secretRefs: { accessToken: { vaultId: 'v1', version: 2, filled: true } },
        }),
      }),
    );
    expect(report.suggestions).toEqual([]);
  });

  it('suggests a pending asset slot by slot id', () => {
    const report = evaluatePreflight(
      input({
        graph: validGraph(),
        blackboard: board({
          assets: [
            {
              slotId: 'slot-logo',
              name: '品牌 Logo',
              purpose: '角标',
              uploaded: false,
            },
          ],
        }),
      }),
    );
    expect(report.suggestions).toHaveLength(1);
    expect(report.suggestions[0]).toMatchObject({
      id: 'suggest:shared:asset:slot-logo',
      severity: 'suggest',
      title: '共享素材待上传',
    });
    expect(report.suggestions[0]?.message).toContain('品牌 Logo');
  });

  it('does not add shared suggestions when no blackboard was passed', () => {
    const report = evaluatePreflight(input({ graph: validGraph() }));
    expect(report.suggestions).toEqual([]);
  });
});
