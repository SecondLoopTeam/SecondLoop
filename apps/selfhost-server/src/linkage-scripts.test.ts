import { describe, expect, it } from 'vitest';
import type { GraphIR, GraphMutation, StepNode } from '@secondloop/core';
import { applyScriptsPatches, mergeScriptsPatch } from './linkage-scripts.js';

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
        inputs: [],
        outputs: [],
      },
    },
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
    // The input batch is not mutated in place.
    expect((mutations[0] as Extract<GraphMutation, { kind: 'forkSkillVariant' }>).scripts).toBeUndefined();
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

  it('rejects duplicate patches for one node and patches without a variant-writing mutation', () => {
    const graph = graphWith(stepWithScripts({}));
    expect(() =>
      applyScriptsPatches([], [{ nodeId: 's', upsert: {} }, { nodeId: 's', upsert: {} }], graph),
    ).toThrow(/重复/u);
    expect(() => applyScriptsPatches([], [{ nodeId: 's', upsert: { 'a.mjs': 'A' } }], graph)).toThrow(
      /必须与同一批/u,
    );
  });
});
