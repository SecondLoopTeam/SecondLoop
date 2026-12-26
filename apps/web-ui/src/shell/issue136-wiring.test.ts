import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const topBar = readFileSync(new URL('./TopBar.tsx', import.meta.url), 'utf8');
const liveWatch = readFileSync(new URL('./LiveWatchOverlay.tsx', import.meta.url), 'utf8');
const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
const diffAndDraft = readFileSync(new URL('./DiffAndDraft.tsx', import.meta.url), 'utf8');
const edgeWarning = readFileSync(new URL('./EdgeWarningPanel.tsx', import.meta.url), 'utf8');
const drawer = readFileSync(new URL('./NodeDetailDrawer.tsx', import.meta.url), 'utf8');
const rail = readFileSync(new URL('./CanvasTopRail.tsx', import.meta.url), 'utf8');
const queue = readFileSync(new URL('./NotificationQueue.tsx', import.meta.url), 'utf8');
const linked = readFileSync(new URL('./LinkedApplyToast.tsx', import.meta.url), 'utf8');
const skillToast = readFileSync(new URL('./SkillEvolutionToast.tsx', import.meta.url), 'utf8');

describe('Issue #136 canvas chrome wiring', () => {
  it('owns the top-centre notices in CanvasTopRail and removes the old fixed offsets', () => {
    expect(app).toContain('<CanvasTopRail');
    expect(app).toContain('viewingSnapshot={viewingSnapshot}');
    expect(app).toContain('trialRun={trialRun}');
    expect(rail).toContain('data-snapshot-banner="true"');
    expect(rail).toContain('data-trial-run-banner="true"');
    expect(rail).toContain('正在查看历史运行快照（只读');
    expect(rail).toContain('当前为试跑预览结果（可随时切全量复用缓存）');
    expect(app).not.toContain('top-[104px]');
    expect(app).not.toContain('absolute left-1/2 top-14');
    expect(app).not.toContain('absolute left-1/2 top-16');
    expect(app).not.toContain('<DraftIsolationBanner');
  });

  it('mounts every canvas toast in the top-right NotificationQueue with mutual exclusion', () => {
    expect(app).toContain('<NotificationQueue paused={runMenuOpen || openEdgeWarning !== null}>');
    const queue = app.slice(
      app.indexOf('<NotificationQueue'),
      app.indexOf('</NotificationQueue>'),
    );
    expect(queue).toContain('<SkillEvolutionToast');
    expect(queue).toContain('<LinkedApplyToast');
    expect(queue).toContain('<FieldSyncToast');
    // Opening the run-history menu gives up the top-right corner to the menu alone.
    expect(app).toMatch(/onOpenRunMenu=\{\(\) => \{[\s\S]*?setEdgeWarningNodeId\(null\);/u);
  });

  it('wires the drawer alignment and interruption entries into App', () => {
    expect(app).toContain('onOpenAlignment={(nodeId) => handleOpenAlignment(nodeId)}');
    expect(app).toContain('onOpenInterruption={openInterruptionForNode}');
    expect(drawer).toContain('data-drawer-alignment-entry="true"');
    expect(drawer).toContain('data-drawer-interruption-entry="true"');
    expect(drawer).toContain("stream?.checkpoint?.checkpointKind === 'local_network_access'");
    expect(drawer).toContain("stream?.checkpoint?.checkpointKind === 'sensitive_action'");
    expect(drawer).toContain('onOpenAlignment?(nodeId: string): void');
    expect(drawer).toContain('onOpenInterruption?(nodeId: string');
  });

  it('keeps the top bar right cluster scrollable and collapses secondary labels below 1440', () => {
    expect(topBar).not.toContain('lg:overflow-hidden');
    expect(topBar).toContain('md:ml-auto md:w-auto md:flex-nowrap md:shrink');
    expect(topBar).toContain('min-w-0 flex-wrap items-center justify-end gap-1.5 overflow-x-auto');
    expect(topBar).toMatch(/hidden min-\[1440px\]:inline">技能优化动态/u);
    expect(topBar).toMatch(/hidden min-\[1440px\]:inline">\{props\.tidyLabel \?\? '整理画布'\}/u);
    expect(topBar).toContain('ariaLabel={`交付物清单，共 ${String(props.deliverableCount)} 个`}');
  });

  it('avoids the collapsed Live Watch overlay in the diff preview and hides the minimap', () => {
    expect(app).toContain('liveWatchOpen={liveWatchCollapsedOpen}');
    expect(app).toContain('liveWatchHeight: liveWatchCollapsedHeight');
    expect(app).toContain('liveWatchRightClearance');
    expect(app).toContain('liveWatchRightClearanceForCanvas');
    expect(app).toContain('canvasWidth: canvasViewport.width');
    expect(app).toContain('canvasHeight: canvasViewport.height');
    expect(app).toContain('liveWatchCollapsedHeightForFloor');
    expect(app).toContain('onCollapsedMetricsChange');
    expect(diffAndDraft).toContain('data-diff-live-watch-open');
    expect(diffAndDraft).toContain('data-diff-live-watch-placement');
    expect(diffAndDraft).toContain('diffPreviewFloorStyle(placementOptions)');
    expect(diffAndDraft).toContain('@min-[68rem]:bottom-0');
    expect(liveWatch).toContain('ResizeObserver');
    expect(liveWatch).toContain('getBoundingClientRect()');
    expect(liveWatch).toContain('max-h-[calc(100vh-280px)]');
    expect(liveWatch).toContain("body.setAttribute('data-live-watch-open', 'true')");
    expect(liveWatch).toContain("body.removeAttribute('data-live-watch-open')");
    expect(styles).toContain("body[data-live-watch-open='true'] .react-flow__minimap");
    expect(styles).toMatch(/body\[data-live-watch-open='true'\] \.react-flow__minimap \{\s*display: none;/u);
  });

  it('partitions the top rail, notification queue and edge warning in one grid slot', () => {
    expect(app).toContain('data-canvas-top-chrome="true"');
    expect(app).toContain('data-canvas-top-chrome-layout="true"');
    expect(app).toContain('data-canvas-top-right-slot="true"');
    expect(app).toContain('max-h-[calc(100vh-3rem)]');
    expect(app).toContain('overflow-y-auto');
    expect(app).toContain('@min-[79rem]:grid');
    expect(app).toContain(
      '@min-[79rem]:grid-cols-[minmax(0,1fr)_minmax(0,560px)_minmax(0,1fr)]',
    );
    const chromeStart = app.indexOf('data-canvas-top-chrome="true"');
    const railAt = app.indexOf('<CanvasTopRail', chromeStart);
    const slotAt = app.indexOf('data-canvas-top-right-slot="true"', chromeStart);
    const queueAt = app.indexOf('<NotificationQueue', chromeStart);
    const edgeAt = app.indexOf('<EdgeWarningPanel', chromeStart);
    const chromeEnd = app.indexOf('{workflowMenuOpen', chromeStart);
    expect(railAt).toBeGreaterThan(chromeStart);
    expect(slotAt).toBeGreaterThan(railAt);
    expect(queueAt).toBeGreaterThan(slotAt);
    expect(edgeAt).toBeGreaterThan(queueAt);
    expect(edgeAt).toBeLessThan(chromeEnd);
    expect(app).not.toContain('absolute right-4 top-4 z-20');
    expect(queue).toContain('max-w-[min(320px,calc(100%-2rem))]');
    expect(queue).toContain('min-w-0');
    expect(rail).toContain('canvas-top-rail-slot');
    expect(rail).toMatch(/canvas-top-rail-slot[^"]*pointer-events-none/u);
    expect(rail).toContain('max-h-[min(50vh,28rem)]');
    expect(rail).toContain('overflow-y-auto');
    expect(rail).toContain('pointer-events-auto');
  });

  it('closes the run-history menu when the edge warning panel opens (bidirectional mutex)', () => {
    expect(app).toMatch(
      /onOpenEdgeWarning=\{\(nodeId\) => \{[\s\S]*?setEdgeWarningNodeId\(nodeId\);\s*if \(nodeId !== null\) setRunMenuOpen\(false\);/u,
    );
    expect(app).toMatch(/onOpenRunMenu=\{\(\) => \{[\s\S]*?setEdgeWarningNodeId\(null\);/u);
  });

  it('uses the danger-ink text token in real components and resets Tailwind v4 translate', () => {
    expect(styles).toContain('.canvas-top-rail-slot [data-build-toast=\'true\']');
    expect(styles).toContain('--tw-translate-x: 0px;');
    expect(styles).toContain('--tw-translate-y: 0px;');
    expect(styles).toContain('translate: none !important;');
    expect(styles).toContain('transform: none;');
    expect(app).toContain('text-danger-ink');
    expect(topBar).toContain('text-danger-ink');
    const forbidden = /(^|[^-\w])text-danger([^-\w]|$)/u;
    for (const source of [
      app,
      topBar,
      rail,
      queue,
      drawer,
      liveWatch,
      diffAndDraft,
      edgeWarning,
      linked,
      skillToast,
    ]) {
      expect(source).not.toMatch(forbidden);
    }
    expect(linked).toContain('已同步 {props.artifactLabels.length} 个产物的字段声明');
    expect(linked).not.toContain('artifactLabels.join');
  });

  it('uses a monotonic event id to restart FieldSyncToast timers on same-shape batches', () => {
    expect(app).toContain('fieldSyncToastSeqRef');
    expect(app).toContain('key={`field-sync:${String(fieldSyncToast.eventId)}`}');
    expect(app).toContain('eventId={fieldSyncToast.eventId}');
    expect(linked).toContain('event:${String(props.eventId)}');
  });

  it('gives long warning and preview text a wrapping rule', () => {
    expect(edgeWarning).toContain('break-words font-body-sm text-body-sm leading-snug');
    expect(edgeWarning).toContain('min-w-0 break-words text-left');
    expect(edgeWarning).not.toContain('truncate">上下游联动对齐');
    expect(diffAndDraft).toContain('break-words rounded-lg bg-surface-sunken');
    expect(diffAndDraft).toContain('break-words font-body-sm leading-snug');
    expect(liveWatch).toContain('data-live-watch-error="true"');
    expect(liveWatch).toContain('break-words rounded-lg bg-danger-soft/50');
  });
});
