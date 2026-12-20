// @vitest-environment happy-dom
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { initBuildProgress } from '@secondloop/ui-canvas';
import type { BuildProgressState } from '@secondloop/ui-canvas';
import {
  BuildRecoveryCard,
  recoveryHeading,
  resolveRegenerateInstruction,
} from './BuildRecoveryCard.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const containers: HTMLElement[] = [];

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  await act(async () => {
    root.render(element);
  });
  return container;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  for (const container of containers.splice(0)) container.remove();
});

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

  it('humanizes the expanded round log without leaking raw English or ids', async () => {
    const progress: BuildProgressState = {
      ...initBuildProgress('g'),
      status: 'paused',
      pauseType: 'max_rounds',
      round: 3,
      draftGraph: {
        graphId: 'g',
        version: 0,
        blackboardSchemaVersion: 0,
        edges: [],
        nodes: [
          {
            id: 'scrape-douyin',
            nodeType: 'artifact',
            label: '抓取抖音账号',
            dataType: { media: 'text', cardinality: 'single' },
          },
          {
            id: 'scrape-report',
            nodeType: 'step',
            label: '生成抖音报告',
            kind: 'light',
            executionTier: 'fast',
            inputs: [],
            outputs: [],
            config: {},
          },
        ],
      },
      roundLog: [
        {
          round: 1,
          reason:
            'nodes scrape-douyin -> scrape-report form a cycle with no loop edge, so it could never terminate',
        },
      ],
    };
    const container = await mount(
      React.createElement(BuildRecoveryCard, {
        status: 'paused',
        pauseType: 'max_rounds',
        instruction: '原始需求',
        failedMessage: null,
        progress,
        onContinue: noop,
        onRetry: noop,
        onRegenerate: noop,
        onAbandon: noop,
      }),
    );
    const expand = Array.from(container.querySelectorAll('button')).find((button) =>
      (button.textContent ?? '').includes('展开'),
    );
    expect(expand).toBeDefined();
    await act(async () => {
      expand?.click();
    });
    const text = container.textContent ?? '';
    expect(text).toContain('第 1 轮');
    expect(text).toContain('未设置循环条件的回环');
    expect(text).toContain('抓取抖音账号');
    expect(text).not.toMatch(/form a cycle/i);
    expect(text).not.toContain('scrape-douyin');
  });

  it('rejects an empty edited request instead of overwriting the original', () => {
    expect(resolveRegenerateInstruction('')).toBeNull();
    expect(resolveRegenerateInstruction('   ')).toBeNull();
    expect(resolveRegenerateInstruction('  新需求  ')).toBe('新需求');
  });
});
