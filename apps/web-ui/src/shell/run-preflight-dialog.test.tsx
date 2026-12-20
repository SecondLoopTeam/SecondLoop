import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  PreflightAction,
  PreflightCategory,
  PreflightItem,
  PreflightReport,
  PreflightSeverity,
} from '@secondloop/core';
import { RunPreflightDialog } from './RunPreflightDialog.js';

const noop = (): void => undefined;

function item(
  id: string,
  severity: PreflightSeverity,
  category: PreflightCategory,
  title: string,
  message: string,
  action?: PreflightAction,
): PreflightItem {
  return { id, severity, category, title, message, ...(action === undefined ? {} : { action }) };
}

function render(report: PreflightReport, starting = false): string {
  return renderToStaticMarkup(
    <RunPreflightDialog
      report={report}
      onAction={noop}
      onRunAnyway={noop}
      onClose={noop}
      starting={starting}
    />,
  );
}

const mixedReport: PreflightReport = {
  blocks: [
    item(
      'block:type:1',
      'block',
      'type',
      '连线内容格式不匹配',
      '『封面图』与『文案润色』内容格式不匹配',
      { kind: 'focus', edgeIds: ['edge-1'] },
    ),
    item(
      'block:model:image',
      'block',
      'model',
      '生图渠道未配置',
      '『生成封面图』需要生图模型，当前尚未配置',
      { kind: 'open-models', role: 'image' },
    ),
  ],
  suggestions: [
    item(
      'suggest:browser:1',
      'suggest',
      'browser',
      '网站会话需重新登录',
      '『小红书发布草稿』绑定的网站会话尚未登录，仍可直接运行，遇到登录页时会提示你人工登录',
      { kind: 'open-accounts', profileKey: 'xhs' },
    ),
    item(
      'suggest:skill:1',
      'suggest',
      'skill',
      '技能需要重新检查',
      '可用技能刚刚刷新，建议再检查一次',
      { kind: 'retry-skills' },
    ),
  ],
  blockedEdgeIds: ['edge-1'],
};

describe('RunPreflightDialog', () => {
  it('groups blocking items and reminders, and offers only the fix-first footer when blocked', () => {
    const markup = render(mixedReport);

    expect(markup).toContain('role="alertdialog"');
    expect(markup).toContain('aria-modal="true"');
    expect(markup).toContain('aria-labelledby="run-preflight-title"');
    expect(markup).toContain('运行前检查');
    expect(markup).toContain('发现 2 项阻断问题、2 项提醒，修复后即可顺畅运行');
    expect(markup).toContain('必须解决（阻断运行）');
    expect(markup).toContain('建议检查（不阻断）');

    for (const text of [
      '连线内容格式不匹配',
      '『封面图』与『文案润色』内容格式不匹配',
      '生图渠道未配置',
      '『生成封面图』需要生图模型，当前尚未配置',
      '网站会话需重新登录',
      '『小红书发布草稿』绑定的网站会话尚未登录，仍可直接运行，遇到登录页时会提示你人工登录',
      '技能需要重新检查',
      '可用技能刚刚刷新，建议再检查一次',
      '画布定位',
      '去配模型',
      '去登录',
      '重新检查',
    ]) {
      expect(markup).toContain(text);
    }

    expect(markup).toContain('我知道了，先去处理');
    expect(markup).not.toContain('忽略提醒，仍然运行');
    expect(markup).not.toContain('取消');
  });

  it('offers run-anyway and cancel when there are only reminders', () => {
    const report: PreflightReport = {
      blocks: [],
      suggestions: [
        item(
          'suggest:fields:1',
          'suggest',
          'fields',
          '产物规格建议检查',
          '『封面图』的尺寸规格可能影响排版效果',
          { kind: 'focus', nodeId: 'node-1', edgeIds: [] },
        ),
      ],
      blockedEdgeIds: [],
    };

    const markup = render(report);

    expect(markup).toContain('发现 1 项提醒');
    expect(markup).toContain('建议检查（不阻断）');
    expect(markup).not.toContain('必须解决（阻断运行）');
    expect(markup).toContain('忽略提醒，仍然运行');
    expect(markup).toContain('取消');
    expect(markup).not.toContain('我知道了，先去处理');

    const starting = render(report, true);
    expect(starting).toContain('启动中…');
    expect(starting).toContain('disabled');
    expect(starting).not.toContain('忽略提醒，仍然运行');
  });

  it('renders nothing for an empty report', () => {
    const markup = render({ blocks: [], suggestions: [], blockedEdgeIds: [] });
    expect(markup).toBe('');
  });

  it('keeps visible copy free of English engineering words and the retired phrase', () => {
    const markup = render(mixedReport);
    const visible = markup.replace(/<[^>]*>/gu, ' ');
    const retired = '\u6539\u56fe';

    expect(visible).not.toContain(retired);
    expect(visible).not.toMatch(/[A-Za-z]/u);
    for (const internal of ['block:', 'open-models', 'open-accounts', 'retry-skills', 'focus']) {
      expect(visible).not.toContain(internal);
    }
  });
});

describe('browser account reminder is never a hard block', () => {
  it('lets the operator ignore the unlogged site reminder and still run', () => {
    const report: PreflightReport = {
      blocks: [],
      suggestions: [
        item(
          'suggest:browser:1',
          'suggest',
          'browser',
          '网站会话需重新登录',
          '步骤「网页调研」绑定的网站会话尚未登录，仍可直接运行',
          { kind: 'open-accounts', profileKey: 'xhs' },
        ),
      ],
      blockedEdgeIds: [],
    };
    const markup = render(report);
    expect(markup).not.toContain('必须解决（阻断运行）');
    expect(markup).toContain('建议检查（不阻断）');
    expect(markup).toContain('忽略提醒，仍然运行');
    expect(markup).not.toContain('我知道了，先去处理');
  });
});

describe('RunPreflightDialog shared-settings fill (Issue #33)', () => {
  const sharedReport: PreflightReport = {
    blocks: [],
    suggestions: [
      item(
        'suggest:shared:param:target',
        'suggest',
        'fields',
        '共享参数待填写',
        '共享参数「target」还没有填写值，运行前建议补齐',
      ),
      item(
        'suggest:shared:asset:slot-logo',
        'suggest',
        'fields',
        '共享素材待上传',
        '待上传素材位「品牌 Logo」还没有选择文件，运行前建议补齐',
      ),
    ],
    blockedEdgeIds: [],
  };

  it('offers 前往补齐 alongside run-anyway when shared items are missing', () => {
    const markup = renderToStaticMarkup(
      <RunPreflightDialog
        report={sharedReport}
        onAction={noop}
        onRunAnyway={noop}
        onClose={noop}
        onGoFill={noop}
      />,
    );
    expect(markup).toContain('前往补齐');
    expect(markup).toContain('忽略提醒，仍然运行');
    expect(markup).toContain('共享参数待填写');
    expect(markup).toContain('共享素材待上传');
  });

  it('does not offer 前往补齐 for reminders that are not shared-settings items', () => {
    const other: PreflightReport = {
      blocks: [],
      suggestions: [
        item('suggest:fields:1', 'suggest', 'fields', '产物规格建议检查', 'x', {
          kind: 'focus',
          edgeIds: [],
        }),
      ],
      blockedEdgeIds: [],
    };
    const markup = renderToStaticMarkup(
      <RunPreflightDialog
        report={other}
        onAction={noop}
        onRunAnyway={noop}
        onClose={noop}
        onGoFill={noop}
      />,
    );
    expect(markup).not.toContain('前往补齐');
  });
});
