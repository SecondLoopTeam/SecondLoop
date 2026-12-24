import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseSkillManifest } from '@secondloop/skill-runner';
import {
  enforceStepProvenance,
  newStepNode,
  type GraphMutation,
  type ProvenanceSkill,
  type SkillSummary,
} from '@secondloop/core';
import {
  listProvenanceSkills,
  listSkills,
  provenanceSkillsFromSummaries,
} from './skills.js';

const REPO_BROWSER_SKILL = fileURLToPath(
  new URL('../../../skills/browser-agent/SKILL.md', import.meta.url),
);

const PORT = (slot: string) => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'markdown' as const, cardinality: 'single' as const },
});

describe('skills palette provenance fallback (Issue #51 F1-B5)', () => {
  it('keeps allowedTools, executionTier and configSchema in the summary fallback markdown', () => {
    const summary: SkillSummary = {
      uri: 'skill://browser-agent',
      name: 'browser-agent',
      description: '通用浏览器能力底板',
      role: 'base',
      allowedTools: ['read_file', 'browser_goto', 'browser_snapshot'],
      executionTier: 'agentic',
      inputs: [],
      outputs: [PORT('report')],
      configSchema: [
        {
          key: 'objective',
          label: 'Objective',
          type: 'string',
          required: false,
          default: '完成网页任务',
          description: 'What to do',
        },
      ],
    };
    const fallback = provenanceSkillsFromSummaries([summary]);
    expect(fallback).toHaveLength(1);
    const skill = fallback[0] as ProvenanceSkill;
    expect(skill.executionTier).toBe('agentic');
    const markdown = skill.skillMarkdown ?? '';
    expect(markdown).not.toContain('allowedTools: []');
    expect(markdown).toContain('allowedTools:');
    expect(markdown).toContain('browser_goto');
    expect(markdown).toContain('browser_snapshot');
    expect(markdown).toContain('executionTier: agentic');
    expect(markdown).toContain('key: objective');

    const manifest = parseSkillManifest(markdown, 'SKILL.md');
    expect(manifest.frontmatter.allowedTools).toEqual(['read_file', 'browser_goto', 'browser_snapshot']);
    expect(manifest.frontmatter.executionTier).toBe('agentic');
    expect(manifest.frontmatter.configSchema.map((field) => field.key)).toEqual(['objective']);
  });

  it('round-trips non-identifier requiredFields through the summary fallback markdown', () => {
    const summary: SkillSummary = {
      uri: 'skill://json-writer',
      name: 'json-writer',
      description: 'Writes JSON',
      role: 'business',
      allowedTools: [],
      executionTier: 'fast',
      inputs: [],
      outputs: [
        {
          slot: 'table',
          label: 'Table',
          required: true,
          dataType: {
            media: 'json',
            cardinality: 'single',
            requiredFields: {
              'videos[].likeCount': 'number',
              '2024.title': 'string',
              'foo bar': 'string',
            },
          },
        },
      ],
      configSchema: [],
    };
    const [fallback] = provenanceSkillsFromSummaries([summary]);
    const manifest = parseSkillManifest(fallback?.skillMarkdown ?? '', 'SKILL.md');
    expect(manifest.frontmatter.outputs[0]?.dataType.requiredFields).toEqual({
      'videos[].likeCount': 'number',
      '2024.title': 'string',
      'foo bar': 'string',
    });
  });
});

describe('listProvenanceSkills — executionTier (Issue #51 F1-A5)', () => {
  it('passes each skill summary executionTier alongside its markdown', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-provenance-'));
    try {
      await mkdir(join(root, 'biz-skill'));
      await writeFile(
        join(root, 'biz-skill', 'SKILL.md'),
        '---\nname: biz-skill\ndescription: 业务技能\nrole: business\nexecutionTier: fast\ninputs: []\noutputs: []\nconfigSchema: []\n---\n\n# 业务原文\n',
      );
      await mkdir(join(root, 'base-skill'));
      await writeFile(
        join(root, 'base-skill', 'SKILL.md'),
        '---\nname: base-skill\ndescription: 底板\nrole: base\nexecutionTier: agentic\ninputs: []\noutputs: []\nconfigSchema: []\n---\n\n# 底板原文\n',
      );
      const skills = await listProvenanceSkills(root);
      expect(skills.map((skill) => [skill.name, skill.role, skill.executionTier])).toEqual([
        ['base-skill', 'base', 'agentic'],
        ['biz-skill', 'business', 'fast'],
      ]);
      expect((await listSkills(root)).map((skill) => [skill.name, skill.executionTier])).toEqual([
        ['base-skill', 'agentic'],
        ['biz-skill', 'fast'],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('real browser-agent derivation is parseable (Issue #51 F1-C2)', () => {
  it('derives a variant from skills/browser-agent/SKILL.md that parseSkillManifest accepts', async () => {
    const markdown = await readFile(REPO_BROWSER_SKILL, 'utf8');
    const skills: ProvenanceSkill[] = [
      { name: 'browser-agent', role: 'base', executionTier: 'agentic', skillMarkdown: markdown },
    ];
    const mutations: GraphMutation[] = [
      {
        kind: 'addStep',
        node: newStepNode({
          id: 's-browser',
          label: '采集抖音点赞数',
          skillId: 'browser-agent',
          skillVersion: '1.0.0',
          inputs: [PORT('account')],
          outputs: [PORT('report')],
          config: { objective: '采集抖音主页最近 20 条视频点赞数' },
        }),
      },
    ];

    const result = enforceStepProvenance(mutations, { skills, allowMeta: false });
    const fork = result.mutations[1];
    expect(fork?.kind).toBe('forkSkillVariant');
    if (fork?.kind !== 'forkSkillVariant') throw new Error('expected derived fork');

    const manifest = parseSkillManifest(fork.skillMarkdown, 's-browser/SKILL.md');
    expect(manifest.frontmatter.name).toBe('browser-agent');
    expect(manifest.frontmatter.role).toBe('base');
    expect(manifest.frontmatter.executionTier).toBe('agentic');
    expect(manifest.frontmatter.allowedTools).toContain('browser_goto');
    expect(manifest.frontmatter.allowedTools).toContain('browser_extract');
    expect(manifest.frontmatter.configSchema.map((field) => field.key)).toContain('objective');
    expect(manifest.body).toContain('## 本工作流任务指令');
    expect(manifest.body).toContain('采集抖音主页最近 20 条视频点赞数');
  });
});
