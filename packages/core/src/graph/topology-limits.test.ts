import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  DataTypeSpec,
  GraphIR,
  PortSpec,
  StepNode,
} from '../contracts/graph.js';
import { validateGraph } from './topology.js';

const MD: DataTypeSpec = { media: 'markdown', cardinality: 'single' };

function port(slot: string): PortSpec {
  return { slot, label: slot, required: true, dataType: { ...MD } };
}

function artifactNode(id: string): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType: { ...MD } };
}

function stepNode(id: string, overrides: Partial<StepNode> = {}): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' },
    inputs: [port('in')],
    outputs: [port('out')],
    config: {},
    ...overrides,
  };
}

function edge(id: string, source: string, target: string, extra: Partial<BipartiteEdge> = {}): BipartiteEdge {
  const direction = source.startsWith('a-') ? 'artifact_to_step' : 'step_to_artifact';
  const slot = source.startsWith('a-') ? 'in' : 'out';
  return { id, source, target, direction, slot, kind: 'data', ...extra };
}

function linearGraph(step: StepNode): GraphIR {
  return {
    graphId: 'graph-limits',
    version: 1,
    nodes: [artifactNode('a-entry'), step, artifactNode('a-out')],
    edges: [edge('e-in', 'a-entry', step.id), edge('e-out', step.id, 'a-out')],
    blackboardSchemaVersion: 1,
  };
}

describe('graph limits after Issue #30', () => {
  it('accepts a step without a budget', () => {
    const issues = validateGraph(linearGraph(stepNode('s-one')));
    expect(issues).toEqual([]);
  });

  it('tolerates legacy budget fields and validates only maxTokens', () => {
    const legacy = stepNode('s-one', {
      budget: { maxTokens: 8192, maxSteps: 15, timeoutSec: 180 } as unknown as StepNode['budget'],
    });
    expect(validateGraph(linearGraph(legacy))).toEqual([]);

    for (const maxTokens of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const invalid = stepNode('s-one', { budget: { maxTokens } });
      expect(validateGraph(linearGraph(invalid)).map((issue) => issue.code)).toEqual([
        'invalid_budget',
      ]);
    }
  });

  it('accepts loop edges without maxIterations or above the old 20 ceiling, rejects < 1', () => {
    function loopGraph(maxIterations: number | undefined): GraphIR {
      const step = stepNode('s-one');
      return {
        graphId: 'graph-loop-limit',
        version: 1,
        nodes: [artifactNode('a-entry'), step, artifactNode('a-out')],
        edges: [
          edge('e-in', 'a-entry', 's-one'),
          edge('e-out', 's-one', 'a-out'),
          edge('e-loop', 's-one', 'a-out', {
            kind: 'loop',
            ...(maxIterations === undefined ? {} : { maxIterations }),
          }),
        ],
        blackboardSchemaVersion: 1,
      };
    }

    expect(validateGraph(loopGraph(undefined))).toEqual([]);
    expect(validateGraph(loopGraph(25))).toEqual([]);
    expect(validateGraph(loopGraph(0)).map((issue) => issue.code)).toEqual([
      'loop_edge_without_iteration_ceiling',
    ]);
  });

  it('still reports unbounded_cycle for a cycle with no loop edge', () => {
    const graph: GraphIR = {
      graphId: 'graph-cycle',
      version: 1,
      nodes: [
        artifactNode('a-entry'),
        stepNode('s-one'),
        artifactNode('a-mid'),
        stepNode('s-two'),
      ],
      edges: [
        edge('e-in', 'a-entry', 's-one'),
        edge('e-mid', 's-one', 'a-mid'),
        edge('e-two-in', 'a-mid', 's-two'),
        edge('e-two-out', 's-two', 'a-mid'),
      ],
      blackboardSchemaVersion: 1,
    };
    expect(validateGraph(graph).map((issue) => issue.code)).toContain('unbounded_cycle');
  });
});
