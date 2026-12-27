import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type {
  GraphIR,
  SkillEvolutionNodeState,
  SkillEvolutionProposalView,
  SkillEvolutionRecordView,
} from '@secondloop/core';
import {
  effectiveEvolutionNodes,
  EVOLUTION_STATUS_LABEL,
  SKILL_VERSION_ORIGIN_LABEL,
  SKILL_VERSION_ORIGIN_TONE,
  evolutionRecordStatus,
  evolutionRecordSummary,
  evolutionRecordUnread,
  formatSkillVersionLabel,
  skillVersionMatchesOriginFilter,
  skillVersionOriginGroup,
  stripHunkHeaders,
  stripSkillFrontmatter,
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

describe('Issue #147 version origin labels, tones and filter', () => {
  const ALL_ORIGINS = [
    'auto_evolution',
    'step_edit',
    'step_fix',
    'manual_edit',
    'observed_unattributed',
  ] as const;

  it('labels every origin and tones them with semantic tokens only (no hex)', () => {
    expect(SKILL_VERSION_ORIGIN_LABEL.step_edit).toBe('AI 修改');
    expect(SKILL_VERSION_ORIGIN_LABEL.step_fix).toBe('报错修复');
    expect(SKILL_VERSION_ORIGIN_LABEL.auto_evolution).toBe('自动优化');
    expect(SKILL_VERSION_ORIGIN_LABEL.manual_edit).toBe('手动编辑');
    expect(SKILL_VERSION_ORIGIN_LABEL.observed_unattributed).toBe('早期版本');
    for (const origin of ALL_ORIGINS) {
      expect(SKILL_VERSION_ORIGIN_LABEL[origin].length).toBeGreaterThan(0);
      expect(SKILL_VERSION_ORIGIN_TONE[origin]).not.toMatch(/#[0-9a-fA-F]{3,8}/u);
    }
    // AI-driven sources reuse the accent tint; manual/unattributed recede to the sunken surface.
    expect(SKILL_VERSION_ORIGIN_TONE.step_edit).toContain('bg-accent-soft');
    expect(SKILL_VERSION_ORIGIN_TONE.step_fix).toContain('bg-accent-soft');
    expect(SKILL_VERSION_ORIGIN_TONE.manual_edit).toContain('bg-surface-sunken');
    expect(SKILL_VERSION_ORIGIN_TONE.observed_unattributed).toContain('bg-surface-sunken');
  });

  it('groups every non-auto origin as human and filters accordingly', () => {
    expect(skillVersionOriginGroup('auto_evolution')).toBe('auto');
    for (const origin of ALL_ORIGINS.filter((value) => value !== 'auto_evolution')) {
      expect(skillVersionOriginGroup(origin)).toBe('human');
    }
    expect(skillVersionMatchesOriginFilter('auto_evolution', 'all')).toBe(true);
    expect(skillVersionMatchesOriginFilter('step_edit', 'all')).toBe(true);
    expect(skillVersionMatchesOriginFilter('auto_evolution', 'auto')).toBe(true);
    expect(skillVersionMatchesOriginFilter('step_edit', 'auto')).toBe(false);
    expect(skillVersionMatchesOriginFilter('step_fix', 'human')).toBe(true);
    expect(skillVersionMatchesOriginFilter('auto_evolution', 'human')).toBe(false);
  });
});

describe('Issue #153 clean rule diff helpers', () => {
  it('strips only the leading YAML frontmatter block', () => {
    expect(stripSkillFrontmatter('---\nname: x\n---\n正文\n---\n附录')).toBe('正文\n---\n附录');
    // CRLF, no trailing newline, BOM.
    expect(stripSkillFrontmatter('\uFEFF---\r\nname: x\r\n---\r\n正文')).toBe('正文');
    // No leading frontmatter → unchanged (a body --- is preserved).
    expect(stripSkillFrontmatter('正文\n---\n更多')).toBe('正文\n---\n更多');
  });

  it('P2-4: keeps body content after an empty frontmatter header and body --- separators', () => {
    // An empty header must close on its own --- line instead of swallowing body text.
    expect(stripSkillFrontmatter('---\n---\n正文\n---\n更多')).toBe('正文\n---\n更多');
    // Only frontmatter → empty body.
    expect(stripSkillFrontmatter('---\nname: x\n---')).toBe('');
    // Unclosed leading --- is not treated as frontmatter.
    expect(stripSkillFrontmatter('---\nname: x\n正文')).toBe('---\nname: x\n正文');
    // CRLF empty header.
    expect(stripSkillFrontmatter('---\r\n---\r\n正文')).toBe('正文');
  });

  it('P2-4: removes only standard unified-diff hunk headers, keeping prose @@ lines', () => {
    expect(stripHunkHeaders('@@ -1,2 +1,2 @@ fn()\nkeep')).toBe('keep');
    expect(stripHunkHeaders('@@ -1 +1 @@\nkeep')).toBe('keep');
    // Prose that merely contains @@ is preserved.
    expect(stripHunkHeaders('@@ 保留 @@\nkeep')).toBe('@@ 保留 @@\nkeep');
  });

  it('P2-5: labels versions by versionNumber or a neutral name, never v1 from baseSkillVersion', () => {
    expect(formatSkillVersionLabel({ id: 'skv-1', versionNumber: 4 })).toBe('第 4 版');
    expect(
      formatSkillVersionLabel({ id: 'skv-1', baseSkillVersion: '1', contentHash: 'abcdef' }),
    ).toBe('该版本');
  });
});

describe('Issue #153 UX bug 3: effectiveEvolutionNodes', () => {
  function graph(withVariant: boolean): GraphIR {
    return {
      graphId: 'g1',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 's1',
          nodeType: 'step',
          label: '商品摘要整理',
          kind: 'skill',
          executionTier: 'fast',
          skillRef: {
            skillId: 'digest',
            skillVersion: '1',
            ...(withVariant
              ? {
                  variant: {
                    baseSkillId: 'digest',
                    baseSkillVersion: '1',
                    variantId: 's1-v',
                    skillMarkdown: '# 规则',
                    scripts: {},
                  },
                }
              : {}),
          },
          inputs: [],
          outputs: [],
          config: {},
          budget: { maxTokens: 1 },
        },
      ],
      edges: [],
    } as unknown as GraphIR;
  }

  const applied: SkillEvolutionNodeState = {
    applied: {
      proposalId: 'prop-1',
      variantId: 's1-v',
      summary: '已自动优化',
      previousVariant: { skillMarkdown: '', scripts: {} },
      createdAt: '2026-01-01T00:00:00.000Z',
      origin: 'auto_evolution',
    },
  };

  it('strips applied when the step restored the public default (no custom variant)', () => {
    const result = effectiveEvolutionNodes({ s1: applied }, graph(false));
    expect(result['s1']?.applied).toBeUndefined();
  });

  it('strips applied when the live version is not auto_evolution', () => {
    const manualActive: SkillEvolutionNodeState = {
      ...applied,
      activeVersion: {
        id: 'skv-2',
        workspaceId: 'ws',
        graphId: 'g1',
        nodeId: 's1',
        contentHash: 'h',
        status: 'active',
        origin: 'manual_edit',
        createdAt: '2026-01-02T00:00:00.000Z',
      },
    };
    const result = effectiveEvolutionNodes({ s1: manualActive }, graph(true));
    expect(result['s1']?.applied).toBeUndefined();
  });

  it('keeps applied when a custom variant is live on an auto_evolution version', () => {
    const autoActive: SkillEvolutionNodeState = {
      ...applied,
      activeVersion: {
        id: 'skv-3',
        workspaceId: 'ws',
        graphId: 'g1',
        nodeId: 's1',
        contentHash: 'h',
        status: 'active',
        origin: 'auto_evolution',
        createdAt: '2026-01-03T00:00:00.000Z',
      },
    };
    const result = effectiveEvolutionNodes({ s1: autoActive }, graph(true));
    expect(result['s1']?.applied?.proposalId).toBe('prop-1');
  });
});
