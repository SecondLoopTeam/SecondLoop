import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import { ConcurrencyOverlay } from './ConcurrencyOverlay.js';
import type { FlowBox } from './ConcurrencyOverlay.js';

function artifact(id: string, label: string): ArtifactNode {
  return { id, nodeType: 'artifact', label, dataType: { media: 'video', cardinality: 'list' } };
}

function port(slot: string): PortSpec {
  return { slot, label: slot, required: true, dataType: { media: 'video', cardinality: 'single' } };
}

function step(id: string, label: string): StepNode {
  return {
    id,
    nodeType: 'step',
    label,
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: 'x' },
    inputs: [port('in')],
    outputs: [port('out')],
    config: {},
  };
}

function edge(over: Partial<BipartiteEdge> & Pick<BipartiteEdge, 'id' | 'source' | 'target'>): BipartiteEdge {
  return { direction: 'artifact_to_step', slot: 'in', kind: 'data', ...over };
}

const graph: GraphIR = {
  graphId: 'g',
  version: 1,
  blackboardSchemaVersion: 1,
  nodes: [
    artifact('list-videos', '20个视频'),
    artifact('list-topics', '5个新选题'),
    step('s-comments', '进详情页抓评论'),
    step('s-outline', '生成选题大纲'),
    artifact('out-comments', '20份评论'),
    artifact('out-outline', '新选题草稿'),
  ],
  edges: [
    edge({ id: 'e-same', source: 'list-videos', target: 's-comments', fanout: 'element', lineageInherit: true }),
    edge({ id: 'e-indep', source: 'list-topics', target: 's-outline', fanout: 'element' }),
    edge({ id: 'e-out', source: 's-comments', target: 'out-comments', direction: 'step_to_artifact', slot: 'out' }),
    edge({ id: 'e-out2', source: 's-outline', target: 'out-outline', direction: 'step_to_artifact', slot: 'out' }),
  ],
};

const boxes: Record<string, FlowBox> = {
  'list-videos': { id: 'list-videos', x: 0, y: 0, width: 120, height: 80 },
  's-comments': { id: 's-comments', x: 200, y: 0, width: 180, height: 72 },
  'out-comments': { id: 'out-comments', x: 440, y: 0, width: 120, height: 100 },
  'list-topics': { id: 'list-topics', x: 0, y: 200, width: 120, height: 80 },
  's-outline': { id: 's-outline', x: 200, y: 200, width: 180, height: 72 },
  'out-outline': { id: 'out-outline', x: 440, y: 200, width: 120, height: 100 },
};

describe('ConcurrencyOverlay background', () => {
  it('draws one dashed swimlane per lane with the design label and connectors', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay layer="background" graph={graph} boxes={boxes} viewport={{ x: 0, y: 0, zoom: 1 }} />,
    );
    expect(html).toContain('data-concurrency-lane="same-source"');
    expect(html).toContain('data-concurrency-lane="independent"');
    expect(html).toContain('🔗 同源续跑 · 沿用「20个视频」ID');
    expect(html).toContain('◆ 独立并发 · 源自「5个新选题」');
    expect(html).toContain('🔗 按原条目并发');
    expect(html).toContain('按项并发');
    expect(html).toContain('data-connector="fanout"');
    expect(html).toContain('data-connector="parallel-tracks"');
    expect(html).toContain('border-dashed');
  });

  it('lights the hovered lane label and adds the hover ring', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay
        layer="background"
        graph={graph}
        boxes={boxes}
        viewport={{ x: 0, y: 0, zoom: 1 }}
        hoveredLaneId="lane:e-same"
      />,
    );
    expect(html).toContain('data-lane-family-lit="true"');
    expect(html).toContain('ring-accent/40');
    expect(html).toContain('data-connector-lit="true"');
  });

  it('lights the whole lineage family and its source card, not an independent sibling lane', () => {
    const familyGraph: GraphIR = {
      ...graph,
      nodes: [
        ...graph.nodes,
        artifact('list-topics-2', '20个视频（续）'),
        step('s-outline-2', '再抓一次评论'),
        artifact('out-outline-2', '第二份评论'),
      ],
      edges: [
        ...graph.edges,
        // A second lane resuming the *same* source list the same way: same family.
        edge({ id: 'e-same-2', source: 'list-videos', target: 's-outline-2', fanout: 'element', lineageInherit: true }),
        edge({ id: 'e-out-3', source: 's-outline-2', target: 'out-outline-2', direction: 'step_to_artifact', slot: 'out' }),
      ],
    };
    const familyBoxes: Record<string, FlowBox> = {
      ...boxes,
      's-outline-2': { id: 's-outline-2', x: 200, y: 400, width: 180, height: 72 },
      'out-outline-2': { id: 'out-outline-2', x: 440, y: 400, width: 120, height: 100 },
    };
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay
        layer="background"
        graph={familyGraph}
        boxes={familyBoxes}
        viewport={{ x: 0, y: 0, zoom: 1 }}
        hoveredLaneId="lane:e-same"
      />,
    );
    expect(html).toMatch(/data-lane-id="lane:e-same-2"[^>]*data-lane-family-lit="true"/u);
    expect(html).toMatch(/data-lane-id="lane:e-indep"/u);
    expect(html).not.toMatch(/data-lane-id="lane:e-indep"[^>]*data-lane-family-lit/u);
  });
});

describe('ConcurrencyOverlay foreground', () => {
  it('shows ×N in design mode and runtime counts + aggregate progress with items', () => {
    const design = renderToStaticMarkup(
      <ConcurrencyOverlay layer="foreground" graph={graph} boxes={boxes} viewport={{ x: 0, y: 0, zoom: 1 }} />,
    );
    expect(design).toContain('data-fanout-badge="×N"');
    expect(design).toContain('data-fanout-badge-mode="design"');
    expect(design).not.toContain('data-concurrency-progress');

    const runtime = renderToStaticMarkup(
      <ConcurrencyOverlay
        layer="foreground"
        graph={graph}
        boxes={boxes}
        viewport={{ x: 0, y: 0, zoom: 1 }}
        nodeItems={{
          's-comments': [
            ...Array.from({ length: 13 }, () => ({ state: 'approved' })),
            ...Array.from({ length: 4 }, () => ({ state: 'running' })),
            ...Array.from({ length: 2 }, () => ({ state: 'failed' })),
            { state: 'takeover' },
          ],
        }}
      />,
    );
    expect(runtime).toContain('data-fanout-badge="×20"');
    expect(runtime).toContain('data-fanout-badge-mode="runtime"');
    // The aggregate progress line is no longer a floating box over the canvas: it is inside
    // the step card (see StepCard.concurrency.test), so the overlay draws badges only.
    expect(runtime).not.toContain('data-concurrency-progress');
    expect(design).not.toContain('data-source-highlight');
    // The independent lane has no items yet, so it keeps the design-mode ×N.
    expect(runtime).toContain('data-fanout-badge="×N"');
  });

  it('applies the viewport transform to the badge positions', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay
        layer="foreground"
        graph={graph}
        boxes={boxes}
        viewport={{ x: 100, y: 50, zoom: 2 }}
      />,
    );
    // step box right = (200 + 180) * 2 + 100 = 860; badge is offset +6.
    expect(html).toContain('left:866px');
  });
});


/**
 * The v5 lineage fixture, at the canvas level.
 *
 * `step-fan1` and `step-fan2` name different immediate source lists (整理后清单 vs 合并表),
 * and the graph chains them through a whole-list step in between. Their run_items share
 * `lineage:videos`, so hovering either lane must light both swimlanes, both lineage arcs and
 * both immediate source cards; the independent lane (`lineage:independent-1`) stays dark.
 */
function v5Graph(): GraphIR {
  return {
    graphId: 'lineage-v5',
    version: 5,
    blackboardSchemaVersion: 1,
    nodes: [
      artifact('art-src', '入口清单（20 条）'),
      step('step-main1', '主线 1 · 整理清单'),
      artifact('art-main1', '整理后清单'),
      step('step-fan1', '并发 1 · 抓详情'),
      artifact('art-fan1', '详情（20 份）'),
      step('step-main2', '主线 2 · 合并去重'),
      artifact('art-main2', '合并表'),
      step('step-fan2', '并发 2 · 同源续跑（沿用原 ID）'),
      artifact('art-fan2', '摘要（20 份 · 同源）'),
      artifact('art-alt-src', '新选题清单（20 条）'),
      step('step-fanx', '独立新并发 · 独立摘要'),
      artifact('art-fanx', '独立摘要（20 份）'),
    ],
    edges: [
      edge({ id: 'e-src-main1', source: 'art-src', target: 'step-main1', fanout: undefined }),
      edge({ id: 'e-main1-out', source: 'step-main1', target: 'art-main1', direction: 'step_to_artifact', slot: 'out' }),
      edge({ id: 'e-main1-fan1', source: 'art-main1', target: 'step-fan1', fanout: 'element', lineageInherit: true }),
      edge({ id: 'e-fan1-out', source: 'step-fan1', target: 'art-fan1', direction: 'step_to_artifact', slot: 'out' }),
      edge({ id: 'e-fan1-main2', source: 'art-fan1', target: 'step-main2', fanout: undefined }),
      edge({ id: 'e-main2-out', source: 'step-main2', target: 'art-main2', direction: 'step_to_artifact', slot: 'out' }),
      edge({ id: 'e-main2-fan2', source: 'art-main2', target: 'step-fan2', fanout: 'element', lineageInherit: true }),
      edge({ id: 'e-fan2-out', source: 'step-fan2', target: 'art-fan2', direction: 'step_to_artifact', slot: 'out' }),
      edge({ id: 'e-alt-fanx', source: 'art-alt-src', target: 'step-fanx', fanout: 'element' }),
      edge({ id: 'e-fanx-out', source: 'step-fanx', target: 'art-fanx', direction: 'step_to_artifact', slot: 'out' }),
    ],
  };
}

const v5Boxes: Record<string, FlowBox> = {
  'art-src': { id: 'art-src', x: 0, y: 0, width: 120, height: 80 },
  'step-main1': { id: 'step-main1', x: 200, y: 0, width: 180, height: 72 },
  'art-main1': { id: 'art-main1', x: 440, y: 0, width: 120, height: 100 },
  'step-fan1': { id: 'step-fan1', x: 640, y: 0, width: 180, height: 72 },
  'art-fan1': { id: 'art-fan1', x: 880, y: 0, width: 120, height: 100 },
  'step-main2': { id: 'step-main2', x: 1060, y: 0, width: 180, height: 72 },
  'art-main2': { id: 'art-main2', x: 1300, y: 0, width: 120, height: 100 },
  'step-fan2': { id: 'step-fan2', x: 1500, y: 0, width: 180, height: 72 },
  'art-fan2': { id: 'art-fan2', x: 1740, y: 0, width: 120, height: 100 },
  'art-alt-src': { id: 'art-alt-src', x: 0, y: 300, width: 120, height: 80 },
  'step-fanx': { id: 'step-fanx', x: 200, y: 300, width: 180, height: 72 },
  'art-fanx': { id: 'art-fanx', x: 440, y: 300, width: 120, height: 100 },
};

const V5_RUNTIME_LINEAGE = {
  'step-fan1': 'lineage:videos',
  'step-fan2': 'lineage:videos',
  'step-fanx': 'lineage:independent-1',
};

function v5Items(lineageByStep: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(lineageByStep).map(([stepId, lineageId]) => [
      stepId,
      [{ state: 'succeeded', lineageId }],
    ]),
  );
}

describe('v5 lineage family hover', () => {
  it('lights 并发1 and 并发2 together by graph fallback, without lighting the independent lane', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay
        layer="background"
        graph={v5Graph()}
        boxes={v5Boxes}
        viewport={{ x: 0, y: 0, zoom: 1 }}
        hoveredLaneId="lane:e-main2-fan2"
      />,
    );
    expect(html).toMatch(/data-lane-id="lane:e-main1-fan1"[^>]*data-lane-family-lit="true"/u);
    expect(html).toMatch(/data-lane-id="lane:e-main2-fan2"[^>]*data-lane-family-lit="true"/u);
    expect(html).not.toMatch(/data-lane-id="lane:e-alt-fanx"[^>]*data-lane-family-lit/u);
    // Both lanes' lineage arcs carry the lit flag.
    expect(html.split('data-connector-lit="true"').length - 1).toBeGreaterThanOrEqual(4);
  });

  it('groups by the runtime run_items lineage even when the graph chain would not merge them', () => {
    // A fan1 that does *not* inherit lineage breaks the graph chain: the fallback would put
    // 并发2 in a family of its own. The run says both are lineage:videos, and that wins.
    const broken = v5Graph();
    const graph: GraphIR = {
      ...broken,
      edges: broken.edges.map((item) =>
        item.id === 'e-main1-fan1' ? { ...item, lineageInherit: false } : item,
      ),
    };
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay
        layer="background"
        graph={graph}
        boxes={v5Boxes}
        viewport={{ x: 0, y: 0, zoom: 1 }}
        nodeItems={v5Items(V5_RUNTIME_LINEAGE)}
        hoveredLaneId="lane:e-main2-fan2"
      />,
    );
    expect(html).toMatch(/data-lane-id="lane:e-main1-fan1"[^>]*data-lane-lineage-id="lineage:videos"/u);
    expect(html).toMatch(/data-lane-id="lane:e-main2-fan2"[^>]*data-lane-lineage-id="lineage:videos"[^>]*data-lane-family-lit="true"/u);
    expect(html).not.toMatch(/data-lane-id="lane:e-alt-fanx"[^>]*data-lane-family-lit/u);
  });

  it('rings both immediate source cards and both lanes in the foreground', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay
        layer="foreground"
        graph={v5Graph()}
        boxes={v5Boxes}
        viewport={{ x: 0, y: 0, zoom: 1 }}
        nodeItems={v5Items(V5_RUNTIME_LINEAGE)}
        hoveredLaneId="lane:e-main2-fan2"
      />,
    );
    expect(html).toContain('data-source-highlight="art-main1"');
    expect(html).toContain('data-source-highlight="art-main2"');
    expect(html).not.toContain('data-source-highlight="art-alt-src"');
    expect(html).toContain('data-lane-highlight="lane:e-main1-fan1"');
    expect(html).toContain('data-lane-highlight="lane:e-main2-fan2"');
    expect(html).not.toContain('data-lane-highlight="lane:e-alt-fanx"');
  });
});
