import type { ReactNode } from 'react';
import type { SkillSampleFailureCategory, SkillVersionView } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';

/**
 * Issue 110: baseline-vs-candidate score comparison for one skill version pair.
 *
 * Six rows cover samples, success rate, latency, token spend, model calls and failure
 * attribution. Every colour comes from `theme.css` semantic tokens so both themes stay legible
 * (the contrast gate scans this file for hardcoded hex).
 *
 * Data states:
 * - `insufficient`: the candidate has fewer than {@link SCORE_MIN_SAMPLES} valid runs;
 * - `degraded`: the candidate clearly regressed (success rate drop, latency spike or more failures);
 * - `normal`: delta cells highlight improvements in `text-success-ink` and regressions in `text-danger-ink`.
 */
export const SCORE_MIN_SAMPLES = 3;

/** Success-rate drop (absolute, 0..1) that marks a candidate as obviously degraded. */
export const SCORE_DEGRADED_SUCCESS_DROP = 0.05;
/** Latency inflation over the baseline that marks a candidate as obviously degraded. */
export const SCORE_DEGRADED_DURATION_RATIO = 1.5;

export interface SkillVersionScoreMetrics {
  versionId?: string;
  sampleCount: number;
  successCount?: number;
  /** 0..1 */
  successRate?: number;
  avgDurationMs?: number;
  avgPromptTokens?: number;
  avgCompletionTokens?: number;
  /** Pre-aggregated average tokens (prompt + completion); takes precedence when present. */
  avgTokens?: number;
  avgModelCalls?: number;
  failureCounts?: Readonly<Record<string, number>>;
  /** Optional preformatted failure attribution line. */
  failureAttribution?: string;
}

const FAILURE_CATEGORY_LABEL: Record<SkillSampleFailureCategory, string> = {
  upstream_noise: '上游噪声',
  tool_error: '工具错误',
  script_error: '脚本错误',
  timeout: '超时',
  stalled: '停滞',
  takeover: '人工接管',
  aborted: '中止',
  validation: '断言失败',
  budget: '预算超限',
  infra: '基础设施',
  other: '其他',
};

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Extract one score summary from a version whose list payload may carry an embedded `stats`
 * or `score` object (the server's `skill_version_stats` view). Returns `undefined` when the
 * version has no stats attached so the caller can fall back to another source.
 */
export function extractVersionScoreMetrics(
  version: SkillVersionView,
): SkillVersionScoreMetrics | undefined {
  const raw = version as SkillVersionView & {
    stats?: unknown;
    score?: unknown;
  };
  const candidate = raw.stats ?? raw.score;
  if (typeof candidate !== 'object' || candidate === null) return undefined;
  const stats = candidate as Record<string, unknown>;
  const sampleCount = finiteNumber(stats.sampleCount) ?? 0;
  const successCount = finiteNumber(stats.successCount);
  const successRate =
    finiteNumber(stats.successRate) ??
    (sampleCount > 0 && successCount !== undefined ? successCount / sampleCount : undefined);
  const failureCountsRaw = stats.failureCounts;
  let failureCounts: Record<string, number> | undefined;
  if (typeof failureCountsRaw === 'object' && failureCountsRaw !== null) {
    failureCounts = {};
    for (const [key, value] of Object.entries(failureCountsRaw)) {
      const count = finiteNumber(value);
      if (count !== undefined) failureCounts[key] = count;
    }
  }
  const avgPromptTokens = finiteNumber(stats.avgPromptTokens);
  const avgCompletionTokens = finiteNumber(stats.avgCompletionTokens);
  const avgTokens =
    finiteNumber(stats.avgTokens) ??
    (avgPromptTokens !== undefined || avgCompletionTokens !== undefined
      ? (avgPromptTokens ?? 0) + (avgCompletionTokens ?? 0)
      : undefined);
  return {
    versionId: version.id,
    sampleCount,
    ...(successCount === undefined ? {} : { successCount }),
    ...(successRate === undefined ? {} : { successRate }),
    ...(finiteNumber(stats.avgDurationMs) === undefined
      ? {}
      : { avgDurationMs: finiteNumber(stats.avgDurationMs) }),
    ...(avgPromptTokens === undefined ? {} : { avgPromptTokens }),
    ...(avgCompletionTokens === undefined ? {} : { avgCompletionTokens }),
    ...(avgTokens === undefined ? {} : { avgTokens }),
    ...(finiteNumber(stats.avgModelCalls) === undefined
      ? {}
      : { avgModelCalls: finiteNumber(stats.avgModelCalls) }),
    ...(failureCounts === undefined ? {} : { failureCounts }),
  };
}

function totalTokens(metrics: SkillVersionScoreMetrics): number | undefined {
  if (metrics.avgTokens !== undefined) return metrics.avgTokens;
  if (metrics.avgPromptTokens !== undefined || metrics.avgCompletionTokens !== undefined) {
    return (metrics.avgPromptTokens ?? 0) + (metrics.avgCompletionTokens ?? 0);
  }
  return undefined;
}

function totalFailures(metrics: SkillVersionScoreMetrics): number | undefined {
  if (metrics.sampleCount === 0 && metrics.failureCounts === undefined) return undefined;
  if (metrics.failureCounts !== undefined) {
    return Object.values(metrics.failureCounts).reduce((sum, count) => sum + count, 0);
  }
  if (metrics.sampleCount > 0 && metrics.successCount !== undefined) {
    return Math.max(0, metrics.sampleCount - metrics.successCount);
  }
  if (metrics.sampleCount > 0 && metrics.successRate !== undefined) {
    return Math.max(0, Math.round(metrics.sampleCount * (1 - metrics.successRate)));
  }
  return undefined;
}

function trimZero(value: number): string {
  return Number(value.toFixed(1)).toString();
}

export function formatScorePercent(rate: number | undefined): string {
  if (rate === undefined || !Number.isFinite(rate)) return '—';
  return `${trimZero(rate * 100)}%`;
}

export function formatScoreDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  return `${trimZero(ms / 1000)}s`;
}

export function formatScoreTokens(tokens: number | undefined): string {
  if (tokens === undefined || !Number.isFinite(tokens)) return '—';
  if (Math.abs(tokens) >= 1000) return `${trimZero(tokens / 1000)}k`;
  return `${Math.round(tokens)}`;
}

export function formatScoreModelCalls(calls: number | undefined): string {
  if (calls === undefined || !Number.isFinite(calls)) return '—';
  return `${trimZero(calls)} 次`;
}

/** Plain-language failure attribution, e.g. `超时 2 / 断言失败 1` or `无失败`. */
export function formatFailureDistribution(metrics: SkillVersionScoreMetrics): string {
  if (metrics.failureAttribution !== undefined && metrics.failureAttribution.trim() !== '') {
    return metrics.failureAttribution.trim();
  }
  if (metrics.failureCounts !== undefined) {
    const parts = Object.entries(metrics.failureCounts)
      .filter(([, count]) => count > 0)
      .sort((left, right) => right[1] - left[1])
      .map(([category, count]) => {
        const label =
          FAILURE_CATEGORY_LABEL[category as SkillSampleFailureCategory] ?? category;
        return `${label} ${String(count)}`;
      });
    return parts.length === 0 ? '无失败' : parts.join(' / ');
  }
  const failures = totalFailures(metrics);
  if (failures === undefined) return '—';
  return failures === 0 ? '无失败' : `失败 ${String(failures)} 次`;
}

/** Whether a candidate is obviously degraded against its baseline. */
export function isScoreDegraded(
  baseline: SkillVersionScoreMetrics,
  candidate: SkillVersionScoreMetrics,
): boolean {
  if (candidate.sampleCount < SCORE_MIN_SAMPLES) return false;
  if (baseline.sampleCount < SCORE_MIN_SAMPLES) return false;
  if (baseline.successRate !== undefined && candidate.successRate !== undefined) {
    if (candidate.successRate - baseline.successRate <= -SCORE_DEGRADED_SUCCESS_DROP + 1e-9) {
      return true;
    }
  }
  if (
    baseline.avgDurationMs !== undefined &&
    candidate.avgDurationMs !== undefined &&
    baseline.avgDurationMs > 0 &&
    candidate.avgDurationMs >= baseline.avgDurationMs * SCORE_DEGRADED_DURATION_RATIO
  ) {
    return true;
  }
  const baselineFailures = totalFailures(baseline);
  const candidateFailures = totalFailures(candidate);
  if (
    baselineFailures !== undefined &&
    candidateFailures !== undefined &&
    candidate.successRate === undefined &&
    candidateFailures > baselineFailures
  ) {
    return true;
  }
  return false;
}

type DeltaTone = 'improve' | 'regress' | 'neutral';

const DELTA_TONE_CLASS: Record<DeltaTone, string> = {
  improve: 'text-success-ink',
  regress: 'text-danger-ink',
  neutral: 'text-text-secondary',
};

function deltaToneClass(tone: DeltaTone): string {
  return DELTA_TONE_CLASS[tone];
}

function signedPercentPoints(delta: number): string {
  const points = Number((delta * 100).toFixed(1));
  if (points === 0) return '0%';
  return `${points > 0 ? '+' : ''}${String(points)}%`;
}

function signedSeconds(deltaMs: number): string {
  const seconds = Number((deltaMs / 1000).toFixed(1));
  if (seconds === 0) return '0s';
  return `${seconds > 0 ? '+' : ''}${String(seconds)}s`;
}

function signedNumber(delta: number, digits = 1): string {
  const rounded = Number(delta.toFixed(digits));
  if (rounded === 0) return '0';
  return `${rounded > 0 ? '+' : ''}${String(rounded)}`;
}

function SignedDelta(props: { tone: DeltaTone; children: string }) {
  return (
    <span
      data-score-delta={props.tone}
      className={`font-medium ${deltaToneClass(props.tone)}`}
    >
      {props.children}
    </span>
  );
}

function ScoreCell(props: { children: string; muted?: boolean }) {
  return (
    <td
      className={`px-2 py-1.5 font-mono-sm text-mono-sm ${
        props.muted === true ? 'text-text-secondary' : 'text-text-primary'
      }`}
    >
      {props.children}
    </td>
  );
}

export interface SkillVersionScoreTableProps {
  baseline: SkillVersionScoreMetrics;
  candidate: SkillVersionScoreMetrics;
  baselineLabel?: string;
  candidateLabel?: string;
  /** Minimum valid runs required before a candidate can be evaluated (default 3). */
  minSamples?: number;
  /** Override the automatic degradation verdict when the caller already knows it. */
  degraded?: boolean;
}

export function SkillVersionScoreTable(props: SkillVersionScoreTableProps) {
  const minSamples = props.minSamples ?? SCORE_MIN_SAMPLES;
  const { baseline, candidate } = props;
  const baselineLabel = props.baselineLabel?.trim() ?? '';
  const candidateLabel = props.candidateLabel?.trim() ?? '';
  const baselineHeading = baselineLabel === '' ? '基线' : `基线 ${baselineLabel}`;
  const candidateHeading = candidateLabel === '' ? '候选' : `候选 ${candidateLabel}`;

  const insufficient = candidate.sampleCount < minSamples;
  const degraded = insufficient
    ? false
    : (props.degraded ?? isScoreDegraded(baseline, candidate));
  const state = insufficient ? 'insufficient' : degraded ? 'degraded' : 'normal';

  const materialize = (value: string, tone: DeltaTone): ReactNode => (
    <SignedDelta tone={tone}>{value}</SignedDelta>
  );

  // --- deltas ---
  const successDelta =
    baseline.successRate !== undefined && candidate.successRate !== undefined
      ? candidate.successRate - baseline.successRate
      : undefined;
  const successDeltaTone: DeltaTone =
    successDelta === undefined || Math.abs(successDelta) < 1e-9
      ? 'neutral'
      : successDelta > 0
        ? 'improve'
        : 'regress';

  const durationDelta =
    baseline.avgDurationMs !== undefined && candidate.avgDurationMs !== undefined
      ? candidate.avgDurationMs - baseline.avgDurationMs
      : undefined;
  const durationDeltaTone: DeltaTone =
    durationDelta === undefined || Math.abs(durationDelta) < 1e-9
      ? 'neutral'
      : durationDelta < 0
        ? 'improve'
        : 'regress';

  const baselineTokens = totalTokens(baseline);
  const candidateTokens = totalTokens(candidate);
  let tokenDeltaText = '—';
  let tokenDeltaTone: DeltaTone = 'neutral';
  if (baselineTokens !== undefined && candidateTokens !== undefined && baselineTokens > 0) {
    const ratio = (candidateTokens - baselineTokens) / baselineTokens;
    tokenDeltaText = `${ratio > 0 ? '+' : ''}${(ratio * 100).toFixed(1)}%`;
    tokenDeltaTone =
      Math.abs(ratio) < 0.0005 ? 'neutral' : ratio < 0 ? 'improve' : 'regress';
  } else if (baselineTokens !== undefined && candidateTokens !== undefined) {
    const delta = candidateTokens - baselineTokens;
    tokenDeltaText = `${delta > 0 ? '+' : ''}${String(Math.round(delta))}`;
    tokenDeltaTone = delta === 0 ? 'neutral' : delta < 0 ? 'improve' : 'regress';
  }

  const callsDelta =
    baseline.avgModelCalls !== undefined && candidate.avgModelCalls !== undefined
      ? candidate.avgModelCalls - baseline.avgModelCalls
      : undefined;
  const callsDeltaTone: DeltaTone =
    callsDelta === undefined || Math.abs(callsDelta) < 1e-9
      ? 'neutral'
      : callsDelta < 0
        ? 'improve'
        : 'regress';

  const baselineFailures = totalFailures(baseline);
  const candidateFailures = totalFailures(candidate);
  let failureDeltaText = '—';
  let failureDeltaTone: DeltaTone = 'neutral';
  if (baselineFailures !== undefined && candidateFailures !== undefined) {
    if (candidateFailures < baselineFailures) {
      failureDeltaText = '改善';
      failureDeltaTone = 'improve';
    } else if (candidateFailures > baselineFailures) {
      failureDeltaText = '恶化';
      failureDeltaTone = 'regress';
    } else {
      failureDeltaText = '持平';
    }
  }

  return (
    <section
      data-skill-version-score-table="true"
      data-score-state={state}
      aria-label="基线 vs 候选成绩对比"
      className="overflow-hidden rounded-xl border border-border bg-surface-raised"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border bg-surface-sunken px-4 py-2">
        <span className="font-label-md text-label-md text-text-primary">基线 vs 候选成绩对比</span>
        {insufficient ? (
          <span
            data-score-status="insufficient"
            className="font-mono-sm text-mono-sm text-text-secondary"
          >
            待评估
          </span>
        ) : degraded ? (
          <span
            data-score-status="degraded"
            className="flex items-center gap-1 font-mono-sm text-mono-sm text-danger-ink"
          >
            <Icon name="error" size={14} />
            不建议晋升
          </span>
        ) : (
          <span
            data-score-status="normal"
            className="flex items-center gap-1 font-mono-sm text-mono-sm text-success-ink"
          >
            <Icon name="check_circle" size={14} />
            可晋升
          </span>
        )}
      </div>

      {degraded ? (
        <div
          data-score-degraded-alert="true"
          role="alert"
          className="flex items-center gap-1.5 bg-danger-soft px-2.5 py-1.5 font-body-sm text-body-sm font-medium text-danger-ink"
        >
          <Icon name="error" size={16} className="shrink-0" />
          <span className="break-words">
            检测到候选版{candidateLabel === '' ? '' : ` ${candidateLabel}`} 明显退化，不建议晋升
          </span>
        </div>
      ) : null}

      {insufficient ? (
        <div>
          <div className="grid grid-cols-4 border-b border-border bg-surface-sunken/60 px-2.5 py-1.5 font-label-sm text-label-sm text-text-secondary">
            <span>指标</span>
            <span>{baselineHeading}</span>
            <span>{candidateHeading}</span>
            <span className="text-right">差值 Δ</span>
          </div>
          <div
            data-score-insufficient="true"
            className="flex flex-col items-center justify-center gap-1.5 px-4 py-6 text-center"
          >
            <Icon name="fact_check" size={20} className="text-text-secondary" />
            <p className="font-body-sm text-body-sm text-text-secondary">
              样本不足（需 ≥{String(minSamples)} 次有效运行才评估）
            </p>
            <span className="font-mono-sm text-mono-sm text-text-secondary">
              当前已完成 {String(candidate.sampleCount)}/{String(minSamples)} 次有效运行
            </span>
          </div>
        </div>
      ) : (
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-border bg-surface-sunken/60 font-label-sm text-label-sm text-text-secondary">
              <th className="px-2.5 py-1.5 font-medium">指标</th>
              <th className="px-2 py-1.5 font-medium">{baselineHeading}</th>
              <th className="px-2 py-1.5 font-medium">{candidateHeading}</th>
              <th className="px-2.5 py-1.5 text-right font-medium">差值 Δ</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50 font-body-sm text-body-sm">
            <tr data-score-metric="samples" className="hover:bg-surface-sunken/40">
              <td className="px-2.5 py-1.5 text-text-secondary">样本数</td>
              <ScoreCell>{`${String(baseline.sampleCount)} 次`}</ScoreCell>
              <ScoreCell>{`${String(candidate.sampleCount)} 次`}</ScoreCell>
              <td className="px-2.5 py-1.5 text-right font-mono-sm text-mono-sm text-text-secondary">
                —
              </td>
            </tr>
            <tr data-score-metric="successRate" className="hover:bg-surface-sunken/40">
              <td className="px-2.5 py-1.5 text-text-secondary">成功率</td>
              <ScoreCell>{formatScorePercent(baseline.successRate)}</ScoreCell>
              <ScoreCell>{formatScorePercent(candidate.successRate)}</ScoreCell>
              <td className="px-2.5 py-1.5 text-right font-mono-sm text-mono-sm">
                {successDelta === undefined ? (
                  '—'
                ) : (
                  materialize(signedPercentPoints(successDelta), successDeltaTone)
                )}
              </td>
            </tr>
            <tr data-score-metric="duration" className="hover:bg-surface-sunken/40">
              <td className="px-2.5 py-1.5 text-text-secondary">平均耗时</td>
              <ScoreCell>{formatScoreDuration(baseline.avgDurationMs)}</ScoreCell>
              <ScoreCell>{formatScoreDuration(candidate.avgDurationMs)}</ScoreCell>
              <td className="px-2.5 py-1.5 text-right font-mono-sm text-mono-sm">
                {durationDelta === undefined ? (
                  '—'
                ) : (
                  materialize(signedSeconds(durationDelta), durationDeltaTone)
                )}
              </td>
            </tr>
            <tr data-score-metric="tokens" className="hover:bg-surface-sunken/40">
              <td className="px-2.5 py-1.5 text-text-secondary">Token 消耗</td>
              <ScoreCell>{formatScoreTokens(baselineTokens)}</ScoreCell>
              <ScoreCell>{formatScoreTokens(candidateTokens)}</ScoreCell>
              <td className="px-2.5 py-1.5 text-right font-mono-sm text-mono-sm">
                {tokenDeltaText === '—' ? (
                  '—'
                ) : (
                  materialize(tokenDeltaText, tokenDeltaTone)
                )}
              </td>
            </tr>
            <tr data-score-metric="modelCalls" className="hover:bg-surface-sunken/40">
              <td className="px-2.5 py-1.5 text-text-secondary">模型调用数</td>
              <ScoreCell>{formatScoreModelCalls(baseline.avgModelCalls)}</ScoreCell>
              <ScoreCell>{formatScoreModelCalls(candidate.avgModelCalls)}</ScoreCell>
              <td className="px-2.5 py-1.5 text-right font-mono-sm text-mono-sm">
                {callsDelta === undefined ? (
                  '—'
                ) : (
                  materialize(
                    `${signedNumber(callsDelta)} 次`,
                    callsDeltaTone,
                  )
                )}
              </td>
            </tr>
            <tr data-score-metric="failures" className="hover:bg-surface-sunken/40">
              <td className="px-2.5 py-1.5 text-text-secondary">失败归因分布</td>
              <ScoreCell muted>{formatFailureDistribution(baseline)}</ScoreCell>
              <ScoreCell>{formatFailureDistribution(candidate)}</ScoreCell>
              <td className="px-2.5 py-1.5 text-right font-mono-sm text-mono-sm">
                {failureDeltaText === '—' ? (
                  '—'
                ) : (
                  materialize(failureDeltaText, failureDeltaTone)
                )}
              </td>
            </tr>
          </tbody>
        </table>
      )}
    </section>
  );
}
