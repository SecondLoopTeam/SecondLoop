import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReactFlowProvider } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import type { SkillEvolutionNodeState } from '@secondloop/core';
import { StepCard } from './StepCard.js';
import { CanvasRuntimeContext } from './canvas-context.js';
import type { CanvasRuntimeValue } from './canvas-context.js';
import type { NodeRuntime, NodeStream } from './run-state.js';
import type { StepFlowData } from './graph-to-flow.js';

const noop = (): void => undefined;

interface RenderOptions {
  evolution?: Record<string, SkillEvolutionNodeState>;
  streams?: Record<string, NodeStream>;
  runtimes?: Record<string, NodeRuntime>;
}

function runtime(options: RenderOptions = {}): CanvasRuntimeValue {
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
    runtimes: options.runtimes ?? {},
    streams: options.streams ?? {},
    ...(options.evolution === undefined ? {} : { evolution: options.evolution }),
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

function stepData(over: Partial<StepFlowData> = {}): StepFlowData {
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
    ...over,
  };
}

function render(options: RenderOptions = {}, data: StepFlowData = stepData()): string {
  return renderToStaticMarkup(
    React.createElement(
      ReactFlowProvider,
      null,
      React.createElement(
        CanvasRuntimeContext.Provider,
        { value: runtime(options) },
        React.createElement(StepCard, { id: 'n1', data, selected: false } as never),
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
  origin: 'auto_evolution' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const appliedState: SkillEvolutionNodeState = {
  applied: {
    proposalId: 'p1',
    variantId: 'n1-variant',
    summary: '补充了输出校验',
    previousVariant: { skillMarkdown: '# old', scripts: {} },
    createdAt: '2026-01-01T00:00:00.000Z',
    origin: 'auto_evolution' as const,
  },
};

describe('StepCard Skill evolution 1A four-state footer', () => {
  it('renders nothing extra for a node without evolution state', () => {
    const html = render();
    expect(html).not.toContain('data-evolution-badge');
    expect(html).not.toContain('已自动优化');
    expect(html).not.toContain('待确认优化');
  });

  it('shows applied state with unread dot and 查看改动', () => {
    const html = render({ evolution: { n1: { ...appliedState, unreadCount: 1 } } });
    expect(html).toContain('data-evolution-badge="applied"');
    expect(html).toContain('✨ 已自动优化');
    expect(html).toContain('查看改动');
    expect(html).toContain('data-evolution-unread="true"');
    expect(html).not.toContain('待确认优化');
  });

  it('shows pending state with the server unread dot', () => {
    const html = render({ evolution: { n1: { pending: proposal, unreadCount: 1 } } });
    expect(html).toContain('data-evolution-badge="pending"');
    expect(html).toContain('⚠ 待确认优化');
    expect(html).toContain('去核对');
    expect(html).toContain('data-evolution-unread="true"');
    expect(html).not.toContain('已自动优化');
  });

  it('hides the unread dot once the server clears the node unread count', () => {
    const html = render({
      evolution: {
        n1: {
          pending: { ...proposal, acknowledgedAt: '2026-01-02T00:00:00.000Z' },
          unreadCount: 0,
        },
      },
    });
    expect(html).toContain('data-evolution-badge="pending"');
    expect(html).not.toContain('data-evolution-unread="true"');
  });

  it('shows the evolving state with a pulse dot', () => {
    const html = render({
      evolution: { n1: { running: { attemptId: 'att-1', startedAt: '2026-01-01T00:00:00.000Z' } } },
    });
    expect(html).toContain('data-evolution-badge="evolving"');
    expect(html).toContain('正在后台优化技能…');
    expect(html).toContain('animate-ping');
  });

  it('shows the interrupted state instead of the pulse when the claim lease expired', () => {
    const html = render({
      evolution: {
        n1: {
          running: {
            attemptId: 'att-1',
            startedAt: '2026-01-01T00:00:00.000Z',
            lastInterrupted: {
              acquiredAt: '2026-01-01T00:00:00.000Z',
              expiredAt: '2026-01-01T00:10:00.000Z',
            },
          },
        },
      },
    });
    expect(html).toContain('data-evolution-badge="interrupted"');
    expect(html).toContain('上次优化已中断');
    expect(html).not.toContain('正在后台优化技能…');
    expect(html).not.toContain('animate-ping');
    expect(html).toContain('查看记录');
  });

  it('shows the failed state with 查看原因 when the latest attempt failed', () => {
    const html = render({
      evolution: {
        n1: {
          unreadCount: 1,
          latestAttempt: {
            id: 'sea:run-1:n1::1',
            nodeId: 'n1',
            runId: 'run-1',
            attempt: 1,
            status: 'failed',
            reasonMessage: '连续自动修复未解决，请人工介入检查',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        },
      },
    });
    expect(html).toContain('data-evolution-badge="failed"');
    expect(html).toContain('优化失败');
    expect(html).toContain('查看原因');
    expect(html).toContain('data-evolution-unread="true"');
  });

  it('lays the footer flush to the card edges as a single horizontal row without squeezing', () => {
    const html = render({ evolution: { n1: appliedState } });
    const root = classOf(html, 'data-node-kind="step"');
    expect(root).toContain('flex-col');
    expect(root).not.toContain('items-center');
    const group = classOf(html, 'data-evolution-badge-group="true"');
    expect(group).toContain('flex-row');
    expect(group).toContain('min-w-0');
    expect(group).toContain('self-stretch');
    expect(group).toContain('-mx-3.5');
    expect(group).toContain('-mb-3.5');
    expect(group).toContain('rounded-b-[20px]');
    expect(group).toContain('whitespace-nowrap');
    expect(group).not.toContain('flex-col');
    expect(group).not.toContain('w-full');
    expect(html).toContain('whitespace-nowrap font-label-sm');
  });

  it('prefers a newer failed attempt over a historical applied proposal and paints the dot red', () => {
    const html = render({
      evolution: {
        n1: {
          applied: appliedState.applied,
          unreadCount: 1,
          latestAttempt: {
            id: 'sea:run-2:n1::1',
            nodeId: 'n1',
            runId: 'run-2',
            attempt: 1,
            status: 'failed',
            reasonCode: 'repair_brake',
            reasonMessage: '连续自动修复未解决，请人工介入检查',
            createdAt: '2026-02-01T00:00:00.000Z',
          },
        },
      },
    });
    expect(html).toContain('data-evolution-badge="failed"');
    expect(html).not.toContain('data-evolution-badge="applied"');
    expect(html).toContain('优化失败');
    expect(html).toContain('查看原因');
    expect(html).toContain('连续自动修复未解决，请人工介入检查');
    expect(html).not.toContain('rounded-full bg-success');
    expect(html).toContain('rounded-full bg-danger');
    expect(html).toContain('data-evolution-unread="true"');
  });

  it('prefers a newer failed attempt over a pending proposal', () => {
    const html = render({
      evolution: {
        n1: {
          pending: proposal,
          unreadCount: 2,
          latestAttempt: {
            id: 'sea:run-3:n1::1',
            nodeId: 'n1',
            runId: 'run-3',
            attempt: 1,
            status: 'failed',
            createdAt: '2026-02-01T00:00:00.000Z',
          },
        },
      },
    });
    expect(html).toContain('data-evolution-badge="failed"');
    expect(html).not.toContain('data-evolution-badge="pending"');
    expect(html).toContain('查看原因');
  });

  it('keeps the historical applied state when no newer event exists', () => {
    const html = render({ evolution: { n1: appliedState } });
    expect(html).toContain('data-evolution-badge="applied"');
    expect(html).toContain('✨ 已自动优化');
    expect(html).not.toContain('data-evolution-badge="failed"');
  });

  it('lets a newer applied proposal win over an older expired claim lease', () => {
    const html = render({
      evolution: {
        n1: {
          running: {
            attemptId: 'sea:run-1:n1::1',
            startedAt: '2026-01-01T00:00:00.000Z',
            lastInterrupted: {
              acquiredAt: '2026-01-01T00:00:00.000Z',
              expiredAt: '2026-01-01T00:10:00.000Z',
            },
          },
          applied: {
            ...appliedState.applied!,
            createdAt: '2026-02-01T00:00:00.000Z',
          },
          unreadCount: 1,
        },
      },
    });
    expect(html).toContain('data-evolution-badge="applied"');
    expect(html).not.toContain('data-evolution-badge="interrupted"');
    expect(html).not.toContain('上次优化已中断');
    expect(html).not.toContain('animate-ping');
  });

  it('renders a backend-converged interrupted failed attempt as interrupted without a pulse', () => {
    const html = render({
      evolution: {
        n1: {
          unreadCount: 1,
          latestAttempt: {
            id: 'sea:run-4:n1::1',
            nodeId: 'n1',
            runId: 'run-4',
            attempt: 1,
            status: 'failed',
            reasonCode: 'interrupted',
            reasonMessage: '优化已中断（后台进程未完成）',
            createdAt: '2026-02-01T00:00:00.000Z',
          },
        },
      },
    });
    expect(html).toContain('data-evolution-badge="failed"');
    expect(html).toContain('上次优化已中断');
    expect(html).toContain('优化已中断（后台进程未完成）');
    expect(html).toContain('查看记录');
    expect(html).not.toContain('正在后台优化技能…');
    expect(html).not.toContain('animate-ping');
    expect(html).toContain('rounded-full bg-danger');
  });

  it('paints the applied footer with the green success semantics (design 409c:278-284)', () => {
    const html = render({ evolution: { n1: { ...appliedState, unreadCount: 1 } } });
    const group = classOf(html, 'data-evolution-badge-group="true"');
    expect(group).toContain('bg-success-soft');
    expect(group).toContain('border-success');
    expect(group).not.toContain('bg-accent-soft');
    expect(html).toContain('text-success-ink');
    expect(html).toContain('rounded-full bg-success');
    // The applied card carries only 查看改动; restoring lives in the records drawer.
    expect(html).toContain('data-evolution-action="view-diff"');
    expect(html).not.toContain('data-evolution-action="restore"');
    // No hardcoded colour literals: the theme tokens resolve light + dark.
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
  });
});

describe('StepCard cache reuse cue (Issue #134 slimming)', () => {
  it('omits the old in-card cache capsule even when the step reused a cached result', () => {
    const html = render({
      streams: {
        n1: {
          attempt: 1,
          text: '',
          tools: [],
          waiting: false,
          lastSeq: 1,
          fromCache: true,
          edited: false,
        },
      },
    });
    expect(html).not.toContain('data-cache-pill');
    expect(html).not.toContain('已复用缓存结果');
  });

  it('stays absent when the run view alone reports fromCache', () => {
    const html = render({
      runtimes: {
        n1: {
          state: 'succeeded',
          attempt: 1,
          awaitingApproval: false,
          branchCandidates: [],
          fromCache: true,
          cacheSourceRunId: 'run-source-7',
        },
      },
    });
    expect(html).not.toContain('data-cache-pill');
    expect(html).not.toContain('已复用缓存结果');
  });
});

describe('StepCard evolution footer narrow-width safety', () => {
  it('truncates the footer label instead of overflowing the 232px card', () => {
    const html = render({
      evolution: {
        n1: {
          latestAttempt: {
            id: 'sea:run-9:n1::1',
            nodeId: 'n1',
            runId: 'run-9',
            attempt: 1,
            status: 'failed',
            reasonMessage: '这是一段非常长的失败原因说明，用来验证窄卡片下不会把按钮挤出卡片右缘',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        },
      },
    });
    const group = classOf(html, 'data-evolution-badge-group="true"');
    expect(group).toContain('overflow-hidden');
    expect(group).toContain('min-w-0');
    expect(html).toContain('min-w-0 truncate');
  });
});

describe('StepCard field-gap warning entry (Issue #68 D5)', () => {
  it('shows a non-blocking amber warning strip naming the missing field', () => {
    const html = render(
      {},
      stepData({
        typeState: 'warning',
        inputPorts: [
          {
            slot: 'input',
            label: '输入',
            required: true,
            dataType: {
              media: 'json',
              cardinality: 'single',
              requiredFields: { 'videos[].link': 'string' },
            },
          },
        ],
      }),
    );
    expect(html).toContain('data-field-gap-warning="true"');
    expect(html).toContain('字段缺口：下游需要「videos[].link」，上游未声明输出 · 点击定位');
    expect(html).toContain('bg-warning-soft');
    expect(html).toContain('text-warning-ink');
  });

  it('omits the warning strip when the node type state is valid', () => {
    const html = render();
    expect(html).not.toContain('data-field-gap-warning');
  });
});

describe('StepCard — Issue #147 applied/pending source isolation', () => {
  const humanOrigins = ['step_fix', 'step_edit', 'manual_edit', 'observed_unattributed'] as const;

  for (const origin of humanOrigins) {
    it(`never shows ⚠ 待确认优化 for a ${origin} pending proposal`, () => {
      const html = render({
        evolution: {
          n1: { pending: { ...proposal, origin } } as unknown as SkillEvolutionNodeState,
        },
      });
      expect(html).not.toContain('data-evolution-badge="pending"');
      expect(html).not.toContain('⚠ 待确认优化');
    });

    it(`never shows ✨ 已自动优化 for an applied state whose active version is ${origin}`, () => {
      const html = render({
        evolution: {
          n1: {
            applied: appliedState.applied,
            activeVersion: { id: 'v-active', origin, status: 'active' },
          } as unknown as SkillEvolutionNodeState,
        },
      });
      expect(html).not.toContain('data-evolution-badge="applied"');
      expect(html).not.toContain('✨ 已自动优化');
    });
  }

  it('fails closed (no ✨ 已自动优化) when the applied state carries no origin', () => {
    const html = render({
      evolution: {
        n1: { applied: { ...appliedState.applied!, origin: undefined } } as unknown as SkillEvolutionNodeState,
      },
    });
    expect(html).not.toContain('data-evolution-badge="applied"');
    expect(html).not.toContain('✨ 已自动优化');
  });

  for (const origin of ['step_fix', 'step_edit', 'manual_edit', 'observed_unattributed'] as const) {
    it(`fails closed (no ✨ 已自动优化) when applied.origin is ${origin}`, () => {
      const html = render({
        evolution: {
          n1: { applied: { ...appliedState.applied!, origin } } as unknown as SkillEvolutionNodeState,
        },
      });
      expect(html).not.toContain('data-evolution-badge="applied"');
      expect(html).not.toContain('✨ 已自动优化');
    });
  }

  it('shows ✨ 已自动优化 only when applied.origin is auto_evolution', () => {
    const html = render({ evolution: { n1: { ...appliedState, unreadCount: 1 } } });
    expect(html).toContain('data-evolution-badge="applied"');
    expect(html).toContain('✨ 已自动优化');
  });

  it('fails closed when activeVersion is auto but applied.origin is a human origin', () => {
    const html = render({
      evolution: {
        n1: {
          applied: { ...appliedState.applied!, origin: 'step_edit' },
          activeVersion: { id: 'v-auto', origin: 'auto_evolution', status: 'active' },
        } as unknown as SkillEvolutionNodeState,
      },
    });
    expect(html).not.toContain('data-evolution-badge="applied"');
    expect(html).not.toContain('✨ 已自动优化');
  });

  it('still shows the auto pending badge', () => {
    const html = render({ evolution: { n1: { pending: proposal } } });
    expect(html).toContain('data-evolution-badge="pending"');
  });
});
