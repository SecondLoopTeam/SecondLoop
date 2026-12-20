import { describe, expect, it } from 'vitest';
import type { SkillSummary } from '@secondloop/core';
import { validateTypes } from '@secondloop/core';
import { buildTemplateGraph, listTemplates } from './workflow-templates.js';

/**
 * Templates are chains of existing skills, so what these assert is the two properties that
 * make that claim true rather than decorative: every edge is type-compatible (the same
 * `validateTypes` the canvas runs), and every edge respects the artifact↔step bipartite
 * rule — a step never points at another step.
 */

function skill(overrides: Partial<SkillSummary> & Pick<SkillSummary, 'name'>): SkillSummary {
  return {
    uri: `skill://${overrides.name}`,
    name: overrides.name,
    description: overrides.description ?? `${overrides.name} does a thing. More prose follows.`,
    allowedTools: overrides.allowedTools ?? [],
    executionTier: overrides.executionTier ?? 'agentic',
    inputs: overrides.inputs ?? [],
    outputs: overrides.outputs ?? [],
    configSchema: overrides.configSchema ?? [],
  };
}

const NOTE = skill({
  name: 'xhs-note-writer',
  executionTier: 'fast',
  inputs: [],
  outputs: [
    {
      slot: 'note',
      label: 'Note',
      required: true,
      dataType: { media: 'json', cardinality: 'single', semanticTag: 'xhs-note' },
    },
  ],
});

const COVER = skill({
  name: 'xhs-cover-maker',
  inputs: [
    {
      slot: 'note',
      label: 'Note',
      required: true,
      dataType: { media: 'json', cardinality: 'single', semanticTag: 'xhs-note' },
    },
  ],
  outputs: [
    { slot: 'cover', label: 'Cover', required: true, dataType: { media: 'image', cardinality: 'single' } },
  ],
});

const BRIEF = skill({
  name: 'text-brief-writer',
  inputs: [{ slot: 'upstream', label: 'Upstream', required: false, dataType: { media: 'markdown', cardinality: 'single' } }],
  outputs: [{ slot: 'document', label: 'Document', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
});

const CARD = skill({
  name: 'image-card-maker',
  inputs: [{ slot: 'source', label: 'Source', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
  outputs: [{ slot: 'card', label: 'Card', required: true, dataType: { media: 'image', cardinality: 'single' } }],
});

const ALL = [NOTE, COVER, BRIEF, CARD];

describe('workflow-templates', () => {
  it('only lists templates whose skills all exist, in spec order', () => {
    const full = listTemplates(ALL).map((template) => template.id);
    // Exactly the two shipped combinations — no third card without skill support behind it.
    expect(full).toEqual(['xhs-image-note', 'brief-to-card']);
    // Drop the cover skill: the xhs template can no longer be built, so it must vanish.
    const partial = listTemplates([NOTE, BRIEF, CARD]).map((template) => template.id);
    expect(partial).not.toContain('xhs-image-note');
    expect(partial).toContain('brief-to-card');
    expect(listTemplates([])).toEqual([]);
  });

  it('builds a bipartite graph whose every edge is type-compatible', () => {
    for (const template of listTemplates(ALL)) {
      const graph = buildTemplateGraph(template.id, 'g-test', ALL);

      // No step → step edges; the graph alternates artifact and step.
      for (const edge of graph.edges) {
        const source = graph.nodes.find((node) => node.id === edge.source);
        const target = graph.nodes.find((node) => node.id === edge.target);
        expect(source).toBeDefined();
        expect(target).toBeDefined();
        expect(source!.nodeType).not.toBe(target!.nodeType);
      }

      // The same type checker the canvas applies must find no broken link on a fresh graph.
      const diagnostics = validateTypes(graph);
      const broken = diagnostics.filter((diagnostic) => diagnostic.layer === 'media');
      expect(broken).toEqual([]);
    }
  });

  it('feeds a no-input skill through an optional upstream port so the chain can start', () => {
    // `xhs-note-writer` declares no inputs. Left that way, the graph has no entry artifact
    // and the step has no ports and no incoming edge, so topology refuses the run and the
    // template cannot be executed at all. The optional `upstream` port is the same one the
    // starter graph gives this skill, and an optional port a skill ignores is harmless.
    const graph = buildTemplateGraph('xhs-image-note', 'g-test', ALL);
    const entry = graph.nodes.find((node) => node.id === 'entry');
    expect(entry).toBeDefined();
    expect(entry?.nodeType).toBe('artifact');

    const step = graph.nodes.find((node) => node.id === 'step-xhs-note-writer');
    expect(step?.nodeType === 'step' ? step.inputs.map((port) => port.slot) : []).toEqual([
      'upstream',
    ]);
    expect(
      graph.edges.some(
        (edge) => edge.source === 'entry' && edge.target === 'step-xhs-note-writer',
      ),
    ).toBe(true);
  });

  it('reports step/artifact counts and requirements for each template card', () => {
    const templates = listTemplates(ALL);
    const xhs = templates.find((template) => template.id === 'xhs-image-note');
    expect(xhs).toMatchObject({
      stepCount: 2,
      artifactCount: 3,
      requirements: {
        roles: ['agent', 'fast_text', 'image'],
        browser: false,
        skills: ['xhs-note-writer', 'xhs-cover-maker'],
      },
    });

    const brief = templates.find((template) => template.id === 'brief-to-card');
    expect(brief).toMatchObject({
      stepCount: 2,
      artifactCount: 3,
      requirements: {
        roles: ['agent', 'image'],
        browser: false,
        skills: ['text-brief-writer', 'image-card-maker'],
      },
    });

    const browserTemplates = listTemplates([
      NOTE,
      { ...COVER, allowedTools: ['browser_goto'] },
      BRIEF,
      CARD,
    ]);
    expect(
      browserTemplates.find((template) => template.id === 'xhs-image-note')?.requirements.browser,
    ).toBe(true);
    expect(
      browserTemplates.find((template) => template.id === 'brief-to-card')?.requirements.browser,
    ).toBe(false);
  });

  it('gives every skill output a deliverable artifact', () => {
    const graph = buildTemplateGraph('brief-to-card', 'g-test', ALL);
    const deliverables = graph.nodes.filter(
      (node) => node.nodeType === 'artifact' && node.deliverable === true,
    );
    // brief→document, card→card: one deliverable artifact per step output.
    expect(deliverables.length).toBe(2);
  });

  it('creates template steps with only the single-request maxTokens cap (Issue #30)', () => {
    const graph = buildTemplateGraph('brief-to-card', 'g-test', ALL);
    for (const node of graph.nodes) {
      if (node.nodeType === 'step') {
        expect(node.budget).toEqual({ maxTokens: 8192 });
        expect(node.budget).not.toHaveProperty('maxSteps');
        expect(node.budget).not.toHaveProperty('timeoutSec');
        expect(node.budget).not.toHaveProperty('maxTotalTokens');
      }
    }
  });
});
