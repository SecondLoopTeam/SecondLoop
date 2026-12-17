import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ArtifactPreviewResponse, GraphIR, RunView } from '@secondloop/core';
import { ReviewModal } from './ReviewModal.js';

/**
 * F-04: a real `list` multi-image product carries its album on the run view's `mediaUrls`,
 * while the artifact preview may still describe a single object. The dispatcher must fold the
 * run view's album into the image candidates so the review modal shows every thumbnail.
 */
const noop = (): void => undefined;

function graph(): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'step-1',
        nodeType: 'step',
        label: '生成封面',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: { skillId: 'x', skillVersion: '1' },
        inputs: [],
        outputs: [],
        config: {},
        budget: { maxSteps: 10, maxTokens: 100, timeoutSec: 10 },
      },
      { id: 'art-1', nodeType: 'artifact', label: '封面', dataType: { media: 'image', cardinality: 'list' }, requiresApproval: true },
    ],
    edges: [
      { id: 'e1', source: 'step-1', target: 'art-1', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };
}

function run(): RunView {
  return {
    runId: 'run-1',
    workspaceId: 'ws',
    graphId: 'g-1',
    graphVersion: 1,
    runNumber: 1,
    status: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastSeq: 1,
    nodes: [
      {
        nodeId: 'art-1',
        state: 'waiting_approval',
        attempt: 1,
        artifact: {
          artifactId: 'a1',
          runId: 'run-1',
          nodeId: 'art-1',
          attempt: 1,
          inputHash: 'h',
          type: 'image',
          summary: 's',
          storageUri: 'sl://x',
          sizeBytes: 10,
          origin: 'run',
        },
        mediaUrls: ['/storage/one.png', '/storage/two.png', '/storage/three.png'],
      },
    ],
  };
}

describe('ReviewModal folds run-view mediaUrls into the image album (F-04)', () => {
  it('renders the full album counter from candidateRuntime.mediaUrls', () => {
    const singlePreview: ArtifactPreviewResponse = {
      artifactId: 'a1',
      media: 'image',
      url: '/storage/one.png',
      sizeBytes: 10,
      mediaUrls: ['/storage/one.png'],
    };
    const markup = renderToStaticMarkup(
      <ReviewModal
        nodeId="art-1"
        run={run()}
        graph={graph()}
        previews={{ 'art-1': singlePreview }}
        previewErrors={{}}
        onLoadPreview={noop}
        onRetryPreview={noop}
        onDecision={noop}
        onReplace={noop}
        onRestore={noop}
        onChange={noop}
        onSaveOnly={noop}
        onClose={noop}
        busy={false}
        sharedSettings={[]}
      />,
    );
    expect(markup).toContain('第 1 / 3 张');
  });
});
