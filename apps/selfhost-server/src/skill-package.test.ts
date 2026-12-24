import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StepNode } from '@secondloop/core';
import { parseSkillManifest } from '@secondloop/skill-runner';
import { writeSkillPackageFromNode } from './skill-package.js';

/**
 * Copy-on-write is the whole reason a draft can edit a public skill safely.
 *
 * The rule the plan states: editing a step that binds a public skill forks a variant that
 * lives *inside the draft*, so the public `skills/<id>/SKILL.md` is byte-for-byte unchanged
 * and a second draft referencing the same skill is unaffected. `writeSkillPackageFromNode`
 * is the only place `skills/` is written, and it must only ever write the target it was
 * given.
 *
 * These cases run against a temporary skills root so a regression cannot damage the real
 * `skills/` directory, and they compare the public file's bytes before and after.
 */

const PUBLIC_SKILL_ID = 'note-writer';
const PUBLIC_BODY = '# Public note writer\n\nWrite a note.\n';

let root: string;
let publicSkillPath: string;

function variantNode(overrides: Partial<StepNode> = {}): StepNode {
  return {
    id: 's-note',
    nodeType: 'step',
    label: 'Write the note',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId: PUBLIC_SKILL_ID,
      skillVersion: '1.0.0',
      variant: {
        variantId: 'v-local',
        baseSkillId: PUBLIC_SKILL_ID,
        baseSkillVersion: '1.0.0',
        skillMarkdown: '---\nname: local\n---\nWrite it differently, in my voice.\n',
        inputs: [
          {
            slot: 'upstream',
            label: 'Upstream',
            required: false,
            dataType: { media: 'markdown', cardinality: 'single' },
          },
        ],
        outputs: [
          {
            slot: 'note',
            label: 'Note',
            required: true,
            dataType: { media: 'json', cardinality: 'single' },
          },
        ],
      },
    },
    inputs: [
      {
        slot: 'upstream',
        label: 'Upstream',
        required: false,
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    ],
    outputs: [
      {
        slot: 'note',
        label: 'Note',
        required: true,
        dataType: { media: 'json', cardinality: 'single' },
      },
    ],
    config: {},
    budget: { maxTokens: 8192 },
    ...overrides,
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'secondloop-skills-'));
  await mkdir(join(root, PUBLIC_SKILL_ID), { recursive: true });
  publicSkillPath = join(root, PUBLIC_SKILL_ID, 'SKILL.md');
  await writeFile(publicSkillPath, PUBLIC_BODY, 'utf8');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('writeSkillPackageFromNode', () => {
  it('leaves the public skill byte-for-byte untouched when publishing a variant', async () => {
    await writeSkillPackageFromNode({
      skillsRoot: root,
      targetSkillId: 'note-writer-local',
      node: variantNode(),
    });

    expect(await readFile(publicSkillPath, 'utf8')).toBe(PUBLIC_BODY);
    // Nothing was created next to the public package either.
    expect((await readdir(join(root, PUBLIC_SKILL_ID))).sort()).toEqual(['SKILL.md']);
  });

  it('publishes with an explicit role of business', async () => {
    await writeSkillPackageFromNode({
      skillsRoot: root,
      targetSkillId: 'note-writer-local',
      node: variantNode(),
    });

    const written = await readFile(join(root, 'note-writer-local', 'SKILL.md'), 'utf8');
    expect(written).toMatch(/^role: business$/mu);
  });

  it('filters legacy browser config keys out of the published configSchema (Issue #30)', async () => {
    await writeSkillPackageFromNode({
      skillsRoot: root,
      targetSkillId: 'browser-local',
      node: variantNode({
        config: {
          objective: '抓取公开视频',
          targetUrl: 'https://www.douyin.com/',
          maxPages: 8,
          scope: ['douyin.com'],
        },
      }),
    });

    const written = await readFile(join(root, 'browser-local', 'SKILL.md'), 'utf8');
    expect(written).toContain('key: objective');
    expect(written).not.toContain('key: targetUrl');
    expect(written).not.toContain('key: maxPages');
    expect(written).not.toContain('key: scope');
  });

  it('writes the variant body and its own ports, not the public ones', async () => {
    await writeSkillPackageFromNode({
      skillsRoot: root,
      targetSkillId: 'note-writer-local',
      node: variantNode(),
    });

    const written = await readFile(join(root, 'note-writer-local', 'SKILL.md'), 'utf8');
    // The prose comes from the variant…
    expect(written).toContain('Write it differently, in my voice.');
    // …and so does the machine contract: the variant declares a json output.
    expect(written).toContain('media: json');
    // The public skill's own prose is not copied into the fork.
    expect(written).not.toContain('Write a note.');
  });

  it('keeps two drafts of the same public skill independent', async () => {
    await writeSkillPackageFromNode({
      skillsRoot: root,
      targetSkillId: 'note-writer-a',
      node: variantNode(),
    });
    await writeSkillPackageFromNode({
      skillsRoot: root,
      targetSkillId: 'note-writer-b',
      node: variantNode({
        skillRef: {
          skillId: PUBLIC_SKILL_ID,
          skillVersion: '1.0.0',
          variant: {
            variantId: 'v-other',
            baseSkillId: PUBLIC_SKILL_ID,
            baseSkillVersion: '1.0.0',
            skillMarkdown: '---\nname: other\n---\nA completely different take.\n',
            inputs: [],
            outputs: [],
          },
        },
      }),
    });

    const a = await readFile(join(root, 'note-writer-a', 'SKILL.md'), 'utf8');
    const b = await readFile(join(root, 'note-writer-b', 'SKILL.md'), 'utf8');
    expect(a).toContain('Write it differently, in my voice.');
    expect(b).toContain('A completely different take.');
    expect(a).not.toContain('A completely different take.');
    // And the shared source is still the original.
    expect(await readFile(publicSkillPath, 'utf8')).toBe(PUBLIC_BODY);
  });

  it('round-trips field-path requiredFields through renderPorts and parseSkillManifest', async () => {
    const withFields = variantNode();
    const variant = withFields.skillRef?.variant;
    if (variant === undefined) throw new Error('fixture variant missing');
    variant.outputs = [
      {
        slot: 'table',
        label: 'Table',
        required: true,
        dataType: {
          media: 'json',
          cardinality: 'single',
          requiredFields: {
            'videos[].link': 'string',
            'videos[].likes': 'number',
            'videos[].likeCount': 'number',
            '2024.title': 'string',
            'foo bar': 'string',
          },
        },
      },
    ];
    withFields.outputs = variant.outputs;

    await writeSkillPackageFromNode({
      skillsRoot: root,
      targetSkillId: 'note-writer-table',
      node: withFields,
    });

    const written = await readFile(join(root, 'note-writer-table', 'SKILL.md'), 'utf8');
    expect(written).toContain('requiredFields:');
    expect(written).toContain('videos[].link: string');
    expect(written).toContain('videos[].likes: number');
    expect(written).toContain('videos[].likeCount: number');
    expect(written).toContain('"2024.title": string');
    expect(written).toContain('"foo bar": string');
    const manifest = parseSkillManifest(written, 'SKILL.md');
    expect(manifest.frontmatter.outputs[0]?.dataType.requiredFields).toEqual({
      'videos[].link': 'string',
      'videos[].likes': 'number',
      'videos[].likeCount': 'number',
      '2024.title': 'string',
      'foo bar': 'string',
    });
  });
});
