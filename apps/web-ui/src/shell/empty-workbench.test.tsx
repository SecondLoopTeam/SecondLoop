import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  ProviderSettingsView,
  SettingsResponse,
  SkillSummary,
  WorkflowTemplate,
} from '@secondloop/core';
import { EmptyWorkbench } from './EmptyWorkbench.js';
import type { EmptyWorkbenchProps } from './EmptyWorkbench.js';

const noop = (): void => undefined;

function providerView(): ProviderSettingsView {
  return {
    protocol: 'openai',
    baseUrl: 'https://example.com/v1',
    defaultModel: 'model',
    hasApiKey: true,
    source: 'ui',
    inheritAgent: false,
    advancedParams: {},
  };
}

function settings(ready: Partial<SettingsResponse['ready']> = {}): SettingsResponse {
  return {
    agent: providerView(),
    fastText: providerView(),
    image: providerView(),
    ready: { agent: true, fastText: true, image: true, ...ready },
  };
}

function skill(name: string): SkillSummary {
  return {
    uri: `skill://${name}`,
    name,
    description: '',
    role: 'business',
    allowedTools: [],
    executionTier: 'agentic',
    inputs: [],
    outputs: [],
    configSchema: [],
  };
}

const TEMPLATES: readonly WorkflowTemplate[] = [
  {
    id: 'sample-image-note',
    name: '小红书图文',
    description: '写一篇小红书笔记，再由封面技能生成 3:4 封面图。',
    skills: ['skill-creator', 'browser-agent'],
    stepCount: 2,
    artifactCount: 3,
    requirements: {
      roles: ['agent', 'fast_text', 'image'],
      browser: false,
      skills: ['skill-creator', 'browser-agent'],
    },
  },
  {
    id: 'sample-to-card',
    name: '简报转图文卡',
    description: '把一段素材整理成结构化简报，再渲染成一张图文卡片。',
    skills: ['skill-creator', 'browser-agent'],
    stepCount: 2,
    artifactCount: 3,
    requirements: {
      roles: ['agent', 'image'],
      browser: false,
      skills: ['skill-creator', 'browser-agent'],
    },
  },
];

const ALL_SKILLS = [
  skill('skill-creator'),
  skill('browser-agent'),
  skill('skill-creator'),
  skill('browser-agent'),
];

function render(overrides: Partial<EmptyWorkbenchProps> = {}): string {
  const props: EmptyWorkbenchProps = {
    onCreateFromPrompt: noop,
    onStartBlank: noop,
    onOpenSettings: noop,
    templates: TEMPLATES,
    onCreateFromTemplate: noop,
    busy: false,
    blocked: false,
    error: null,
    settings: settings(),
    skills: ALL_SKILLS,
    ...overrides,
  };
  return renderToStaticMarkup(<EmptyWorkbench {...props} />);
}

describe('EmptyWorkbench', () => {
  it('shows the three entry points and the three example pills', () => {
    const html = render();

    expect(html).toContain('描述你想自动完成的任务');
    expect(html).toContain('一句话生成完整工作流，稍后可随时微调每一步');
    expect(html).toContain('粘贴或附带参考素材');
    expect(html).toContain('生成工作流');
    expect(html).toContain('从现成模板开始');
    expect(html).toContain('或从空白画布开始，手工添加第一个入口节点');

    expect(html).toContain('新品冷萃咖啡小红书图文');
    expect(html).toContain('周报长文转公众号图文卡');
    expect(html).toContain('产品更新日志转多平台宣发');
  });

  it('renders every template with counts and a ready badge', () => {
    const html = render();

    expect(html).toContain('小红书图文');
    expect(html).toContain('简报转图文卡');
    expect(html.match(/2 步骤 · 3 产物/g)).toHaveLength(2);
    expect(html.match(/就绪可用/g)).toHaveLength(2);
  });

  it('shows the missing dependency label without hiding the template card', () => {
    const html = render({ settings: settings({ image: false }) });

    expect(html).toContain('缺生图渠道');
    expect(html).not.toContain('就绪可用');
    expect(html).toContain('小红书图文');
    expect(html).toContain('简报转图文卡');
    // The badge is information, not a gate: the card buttons are still present and enabled.
    const templateButtons = html.match(/<button[^>]*class="group[^"]*"[^>]*>/gu) ?? [];
    expect(templateButtons).toHaveLength(2);
    for (const tag of templateButtons) expect(tag).not.toMatch(/\sdisabled=""/u);
  });

  it('shows the unknown badge when settings or skills have not loaded', () => {
    const html = render({ settings: undefined, skills: undefined });
    expect(html.match(/依赖待确认/g)).toHaveLength(2);
    expect(html).not.toContain('就绪可用');
  });

  it('hides the template section when the server returns no templates', () => {
    const html = render({ templates: [] });
    expect(html).not.toContain('从现成模板开始');
    expect(html).not.toContain('2 步骤 · 3 产物');
    expect(html).not.toContain('就绪可用');
    // No empty template shell, placeholder card or dead link is left behind.
    expect(html).not.toContain('<section');
    expect(html).not.toContain('group flex w-full');
    expect(html).not.toContain('依赖待确认');
    expect(html).not.toContain('缺生图渠道');
    // The other two entry points (prompt box + blank canvas) still render.
    expect(html).toContain('生成工作流');
    expect(html).toContain('或从空白画布开始，手工添加第一个入口节点');
  });

  it('shows the generating state and disables the inputs while busy', () => {
    const html = render({ busy: true });

    expect(html).toContain('生成中…');
    expect(html).toContain('正在生成工作流…');
    expect(html).toMatch(/<textarea[^>]*disabled=""/u);
  });

  it('explains the blocked state and offers the settings shortcut', () => {
    const html = render({ blocked: true });

    expect(html).toContain('还没有可用的 Agent 模型凭据，自动生成暂时不可用。');
    expect(html).toContain('去配置');
    expect(html).toMatch(/<textarea[^>]*disabled=""/u);
  });

  it('never renders the retired ambiguous phrase', () => {
    const forbidden = '\u6539\u56fe';
    expect(render()).not.toContain(forbidden);
    expect(render({ busy: true })).not.toContain(forbidden);
    expect(render({ blocked: true, error: '生成失败' })).not.toContain(forbidden);
  });
});
