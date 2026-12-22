import { describe, expect, it } from 'vitest';
import type { RunModelSnapshotV1, RunView } from '@secondloop/core';
import {
  modelSnapshotForNode,
  readRunModelSnapshot,
  withRunModelSnapshotDto,
} from './run-status.js';

/**
 * Issue #64 (Ticket 3): `RunView`/`RunNodeView` model snapshot DTO projection.
 *
 * The projection reads `runs.model_snapshot`, exposes the full snapshot on the view and each
 * node's `llm`/`image` slice on the node, and maps old runs (no column value) to `null`.
 */

const snapshot: RunModelSnapshotV1 = {
  version: 1,
  resolvedAt: '2026-06-01T08:00:00.000Z',
  defaults: { llm: 'model-a', image: 'model-image' },
  steps: {
    'step-1': {
      llm: {
        modelId: 'model-a',
        modelKey: 'wire-a',
        displayName: '强力模型',
        providerId: 'provider-a',
        providerName: '渠道 A',
        protocol: 'openai',
        reasoningEffort: 'high',
        temperature: 0.2,
        capabilitiesFingerprint: 'fp-llm',
      },
      image: {
        modelId: 'model-image',
        modelKey: 'wire-image',
        displayName: '生图模型',
        providerId: 'provider-a',
        providerName: '渠道 A',
        protocol: 'openai',
        temperature: null,
        capabilitiesFingerprint: 'fp-image',
      },
    },
    'step-transform': {},
  },
};

function runView(): RunView {
  return {
    runId: 'run-1',
    workspaceId: 'ws-1',
    graphId: 'graph-1',
    graphVersion: 1,
    runNumber: 1,
    status: 'succeeded',
    createdAt: '2026-06-01T08:00:00.000Z',
    updatedAt: '2026-06-01T08:01:00.000Z',
    lastSeq: 0,
    nodes: [
      { nodeId: 'step-1', nodeType: 'step', state: 'succeeded', attempt: 1 },
      { nodeId: 'artifact-out', nodeType: 'artifact', state: 'succeeded', attempt: 1 },
      { nodeId: 'step-transform', nodeType: 'step', state: 'succeeded', attempt: 1 },
    ],
  };
}

describe('run model snapshot DTO (Issue #64)', () => {
  it('exposes the frozen snapshot on RunView and per-step slices on RunNodeView', () => {
    const view = withRunModelSnapshotDto(runView(), snapshot);

    expect(view.modelSnapshot).toEqual(snapshot);
    const stepNode = view.nodes.find((node) => node.nodeId === 'step-1')!;
    expect(stepNode.modelSnapshot).toEqual(snapshot.steps['step-1']);
    expect(stepNode.modelSnapshot?.llm).toMatchObject({
      providerName: '渠道 A',
      displayName: '强力模型',
      reasoningEffort: 'high',
    });
    expect(stepNode.modelSnapshot?.image).toMatchObject({
      providerName: '渠道 A',
      displayName: '生图模型',
      temperature: null,
    });
    // Artifact nodes are not steps and carry no model slice.
    expect(view.nodes.find((node) => node.nodeId === 'artifact-out')!.modelSnapshot).toBeNull();
    // A deterministic transform step has an empty frozen slice, not null.
    expect(
      view.nodes.find((node) => node.nodeId === 'step-transform')!.modelSnapshot,
    ).toEqual({});
    // The DTO never carries credentials or endpoints.
    const json = JSON.stringify(view);
    expect(json).not.toMatch(/apiKey|baseUrl|api_key|base_url/u);
  });

  it('maps an old run without model_snapshot to null on the view and every node', () => {
    const oldRow = { modelSnapshot: null };
    expect(readRunModelSnapshot(oldRow)).toBeNull();
    expect(readRunModelSnapshot({})).toBeNull();
    expect(readRunModelSnapshot({ modelSnapshot: { version: 2 } })).toBeNull();

    const view = withRunModelSnapshotDto(runView(), readRunModelSnapshot(oldRow));
    expect(view.modelSnapshot).toBeNull();
    for (const node of view.nodes) expect(node.modelSnapshot).toBeNull();
  });

  it('reads the snapshot from the row column and returns null for unknown node ids', () => {
    expect(readRunModelSnapshot({ modelSnapshot: snapshot })).toEqual(snapshot);
    expect(modelSnapshotForNode(snapshot, 'step-1')).toEqual(snapshot.steps['step-1']);
    expect(modelSnapshotForNode(snapshot, 'missing')).toBeNull();
    expect(modelSnapshotForNode(null, 'step-1')).toBeNull();
  });
});
