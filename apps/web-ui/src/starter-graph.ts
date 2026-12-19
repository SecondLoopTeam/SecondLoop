import type { BlackboardSnapshot, GraphIR } from '@secondloop/core';
import {
  computeBlackboardContentHash,
  DEFAULT_STEP_ACTIVE_WALLCLOCK_SEC,
} from '@secondloop/core';

/**
 * The draft a brand-new workspace starts from.
 *
 * A first-run canvas that says "no draft" and nothing else is a dead end, and a blank graph
 * is worse: it has no valid starting shape to learn from. So the bootstrap is the smallest
 * pipeline that both validates and runs — a brief artifact, the step that renders it, the
 * card it produces — which is also the shape every later graph copies: artifact → step →
 * artifact.
 *
 * The ports here are copied from the real `skills/` declarations rather than invented to
 * look tidy. `image-card-maker` declares a `source: markdown` input and a `card: image`
 * output; `xhs-note-writer` declares *no* inputs, so chaining a brief into it would give it
 * an upstream artifact it never reads — a pipeline that validates and silently ignores half
 * its input.
 *
 * The ids are fixed rather than generated so a half-finished bootstrap cannot produce two
 * graphs with different ids for the same workspace.
 */

export const STARTER_GRAPH_ID = 'xhs-card-pipeline';

const CARD_STEP_BUDGET = {
  maxSteps: 15,
  maxTokens: 8192,
  timeoutSec: DEFAULT_STEP_ACTIVE_WALLCLOCK_SEC,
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
          value:
            '小红书图文卡片：一款冷萃咖啡液，主打「冰箱里放一夜，早上直接喝」。目标读者是通勤上班族。',
        },
      },
      {
        id: 'make-card',
        nodeType: 'step',
        label: 'Render the card',
        kind: 'skill',
        executionTier: 'agentic',
        skillRef: { skillId: 'image-card-maker', skillVersion: '1.0.0' },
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
            slot: 'card',
            label: 'Card',
            required: true,
            dataType: { media: 'image', cardinality: 'single' },
          },
        ],
        config: {},
        budget: { ...CARD_STEP_BUDGET },
      },
      {
        id: 'card',
        nodeType: 'artifact',
        label: 'Image card',
        dataType: { media: 'image', cardinality: 'single' },
        requiresApproval: true,
        deliverable: true,
      },
    ],
    edges: [
      {
        id: 'e-brief-make-card-source',
        source: 'brief',
        target: 'make-card',
        slot: 'source',
        kind: 'data',
        direction: 'artifact_to_step',
      },
      {
        id: 'e-make-card-card-card',
        source: 'make-card',
        target: 'card',
        slot: 'card',
        kind: 'data',
        direction: 'step_to_artifact',
      },
    ],
  };
}

export const STARTER_POSITIONS: Record<string, { x: number; y: number }> = {
  brief: { x: 0, y: 120 },
  'make-card': { x: 380, y: 96 },
  card: { x: 760, y: 120 },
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
