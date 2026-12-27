import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { StepFlowData } from './graph-to-flow.js';

const noop = (): void => undefined;

function runtime(): CanvasRuntimeValue {
  return {
    onRerun: noop,
    onAbort: noop,
    onSteer: noop,
    onDecision: noop,
    onOpenTrace: noop,
    onOpenAgent: noop,
    onOpenReview: noop,
    onOpenLogin: noop,
    onSelectNode: noop,
    onEditArtifactType: noop,
    onEditSourceInput: noop,
    onUploadSourceAsset: async () => undefined,
    onLoadPreview: noop,
    runId: null,
    lod: 'detail',
    runtimes: {},
    streams: {},
    previews: {},
    previewErrors: {},
    selectedNodeId: null,
    highlight: {
      addedNodes: [],
      modifiedNodeIds: [],
      removedNodes: [],
      addedEdges: [],
      modifiedEdgeIds: [],
      removedEdges: [],
    },
    diagnostics: [],
  } as CanvasRuntimeValue;
}

function stepData(overrides: Partial<StepFlowData> = {}): StepFlowData {
  return {
    nodeType: 'step',
    label: '整理研究笔记',
    typeState: 'valid',
    kind: 'skill',
    executionTier: 'fast',
    budget: { maxTokens: 1 },
    inputPorts: [],
    outputPorts: [],
    branchOutputs: [],
    ghost: false,
    ...overrides,
  };
}

function render(overrides: Partial<StepFlowData> = {}): string {
  return renderToStaticMarkup(
    React.createElement(
      ReactFlowProvider,
      null,
      React.createElement(
        CanvasRuntimeContext.Provider,
        { value: runtime() },
        React.createElement(StepCard, { id: 'n1', data: stepData(overrides), selected: false } as never),
      ),
    ),
  );
}

function classOf(html: string, attribute: string): string {
  const tag = new RegExp(`<[a-z]+[^>]*${attribute}[^>]*>`, 'u').exec(html);
  if (tag === null) throw new Error(`missing ${attribute}`);
  return /class="([^"]*)"/u.exec(tag[0])?.[1] ?? '';
}

describe('StepCard skill unavailable state (Issue #51)', () => {
  it('shows 技能不可用 once in the subtitle instead of 公共 for a deleted public skill', () => {
    const html = render({ skillId: 'deleted-skill', skillUnavailable: true });
    expect(html).toContain('技能不可用 · 等待中');
    expect(html).toContain('data-skill-unavailable="true"');
    expect(html).not.toContain('data-skill-unavailable-badge');
    // One anomaly label in the subtitle, not a second standalone badge (P2-3).
    expect(html).not.toContain('>技能不可用<');
    expect(html).not.toContain('公共');
  });

  it('keeps a healthy public skill on the concise 等待中 status without a 公共 prefix', () => {
    const html = render({ skillId: 'note-writer' });
    expect(html).toContain('>等待中<');
    expect(html).not.toContain('公共 · 等待中');
    expect(html).not.toContain('技能不可用');
    expect(html).not.toContain('data-skill-unavailable');
  });

  it('drops the daily 定制 prefix from a draft-private variant status line', () => {
    const html = render({ variantBase: 'note-writer', variantId: 'n1-variant' });
    expect(html).toContain('>等待中<');
    expect(html).not.toContain('定制 · 等待中');
    expect(html).not.toContain('定制');
    expect(html).not.toContain('技能不可用');
  });

  it('paints the anomaly card with theme-aware danger tokens, never colour literals', () => {
    const html = render({ skillUnavailable: true });
    const card = classOf(html, 'data-skill-unavailable="true"');
    expect(card).toContain('border-danger/40');
    // The subtitle keeps the danger ink on the step card ground, which theme-contrast pins.
    expect(html).toMatch(
      /<span[^>]*class="[^"]*text-danger-ink[^"]*"[^>]*title="技能不可用 · 等待中"/u,
    );
    // No hardcoded colour literals: the danger tokens resolve per theme (light + dark).
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
  });
});
