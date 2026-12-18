import { describe, expect, it } from 'vitest';
import type {
  ArtifactEnvelope,
  BipartiteEdge,
  DataTypeSpec,
  GraphIR,
  GraphNode,
  RunNodeView,
  RunView,
  StepNode,
} from '@secondloop/core';
import { deriveEdgeRuntimes } from './edge-runtime.js';

function port(slot: string, media: DataTypeSpec['media']): StepNode['inputs'][number] {
  return { slot, label: slot, required: true, dataType: { media, cardinality: 'single' } };
}

function artifact(id: string, label: string, dataType: DataTypeSpec): GraphNode {
  return { id, nodeType: 'artifact', label, dataType };
}

function step(id: string, label: string, media: DataTypeSpec['media']): GraphNode {
  return {
    id,
    nodeType: 'step',
    label,
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'writer', skillVersion: '1.0.0' },
    inputs: [port('in', media)],
    outputs: [port('out', media)],
    config: {},
    budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
  };
}

function edge(
  id: string,
  source: string,
  target: string,
  direction: BipartiteEdge['direction'],
  kind: BipartiteEdge['kind'] = 'data',
): BipartiteEdge {
  return { id, source, target, direction, slot: 'out', kind };
}

function fixtureGraph(): GraphIR {
  return {
    graphId: 'graph-edge-runtime',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      artifact('a-in', '入口素材', { media: 'markdown', cardinality: 'single' }),
      step('s1', '写文案', 'markdown'),
      artifact('a-text', '文案', { media: 'markdown', cardinality: 'single' }),
      step('s2', '生图', 'image'),
      artifact('a-img', '配图', { media: 'image', cardinality: 'list' }),
      artifact('a-audio', '音频', { media: 'audio', cardinality: 'single' }),
      artifact('a-video', '视频', { media: 'video', cardinality: 'single' }),
      artifact('a-json', '结构化文案', { media: 'json', cardinality: 'single' }),
    ],
    edges: [
      edge('e-in', 'a-in', 's1', 'artifact_to_step'),
      edge('e-text', 's1', 'a-text', 'step_to_artifact'),
      edge('e-img', 's2', 'a-img', 'step_to_artifact'),
      edge('e-audio', 's2', 'a-audio', 'step_to_artifact'),
      edge('e-video', 's2', 'a-video', 'step_to_artifact'),
      edge('e-json', 's2', 'a-json', 'step_to_artifact'),
      edge('e-branch', 's1', 'a-text', 'step_to_artifact', 'branch'),
      edge('e-loop', 's1', 'a-text', 'step_to_artifact', 'loop'),
      edge('e-prune', 's1', 'a-text', 'step_to_artifact', 'prune'),
    ],
  };
}

function envelope(nodeId: string, type: ArtifactEnvelope['type'] = 'markdown'): ArtifactEnvelope {
  return {
    artifactId: `artifact-${nodeId}`,
    runId: 'run-1',
    nodeId,
    attempt: 1,
    inputHash: 'hash',
    type,
    summary: 'summary',
    storageUri: 'sl://local/out',
    sizeBytes: 10,
  };
}

function runNode(
  nodeId: string,
  state: RunNodeView['state'],
  extra: Partial<RunNodeView> = {},
): RunNodeView {
  return { nodeId, state, attempt: 1, ...extra };
}

function makeRun(nodes: RunNodeView[]): RunView {
  return {
    runId: 'run-1',
    workspaceId: 'ws',
    graphId: 'graph-edge-runtime',
    graphVersion: 1,
    runNumber: 1,
    status: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    nodes,
    lastSeq: 0,
  };
}

describe('deriveEdgeRuntimes idle and draft states', () => {
  it('marks every edge idle when there is no run', () => {
    const graph = fixtureGraph();
    const result = deriveEdgeRuntimes(graph, null);
    expect(Object.keys(result)).toHaveLength(graph.edges.length);
    for (const edge of graph.edges) {
      expect(result[edge.id]).toEqual({ state: 'idle' });
    }
  });

  it('leaves draft edges idle when endpoints are absent from the run snapshot', () => {
    const result = deriveEdgeRuntimes(fixtureGraph(), makeRun([]));
    for (const view of Object.values(result)) {
      expect(view).toEqual({ state: 'idle' });
    }
  });

  it('leaves an edge idle when only one endpoint exists in the run snapshot', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([runNode('s1', 'succeeded')]),
    );
    expect(result['e-text']).toEqual({ state: 'idle' });
    expect(result['e-in']).toEqual({ state: 'idle' });
  });
});

describe('deriveEdgeRuntimes failed and running', () => {
  it('marks an edge failed when either endpoint failed or aborted, with no pill', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s1', 'failed'),
        runNode('a-text', 'succeeded', {
          artifact: envelope('a-text'),
          fromCache: true,
        }),
        runNode('s2', 'aborted'),
        runNode('a-img', 'succeeded', { artifact: envelope('a-img', 'image') }),
      ]),
    );
    expect(result['e-text']).toEqual({ state: 'failed' });
    expect(result['e-branch']).toEqual({ state: 'failed' });
    expect(result['e-img']).toEqual({ state: 'failed' });
    expect(result['e-text']?.pill).toBeUndefined();
    expect(result['e-img']?.pill).toBeUndefined();
  });

  it('marks an edge failed when the artifact endpoint failed even if it still carries an artifact', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s1', 'succeeded'),
        runNode('a-text', 'failed', {
          artifact: envelope('a-text'),
          fromCache: true,
        }),
      ]),
    );
    expect(result['e-text']).toEqual({ state: 'failed' });
    expect(result['e-text']?.pill).toBeUndefined();
  });

  it('marks an edge running when either endpoint is running, with no pill', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('a-in', 'succeeded'),
        runNode('s1', 'running'),
        runNode('a-text', 'queued', { artifact: envelope('a-text') }),
      ]),
    );
    expect(result['e-in']).toEqual({ state: 'running' });
    expect(result['e-text']).toEqual({ state: 'running' });
    expect(result['e-text']?.pill).toBeUndefined();
  });
});

describe('deriveEdgeRuntimes muted', () => {
  it('mutes an edge when an endpoint was skipped', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([runNode('s1', 'succeeded'), runNode('a-text', 'skipped')]),
    );
    expect(result['e-text']).toEqual({ state: 'muted' });
  });

  it('mutes an edge when an endpoint branch was rejected, even with an artifact', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s1', 'succeeded'),
        runNode('a-text', 'succeeded', {
          artifact: envelope('a-text'),
          branchOutcome: 'rejected',
        }),
      ]),
    );
    expect(result['e-text']).toEqual({ state: 'muted' });
    expect(result['e-text']?.pill).toBeUndefined();
  });

  it('mutes an edge when an endpoint is queued and never ran', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s1', 'succeeded'),
        runNode('a-text', 'queued', { artifact: envelope('a-text') }),
      ]),
    );
    expect(result['e-text']).toEqual({ state: 'muted' });
    expect(result['e-text']?.pill).toBeUndefined();
  });
});

describe('deriveEdgeRuntimes succeeded and pills', () => {
  it('marks a successful data edge succeeded and adds a single-copy pill', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s1', 'succeeded'),
        runNode('a-text', 'succeeded', { artifact: envelope('a-text') }),
      ]),
    );
    expect(result['e-text']).toEqual({
      state: 'succeeded',
      pill: { text: '文案 · 1 份', cached: false },
    });
  });

  it('appends the cache suffix when the artifact came from cache', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s1', 'succeeded'),
        runNode('a-text', 'succeeded', {
          artifact: envelope('a-text'),
          fromCache: true,
        }),
      ]),
    );
    expect(result['e-text']).toEqual({
      state: 'succeeded',
      pill: { text: '文案 · 1 份 · 缓存', cached: true },
    });
  });

  it('treats an artifact waiting for approval as produced', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s1', 'succeeded'),
        runNode('a-text', 'waiting_approval', { artifact: envelope('a-text') }),
      ]),
    );
    expect(result['e-text']).toEqual({
      state: 'succeeded',
      pill: { text: '文案 · 1 份', cached: false },
    });
  });

  it('counts list media URLs for an image album', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s2', 'succeeded'),
        runNode('a-img', 'succeeded', {
          artifact: envelope('a-img', 'image'),
          mediaUrls: ['a.png', 'b.png', 'c.png'],
        }),
      ]),
    );
    expect(result['e-img']).toEqual({
      state: 'succeeded',
      pill: { text: '配图 · 3 张', cached: false },
    });
  });

  it('falls back to named items and then to one for a list artifact', () => {
    const withItems = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s2', 'succeeded'),
        runNode('a-img', 'succeeded', {
          artifact: envelope('a-img', 'image'),
          items: [{ url: 'a.png' }, { url: 'b.png' }],
        }),
      ]),
    );
    expect(withItems['e-img']?.pill?.text).toBe('配图 · 2 张');

    const fallback = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s2', 'succeeded'),
        runNode('a-img', 'succeeded', { artifact: envelope('a-img', 'image') }),
      ]),
    );
    expect(fallback['e-img']?.pill?.text).toBe('配图 · 1 张');
  });

  it('uses 段 for audio/video and 份 for other media', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s2', 'succeeded'),
        runNode('a-audio', 'succeeded', { artifact: envelope('a-audio', 'audio') }),
        runNode('a-video', 'succeeded', { artifact: envelope('a-video', 'video') }),
        runNode('a-json', 'succeeded', { artifact: envelope('a-json', 'json') }),
      ]),
    );
    expect(result['e-audio']?.pill?.text).toBe('音频 · 1 段');
    expect(result['e-video']?.pill?.text).toBe('视频 · 1 段');
    expect(result['e-json']?.pill?.text).toBe('结构化文案 · 1 份');
  });

  it('uses the single cardinality count even when mediaUrls has more entries', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s1', 'succeeded'),
        runNode('a-text', 'succeeded', {
          artifact: envelope('a-text'),
          mediaUrls: ['a.md', 'b.md'],
        }),
      ]),
    );
    expect(result['e-text']?.pill?.text).toBe('文案 · 1 份');
  });

  it('only puts a pill on a successful data step_to_artifact edge', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('a-in', 'succeeded'),
        runNode('s1', 'succeeded'),
        runNode('a-text', 'succeeded', { artifact: envelope('a-text') }),
      ]),
    );
    expect(result['e-in']).toEqual({ state: 'succeeded' });
    expect(result['e-text']?.pill).toBeDefined();
    expect(result['e-branch']).toEqual({ state: 'succeeded' });
    expect(result['e-loop']).toEqual({ state: 'succeeded' });
    expect(result['e-prune']).toEqual({ state: 'succeeded' });
    expect(result['e-branch']?.pill).toBeUndefined();
    expect(result['e-loop']?.pill).toBeUndefined();
    expect(result['e-prune']?.pill).toBeUndefined();
  });

  it('lets an artifact waiting for approval feed a succeeded step', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('a-in', 'waiting_approval'),
        runNode('s1', 'succeeded'),
      ]),
    );
    expect(result['e-in']).toEqual({ state: 'succeeded' });
  });

  it('does not mark an artifact_to_step edge succeeded when the step is waiting', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('a-in', 'succeeded'),
        runNode('s1', 'waiting_approval'),
      ]),
    );
    expect(result['e-in']).toEqual({ state: 'idle' });
  });

  it('produces a pill from a cache hit even when the artifact envelope is absent', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([
        runNode('s1', 'succeeded'),
        runNode('a-text', 'succeeded', { fromCache: true }),
      ]),
    );
    expect(result['e-text']).toEqual({
      state: 'succeeded',
      pill: { text: '文案 · 1 份 · 缓存', cached: true },
    });
  });

  it('does not produce a pill when the target has neither an artifact nor a cache hit', () => {
    const result = deriveEdgeRuntimes(
      fixtureGraph(),
      makeRun([runNode('s1', 'succeeded'), runNode('a-text', 'succeeded')]),
    );
    expect(result['e-text']).toEqual({ state: 'succeeded' });
  });
});
