import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { initBuildProgress } from '@secondloop/ui-canvas';
import type { BuildProgressState, BuildStage } from '@secondloop/ui-canvas';
import { BuildProgressDock } from './BuildProgressDock.js';

/**
 * The dock is where the human-readable repair reason lives, so it is the component that used
 * to leak the validator's English and internal ids. Its dark-theme reason box also has to be
 * the warm amber card from the S2 dark screen, not a grey box.
 */

const stages: BuildStage[] = [
  { key: 'ability', label: '已读取可用能力', status: 'done', meta: '6 个技能 · 2 个已连账号' },
  { key: 'drafting', label: 'AI 正在构思并起草工作流', status: 'done' },
  { key: 'validating', label: '结构校验与自动修复', status: 'active' },
  { key: 'finalizing', label: '确认定型并打开画布', status: 'pending' },
];

const progress: BuildProgressState = {
  ...initBuildProgress('g'),
  status: 'repairing',
  round: 2,
  stages,
  repairReason:
    'edge "e-build-table-9f2-no-such-out" binds slot "no-such-out", which step "build-table" does not declare as an output',
  draftGraph: {
    graphId: 'g',
    version: 0,
    blackboardSchemaVersion: 0,
    edges: [],
    nodes: [
      {
        id: 'build-table',
        nodeType: 'step',
        label: '汇总导出表格',
        kind: 'light',
        executionTier: 'fast',
        inputs: [],
        outputs: [],
        config: {},
      },
    ],
  },
};

describe('BuildProgressDock', () => {
  const html = renderToStaticMarkup(
    React.createElement(BuildProgressDock, {
      progress,
      elapsedMs: 19_000,
      collapsed: false,
      onToggleCollapse: () => undefined,
      onStop: () => undefined,
    }),
  );

  it('humanizes the repair reason and maps the step id to its label', () => {
    expect(html).toContain('汇总导出表格');
    expect(html).toContain('未声明的输出端口');
    expect(html).not.toContain('build-table');
    expect(html).not.toContain('e-build-table');
    expect(html).not.toContain('no-such-out');
    expect(html).not.toMatch(/binds slot/i);
  });

  it('uses the warm amber reason box tokens in both themes (no grey warning-soft box)', () => {
    expect(html).toContain('border-warning/30');
    expect(html).toContain('bg-warning/15');
    expect(html).toContain('text-warning-ink');
    expect(html).not.toContain('bg-warning-soft/40');
  });

  it('renders the S2 timeline labels and round number', () => {
    expect(html).toContain('AI 已完成首轮草案');
    expect(html).toContain('1 个步骤 · 0 条连线');
    expect(html).toContain('结构校验与自动修复 · 第 2 轮');
  });
});
