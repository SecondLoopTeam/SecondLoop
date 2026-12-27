import { describe, expect, it } from 'vitest';
import type { GraphMutation, StepNode } from '@secondloop/core';
import { computeInputHash, effectiveNodeConfig, stepSourceIdentity } from '@secondloop/core';
import {
  GRAPH_MUTATION_HARD_RULES,
  GRAPH_MUTATION_SHAPES,
  ITEM_EXECUTION_GUIDANCE,
  STEP_PROVENANCE_RULES,
  validateEnvBindingKinds,
  validateItemExecutionModeShape,
  validateMcpMountsShape,
  validateStepConfigForAgent,
} from './graph-mutation-contract.js';
import { computeStepDefinitionFingerprint } from './skill-evolution-fingerprint.js';
import { SKILL_AUTHORING_RULES } from './skill-authoring.js';

/**
 * Regression tests for the P0-1 #3 / P2-5 gates: a step binding may not relabel a real secret
 * as plain, and a host-owned (not merely prefixed) name is still rejected while common
 * business keys are allowed.
 */
describe('validateEnvBindingKinds', () => {
  const environment = [
    { key: 'FEISHU_WEBHOOK_SECRET', kind: 'secret' as const },
    { key: 'BRAND_NAME', kind: 'plain' as const },
  ];

  it('rejects a plain binding that points at a real secret', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's1',
        patch: { config: { envBindings: { LEAK: { kind: 'plain', ref: 'FEISHU_WEBHOOK_SECRET' } } } },
      } as unknown as GraphMutation,
    ];
    const error = validateEnvBindingKinds(mutations, environment);
    expect(error).not.toBeNull();
    expect(error).toContain('FEISHU_WEBHOOK_SECRET');
    expect(error).toContain('secret');
  });

  it('rejects a secret binding that points at a real plain variable', () => {
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: { id: 's2', config: { envBindings: { X: { kind: 'secret', ref: 'BRAND_NAME' } } } },
      } as unknown as GraphMutation,
    ];
    expect(validateEnvBindingKinds(mutations, environment)).toContain('plain');
  });

  it('rejects a plain binding whose localKey is a real secret even when its ref is plain (R2-P0-1)', () => {
    const env = [
      { key: 'P', kind: 'plain' as const },
      { key: 'S', kind: 'secret' as const },
    ];
    const mutations: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's5',
        patch: { config: { envBindings: { S: { kind: 'plain', ref: 'P' } } } },
      } as unknown as GraphMutation,
    ];
    const error = validateEnvBindingKinds(mutations, env);
    expect(error).not.toBeNull();
    expect(error).toContain('S');
    expect(error).toContain('plain');
  });

  it('allows a matching kind and skips an unknown ref', () => {
    const matching: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's3',
        patch: { config: { envBindings: { S: { kind: 'secret', ref: 'FEISHU_WEBHOOK_SECRET' } } } },
      } as unknown as GraphMutation,
    ];
    expect(validateEnvBindingKinds(matching, environment)).toBeNull();
    const unknownRef: GraphMutation[] = [
      {
        kind: 'updateStep',
        nodeId: 's4',
        patch: { config: { envBindings: { S: { kind: 'plain', ref: 'env.deadbeef' } } } },
      } as unknown as GraphMutation,
    ];
    expect(validateEnvBindingKinds(unknownRef, environment)).toBeNull();
  });
});

describe('validateStepConfigForAgent — business key names (P2-5)', () => {
  it('allows common business secret names such as OPENAI_API_KEY / SECRET_TOKEN / AWS_REGION', () => {
    for (const key of ['OPENAI_API_KEY', 'SECRET_TOKEN', 'AWS_REGION', 'ANTHROPIC_API_KEY']) {
      expect(
        validateStepConfigForAgent({ envBindings: { [key]: { kind: 'plain', ref: key } } }),
      ).toBeNull();
    }
  });

  it('still rejects the literal process.env and exact host-owned names', () => {
    expect(
      validateStepConfigForAgent({ envBindings: { 'process.env': { kind: 'plain', ref: 'x' } } }),
    ).not.toBeNull();
  });
});


describe('step provenance contract (Issue #51)', () => {
  it('documents the skill shape as public-by-default and the fork shape requirements', () => {
    const shapes = GRAPH_MUTATION_SHAPES.join('\n');
    expect(shapes).toMatch(/"kind":"skill".*公共技能.*forkSkillVariant/su);
    expect(shapes).toMatch(/forkSkillVariant.*nodeId 必须已存在.*skillMarkdown 必须非空/su);
    expect(shapes).toMatch(/forkSkillVariant.*scripts.*inputs.*outputs/su);
  });

  it('keeps provenance rules out of the structural hard rules to avoid duplicate prompt entries', () => {
    const rules = GRAPH_MUTATION_HARD_RULES.join('\n');
    expect(rules).not.toContain('三态分流');
    expect(rules).not.toContain('role=meta');
    expect(rules).not.toContain('不得编造 skillId');
    expect(rules).not.toContain('forkSkillVariant');
  });

  it('states the three-way routing, meta isolation, no-invented-skillId and browser wording in the shared provenance rules', () => {
    const rules = STEP_PROVENANCE_RULES.join('\n');
    expect(rules).toContain('步骤来源三态分流与元技能隔离');
    expect(rules).toContain('业务公共步骤直用 vs 微调 fork');
    expect(rules).toContain('直接 addStep');
    expect(rules).toContain('forkSkillVariant');
    expect(rules).toContain('系统元技能（role=meta）默认屏蔽');
    expect(rules).toContain('绝不编造 skillId');
    expect(rules).toContain('若已有精确匹配的业务公共浏览器步骤优先直用');
    expect(rules).toContain('使用通用底板 `browser-agent` 时必须同批 `forkSkillVariant`');
  });

  it('scopes the skill authoring contract to kind:"skill" steps and published packages', () => {
    expect(SKILL_AUTHORING_RULES).not.toContain('every step node is a skill');
    expect(SKILL_AUTHORING_RULES).toContain('kind:"skill"');
    expect(SKILL_AUTHORING_RULES).toContain('kind:"light"');
  });
});

describe('MCP step selection contract (Issue #93)', () => {
  it('addStep(kind:"skill") and updateStep shapes document mcpServers and allowCache', () => {
    const skillShape = GRAPH_MUTATION_SHAPES.find(
      (shape) => shape.includes('"kind":"addStep"') && shape.includes('"kind":"skill"'),
    );
    expect(skillShape).toBeDefined();
    expect(skillShape).toContain('mcpServers');
    expect(skillShape).toContain('allowCache');

    const updateShape = GRAPH_MUTATION_SHAPES.find((shape) => shape.includes('"kind":"updateStep"'));
    expect(updateShape).toBeDefined();
    expect(updateShape).toContain('mcpServers');
    expect(updateShape).toContain('allowCache');
  });

  it('validateMcpMountsShape accepts a well-shaped mount list and a boolean allowCache', () => {
    expect(
      validateMcpMountsShape(
        [{ serverId: 'srv-a' }, { serverId: 'srv-b', allowedTools: ['read'] }],
        true,
        'node',
      ),
    ).toBeNull();
    expect(validateMcpMountsShape(undefined, undefined, 'node')).toBeNull();
  });

  it('validateMcpMountsShape rejects an empty serverId, a bad allowCache and a bad allowedTools', () => {
    expect(validateMcpMountsShape([{ serverId: '' }], undefined, 'node')).toContain('serverId');
    expect(validateMcpMountsShape(undefined, 'yes', 'node')).toContain('allowCache');
    expect(validateMcpMountsShape([{ serverId: 's', allowedTools: [1] }], undefined, 'node')).toContain(
      'allowedTools',
    );
  });
});


describe('itemExecutionMode contract (Issue #157)', () => {
  it('documents itemExecutionMode on addStep and updateStep shapes', () => {
    const shapes = GRAPH_MUTATION_SHAPES.join('\n');
    expect(shapes).toContain('itemExecutionMode');
    const updateShape = GRAPH_MUTATION_SHAPES.find((shape) => shape.includes('"kind":"updateStep"'));
    expect(updateShape).toContain('itemExecutionMode');
  });

  it('validateItemExecutionModeShape accepts parallel/serial and rejects illegal values or config double-writes', () => {
    expect(validateItemExecutionModeShape('parallel', {}, 'node')).toBeNull();
    expect(validateItemExecutionModeShape('serial', {}, 'node')).toBeNull();
    expect(validateItemExecutionModeShape(undefined, {}, 'node')).toBeNull();
    expect(validateItemExecutionModeShape('queued', {}, 'node')).toContain('itemExecutionMode');
    expect(
      validateItemExecutionModeShape(undefined, { itemExecutionMode: 'serial' }, 'node'),
    ).toContain('config.itemExecutionMode');
  });

  it('ITEM_EXECUTION_GUIDANCE states both decision layers, serial explanation and positive/negative examples', () => {
    const guidance = ITEM_EXECUTION_GUIDANCE.join('\n');
    expect(guidance).toContain('何时拆成逐条步骤');
    expect(guidance).toContain('留作单步整体');
    expect(guidance).toContain('同时运行');
    expect(guidance).toContain('依次逐条');
    expect(guidance).toContain('fanout: "element"');
    expect(guidance).toContain('itemExecutionMode');
    expect(guidance).toContain('list → single');
    expect(guidance).toContain('whole');
    expect(guidance).toContain('建图说明');
    expect(guidance).toContain('发评论');
    expect(guidance).toContain('验证码');
    expect(guidance).toContain('config.itemExecutionMode');
  });

  it('keeps input hash and step-definition fingerprint unchanged across parallel/serial', () => {
    const base: StepNode = {
      id: 's1',
      nodeType: 'step',
      label: 'S',
      kind: 'skill',
      executionTier: 'fast',
      skillRef: { skillId: 'writer', skillVersion: '1.0.0' },
      inputs: [],
      outputs: [],
      config: { tone: 'warm' },
    };
    const hashOf = (node: StepNode): string =>
      computeInputHash({
        upstreamArtifactHashes: ['up'],
        sourceIdentity: stepSourceIdentity(node),
        nodeConfig: effectiveNodeConfig(node),
        blackboardContentHash: 'bb',
        humanRevisionInstructions: [],
        loopIteration: 0,
      });
    const parallel: StepNode = { ...base, itemExecutionMode: 'parallel' };
    const serial: StepNode = { ...base, itemExecutionMode: 'serial' };
    expect(hashOf(serial)).toBe(hashOf(parallel));
    expect(hashOf(serial)).toBe(hashOf(base));
    expect(computeStepDefinitionFingerprint(serial)).toBe(
      computeStepDefinitionFingerprint(parallel),
    );
    expect(computeStepDefinitionFingerprint(serial)).toBe(computeStepDefinitionFingerprint(base));
  });
});
