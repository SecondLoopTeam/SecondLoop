import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, FieldKind, GraphIR, StepNode } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { resolveRerunGraph } from './routes.js';

function port(slot: string, media: 'markdown' | 'json' | 'image', cardinality: 'single' | 'list' = 'single') {
  return { slot, label: slot, required: true, dataType: { media, cardinality } };
}

function step(id: string, outMedia: 'markdown' | 'json' | 'image' = 'markdown'): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: 'x' },
    inputs: [port('in', 'markdown')],
    outputs: [port('out', outMedia)],
    config: {},
  };
}

function artifact(id: string, requiredFields?: Record<string, FieldKind>): ArtifactNode {
  return {
    id,
    nodeType: 'artifact',
    label: id,
    dataType: { media: 'markdown', cardinality: 'single', ...(requiredFields === undefined ? {} : { requiredFields }) },
  };
}

/** a-src -> s1 -> a1 -> s2 -> a2. */
function chain(options: { s1Media?: 'markdown' | 'image'; a1Fields?: Record<string, FieldKind>; a2Fields?: Record<string, FieldKind> } = {}): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'a-src', nodeType: 'artifact', label: 'src', dataType: { media: 'markdown', cardinality: 'single' }, sourceInput: { value: 'x' } },
      step('s1', options.s1Media ?? 'markdown'),
      artifact('a1', options.a1Fields),
      step('s2', 'markdown'),
      artifact('a2', options.a2Fields),
    ],
    edges: [
      { id: 'e0', source: 'a-src', target: 's1', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e1', source: 's1', target: 'a1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e2', source: 'a1', target: 's2', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e3', source: 's2', target: 'a2', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ] satisfies BipartiteEdge[],
  };
}

function deps(snapshot: GraphIR, draft: GraphIR | null): Dependencies {
  const row = { id: 'run-1', workspaceId: 'ws', graphId: 'g', graphSnapshot: snapshot };
  const db = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }),
  };
  const workbench = {
    load: async () =>
      draft === null ? null : { graph: draft, blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} }, positions: {}, revision: 9 },
  };
  return { config: { workspaceId: 'ws' }, db, workbench } as unknown as Dependencies;
}

describe('resolveRerunGraph artifact dataType sync (Issue #83 P1-4)', () => {
  it('scope:single syncs only the seed step direct product, not a farther downstream artifact', async () => {
    const snapshot = chain();
    const draft = chain({ a1Fields: { x: 'string' }, a2Fields: { y: 'string' } });
    const result = await resolveRerunGraph(deps(snapshot, draft), { sourceRunId: 'run-1', nodeId: 'a1', scope: 'single' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    const a1 = result.graph.nodes.find((node) => node.id === 'a1') as ArtifactNode;
    const a2 = result.graph.nodes.find((node) => node.id === 'a2') as ArtifactNode;
    expect(a1.dataType.requiredFields).toEqual({ x: 'string' });
    // a2 belongs to s2 which is NOT re-run in single scope — keep the snapshot bytes.
    expect(a2.dataType.requiredFields).toBeUndefined();
  });

  it('scope:downstream syncs the whole data-downstream artifact closure', async () => {
    const snapshot = chain();
    const draft = chain({ a1Fields: { x: 'string' }, a2Fields: { y: 'string' } });
    const result = await resolveRerunGraph(deps(snapshot, draft), { sourceRunId: 'run-1', nodeId: 'a1', scope: 'downstream' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    const a2 = result.graph.nodes.find((node) => node.id === 'a2') as ArtifactNode;
    expect(a2.dataType.requiredFields).toEqual({ y: 'string' });
  });

  it('refuses a rerun when a replaced step port changes media/cardinality', async () => {
    const snapshot = chain();
    const draft = chain({ s1Media: 'image' });
    const result = await resolveRerunGraph(deps(snapshot, draft), { sourceRunId: 'run-1', nodeId: 'a1', scope: 'downstream' });
    expect(result.status).toBe('step_ports_changed');
  });

  it('never brings a draft-added artifact node into the old run snapshot', async () => {
    const snapshot = chain();
    const draft = chain();
    draft.nodes.push(artifact('extra'));
    const result = await resolveRerunGraph(deps(snapshot, draft), { sourceRunId: 'run-1', nodeId: 'a1', scope: 'downstream' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.graph.nodes.map((node) => node.id).sort()).toEqual(snapshot.nodes.map((node) => node.id).sort());
  });

  it('refuses a rerun when a closure artifact itself changes media/cardinality (P2-R2 #4)', async () => {
    const snapshot = chain();
    const draft = chain();
    // Only the artifact's own media drifts — the steps' ports stay identical.
    const a1 = draft.nodes.find((node) => node.id === 'a1') as ArtifactNode;
    a1.dataType = { ...a1.dataType, media: 'image' };
    const result = await resolveRerunGraph(deps(snapshot, draft), { sourceRunId: 'run-1', nodeId: 'a1', scope: 'downstream' });
    expect(result.status).toBe('step_ports_changed');
  });

  it('uses the same loop-aware closure for artifacts as for steps (P2-R2 #4)', async () => {
    // a-src -> s1 -> a1 -> s2 -> a2, plus a loop back-edge s2 -> a1.
    const build = (a1Fields?: Record<string, FieldKind>): GraphIR => {
      const base = chain(a1Fields === undefined ? {} : { a1Fields });
      base.edges.push({
        id: 'loop',
        source: 's2',
        target: 'a1',
        direction: 'step_to_artifact',
        slot: 'out',
        kind: 'loop',
      } as BipartiteEdge);
      return base;
    };
    const snapshot = build();
    const draft = build({ x: 'string' });
    // Rerunning from a2 targets its producer s2; the loop back-edge pulls a1 into the same
    // closure the step set uses, so a1's dataType is refreshed instead of going stale.
    const result = await resolveRerunGraph(deps(snapshot, draft), { sourceRunId: 'run-1', nodeId: 'a2', scope: 'downstream' });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    const a1 = result.graph.nodes.find((node) => node.id === 'a1') as ArtifactNode;
    expect(a1.dataType.requiredFields).toEqual({ x: 'string' });
  });
});
