import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BuildStage } from '@secondloop/ui-canvas';
import { BuildStageTimeline } from './BuildStageTimeline.js';

/**
 * Markup-level locks for the three timeline looks the frozen screens specify:
 * - S1: drafting is the live blue step, its thinking stream nests inside step 2, pending is a
 *   hollow circle (not a collapsed 1px line);
 * - S2: step 2 is a green check "AI 已完成首轮草案 (N 个步骤 · M 条连线)", step 3 is the amber
 *   breathing dot "结构校验与自动修复 · 第 N 轮";
 * - S3: paused/stopped turns step 3 into an amber warning with "已达 N 轮上限".
 */

function stage(
  key: BuildStage['key'],
  label: string,
  status: BuildStage['status'],
  meta?: string,
): BuildStage {
  return { key, label, status, ...(meta === undefined ? {} : { meta }) };
}

const stages = (validatingStatus: BuildStage['status']): BuildStage[] => [
  stage('ability', '已读取可用能力', 'done', '6 个技能 · 2 个已连账号'),
  stage(
    'drafting',
    'AI 正在构思并起草工作流',
    validatingStatus === 'pending' ? 'active' : 'done',
  ),
  stage('validating', '结构校验与自动修复', validatingStatus),
  stage('finalizing', '确认定型并打开画布', 'pending'),
];

function sliceStage(html: string, key: string): string {
  const start = html.indexOf(`data-stage="${key}"`);
  const next = html.indexOf('data-stage="', start + 10);
  return html.slice(start, next < 0 ? undefined : next);
}

describe('BuildStageTimeline S1 (drafting card)', () => {
  const html = renderToStaticMarkup(
    React.createElement(BuildStageTimeline, {
      stages: stages('pending'),
      variant: 'card',
      status: 'running',
      round: 0,
      thinking: React.createElement('span', null, 'THINK_MARKER'),
    }),
  );

  it('nests the thinking stream inside step 2, before step 3', () => {
    const draftingIdx = html.indexOf('data-stage="drafting"');
    const thinkingIdx = html.indexOf('THINK_MARKER');
    const validatingIdx = html.indexOf('data-stage="validating"');
    expect(draftingIdx).toBeGreaterThan(-1);
    expect(thinkingIdx).toBeGreaterThan(draftingIdx);
    expect(thinkingIdx).toBeLessThan(validatingIdx);
  });

  it('renders pending steps as a hollow circle box, not a collapsed line', () => {
    const validating = sliceStage(html, 'validating');
    expect(validating).toContain('data-stage-visual="pending"');
    expect(validating).toContain('inline-block');
    expect(validating).toContain('rounded-full');
    expect(validating).toContain('border-border');
  });

  it('keeps the drafting step on the blue active visual', () => {
    const drafting = sliceStage(html, 'drafting');
    expect(drafting).toContain('data-stage-visual="active"');
    expect(drafting).toContain('AI 正在构思并起草工作流');
  });
});

describe('BuildStageTimeline S2 (repairing dock)', () => {
  const html = renderToStaticMarkup(
    React.createElement(BuildStageTimeline, {
      stages: stages('active'),
      variant: 'dock',
      status: 'repairing',
      round: 2,
      stepCount: 4,
      edgeCount: 3,
    }),
  );

  it('turns step 2 into the completed-draft check with counts', () => {
    const drafting = sliceStage(html, 'drafting');
    expect(drafting).toContain('data-stage-visual="done"');
    expect(drafting).toContain('AI 已完成首轮草案');
    expect(drafting).toContain('4 个步骤 · 3 条连线');
  });

  it('turns step 3 into the amber breathing dot with the round number', () => {
    const validating = sliceStage(html, 'validating');
    expect(validating).toContain('data-stage-visual="active-amber"');
    expect(validating).toContain('结构校验与自动修复 · 第 2 轮');
    expect(html).not.toContain('data-stage-visual="active"');
  });
});

describe('BuildStageTimeline S3 (recovery dock)', () => {
  it('shows step 3 as an amber warning with the 3-round limit', () => {
    const html = renderToStaticMarkup(
      React.createElement(BuildStageTimeline, {
        stages: stages('active'),
        variant: 'dock',
        status: 'paused',
        pauseType: 'max_rounds',
        round: 3,
        stepCount: 4,
        edgeCount: 3,
      }),
    );
    const validating = sliceStage(html, 'validating');
    expect(validating).toContain('data-stage-visual="warning"');
    expect(validating).toContain('结构校验与自动修复 · 已达 3 轮上限');
  });

  it('shows an amber warning for a stopped build too', () => {
    const html = renderToStaticMarkup(
      React.createElement(BuildStageTimeline, {
        stages: stages('active'),
        variant: 'dock',
        status: 'stopped',
        round: 2,
      }),
    );
    const validating = sliceStage(html, 'validating');
    expect(validating).toContain('data-stage-visual="warning"');
    expect(validating).toContain('已停止生成');
  });
});
