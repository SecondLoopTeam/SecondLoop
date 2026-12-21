import { describe, expect, it } from 'vitest';
import type {
  ProviderSettingsView,
  SettingsResponse,
  SkillSummary,
  WorkflowTemplate,
} from '@secondloop/core';
import { templateReadiness } from './template-readiness.js';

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

function template(overrides: Partial<WorkflowTemplate> = {}): WorkflowTemplate {
  return {
    id: 'sample-image-note',
    name: '小红书图文',
    description: '写笔记并生成封面图。',
    skills: ['skill-creator', 'browser-agent'],
    stepCount: 2,
    artifactCount: 3,
    requirements: {
      roles: ['agent', 'fast_text', 'image'],
      browser: false,
      skills: ['skill-creator', 'browser-agent'],
    },
    ...overrides,
  };
}

const SKILLS = [skill('skill-creator'), skill('browser-agent')];

describe('templateReadiness', () => {
  it('reports unknown while settings have not loaded', () => {
    expect(templateReadiness(template(), { settings: null, skills: SKILLS })).toEqual({
      state: 'unknown',
      label: '依赖待确认',
      missing: [],
    });
  });

  it('reports unknown while the skill catalogue is unavailable', () => {
    expect(
      templateReadiness(template(), {
        settings: settings(),
        skills: [],
        skillsUnavailable: true,
      }),
    ).toEqual({ state: 'unknown', label: '依赖待确认', missing: [] });
  });

  it('is ready when every role and skill is available', () => {
    expect(templateReadiness(template(), { settings: settings(), skills: SKILLS })).toEqual({
      state: 'ready',
      label: '就绪可用',
      missing: [],
    });
  });

  it('names a missing image channel first', () => {
    expect(
      templateReadiness(template(), { settings: settings({ image: false }), skills: SKILLS }),
    ).toEqual({ state: 'missing', label: '缺生图渠道', missing: ['image'] });
  });

  it('names a missing agent credential', () => {
    expect(
      templateReadiness(template(), { settings: settings({ agent: false }), skills: SKILLS }),
    ).toEqual({ state: 'missing', label: '缺模型凭据', missing: ['agent'] });
  });

  it('names a missing fast text model', () => {
    expect(
      templateReadiness(template(), { settings: settings({ fastText: false }), skills: SKILLS }),
    ).toEqual({ state: 'missing', label: '缺文本模型', missing: ['fast_text'] });
  });

  it('names an unavailable skill', () => {
    expect(
      templateReadiness(template(), { settings: settings(), skills: [skill('skill-creator')] }),
    ).toEqual({ state: 'missing', label: '技能不可用', missing: ['skill'] });
  });

  it('orders multiple gaps by the fixed badge priority', () => {
    const readiness = templateReadiness(template(), {
      settings: settings({ image: false, agent: false, fastText: false }),
      skills: [],
    });
    expect(readiness).toEqual({
      state: 'missing',
      label: '缺生图渠道',
      missing: ['image', 'agent', 'fast_text', 'skill'],
    });

    // Roles arrive in requirements order (agent, fast_text, image) but the label still
    // follows image > agent > fast_text > skill.
    const noImageAndSkill = templateReadiness(template(), {
      settings: settings({ agent: false }),
      skills: [],
    });
    expect(noImageAndSkill.missing).toEqual(['agent', 'skill']);
    expect(noImageAndSkill.label).toBe('缺模型凭据');
  });
});
