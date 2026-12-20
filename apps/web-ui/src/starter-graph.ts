import type { BlackboardSnapshot, GraphIR } from '@secondloop/core';
import { computeBlackboardContentHash } from '@secondloop/core';

/**
 * The draft a brand-new workspace starts from.
 *
 * A first-run canvas that says "no draft" and nothing else is a dead end, and a blank graph
 * is worse: it has no valid starting shape to learn from. So the bootstrap is the smallest
 * pipeline that both validates and runs — an entry artifact, one step, the artifact it
 * produces — which is also the shape every later graph copies: artifact → step → artifact.
 *
 * The step is a `light` deterministic transform rather than a skill. Issue #42 removed the
 * built-in content skills, and a starter that stayed bound to one of them would point at a
 * package that no longer exists; a `format_transform` step needs no skill, no model
 * credentials and no sandbox, so a fresh workspace can press Run immediately and see a real
 * result. The ports below are its own contract, not a copy of a deleted skill's.
 *
 * The ids are fixed rather than generated so a half-finished bootstrap cannot produce two
 * graphs with different ids for the same workspace.
 */

export const STARTER_GRAPH_ID = 'xhs-card-pipeline';

const STEP_BUDGET = {
  maxTokens: 8192,
};

export function starterGraph(): GraphIR {
  return {
    graphId: STARTER_GRAPH_ID,
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'brief',
        nodeType: 'artifact',
        label: 'Topic brief',
        dataType: { media: 'markdown', cardinality: 'single' },
        // An entry artifact is where a run starts, so it is also where this task's specific
        // input goes — which is exactly what the blackboard is not for.
        sourceInput: {
          value: '一句话写清这次要完成的任务，例如：把这份素材整理成一份可直接发布的稿子。',
        },
      },
      {
        id: 'format',
        nodeType: 'step',
        label: 'Format the brief',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: {
          mode: 'builtin_transform',
          transformOp: 'format_transform',
          transformConfig: { as: 'markdown' },
        },
        inputs: [
          {
            slot: 'source',
            label: 'Source',
            required: true,
            dataType: { media: 'markdown', cardinality: 'single' },
          },
        ],
        outputs: [
          {
            slot: 'document',
            label: 'Document',
            required: true,
            dataType: { media: 'markdown', cardinality: 'single' },
          },
        ],
        config: {},
        budget: { ...STEP_BUDGET },
      },
      {
        id: 'document',
        nodeType: 'artifact',
        label: 'Document',
        dataType: { media: 'markdown', cardinality: 'single' },
        requiresApproval: true,
        deliverable: true,
      },
    ],
    edges: [
      {
        id: 'e-brief-format-source',
        source: 'brief',
        target: 'format',
        slot: 'source',
        kind: 'data',
        direction: 'artifact_to_step',
      },
      {
        id: 'e-format-document-document',
        source: 'format',
        target: 'document',
        slot: 'document',
        kind: 'data',
        direction: 'step_to_artifact',
      },
    ],
  };
}

export const STARTER_POSITIONS: Record<string, { x: number; y: number }> = {
  brief: { x: 0, y: 120 },
  format: { x: 380, y: 96 },
  document: { x: 760, y: 120 },
};

/**
 * A blackboard with the two things that genuinely belong there.
 *
 * Deliberately not seeded with a topic: a topic is one task's input, and putting it here
 * would teach the operator to type every brief into a field that invalidates the whole
 * graph. The entries are the cross-step DNA — voice and banned words.
 */
export function starterBlackboard(): BlackboardSnapshot {
  const entries: Record<string, unknown> = {
    brandVoice: 'warm, concrete, first person; no hype',
    bannedWords: ['best', 'revolutionary', 'guaranteed'],
  };
  const assetUris: Record<string, string> = {};
  return {
    version: 1,
    contentHash: computeBlackboardContentHash(entries, assetUris),
    entries,
    assetUris,
  };
}
