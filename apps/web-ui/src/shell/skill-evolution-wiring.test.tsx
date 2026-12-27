// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillEvolutionNodeState } from '@secondloop/core';
import {
  CanvasRuntimeContext,
  ReactFlowProvider,
  StepCard,
  type CanvasRuntimeValue,
  type StepFlowData,
} from '@secondloop/ui-canvas';
import { SkillEvolutionToast } from './SkillEvolutionToast.js';
import { evolutionEntryRoute } from './evolution-entry-route.js';

function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const app = read('../App.tsx');
const canvas = read('../../../../packages/ui-canvas/src/Canvas.tsx');
const stepCard = read('../../../../packages/ui-canvas/src/StepCard.tsx');
const drawer = read('./NodeDetailDrawer.tsx');
const panel = read('./SkillEvolutionPanel.tsx');
const modifyHistory = read('./StepModifyHistoryPanel.tsx');
const topBar = read('./TopBar.tsx');
const recordsDrawer = read('./SkillEvolutionRecordsDrawer.tsx');
const toast = read('./SkillEvolutionToast.tsx');
const trialDialog = read('./SkillVersionTrialDialog.tsx');
const stepEditStream = read('./useStepEditTaskStream.ts');

describe('Skill evolution shell wiring (Issue #153 分家)', () => {
  it('loads GET /workbench/evolution by the current draft graph and refreshes on revision', () => {
    expect(app).toContain('getSkillEvolutionState(graphId)');
    expect(app).toMatch(/getSkillEvolutionState\(graphId\)[\s\S]*?setEvolution\(\{ graphId, nodes: result\.nodes \?\? \{\} \}\)/u);
    expect(app).toMatch(/useEffect\(\(\) => \{\s*void reloadEvolution\(evolutionGraphId\);\s*\}, \[evolutionGraphId, preview\.revision, reloadEvolution\]\);/u);
  });

  it('top-bar badge counts only live auto pending suggestions', () => {
    expect(topBar).toContain('data-evolution-entry="true"');
    expect(topBar).toContain('data-evolution-pending-badge="true"');
    expect(topBar).toContain('优化建议');
    expect(topBar).not.toContain('技能优化动态');
    expect(app).toContain('pendingAutoSuggestionCount');
    expect(app).toContain("node.pending.origin === 'auto_evolution'");
    expect(app).toContain('evolutionPendingCount={pendingAutoSuggestionCount}');
    expect(app).not.toContain('evolutionUnreadCount');
  });

  it('the 优化建议 drawer is a pending-only inbox with a collapsed archive', () => {
    expect(app).toContain('<SkillEvolutionRecordsDrawer');
    expect(recordsDrawer).toContain('优化建议');
    expect(recordsDrawer).toContain('data-evolution-pending-list="true"');
    expect(recordsDrawer).toContain('data-evolution-processed-section="true"');
    expect(recordsDrawer).toContain('已处理记录');
    expect(recordsDrawer).not.toContain('data-evolution-filter');
    expect(recordsDrawer).not.toContain('data-evolution-version-timeline');
    expect(recordsDrawer).not.toContain('data-evolution-unread-count');
  });

  it('the step drawer has a fourth 修改历史 tab fed by StepModifyHistoryPanel', () => {
    expect(drawer).toContain("export type DrawerTab = 'overview' | 'settings' | 'history' | 'versions';");
    expect(drawer).toContain("{ key: 'versions', label: '修改历史' }");
    expect(drawer).toContain('<StepModifyHistoryPanel');
    // The version block is gone from 设置与指令.
    expect(drawer).not.toContain('<SkillEvolutionPanel');
    expect(drawer).not.toContain('停用当前生效版本');
    expect(modifyHistory).toContain('data-step-modify-history="true"');
    expect(modifyHistory).toContain('data-version-current-badge="true"');
    expect(modifyHistory).toContain('恢复到此版本');
    expect(modifyHistory).toContain('恢复为初始默认技能');
  });

  it('routes every history entry straight to the 修改历史 tab', () => {
    // Canvas card routing goes through evolutionEntryRoute (real click test below).
    expect(app).toContain('evolutionEntryRoute(focus, evolutionNodes[focus.nodeId])');
    expect(app).toContain('if (route.kind === \'history\')');
    // Toast baseline / version-records shortcuts.
    expect(app).toMatch(/onViewBaseline=\{\(\) => \{[\s\S]*?openStepModifyHistory\(nodeId\);/u);
    expect(app).toMatch(/onViewVersionRecords=\{\(\) => \{[\s\S]*?openStepModifyHistory\(nodeId\);/u);
    // Concurrency panel entry.
    expect(drawer).toContain("onViewVersions={() => props.onSelectNode(node.id, 'versions')}");
    // The shared opener sets the versions tab.
    expect(app).toMatch(/const openStepModifyHistory = useCallback\([\s\S]*?setDrawerTab\('versions'\)/u);
  });

  it('removes the retire-version dead code end to end', () => {
    expect(app).not.toContain('SkillVersionRetireDialog');
    expect(app).not.toContain('promptRetireVersion');
    expect(app).not.toContain('handleConfirmRetireVersion');
    expect(app).not.toContain('retireDialogDataFor');
    expect(trialDialog).not.toContain('SkillVersionRetireDialog');
    expect(trialDialog).not.toContain('停用当前生效版本');
  });

  it('records the step AI change summary on manual apply', () => {
    expect(stepEditStream).toContain('changeSummary');
    expect(stepEditStream).toMatch(
      /const changeSummary =\s*baseView\.summary\.trim\(\) !== '' \? baseView\.summary\.trim\(\) : instructionText\.trim\(\);/u,
    );
  });

  it('the clean diff strips YAML frontmatter and keeps semantic tokens', () => {
    expect(panel).toContain('stripSkillFrontmatter');
    expect(panel).toContain('SkillRuleDiff');
  });

  it('P2-8: the legacy SkillEvolutionPanel is gone; the drawer is the real pending entry', () => {
    expect(panel).not.toContain('export function SkillEvolutionPanel');
    expect(panel).not.toContain('data-evolution-panel="pending"');
    expect(panel).not.toContain('trialSafetyFromState');
    expect(recordsDrawer).toContain('data-evolution-action="accept"');
    expect(recordsDrawer).toContain('data-evolution-action="reject"');
    expect(recordsDrawer).toContain('data-evolution-action="start-trial"');
    expect(panel).toContain('data-skill-markdown-diff');
    expect(panel).toContain('data-diff-file=');
  });

  it('P2-6: guards version-detail fetches with a monotonic sequence', () => {
    expect(app).toContain('skillVersionDetailsSeqRef');
    expect(app).toContain('const seq = skillVersionDetailsSeqRef.current + 1;');
    expect(app).toContain('if (seq !== skillVersionDetailsSeqRef.current) return;');
  });

  it('P2-5: never builds a v1 label from baseSkillVersion in App', () => {
    expect(app).not.toContain('baseSkillVersion');
  });

  it('keeps the four-state step card footer and the toast wiring', () => {
    expect(stepCard).toContain('已自动优化');
    expect(stepCard).toContain('data-evolution-badge="applied"');
    expect(canvas).toContain('onOpenEvolution');
    expect(toast).toContain('EVOLUTION_TOAST_AUTO_DISMISS_MS = 6000');
    expect(app).toContain('<SkillEvolutionToast');
  });
});

const noop = (): void => undefined;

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

function baseRuntime(over: Partial<CanvasRuntimeValue>): CanvasRuntimeValue {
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
      removedNodeIds: [],
      addedEdges: [],
      modifiedEdgeIds: [],
      removedEdgeIds: [],
    },
    diagnostics: [],
    ...over,
  } as CanvasRuntimeValue;
}

async function mountElement(element: React.ReactElement): Promise<{
  container: HTMLDivElement;
  unmount(): Promise<void>;
}> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function click(container: HTMLElement, selector: string): void {
  act(() => {
    container.querySelector(selector)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('Issue #153 entry routing — real clicks (P1-1)', () => {
  it('applied canvas card opens 修改历史; pending card keeps nodeId+recordId focus in 优化建议', async () => {
    const onHistory = vi.fn();
    const onSuggestions = vi.fn();
    const appliedState: SkillEvolutionNodeState = {
      applied: {
        proposalId: 'prop-applied',
        variantId: 'v',
        summary: '已自动优化',
        previousVariant: { skillMarkdown: '', scripts: {} },
        createdAt: '2026-02-01T00:00:00.000Z',
        origin: 'auto_evolution',
      },
    };
    const runtime = baseRuntime({
      evolution: { n1: appliedState },
      onOpenEvolutionRecord: (focus) => {
        const route = evolutionEntryRoute(focus, appliedState);
        if (route.kind === 'history') onHistory(route.nodeId);
        else onSuggestions(route.focus);
      },
    });
    const applied = await mountElement(
      <ReactFlowProvider>
        <CanvasRuntimeContext.Provider value={runtime}>
          {React.createElement(StepCard, { id: 'n1', data: stepData, selected: false } as never)}
        </CanvasRuntimeContext.Provider>
      </ReactFlowProvider>,
    );
    click(applied.container, '[data-evolution-action="view-diff"]');
    expect(onHistory).toHaveBeenCalledWith('n1');
    expect(onSuggestions).not.toHaveBeenCalled();
    await applied.unmount();

    const pendingState: SkillEvolutionNodeState = {
      pending: {
        id: 'prop-pending',
        workspaceId: 'ws',
        graphId: 'g1',
        nodeId: 'n1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: { skillMarkdown: '旧', scripts: {} },
        proposedVariant: { skillMarkdown: '新', scripts: {} },
        skillPackageDiff: {
          skillMarkdownChanged: true,
          scripts: { added: [], updated: [], removed: [] },
        },
        summary: '待确认',
        status: 'pending',
        origin: 'auto_evolution',
        createdAt: '2026-02-01T00:00:00.000Z',
      },
    };
    const pendingRuntime = baseRuntime({
      evolution: { n1: pendingState },
      onOpenEvolutionRecord: (focus) => {
        const route = evolutionEntryRoute(focus, pendingState);
        if (route.kind === 'history') onHistory(route.nodeId);
        else onSuggestions(route.focus);
      },
    });
    const pending = await mountElement(
      <ReactFlowProvider>
        <CanvasRuntimeContext.Provider value={pendingRuntime}>
          {React.createElement(StepCard, { id: 'n1', data: stepData, selected: false } as never)}
        </CanvasRuntimeContext.Provider>
      </ReactFlowProvider>,
    );
    click(pending.container, '[data-evolution-action="review"]');
    expect(onSuggestions).toHaveBeenCalledWith({ nodeId: 'n1', recordId: 'prop-pending' });
    expect(onHistory).toHaveBeenCalledTimes(1);
    await pending.unmount();
  });

  it('rolled_back toast opens 修改历史, not the empty-focus suggestions inbox', async () => {
    const onViewReason = vi.fn();
    const onViewVersionRecords = vi.fn();
    const toast = await mountElement(
      <SkillEvolutionToast
        stepName="抓取视频点赞"
        variant="rolled_back"
        onViewDiff={vi.fn()}
        onViewReason={onViewReason}
        onViewVersionRecords={onViewVersionRecords}
        onClose={vi.fn()}
      />,
    );
    click(toast.container, '[data-evolution-toast-action="view-reason"]');
    expect(onViewVersionRecords).toHaveBeenCalledTimes(1);
    expect(onViewReason).not.toHaveBeenCalled();
    await toast.unmount();
  });

  it('failed toast still opens the suggestions inbox reason', async () => {
    const onViewReason = vi.fn();
    const toast = await mountElement(
      <SkillEvolutionToast
        stepName="抓取视频点赞"
        variant="failed"
        onViewDiff={vi.fn()}
        onViewReason={onViewReason}
        onClose={vi.fn()}
      />,
    );
    click(toast.container, '[data-evolution-toast-action="view-reason"]');
    expect(onViewReason).toHaveBeenCalledTimes(1);
    await toast.unmount();
  });
});
