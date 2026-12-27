import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ArtifactNode, BipartiteEdge, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import {
  ARTIFACT_CARD_RADIUS,
  ConcurrencyOverlay,
  STEP_CARD_RADIUS,
  deriveNodeConcurrencyBadges,
} from './ConcurrencyOverlay.js';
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
  'list-videos': { id: 'list-videos', x: 0, y: 0, width: 120, height: 80, radius: ARTIFACT_CARD_RADIUS },
  's-comments': { id: 's-comments', x: 200, y: 0, width: 180, height: 72, radius: STEP_CARD_RADIUS },
  'out-comments': { id: 'out-comments', x: 440, y: 0, width: 120, height: 100, radius: ARTIFACT_CARD_RADIUS },
  'list-topics': { id: 'list-topics', x: 0, y: 200, width: 120, height: 80, radius: ARTIFACT_CARD_RADIUS },
  's-outline': { id: 's-outline', x: 200, y: 200, width: 180, height: 72, radius: STEP_CARD_RADIUS },
  'out-outline': { id: 'out-outline', x: 440, y: 200, width: 120, height: 100, radius: ARTIFACT_CARD_RADIUS },
};

function parseStyle(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf(':');
    if (idx < 0) continue;
    const key = part
      .slice(0, idx)
      .trim()
      .replace(/-([a-z])/gu, (_, char: string) => char.toUpperCase());
    out[key] = part.slice(idx + 1).trim();
  }
  return out;
}

function styleFor(html: string, marker: string): Record<string, string> {
  const match = new RegExp(
    `<div[^>]*${marker.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}[^>]*style="([^"]*)"`,
    'u',
  ).exec(html);
  if (match === null) throw new Error(`missing style for ${marker}`);
  return parseStyle(match[1] ?? '');
}

function px(style: Record<string, string>, key: string): number {
  const raw = style[key];
  if (raw === undefined || !raw.endsWith('px')) throw new Error(`missing px ${key}: ${String(raw)}`);
  return Number.parseFloat(raw);
}

function laneSegment(html: string, laneId: string): string {
  const marker = `data-lane-id="${laneId}"`;
  const start = html.indexOf(marker);
  if (start < 0) throw new Error(`missing lane ${laneId}`);
  const next = html.indexOf('data-lane-id="', start + marker.length);
  return html.slice(start, next < 0 ? html.length : next);
}

function stackStyles(segment: string): Array<Record<string, string>> {
  const out: Array<Record<string, string>> = [];
  const pattern = /<div[^>]*data-stack-shadow="true"[^>]*style="([^"]*)"/gu;
  for (const match of segment.matchAll(pattern)) {
    out.push(parseStyle(match[1] ?? ''));
  }
  return out;
}

describe('ConcurrencyOverlay background', () => {
  it('draws one solid swimlane per lane with the new header copy and no decorative connectors', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay layer="background" graph={graph} boxes={boxes} viewport={{ x: 0, y: 0, zoom: 1 }} />,
    );
    expect(html).toContain('data-concurrency-lane="same-source"');
    expect(html).toContain('data-concurrency-lane="independent"');
    expect(html).toContain('data-lane-swimlane="lane:e-same"');
    expect(html).toContain('data-lane-swimlane="lane:e-indep"');
    expect(html).toContain('同源续跑 · 沿用「20个视频」');
    expect(html).toContain('按项并发 · 源自「5个新选题」');
    expect(html).not.toContain('🔗');
    expect(html).not.toContain('◆');
    expect(html).toContain('title="同源续跑 · 沿用「20个视频」"');
    expect(html).toContain('title="按项并发 · 源自「5个新选题」"');
    expect(html).toContain('truncate');
    expect(html).toContain('rounded-[20px]');
    expect(html).not.toContain('border-dashed');
    expect(html).not.toContain('data-connector');
    expect(html).not.toContain('data-fanout-badge');
    expect(html).not.toContain('data-concurrency-progress');
  });

  it('keeps the lane header maxWidth, truncate and full title at 60% zoom for a long source label', () => {
    const longSource = '超长来源清单名称'.repeat(12);
    const longGraph: GraphIR = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.id === 'list-topics' ? { ...node, label: longSource } : node,
      ),
    };
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay
        layer="background"
        graph={longGraph}
        boxes={boxes}
        viewport={{ x: 0, y: 0, zoom: 0.6 }}
      />,
    );
    const fullLabel = `按项并发 · 源自「${longSource}」`;
    expect(html).toContain(`title="${fullLabel}"`);
    expect(html).toContain('truncate');
    const match = /<button[^>]*data-lane-label="lane:e-indep"[^>]*style="([^"]*)"/u.exec(html);
    expect(match).not.toBeNull();
    const style = parseStyle(match?.[1] ?? '');
    const maxWidth = px(style, 'maxWidth');
    expect(maxWidth).toBeGreaterThan(0);
    // At 0.6 zoom the screen-space lane width is 408 * 0.6 = 244.8, less 24 * 0.6 padding.
    expect(maxWidth).toBeCloseTo(244.8 - 14.4, 4);
  });

  it('truncates a long lane title with maxWidth and full title in production flow space', () => {
    const longSource = '超长来源清单名称'.repeat(12);
    const longGraph: GraphIR = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.id === 'list-topics' ? { ...node, label: longSource } : node,
      ),
    };
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay
        layer="background"
        space="flow"
        graph={longGraph}
        boxes={boxes}
        viewport={{ x: 0, y: 0, zoom: 1 }}
      />,
    );
    const fullLabel = `按项并发 · 源自「${longSource}」`;
    expect(html).toContain('data-overlay-space="flow"');
    expect(html).toContain(`title="${fullLabel}"`);
    expect(html).toContain('truncate');
    const match = /<button[^>]*data-lane-label="lane:e-indep"[^>]*style="([^"]*)"/u.exec(html);
    expect(match).not.toBeNull();
    const style = parseStyle(match?.[1] ?? '');
    // Flow-space lane width is 408, less 24 padding on each side (only 12 left inset + 12 right).
    expect(px(style, 'maxWidth')).toBeCloseTo(384, 4);
  });

  it('excludes the upstream source card from the swimlane union and keeps breathing padding', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay layer="background" graph={graph} boxes={boxes} viewport={{ x: 0, y: 0, zoom: 1 }} />,
    );
    const lane = styleFor(html, 'data-lane-swimlane="lane:e-same"');
    const left = px(lane, 'left');
    const top = px(lane, 'top');
    const width = px(lane, 'width');
    const height = px(lane, 'height');
    const right = left + width;
    const bottom = top + height;

    const source = boxes['list-videos']!;
    const step = boxes['s-comments']!;
    const output = boxes['out-comments']!;
    // The source list card sits outside the swimlane, which wraps only the step and outputs.
    expect(left).toBeGreaterThan(source.x + source.width);
    expect(left).toBe(step.x - 24);
    expect(right).toBe(output.x + output.width + 24);
    // Issue #126 padding: top 68 (>=52), left/right/bottom 24.
    expect(step.y - top).toBe(68);
    expect(step.y - top).toBeGreaterThanOrEqual(52);
    expect(step.x - left).toBeGreaterThanOrEqual(24);
    expect(right - (output.x + output.width)).toBeGreaterThanOrEqual(24);
    expect(bottom - (output.y + output.height)).toBeGreaterThanOrEqual(24);
    expect(px(lane, 'height')).toBe(bottom - top);
  });

  it('keeps MIN_SOURCE_GAP from sticking the lane to the source card', () => {
    const tightBoxes: Record<string, FlowBox> = {
      ...boxes,
      // source right = 160, step left = 200: raw left 176 would be within 32px of the source.
      'list-videos': { ...boxes['list-videos']!, x: 40, width: 120 },
    };
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay layer="background" graph={graph} boxes={tightBoxes} viewport={{ x: 0, y: 0, zoom: 1 }} />,
    );
    const lane = styleFor(html, 'data-lane-swimlane="lane:e-same"');
    const left = px(lane, 'left');
    const source = tightBoxes['list-videos']!;
    const step = tightBoxes['s-comments']!;
    expect(left).toBeGreaterThanOrEqual(source.x + source.width + 32);
    expect(left).toBe(192);
    expect(left).toBeLessThan(step.x);
  });

  it('excludes diff ghost outputs from the lane bounds and skips a ghost step lane', () => {
    const ghostGraph: GraphIR = {
      ...graph,
      nodes: [...graph.nodes, artifact('out-ghost', '将删除的产物')],
      edges: [
        ...graph.edges,
        edge({ id: 'e-ghost', source: 's-comments', target: 'out-ghost', direction: 'step_to_artifact', slot: 'out' }),
      ],
    };
    const ghostBoxes: Record<string, FlowBox> = {
      ...boxes,
      'out-ghost': { id: 'out-ghost', x: 2000, y: 0, width: 300, height: 100, ghost: true },
    };
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay layer="background" graph={ghostGraph} boxes={ghostBoxes} viewport={{ x: 0, y: 0, zoom: 1 }} />,
    );
    const lane = styleFor(html, 'data-lane-swimlane="lane:e-same"');
    const left = px(lane, 'left');
    const width = px(lane, 'width');
    // The ghost output sits at x=2000; the lane must stop at the real output's right + 24.
    expect(left + width).toBe(584);
    expect(left + width).toBeLessThan(2000);
    expect(stackStyles(laneSegment(html, 'lane:e-same'))).toHaveLength(4);

    const ghostStepBoxes: Record<string, FlowBox> = {
      ...boxes,
      's-comments': { ...boxes['s-comments']!, ghost: true },
    };
    const stepGhostHtml = renderToStaticMarkup(
      <ConcurrencyOverlay layer="background" graph={graph} boxes={ghostStepBoxes} viewport={{ x: 0, y: 0, zoom: 1 }} />,
    );
    expect(stepGhostHtml).not.toContain('data-lane-swimlane="lane:e-same"');
    expect(stepGhostHtml).toContain('data-lane-swimlane="lane:e-indep"');
  });

  it('draws two card-matched paper stack layers per card with radii matching box.radius', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay layer="background" graph={graph} boxes={boxes} viewport={{ x: 0, y: 0, zoom: 1 }} />,
    );
    const segment = laneSegment(html, 'lane:e-same');
    const stacks = stackStyles(segment);
    expect(stacks).toHaveLength(4);
    expect(segment.match(/data-stack-layer="2"/gu)).toHaveLength(2);
    expect(segment.match(/data-stack-layer="1"/gu)).toHaveLength(2);

    // Step card (radius 24): back layer L=2 then front layer L=1, inset and shifted down.
    const stepBack = stacks[0]!;
    expect(px(stepBack, 'left')).toBe(200 + 2 * 2);
    expect(px(stepBack, 'top')).toBe(0 + 4 * 2);
    expect(px(stepBack, 'width')).toBe(180 - 4 * 2);
    expect(px(stepBack, 'height')).toBe(72);
    expect(px(stepBack, 'borderRadius')).toBe(24 - 2);

    const stepFront = stacks[1]!;
    expect(px(stepFront, 'left')).toBe(200 + 2);
    expect(px(stepFront, 'top')).toBe(0 + 4);
    expect(px(stepFront, 'width')).toBe(180 - 4);
    expect(px(stepFront, 'borderRadius')).toBe(24 - 1);

    // Artifact card (radius 6) keeps the smaller 6px-derived corners.
    const artifactBack = stacks[2]!;
    expect(px(artifactBack, 'left')).toBe(440 + 2 * 2);
    expect(px(artifactBack, 'top')).toBe(0 + 4 * 2);
    expect(px(artifactBack, 'width')).toBe(120 - 4 * 2);
    expect(px(artifactBack, 'borderRadius')).toBe(6 - 2);
    const artifactFront = stacks[3]!;
    expect(px(artifactFront, 'borderRadius')).toBe(6 - 1);
  });

  it('uses flow coordinates when space="flow" and ignores the screen viewport transform', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay
        layer="background"
        space="flow"
        graph={graph}
        boxes={boxes}
        viewport={{ x: 100, y: 50, zoom: 2 }}
      />,
    );
    expect(html).toContain('data-overlay-space="flow"');
    const lane = styleFor(html, 'data-lane-swimlane="lane:e-same"');
    expect(px(lane, 'left')).toBe(176);
    expect(px(lane, 'top')).toBe(-68);
    expect(px(lane, 'width')).toBe(408);
  });

  it('marks read-only snapshots with data-overlay-readonly and calmer saturation', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay
        layer="background"
        graph={graph}
        boxes={boxes}
        viewport={{ x: 0, y: 0, zoom: 1 }}
        readOnly
      />,
    );
    expect(html).toContain('data-overlay-readonly="true"');
    expect(html).toContain('saturate-[0.75]');
  });

  it('lights the hovered lane label and adds the family hover ring', () => {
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
    expect(html).toContain('data-lane-hovered="true"');
    expect(html).toContain('ring-same-solid/30');
    expect(html).not.toContain('ring-accent/40');
    expect(html).not.toContain('data-connector-lit');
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
  it('no longer renders floating badges or progress boxes over the canvas', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay layer="foreground" graph={graph} boxes={boxes} viewport={{ x: 0, y: 0, zoom: 1 }} />,
    );
    expect(html).not.toContain('data-fanout-badge');
    expect(html).not.toContain('data-concurrency-progress');
    expect(html).not.toContain('data-source-highlight');
    expect(html).not.toContain('data-lane-highlight');
  });

  it('highlights the hovered family lanes and the out-of-lane source card with the viewport transform', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay
        layer="foreground"
        graph={graph}
        boxes={boxes}
        viewport={{ x: 100, y: 50, zoom: 2 }}
        hoveredLaneId="lane:e-same"
      />,
    );
    expect(html).not.toContain('data-fanout-badge');
    expect(html).not.toContain('data-concurrency-progress');
    expect(html).toContain('data-source-highlight="list-videos"');
    expect(html).not.toContain('data-source-highlight="list-topics"');
    expect(html).toContain('data-lane-highlight="lane:e-same"');
    expect(html).not.toContain('data-lane-highlight="lane:e-indep"');

    // step box: left (200*2+100)=500, top (0*2+50)=50, 360×144; ring adds 2px*zoom.
    const stepRing = styleFor(html, 'data-lane-highlight="lane:e-same"');
    expect(px(stepRing, 'left')).toBe(500 - 4);
    expect(px(stepRing, 'top')).toBe(50 - 4);
    expect(px(stepRing, 'width')).toBe(360 + 8);
    expect(px(stepRing, 'height')).toBe(144 + 8);
    expect(px(stepRing, 'borderRadius')).toBe(24 * 2 + 4);

    // source box: left 100, top 50, 240×160; glow adds 3px*zoom.
    const sourceGlow = styleFor(html, 'data-source-highlight="list-videos"');
    expect(px(sourceGlow, 'left')).toBe(100 - 6);
    expect(px(sourceGlow, 'top')).toBe(50 - 6);
    expect(px(sourceGlow, 'width')).toBe(240 + 12);
    expect(px(sourceGlow, 'height')).toBe(160 + 12);
    expect(px(sourceGlow, 'borderRadius')).toBe(6 * 2 + 4);
  });

  it('does not ring the source or lanes without a hovered family', () => {
    const html = renderToStaticMarkup(
      <ConcurrencyOverlay layer="foreground" graph={graph} boxes={boxes} viewport={{ x: 0, y: 0, zoom: 1 }} />,
    );
    expect(html).not.toContain('data-source-highlight');
    expect(html).not.toContain('data-lane-highlight');
  });
});

describe('deriveNodeConcurrencyBadges', () => {
  it('derives design-mode ×N badges for steps and outputs but never the source list', () => {
    const badges = deriveNodeConcurrencyBadges(graph);
    expect(Object.keys(badges).sort()).toEqual(['out-comments', 'out-outline', 's-comments', 's-outline']);
    expect(badges['list-videos']).toBeUndefined();
    expect(badges['list-topics']).toBeUndefined();
    expect(badges['s-comments']).toMatchObject({
      laneId: 'lane:e-same',
      stepId: 's-comments',
      kind: 'same-source',
      mode: 'design',
      text: '×N',
      count: 0,
      hasFailure: false,
      hasTakeover: false,
    });
    expect(badges['out-comments']).toEqual(badges['s-comments']);
    expect(badges['s-outline']).toMatchObject({
      laneId: 'lane:e-indep',
      kind: 'independent',
      mode: 'design',
      text: '×N',
    });
  });

  it('switches to runtime ×<count> and reports failure/takeover flags', () => {
    const items = [
      ...Array.from({ length: 13 }, () => ({ state: 'approved' })),
      ...Array.from({ length: 4 }, () => ({ state: 'running' })),
      ...Array.from({ length: 2 }, () => ({ state: 'failed' })),
      { state: 'takeover' },
    ];
    const badges = deriveNodeConcurrencyBadges(graph, { 's-comments': items }, undefined, {
      's-comments': 20,
    });
    expect(badges['s-comments']).toMatchObject({
      mode: 'runtime',
      text: '×20',
      count: 20,
      hasFailure: true,
      hasTakeover: true,
    });
    // Outputs share their producing step's badge.
    expect(badges['out-comments']).toEqual(badges['s-comments']);
    // The independent lane has no items yet, so it stays design-mode ×N.
    expect(badges['s-outline']).toMatchObject({ mode: 'design', text: '×N' });
  });

  it('omits ghost steps and ghost outputs from badge derivation', () => {
    const ghostStep = deriveNodeConcurrencyBadges(graph, undefined, new Set(['s-comments']));
    expect(ghostStep['s-comments']).toBeUndefined();
    expect(ghostStep['out-comments']).toBeUndefined();
    expect(ghostStep['s-outline']).toBeDefined();

    const ghostOutput = deriveNodeConcurrencyBadges(graph, undefined, new Set(['out-comments']));
    expect(ghostOutput['s-comments']).toBeDefined();
    expect(ghostOutput['out-comments']).toBeUndefined();
  });

  it('badges the planned total on both the step and its output artifact when rows lag behind', () => {
    const badges = deriveNodeConcurrencyBadges(
      graph,
      { 's-comments': [{ state: 'approved' }, { state: 'running' }] },
      undefined,
      { 's-comments': 5 },
    );
    expect(badges['s-comments']).toMatchObject({ mode: 'runtime', text: '×5', count: 5 });
    // The artifact card shares the step's badge, so both show ×5.
    expect(badges['out-comments']).toEqual(badges['s-comments']);
  });
});


/**
 * The v5 lineage fixture, at the canvas level.
 *
 * `step-fan1` and `step-fan2` name different immediate source lists (整理后清单 vs 合并表),
 * and the graph chains them through a whole-list step in between. Their run_items share
 * `lineage:videos`, so hovering either lane must light both swimlanes, both source cards
 * and both lanes' foreground rings; the independent lane (`lineage:independent-1`) stays dark.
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
    // Both family lane headers mark themselves hovered.
    expect(html.split('data-lane-hovered="true"').length - 1).toBe(2);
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
