import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  DataTypeSpec,
  GraphIR,
  PortSpec,
  RunNodeView,
  RunView,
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
import type { ArtifactFlowData, FlowEdgeData, StepFlowData } from './graph-to-flow.js';
import { layoutGraph } from './layout.js';
import { NODE_ANCHOR_Y } from './node-size.js';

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
    budget: { maxTokens: 100_000 },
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

function runView(nodes: RunNodeView[]): RunView {
  return {
    runId: 'run-1',
    workspaceId: 'ws-1',
    graphId: 'g',
    graphVersion: 1,
    runNumber: 1,
    status: 'succeeded',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    nodes,
    lastSeq: 1,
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

  it('folds per-node port hints into the node data when they are supplied', () => {
    const g = graph({
      nodes: [
        artifact('brief', { media: 'markdown', cardinality: 'single' }),
        step('render'),
        artifact('card', { media: 'image', cardinality: 'single' }),
      ],
    });
    const { nodes } = graphToFlow(g, {}, { portHints: { render: 'warning' } });
    const render = nodes.find((node) => node.id === 'render');
    expect(render !== undefined && render.type === STEP_NODE_TYPE ? render.data.portHint : undefined).toBe(
      'warning',
    );
    // A node without an entry in the map carries no portHint field at all.
    const brief = nodes.find((node) => node.id === 'brief');
    expect(
      brief !== undefined && brief.type === ARTIFACT_NODE_TYPE ? brief.data.portHint : undefined,
    ).toBeUndefined();

    // No `portHints` option at all leaves every node without the field.
    const plain = graphToFlow(g, {}).nodes.find((node) => node.id === 'render');
    expect(
      plain !== undefined && plain.type === STEP_NODE_TYPE ? plain.data.portHint : undefined,
    ).toBeUndefined();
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
    // The custom edge reads its colours and dashes from the semantic class, never inline hex.
    expect(edges[0]?.type).toBe('slc');
    expect(edges[0]?.className).toContain('slc-edge--incompatible');
    expect(edges[0]?.label).toContain('格式不匹配');
    expect(edges[0]?.data?.runtime?.state).toBe('idle');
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

  it('keeps the edge kind and the static type state as semantic classes', () => {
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
    for (const entry of byId.values()) {
      expect(entry.type).toBe('slc');
      expect(entry.data?.runtime?.state).toBe('idle');
      expect(entry.className).toContain('slc-edge--valid');
    }
    expect(byId.get('data')?.className).toContain('slc-edge--kind-data');
    expect(byId.get('branch')?.className).toContain('slc-edge--kind-branch');
    expect(byId.get('loop')?.className).toContain('slc-edge--kind-loop');
    expect(byId.get('prune')?.className).toContain('slc-edge--kind-prune');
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

  describe('element fan-out type state', () => {
    // The canvas must read an `element` edge exactly as core `validateTypes` does: against
    // the element type, so a list feeding a single port is valid. Before this it compared
    // cardinalities strictly and painted every per-item edge 「格式不匹配」.
    const IMG_LIST: DataTypeSpec = {
      media: 'image',
      cardinality: 'list',
      elementType: { media: 'image', cardinality: 'single' },
    };

    it('accepts a list feeding a single port on an element edge', () => {
      const g = graph({
        nodes: [
          artifact('a-in', IMG_LIST),
          step('s1', { inputs: [port('in', { media: 'image', cardinality: 'single' })] }),
        ],
        edges: [{ ...edge('e-in', 'a-in', 's1', 'in'), fanout: 'element' }],
      });
      expect(edgeTypeState(g, g.edges[0]!).state).toBe('valid');
      expect(graphToFlow(g, {}).edges[0]?.data?.typeState).toBe('valid');
    });

    it('keeps the strict cardinality rule for a whole (omitted fanout) edge', () => {
      const g = graph({
        nodes: [
          artifact('a-in', IMG_LIST),
          step('s1', { inputs: [port('in', { media: 'image', cardinality: 'single' })] }),
        ],
        edges: [edge('e-in', 'a-in', 's1', 'in')],
      });
      expect(edgeTypeState(g, g.edges[0]!).state).toBe('incompatible');
      expect(graphToFlow(g, {}).edges[0]?.data?.typeState).toBe('incompatible');
    });

    it('reports an incompatible element media even on an element edge', () => {
      const g = graph({
        nodes: [
          artifact('a-in', IMG_LIST),
          step('s1', { inputs: [port('in', { media: 'markdown', cardinality: 'single' })] }),
        ],
        edges: [{ ...edge('e-in', 'a-in', 's1', 'in'), fanout: 'element' }],
      });
      expect(edgeTypeState(g, g.edges[0]!).state).toBe('incompatible');
      expect(graphToFlow(g, {}).edges[0]?.data?.typeState).toBe('incompatible');
    });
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
    const ghostEdge = edges.find((entry) => entry.id === 'e1');
    expect(ghostEdge?.type).toBe('slc');
    expect(ghostEdge?.data?.ghost).toBe(true);
    expect(ghostEdge?.data?.diffHighlight).toBe('removed');
    expect(ghostEdge?.className).toContain('slc-edge--ghost');
    expect(ghostEdge?.label).toBe('将移除');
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
    const renderedAddedEdge = edges.find((entry) => entry.id === 'e2');
    expect(renderedAddedEdge?.type).toBe('slc');
    expect(renderedAddedEdge?.data?.typeState).toBe('incompatible');
    expect(renderedAddedEdge?.data?.diffHighlight).toBe('added');
    expect(renderedAddedEdge?.className).toContain('slc-edge--added');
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

describe('edge runtime state and priority', () => {
  function runtimeGraph(): GraphIR {
    return graph({
      nodes: [
        artifact('brief', { media: 'markdown', cardinality: 'single' }),
        step('render', {
          outputs: [port('card', { media: 'image', cardinality: 'list' })],
        }),
        artifact('card', { media: 'image', cardinality: 'list' }, { label: '配图' }),
      ],
      edges: [
        { id: 'e1', source: 'brief', target: 'render', slot: 'source', kind: 'data', direction: 'artifact_to_step' },
        { id: 'e2', source: 'render', target: 'card', slot: 'card', kind: 'data', direction: 'step_to_artifact' },
      ],
    });
  }

  it('injects the derived runtime state and pill when a run is selected', () => {
    const g = runtimeGraph();
    const run = runView([
      { nodeId: 'brief', state: 'succeeded', attempt: 1 },
      { nodeId: 'render', state: 'succeeded', attempt: 1 },
      {
        nodeId: 'card',
        state: 'succeeded',
        attempt: 1,
        fromCache: true,
        mediaUrls: ['/a.png', '/b.png', '/c.png'],
      },
    ]);
    const { edges } = graphToFlow(g, {}, { run });
    const byId = new Map(edges.map((entry) => [entry.id, entry]));
    expect(byId.get('e1')?.data?.runtime?.state).toBe('succeeded');
    expect(byId.get('e1')?.className).toContain('slc-edge--run-succeeded');
    expect(byId.get('e2')?.data?.runtime?.pill?.text).toBe('配图 · 3 张 · 缓存');
    expect(byId.get('e2')?.data?.runtime?.pill?.cached).toBe(true);
    expect(byId.get('e2')?.className).toContain('slc-edge--run-succeeded');
  });

  it('keeps every edge idle when no run is selected', () => {
    const { edges } = graphToFlow(runtimeGraph(), {}, { run: null });
    for (const entry of edges) {
      expect(entry.data?.runtime?.state).toBe('idle');
      expect(entry.data?.runtime?.pill).toBeUndefined();
      expect(entry.className).toContain('slc-edge--valid');
    }
  });

  it('gives a diff highlight priority over the runtime state and hides its pill', () => {
    const g = runtimeGraph();
    const run = runView([
      { nodeId: 'brief', state: 'succeeded', attempt: 1 },
      { nodeId: 'render', state: 'succeeded', attempt: 1 },
      { nodeId: 'card', state: 'succeeded', attempt: 1, fromCache: true },
    ]);
    const modified = g.edges[1]!;
    const { edges } = graphToFlow(g, {}, {
      run,
      highlight: { ...emptyHighlight(), modifiedEdgeIds: [modified.id] },
    });
    const edge = edges.find((entry) => entry.id === 'e2');
    expect(edge?.data?.diffHighlight).toBe('modified');
    expect(edge?.data?.runtime?.state).toBe('succeeded');
    expect(edge?.className).toContain('slc-edge--modified');
    expect(edge?.className).not.toContain('slc-edge--run-succeeded');
  });

  it('gives ghost removal the highest priority over both diff and runtime', () => {
    const g = runtimeGraph();
    const run = runView([
      { nodeId: 'brief', state: 'succeeded', attempt: 1 },
      { nodeId: 'render', state: 'succeeded', attempt: 1 },
      { nodeId: 'card', state: 'succeeded', attempt: 1, fromCache: true },
    ]);
    const removed = g.edges[1]!;
    const { edges } = graphToFlow(g, {}, {
      run,
      highlight: { ...emptyHighlight(), modifiedEdgeIds: [removed.id], removedEdges: [removed] },
    });
    const edge = edges.find((entry) => entry.id === 'e2');
    expect(edge?.data?.ghost).toBe(true);
    expect(edge?.className).toContain('slc-edge--ghost');
    expect(edge?.className).not.toContain('slc-edge--run-succeeded');
    expect(edge?.className).not.toContain('slc-edge--modified');
    expect(edge?.label).toBe('将移除');
  });

  it('leaves tidy positions untouched when a run starts, is running or has ended', () => {
    const g = runtimeGraph();
    const positions = {
      brief: { x: 0, y: 67 },
      render: { x: 416, y: 67 },
      card: { x: 788, y: 67 },
    };
    const snapshots = [
      graphToFlow(g, positions, { run: null }),
      graphToFlow(g, positions, {
        run: runView([{ nodeId: 'render', state: 'running', attempt: 1 }]),
      }),
      graphToFlow(g, positions, {
        run: runView([
          { nodeId: 'brief', state: 'succeeded', attempt: 1 },
          { nodeId: 'render', state: 'succeeded', attempt: 1 },
          { nodeId: 'card', state: 'succeeded', attempt: 1 },
        ]),
      }),
    ];
    for (const { nodes } of snapshots) {
      expect(flowNodesToPositions(nodes)).toEqual(positions);
    }
  });

  it('keeps every chain edge horizontal on the fixed anchor line after a tidy layout', async () => {
    const g = runtimeGraph();
    const nodeSizes = new Map([
      ['brief', { width: 276, height: 252 }],
      ['render', { width: 232, height: 68 }],
      ['card', { width: 276, height: 320 }],
    ]);
    const positions = await layoutGraph(g, { nodeSizes });
    const { nodes, edges } = graphToFlow(g, positions, { run: null });
    const byId = new Map(nodes.map((node) => [node.id, node]));
    expect(edges.length).toBeGreaterThan(0);
    for (const entry of edges) {
      const source = byId.get(entry.source);
      const target = byId.get(entry.target);
      expect(source).toBeDefined();
      expect(target).toBeDefined();
      const sourceAnchorY = source!.position.y + NODE_ANCHOR_Y;
      const targetAnchorY = target!.position.y + NODE_ANCHOR_Y;
      expect(Math.abs(sourceAnchorY - targetAnchorY)).toBeLessThanOrEqual(1);
    }
  });

  it('adds the blocked class on top of the edge state', () => {
    const g = runtimeGraph();
    const { edges } = graphToFlow(g, {}, { blockedEdgeIds: ['e1'] });
    const blocked = edges.find((entry) => entry.id === 'e1');
    expect(blocked?.className).toContain('slc-edge--blocked');
    expect(blocked?.className).toContain('slc-edge--valid');
  });
});

describe('Chinese static edge labels', () => {
  it('translates the machine-ish labels while keeping branch conditions', () => {
    const g = graph({
      nodes: [
        artifact('img', { media: 'image', cardinality: 'single' }),
        artifact('note', {
          media: 'json',
          cardinality: 'single',
        }),
        step('writer', {
          inputs: [port('source', { media: 'markdown', cardinality: 'single' })],
        }),
        step('jsonStep', {
          inputs: [
            port('note', {
              media: 'json',
              cardinality: 'single',
              requiredFields: { coverPrompt: 'string' },
            }),
          ],
        }),
        artifact('card', { media: 'image', cardinality: 'single' }),
      ],
      edges: [
        edge('bad', 'img', 'writer', 'source', 'data'),
        edge('warn', 'note', 'jsonStep', 'note', 'data'),
        { id: 'loop', source: 'writer', target: 'card', slot: 'card', kind: 'loop', direction: 'step_to_artifact', maxIterations: 3 },
        { id: 'loop-open', source: 'writer', target: 'card', slot: 'card', kind: 'loop', direction: 'step_to_artifact' },
        { id: 'prune', source: 'writer', target: 'card', slot: 'card', kind: 'prune', direction: 'step_to_artifact' },
        { id: 'branch', source: 'writer', target: 'card', slot: 'card', kind: 'branch', direction: 'step_to_artifact', condition: '审核通过' },
      ],
    });
    const byId = new Map(graphToFlow(g, {}).edges.map((entry) => [entry.id, entry]));
    expect(byId.get('bad')?.label).toBe('source · 格式不匹配');
    expect(byId.get('warn')?.label).toBe('note · 请检查字段');
    // maxIterations is only shown when the user set it; there is no implicit 20 ceiling.
    expect(byId.get('loop')?.label).toBe('最多循环 3 次');
    expect(byId.get('loop-open')?.label).toBe('循环');
    expect(byId.get('loop-open')?.data?.maxIterations).toBeUndefined();
    expect(byId.get('prune')?.label).toBe('未采用分支');
    expect(byId.get('branch')?.label).toBe('审核通过');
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

describe('graphToFlow skill availability', () => {
  const availability = (ids: string[], loaded = true) => ({
    knownSkillIds: new Set(ids),
    loaded,
  });

  it('marks a public step whose skill is missing once the list is loaded', () => {
    const g = graph({ nodes: [step('render')] });
    const known = graphToFlow(g, {}, { skillAvailability: availability(['skill-render']) });
    expect(stepData(known.nodes[0]?.data).skillUnavailable).toBeUndefined();
    const missing = graphToFlow(g, {}, { skillAvailability: availability([]) });
    expect(stepData(missing.nodes[0]?.data).skillUnavailable).toBe(true);
  });

  it('never flags while the list is loading/failed or no availability is supplied', () => {
    const g = graph({ nodes: [step('render')] });
    expect(
      stepData(graphToFlow(g, {}, { skillAvailability: availability([], false) }).nodes[0]?.data)
        .skillUnavailable,
    ).toBeUndefined();
    expect(stepData(graphToFlow(g, {}).nodes[0]?.data).skillUnavailable).toBeUndefined();
  });

  it('passes skill availability through to the ghost preview branch (P2-8)', () => {
    const removed = step('gone', { skillRef: { skillId: 'deleted-skill', skillVersion: '1' } });
    const g = graph({ nodes: [removed] });
    const { nodes } = graphToFlow(g, {}, {
      highlight: { ...emptyHighlight(), removedNodes: [removed] },
      skillAvailability: availability([]),
    });
    const ghost = nodes.find((node) => node.id === 'gone');
    expect(ghost?.className).toContain('slc-node--removed');
    expect(stepData(ghost?.data).ghost).toBe(true);
    expect(stepData(ghost?.data).skillUnavailable).toBe(true);
  });

  it('leaves variant and light steps unmarked', () => {
    const g = graph({
      nodes: [
        step('variant', {
          skillRef: {
            skillId: 'deleted',
            skillVersion: '1',
            variant: {
              baseSkillId: 'deleted',
              baseSkillVersion: '1',
              variantId: 'variant-variant',
              skillMarkdown: '# derived',
              inputs: [],
              outputs: [],
            },
          },
        }),
        step('light', {
          kind: 'light',
          skillRef: undefined,
          lightSpec: { mode: 'inline_prompt', prompt: 'summarise' },
        }),
      ],
    });
    const { nodes } = graphToFlow(g, {}, { skillAvailability: availability([]) });
    for (const node of nodes) {
      expect(stepData(node.data).skillUnavailable).toBeUndefined();
    }
  });
});

describe('single-source field focus (Issue #83 §1)', () => {
  const threeFields = {
    'videos[].link': 'string' as const,
    'videos[].likes': 'number' as const,
    'videos[].title': 'string' as const,
  };

  it('paints only the artifact side of a step → artifact field warning, with every field named', () => {
    const g = graph({
      nodes: [
        step('scrape', {
          outputs: [port('out', { media: 'json', cardinality: 'single', requiredFields: threeFields })],
        }),
        artifact('report', { media: 'json', cardinality: 'single' }),
      ],
      edges: [
        { id: 'e', source: 'scrape', target: 'report', slot: 'out', kind: 'data', direction: 'step_to_artifact' },
      ],
    });
    const { nodes } = graphToFlow(g, {});
    const scraped = nodes.find((node) => node.id === 'scrape')!;
    const report = nodes.find((node) => node.id === 'report')!;

    // The target artifact keeps the yellow; the producer step that already declares the
    // fields is no longer painted the same colour.
    expect(artifactData(report.data).typeState).toBe('warning');
    expect(stepData(scraped.data).typeState).toBe('valid');

    const focus = artifactData(report.data).fieldFocus;
    expect(focus?.focusKind).toBe('artifact');
    expect(focus?.upstreamLabel).toBe('scrape');
    expect(focus?.downstreamLabel).toBe('report');
    // The whole list survives; nothing is truncated to a head field.
    expect(focus?.missingFields).toEqual(['videos[].link', 'videos[].likes', 'videos[].title']);
    expect(stepData(scraped.data).fieldFocus).toBeUndefined();
  });

  it('paints only the downstream step of an artifact → step field warning', () => {
    const g = graph({
      nodes: [
        step('producer', {
          outputs: [port('result', { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } })],
        }),
        artifact('videos', { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } }),
        step('markdown', {
          inputs: [
            port('in', {
              media: 'json',
              cardinality: 'single',
              requiredFields: { title: 'string', 'videos[].link': 'string' },
            }),
          ],
          outputs: [port('out', { media: 'markdown', cardinality: 'single' })],
        }),
      ],
      edges: [
        { id: 'p', source: 'producer', target: 'videos', slot: 'result', kind: 'data', direction: 'step_to_artifact' },
        { id: 'e', source: 'videos', target: 'markdown', slot: 'in', kind: 'data', direction: 'artifact_to_step' },
      ],
    });
    const { nodes } = graphToFlow(g, {});
    const videos = nodes.find((node) => node.id === 'videos')!;
    const markdown = nodes.find((node) => node.id === 'markdown')!;

    expect(stepData(markdown.data).typeState).toBe('warning');
    expect(artifactData(videos.data).typeState).toBe('valid');

    const focus = stepData(markdown.data).fieldFocus;
    expect(focus?.focusKind).toBe('step');
    expect(focus?.upstreamLabel).toBe('producer');
    expect(focus?.downstreamLabel).toBe('markdown');
    expect(focus?.missingFields).toEqual(['videos[].link']);
    expect(artifactData(videos.data).fieldFocus).toBeUndefined();
  });
});

describe('definitionStale artifact mark (Issue #83 3A)', () => {
  const g = graph({ nodes: [artifact('report', { media: 'json', cardinality: 'single' })] });

  it('marks only the artifact ids the shell hands it as stale', () => {
    const stale = graphToFlow(g, {}, { definitionStaleArtifactIds: new Set(['report']) });
    expect(artifactData(stale.nodes[0]?.data).definitionStale).toBe(true);
  });

  it('leaves the artifact unmarked when no stale set is supplied', () => {
    expect(artifactData(graphToFlow(g, {}).nodes[0]?.data).definitionStale).toBeUndefined();
  });
});

describe('graphToFlow multi-selection (Issue #120 §5)', () => {
  it('marks every node whose id is in selectedNodeIds and ignores stale ids', () => {
    const g = graph({
      nodes: [
        artifact('a', { media: 'text', cardinality: 'single' }),
        step('b'),
        artifact('c', { media: 'text', cardinality: 'single' }),
      ],
    });
    const { nodes } = graphToFlow(g, {}, { selectedNodeIds: ['a', 'b', 'gone'] });
    expect(nodes.filter((node) => node.selected === true).map((node) => node.id)).toEqual([
      'a',
      'b',
    ]);
    expect(nodes.find((node) => node.id === 'c')?.selected).toBe(false);
  });

  it('keeps preview added nodes non-draggable and ghosts non-selectable even when selected', () => {
    const g = graph({
      nodes: [
        artifact('a', { media: 'text', cardinality: 'single' }),
        step('b'),
      ],
    });
    const added = step('new');
    const ghost = artifact('old', { media: 'text', cardinality: 'single' });
    const highlight = {
      ...emptyHighlight(),
      addedNodes: [added],
      removedNodes: [ghost],
    };
    const { nodes } = graphToFlow(g, {}, { highlight, selectedNodeIds: ['new', 'old'] });
    const addedNode = nodes.find((node) => node.id === 'new');
    expect(addedNode?.draggable).toBe(false);
    expect(addedNode?.connectable).toBe(false);
    const ghostNode = nodes.find((node) => node.id === 'old');
    expect(ghostNode?.selectable).toBe(false);
    expect(ghostNode?.draggable).toBe(false);
    expect(ghostNode?.selected).not.toBe(true);
  });
});

describe('concurrency derivation (Issue #126)', () => {
  // A same-source resume: a list fans element-wise into a per-item step whose output feeds a
  // downstream step that consumes the whole list. The derivation attaches `fanout` / `lane` /
  // `converge` roles and carries the lane's kind so a same-source lane edge stays Indigo.
  const IMG_LIST: DataTypeSpec = {
    media: 'image',
    cardinality: 'list',
    elementType: { media: 'image', cardinality: 'single' },
  };
  const IMG: DataTypeSpec = { media: 'image', cardinality: 'single' };

  function sameSourceGraph(): GraphIR {
    return graph({
      nodes: [
        artifact('list', IMG_LIST),
        step('fan', {
          inputs: [port('in', IMG)],
          outputs: [port('card', IMG)],
        }),
        artifact('out', IMG),
        step('agg', { inputs: [port('src', IMG)] }),
      ],
      edges: [
        {
          id: 'e-fan',
          source: 'list',
          target: 'fan',
          direction: 'artifact_to_step',
          slot: 'in',
          kind: 'data',
          fanout: 'element',
          lineageInherit: true,
        },
        {
          id: 'e-out',
          source: 'fan',
          target: 'out',
          direction: 'step_to_artifact',
          slot: 'card',
          kind: 'data',
        },
        {
          id: 'e-agg',
          source: 'out',
          target: 'agg',
          direction: 'artifact_to_step',
          slot: 'src',
          kind: 'data',
        },
      ],
    });
  }

  function edgeDataById(g: GraphIR): Map<string, FlowEdgeData | undefined> {
    const map = new Map<string, FlowEdgeData | undefined>();
    for (const entry of graphToFlow(g, {}).edges) map.set(entry.id, entry.data);
    return map;
  }

  it('marks an element fan-out edge as fanout with its lane id and same-source kind', () => {
    const g = sameSourceGraph();
    const fan = graphToFlow(g, {}).edges.find((entry) => entry.id === 'e-fan');
    expect(fan?.data?.concurrencyRole).toBe('fanout');
    expect(fan?.data?.laneId).toBe('lane:e-fan');
    expect(fan?.data?.laneKind).toBe('same-source');
  });

  it('marks a same-source step -> artifact edge as lane carrying the same-source kind (guards P1-1)', () => {
    const g = sameSourceGraph();
    const out = graphToFlow(g, {}).edges.find((entry) => entry.id === 'e-out');
    expect(out?.data?.concurrencyRole).toBe('lane');
    expect(out?.data?.laneId).toBe('lane:e-fan');
    expect(out?.data?.laneKind).toBe('same-source');
  });

  it('marks a whole-list convergence edge as converge with the lane kind', () => {
    const g = sameSourceGraph();
    const agg = graphToFlow(g, {}).edges.find((entry) => entry.id === 'e-agg');
    expect(agg?.data?.concurrencyRole).toBe('converge');
    expect(agg?.data?.laneId).toBe('lane:e-fan');
    expect(agg?.data?.laneKind).toBe('same-source');
  });

  it('leaves plain data and branch edges without any concurrency fields', () => {
    // A lane exists on `fan`; a branch edge out of it shares the step_to_artifact direction
    // but is not data, so it must not be painted as a lane (P2-2). A plain whole-list data
    // edge into an unrelated step must stay unmarked too.
    const g = graph({
      nodes: [
        artifact('list', IMG_LIST),
        step('fan', {
          inputs: [port('in', IMG)],
          outputs: [port('card', IMG)],
        }),
        artifact('out', IMG),
        artifact('side', IMG),
        artifact('plainA', IMG),
        step('plainStep', { inputs: [port('src', IMG)] }),
      ],
      edges: [
        {
          id: 'e-fan',
          source: 'list',
          target: 'fan',
          direction: 'artifact_to_step',
          slot: 'in',
          kind: 'data',
          fanout: 'element',
          lineageInherit: true,
        },
        {
          id: 'e-out',
          source: 'fan',
          target: 'out',
          direction: 'step_to_artifact',
          slot: 'card',
          kind: 'data',
        },
        {
          id: 'e-branch',
          source: 'fan',
          target: 'side',
          direction: 'step_to_artifact',
          slot: 'card',
          kind: 'branch',
        },
        {
          id: 'e-plain',
          source: 'plainA',
          target: 'plainStep',
          direction: 'artifact_to_step',
          slot: 'src',
          kind: 'data',
        },
      ],
    });
    const data = edgeDataById(g);
    for (const id of ['e-branch', 'e-plain']) {
      expect(data.get(id)?.concurrencyRole).toBeUndefined();
      expect(data.get(id)?.laneId).toBeUndefined();
      expect(data.get(id)?.laneKind).toBeUndefined();
    }
    // The lane edge out of the same step is still marked, proving the filter is per-edge.
    expect(data.get('e-out')?.concurrencyRole).toBe('lane');
  });
});
