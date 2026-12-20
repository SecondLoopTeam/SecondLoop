import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { initBuildProgress } from '@secondloop/ui-canvas';
import type { BuildProgressState } from '@secondloop/ui-canvas';
import { BuildRecoveryCard, recoveryHeading } from './BuildRecoveryCard.js';

/**
 * The recovery card's copy and action set are what the scene3 UX flow asserts, so they are
 * pinned here: the soft-pause heading, the "展开 3 轮修复记录" affordance, and the three-tier
 * action group — with "继续尝试修复" present only for a soft pause.
 */

function pausedProgress(): BuildProgressState {
  return {
    ...initBuildProgress('g'),
    status: 'paused',
    pauseType: 'max_rounds',
    round: 3,
    roundLog: [
      { round: 1, reason: '第 1 轮冲突' },
      { round: 2, reason: '第 2 轮冲突' },
      { round: 3, reason: '第 3 轮冲突' },
    ],
  };
}

const noop = (): void => undefined;

describe('BuildRecoveryCard', () => {
  it('shows the soft-pause heading, all three rounds and the full action group', () => {
    const html = renderToStaticMarkup(
      React.createElement(BuildRecoveryCard, {
        status: 'paused',
        pauseType: 'max_rounds',
        instruction: '抓取指定抖音账号最近 20 条视频点赞数',
        failedMessage: null,
        progress: pausedProgress(),
        onContinue: noop,
        onRetry: noop,
        onRegenerate: noop,
        onAbandon: noop,
      }),
    );
    expect(recoveryHeading('paused', 'max_rounds', 3)).toContain('自动修复已暂停');
    expect(html).toContain('自动修复已暂停');
    expect(html).toContain('展开 3 轮修复记录');
    expect(html).toContain('微调需求（可选）');
    expect(html).toContain('可补充字段或格式要求，无需重新输入');
    expect(html).toContain('放弃草稿并返回空工作台');
    expect(html).toContain('按修改后需求重新生成');
    expect(html).toContain('原样重试');
    expect(html).toContain('继续尝试修复');
    // The editable request is prefilled, never blank.
    expect(html).toContain('抓取指定抖音账号最近 20 条视频点赞数');
  });

  it('omits "继续尝试修复" for a manual stop', () => {
    const html = renderToStaticMarkup(
      React.createElement(BuildRecoveryCard, {
        status: 'stopped',
        pauseType: null,
        instruction: '',
        failedMessage: null,
        progress: { ...initBuildProgress('g'), status: 'stopped' },
        onRetry: noop,
        onRegenerate: noop,
        onAbandon: noop,
      }),
    );
    expect(html).toContain('原样重试');
    expect(html).not.toContain('继续尝试修复');
  });
});
