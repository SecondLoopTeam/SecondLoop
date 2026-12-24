import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, FieldKind, GraphIR, GraphMutation, StepNode, WorkbenchState } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { SkillEvolutionGateError } from './skill-evolve-guard.js';
import { mutateDraft, undoDraft } from './workbench-routes.js';

const validMarkdown = (body: string): string =>
  ['---', 'name: scraper', 'description: 抓取', '---', '', body].join('\n');

const jsonPort = (slot: string, requiredFields?: Record<string, FieldKind>) => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'json' as const, cardinality: 'single' as const, ...(requiredFields === undefined ? {} : { requiredFields }) },
});

function lightStep(outputs: StepNode['outputs']): StepNode {
  return {
    id: 's',
    nodeType: 'step',
    label: '抓取',
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: 'x' },
    inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    outputs,
    config: {},
  };
}

function variantStep(scripts: Record<string, string> = {}, outputs?: StepNode['outputs']): StepNode {
  const ports = outputs ?? [jsonPort('out', { title: 'string', videos: 'array' })];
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
        skillMarkdown: validMarkdown('# body'),
        scripts,
        inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        outputs: ports,
      },
    },
    inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
    outputs: ports,
    config: {},
  };
}

const OUT: ArtifactNode = {
  id: 'a',
  nodeType: 'artifact',
  label: '产物',
  dataType: { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } },
};

function makeGraph(step: StepNode, artifact: ArtifactNode = OUT): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'entry', nodeType: 'artifact', label: '入口', dataType: { media: 'markdown', cardinality: 'single' }, sourceInput: { value: 'x' } },
      step,
      artifact,
    ],
    edges: [
      { id: 'e1', source: 'entry', target: 's', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 's', target: 'a', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ] satisfies BipartiteEdge[],
  };
}

interface Harness {
  deps: Dependencies;
  saved: WorkbenchState[];
}

function harness(graph: GraphIR, initialRevision = 1): Harness {
  const saved: WorkbenchState[] = [];
  const history: WorkbenchState[] = [];
  let current: WorkbenchState = {
    graph,
    blackboard: { version: 1, contentHash: 'bb', entries: {}, assetUris: {} },
    positions: {},
    revision: initialRevision,
    canUndo: false,
    canRedo: false,
  };
  const workbench = {
    async load() {
      return current;
    },
    async save(params: { baseRevision: number; graph: GraphIR; blackboard: WorkbenchState['blackboard'] }) {
      if (params.baseRevision !== current.revision) {
        return { ok: false as const, revision: current.revision };
      }
      history.push(current);
      current = { ...current, graph: params.graph, blackboard: params.blackboard, revision: current.revision + 1 };
      saved.push(current);
      return { ok: true as const, revision: current.revision, canUndo: true, canRedo: false };
    },
    async canUndo() {
      return history.length > 0;
    },
    async canRedo() {
      return false;
    },
    async undo() {
      const restored = history.pop();
      if (restored === undefined) return { ok: false as const, revision: current.revision, canUndo: false, canRedo: false };
      current = restored;
      return {
        ok: true as const,
        revision: current.revision,
        restored: { graph: current.graph, blackboard: current.blackboard },
        canUndo: history.length > 0,
        canRedo: true,
      };
    },
  };
  const workflows = { async latest() { return { workspaceId: 'ws-test', graphId: 'g', name: 'g' }; } };
  const deps = { config: { workspaceId: 'ws-test' }, workbench, workflows } as unknown as Dependencies;
  return { deps, saved };
}

const ADD_FIELDS: Extract<GraphMutation, { kind: 'updateStep' }> = {
  kind: 'updateStep',
  nodeId: 's',
  patch: { outputs: [jsonPort('out', { title: 'string', videos: 'array', 'videos[].link': 'string' })] },
};

function syncGraph(): GraphIR {
  return makeGraph(lightStep([jsonPort('out', { title: 'string', videos: 'array' })]));
}

describe('mutateDraft deterministic field sync (Issue #83 2A)', () => {
  it('auto-fills the adjacent artifact in the same save and reports autoSynced', async () => {
    const { deps, saved } = harness(syncGraph());
    const result = await mutateDraft(deps, { mutations: [ADD_FIELDS], baseRevision: 1 });
    expect(saved).toHaveLength(1);
    expect(result.revision).toBe(2);
    expect(result.autoSynced).toEqual([{ artifactId: 'a', fields: ['videos[].link'] }]);
    const artifact = result.graph.nodes.find((node) => node.id === 'a') as ArtifactNode;
    expect(artifact.dataType.requiredFields).toEqual({ title: 'string', 'videos[].link': 'string' });
  });

  it('one undo restores both the step and the auto-synced artifact', async () => {
    const { deps } = harness(syncGraph());
    const result = await mutateDraft(deps, { mutations: [ADD_FIELDS], baseRevision: 1 });
    expect(result.revision).toBe(2);
    const undone = await undoDraft(deps, 2);
    const artifact = undone.graph.nodes.find((node) => node.id === 'a') as ArtifactNode;
    expect(artifact.dataType.requiredFields).toEqual({ title: 'string' });
  });

  it('a dry run reports the sync but persists nothing', async () => {
    const { deps, saved } = harness(syncGraph());
    const result = await mutateDraft(deps, { mutations: [ADD_FIELDS], baseRevision: 1, dryRun: true });
    expect(result.autoSynced).toEqual([{ artifactId: 'a', fields: ['videos[].link'] }]);
    expect(saved).toHaveLength(0);
  });

  it('does not auto-fill when the edit removes/renames an output field', async () => {
    const graph = makeGraph(
      lightStep([jsonPort('out', { title: 'string', videos: 'array' })]),
      { ...OUT, dataType: { media: 'json', cardinality: 'single', requiredFields: { title: 'string', videos: 'array' } } },
    );
    const { deps } = harness(graph);
    const result = await mutateDraft(deps, {
      mutations: [{ kind: 'updateStep', nodeId: 's', patch: { outputs: [jsonPort('out', { title: 'string' })] } }],
      baseRevision: 1,
    });
    expect(result.autoSynced).toBeUndefined();
  });

  it('does not auto-fill on a media/cardinality change', async () => {
    const { deps } = harness(syncGraph());
    const result = await mutateDraft(deps, {
      mutations: [
        {
          kind: 'updateStep',
          nodeId: 's',
          patch: {
            outputs: [{ slot: 'out', label: 'out', required: true, dataType: { media: 'markdown', cardinality: 'single', requiredFields: { title: 'string', videos: 'array', extra: 'string' } } }],
          },
        },
      ],
      baseRevision: 1,
    });
    expect(result.autoSynced).toBeUndefined();
  });

  it('keeps step.outputs in lockstep when only patch.variant changes the ports (P2-R2 #3)', async () => {
    const graph = makeGraph(variantStep({}, [jsonPort('out', { title: 'string' })]), {
      ...OUT,
      dataType: { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } },
    });
    const { deps } = harness(graph);
    const newOutputs = [jsonPort('out', { title: 'string', extra: 'string' })];
    const result = await mutateDraft(deps, {
      mutations: [
        {
          kind: 'updateStep',
          nodeId: 's',
          patch: {
            variant: {
              baseSkillId: 'scraper',
              baseSkillVersion: '1.0.0',
              variantId: 's-variant',
              skillMarkdown: validMarkdown('# body'),
              scripts: {},
              inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
              outputs: newOutputs,
            },
          },
        },
      ],
      baseRevision: 1,
    });
    const step = result.graph.nodes.find((node) => node.id === 's') as StepNode;
    expect(step.outputs).toEqual(newOutputs);
    expect(step.skillRef?.variant?.outputs).toEqual(newOutputs);
    const artifact = result.graph.nodes.find((node) => node.id === 'a') as ArtifactNode;
    expect(artifact.dataType.requiredFields).toEqual({ title: 'string', extra: 'string' });
  });
});

describe('mutateDraft script patches + static gate (Issue #83 2A)', () => {
  function variantGraph(scripts: Record<string, string>): GraphIR {
    return makeGraph(variantStep(scripts));
  }

  it('merges a filename patch, preserving unmentioned scripts', async () => {
    const { deps } = harness(variantGraph({ 'a.mjs': 'export const a = 1;', 'keep.mjs': 'export const k = 2;' }));
    const result = await mutateDraft(deps, {
      mutations: [{ kind: 'forkSkillVariant', nodeId: 's', skillMarkdown: validMarkdown('# new body') }],
      scriptsPatches: [{ nodeId: 's', upsert: { 'a.mjs': 'export const a = 3;' } }],
      baseRevision: 1,
    });
    const step = result.graph.nodes.find((node) => node.id === 's') as StepNode;
    expect(step.skillRef?.variant?.scripts).toEqual({
      'a.mjs': 'export const a = 3;',
      'keep.mjs': 'export const k = 2;',
    });
  });

  it('blocks a syntax error in a patched script and never writes', async () => {
    const { deps, saved } = harness(variantGraph({ 'a.mjs': 'export const a = 1;' }));
    await expect(
      mutateDraft(deps, {
        mutations: [{ kind: 'forkSkillVariant', nodeId: 's', skillMarkdown: validMarkdown('# body') }],
        scriptsPatches: [{ nodeId: 's', upsert: { 'a.mjs': 'const broken = ;' } }],
        baseRevision: 1,
      }),
    ).rejects.toBeInstanceOf(SkillEvolutionGateError);
    expect(saved).toHaveLength(0);
  });

  it('gates an addStep that carries a private variant with bad scripts (P0-1)', async () => {
    const { deps, saved } = harness(syncGraph());
    const badStep: StepNode = variantStep({ 'x.mjs': 'const broken = ;' });
    badStep.id = 's-new';
    const mutation: GraphMutation = { kind: 'addStep', node: badStep };
    await expect(mutateDraft(deps, { mutations: [mutation], baseRevision: 1 })).rejects.toBeInstanceOf(
      SkillEvolutionGateError,
    );
    expect(saved).toHaveLength(0);
  });

  it('lets an addStep with a clean private variant through', async () => {
    const { deps, saved } = harness(syncGraph());
    const goodStep: StepNode = variantStep({ 'x.mjs': 'export const x = 1;' });
    goodStep.id = 's-new';
    const result = await mutateDraft(deps, {
      mutations: [{ kind: 'addStep', node: goodStep }],
      baseRevision: 1,
    });
    expect(saved).toHaveLength(1);
    expect(result.graph.nodes.some((node) => node.id === 's-new')).toBe(true);
  });

  it('gates updateStep.patch.variant that carries scripts directly', async () => {
    const { deps } = harness(variantGraph({ 'a.mjs': 'export const a = 1;' }));
    const result = await mutateDraft(deps, {
      mutations: [
        {
          kind: 'updateStep',
          nodeId: 's',
          patch: {
            variant: {
              baseSkillId: 'scraper',
              baseSkillVersion: '1.0.0',
              variantId: 's-variant',
              skillMarkdown: validMarkdown('# new'),
              scripts: { 'a.mjs': 'export const a = 9;' },
              inputs: [{ slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
              outputs: [jsonPort('out', { title: 'string', videos: 'array' })],
            },
          },
        },
      ],
      baseRevision: 1,
    });
    const step = result.graph.nodes.find((node) => node.id === 's') as StepNode;
    expect(step.skillRef?.variant?.scripts).toEqual({ 'a.mjs': 'export const a = 9;' });
  });

  it('synthesizes a fork for a script-only patch on a node that already has a variant', async () => {
    const { deps } = harness(variantGraph({ 'a.mjs': 'export const a = 1;', 'keep.mjs': 'export const k = 2;' }));
    const result = await mutateDraft(deps, {
      mutations: [],
      scriptsPatches: [{ nodeId: 's', upsert: { 'a.mjs': 'export const a = 5;' } }],
      baseRevision: 1,
    });
    const step = result.graph.nodes.find((node) => node.id === 's') as StepNode;
    expect(step.skillRef?.variant?.skillMarkdown).toBe(validMarkdown('# body'));
    expect(step.skillRef?.variant?.scripts).toEqual({
      'a.mjs': 'export const a = 5;',
      'keep.mjs': 'export const k = 2;',
    });
  });

  it('rejects a scriptsPatch that conflicts with explicit scripts', async () => {
    const { deps } = harness(variantGraph({}));
    await expect(
      mutateDraft(deps, {
        mutations: [{ kind: 'forkSkillVariant', nodeId: 's', skillMarkdown: validMarkdown('# body'), scripts: { 'x.mjs': 'x' } }],
        scriptsPatches: [{ nodeId: 's', upsert: { 'y.mjs': 'y' } }],
        baseRevision: 1,
      }),
    ).rejects.toThrow(/冲突/u);
  });
});
