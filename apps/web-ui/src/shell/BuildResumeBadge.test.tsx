import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BuildResumeBadge, resumeBadgeCompactLabel, resumeBadgeLabel } from './BuildResumeBadge.js';
import type { ActiveBuildJobSummary } from '../api.js';

/**
 * The 2B badge must name the real state, not a fixed "进行中/待恢复": a running job reads
 * 进行中, a paused/failed/stopped job reads 待恢复, and only a mix reads both. These are the
 * states the list endpoint returns (protocol #4).
 */

function job(status: ActiveBuildJobSummary['status'], creationId: string): ActiveBuildJobSummary {
  return { creationId, graphId: `g-${creationId}`, status, round: 1, updatedAt: 0, instruction: '需求' };
}

describe('resumeBadgeLabel', () => {
  it('renders nothing when there are no jobs', () => {
    expect(resumeBadgeLabel([])).toBeNull();
  });

  it('names a running job as 进行中', () => {
    expect(resumeBadgeLabel([job('running', 'a')])).toBe('后台建流 · 1 个任务进行中');
    expect(resumeBadgeLabel([job('drafting', 'a'), job('repairing', 'b')])).toBe(
      '后台建流 · 2 个任务进行中',
    );
  });

  it('names a paused/stopped/failed job as 待恢复', () => {
    expect(resumeBadgeLabel([job('paused_max_rounds', 'a')])).toBe('后台建流 · 1 个任务待恢复');
    expect(resumeBadgeLabel([job('stopped', 'a')])).toBe('后台建流 · 1 个任务待恢复');
    expect(resumeBadgeLabel([job('failed', 'a'), job('paused_duplicate', 'b')])).toBe(
      '后台建流 · 2 个任务待恢复',
    );
  });

  it('names a mix as 进行中/待恢复', () => {
    expect(resumeBadgeLabel([job('running', 'a'), job('paused_max_rounds', 'b')])).toBe(
      '后台建流 · 2 个任务进行中/待恢复',
    );
  });
});

describe('resumeBadgeCompactLabel', () => {
  it('is null for no jobs and 后台建流 (N) otherwise', () => {
    expect(resumeBadgeCompactLabel([])).toBeNull();
    expect(resumeBadgeCompactLabel([job('running', 'a')])).toBe('后台建流 (1)');
    expect(resumeBadgeCompactLabel([job('running', 'a'), job('paused_max_rounds', 'b')])).toBe(
      '后台建流 (2)',
    );
  });
});

describe('BuildResumeBadge', () => {
  it('renders the state-accurate label and the switch affordance', () => {
    const html = renderToStaticMarkup(
      React.createElement(BuildResumeBadge, {
        jobs: [job('paused_max_rounds', 'a')],
        onResume: () => undefined,
      }),
    );
    expect(html).toContain('后台建流 · 1 个任务待恢复');
    expect(html).toContain('data-build-resume-badge="true"');
  });

  it('keeps a compact 后台建流 (N) for narrow bars and the full sentence in the title', () => {
    const html = renderToStaticMarkup(
      React.createElement(BuildResumeBadge, {
        jobs: [job('running', 'a')],
        onResume: () => undefined,
      }),
    );
    // Compact label sits in the default (below-1440) span; full sentence lives in the >=1440 span.
    expect(html).toContain('后台建流 (1)');
    expect(html).toContain('后台建流 · 1 个任务进行中');
    expect(html).toContain('title="后台建流 · 1 个任务进行中（点击切回后台建流任务）"');
  });

  it('renders nothing for an empty list', () => {
    const html = renderToStaticMarkup(
      React.createElement(BuildResumeBadge, { jobs: [], onResume: () => undefined }),
    );
    expect(html).toBe('');
  });
});
