import { describe, expect, it } from 'vitest';
import type { GraphIR, GraphMutation, StepNode } from '@secondloop/core';
import { applyScriptsPatches, mergeScriptsPatch, variantGateCandidates } from './linkage-scripts.js';

function stepWithScripts(scripts: Record<string, string>): StepNode {
  return {
    id: 's',
    nodeType: 'step',
    label: '抓取',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId: 'scraper',
      skillVersion: '1.0.0',
      variant: {
        baseSkillId: 'scraper',
        baseSkillVersion: '1.0.0',
        variantId: 's-variant',
        skillMarkdown: '# body',
        scripts,
        inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'text', cardinality: 'single' } }],
        outputs: [],
      },
    },
    inputs: [],
    outputs: [],
    config: {},
  };
}

function lightStep(): StepNode {
  return {
    id: 's',
    nodeType: 'step',
    label: '轻量',
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: 'x' },
    inputs: [],
    outputs: [],
    config: {},
  };
}

function graphWith(node: StepNode): GraphIR {
  return { graphId: 'g', version: 1, blackboardSchemaVersion: 1, nodes: [node], edges: [] };
}

describe('mergeScriptsPatch', () => {
  it('keeps unmentioned files, deletes explicitly, and upserts overrides', () => {
    const merged = mergeScriptsPatch(
      { 'resolve_account.mjs': 'R', 'build_report.mjs': 'B', 'keep.md': 'K' },
      { delete: ['resolve_account.mjs'], upsert: { 'build_report.mjs': 'B2', 'new.mjs': 'N' } },
    );
    expect(merged).toEqual({ 'build_report.mjs': 'B2', 'keep.md': 'K', 'new.mjs': 'N' });
  });

  it('applies delete-then-upsert so a name in both ends up present with the upsert source', () => {
    const merged = mergeScriptsPatch({ 'a.mjs': 'old' }, { delete: ['a.mjs'], upsert: { 'a.mjs': 'new' } });
    expect(merged).toEqual({ 'a.mjs': 'new' });
  });
});

describe('applyScriptsPatches', () => {
  it('merges a filename patch onto the current variant scripts, preserving unmentioned files', () => {
    const graph = graphWith(
      stepWithScripts({ 'resolve_account.mjs': 'R', 'build_report.mjs': 'B', 'keep.md': 'K' }),
    );
    const mutations: GraphMutation[] = [
      { kind: 'forkSkillVariant', nodeId: 's', skillMarkdown: '# new body' },
    ];
    const resolved = applyScriptsPatches(mutations, [{ nodeId: 's', upsert: { 'build_report.mjs': 'B2' } }], graph);
    const fork = resolved[0] as Extract<GraphMutation, { kind: 'forkSkillVariant' }>;
    expect(fork.scripts).toEqual({ 'resolve_account.mjs': 'R', 'build_report.mjs': 'B2', 'keep.md': 'K' });
    expect((mutations[0] as Extract<GraphMutation, { kind: 'forkSkillVariant' }>).scripts).toBeUndefined();
  });

  it('synthesizes a fork (preserving skillMarkdown/ports) for a script-only patch when the node has a variant', () => {
    const graph = graphWith(stepWithScripts({ 'a.mjs': 'A' }));
    const resolved = applyScriptsPatches([], [{ nodeId: 's', upsert: { 'a.mjs': 'A2' } }], graph);
    const fork = resolved[0] as Extract<GraphMutation, { kind: 'forkSkillVariant' }>;
    expect(fork.kind).toBe('forkSkillVariant');
    expect(fork.skillMarkdown).toBe('# body');
    expect(fork.scripts).toEqual({ 'a.mjs': 'A2' });
    expect(fork.outputs).toEqual([]);
  });

  it('rejects a scriptsPatch that conflicts with explicit scripts in the same batch', () => {
    const graph = graphWith(stepWithScripts({}));
    const mutations: GraphMutation[] = [
      { kind: 'forkSkillVariant', nodeId: 's', skillMarkdown: '# b', scripts: { 'x.mjs': 'X' } },
    ];
    expect(() =>
      applyScriptsPatches(mutations, [{ nodeId: 's', upsert: { 'y.mjs': 'Y' } }], graph),
    ).toThrow(/冲突/u);
  });

  it('rejects duplicate patches, ambiguous multi-variant writes, and a patch on a variant-less node', () => {
    const graph = graphWith(stepWithScripts({}));
    expect(() =>
      applyScriptsPatches([], [{ nodeId: 's', upsert: {} }, { nodeId: 's', upsert: {} }], graph),
    ).toThrow(/重复/u);

    const twoForks: GraphMutation[] = [
      { kind: 'forkSkillVariant', nodeId: 's', skillMarkdown: '# a' },
      { kind: 'forkSkillVariant', nodeId: 's', skillMarkdown: '# b' },
    ];
    expect(() =>
      applyScriptsPatches(twoForks, [{ nodeId: 's', upsert: { 'a.mjs': 'A' } }], graph),
    ).toThrow(/多次/u);

    const lightGraph = graphWith(lightStep());
    expect(() =>
      applyScriptsPatches([], [{ nodeId: 's', upsert: { 'a.mjs': 'A' } }], lightGraph),
    ).toThrow(/必须与同一批/u);
  });

  it('synthesized fork inherits the batch updateStep latest ports, not the old variant ports (P0-2)', () => {
    const graph = graphWith(stepWithScripts({ 'a.mjs': 'A' }));
    const newOutputs = [
      {
        slot: 'out',
        label: 'Out',
        required: true as const,
        dataType: { media: 'json' as const, cardinality: 'single' as const, requiredFields: { 'videos[].link': 'string' as const } },
      },
    ];
    const resolved = applyScriptsPatches(
      [{ kind: 'updateStep', nodeId: 's', patch: { outputs: newOutputs } }],
      [{ nodeId: 's', upsert: { 'a.mjs': 'A2' } }],
      graph,
    );
    const fork = resolved.find(
      (mutation): mutation is Extract<GraphMutation, { kind: 'forkSkillVariant' }> =>
        mutation.kind === 'forkSkillVariant',
    );
    expect(fork?.outputs).toEqual(newOutputs);
    expect(fork?.scripts).toEqual({ 'a.mjs': 'A2' });
  });

  it('preserves existing scripts on an updateStep.patch.variant that omits scripts when a patch exists (P0-1 safety net)', () => {
    const graph = graphWith(stepWithScripts({ 'keep.mjs': 'K' }));
    const variant = {
      baseSkillId: 'scraper',
      baseSkillVersion: '1.0.0',
      variantId: 's-variant',
      skillMarkdown: '# new',
      inputs: [],
      outputs: [],
    };
    const resolved = applyScriptsPatches(
      [{ kind: 'updateStep', nodeId: 's', patch: { variant } }],
      [{ nodeId: 's', upsert: { 'new.mjs': 'N' } }],
      graph,
    );
    const update = resolved[0] as Extract<GraphMutation, { kind: 'updateStep' }>;
    expect((update.patch.variant as { scripts?: unknown }).scripts).toEqual({
      'keep.mjs': 'K',
      'new.mjs': 'N',
    });
  });
});

describe('variantGateCandidates (P2-4 shared extractor)', () => {
  it('includes an addStep private variant', () => {
    const step = stepWithScripts({ 'a.mjs': 'A' });
    const graph = graphWith(step);
    const candidates = variantGateCandidates(graph, [
      { kind: 'addStep', node: { ...step, id: 'new' } },
    ]);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.nodeId).toBe('new');
    expect(candidates[0]?.proposed.scripts).toEqual({ 'a.mjs': 'A' });
  });
});
