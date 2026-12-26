import { describe, expect, it } from 'vitest';
import type { ArtifactNode, StepNode } from '@secondloop/core';
import {
  ARTIFACT_NODE_SIZE,
  FOLDED_ARTIFACT_SIZE,
  STEP_NODE_SIZE,
  estimateNodeSize,
  resolveNodeSize,
} from './node-size.js';

/**
 * The estimate is the pre-measurement box the layout uses. Its job is to be *big enough*:
 * an estimate that is too small stacks cards before the first measurement lands, and one
 * that is too large only leaves a gap. These pin the two rules that matter — the measurement
 * always wins, and a folded artifact is a capsule, not a card.
 */

function artifact(overrides: Partial<ArtifactNode> = {}): ArtifactNode {
  return {
    id: 'a',
    nodeType: 'artifact',
    label: 'a',
    dataType: { media: 'markdown', cardinality: 'single' },
    ...overrides,
  };
}

function step(): StepNode {
  return {
    id: 's',
    nodeType: 'step',
    label: 's',
    kind: 'skill',
    executionTier: 'fast',
    inputs: [],
    outputs: [],
    config: {},
    budget: { maxTokens: 100_000 },
  };
}

describe('estimateNodeSize', () => {
  it('models a text artifact and an idle step at their declared widths', () => {
    expect(estimateNodeSize(artifact()).width).toBe(ARTIFACT_NODE_SIZE.width);
    expect(estimateNodeSize(step()).width).toBe(STEP_NODE_SIZE.width);
    expect(estimateNodeSize(step()).height).toBe(68);
  });

  it('gives an image artifact room for a 16:10 frame, and more when it waits for a decision', () => {
    const image = artifact({ dataType: { media: 'image', cardinality: 'single' } });
    expect(estimateNodeSize(image).height).toBeGreaterThan(estimateNodeSize(artifact()).height);
    expect(estimateNodeSize(image, { awaitingApproval: true }).height).toBeGreaterThan(
      estimateNodeSize(image).height,
    );
  });

  it('folds a rejected branch candidate to a capsule', () => {
    const image = artifact({ dataType: { media: 'image', cardinality: 'list' } });
    expect(estimateNodeSize(image, { branchOutcome: 'rejected' })).toEqual(FOLDED_ARTIFACT_SIZE);
    expect(
      estimateNodeSize(image, { state: 'skipped', skipReason: 'branch_not_selected' }),
    ).toEqual(FOLDED_ARTIFACT_SIZE);
  });

  it('makes a running or failed step taller than an idle one', () => {
    expect(estimateNodeSize(step(), { state: 'running' }).height).toBeGreaterThan(
      estimateNodeSize(step()).height,
    );
    expect(estimateNodeSize(step(), { state: 'failed' }).height).toBeGreaterThan(
      estimateNodeSize(step()).height,
    );
  });

  it('grows an artifact estimate for the busy banner and the failure recovery area', () => {
    const idle = estimateNodeSize(artifact()).height;
    expect(estimateNodeSize(artifact(), { state: 'running' }).height).toBeGreaterThan(idle);
    expect(estimateNodeSize(artifact(), { state: 'queued' }).height).toBeGreaterThan(idle);
    expect(estimateNodeSize(artifact(), { state: 'failed' }).height).toBeGreaterThan(idle);
  });

  it('adds a row per named handle once a step forks', () => {
    expect(estimateNodeSize(step(), { branchCount: 2 }).height).toBeGreaterThan(
      estimateNodeSize(step()).height,
    );
    expect(estimateNodeSize(step(), { branchCount: 3 }).height).toBeGreaterThan(
      estimateNodeSize(step(), { branchCount: 2 }).height,
    );
  });

  it('adds the branch rail on top of running and failed state heights', () => {
    const idle = estimateNodeSize(step()).height;
    const idleFork = estimateNodeSize(step(), { branchCount: 2 }).height;
    const running = estimateNodeSize(step(), { state: 'running' }).height;
    const runningFork = estimateNodeSize(step(), { state: 'running', branchCount: 2 }).height;
    const failed = estimateNodeSize(step(), { state: 'failed' }).height;
    const failedFork = estimateNodeSize(step(), { state: 'failed', branchCount: 2 }).height;

    expect(runningFork - running).toBe(idleFork - idle);
    expect(failedFork - failed).toBe(idleFork - idle);
    expect(runningFork).toBeGreaterThan(running);
    expect(failedFork).toBeGreaterThan(failed);
  });
});

describe('resolveNodeSize', () => {
  it('trusts a positive measurement over the estimate', () => {
    const measured = new Map([['a', { width: 300, height: 222 }]]);
    expect(resolveNodeSize(artifact(), measured)).toEqual({ width: 300, height: 222 });
  });

  it('falls back to the estimate when the measurement is empty or not there', () => {
    expect(resolveNodeSize(artifact(), new Map([['a', { width: 0, height: 0 }]]))).toEqual(
      estimateNodeSize(artifact()),
    );
    expect(resolveNodeSize(artifact())).toEqual(estimateNodeSize(artifact()));
  });
});
