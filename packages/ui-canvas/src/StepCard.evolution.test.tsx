import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import type { SkillEvolutionNodeState } from '@secondloop/core';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { StepFlowData } from './graph-to-flow.js';

const noop = (): void => undefined;

function runtime(evolution?: Record<string, SkillEvolutionNodeState>): CanvasRuntimeValue {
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
    ...(evolution === undefined ? {} : { evolution }),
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

function stepData(): StepFlowData {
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
  };
}

function render(evolution?: Record<string, SkillEvolutionNodeState>): string {
  return renderToStaticMarkup(
    React.createElement(
      ReactFlowProvider,
      null,
      React.createElement(
        CanvasRuntimeContext.Provider,
        { value: runtime(evolution) },
        React.createElement(StepCard, { id: 'n1', data: stepData(), selected: false } as never),
      ),
    ),
  );
}

/** The full `class` value of the first element carrying the given attribute. */
function classOf(html: string, attribute: string): string {
  const tag = new RegExp(`<[a-z]+[^>]*${attribute}[^>]*>`, 'u').exec(html);
  if (tag === null) throw new Error(`missing ${attribute}`);
  return /class="([^"]*)"/u.exec(tag[0])?.[1] ?? '';
}

const proposal = {
  id: 'p1',
  workspaceId: 'ws',
  graphId: 'g1',
  nodeId: 'n1',
  baseRevision: 1,
  preChangeRevision: 1,
  previousVariant: { skillMarkdown: '# old', scripts: {} },
  proposedVariant: { skillMarkdown: '# new', scripts: {} },
  skillPackageDiff: { skillMarkdownChanged: true, scripts: { added: [], updated: [], removed: [] } },
  summary: '优化了步骤说明',
  status: 'pending' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('StepCard Skill evolution badges', () => {
  it('renders nothing extra for a node without evolution state', () => {
    const html = render();
    expect(html).not.toContain('data-evolution-badge');
    expect(html).not.toContain('已自动优化');
    expect(html).not.toContain('待查看优化建议');
  });

  it('shows the gentle applied badge with comparison and restore entries', () => {
    const html = render({
      n1: {
        applied: {
          proposalId: 'p1',
          variantId: 'n1-variant',
          summary: '补充了输出校验',
          previousVariant: { skillMarkdown: '# old', scripts: {} },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
    expect(html).toContain('data-evolution-badge="applied"');
    expect(html).toContain('已自动优化');
    expect(html).toContain('查看改动对比');
    expect(html).toContain('一键恢复上一版');
    expect(html).not.toContain('待查看优化建议');
  });

  it('shows a quiet pending suggestion badge', () => {
    const html = render({ n1: { pending: proposal } });
    expect(html).toContain('data-evolution-badge="pending"');
    expect(html).toContain('待查看优化建议');
    expect(html).not.toContain('已自动优化');
  });

  it('lays the applied badge as a horizontal full-width footer under the head', () => {
    const html = render({
      n1: {
        applied: {
          proposalId: 'p1',
          variantId: 'n1-variant',
          summary: '补充了输出校验',
          previousVariant: { skillMarkdown: '# old', scripts: {} },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
    // The root switches to the stacked layout so the badge is a footer under the head,
    // not a flex-row sibling squeezed against it.
    const root = classOf(html, 'data-node-kind="step"');
    expect(root).toContain('flex-col');
    expect(root).not.toContain('items-center');
    // The group is a full-width row, never a squeezed vertical strip fighting the head.
    const group = classOf(html, 'data-evolution-badge-group="true"');
    expect(group).toContain('flex-row');
    expect(group).toContain('w-full');
    expect(group).toContain('min-w-0');
    expect(group).not.toContain('flex-col');
    // The applied badge itself spans the card width and wraps only between items.
    const badge = classOf(html, 'data-evolution-badge="applied"');
    expect(badge).toContain('w-full');
    expect(badge).toContain('flex-wrap');
    expect(badge).not.toContain('flex-col');
    // Labels and actions are nowrap so no CJK character wraps one-per-line.
    expect(html).toContain('whitespace-nowrap font-medium');
    expect(html).toContain('whitespace-nowrap rounded px-0.5');
  });

  it('lays the pending pill horizontally without squeezing', () => {
    const html = render({ n1: { pending: proposal } });
    const group = classOf(html, 'data-evolution-badge-group="true"');
    expect(group).toContain('flex-row');
    expect(group).not.toContain('flex-col');
    const pill = classOf(html, 'data-evolution-badge="pending"');
    expect(pill).toContain('w-fit');
    expect(pill).toContain('whitespace-nowrap');
  });

  it('paints the badge with theme-aware design tokens so both themes stay legible', () => {
    const html = render({
      n1: {
        applied: {
          proposalId: 'p1',
          variantId: 'n1-variant',
          summary: '补充了输出校验',
          previousVariant: { skillMarkdown: '# old', scripts: {} },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
    const badge = classOf(html, 'data-evolution-badge="applied"');
    expect(badge).toContain('bg-accent-soft/50');
    expect(badge).toContain('text-accent-ink');
    expect(badge).toContain('border-accent/30');
    // No hardcoded colour literals: the accent tokens resolve per theme (light + dark).
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
  });
});
