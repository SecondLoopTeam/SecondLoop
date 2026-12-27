// @vitest-environment happy-dom
import React, { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillEvolutionNodeState, SkillEvolutionRecordView } from '@secondloop/core';
import {
  CanvasRuntimeContext,
  ReactFlowProvider,
  StepCard,
  type CanvasRuntimeValue,
  type StepFlowData,
} from '@secondloop/ui-canvas';
import { SkillEvolutionRecordsDrawer } from './SkillEvolutionRecordsDrawer.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
});

const noop = (): void => undefined;

const failedAttempt: SkillEvolutionRecordView = {
  kind: 'attempt',
  id: 'sea:run-1:n1::1',
  nodeId: 'n1',
  runId: 'run-1',
  attempt: 1,
  status: 'failed',
  reasonCode: 'repair_brake',
  reasonMessage: '连续自动修复未解决，请人工介入检查',
  createdAt: '2026-02-01T00:00:00.000Z',
};

const nodeState: SkillEvolutionNodeState = {
  unreadCount: 1,
  latestAttempt: {
    id: failedAttempt.id,
    nodeId: 'n1',
    runId: 'run-1',
    attempt: 1,
    status: 'failed',
    reasonCode: 'repair_brake',
    reasonMessage: '连续自动修复未解决，请人工介入检查',
    createdAt: '2026-02-01T00:00:00.000Z',
  },
};

const stepData: StepFlowData = {
  nodeType: 'step',
  label: '抓取视频点赞',
  typeState: 'valid',
  kind: 'skill',
  executionTier: 'fast',
  budget: { maxTokens: 1 },
  inputPorts: [],
  outputPorts: [],
  branchOutputs: [],
  ghost: false,
};

function baseRuntime(
  over: Partial<CanvasRuntimeValue>,
): CanvasRuntimeValue {
  return {
    onRerun: noop,
    onAbort: noop,
    onDecision: noop,
    onOpenTrace: noop,
    onOpenAgent: noop,
    onOpenReview: noop,
    onOpenLogin: noop,
    onSelectNode: noop,
    onEditArtifactType: noop,
    onEditSourceInput: noop,
    onUploadSourceAsset: async () => undefined,
    onLoadPreview: noop,
    runId: null,
    lod: 'detail',
    runtimes: {},
    streams: {},
    previews: {},
    previewErrors: {},
    selectedNodeId: null,
    highlight: {
      addedNodes: [],
      modifiedNodeIds: [],
      removedNodes: [],
      addedEdges: [],
      modifiedEdgeIds: [],
      removedEdges: [],
    },
    diagnostics: [],
    ...over,
  } as CanvasRuntimeValue;
}

function Harness(props: { onMarkRecordRead(recordId: string): Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [focusRecordId, setFocusRecordId] = useState<string | null>(null);
  const runtime = baseRuntime({
    evolution: { n1: nodeState },
    onOpenEvolutionRecord: (focus) => {
      setFocusRecordId(focus.recordId ?? null);
      setOpen(true);
    },
  });
  return (
    <>
      <ReactFlowProvider>
        <CanvasRuntimeContext.Provider value={runtime}>
          {React.createElement(StepCard, { id: 'n1', data: stepData, selected: false } as never)}
        </CanvasRuntimeContext.Provider>
      </ReactFlowProvider>
      {open ? (
        <SkillEvolutionRecordsDrawer
          records={[failedAttempt]}
          nodeStates={{ n1: nodeState }}
          nodeLabel={() => '抓取视频点赞'}
          focusRecordId={focusRecordId}
          onMarkRecordRead={props.onMarkRecordRead}
          onAccept={() => undefined}
          onReject={() => undefined}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

describe('Failed step card footer → records drawer (Issue #68 F2c P1-2)', () => {
  it('opens the records drawer focused on the failed attempt, shows its reason and marks it read', async () => {
    const onMarkRecordRead = vi.fn(async () => undefined);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Harness onMarkRecordRead={onMarkRecordRead} />);
    });
    expect(container.querySelector('[data-skill-evolution-records-drawer="true"]')).toBeNull();
    const viewReason = container.querySelector<HTMLButtonElement>(
      '[data-evolution-action="view-reason"]',
    );
    expect(viewReason).not.toBeNull();
    await act(async () => {
      viewReason?.click();
    });
    expect(container.querySelector('[data-skill-evolution-records-drawer="true"]')).not.toBeNull();
    // Failed attempts are not archived; the focused record renders independently in detail.
    expect(container.querySelector('[data-evolution-record="sea:run-1:n1::1"]')).toBeNull();
    expect(container.querySelector('[data-evolution-detail-summary="true"]')?.textContent).toContain(
      '连续自动修复未解决，请人工介入检查',
    );
    expect(container.querySelector('[data-evolution-attempt-detail="true"]')).not.toBeNull();
    expect(onMarkRecordRead).toHaveBeenCalledTimes(1);
    expect(onMarkRecordRead).toHaveBeenCalledWith('sea:run-1:n1::1');
    await act(async () => root.unmount());
  });
});
