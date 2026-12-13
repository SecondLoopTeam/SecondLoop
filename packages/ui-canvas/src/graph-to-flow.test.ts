import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  DataTypeSpec,
  GraphIR,
  PortSpec,
  StepNode,
} from '@secondloop/core';
import {
  ARTIFACT_NODE_TYPE,
  STEP_NODE_TYPE,
  edgeTypeState,
  emptyHighlight,
  flowNodesToPositions,
  graphToFlow,
  highlightFromDiff,
} from './graph-to-flow.js';
import type { ArtifactFlowData, StepFlowData } from './graph-to-flow.js';

/**
 * These run under Node with no DOM.
 *
 * The canvas has no DOM test environment (adding one would mean a new dependency), so
 * every rule worth asserting lives in a pure function and is tested through it.
 */

function port(slot: string, dataType: DataTypeSpec): PortSpec {
  return { slot, label: slot, required: true, dataType };
}

function artifact(id: string, dataType: DataTypeSpec, overrides: Partial<ArtifactNode> = {}): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType, ...overrides };
}

function step(id: string, overrides: Partial<StepNode> = {}): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'fast',
    skillRef: { skillId: `skill-${id}`, skillVersion: '1.0.0' },
    inputs: [port('source', { media: 'markdown', cardinality: 'single' })],
    outputs: [port('card', { media: 'image', cardinality: 'single' })],
    config: {},
    budget: { maxSteps: 15, maxTokens: 100_000, timeoutSec: 180 },
    ...overrides,
  };
}

function edge(
  id: string,
  source: string,
  target: string,
  slot: string,
  kind: BipartiteEdge['kind'] = 'data',
): BipartiteEdge {
  return { id, source, target, slot, kind, direction: 'artifact_to_step' };
}

function graph(overrides: Partial<GraphIR> = {}): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    nodes: [],
    edges: [],
    blackboardSchemaVersion: 1,
    ...overrides,
  };
}

function artifactData(data: unknown): ArtifactFlowData {
  return data as ArtifactFlowData;
}

function stepData(data: unknown): StepFlowData {
  return data as StepFlowData;
}

describe('graphToFlow', () => {
  it('emits one node per graph node with the bipartite node type', () => {
    const g = graph({
      nodes: [
        artifact('brief', { media: 'markdown', cardinality: 'single' }),
        step('render'),
        artifact('card', { media: 'image', cardinality: 'single' }),
      ],
    });
    const { nodes } = graphToFlow(g, {});
    expect(nodes.map((node) => node.id)).toEqual(['brief', 'render', 'card']);
    expect(nodes.map((node) => node.type)).toEqual([
      ARTIFACT_NODE_TYPE,
      STEP_NODE_TYPE,
      ARTIFACT_NODE_TYPE,
    ]);
  });

  it('uses the stored position and falls back to a deterministic grid when it is missing', () => {
    const g = graph({ nodes: [artifact('a', { media: 'text', cardinality: 'single' }), step('b')] });
    const stored = graphToFlow(g, { a: { x: 40, y: 60 } });
    expect(stored.nodes[0]?.position).toEqual({ x: 40, y: 60 });

    const first = graphToFlow(g, {}).nodes.map((node) => node.position);
    const second = graphToFlow(g, {}).nodes.map((node) => node.position);
    // Deterministic: the same graph with no positions always lands in the same place,
    // otherwise a draft would rearrange itself on every reload.
    expect(first).toEqual(second);
    expect(first[0]).not.toEqual(first[1]);
  });

  it('marks the artifacts with no incoming edge as entries, without an entryNodeIds field', () => {
    const g = graph({
      nodes: [
        artifact('brief', { media: 'markdown', cardinality: 'single' }),
        step('render'),
        artifact('card', { media: 'image', cardinality: 'single' }),
      ],
      edges: [edge('e1', 'brief', 'render', 'source'), edge('e2', 'render', 'card', 'card')],
    });
    const { nodes } = graphToFlow(g, {});
    expect(artifactData(nodes[0]?.data).entry).toBe(true);
    expect(artifactData(nodes[2]?.data).entry).toBe(false);
  });

  it('paints an image -> markdown port as incompatible and reports why', () => {
    const g = graph({
      nodes: [
        artifact('cover', { media: 'image', cardinality: 'single' }),
        step('writer', {
          inputs: [port('source', { media: 'markdown', cardinality: 'single' })],
        }),
      ],
      edges: [edge('e1', 'cover', 'writer', 'source')],
    });
    const { edges, nodes } = graphToFlow(g, {});
    expect(edges[0]?.data?.typeState).toBe('incompatible');
    expect(edges[0]?.data?.diagnostics.length).toBeGreaterThan(0);
    // The run-blocking state must be visibly different from a plain red-free edge: it is
    // thicker and dashed as well as red.
    expect(edges[0]?.style?.stroke).toBe('var(--sl-danger)');
    expect(edges[0]?.style?.strokeWidth).toBe(3);
    expect(edges[0]?.style?.strokeDasharray).toBeDefined();
    expect(artifactData(nodes[0]?.data).typeState).toBe('incompatible');
    expect(stepData(nodes[1]?.data).typeState).toBe('incompatible');
  });

  it('paints a matching connection as valid and a missing-field connection as warning', () => {
    const g = graph({
      nodes: [
        artifact('note', { media: 'json', cardinality: 'single' }),
        step('cover', {
          inputs: [
            port('note', {
              media: 'json',
              cardinality: 'single',
              requiredFields: { coverPrompt: 'string' },
            }),
          ],
        }),
      ],
      edges: [edge('e1', 'note', 'cover', 'note')],
    });
    expect(graphToFlow(g, {}).edges[0]?.data?.typeState).toBe('warning');

    const declared = graph({
      nodes: [
        artifact('note', {
          media: 'json',
          cardinality: 'single',
          requiredFields: { coverPrompt: 'string' },
        }),
        step('cover', {
          inputs: [
            port('note', {
              media: 'json',
              cardinality: 'single',
              requiredFields: { coverPrompt: 'string' },
            }),
          ],
        }),
      ],
      edges: [edge('e1', 'note', 'cover', 'note')],
    });
    expect(graphToFlow(declared, {}).edges[0]?.data?.typeState).toBe('valid');
  });

  it('keeps the edge kind as the line style and the type state as the colour', () => {
    const g = graph({
      nodes: [
        artifact('a', { media: 'markdown', cardinality: 'single' }),
        step('b'),
        artifact('c', { media: 'image', cardinality: 'single' }),
      ],
      edges: [
        edge('data', 'a', 'b', 'source', 'data'),
        edge('branch', 'a', 'b', 'source', 'branch'),
        edge('loop', 'b', 'c', 'card', 'loop'),
        edge('prune', 'a', 'b', 'source', 'prune'),
      ],
    });
    const byId = new Map(graphToFlow(g, {}).edges.map((entry) => [entry.id, entry]));
    // Solid data edge carries no dash at all; each other kind has its own.
    expect(byId.get('data')?.style?.strokeDasharray).toBeUndefined();
    expect(byId.get('branch')?.style?.strokeDasharray).toBe('7 4');
    expect(byId.get('loop')?.style?.strokeDasharray).toBe('3 5');
    expect(byId.get('prune')?.style?.strokeDasharray).toBe('4 4');
    // A loop edge points backwards, so its arrowhead is at the source.
    expect(byId.get('loop')?.markerStart).toBeDefined();
    expect(byId.get('loop')?.markerEnd).toBeUndefined();
    // All four are valid, so all four share the valid colour.
    expect(new Set([...byId.values()].map((entry) => entry.style?.stroke))).toEqual(
      new Set(['var(--sl-success)']),
    );
  });

  it('reports an edge whose step no longer declares the slot as incompatible', () => {
    const g = graph({
      nodes: [
        artifact('a', { media: 'markdown', cardinality: 'single' }),
        step('b', { inputs: [] }),
      ],
      edges: [edge('e1', 'a', 'b', 'source')],
    });
    expect(edgeTypeState(g, g.edges[0]!).state).toBe('incompatible');
    expect(graphToFlow(g, {}).edges[0]?.data?.diagnostics[0]).toContain('no longer declares');
  });

  it('draws a node a pending diff would delete as a non-interactive ghost', () => {
    const base = graph({
      nodes: [
        artifact('a', { media: 'text', cardinality: 'single' }),
        step('b'),
      ],
      edges: [edge('e1', 'a', 'b', 'source')],
    });
    const removed = base.nodes[1]!;
    const { nodes, edges } = graphToFlow(base, {}, {
      highlight: {
        ...emptyHighlight(),
        removedNodes: [removed],
        removedEdges: base.edges,
      },
    });

    // Exactly one node with that id: a ghost appended beside the live card would leave two
    // React Flow nodes sharing an id, and the live one would win.
    expect(nodes.filter((node) => node.id === 'b')).toHaveLength(1);
    const ghost = nodes.find((node) => node.id === 'b');
    expect(ghost?.className).toContain('slc-node--removed');
    expect(stepData(ghost?.data).ghost).toBe(true);
    expect(ghost?.draggable).toBe(false);
    expect(ghost?.connectable).toBe(false);
    expect(edges.find((entry) => entry.id === 'e1')?.data?.ghost).toBe(true);
  });

  it('draws a node a pending diff would add, with the type state of the edges it would get', () => {
    const base = graph({
      nodes: [artifact('cover', { media: 'image', cardinality: 'single' })],
    });
    const added = step('writer', {
      inputs: [port('upstream', { media: 'markdown', cardinality: 'single' })],
    });
    const addedEdge = edge('e2', 'cover', 'writer', 'upstream');
    const { nodes, edges } = graphToFlow(base, {}, {
      highlight: { ...emptyHighlight(), addedNodes: [added], addedEdges: [addedEdge] },
    });

    const writer = nodes.find((node) => node.id === 'writer');
    expect(writer?.className).toContain('slc-node--added');
    // The node is not in the saved graph, so its state has to come from the batch: an
    // image into a markdown port is red, and drawing it green would promise a run the
    // server will refuse.
    expect(stepData(writer?.data).typeState).toBe('incompatible');
    expect(stepData(writer?.data).ghost).toBe(false);
    expect(edges.find((entry) => entry.id === 'e2')?.data?.typeState).toBe('incompatible');
    expect(edges.find((entry) => entry.id === 'e2')?.className).toContain('slc-edge--added');
  });

  it('does not draw an added node twice once the batch has landed', () => {
    const landed = graph({
      nodes: [artifact('a', { media: 'text', cardinality: 'single' }), step('b')],
    });
    const { nodes } = graphToFlow(landed, {}, {
      highlight: { ...emptyHighlight(), addedNodes: landed.nodes },
    });
    expect(nodes).toHaveLength(2);
    expect(nodes.every((node) => node.className?.includes('slc-node--added') === true)).toBe(true);
  });

  it('flags added and modified nodes and edges from a diff', () => {
    const before = graph({
      nodes: [artifact('a', { media: 'text', cardinality: 'single' }), step('b')],
      edges: [edge('e1', 'a', 'b', 'source')],
    });
    const after = graph({
      nodes: [
        artifact('a', { media: 'markdown', cardinality: 'single' }),
        step('b', { label: 'renamed' }),
        artifact('c', { media: 'image', cardinality: 'single' }),
      ],
      edges: [edge('e1', 'a', 'b', 'source'), edge('e2', 'b', 'c', 'card')],
    });
    const highlight = highlightFromDiff(
      {
        addedNodes: [after.nodes[2]!],
        removedNodeIds: [],
        modifiedNodes: [{ nodeId: 'a', before: before.nodes[0]!, after: after.nodes[0]! }],
        addedEdges: [after.edges[1]!],
        removedEdgeIds: [],
        modifiedEdges: [],
        variants: [],
        promotedSkillIds: [],
        blackboardChanged: false,
      },
      after,
    );

    const { nodes, edges } = graphToFlow(after, {}, { highlight });
    expect(nodes.find((node) => node.id === 'c')?.className).toContain('slc-node--added');
    expect(nodes.find((node) => node.id === 'a')?.className).toContain('slc-node--modified');
    expect(nodes.find((node) => node.id === 'b')?.className).toBeUndefined();
    expect(edges.find((entry) => entry.id === 'e2')?.className).toContain('slc-edge--added');
  });

  it('writes positions back only for real nodes, never for ghosts', () => {
    const g = graph({
      nodes: [artifact('a', { media: 'text', cardinality: 'single' }), step('b')],
    });
    const { nodes } = graphToFlow(g, {}, {
      highlight: { ...emptyHighlight(), removedNodes: [artifact('gone', { media: 'text', cardinality: 'single' })] },
    });
    const positions = flowNodesToPositions(nodes);
    expect(Object.keys(positions).sort()).toEqual(['a', 'b']);
    expect(positions.gone).toBeUndefined();
  });
});

describe('multi-branch handles', () => {
  // A step whose forks are named outcomes: the card draws one pill per branch, and each
  // pill owns the source handle its edge binds to, so two lines never leave one dot.
  function forked(): GraphIR {
    return graph({
      nodes: [
        step('review', {
          inputs: [port('draft', { media: 'markdown', cardinality: 'single' })],
          outputs: [
            port('approved', { media: 'markdown', cardinality: 'single' }),
            port('rejected', { media: 'markdown', cardinality: 'single' }),
          ],
        }),
        artifact('ok', { media: 'markdown', cardinality: 'single' }),
        artifact('no', { media: 'markdown', cardinality: 'single' }),
      ],
      edges: [
        { id: 'e1', source: 'review', target: 'ok', slot: 'approved', kind: 'branch', direction: 'step_to_artifact', condition: '审核通过' },
        { id: 'e2', source: 'review', target: 'no', slot: 'rejected', kind: 'branch', direction: 'step_to_artifact', condition: '退回重写' },
      ],
    });
  }

  it('gives every named outcome its own handle and passes them to the step card', () => {
    const { nodes } = graphToFlow(forked(), {});
    const review = nodes.find((node) => node.id === 'review');
    const outputs = review !== undefined && review.type === STEP_NODE_TYPE ? review.data.branchOutputs : [];
    expect(outputs).toEqual([
      { handleId: 'branch:e1', label: '审核通过', tone: 'success' },
      { handleId: 'branch:e2', label: '退回重写', tone: 'danger' },
    ]);
  });

  it('binds each branch edge to the handle of its own outcome', () => {
    const { edges } = graphToFlow(forked(), {});
    const byId = new Map(edges.map((entry) => [entry.id, entry]));
    expect(byId.get('e1')?.sourceHandle).toBe('branch:e1');
    expect(byId.get('e2')?.sourceHandle).toBe('branch:e2');
  });

  it('leaves a step with a single branch out-edge on the plain right-hand handle', () => {
    const g = graph({
      nodes: [
        step('review', {
          outputs: [port('approved', { media: 'markdown', cardinality: 'single' })],
        }),
        artifact('ok', { media: 'markdown', cardinality: 'single' }),
      ],
      edges: [
        { id: 'only', source: 'review', target: 'ok', slot: 'approved', kind: 'branch', direction: 'step_to_artifact' },
      ],
    });
    const { nodes, edges } = graphToFlow(g, {});
    const review = nodes.find((node) => node.id === 'review');
    expect(review !== undefined && review.type === STEP_NODE_TYPE ? review.data.branchOutputs : null).toEqual([]);
    expect(edges[0]?.sourceHandle).toBeUndefined();
  });

  it('drops the fork handle of a branch edge a pending diff would remove', () => {
    const g = forked();
    const { nodes, edges } = graphToFlow(g, {}, {
      highlight: { ...emptyHighlight(), removedEdges: [g.edges[1]!] },
    });
    const review = nodes.find((node) => node.id === 'review');
    // One arm of the fork is on its way out, so the card must not keep drawing a fork: the
    // remaining edge has to fall back to the plain handle the applied graph will have.
    expect(review !== undefined && review.type === STEP_NODE_TYPE ? review.data.branchOutputs : null).toEqual([]);
    const byId = new Map(edges.map((entry) => [entry.id, entry]));
    expect(byId.get('e1')?.sourceHandle).toBeUndefined();
    expect(byId.get('e2')?.data?.ghost).toBe(true);
  });
});
