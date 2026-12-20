import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { GraphIR } from '@secondloop/core';
import { DraftGraphOverlay, layoutDraftGraph, resolveDraftConflicts } from './DraftGraphOverlay.js';
import { BuildMiniCapsule } from './BuildMiniCapsule.js';

/**
 * The draft overlay is a property of the emitted markup — which cards are amber, which badge
 * shows "第 N 轮修复中", which hint bar is shown — so these render to static markup and read
 * the `data-*` hooks back out. A source grep could not tell a conflicted card from a plain one.
 */

const graph: GraphIR = {
  graphId: 'g1',
  version: 0,
  blackboardSchemaVersion: 0,
  nodes: [
    {
      id: 'entry',
      nodeType: 'artifact',
      label: '入口 · 指定账号',
      dataType: { media: 'text', cardinality: 'single' },
      sourceInput: { value: '抖音' },
    },
    {
      id: 'fetch',
      nodeType: 'step',
      label: '抓取视频列表',
      kind: 'light',
      executionTier: 'fast',
      inputs: [],
      outputs: [],
      config: {},
    },
    {
      id: 'extract',
      nodeType: 'step',
      label: '提取点赞数',
      kind: 'light',
      executionTier: 'fast',
      inputs: [],
      outputs: [],
      config: {},
    },
  ],
  edges: [
    { id: 'e1', source: 'entry', target: 'fetch', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
    { id: 'e2', source: 'fetch', target: 'extract', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
  ],
};

describe('layoutDraftGraph', () => {
  it('places a linear chain into increasing columns', () => {
    const layout = layoutDraftGraph(graph);
    expect(layout.positions.entry?.x).toBe(0);
    expect(layout.positions.fetch?.x).toBeGreaterThan(layout.positions.entry?.x ?? 0);
    expect(layout.positions.extract?.x).toBeGreaterThan(layout.positions.fetch?.x ?? 0);
    expect(layout.width).toBeGreaterThan(0);
  });
});

describe('resolveDraftConflicts', () => {
  it('marks a node named by id or label and any incident edge as conflicting', () => {
    const byId = resolveDraftConflicts(graph, ['extract']);
    expect(byId.nodeIds.has('extract')).toBe(true);
    expect(byId.edgeIds.has('e2')).toBe(true);

    const byLabel = resolveDraftConflicts(graph, ['「提取点赞数」输出格式不匹配']);
    expect(byLabel.nodeIds.has('extract')).toBe(true);
  });

  it('returns nothing when there are no conflicts', () => {
    const none = resolveDraftConflicts(graph, []);
    expect(none.nodeIds.size).toBe(0);
    expect(none.edgeIds.size).toBe(0);
  });
});

describe('DraftGraphOverlay', () => {
  it('highlights conflicted nodes with the amber repairing badge', () => {
    const html = renderToStaticMarkup(
      React.createElement(DraftGraphOverlay, {
        graph,
        conflicts: ['extract'],
        round: 2,
      }),
    );
    expect(html).toContain('data-draft-node="extract"');
    expect(html).toContain('data-conflicted="true"');
    expect(html).toContain('第 2 轮修复中');
    // WCAG AA: the conflicted subtitle uses the -ink token, never bare text-warning (4.02:1).
    expect(html).toContain('text-warning-ink');
    // A non-conflicted node keeps the plain draft badge.
    expect(html).toContain('data-draft-node="entry"');
    expect(html).toContain('草稿');
    expect(html).toContain('草稿预览 · 校验与自动修复中');
  });

  it('never shows round 0 in the repair badge (1-based, floor 1)', () => {
    const html = renderToStaticMarkup(
      React.createElement(DraftGraphOverlay, { graph, conflicts: ['extract'], round: 0 }),
    );
    expect(html).toContain('第 1 轮修复中');
    expect(html).not.toContain('第 0 轮');
  });

  it('switches the hint bar to the paused copy when paused', () => {
    const html = renderToStaticMarkup(
      React.createElement(DraftGraphOverlay, { graph, conflicts: [], round: 3, paused: true }),
    );
    expect(html).toContain('未通过最终校验 · 仅草稿预览');
  });
});

describe('BuildMiniCapsule', () => {
  it('renders the stage, timer, expand and independent stop controls', () => {
    const html = renderToStaticMarkup(
      React.createElement(BuildMiniCapsule, {
        status: 'repairing',
        stageLabel: '第 2 轮修复中',
        elapsedMs: 19_000,
        onExpand: () => undefined,
        onStop: () => undefined,
      }),
    );
    expect(html).toContain('第 2 轮修复中');
    expect(html).toContain('00:19');
    expect(html).toContain('aria-label="展开进度浮窗"');
    // The stop control keeps a visible "停止生成" label (scene2 flow asserts page text).
    expect(html).toContain('>停止生成<');
    expect(html).toContain('aria-label="停止生成"');
  });
});
