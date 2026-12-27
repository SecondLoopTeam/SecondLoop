import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { StepFlowData } from './graph-to-flow.js';

/**
 * The canvas micro-badge (Issue #63, T2-C).
 *
 * Three rules matter, and all three are structural: an unbound step draws nothing, a pinned
 * one draws the model name on the line the status already occupies, and the chip truncates
 * instead of wrapping. The card's height is the canvas's density budget, so the assertion that
 * the badge cannot add a row is on classes and nesting rather than on a measured box.
 */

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

function data(over: Partial<StepFlowData> = {}): StepFlowData {
  return {
    nodeType: 'step',
    label: '抓取网页与视觉分析',
    typeState: 'valid',
    kind: 'skill',
    executionTier: 'fast',
    inputPorts: [],
    outputPorts: [],
    branchOutputs: [],
    ghost: false,
    ...over,
  };
}

function render(dataOver: Partial<StepFlowData> = {}): string {
  return renderToStaticMarkup(
    React.createElement(
      ReactFlowProvider,
      null,
      React.createElement(
        CanvasRuntimeContext.Provider,
        { value: runtime() },
        React.createElement(StepCard, {
          id: 'step-1',
          data: data(dataOver),
          selected: false,
          type: 'step',
          dragging: false,
          zIndex: 0,
          isConnectable: true,
          positionAbsoluteX: 0,
          positionAbsoluteY: 0,
          deletable: true,
          draggable: true,
          selectable: true,
        } as never),
      ),
    ),
  );
}

/** The badge element's own markup, isolated from the card. */
function badgeMarkup(html: string): string {
  const match = /<span[^>]*data-model-badge=[\s\S]*?(?=<span|<\/div>)/u.exec(html);
  if (match === null) throw new Error('badge not found');
  return match[0];
}

describe('step card model badge', () => {
  it('draws nothing for a step that follows the default', () => {
    const html = render();
    expect(html).not.toContain('data-model-badge');
  });

  it('prints the pinned model with its source', () => {
    const html = render({ modelBadge: { label: 'DeepSeek R1 · +生图', source: 'user_selected' } });
    expect(html).toContain('data-model-badge="user_selected"');
    expect(html).toContain('DeepSeek R1 · +生图');
    expect(html).toContain('选·');
  });

  it('marks an agent-chosen model differently from the operator’s own pick', () => {
    const html = render({ modelBadge: { label: 'Claude Sonnet 4.5', source: 'agent_recommended' } });
    expect(html).toContain('data-model-badge="agent_recommended"');
    expect(html).toContain('荐·');
    expect(html).not.toContain('选·');
    expect(html).toContain('主 Agent 推荐');
  });

  it('sits on the status line, truncates, and cannot add a row', () => {
    const html = render({ modelBadge: { label: 'Claude Sonnet 4.5', source: 'user_selected' } });
    const statusLine = /<div[^>]*data-step-status-line="true"[\s\S]*?<\/div>/u.exec(html)?.[0];
    expect(statusLine).toBeDefined();
    // The status and the badge share the flex-wrap status line instead of stacking rows.
    expect(statusLine).toContain('等待中');
    expect(statusLine).toContain('data-model-badge="user_selected"');

    const badge = badgeMarkup(html);
    // Single line + ellipsis, never a wrap or an extra block row.
    expect(badge).toContain('truncate');
    expect(badge).toContain('max-w-[96px]');
    expect(badge).toContain('shrink-0');
    expect(badge).toContain('leading-[14px]');
    expect(badge).not.toContain('w-full');
    expect(badge).not.toContain('flex-col');
    expect(badge).not.toMatch(/class="[^"]*\b(mt-|mb-|h-)/u);
  });
});