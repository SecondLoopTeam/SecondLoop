// @vitest-environment happy-dom
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EDGE_PILL_GAP, estimatePillSize, placeEdgePill } from './edge-pill.js';
import { RuntimeEdge } from './RuntimeEdge.js';
import { ConcurrencyHoverContext } from './ConcurrencyOverlay.js';
import type { FlowEdgeData } from './graph-to-flow.js';

/**
 * Issue #126 T0/T1: a real RuntimeEdge carries the concurrency role as its own visual
 * dimension, so the fan-out / lane / convergence colours and micro labels ride the actual
 * bezier instead of a decorative overlay. These render the real edge component against a
 * lightweight stand-in for React Flow's store so the DOM contract can be asserted without
 * a full canvas (happy-dom cannot mount React Flow edges).
 */

const mockState = vi.hoisted(() => ({
  nodes: {} as Record<string, unknown>,
}));

vi.mock('@xyflow/react', async () => {
  const ReactModule = await import('react');
  return {
    BaseEdge: (props: { id: string; path: string; markerStart?: string; markerEnd?: string }) =>
      ReactModule.createElement('path', {
        'data-testid': 'base-edge',
        id: props.id,
        d: props.path,
        'data-marker-start': props.markerStart,
        'data-marker-end': props.markerEnd,
      }),
    EdgeLabelRenderer: (props: { children?: React.ReactNode }) =>
      ReactModule.createElement('div', { 'data-edge-label-renderer': 'true' }, props.children),
    getBezierPath: () => ['M 0 0 L 100 0', 100, 50],
    useInternalNode: (id: string) => mockState.nodes[id],
  };
});

const SOURCE_BOX = { x: 0, y: 0, width: 100, height: 60 };
const TARGET_BOX = { x: 300, y: 0, width: 100, height: 60 };
const MIDPOINT = { x: 100, y: 50 };

beforeEach(() => {
  mockState.nodes = {
    src: { measured: { width: SOURCE_BOX.width, height: SOURCE_BOX.height }, internals: { positionAbsolute: { x: SOURCE_BOX.x, y: SOURCE_BOX.y } } },
    tgt: { measured: { width: TARGET_BOX.width, height: TARGET_BOX.height }, internals: { positionAbsolute: { x: TARGET_BOX.x, y: TARGET_BOX.y } } },
  };
});

function edgeData(overrides: Partial<FlowEdgeData> = {}): FlowEdgeData {
  return {
    kind: 'data',
    direction: 'artifact_to_step',
    slot: 'in',
    typeState: 'valid',
    diagnostics: [],
    ghost: false,
    ...overrides,
  };
}

function edgeProps(options: { data?: Partial<FlowEdgeData>; selected?: boolean; id?: string } = {}): never {
  return {
    id: options.id ?? 'e1',
    source: 'src',
    target: 'tgt',
    sourceX: 100,
    sourceY: 24,
    targetX: 300,
    targetY: 24,
    sourcePosition: 'right',
    targetPosition: 'left',
    selected: options.selected ?? false,
    data: edgeData(options.data),
  } as never;
}

function renderEdge(
  options: { data?: Partial<FlowEdgeData>; selected?: boolean; id?: string } = {},
  hover?: { hoveredLaneId?: string | null; litLaneIds?: ReadonlySet<string> },
): string {
  const element = React.createElement(RuntimeEdge, edgeProps(options));
  if (hover === undefined) return renderToStaticMarkup(element);
  return renderToStaticMarkup(
    React.createElement(
      ConcurrencyHoverContext.Provider,
      { value: { hoveredLaneId: hover.hoveredLaneId ?? null, litLaneIds: hover.litLaneIds ?? new Set<string>() } },
      element,
    ),
  );
}

function expectedPlacement(label: string): { x: number; y: number; visible: boolean } {
  return placeEdgePill({
    source: SOURCE_BOX,
    target: TARGET_BOX,
    midpoint: MIDPOINT,
    pill: estimatePillSize(label),
    gap: EDGE_PILL_GAP,
  });
}

describe('RuntimeEdge concurrency roles', () => {
  it('paints an independent fan-out edge with the teal class, role and micro label', () => {
    const html = renderEdge({
      data: { concurrencyRole: 'fanout', laneId: 'lane:e1', lineageInherit: false, fanout: 'element' },
    });
    expect(html).toContain('class="slc-edge--conc-fanout"');
    expect(html).toContain('data-edge-conc-role="fanout"');
    expect(html).toContain('data-edge-conc-kind="independent"');
    expect(html).toContain('fill="var(--sl-conc-independent)"');
    expect(html).toContain('data-edge-conc-label="按项并发"');
    expect(html).toContain('按项并发');
    const placement = expectedPlacement('按项并发');
    expect(placement.visible).toBe(true);
    expect(html).toContain(`translate(${String(placement.x)}px, ${String(placement.y)}px)`);
    // The clamp keeps the pill clear of the source card's right edge.
    expect(placement.x - estimatePillSize('按项并发').width / 2).toBeGreaterThanOrEqual(
      SOURCE_BOX.x + SOURCE_BOX.width + EDGE_PILL_GAP,
    );
    expect(html).not.toContain('data-edge-conc-lit="true"');
  });

  it('paints a same-source fan-out edge with the indigo colour and 同源续跑 label', () => {
    const html = renderEdge({
      data: { concurrencyRole: 'fanout', laneId: 'lane:e1', lineageInherit: true, fanout: 'element' },
    });
    expect(html).toContain('class="slc-edge--conc-fanout"');
    expect(html).toContain('data-edge-conc-kind="same-source"');
    expect(html).toContain('fill="var(--sl-conc-same)"');
    expect(html).toContain('data-edge-conc-label="同源续跑"');
  });

  it('paints a lane edge with the lane class and no micro label', () => {
    const html = renderEdge({
      data: { concurrencyRole: 'lane', laneId: 'lane:e1', direction: 'step_to_artifact' },
    });
    expect(html).toContain('class="slc-edge--conc-lane"');
    expect(html).toContain('data-edge-conc-role="lane"');
    expect(html).toContain('data-edge-conc-kind="independent"');
    expect(html).toContain('fill="var(--sl-conc-independent)"');
    expect(html).not.toContain('data-edge-conc-label');
  });

  it('paints a same-source lane edge with the indigo colour (guards P1-1)', () => {
    // `laneKind` rides the derived lane, so a step -> artifact edge inside a same-source
    // resume is indigo like its swimlane / fan-out edge, even without `lineageInherit`.
    const html = renderEdge({
      data: {
        concurrencyRole: 'lane',
        laneId: 'lane:e1',
        laneKind: 'same-source',
        direction: 'step_to_artifact',
      },
    });
    expect(html).toContain('class="slc-edge--conc-lane"');
    expect(html).toContain('data-edge-conc-kind="same-source"');
    expect(html).toContain('fill="var(--sl-conc-same)"');
    expect(html).not.toContain('data-edge-conc-label');
  });

  it('paints a convergence edge with the muted teal colour and 汇总 label', () => {
    const html = renderEdge({
      data: { concurrencyRole: 'converge', laneId: 'lane:e1', direction: 'artifact_to_step' },
    });
    expect(html).toContain('class="slc-edge--conc-converge"');
    expect(html).toContain('data-edge-conc-role="converge"');
    expect(html).toContain('fill="var(--sl-conc-converge)"');
    expect(html).toContain('data-edge-conc-label="汇总"');
    const placement = expectedPlacement('汇总');
    expect(html).toContain(`translate(${String(placement.x)}px, ${String(placement.y)}px)`);
  });

  it('lights the edge and its label when the lane joins the hovered family', () => {
    const lit = renderEdge(
      { data: { concurrencyRole: 'fanout', laneId: 'lane:e1', lineageInherit: false, fanout: 'element' } },
      { hoveredLaneId: 'lane:e1', litLaneIds: new Set(['lane:e1']) },
    );
    expect(lit.split('data-edge-conc-lit="true"').length - 1).toBe(2);
    expect(lit).toMatch(/data-edge-conc-label="按项并发"[^>]*data-edge-conc-lit="true"/u);

    const dark = renderEdge(
      { data: { concurrencyRole: 'fanout', laneId: 'lane:e1', lineageInherit: false, fanout: 'element' } },
      { hoveredLaneId: 'lane:other', litLaneIds: new Set(['lane:other']) },
    );
    expect(dark).not.toContain('data-edge-conc-lit="true"');
  });
});

describe('RuntimeEdge concurrency vs run-state priority', () => {
  it('keeps the running state colour and drops the concurrency label', () => {
    const html = renderEdge({
      data: {
        concurrencyRole: 'fanout',
        laneId: 'lane:e1',
        lineageInherit: false,
        fanout: 'element',
        runtime: { state: 'running' },
      },
    });
    expect(html).not.toContain('slc-edge--conc-fanout');
    expect(html).not.toContain('data-edge-conc-label');
    expect(html).toContain('data-edge-conc-role="fanout"');
    expect(html).toContain('fill="var(--sl-edge-running)"');
  });

  it('keeps the failed state colour over the concurrency colour', () => {
    const html = renderEdge({
      data: {
        concurrencyRole: 'lane',
        laneId: 'lane:e1',
        direction: 'step_to_artifact',
        runtime: { state: 'failed' },
      },
    });
    expect(html).not.toContain('slc-edge--conc-lane');
    expect(html).toContain('fill="var(--sl-edge-failed)"');
  });

  it('does not let the concurrency colour override a selected edge', () => {
    const html = renderEdge({
      selected: true,
      data: { concurrencyRole: 'converge', laneId: 'lane:e1', direction: 'artifact_to_step' },
    });
    expect(html).not.toContain('slc-edge--conc-converge');
    expect(html).not.toContain('data-edge-conc-label');
    expect(html).toContain('fill="var(--sl-success)"');
  });

  it('lets a succeeded edge keep the concurrency colour', () => {
    const html = renderEdge({
      data: {
        concurrencyRole: 'lane',
        laneId: 'lane:e1',
        direction: 'step_to_artifact',
        runtime: { state: 'succeeded' },
      },
    });
    expect(html).toContain('class="slc-edge--conc-lane"');
    expect(html).toContain('fill="var(--sl-conc-independent)"');
  });

  it('leaves a non-concurrency edge on its ordinary success colour', () => {
    const html = renderEdge({});
    expect(html).not.toContain('data-edge-conc-role');
    expect(html).not.toContain('data-edge-conc-label');
    expect(html).toContain('fill="var(--sl-success)"');
  });
});
