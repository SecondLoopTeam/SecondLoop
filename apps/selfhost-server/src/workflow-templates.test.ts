import { describe, expect, it } from 'vitest';
import type { GraphIR, SkillSummary } from '@secondloop/core';
import { buildTemplateGraph, listTemplates, templatePositions } from './workflow-templates.js';

/**
 * Templates are chains of existing skills, so what these assert is the two properties that
 * make that claim true rather than decorative: only combinations whose skills all exist are
 * offered, and the builder refuses a template it does not know instead of shipping a graph
 * with a dangling step.
 *
 * Issue #42 removed the five built-in content skills the shipped templates were built from,
 * so there is no shipped combination left. The contract is now that an empty catalogue — and
 * any catalogue at all — offers nothing, which is what makes the empty workbench hide the
 * template section.
 */

function skill(name: string): SkillSummary {
  return {
    uri: `skill://${name}`,
    name,
    description: `${name} does a thing. More prose follows.`,
    role: 'business',
    allowedTools: [],
    executionTier: 'agentic',
    inputs: [],
    outputs: [],
    configSchema: [],
  };
}

const ALL = [skill('browser-agent'), skill('skill-creator')];

describe('workflow-templates', () => {
  it('offers no template, because no shipped combination of skills survives', () => {
    expect(listTemplates(ALL)).toEqual([]);
    expect(listTemplates([])).toEqual([]);
  });

  it('refuses a template id it does not know instead of building a dangling chain', () => {
    // The two ids the shipped catalogue used to carry are gone with their skills; asking for
    // one must fail loudly rather than create a draft whose middle node has nothing to read.
    expect(() => buildTemplateGraph('xhs-image-note', 'g-test', ALL)).toThrowError(
      /unknown template: xhs-image-note/,
    );
    expect(() => buildTemplateGraph('brief-to-card', 'g-test', ALL)).toThrowError(
      /unknown template: brief-to-card/,
    );
  });

  it('lays a template graph out left to right, steps lower than artifacts', () => {
    const graph: GraphIR = {
      graphId: 'g-test',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'entry',
          nodeType: 'artifact',
          label: 'Entry',
          dataType: { media: 'markdown', cardinality: 'single' },
        },
        {
          id: 'format',
          nodeType: 'step',
          label: 'Format',
          kind: 'light',
          executionTier: 'fast',
          lightSpec: { mode: 'builtin_transform', transformOp: 'format_transform' },
          inputs: [],
          outputs: [],
          config: {},
        },
        {
          id: 'document',
          nodeType: 'artifact',
          label: 'Document',
          dataType: { media: 'markdown', cardinality: 'single' },
        },
      ],
      edges: [],
    };

    expect(templatePositions(graph)).toEqual({
      entry: { x: 0, y: 120 },
      format: { x: 380, y: 96 },
      document: { x: 760, y: 120 },
    });
  });
});