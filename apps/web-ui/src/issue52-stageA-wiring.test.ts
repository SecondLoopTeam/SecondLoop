import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Source-level wiring locks for Issue #52 阶段A.
 *
 * These assert that the pieces the acceptance criteria name are actually connected: a URL run
 * restores and syncs, the frozen graph is read for replay, the delete/favorite routes are
 * called, the storage section is reachable, and the process-log fields reach the drawer. Pure
 * behaviour lives in `run-extras.test.ts`; this file guards the shell wiring that a refactor
 * could quietly drop.
 */

const app = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
const topRail = readFileSync(new URL('./shell/CanvasTopRail.tsx', import.meta.url), 'utf8');
const settingsCenter = readFileSync(new URL('./shell/SettingsCenter.tsx', import.meta.url), 'utf8');
const shellMenus = readFileSync(new URL('./shell/ShellMenus.tsx', import.meta.url), 'utf8');
const drawer = readFileSync(new URL('./shell/NodeDetailDrawer.tsx', import.meta.url), 'utf8');
const api = readFileSync(new URL('./api.ts', import.meta.url), 'utf8');
const storageSettings = readFileSync(new URL('./shell/StorageSettings.tsx', import.meta.url), 'utf8');

describe('URL run restore + sync', () => {
  it('reads ?run= and initialises the selection from it', () => {
    expect(app).toMatch(/function readRunIdFromUrl\(/u);
    // The selection is restored only after the snapshot is fetched and its ownership verified
    // (Issue #122 review P1-3), never straight from the URL.
    expect(app).toMatch(/setSnapshotRunId\(runId\)/u);
  });

  it('routes ?run= through the view-mode router instead of a passive selection write', () => {
    // Issue #122: entering/switching/leaving history are explicit navigations on the router.
    expect(app).toMatch(/viewMode\.enterHistory\(/u);
    expect(app).toMatch(/viewMode\.switchHistoryRun\(/u);
    expect(app).toMatch(/viewMode\.returnToDraft\(/u);
    // The old unconditional "selection -> ?run=" replaceState effect is gone.
    expect(app).not.toMatch(/url\.searchParams\.set\('run', selectedRunId\)/u);
  });

  it('preserves a link run across the initial graph resolution only', () => {
    expect(app).toMatch(/keepInitialRun/u);
    expect(app).toMatch(/bootstrappingGraphRef\.current = false/u);
  });
});

describe('historical snapshot replay', () => {
  it('fetches the frozen graph only for a history run and checks ownership', () => {
    expect(app).toMatch(/getRunGraph\(runId\)/u);
    expect(app).toContain('checkRunGraphOwnership(');
    // Topology-based read-only inference is gone; the URL run id is the only mode source.
    expect(app).not.toMatch(/topologyDiffersFromDraft\(snapshotGraph, graph\)/u);
  });

  it('renders the snapshot read-only with a banner', () => {
    expect(app).toMatch(/readOnly=\{viewingSnapshot\}/u);
    expect(app).toMatch(/graph=\{displayGraph \?\? graph\}/u);
    // The banner is deduped and consistent: one 「正在查看历史运行快照（只读）」 label and one
    // prominent 「返回编辑草稿」 button (Issue #122 review P2-1).
    expect(topRail).toMatch(/正在查看历史运行快照（只读/u);
    expect(topRail).toMatch(/返回编辑草稿/u);
    expect(app).not.toMatch(/正在查看历史运行快照 · 切回编辑草稿/u);
  });

  it('resolves the selected node from the snapshot graph, not the draft', () => {
    // A node the draft has since deleted must still open its drawer when replaying history.
    expect(app).toMatch(/\(displayGraph \?\? graph\)!?\.nodes\.find/u);
  });

  it('gates every draft write on the snapshot flag', () => {
    // One ref, updated beside the derived flag, is consulted by every write handler so a
    // path that escapes the visual disables (palette, shortcut, drawer) still cannot write.
    expect(app).toMatch(/viewingSnapshotRef\.current = viewingSnapshot/u);
    expect(app).toMatch(/if \(viewingSnapshotRef\.current\) return;/u);
    // The tidy and drawer controls visibly disable too.
    expect(app).toContain('const tidyDisabled = viewingSnapshot || newDraft || tidying || autoTidying;');
    expect(app).toContain('tidyDisabled={tidyDisabled}');
    expect(app).toMatch(/readOnly=\{viewingSnapshot\}/u);
  });
});

describe('draft protection', () => {
  it('flushes debounced writes on teardown', () => {
    expect(app).toMatch(/addEventListener\('beforeunload', flushPending\)/u);
    expect(app).toMatch(/document\.visibilityState === 'hidden'/u);
  });
});

describe('run history favorite / delete', () => {
  it('calls the delete and favorite routes', () => {
    expect(api).toMatch(/export function deleteRun\(/u);
    expect(api).toMatch(/`\/runs\/\$\{encodeURIComponent\(runId\)\}`/u);
    expect(api).toMatch(/export function setRunFavorite\(/u);
    expect(api).toMatch(/\/runs\/\$\{encodeURIComponent\(runId\)\}\/favorite/u);
  });

  it('persists the star-and-lock toggle through the API', () => {
    expect(app).toMatch(/setRunFavorite\(runId, \{ favorite, locked: favorite \}\)/u);
  });

  it('restores star/lock from the RunView on load', () => {
    expect(app).toMatch(/run\.favorite \?\? false/u);
    expect(app).toMatch(/run\.lockedAt \?\? null/u);
  });

  it('turns a locked DELETE (409) into an unlock prompt', () => {
    expect(app).toMatch(/isRunLockedConflict\(cause\)/u);
    expect(app).toMatch(/<ConfirmDialog[\s\S]*?解除锁定并删除/u);
  });

  it('wires both actions into the history menu', () => {
    expect(shellMenus).toMatch(/onToggleFavorite\?\.\(run\.runId, !favorite\)/u);
    expect(shellMenus).toMatch(/disabled=\{locked\}/u);
    expect(app).toMatch(/onToggleFavorite=\{handleToggleRunFavorite\}/u);
    expect(app).toMatch(/onDeleteRun=\{handleDeleteRun\}/u);
  });
});

describe('storage & cleanup section', () => {
  it('is a settings section rendered after 模型与外观', () => {
    expect(settingsCenter).toMatch(/\{ id: 'storage', label: '存储与清理' \}/u);
    expect(settingsCenter).toMatch(/\{props\.section === 'storage' \? <StorageSettings \/> : null\}/u);
  });

  it('calls the frozen storage routes', () => {
    expect(api).toMatch(/export function getStorageUsage\(/u);
    expect(api).toMatch(/'\/storage\/usage'/u);
    expect(api).toMatch(/export function getStorageRetention\(/u);
    expect(api).toMatch(/export function putStorageRetention\(/u);
    expect(api).toMatch(/export function cleanupStorage\(/u);
    expect(api).toMatch(/'\/storage\/cleanup'/u);
  });

  it('wires the explicit auto-prune opt-in switch', () => {
    // the type carries the flag
    expect(api).toMatch(/autoPruneEnabled\?: boolean/u);
    // the switch is driven by and restores the server value
    expect(storageSettings).toMatch(/启用自动清理/u);
    expect(storageSettings).toMatch(/checked=\{retention\?\.autoPruneEnabled === true\}/u);
    // toggling sends it in the PUT patch
    expect(storageSettings).toMatch(/persist\(\{ autoPruneEnabled: event\.target\.checked \}\)/u);
    // cleanup is blocked + explained while auto-prune is off
    expect(storageSettings).toMatch(/autoPruneCleanupNotice\(retention\?\.autoPruneEnabled\)/u);
  });
});

describe('process artifacts', () => {
  it('shows container logs and tool-result summaries in the drawer', () => {
    expect(drawer).toMatch(/<ProcessLogs/u);
    expect(drawer).toMatch(/容器日志（已脱敏截断）/u);
    expect(drawer).toMatch(/toolResultSummary/u);
    expect(drawer).toMatch(/关键过程截图/u);
  });
});
