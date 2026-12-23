import { describe, expect, it } from 'vitest';
import type { GraphIR, StepNode } from '../contracts/graph.js';
import { validateTypes } from './topology.js';
import { fieldFocusForDiagnostic } from './field-focus.js';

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

describe('fieldFocusForDiagnostic', () => {
  it('focuses the adjacent artifact on a step→artifact field warning without truncating fields', () => {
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

    const diagnostic = validateTypes(graph).find((entry) => entry.edgeId === 'e');
    expect(diagnostic?.layer).toBe('fields');
    const focus = fieldFocusForDiagnostic(graph, diagnostic!);
    expect(focus).not.toBeNull();
    expect(focus?.focusNodeId).toBe('report');
    expect(focus?.focusKind).toBe('artifact');
    expect(focus?.upstreamStepId).toBe('scrape');
    expect(focus?.downstreamNodeId).toBe('report');
    // All three fields are named — the banner must never truncate the gap.
    expect(focus?.missingFields).toEqual(['videos[].link', 'videos[].likes', 'title']);
  });

  it('focuses the downstream step input on an artifact→step field warning', () => {
    const graph: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'producer',
          nodeType: 'step',
          label: '抓取主页',
          kind: 'skill',
          executionTier: 'agentic',
          skillRef: { skillId: 'base', skillVersion: '1.0.0' },
          inputs: [],
          outputs: [{ slot: 'result', label: 'Result', required: true, dataType: { media: 'json', cardinality: 'single' } }],
          config: {},
        },
        {
          id: 'videos',
          nodeType: 'artifact',
          label: '视频列表',
          dataType: { media: 'json', cardinality: 'single' },
        },
        {
          id: 'markdown',
          nodeType: 'step',
          label: '生成 Markdown',
          kind: 'skill',
          executionTier: 'agentic',
          skillRef: { skillId: 'base2', skillVersion: '1.0.0' },
          inputs: [
            {
              slot: 'in',
              label: 'In',
              required: true,
              dataType: {
                media: 'json',
                cardinality: 'single',
                requiredFields: { 'videos[].link': 'string', 'videos[].likes': 'number' },
              },
            },
          ],
          outputs: [{ slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
          config: {},
        },
      ],
      edges: [
        { id: 'p', source: 'producer', target: 'videos', direction: 'step_to_artifact', slot: 'result', kind: 'data' },
        { id: 'e', source: 'videos', target: 'markdown', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      ],
    };

    const diagnostic = validateTypes(graph).find((entry) => entry.edgeId === 'e');
    expect(diagnostic?.layer).toBe('fields');
    const focus = fieldFocusForDiagnostic(graph, diagnostic!);
    expect(focus?.focusNodeId).toBe('markdown');
    expect(focus?.focusKind).toBe('step');
    // The producer step is the upstream source of truth, not the artifact card.
    expect(focus?.upstreamStepId).toBe('producer');
    expect(focus?.upstreamLabel).toBe('抓取主页');
    expect(focus?.downstreamNodeId).toBe('markdown');
    expect(focus?.missingFields).toEqual(['videos[].link', 'videos[].likes']);
  });

  it('returns null for non-field layers, hard errors and field warnings without a gap', () => {
    const graph: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'a',
          nodeType: 'artifact',
          label: 'A',
          dataType: { media: 'markdown', cardinality: 'single', semanticTag: 'xhs' },
        },
        {
          id: 's',
          nodeType: 'step',
          label: 'S',
          kind: 'skill',
          executionTier: 'agentic',
          skillRef: { skillId: 'base', skillVersion: '1.0.0' },
          inputs: [
            { slot: 'in', label: 'In', required: true, dataType: { media: 'markdown', cardinality: 'single', semanticTag: 'other' } },
          ],
          outputs: [],
          config: {},
        },
      ],
      edges: [{ id: 'e', source: 'a', target: 's', direction: 'artifact_to_step', slot: 'in', kind: 'data' }],
    };
    // Semantic-tag mismatch is a `fields` warning with no `missingFields` -> no single focus.
    const tagDiagnostic = validateTypes(graph).find((entry) => entry.edgeId === 'e');
    expect(fieldFocusForDiagnostic(graph, tagDiagnostic!)).toBeNull();
    expect(
      fieldFocusForDiagnostic(graph, {
        edgeId: 'e',
        state: 'incompatible',
        layer: 'media',
        message: 'x',
      }),
    ).toBeNull();
  });
});
