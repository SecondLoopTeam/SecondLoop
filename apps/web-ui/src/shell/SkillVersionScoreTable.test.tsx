// @vitest-environment happy-dom
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SkillVersionView } from '@secondloop/core';
import {
  SkillVersionScoreTable,
  extractVersionScoreMetrics,
  formatFailureDistribution,
} from './SkillVersionScoreTable.js';
import type { SkillVersionScoreMetrics } from './SkillVersionScoreTable.js';

const healthyBaseline: SkillVersionScoreMetrics = {
  versionId: 'base',
  sampleCount: 12,
  successCount: 11,
  successRate: 11 / 12,
  avgDurationMs: 2800,
  avgPromptTokens: 18_000,
  avgCompletionTokens: 3400,
  avgModelCalls: 4.2,
  failureCounts: { timeout: 1 },
};

const healthyCandidate: SkillVersionScoreMetrics = {
  versionId: 'cand',
  sampleCount: 3,
  successCount: 3,
  successRate: 1,
  avgDurationMs: 2100,
  avgPromptTokens: 15_000,
  avgCompletionTokens: 3200,
  avgModelCalls: 3,
  failureCounts: {},
};

const degradedCandidate: SkillVersionScoreMetrics = {
  versionId: 'cand',
  sampleCount: 3,
  successCount: 2,
  successRate: 0.667,
  avgDurationMs: 4900,
  avgPromptTokens: 21_000,
  avgCompletionTokens: 3500,
  avgModelCalls: 5,
  failureCounts: { timeout: 2, validation: 1 },
};

describe('SkillVersionScoreTable', () => {
  it('renders all six metrics and highlights improvements in success ink', () => {
    const html = renderToStaticMarkup(
      <SkillVersionScoreTable
        baseline={{
          ...healthyBaseline,
          successRate: 0.917,
          avgDurationMs: 2800,
          avgTokens: 21_400,
          avgModelCalls: 4.2,
        }}
        candidate={{
          ...healthyCandidate,
          successRate: 1,
          avgDurationMs: 2100,
          avgTokens: 18_200,
          avgModelCalls: 3,
        }}
        baselineLabel="v1.4"
        candidateLabel="v1.5"
      />,
    );
    expect(html).toContain('data-skill-version-score-table="true"');
    expect(html).toContain('data-score-state="normal"');
    expect(html).toContain('基线 v1.4');
    expect(html).toContain('候选 v1.5');
    expect(html).toContain('可晋升');
    const metrics = ['samples', 'successRate', 'duration', 'tokens', 'modelCalls', 'failures'];
    for (const metric of metrics) expect(html).toContain(`data-score-metric="${metric}"`);
    expect(html).toContain('+8.3%');
    expect(html).toContain('-0.7s');
    expect(html).toContain('-15.0%');
    expect(html).toContain('-1.2 次');
    expect(html).toContain('data-score-delta="improve"');
    expect(html).toContain('text-success-ink');
    expect(html).not.toContain('data-score-degraded-alert');
  });

  it('renders the insufficient empty state with current sample count below 3', () => {
    const html = renderToStaticMarkup(
      <SkillVersionScoreTable
        baseline={healthyBaseline}
        candidate={{ ...healthyCandidate, sampleCount: 1 }}
        baselineLabel="v1.4"
        candidateLabel="v1.6"
      />,
    );
    expect(html).toContain('data-score-state="insufficient"');
    expect(html).toContain('data-score-insufficient="true"');
    expect(html).toContain('样本不足（需 ≥3 次有效运行才评估）');
    expect(html).toContain('当前已完成 1/3 次有效运行');
    expect(html).not.toContain('data-score-degraded-alert');
  });

  it('renders the degraded alarm bar with red deltas and failure attribution', () => {
    const html = renderToStaticMarkup(
      <SkillVersionScoreTable
        baseline={{ ...healthyBaseline, successRate: 0.96, avgDurationMs: 2100, avgTokens: 21_400, avgModelCalls: 4.2 }}
        candidate={{ ...degradedCandidate, avgTokens: 24_500, avgModelCalls: 5 }}
        baselineLabel="v1.4"
        candidateLabel="v1.6"
      />,
    );
    expect(html).toContain('data-score-state="degraded"');
    expect(html).toContain('data-score-degraded-alert="true"');
    expect(html).toContain('检测到候选版 v1.6 明显退化，不建议晋升');
    expect(html).toContain('bg-danger-soft');
    expect(html).toContain('text-danger-ink');
    expect(html).toContain('-29.3%');
    expect(html).toContain('+2.8s');
    expect(html).toContain('超时 2 / 断言失败 1');
    expect(html).toContain('data-score-delta="regress"');
  });

  it('extracts stats embedded on a version list row', () => {
    const version = {
      id: 'skv-1',
      workspaceId: 'ws',
      graphId: 'g1',
      nodeId: 'n1',
      contentHash: 'abc',
      status: 'active',
      createdAt: '2026-01-01T00:00:00.000Z',
      stats: {
        sampleCount: 4,
        successCount: 3,
        avgPromptTokens: 1000,
        avgCompletionTokens: 500,
        failureCounts: { timeout: 1 },
      },
    } as unknown as SkillVersionView;
    expect(extractVersionScoreMetrics(version)).toEqual({
      versionId: 'skv-1',
      sampleCount: 4,
      successCount: 3,
      successRate: 0.75,
      avgPromptTokens: 1000,
      avgCompletionTokens: 500,
      avgTokens: 1500,
      failureCounts: { timeout: 1 },
    });
    expect(extractVersionScoreMetrics({ ...version, stats: undefined } as unknown as SkillVersionView)).toBeUndefined();
  });

  it('formats failure attribution without an explicit failure map', () => {
    expect(formatFailureDistribution({ sampleCount: 5, successCount: 3 })).toBe('失败 2 次');
    expect(formatFailureDistribution({ sampleCount: 5, successCount: 5 })).toBe('无失败');
  });
});
