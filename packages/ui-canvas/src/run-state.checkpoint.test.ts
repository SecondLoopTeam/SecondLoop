import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent, GraphIR } from '@secondloop/core';
import { deriveNodeStreams } from './run-state.js';

/**
 * A browser-login checkpoint is published against the *step* node, but the step's completion
 * arrives as an `artifact_ready` under the *artifact* it fills. Without the graph edge mapping
 * the step's checkpoint never cleared, so the card kept saying "需要登录" long after success.
 */

function graph(): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'step-1',
        nodeType: 'step',
        label: '研究',
        kind: 'skill',
        executionTier: 'agentic',
        skillRef: { skillId: 'web-researcher', skillVersion: '0.1.0' },
        config: {},
        inputs: [],
        outputs: [],
        budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
      },
      { id: 'art-1', nodeType: 'artifact', label: '报告', dataType: { media: 'markdown', cardinality: 'single' } },
    ],
    edges: [
      { id: 'e1', source: 'step-1', target: 'art-1', direction: 'step_to_artifact', slot: 'report', kind: 'data' },
    ],
  } as unknown as GraphIR;
}

function events(): CanvasStreamEvent[] {
  return [
    {
      runId: 'run-1',
      nodeId: 'step-1',
      attempt: 1,
      seq: 1,
      ts: 1,
      kind: 'checkpoint_waiting',
      payload: { checkpointKind: 'browser_login', reason: '需要扫码登录' },
    } as CanvasStreamEvent,
    {
      runId: 'run-1',
      nodeId: 'art-1',
      attempt: 1,
      seq: 2,
      ts: 2,
      kind: 'artifact_ready',
      payload: { artifactId: 'a1' },
    } as CanvasStreamEvent,
  ];
}

describe('deriveNodeStreams browser_login clearing', () => {
  it('clears the producer step checkpoint when its artifact is ready', () => {
    const streams = deriveNodeStreams(events(), graph());
    expect(streams['step-1']?.checkpoint).toBeUndefined();
    expect(streams['step-1']?.waiting).toBe(false);
  });

  it('keeps the checkpoint while the step has not produced its artifact', () => {
    const onlyCheckpoint = deriveNodeStreams(events().slice(0, 1), graph());
    expect(onlyCheckpoint['step-1']?.checkpoint?.checkpointKind).toBe('browser_login');
  });
});
