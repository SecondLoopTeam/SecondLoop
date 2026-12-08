import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, DataTypeSpec, GraphIR, PortSpec } from '../index.js';
import { newArtifactNode, newLightStep } from './mutations.js';
import { canRun } from './topology.js';

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };

function port(slot: string): PortSpec {
  return { slot, label: slot, required: true, dataType: { ...MD } };
}

function entryNode(): ArtifactNode {
  return newArtifactNode({ id: 'entry', label: 'Entry', media: 'markdown' });
}

function into(id: string, artifactId: string, stepId: string, slot: string): BipartiteEdge {
  return { id, source: artifactId, target: stepId, direction: 'artifact_to_step', slot, kind: 'data' };
}

function produced(id: string, stepId: string, artifactId: string, slot: string): BipartiteEdge {
  return { id, source: stepId, target: artifactId, direction: 'step_to_artifact', slot, kind: 'data' };
}

function graph(nodes: GraphIR['nodes'], edges: GraphIR['edges'] = []): GraphIR {
  return {
    graphId: 'graph-can-run',
    version: 1,
    nodes,
    edges,
    blackboardSchemaVersion: 1,
  };
}

describe('canRun', () => {
  it('blocks a graph with no nodes', () => {
    const gate = canRun(graph([]));
    expect(gate.ok).toBe(false);
    expect(gate.reasons).toContain('这张工作流还没有节点，先添加一个入口节点再运行');
  });

  it('blocks a graph whose only node is an entry artifact', () => {
    const gate = canRun(graph([entryNode()]));
    expect(gate.ok).toBe(false);
    expect(gate.reasons).toContain('这张工作流还没有可执行的步骤，先添加一个处理步骤再运行');
  });

  it('allows a graph with an entry artifact and one executable step', () => {
    const step = newLightStep({
      id: 'step',
      label: 'Write',
      prompt: 'write something',
      inputs: [port('in')],
      outputs: [port('out')],
    });
    const gate = canRun(
      graph(
        [entryNode(), step, newArtifactNode({ id: 'out', label: 'Out', media: 'markdown' })],
        [into('e-in', 'entry', 'step', 'in'), produced('e-out', 'step', 'out', 'out')],
      ),
    );
    expect(gate.ok).toBe(true);
    expect(gate.reasons).toEqual([]);
  });
});
