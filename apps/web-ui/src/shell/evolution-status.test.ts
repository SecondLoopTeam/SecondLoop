import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EVOLUTION_STATUS_LABEL,
  evolutionRecordStatus,
  evolutionRecordSummary,
} from '../lib/evolution-status.js';
import type { EvolutionRecord } from '../lib/evolution-status.js';

function record(over: Partial<EvolutionRecord>): EvolutionRecord {
  return {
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
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

describe('evolution status wording (P2 ①)', () => {
  it('covers all seven display statuses', () => {
    expect(EVOLUTION_STATUS_LABEL).toEqual({
      running: '优化中',
      applied: '已自动优化',
      pending: '待确认',
      failed: '优化失败',
      rolled_back: '已回退',
      rejected: '已忽略',
      superseded: '已过期',
    });
  });

  it('maps proposal statuses and attempt cues to display statuses', () => {
    expect(evolutionRecordStatus(record({ status: 'applied' }))).toBe('applied');
    expect(evolutionRecordStatus(record({ status: 'pending' }))).toBe('pending');
    expect(evolutionRecordStatus(record({ status: 'rolled_back' }))).toBe('rolled_back');
    expect(evolutionRecordStatus(record({ status: 'rejected' }))).toBe('rejected');
    expect(evolutionRecordStatus(record({ status: 'superseded' }))).toBe('superseded');
    expect(evolutionRecordStatus(record({ running: true }))).toBe('running');
    expect(evolutionRecordStatus(record({ attemptStatus: 'failed' }))).toBe('failed');
  });

  it('prefers the plain-language failure reason for failed records', () => {
    expect(
      evolutionRecordSummary(record({ attemptStatus: 'failed', reasonMessage: '连续自动修复未解决，请人工介入检查' })),
    ).toBe('连续自动修复未解决，请人工介入检查');
    expect(evolutionRecordSummary(record({ status: 'applied', summary: '沉淀脚本' }))).toBe(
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
    expect(stepCard).toContain('已复用缓存结果（未重跑）');
  });
});
