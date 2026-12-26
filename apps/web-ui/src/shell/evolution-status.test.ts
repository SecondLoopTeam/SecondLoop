import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type {
  SkillEvolutionNodeState,
  SkillEvolutionProposalView,
  SkillEvolutionRecordView,
} from '@secondloop/core';
import {
  EVOLUTION_STATUS_LABEL,
  evolutionRecordStatus,
  evolutionRecordSummary,
  evolutionRecordUnread,
} from '../lib/evolution-status.js';

function proposal(over: Partial<SkillEvolutionProposalView> = {}): SkillEvolutionRecordView {
  return {
    kind: 'proposal',
    id: 'r1',
    workspaceId: 'ws',
    graphId: 'g1',
    nodeId: 'n1',
    baseRevision: 1,
    preChangeRevision: 1,
    previousVariant: { skillMarkdown: '', scripts: {} },
    proposedVariant: { skillMarkdown: '', scripts: {} },
    skillPackageDiff: {
      skillMarkdownChanged: false,
      scripts: { added: [], updated: [], removed: [] },
    },
    summary: '优化了步骤',
    status: 'applied',
    origin: 'auto_evolution',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function attempt(
  status: 'running' | 'failed' | 'applied' | 'pending' | 'skipped',
  over: Partial<Extract<SkillEvolutionRecordView, { kind: 'attempt' }>> = {},
): SkillEvolutionRecordView {
  return {
    kind: 'attempt',
    id: 'sea:run-1:n1::1',
    nodeId: 'n1',
    runId: 'run-1',
    attempt: 1,
    status,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

describe('evolution status wording (P2 ①)', () => {
  it('covers every display status, including the interrupted lease', () => {
    expect(EVOLUTION_STATUS_LABEL).toEqual({
      running: '优化中',
      interrupted: '上次优化已中断',
      applied: '已自动优化',
      pending: '待确认',
      failed: '优化失败',
      rolled_back: '已回退',
      rejected: '已忽略',
      superseded: '已过期',
    });
  });

  it('maps proposal statuses and the merged attempt rows', () => {
    expect(evolutionRecordStatus(proposal({ status: 'applied' }))).toBe('applied');
    expect(evolutionRecordStatus(proposal({ status: 'pending' }))).toBe('pending');
    expect(evolutionRecordStatus(proposal({ status: 'rolled_back' }))).toBe('rolled_back');
    expect(evolutionRecordStatus(proposal({ status: 'rejected' }))).toBe('rejected');
    expect(evolutionRecordStatus(proposal({ status: 'superseded' }))).toBe('superseded');
    expect(evolutionRecordStatus(attempt('running'))).toBe('running');
    expect(evolutionRecordStatus(attempt('failed'))).toBe('failed');
    expect(
      evolutionRecordStatus(attempt('failed', { reasonCode: 'interrupted' })),
    ).toBe('interrupted');
    // A skipped attempt never reaches the list; it reads as history if it ever does.
    expect(evolutionRecordStatus(attempt('skipped'))).toBe('superseded');
  });

  it('shows an interrupted attempt as interrupted, not as running', () => {
    const record = attempt('running');
    const interrupted: SkillEvolutionNodeState = {
      running: {
        attemptId: record.id,
        startedAt: '2026-01-01T00:00:00.000Z',
        lastInterrupted: {
          acquiredAt: '2026-01-01T00:00:00.000Z',
          expiredAt: '2026-01-01T00:10:00.000Z',
        },
      },
    };
    expect(evolutionRecordStatus(record, interrupted)).toBe('interrupted');
    expect(
      evolutionRecordStatus(record, {
        running: { attemptId: 'sea:other', startedAt: '2026-01-01T00:00:00.000Z' },
      }),
    ).toBe('running');
  });

  it('counts only unread applied/pending proposals and unread failed attempts', () => {
    expect(evolutionRecordUnread(proposal({ status: 'applied' }))).toBe(true);
    expect(evolutionRecordUnread(proposal({ status: 'pending' }))).toBe(true);
    expect(evolutionRecordUnread(proposal({ status: 'rejected' }))).toBe(false);
    expect(evolutionRecordUnread(proposal({ status: 'superseded' }))).toBe(false);
    expect(evolutionRecordUnread(proposal({ status: 'rolled_back' }))).toBe(false);
    expect(evolutionRecordUnread(attempt('failed'))).toBe(true);
    expect(evolutionRecordUnread(attempt('running'))).toBe(false);
    expect(
      evolutionRecordUnread(attempt('failed', { acknowledgedAt: '2026-01-02T00:00:00.000Z' })),
    ).toBe(false);
  });

  it('prefers the plain-language failure reason for failed attempts', () => {
    expect(
      evolutionRecordSummary(
        attempt('failed', { reasonMessage: '连续自动修复未解决，请人工介入检查' }),
      ),
    ).toBe('连续自动修复未解决，请人工介入检查');
    expect(evolutionRecordSummary(attempt('running'))).toBe('正在后台优化技能…');
    expect(evolutionRecordSummary(proposal({ status: 'applied', summary: '沉淀脚本' }))).toBe(
      '沉淀脚本',
    );
  });

  it('keeps the card wording in StepCard aligned with the shared constants', () => {
    const stepCard = readFileSync(
      new URL('../../../../packages/ui-canvas/src/StepCard.tsx', import.meta.url),
      'utf8',
    );
    expect(stepCard).toContain('✨ 已自动优化');
    expect(stepCard).toContain('⚠ 待确认优化');
    expect(stepCard).toContain('正在后台优化技能…');
    expect(stepCard).toContain('优化失败');
    expect(stepCard).toContain('上次优化已中断');
    expect(stepCard).not.toContain('已复用缓存结果（未重跑）');
  });
});