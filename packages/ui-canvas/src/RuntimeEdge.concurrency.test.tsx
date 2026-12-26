// @vitest-environment happy-dom
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EDGE_PILL_GAP, EDGE_PILL_MAX_WIDTH, estimatePillSize, placeEdgePill } from './edge-pill.js';
import {
  computeSiblingOccupied,
  EdgeDisconnectContext,
  EdgeWarningContext,
  placeEdgeLabelFor,
  RuntimeEdge,
} from './RuntimeEdge.js';
import type { EdgeNodeGeometry } from './RuntimeEdge.js';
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
  edges: [] as Array<{
    id: string;
    source: string;
    target: string;
    sourceHandle?: string | null;
    targetHandle?: string | null;
    hidden?: boolean;
    data?: unknown;
  }>,
  label: { x: 100, y: 50 },
  autoMidpoint: false,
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
    getBezierPath: (params: {
      sourceX: number;
      sourceY: number;
      sourcePosition?: string;
      targetX: number;
      targetY: number;
      targetPosition?: string;
      curvature?: number;
    }) => {
      if (!mockState.autoMidpoint) {
        return ['M 0 0 L 100 0', mockState.label.x, mockState.label.y];
      }
      const curvature = params.curvature ?? 0.25;
      const offset = (distance: number) =>
        distance >= 0 ? 0.5 * distance : curvature * 25 * Math.sqrt(-distance);
      const control = (
        position: string | undefined,
        x1: number,
        y1: number,
        x2: number,
        y2: number,
      ): [number, number] => {
        switch (position) {
          case 'left':
            return [x1 - offset(x1 - x2), y1];
          case 'right':
            return [x1 + offset(x2 - x1), y1];
          case 'top':
            return [x1, y1 - offset(y1 - y2)];
          case 'bottom':
            return [x1, y1 + offset(y2 - y1)];
          default:
            return [x1, y1];
        }
      };
      const [sourceControlX, sourceControlY] = control(
        params.sourcePosition,
        params.sourceX,
        params.sourceY,
        params.targetX,
        params.targetY,
      );
      const [targetControlX, targetControlY] = control(
        params.targetPosition,
        params.targetX,
        params.targetY,
        params.sourceX,
        params.sourceY,
      );
      const x =
        params.sourceX * 0.125 +
        sourceControlX * 0.375 +
        targetControlX * 0.375 +
        params.targetX * 0.125;
      const y =
        params.sourceY * 0.125 +
        sourceControlY * 0.375 +
        targetControlY * 0.375 +
        params.targetY * 0.125;
      return [
        `M${String(params.sourceX)},${String(params.sourceY)} C${String(sourceControlX)},${String(sourceControlY)} ${String(targetControlX)},${String(targetControlY)} ${String(params.targetX)},${String(params.targetY)}`,
        x,
        y,
      ];
    },
    useInternalNode: (id: string) => mockState.nodes[id],
    useNodesStore: (selector?: (state: { nodeLookup: Map<string, unknown> }) => unknown) => {
      const nodeLookup = new Map<string, unknown>();
      for (const [nodeId, node] of Object.entries(mockState.nodes)) {
        nodeLookup.set(nodeId, { id: nodeId, ...(node as Record<string, unknown>) });
      }
      const state = { nodeLookup };
      return selector === undefined ? state : selector(state);
    },
    useEdgesStore: (selector?: (state: { edges: typeof mockState.edges }) => unknown) => {
      const state = { edges: mockState.edges };
      return selector === undefined ? state : selector(state);
    },
  };
});

const SOURCE_BOX = { x: 0, y: 0, width: 100, height: 60 };
const TARGET_BOX = { x: 300, y: 0, width: 100, height: 60 };
const MIDPOINT = { x: 100, y: 50 };
const MAX_W_CLASS = `max-w-[${String(EDGE_PILL_MAX_WIDTH)}px]`;

function boxNode(box: { x: number; y: number; width: number; height: number }) {
  return {
    measured: { width: box.width, height: box.height },
    internals: { positionAbsolute: { x: box.x, y: box.y } },
  };
}

interface HandleFixture {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  position: string;
}

function handleNode(
  box: { x: number; y: number; width: number; height: number },
  options: {
    sourceHandles?: HandleFixture[];
    targetHandles?: HandleFixture[];
    sourcePosition?: string;
    targetPosition?: string;
  } = {},
) {
  return {
    measured: { width: box.width, height: box.height },
    sourcePosition: options.sourcePosition,
    targetPosition: options.targetPosition,
    internals: {
      positionAbsolute: { x: box.x, y: box.y },
      handleBounds: {
        source: options.sourceHandles ?? [],
        target: options.targetHandles ?? [],
      },
    },
  };
}

function setBoxes(
  source: { x: number; y: number; width: number; height: number },
  target: { x: number; y: number; width: number; height: number },
): void {
  mockState.nodes = { src: boxNode(source), tgt: boxNode(target) };
}

function setNodeBox(id: string, box: { x: number; y: number; width: number; height: number }): void {
  mockState.nodes[id] = boxNode(box);
}

beforeEach(() => {
  mockState.edges = [];
  mockState.label = { x: MIDPOINT.x, y: MIDPOINT.y };
  mockState.autoMidpoint = false;
  setBoxes(SOURCE_BOX, TARGET_BOX);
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

function edgeProps(
  options: {
    data?: Partial<FlowEdgeData>;
    selected?: boolean;
    id?: string;
    source?: string;
    target?: string;
    sourceHandleId?: string | null;
    targetHandleId?: string | null;
    sourceX?: number;
    sourceY?: number;
    targetX?: number;
    targetY?: number;
  } = {},
): never {
  return {
    id: options.id ?? 'e1',
    source: options.source ?? 'src',
    target: options.target ?? 'tgt',
    sourceHandleId: options.sourceHandleId ?? null,
    targetHandleId: options.targetHandleId ?? null,
    sourceX: options.sourceX ?? 100,
    sourceY: options.sourceY ?? 24,
    targetX: options.targetX ?? 300,
    targetY: options.targetY ?? 24,
    sourcePosition: 'right',
    targetPosition: 'left',
    selected: options.selected ?? false,
    data: edgeData(options.data),
  } as never;
}

function renderEdge(
  options: {
    data?: Partial<FlowEdgeData>;
    selected?: boolean;
    id?: string;
    source?: string;
    target?: string;
    sourceHandleId?: string | null;
    targetHandleId?: string | null;
    sourceX?: number;
    sourceY?: number;
    targetX?: number;
    targetY?: number;
  } = {},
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

function boxDistance(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): number {
  const dx = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width), 0);
  const dy = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height), 0);
  return Math.hypot(dx, dy);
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
  it('paints an independent fan-out edge with the teal class and role but no duplicate micro label', () => {
    const html = renderEdge({
      data: { concurrencyRole: 'fanout', laneId: 'lane:e1', lineageInherit: false, fanout: 'element' },
    });
    expect(html).toContain('class="slc-edge--conc-fanout"');
    expect(html).toContain('data-edge-conc-role="fanout"');
    expect(html).toContain('data-edge-conc-kind="independent"');
    expect(html).toContain('fill="var(--sl-conc-independent)"');
    expect(html).not.toContain('data-edge-conc-label');
    expect(html).not.toContain('按项并发');
    expect(html).not.toContain('同源续跑');
    expect(html).not.toContain('data-edge-conc-lit="true"');
  });

  it('paints a same-source fan-out edge with the indigo colour and no duplicate micro label', () => {
    const html = renderEdge({
      data: { concurrencyRole: 'fanout', laneId: 'lane:e1', lineageInherit: true, fanout: 'element' },
    });
    expect(html).toContain('class="slc-edge--conc-fanout"');
    expect(html).toContain('data-edge-conc-kind="same-source"');
    expect(html).toContain('fill="var(--sl-conc-same)"');
    expect(html).not.toContain('data-edge-conc-label');
    expect(html).not.toContain('同源续跑');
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

  it('paints a convergence edge with the muted teal colour and capped 汇总 label', () => {
    const html = renderEdge({
      data: { concurrencyRole: 'converge', laneId: 'lane:e1', direction: 'artifact_to_step' },
    });
    expect(html).toContain('class="slc-edge--conc-converge"');
    expect(html).toContain('data-edge-conc-role="converge"');
    expect(html).toContain('fill="var(--sl-conc-converge)"');
    expect(html).toContain('data-edge-conc-label="汇总"');
    expect(html).toContain('title="汇总"');
    expect(html).toContain(MAX_W_CLASS);
    expect(html).toContain('truncate');
    const placement = expectedPlacement('汇总');
    expect(html).toContain(`translate(${String(placement.x)}px, ${String(placement.y)}px)`);
  });

  it('lights the convergence edge and its label when the lane joins the hovered family', () => {
    const lit = renderEdge(
      { data: { concurrencyRole: 'converge', laneId: 'lane:e1', direction: 'artifact_to_step' } },
      { hoveredLaneId: 'lane:e1', litLaneIds: new Set(['lane:e1']) },
    );
    expect(lit.split('data-edge-conc-lit="true"').length - 1).toBe(2);
    expect(lit).toMatch(/data-edge-conc-label="汇总"[^>]*data-edge-conc-lit="true"/u);

    const dark = renderEdge(
      { data: { concurrencyRole: 'converge', laneId: 'lane:e1', direction: 'artifact_to_step' } },
      { hoveredLaneId: 'lane:other', litLaneIds: new Set(['lane:other']) },
    );
    expect(dark).not.toContain('data-edge-conc-lit="true"');
  });

  it('lights only the fan-out edge stroke, never a duplicate micro label', () => {
    const lit = renderEdge(
      { data: { concurrencyRole: 'fanout', laneId: 'lane:e1', lineageInherit: false, fanout: 'element' } },
      { hoveredLaneId: 'lane:e1', litLaneIds: new Set(['lane:e1']) },
    );
    expect(lit.split('data-edge-conc-lit="true"').length - 1).toBe(1);
    expect(lit).not.toContain('data-edge-conc-label');
  });
});

describe('RuntimeEdge retained labels and removed runtime pill', () => {
  it('never renders the old runtime artifact-title pill, including cached succeeded edges', () => {
    const html = renderEdge({
      data: {
        direction: 'step_to_artifact',
        runtime: {
          state: 'succeeded',
          pill: { text: '最近20条视频链接与点赞数 · 1 份 · 缓存', cached: true },
        },
      },
    });
    expect(html).not.toContain('data-edge-pill');
    expect(html).not.toContain('最近20条视频链接与点赞数');
    expect(html).not.toContain('缓存');
    expect(html).toContain('fill="var(--sl-edge-success)"');
  });

  it('never renders a runtime pill on a historical succeeded snapshot either', () => {
    const html = renderEdge({
      data: {
        direction: 'step_to_artifact',
        runtime: { state: 'succeeded', pill: { text: '文案 · 1 份', cached: false } },
      },
    });
    expect(html).not.toContain('data-edge-pill');
    expect(html).not.toContain('文案 · 1 份');
  });

  it('caps long branch, loop, prune and warning labels with truncate and full title', () => {
    const longCondition = '当且仅当标题包含关键词并且点赞数大于一千并且评论数大于一百时继续执行下游分支';
    const branch = renderEdge({ data: { kind: 'branch', condition: longCondition } });
    expect(branch).toContain(`title="${longCondition}"`);
    expect(branch).toContain(MAX_W_CLASS);
    expect(branch).toContain('truncate');
    expect(branch).toContain(longCondition);

    const loop = renderEdge({ data: { kind: 'loop', maxIterations: 12 } });
    expect(loop).toContain('title="最多循环 12 次"');
    expect(loop).toContain(MAX_W_CLASS);
    expect(loop).toContain('truncate');

    const pruneCondition = '输入为空或者全部条目都不满足筛选规则时裁剪掉这一分支';
    const prune = renderEdge({ data: { kind: 'prune', condition: pruneCondition } });
    expect(prune).toContain(`title="${pruneCondition}"`);
    expect(prune).toContain(MAX_W_CLASS);
    expect(prune).toContain('truncate');

    const incompatible = renderEdge({ data: { typeState: 'incompatible', slot: '超长输入槽位名称' } });
    expect(incompatible).toContain('title="超长输入槽位名称 · 格式不匹配"');
    expect(incompatible).toContain(MAX_W_CLASS);
    expect(incompatible).toContain('truncate');

    const warning = renderEdge({ data: { typeState: 'warning', slot: '字段槽位' } });
    expect(warning).toContain('title="字段槽位 · 请检查字段"');
    expect(warning).toContain(MAX_W_CLASS);
    expect(warning).toContain('truncate');
  });

  it('caps an actionable warning button and keeps the full label in its native title', () => {
    const element = React.createElement(
      EdgeWarningContext.Provider,
      { value: { onOpenAlignment: () => undefined } },
      React.createElement(RuntimeEdge, edgeProps({ data: { typeState: 'warning', slot: '超长字段槽位' } })),
    );
    const html = renderToStaticMarkup(element);
    expect(html).toContain('data-edge-warning="e1"');
    expect(html).toContain('title="超长字段槽位 · 请检查字段"');
    expect(html).toContain(MAX_W_CLASS);
    expect(html).toContain('truncate');
  });

  it('keeps every hover title target hit-testable instead of pointer-events-none', () => {
    const longCondition = '超长分支条件'.repeat(10);
    const branch = renderEdge({ data: { kind: 'branch', condition: longCondition } });
    expect(branch).not.toContain('pointer-events-none');
    const branchTag = new RegExp(`<div[^>]*title="${longCondition}"[^>]*>`, 'u').exec(branch)?.[0] ?? '';
    expect(branchTag).toContain('pointer-events-auto');

    const converge = renderEdge({
      data: { concurrencyRole: 'converge', laneId: 'lane:e1', direction: 'artifact_to_step' },
    });
    expect(converge).not.toContain('pointer-events-none');
    expect(converge).toMatch(/<div[^>]*title="汇总"[^>]*pointer-events-auto/u);

    const warningElement = React.createElement(
      EdgeWarningContext.Provider,
      { value: { onOpenAlignment: () => undefined } },
      React.createElement(RuntimeEdge, edgeProps({ data: { typeState: 'warning', slot: '字段槽位' } })),
    );
    const warning = renderToStaticMarkup(warningElement);
    expect(warning).not.toContain('pointer-events-none');
    expect(warning).toMatch(/<button[^>]*title="字段槽位 · 请检查字段"[^>]*pointer-events-auto/u);

    const selected = renderToStaticMarkup(
      React.createElement(
        EdgeDisconnectContext.Provider,
        { value: () => undefined },
        React.createElement(
          RuntimeEdge,
          edgeProps({ selected: true, data: { typeState: 'warning', slot: '字段槽位' } }),
        ),
      ),
    );
    expect(selected).toContain('title="字段槽位 · 请检查字段"');
    expect(selected).toContain('title="断开连线"');
    expect(selected.indexOf('title="断开连线"')).toBeGreaterThan(
      selected.indexOf('title="字段槽位 · 请检查字段"'),
    );
    const disconnectTag = /<button[^>]*title="断开连线"[^>]*>/u.exec(selected)?.[0] ?? '';
    expect(disconnectTag).toContain('pointer-events-auto');
  });

  it('lifts a 180px static label above the cards when the card gap is only 48px', () => {
    const shortSource = { x: 0, y: 0, width: 100, height: 60 };
    const shortTarget = { x: 148, y: 0, width: 100, height: 60 };
    setBoxes(shortSource, shortTarget);
    const longCondition = '超长分支条件'.repeat(12);
    const size = estimatePillSize(longCondition);
    expect(size.width).toBe(EDGE_PILL_MAX_WIDTH);
    const expected = placeEdgePill({
      source: shortSource,
      target: shortTarget,
      midpoint: MIDPOINT,
      pill: size,
      gap: EDGE_PILL_GAP,
    });
    expect(expected.visible).toBe(true);
    expect(expected.placement).toBe('above');
    expect(expected.y + size.height / 2).toBeLessThanOrEqual(shortSource.y - EDGE_PILL_GAP);

    const branch = renderEdge({ data: { kind: 'branch', condition: longCondition } });
    expect(branch).toContain(
      `translate(${String(expected.x)}px, ${String(expected.y)}px)`,
    );
    expect(branch).not.toContain(
      `translate(${String(MIDPOINT.x)}px, ${String(MIDPOINT.y)}px)`,
    );
  });

  it('lifts an actionable warning capsule above the cards at 48px gap and keeps converge clamped', () => {
    const shortSource = { x: 0, y: 0, width: 100, height: 60 };
    const shortTarget = { x: 148, y: 0, width: 100, height: 60 };
    setBoxes(shortSource, shortTarget);
    const longSlot = '超长告警输入槽位名称'.repeat(4);
    const warningLabel = `${longSlot} · 请检查字段`;
    const warningSize = estimatePillSize(warningLabel);
    expect(warningSize.width).toBe(EDGE_PILL_MAX_WIDTH);
    const warningPlacement = placeEdgePill({
      source: shortSource,
      target: shortTarget,
      midpoint: MIDPOINT,
      pill: warningSize,
      gap: EDGE_PILL_GAP,
    });
    expect(warningPlacement.placement).toBe('above');
    const warningElement = React.createElement(
      EdgeWarningContext.Provider,
      { value: { onOpenAlignment: () => undefined } },
      React.createElement(RuntimeEdge, edgeProps({ data: { typeState: 'warning', slot: longSlot } })),
    );
    const warningHtml = renderToStaticMarkup(warningElement);
    expect(warningHtml).toContain(
      `translate(${String(warningPlacement.x)}px, ${String(warningPlacement.y)}px)`,
    );

    const converge = renderEdge({
      data: { concurrencyRole: 'converge', laneId: 'lane:e1', direction: 'artifact_to_step' },
    });
    const convergePlacement = placeEdgePill({
      source: shortSource,
      target: shortTarget,
      midpoint: MIDPOINT,
      pill: estimatePillSize('汇总'),
      gap: EDGE_PILL_GAP,
    });
    expect(convergePlacement.placement).toBe('above');
    expect(converge).toContain(
      `translate(${String(convergePlacement.x)}px, ${String(convergePlacement.y)}px)`,
    );
  });
});

describe('RuntimeEdge anchor fidelity', () => {
  it('keeps the SVG path and disconnect button on React Flow anchor props for an unlabelled data edge', () => {
    mockState.autoMidpoint = true;
    mockState.nodes = {
      src: boxNode({ x: 0, y: 0, width: 232, height: 200 }),
      tgt: boxNode({ x: 280, y: 0, width: 276, height: 120 }),
    };
    const element = React.createElement(
      EdgeDisconnectContext.Provider,
      { value: () => undefined },
      React.createElement(
        RuntimeEdge,
        edgeProps({
          selected: true,
          sourceX: 237,
          sourceY: 24,
          targetX: 275,
          targetY: 24,
          data: { kind: 'data', direction: 'artifact_to_step' },
        }),
      ),
    );
    const html = renderToStaticMarkup(element);
    expect(html).toMatch(/<path[^>]*d="M237,24 C[^"]* 275,24"/u);
    expect(html).toContain('translate(256px, 44px)');
    expect(html).not.toContain('M232,100');
    expect(html).not.toContain('280,60');
  });
});

describe('RuntimeEdge sibling and third-card avoidance', () => {
  it('places two long branch labels from one source on distinct rows at 48px gap', () => {
    setBoxes({ x: 76, y: 0, width: 200, height: 60 }, { x: 324, y: 0, width: 200, height: 60 });
    setNodeBox('t2', { x: 324, y: 240, width: 200, height: 60 });
    mockState.label = { x: 300, y: 30 };
    const longCondition = '超长分支条件'.repeat(30);
    mockState.edges = [
      {
        id: 'e-branch-a',
        source: 'src',
        target: 'tgt',
        data: edgeData({ kind: 'branch', condition: longCondition }),
      },
      {
        id: 'e-branch-b',
        source: 'src',
        target: 't2',
        data: edgeData({ kind: 'branch', condition: longCondition }),
      },
    ];
    const first = renderEdge({
      id: 'e-branch-a',
      data: { kind: 'branch', condition: longCondition },
    });
    const second = renderEdge({
      id: 'e-branch-b',
      target: 't2',
      data: { kind: 'branch', condition: longCondition },
    });
    const transforms = [first, second].map(
      (html) => /translate\(-50%, -50%\) translate\(([^)]*)\)/u.exec(html)?.[1] ?? '',
    );
    expect(transforms[0]).toBe('300px, -19px');
    expect(transforms[1]).toBe('300px, -49px');
    expect(transforms[0]).not.toBe(transforms[1]);
  });

  it('reads a third neighbouring card from the node store and lifts both branch labels clear', () => {
    setBoxes({ x: 76, y: 0, width: 200, height: 60 }, { x: 324, y: 240, width: 200, height: 60 });
    setNodeBox('t2', { x: 324, y: 480, width: 200, height: 60 });
    setNodeBox('upper', { x: 324, y: -120, width: 200, height: 120 });
    mockState.label = { x: 300, y: 30 };
    const longCondition = '超长分支条件'.repeat(30);
    mockState.edges = [
      {
        id: 'e-branch-a',
        source: 'src',
        target: 'tgt',
        data: edgeData({ kind: 'branch', condition: longCondition }),
      },
      {
        id: 'e-branch-b',
        source: 'src',
        target: 't2',
        data: edgeData({ kind: 'branch', condition: longCondition }),
      },
    ];
    const first = renderEdge({
      id: 'e-branch-a',
      data: { kind: 'branch', condition: longCondition },
    });
    const second = renderEdge({
      id: 'e-branch-b',
      target: 't2',
      data: { kind: 'branch', condition: longCondition },
    });
    const transforms = [first, second].map(
      (html) => /translate\(-50%, -50%\) translate\(([^)]*)\)/u.exec(html)?.[1] ?? '',
    );
    expect(transforms[0]).toBe('300px, -139px');
    expect(transforms[1]).toBe('300px, -169px');
  });

  it('resolves real handle coordinates for sibling predictions on the reviewer probe (P1-A)', () => {
    mockState.autoMidpoint = true;
    const sourceBox = { x: 0, y: 0, width: 232, height: 200 };
    const targetABox = { x: 280, y: 240, width: 276, height: 200 };
    const targetBBox = { x: 280, y: 0, width: 276, height: 120 };
    const sourceHandles = [
      { id: 's-a', x: 208, y: 115, width: 8, height: 0, position: 'right' },
      { id: 's-b', x: 208, y: 145, width: 8, height: 0, position: 'right' },
    ];
    const targetAHandles = [{ id: 'ta', x: 0, y: 24, width: 0, height: 0, position: 'left' }];
    const targetBHandles = [{ id: 'tb', x: 0, y: 24, width: 0, height: 0, position: 'left' }];
    mockState.nodes = {
      src: handleNode(sourceBox, { sourceHandles, sourcePosition: 'right', targetPosition: 'left' }),
      ta: handleNode(targetABox, {
        targetHandles: targetAHandles,
        sourcePosition: 'right',
        targetPosition: 'left',
      }),
      tb: handleNode(targetBBox, {
        targetHandles: targetBHandles,
        sourcePosition: 'right',
        targetPosition: 'left',
      }),
    };
    const longCondition = '超长分支条件'.repeat(30);
    mockState.edges = [
      {
        id: 'e-a',
        source: 'src',
        target: 'ta',
        sourceHandle: 's-a',
        targetHandle: 'ta',
        data: edgeData({ kind: 'branch', condition: longCondition }),
      },
      {
        id: 'e-b',
        source: 'src',
        target: 'tb',
        sourceHandle: 's-b',
        targetHandle: 'tb',
        data: edgeData({ kind: 'branch', condition: longCondition }),
      },
    ];
    const transformOf = (html: string): string =>
      /translate\(-50%, -50%\) translate\(([^)]*)\)/u.exec(html)?.[1] ?? '';
    const aHtml = renderEdge({
      id: 'e-a',
      target: 'ta',
      sourceHandleId: 's-a',
      targetHandleId: 'ta',
      sourceX: 216,
      sourceY: 115,
      targetX: 280,
      targetY: 264,
      data: { kind: 'branch', condition: longCondition },
    });
    const bHtml = renderEdge({
      id: 'e-b',
      target: 'tb',
      sourceHandleId: 's-b',
      targetHandleId: 'tb',
      sourceX: 216,
      sourceY: 145,
      targetX: 280,
      targetY: 24,
      data: { kind: 'branch', condition: longCondition },
    });
    expect(transformOf(aHtml)).toBe('248px, -19px');
    expect(transformOf(bHtml)).toBe('248px, -49px');

    const sourceGeom: EdgeNodeGeometry = {
      box: sourceBox,
      hidden: false,
      sourcePosition: 'right',
      targetPosition: 'left',
      sourceHandles,
      targetHandles: [],
    };
    const targetAGeom: EdgeNodeGeometry = {
      box: targetABox,
      hidden: false,
      sourcePosition: 'right',
      targetPosition: 'left',
      sourceHandles: [],
      targetHandles: targetAHandles,
    };
    const targetBGeom: EdgeNodeGeometry = {
      box: targetBBox,
      hidden: false,
      sourcePosition: 'right',
      targetPosition: 'left',
      sourceHandles: [],
      targetHandles: targetBHandles,
    };
    const ownA = placeEdgeLabelFor({
      sourceNode: sourceGeom,
      targetNode: targetAGeom,
      sourceBox,
      targetBox: targetABox,
      sourceHandleId: 's-a',
      targetHandleId: 'ta',
      sourcePosition: 'right',
      targetPosition: 'left',
      label: longCondition,
      obstacles: [targetBBox],
      occupied: [],
    });
    expect(ownA).not.toBeNull();
    expect(ownA?.placement.x).toBe(248);
    expect(ownA?.placement.y).toBe(-19);
    expect(ownA?.pill).toEqual({ x: 158, y: -30, width: 180, height: 22 });

    const predictedA = computeSiblingOccupied({
      edgeId: 'e-b',
      source: 'src',
      sourceBox,
      nodes: new Map([
        ['src', sourceGeom],
        ['ta', targetAGeom],
        ['tb', targetBGeom],
      ]),
      siblings: [
        {
          id: 'e-a',
          source: 'src',
          target: 'ta',
          sourceHandle: 's-a',
          targetHandle: 'ta',
          label: longCondition,
        },
        {
          id: 'e-b',
          source: 'src',
          target: 'tb',
          sourceHandle: 's-b',
          targetHandle: 'tb',
          label: longCondition,
        },
      ],
      sourcePosition: 'right',
      targetPosition: 'left',
    });
    expect(predictedA).toEqual([ownA?.pill]);
    expect(predictedA[0]).toEqual({ x: 158, y: -30, width: 180, height: 22 });

    const ownB = placeEdgeLabelFor({
      sourceNode: sourceGeom,
      targetNode: targetBGeom,
      sourceBox,
      targetBox: targetBBox,
      sourceHandleId: 's-b',
      targetHandleId: 'tb',
      sourcePosition: 'right',
      targetPosition: 'left',
      label: longCondition,
      obstacles: [targetABox],
      occupied: predictedA,
    });
    expect(ownB?.placement.x).toBe(248);
    expect(ownB?.placement.y).toBe(-49);
    expect(ownB?.pill).toEqual({ x: 158, y: -60, width: 180, height: 22 });
    expect(boxDistance(ownA!.pill, ownB!.pill)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    for (const card of [sourceBox, targetABox, targetBBox]) {
      expect(boxDistance(ownA!.pill, card)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
      expect(boxDistance(ownB!.pill, card)).toBeGreaterThanOrEqual(EDGE_PILL_GAP);
    }
  });

  it('ignores a distant unrelated card and keeps local sibling labels at y=-19 and y=-49 (P1-B)', () => {
    setBoxes({ x: 0, y: 0, width: 100, height: 60 }, { x: 148, y: 0, width: 100, height: 60 });
    setNodeBox('t2', { x: 148, y: 240, width: 100, height: 60 });
    setNodeBox('far', { x: 1300, y: -1200, width: 100, height: 80 });
    mockState.label = { x: 100, y: 50 };
    const longCondition = '超长分支条件'.repeat(30);
    mockState.edges = [
      {
        id: 'e-local-a',
        source: 'src',
        target: 'tgt',
        data: edgeData({ kind: 'branch', condition: longCondition }),
      },
      {
        id: 'e-local-b',
        source: 'src',
        target: 't2',
        data: edgeData({ kind: 'branch', condition: longCondition }),
      },
    ];
    const first = renderEdge({
      id: 'e-local-a',
      data: { kind: 'branch', condition: longCondition },
    });
    const second = renderEdge({
      id: 'e-local-b',
      target: 't2',
      data: { kind: 'branch', condition: longCondition },
    });
    const transformOf = (html: string): string =>
      /translate\(-50%, -50%\) translate\(([^)]*)\)/u.exec(html)?.[1] ?? '';
    expect(transformOf(first)).toBe('100px, -19px');
    expect(transformOf(second)).toBe('100px, -49px');
    expect(first).not.toContain('-1219px');
    expect(second).not.toContain('-1219px');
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
