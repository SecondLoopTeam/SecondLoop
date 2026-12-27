import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Source-level wiring locks for Issue #52 stage B (WP-B5).
 *
 * These pin the contract routes, the four Stitch screens' key copy and the shell wiring so a
 * refactor cannot quietly drop a call site. Pure behaviour lives in `concurrency.test.ts`,
 * `reviewItems.test.ts`, `trialScope` helpers and the component tests.
 */

const app = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
const topRail = readFileSync(new URL('./shell/CanvasTopRail.tsx', import.meta.url), 'utf8');
const api = readFileSync(new URL('./api.ts', import.meta.url), 'utf8');
const drawer = readFileSync(new URL('./shell/NodeDetailDrawer.tsx', import.meta.url), 'utf8');
const panel = readFileSync(new URL('./shell/NodeConcurrencyPanel.tsx', import.meta.url), 'utf8');
const console_ = readFileSync(new URL('./shell/BatchReviewConsole.tsx', import.meta.url), 'utf8');
const trial = readFileSync(new URL('./shell/TrialRunControls.tsx', import.meta.url), 'utf8');
const topBar = readFileSync(new URL('./shell/TopBar.tsx', import.meta.url), 'utf8');
const storage = readFileSync(new URL('./shell/StorageSettings.tsx', import.meta.url), 'utf8');
const canvas = readFileSync(
  new URL('../../../packages/ui-canvas/src/Canvas.tsx', import.meta.url),
  'utf8',
);
const overlay = readFileSync(
  new URL('../../../packages/ui-canvas/src/ConcurrencyOverlay.tsx', import.meta.url),
  'utf8',
);
const graphToFlow = readFileSync(
  new URL('../../../packages/ui-canvas/src/graph-to-flow.ts', import.meta.url),
  'utf8',
);
const runtimeEdge = readFileSync(
  new URL('../../../packages/ui-canvas/src/RuntimeEdge.tsx', import.meta.url),
  'utf8',
);
const styles = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
const artifactCard = readFileSync(
  new URL('../../../packages/ui-canvas/src/ArtifactCard.tsx', import.meta.url),
  'utf8',
);
const stepCard = readFileSync(
  new URL('../../../packages/ui-canvas/src/StepCard.tsx', import.meta.url),
  'utf8',
);

describe('stage B API contract', () => {
  it('wires the items + approval + auto-release + retry routes', () => {
    expect(api).toContain('export function getNodeItems(');
    expect(api).toMatch(/nodes\/\$\{encodeURIComponent\(nodeId\)\}\/items`/u);
    expect(api).toContain('export function submitItemApproval(');
    expect(api).toMatch(/items\/\$\{encodeURIComponent\(itemKey\)\}\/approval`/u);
    expect(api).toContain('export function submitBatchApproval(');
    expect(api).toContain('/items/batch-approval');
    expect(api).toContain('export function putAutoRelease(');
    expect(api).toContain('/auto-release');
    expect(api).toContain("'PUT'");
    expect(api).toContain('export function retryFailedItems(');
    expect(api).toContain('/items/retry-failed');
  });

  it('wires the freeze-list + sample-trial + trialScope contract', () => {
    expect(api).toContain('export function freezeList(');
    expect(api).toContain('/freeze-list');
    expect(api).toContain('export function sampleTrial(');
    expect(api).toContain('/sample-trial');
    expect(api).toContain('TrialScope');
    expect(api).toContain('trialScope?: TrialScope');
    expect(api).toContain('TrialScope');
    expect(api).toContain('n?: number');
    expect(api).toContain('itemKeys?: string[]');
  });
});

describe('B4 hot-inheritance evolution status', () => {
  it('keeps the workspace-scoped evolution-status client but drops the dead drawer poll', () => {
    expect(api).toContain('export function getNodeEvolutionStatus(');
    expect(api).toMatch(/nodes\/\$\{encodeURIComponent\(nodeId\)\}\/evolution-status`/u);
    expect(app).not.toContain('getNodeEvolutionStatus');
    expect(app).not.toContain('evolutionStatusByNode');
    expect(app).not.toContain('hotInheritByNode');
  });

  it('removes the deprecated hot-inherit pass-through while keeping the AI auto-optimized line', () => {
    expect(drawer).not.toContain('hotInheritByNode');
    expect(drawer).not.toContain('hotInherit=');
    expect(panel).not.toContain('hotInherit');
    expect(panel).not.toContain('HotInheritView');
    expect(panel).toContain('已自动优化');
  });
});

describe('B3 final approval response shapes', () => {
  it('types the item/batch/auto-release/retry responses', () => {
    expect(api).toContain('export interface ItemApprovalResponse');
    expect(api).toContain('export interface BatchApprovalResponse');
    expect(api).toContain('export interface AutoReleaseResponse');
    expect(api).toContain('export interface RetryFailedItemsResponse');
    expect(api).toContain('ok: true');
    expect(api).toContain('enabled: boolean');
    expect(api).toContain('runId: string');
    expect(api).toContain('itemKeys: string[]');
  });

  it('follows the child run started by retry-failed', () => {
    expect(app).toContain('setSelectedRunId(result.runId)');
    expect(app).toContain('RetryFailedItemsResponse');
  });
});

describe('freeze list reuses any upstream intermediate list', () => {
  it('offers every list artifact, not just entries', () => {
    expect(app).toContain("node.nodeType === 'artifact' && node.dataType.cardinality === 'list'");
    expect(app).not.toMatch(/freezeCandidates[\s\S]{0,200}entryArtifactIds/u);
    expect(app).toContain('frozenLists');
    expect(app).toContain('frozenListId');
  });
});

describe('canvas flat-tiled concurrency visuals', () => {
  it('renders both overlay layers with node items and trial badge', () => {
    expect(canvas).toContain('ConcurrencyOverlay');
    expect(canvas).toContain('layer="background"');
    expect(canvas).toContain('layer="foreground"');
    expect(canvas).toContain('nodeItems={nodeItems}');
    expect(canvas).toContain('trialRun: trialRun === true');
    expect(canvas).toContain('onOpenConcurrency');
    expect(artifactCard).not.toContain('试跑预览');
  });

  it('draws solid swimlanes, card-matched stacks and embedded badges without decorative strands', () => {
    expect(overlay).toContain('laneBadgeLabel');
    expect(overlay).toContain('itemCountBadge');
    expect(overlay).toContain('ConcurrencyBadge');
    expect(overlay).toContain('ConcurrencyBadgeContext');
    expect(overlay).toContain('ConcurrencyHoverContext');
    expect(overlay).toContain('useNodeConcurrencyBadge');
    expect(overlay).toContain('data-fanout-badge');
    expect(overlay).toContain('data-fanout-badge-mode');
    expect(overlay).toContain('data-stack-shadow');
    expect(overlay).toContain('data-stack-layer');
    expect(overlay).toContain('data-lane-swimlane');
    expect(overlay).toContain('data-overlay-readonly');
    expect(overlay).toContain('data-lane-family-lit');
    expect(overlay).toContain('data-lane-highlight');
    expect(overlay).toContain('data-source-highlight');
    // The old decorative second geometry is gone: no strand paths, parallel tracks or
    // dashed connector boxes; the real RuntimeEdge carries every connection now.
    expect(overlay).not.toContain('fanoutStrandPaths');
    expect(overlay).not.toContain('parallelTrackLines');
    expect(overlay).not.toContain('convergenceStrandPaths');
    expect(overlay).not.toContain('stackOffset');
    expect(overlay).not.toContain('data-connector');
    expect(overlay).not.toContain('border-dashed');
    expect(overlay).not.toContain('ring-accent/40');
    expect(overlay).not.toContain('🔗');
    expect(overlay).not.toContain('◆');
    // The progress line lives inside the step card now, which also carries its badge.
    expect(stepCard).toContain('data-concurrency-progress');
    expect(stepCard).toContain('progressSummary');
    expect(stepCard).toContain('ConcurrencyBadge');
    expect(overlay).not.toContain('data-concurrency-progress');
    // The swimlanes are painted inside the flow viewport, not under its opaque canvas layer.
    expect(canvas).toContain('ViewportPortal');
    expect(canvas).toContain('space="flow"');
    // First-frame boxes use the real card widths/radii and tag diff ghosts.
    expect(canvas).toContain('ARTIFACT_NODE_SIZE');
    expect(canvas).toContain('STEP_NODE_SIZE');
    expect(canvas).toContain('ARTIFACT_CARD_RADIUS');
    expect(canvas).toContain('STEP_CARD_RADIUS');
    expect(canvas).toContain('ghost: true');
    expect(canvas).toContain('ConcurrencyBadgeContext.Provider');
    expect(canvas).toContain('ConcurrencyHoverContext.Provider');
  });

  it('wires the real-edge concurrencyRole across graph-to-flow, RuntimeEdge and styles', () => {
    expect(graphToFlow).toContain('concurrencyRole');
    expect(graphToFlow).toContain('laneId');
    expect(graphToFlow).toContain('edgeConcurrencyOf');
    expect(graphToFlow).toContain('deriveConcurrencyLanes');
    expect(graphToFlow).toContain("concurrencyRole: 'fanout'");
    expect(graphToFlow).toContain("concurrencyRole: 'lane'");
    expect(graphToFlow).toContain("concurrencyRole: 'converge'");

    expect(runtimeEdge).toContain('data.concurrencyRole');
    expect(runtimeEdge).toContain('data-edge-conc-role');
    expect(runtimeEdge).toContain('data-edge-conc-kind');
    expect(runtimeEdge).toContain('data-edge-conc-label');
    expect(runtimeEdge).toContain('data-edge-conc-lit');
    expect(runtimeEdge).toContain('slc-edge--conc-fanout');
    expect(runtimeEdge).toContain('slc-edge--conc-lane');
    expect(runtimeEdge).toContain('slc-edge--conc-converge');
    expect(runtimeEdge).toContain('placeEdgePill');
    expect(runtimeEdge).not.toContain('laneFanoutLabel');
    expect(runtimeEdge).toContain('laneConvergenceLabel');
    expect(runtimeEdge).toContain('ConcurrencyHoverContext');
    expect(runtimeEdge).toContain('litLaneIds');

    expect(styles).toContain('.slc-edge--conc-fanout');
    expect(styles).toContain('.slc-edge--conc-lane');
    expect(styles).toContain('.slc-edge--conc-converge');
    expect(styles).toContain('var(--sl-conc-independent)');
    expect(styles).toContain('var(--sl-conc-same)');
    expect(styles).toContain('var(--sl-conc-converge)');
  });

  it('keeps the four batch review entry points intact', () => {
    // 1) Top bar pending-review entry.
    expect(topBar).toContain('data-pending-review-entry');
    // 2) Right-hand drawer concurrency panel.
    expect(panel).toContain('data-concurrency-panel');
    // 3) The in-card ×N badge opens the batch console.
    expect(overlay).toContain('data-fanout-badge');
    expect(overlay).toContain('title="打开批量审校台"');
    expect(overlay).toContain('onOpenConcurrency');
    // 4) The deliverable artifact card review button.
    expect(artifactCard).toContain('onOpenReview');
    expect(artifactCard).toContain('全屏审校');
    // Issue #169: a read-only snapshot's floating action reads 全屏查看 instead.
    expect(artifactCard).toContain('全屏查看');
    expect(artifactCard).toContain('审校');
  });
});

describe('right-hand step drawer concurrency section', () => {
  it('mounts the panel for a lane step and passes the item state', () => {
    expect(drawer).toContain('ConcurrencyStepPanel');
    expect(drawer).toContain('laneForStep(graph, node.id)');
    expect(drawer).toContain('itemsByNode');
    expect(drawer).toContain('onItemApproval');
    expect(drawer).toContain('onSampleTrial');
    expect(drawer).toContain('onSetLineage');
  });

  it('keeps the slimmed Issue #159 overview and drops the old developer controls', () => {
    expect(drawer).toContain('data-concurrency-intro');
    expect(panel).not.toContain('data-concurrency-intro');
    expect(panel).not.toContain('concurrencyIntro');
    expect(panel).toContain('data-batch-execution-summary');
    expect(panel).toContain('data-execution-mode');
    expect(panel).toContain('同时运行（更快）');
    expect(panel).toContain('依次逐条（更稳、防风控）');
    expect(panel).toContain('查看全部条目');
    expect(panel).toContain('仅重跑失败的');
    expect(panel).toContain('挑 1 条试跑这一步');
    expect(panel).toContain('用此条试跑这一步');
    expect(panel).toContain('改前（');
    expect(panel).toContain('改后（');
    expect(panel).toContain('已自动优化');
    expect(panel).toContain('查看改动');
    expect(panel).not.toContain('修改全体模板');
    expect(panel).not.toContain('仅调单条');
    expect(panel).not.toContain('并发血统对齐');
    expect(panel).not.toContain('独立新列表');
    expect(panel).not.toContain('逐条对应（沿用原 ID）');
    expect(panel).not.toContain('串行合并队列');
    expect(panel).not.toContain('保存模板');
    expect(panel).not.toContain('保存并仅重跑失败的');
    expect(panel).not.toContain('单条微调放行');
  });
});

describe('full-screen batch review console + progress matrix', () => {
  it('has the six filters and the streaming action bar', () => {
    expect(console_).toContain('REVIEW_FILTERS');
    expect(console_).toContain('采纳并放行 (Enter)');
    expect(console_).toContain('驳回重跑此条 (R)');
    expect(console_).toContain('剔除此条 (Del)');
    expect(console_).toContain('放行当前全部已就绪项');
    expect(console_).toContain('本节点后续新产出自动放行');
    expect(console_).toContain('一键仅重试失败的');
    expect(console_).toContain('查看此条 Agent 实时过程 / 网页接管');
    expect(console_).toContain('ArtifactContentPanel');
    expect(console_).toContain('ArtifactContentModel');
  });

  it('handles keyboard shortcuts and guards interactive targets', () => {
    expect(console_).toContain("event.key === 'Enter'");
    expect(console_).toContain("event.key === 'Delete'");
    expect(console_).toContain("event.key === 'r' || event.key === 'R'");
    expect(console_).toContain('isInteractiveTarget(event.target)');
    expect(console_).toContain('if (event.defaultPrevented) return;');
    expect(console_).toContain("if (event.key === 'Escape')");
    expect(console_).toContain('advanceFrom(key)');
  });

  it('ships the progress matrix with per-row retry and retry-failed', () => {
    expect(console_).toContain('data-progress-matrix="true"');
    expect(console_).toContain('并发进度矩阵');
    expect(console_).toContain('单条重试');
    expect(console_).toContain('一键仅重试失败项');
    expect(console_).toContain('onRetryFailed([itemKey])');
    expect(console_).toContain('text-excluded-ink line-through');
    // Six filters wrap inside the 300px column instead of scrolling off its right edge.
    expect(console_).toContain('flex shrink-0 flex-wrap items-center gap-1');
    expect(console_).not.toContain('overflow-x-auto whitespace-nowrap');
  });

  it('is mounted and wired by the shell', () => {
    expect(app).toContain('<BatchReviewConsole');
    expect(app).toContain('handleItemApproval');
    expect(app).toContain('handleBatchApproval');
    expect(app).toContain('handleSetAutoRelease');
    expect(app).toContain('handleRetryFailedItems');
    expect(app).toContain('handleSampleTrial');
    expect(app).toContain('pendingReviewEntry');
    expect(topBar).toContain('data-pending-review-entry');
  });
});

describe('trial-run three tiers + freeze list', () => {
  it('sits beside the run button and posts trialScope', () => {
    expect(topBar).toContain('trialSlot');
    expect(topBar).toContain('pendingReview');
    expect(app).toContain('<TrialRunControls');
    expect(app).toContain('buildTrialScope(trialState)');
    expect(app).toContain('...(trialScope === undefined ? {} : { trialScope })');
    expect(app).toContain('setTrialRunIds');
    expect(app).toContain('trialRun={trialRun}');
    expect(app).toContain('handleTrialToFull');
    expect(trial).toContain('试跑1条');
    expect(trial).toContain('前N条');
    expect(trial).toContain('手选指定条目');
    expect(trial).toContain('全量');
    // The freeze control moved to the list artifact cards, reachable from any list.
    expect(trial).not.toContain('data-freeze-list');
    expect(trial).not.toContain('data-freeze-node-select');
    expect(artifactCard).toContain('冻结为测试数据');
    expect(app).toContain('freezeList(targetRunId, nodeId)');
    expect(app).toContain('freezeCandidates');
  });
});

describe('stage A P2 cleanups', () => {
  it('dedupes the snapshot banner and drives the running notice from the overlay', () => {
    // The single read-only banner copy + prominent exit button (Issue #122 review P2-1).
    expect(topRail).toMatch(/min-w-0 break-words[^>]*>\{snapshotText\}/u);
    expect(topRail).toContain('返回编辑草稿');
    expect(app).toContain('viewingSnapshot={viewingSnapshot}');
    expect(app).not.toContain('正在查看历史运行快照 · 切回编辑草稿');
    // The old separate draft-isolation banner is gone (review P1-5); the running-run hint is
    // driven solely by `overlay.showRunningNotice` with the spec copy.
    expect(app).not.toContain('<DraftIsolationBanner');
    expect(app).toMatch(/overlay\.showRunningNotice \? \(/u);
    expect(app).toContain('当前运行使用的是修改前版本，新修改将在下次运行生效');
    // The drawer's read-only banner carries the same snapshot copy + exit action.
    expect(drawer).toContain('正在查看历史运行快照');
    expect(drawer).toContain('onExitSnapshot');
    expect(app).toContain('onExitSnapshot={() => handleReturnToDraft()}');
  });

  it('clears the stale auto-prune notice the moment the switch is toggled', () => {
    expect(storage).toMatch(/setFeedback\(\(current\) =>[\s\S]*?startsWith\('自动清理未启用'\)[\s\S]*?\? null : current/u);
  });
});
