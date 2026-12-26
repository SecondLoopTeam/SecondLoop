import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  CANVAS_TOP_CHROME_SIDE_MIN_WIDTH_PX,
  CANVAS_TOP_RAIL_MAX_WIDTH_PX,
  CanvasTopRail,
  NOTIFICATION_QUEUE_MAX_WIDTH_PX,
  canvasTopChromeBounds,
  canvasTopChromeLayoutForWidth,
} from './CanvasTopRail.js';

const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');

describe('CanvasTopRail (Issue #136)', () => {
  it('fuses snapshot + trial + run meta into one banner and keeps one return action', () => {
    const html = renderToStaticMarkup(
      <CanvasTopRail
        viewingSnapshot
        trialRun
        snapshotVersion={3}
        runMeta="第 2 次 · 10:28 · 已完成"
        onReturnToDraft={() => undefined}
      />,
    );
    expect(html.split('data-snapshot-banner="true"').length - 1).toBe(1);
    expect(html).toContain('data-trial-run="true"');
    expect(html).not.toContain('data-trial-run-banner');
    expect(html).toContain('正在查看历史运行快照（只读 · 试跑预览） · 第 2 次 · 10:28 · 已完成');
    expect(html).toContain('返回编辑草稿');
    expect(html).toContain('title="历史运行图谱 v3"');
  });

  it('renders the single global trial banner outside snapshot mode', () => {
    const html = renderToStaticMarkup(
      <CanvasTopRail viewingSnapshot={false} trialRun onReturnToDraft={() => undefined} />,
    );
    expect(html).toContain('data-trial-run-banner="true"');
    expect(html).toContain('当前为试跑预览结果（可随时切全量复用缓存）');
    expect(html).not.toContain('data-snapshot-banner="true"');
  });

  it('stacks children in one bounded wrapping column instead of fixed top offsets', () => {
    const html = renderToStaticMarkup(
      <CanvasTopRail viewingSnapshot={false} onReturnToDraft={() => undefined}>
        <div data-first="true">第一条很长的提示文本，需要在轨道内换行而不是溢出</div>
        <div data-second="true">第二条</div>
      </CanvasTopRail>,
    );
    expect(html).toContain('data-canvas-top-rail="true"');
    expect(html).toContain('flex flex-col items-center');
    expect(html.split('data-canvas-top-rail-item="true"').length - 1).toBe(2);
    expect(html).toContain('max-w-[min(560px,calc(100%-2rem))]');
    expect(html).toContain('break-words');
    // The scroll box caps long notice stacks; only each banner/item accepts pointer input,
    // so transparent gaps and the outer rail let canvas drags pass through.
    expect(html).toContain('data-canvas-top-rail-scroll="true"');
    expect(html).toContain('canvas-top-rail-slot');
    expect(html).toContain('max-h-[min(50vh,28rem)]');
    expect(html).toContain('overflow-y-auto');
    expect(html).toMatch(/canvas-top-rail-slot[^"]*pointer-events-none/u);
    expect(html).toContain('pointer-events-auto');
    // Children are in DOM order: later notices push earlier ones down, never cover them.
    expect(html.indexOf('data-first="true"')).toBeLessThan(html.indexOf('data-second="true"'));
    // The old fixed per-banner offsets are gone from the rail markup.
    for (const stale of ['top-14', 'top-16', 'top-[104px]']) {
      expect(html).not.toContain(stale);
    }
  });

  it('keeps the rail and top-right notification queue mathematically non-overlapping', () => {
    expect(CANVAS_TOP_CHROME_SIDE_MIN_WIDTH_PX).toBe(1264);
    expect(canvasTopChromeLayoutForWidth(1280)).toBe('side-by-side');
    expect(canvasTopChromeLayoutForWidth(1440)).toBe('side-by-side');
    // With the right drawer open the canvas narrows and the queue stacks below the rail.
    expect(canvasTopChromeLayoutForWidth(860)).toBe('stacked');
    expect(canvasTopChromeLayoutForWidth(1264)).toBe('side-by-side');
    expect(canvasTopChromeLayoutForWidth(1263)).toBe('stacked');
    for (const width of [1280, 1440, 1264]) {
      const bounds = canvasTopChromeBounds(width);
      expect(bounds.layout).toBe('side-by-side');
      expect(bounds.overlapPx).toBe(0);
      expect(bounds.railRight).toBeLessThanOrEqual(bounds.queueLeft);
      expect(bounds.railWidth).toBeLessThanOrEqual(CANVAS_TOP_RAIL_MAX_WIDTH_PX);
      expect(bounds.queueWidth).toBeLessThanOrEqual(NOTIFICATION_QUEUE_MAX_WIDTH_PX);
      expect(bounds.queueWidth).toBeGreaterThan(0);
    }
    for (const width of [860, 600, 420]) {
      const bounds = canvasTopChromeBounds(width);
      expect(bounds.layout).toBe('stacked');
      expect(bounds.overlapPx).toBe(0);
    }
  });

  it('hides without unmounting while the run-history menu owns the top-centre area', () => {
    const hidden = renderToStaticMarkup(
      <CanvasTopRail
        viewingSnapshot={false}
        hidden
        onReturnToDraft={() => undefined}
      >
        <div data-kept-mounted="true">菜单期间仍在 DOM 中</div>
      </CanvasTopRail>,
    );
    expect(hidden).toContain('data-rail-hidden-by-menu="true"');
    expect(hidden).toContain('aria-hidden="true"');
    expect(hidden).toContain('hidden=""');
    expect(hidden).toMatch(/data-canvas-top-rail="true"[^>]*class="[^"]*hidden/u);
    // Hidden via CSS, not unmounted: its toast stays mounted so its paused timer can resume.
    expect(hidden).toContain('data-kept-mounted="true"');

    const visible = renderToStaticMarkup(
      <CanvasTopRail viewingSnapshot={false} onReturnToDraft={() => undefined} />,
    );
    expect(visible).not.toContain('data-rail-hidden-by-menu');
    expect(visible).not.toContain('aria-hidden="true"');
    expect(visible).not.toMatch(/data-canvas-top-rail="true"[^>]*class="[^"]*hidden/u);
  });

  it('wires App to hide the rail and freeze its transient timers while the run menu is open', () => {
    expect(app).toContain('hidden={runMenuOpen}');
    expect(app).toContain('paused={runMenuOpen}');
    expect(app).toContain('paused: runMenuOpen');
    expect(app).toContain('usePausableDismissTimer({');
  });

  it('renders no banner at all on an ordinary live draft', () => {
    const html = renderToStaticMarkup(
      <CanvasTopRail viewingSnapshot={false} onReturnToDraft={() => undefined} />,
    );
    expect(html).not.toContain('data-snapshot-banner');
    expect(html).not.toContain('data-trial-run-banner');
  });
});
