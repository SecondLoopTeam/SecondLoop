import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  ModelPreflightAffectedStep,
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


const affectedLlm: ModelPreflightAffectedStep = {
  stepId: 'step-research',
  stepLabel: '抓取网页与视觉分析',
  slot: 'llm',
  modelId: 'dead-llm',
  modelKey: 'claude-3-5-sonnet',
  displayName: 'Claude 3.5 Sonnet',
  status: 'missing',
  reason: '步骤「抓取网页与视觉分析」绑定的语言模型「Claude 3.5 Sonnet」不存在或已被删除，请重新选择可用模型',
  alternatives: [
    {
      modelId: 'alt-sonnet',
      modelKey: 'claude-sonnet-4-5',
      displayName: 'Claude Sonnet 4.5',
      providerId: 'p-anthropic',
      providerName: 'Anthropic 官方',
      protocol: 'anthropic',
      kind: 'llm',
    },
    {
      modelId: 'alt-gpt',
      modelKey: 'gpt-4o',
      displayName: 'GPT-4o',
      providerId: 'p-openai',
      providerName: 'OpenAI 官方',
      protocol: 'openai',
      kind: 'llm',
    },
  ],
};

const affectedImage: ModelPreflightAffectedStep = {
  stepId: 'step-cover',
  stepLabel: '生成封面配图',
  slot: 'image',
  modelId: 'dead-image',
  modelKey: 'flux-pro',
  displayName: 'Flux Pro',
  status: 'provider_disabled',
  reason: '步骤「生成封面配图」绑定的生图模型「Flux Pro」所在的渠道已停用',
  alternatives: [
    {
      modelId: 'alt-image',
      modelKey: 'gpt-image-1',
      displayName: 'GPT-Image-1',
      providerId: 'p-openai',
      providerName: 'OpenAI 官方',
      protocol: 'openai',
      kind: 'image',
    },
  ],
};

function modelReport(): PreflightReport {
  return {
    blocks: [
      item(
        'block:model:preflight:llm',
        'block',
        'model',
        '步骤模型不可用',
        '步骤「抓取网页与视觉分析」的语言模型：…',
      ),
      item(
        'block:model:preflight:image',
        'block',
        'model',
        '步骤模型不可用',
        '步骤「生成封面配图」的生图模型：…',
      ),
    ].map((block, index) => ({
      ...block,
      affectedSteps: index === 0 ? [affectedLlm] : [affectedImage],
      alternatives: index === 0 ? affectedLlm.alternatives : affectedImage.alternatives,
      action: { kind: 'open-models' as const },
    })),
    suggestions: [],
    blockedEdgeIds: [],
  };
}

describe('RunPreflightDialog model replacement (Issue #64 S3A)', () => {
  it('renders affected steps, original models, Chinese reasons and only same-kind alternatives', () => {
    const markup = renderToStaticMarkup(
      <RunPreflightDialog
        report={modelReport()}
        onAction={noop}
        onRunAnyway={noop}
        onClose={noop}
        onConfirmModelReplacements={noop}
      />,
    );

    expect(markup).toContain('请为以下受影响步骤替换可用模型');
    expect(markup).toContain('抓取网页与视觉分析');
    expect(markup).toContain('语言模型');
    expect(markup).toContain('Claude 3.5 Sonnet');
    expect(markup).toContain('已被删除');
    expect(markup).toContain('生成封面配图');
    expect(markup).toContain('生图模型');
    expect(markup).toContain('Flux Pro');
    expect(markup).toContain('渠道已停用');
    // Every option comes from the affected step's alternatives; no invented model.
    expect(markup).toContain('Claude Sonnet 4.5 · Anthropic 官方');
    expect(markup).toContain('GPT-4o · OpenAI 官方');
    expect(markup).toContain('GPT-Image-1 · OpenAI 官方');
    expect(markup).not.toContain('DeepSeek-V3');
    // Only the alternatives of each slot kind (no image alternative inside the llm select).
    expect(markup).toContain('aria-label="选择可用语言模型"');
    expect(markup).toContain('aria-label="选择可用生图模型"');
    // The numbered marker uses the high-contrast solid accent + white pairing.
    expect(markup).toContain('data-model-replace-index="1"');
    expect(markup).toContain('bg-accent-solid');
    expect(markup).toContain('text-white');
  });

  it('leaves the save-as-default checkbox unchecked by default and offers replace-and-run', () => {
    const markup = renderToStaticMarkup(
      <RunPreflightDialog
        report={modelReport()}
        onAction={noop}
        onRunAnyway={noop}
        onClose={noop}
        onConfirmModelReplacements={noop}
      />,
    );
    const checkbox = /<input[^>]*type="checkbox"[^>]*>/u.exec(markup)?.[0] ?? '';
    expect(checkbox).not.toBe('');
    expect(checkbox).not.toContain('checked');
    expect(markup).toContain('同时保存为本工作流的默认模型');
    expect(markup).toContain('勾选后将同步更新对应步骤的模型配置，下次运行不再提示');
    expect(markup).toContain('替换并开始运行');
    expect(markup).toContain('取消');
    expect(markup).toContain('前往设置中心管理模型');
    expect(markup).not.toContain('我知道了，先去处理');
  });

  it('hides 前往设置中心管理模型 when there is no action callback', () => {
    const markup = renderToStaticMarkup(
      <RunPreflightDialog
        report={modelReport()}
        onRunAnyway={noop}
        onClose={noop}
        onConfirmModelReplacements={noop}
      />,
    );
    expect(markup).toContain('替换并开始运行');
    expect(markup).not.toContain('前往设置中心管理模型');
  });

  it('shows a server rejection inside the dialog instead of staying silent', () => {
    const markup = renderToStaticMarkup(
      <RunPreflightDialog
        report={modelReport()}
        error="替代模型刚被停用，请重新选择"
        onAction={noop}
        onRunAnyway={noop}
        onClose={noop}
        onConfirmModelReplacements={noop}
      />,
    );
    expect(markup).toContain('data-preflight-error="true"');
    expect(markup).toContain('替代模型刚被停用，请重新选择');
  });

  it('renders the vision suggestion gently and keeps run-anyway available', () => {
    const markup = renderToStaticMarkup(
      <RunPreflightDialog
        report={{
          blocks: [],
          suggestions: [
            item(
              'suggest:model:vision:step-browser',
              'suggest',
              'model',
              '模型可能不支持看图',
              '步骤「看页面」需要查看图片，当前语言模型「DeepSeek V3」未确认支持多模态看图，可能影响执行效果',
            ),
          ],
          blockedEdgeIds: [],
        }}
        onAction={noop}
        onRunAnyway={noop}
        onClose={noop}
        onConfirmModelReplacements={noop}
      />,
    );
    expect(markup).toContain('建议检查（不阻断）');
    expect(markup).toContain('模型可能不支持看图');
    expect(markup).not.toContain('必须解决（阻断运行）');
    expect(markup).toContain('忽略提醒，仍然运行');
  });
});
