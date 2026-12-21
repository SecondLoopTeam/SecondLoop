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
    expect(html).toContain('ring-accent/30');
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
    expect(runtime).toContain('共20 · 进行中4 · 成功13 · 失败2 · 待接管1');
    expect(runtime).toContain('data-concurrency-progress="lane:e-same"');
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
