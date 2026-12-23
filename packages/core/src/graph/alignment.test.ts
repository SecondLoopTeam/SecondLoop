import { describe, expect, it } from 'vitest';
import type { GraphIR, StepNode } from '../contracts/graph.js';
import { buildAlignmentItems } from './alignment.js';

const STEP = (id: string, outputs: StepNode['outputs']): StepNode => ({
  id,
  nodeType: 'step',
  label: id,
  kind: 'skill',
  executionTier: 'agentic',
  skillRef: { skillId: 'base', skillVersion: '1.0.0' },
  inputs: [
    { slot: 'in', label: 'In', required: true, dataType: { media: 'json', cardinality: 'single' } },
  ],
  outputs,
  config: {},
});

describe('buildAlignmentItems', () => {
  it('folds a step→artifact field warning onto the artifact, keeping its edge key and every field', () => {
    const graph: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        STEP('scrape', [
          {
            slot: 'out',
            label: 'Out',
            required: true,
            dataType: {
              media: 'json',
              cardinality: 'single',
              requiredFields: { 'videos[].link': 'string', 'videos[].likes': 'number', title: 'string' },
            },
          },
        ]),
        {
          id: 'report',
          nodeType: 'artifact',
          label: '点赞数报告',
          dataType: { media: 'json', cardinality: 'single' },
        },
      ],
      edges: [
        { id: 'e', source: 'scrape', target: 'report', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      ],
    };

    const items = buildAlignmentItems(graph);
    expect(items).toHaveLength(1);
    expect(items[0]?.key).toBe('e');
    expect(items[0]?.focusNodeId).toBe('report');
    expect(items[0]?.focusKind).toBe('artifact');
    expect(items[0]?.missingFields).toEqual(['videos[].link', 'videos[].likes', 'title']);
  });

  it('returns nothing for a fully aligned graph', () => {
    const graph: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        STEP('scrape', [
          { slot: 'out', label: 'Out', required: true, dataType: { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } } },
        ]),
        {
          id: 'report',
          nodeType: 'artifact',
          label: '报告',
          dataType: { media: 'json', cardinality: 'single', requiredFields: { title: 'string' } },
        },
      ],
      edges: [
        { id: 'e', source: 'scrape', target: 'report', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      ],
    };
    expect(buildAlignmentItems(graph)).toEqual([]);
  });
});
