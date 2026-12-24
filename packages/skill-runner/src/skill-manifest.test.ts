import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BROWSER_TOOL_NAMES } from '@secondloop/core';
import {
  formatSkillFieldKey,
  loadSkillManifest,
  mergeConfigDefaults,
  parseSkillManifest,
  renderSystemMessage,
  type ConfigSchemaField,
} from './skill-manifest.js';

const FILE = '/workspace/skill/SKILL.md';

function manifest(frontmatter: string, body = '# Role\n\nYou write storyboards.\n') {
  return `---\n${frontmatter}\n---\n${body}`;
}

describe('parseSkillManifest', () => {
  it('parses the required keys and keeps the body with its heading levels', () => {
    const parsed = parseSkillManifest(
      manifest('name: storyboard-writer\ndescription: Turns a brief into shots'),
      FILE,
    );

    expect(parsed.frontmatter).toEqual({
      name: 'storyboard-writer',
      description: 'Turns a brief into shots',
      role: 'business',
      prefetchInputs: false,
      allowedTools: [],
      executionTier: 'agentic',
      inputs: [],
      outputs: [],
      configSchema: [],
    });
    expect(parsed.body).toContain('# Role');
    expect(parsed.body).toContain('You write storyboards.');
    expect(parsed.bodyStartLine).toBe(5);
  });

  it('defaults role to business when the frontmatter omits it', () => {
    const parsed = parseSkillManifest(manifest('name: a\ndescription: b'), FILE);

    expect(parsed.frontmatter.role).toBe('business');
  });

  it.each(['business', 'base', 'meta'] as const)('parses an explicit role of %s', (role) => {
    const parsed = parseSkillManifest(
      manifest(`name: a\ndescription: b\nrole: ${role}`),
      FILE,
    );

    expect(parsed.frontmatter.role).toBe(role);
  });

  it('rejects an illegal role at its own line', () => {
    const raw = manifest(['name: a', 'description: b', 'role: platform'].join('\n'));

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:4: frontmatter key "role" must be one of business, base, meta, got "platform"/,
    );
  });

  it('parses prefetchInputs and a block sequence of allowedTools', () => {
    const parsed = parseSkillManifest(
      manifest(
        ['name: a', 'description: b', 'prefetchInputs: true', 'allowedTools:', '  - read_file', '  - write_file'].join(
          '\n',
        ),
      ),
      FILE,
    );

    expect(parsed.frontmatter.prefetchInputs).toBe(true);
    expect(parsed.frontmatter.allowedTools).toEqual(['read_file', 'write_file']);
  });

  it('parses a flow sequence of allowedTools', () => {
    const parsed = parseSkillManifest(
      manifest('name: a\ndescription: b\nallowedTools: [read_file, "write_file"]'),
      FILE,
    );

    expect(parsed.frontmatter.allowedTools).toEqual(['read_file', 'write_file']);
  });

  it('handles quoted scalars, comments and escaped characters', () => {
    const parsed = parseSkillManifest(
      manifest(
        [
          'name: "storyboard-writer"   # trailing comment',
          "description: 'It''s a # literal hash'",
          'allowedTools:',
          '  # a comment between items',
          '  - "read_file"',
        ].join('\n'),
      ),
      FILE,
    );

    expect(parsed.frontmatter.name).toBe('storyboard-writer');
    expect(parsed.frontmatter.description).toBe("It's a # literal hash");
    expect(parsed.frontmatter.allowedTools).toEqual(['read_file']);
  });

  it('keeps a colon inside a description value', () => {
    const parsed = parseSkillManifest(manifest('name: a\ndescription: Writes: storyboards'), FILE);

    expect(parsed.frontmatter.description).toBe('Writes: storyboards');
  });

  it('parses executionTier, ports and configSchema', () => {
    const parsed = parseSkillManifest(
      manifest(
        [
          'name: storyboard-writer',
          'description: Writes a note',
          'executionTier: fast',
          'inputs:',
          '  - slot: brief',
          '    label: Brief',
          '    required: true',
          '    dataType:',
          '      media: markdown',
          '      cardinality: single',
          '      semanticTag: xhs-note',
          '      requiredFields:',
          '        title: string',
          '        hashtags: array',
          '      mediaConstraints:',
          '        aspectRatio: "3:4"',
          '        mimeTypes: [image/png, image/jpeg]',
          'outputs:',
          '  - slot: note',
          '    label: Note',
          '    required: true',
          '    dataType:',
          '      media: json',
          '      cardinality: single',
          'configSchema:',
          '  - key: tone',
          '    label: Tone',
          '    type: string',
          '    required: false',
          '    default: friendly',
          '    description: Voice of the note',
        ].join('\n'),
      ),
      FILE,
    );

    expect(parsed.frontmatter.executionTier).toBe('fast');
    expect(parsed.frontmatter.inputs).toEqual([
      {
        slot: 'brief',
        label: 'Brief',
        required: true,
        dataType: {
          media: 'markdown',
          cardinality: 'single',
          semanticTag: 'xhs-note',
          requiredFields: { title: 'string', hashtags: 'array' },
          mediaConstraints: { aspectRatio: '3:4', mimeTypes: ['image/png', 'image/jpeg'] },
        },
      },
    ]);
    expect(parsed.frontmatter.outputs).toEqual([
      {
        slot: 'note',
        label: 'Note',
        required: true,
        dataType: { media: 'json', cardinality: 'single' },
      },
    ]);
    expect(parsed.frontmatter.configSchema).toEqual([
      {
        key: 'tone',
        label: 'Tone',
        type: 'string',
        required: false,
        default: 'friendly',
        description: 'Voice of the note',
      },
    ]);
  });

  it('parses mimeTypes written as a block sequence', () => {
    const parsed = parseSkillManifest(
      manifest(
        [
          'name: a',
          'description: b',
          'outputs:',
          '  - slot: cover',
          '    label: Cover',
          '    required: true',
          '    dataType:',
          '      media: image',
          '      cardinality: single',
          '      mediaConstraints:',
          '        mimeTypes:',
          '          - image/png',
          '          - image/jpeg',
        ].join('\n'),
      ),
      FILE,
    );

    expect(parsed.frontmatter.outputs[0]?.dataType.mediaConstraints).toEqual({
      mimeTypes: ['image/png', 'image/jpeg'],
    });
  });

  it('treats `[]` as an explicitly empty port list', () => {
    const parsed = parseSkillManifest(
      manifest('name: a\ndescription: b\ninputs: []\noutputs: []'),
      FILE,
    );

    expect(parsed.frontmatter.inputs).toEqual([]);
    expect(parsed.frontmatter.outputs).toEqual([]);
  });

  it('parses every default type from the declared field type', () => {
    const parsed = parseSkillManifest(
      manifest(
        [
          'name: a',
          'description: b',
          'configSchema:',
          '  - key: tone',
          '    label: Tone',
          '    type: string',
          '    required: false',
          '    default: friendly',
          '  - key: maxWords',
          '    label: Max words',
          '    type: number',
          '    required: false',
          '    default: 800',
          '  - key: dense',
          '    label: Dense',
          '    type: boolean',
          '    required: false',
          '    default: false',
          '  - key: tags',
          '    label: Tags',
          '    type: array',
          '    required: false',
          '    default: ["#a", "#b"]',
          '  - key: palette',
          '    label: Palette',
          '    type: object',
          '    required: false',
          '    default: {"bg": "#fff"}',
        ].join('\n'),
      ),
      FILE,
    );

    expect(parsed.frontmatter.configSchema.map((field) => field.default)).toEqual([
      'friendly',
      800,
      false,
      ['#a', '#b'],
      { bg: '#fff' },
    ]);
  });

  it('reports the file path and line for a missing frontmatter block', () => {
    expect(() => parseSkillManifest('# Role\n\nNo frontmatter here.\n', FILE)).toThrowError(
      /^\/workspace\/skill\/SKILL\.md:1: missing YAML frontmatter/,
    );
  });

  it('reports the file path and line for an unterminated frontmatter block', () => {
    expect(() => parseSkillManifest('---\nname: a\n', FILE)).toThrowError(
      /SKILL\.md:1: unterminated YAML frontmatter/,
    );
  });

  it('reports the exact line of a malformed key', () => {
    const raw = manifest(['name: a', 'description: b', 'this is not yaml'].join('\n'));

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(/SKILL\.md:4: invalid frontmatter line/);
  });

  it('reports the exact line of a duplicate key', () => {
    const raw = manifest(['name: a', 'name: b', 'description: c'].join('\n'));

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(/SKILL\.md:3: duplicate frontmatter key "name"/);
  });

  it('rejects a missing required key instead of degrading to an empty string', () => {
    expect(() => parseSkillManifest(manifest('name: a'), FILE)).toThrowError(
      /SKILL\.md:1: missing required frontmatter key "description"/,
    );
  });

  it('rejects a non-boolean prefetchInputs at its own line', () => {
    const raw = manifest(['name: a', 'description: b', 'prefetchInputs: yes'].join('\n'));

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(/SKILL\.md:4: frontmatter key "prefetchInputs"/);
  });

  it('rejects an unterminated quoted scalar', () => {
    const raw = manifest(['name: a', 'description: "unterminated'].join('\n'));

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(/SKILL\.md:3: unterminated double-quoted string/);
  });

  it('rejects an empty sequence item', () => {
    const raw = manifest(['name: a', 'description: b', 'allowedTools:', '  - '].join('\n'));

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(/empty list item|must be a block sequence/);
  });

  it('rejects an unknown key inside a port at that key line', () => {
    const raw = manifest(
      [
        'name: a',
        'description: b',
        'inputs:',
        '  - slot: brief',
        '    label: Brief',
        '    required: true',
        '    colour: red',
        '    dataType:',
        '      media: markdown',
        '      cardinality: single',
      ].join('\n'),
    );

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:8: inputs entry has unknown key "colour"/,
    );
  });

  it('rejects an illegal media kind at that line', () => {
    const raw = manifest(
      [
        'name: a',
        'description: b',
        'outputs:',
        '  - slot: note',
        '    label: Note',
        '    required: true',
        '    dataType:',
        '      media: pdf',
        '      cardinality: single',
      ].join('\n'),
    );

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:9: outputs entry "note" dataType "media" must be one of markdown, text, json, image, audio, video, bundle, got "pdf"/,
    );
  });

  it('rejects an illegal cardinality', () => {
    const raw = manifest(
      [
        'name: a',
        'description: b',
        'outputs:',
        '  - slot: note',
        '    label: Note',
        '    required: true',
        '    dataType:',
        '      media: json',
        '      cardinality: many',
      ].join('\n'),
    );

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:10: outputs entry "note" dataType "cardinality" must be one of single, list, got "many"/,
    );
  });

  it('rejects a port without a slot at the port line', () => {
    const raw = manifest(
      [
        'name: a',
        'description: b',
        'outputs:',
        '  - label: Note',
        '    required: true',
        '    dataType:',
        '      media: json',
        '      cardinality: single',
      ].join('\n'),
    );

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:5: outputs entry is missing required key "slot"/,
    );
  });

  it('rejects a port without dataType', () => {
    const raw = manifest(
      [
        'name: a',
        'description: b',
        'inputs:',
        '  - slot: brief',
        '    label: Brief',
        '    required: true',
      ].join('\n'),
    );

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:5: inputs entry "brief" is missing required key "dataType"/,
    );
  });

  it('rejects a non-boolean required on a port', () => {
    const raw = manifest(
      [
        'name: a',
        'description: b',
        'inputs:',
        '  - slot: brief',
        '    label: Brief',
        '    required: yes',
        '    dataType:',
        '      media: markdown',
        '      cardinality: single',
      ].join('\n'),
    );

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /\/workspace\/skill\/SKILL\.md:7: inputs entry "brief" "required" must be "true" or "false", got "yes"/,
    );
  });

  it('rejects an illegal executionTier', () => {
    const raw = manifest(['name: a', 'description: b', 'executionTier: turbo'].join('\n'));

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:4: frontmatter key "executionTier" must be one of fast, agentic, got "turbo"/,
    );
  });

  it('rejects a default that does not match the declared type', () => {
    const raw = manifest(
      [
        'name: a',
        'description: b',
        'configSchema:',
        '  - key: tone',
        '    label: Tone',
        '    type: number',
        '    required: false',
        '    default: friendly',
      ].join('\n'),
    );

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:9: configSchema entry "tone" default must be a finite number, got "friendly"/,
    );
  });

  it('rejects a non-boolean default for a boolean field', () => {
    const raw = manifest(
      [
        'name: a',
        'description: b',
        'configSchema:',
        '  - key: dense',
        '    label: Dense',
        '    type: boolean',
        '    required: false',
        '    default: maybe',
      ].join('\n'),
    );

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:9: configSchema entry "dense" default must be "true" or "false", got "maybe"/,
    );
  });

  it('rejects a non-array default for an array field', () => {
    const raw = manifest(
      [
        'name: a',
        'description: b',
        'configSchema:',
        '  - key: tags',
        '    label: Tags',
        '    type: array',
        '    required: false',
        '    default: {"a": 1}',
      ].join('\n'),
    );

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:9: configSchema entry "tags" default must be a JSON array/,
    );
  });

  it('rejects an unknown key inside a configSchema field', () => {
    const raw = manifest(
      [
        'name: a',
        'description: b',
        'configSchema:',
        '  - key: tone',
        '    label: Tone',
        '    type: string',
        '    required: false',
        '    widget: slider',
      ].join('\n'),
    );

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:9: configSchema entry has unknown key "widget"/,
    );
  });
});

describe('mergeConfigDefaults', () => {
  const fields: ConfigSchemaField[] = [
    { key: 'tone', label: 'Tone', type: 'string', required: false, default: 'friendly' },
    { key: 'maxWords', label: 'Max words', type: 'number', required: false, default: 800 },
    { key: 'style', label: 'Style', type: 'string', required: false },
  ];

  it('lays the declared defaults under the overrides', () => {
    expect(mergeConfigDefaults(fields, { tone: 'dry' })).toEqual({
      tone: 'dry',
      maxWords: 800,
    });
  });

  it('keeps an override for a key the skill never declared', () => {
    expect(mergeConfigDefaults(fields, { operatorNote: 'keep me' })).toEqual({
      tone: 'friendly',
      maxWords: 800,
      operatorNote: 'keep me',
    });
  });

  it('skips a field that declares no default', () => {
    expect(mergeConfigDefaults(fields, {})).not.toHaveProperty('style');
  });
});

describe('renderSystemMessage', () => {
  it('returns the body only, trimmed, with heading levels intact', () => {
    const parsed = parseSkillManifest(
      manifest('name: a\ndescription: b', '\n## Steps\n\n1. Read the brief\n\n### Detail\n'),
      FILE,
    );

    const systemMessage = renderSystemMessage(parsed);

    expect(systemMessage).toBe('## Steps\n\n1. Read the brief\n\n### Detail');
    expect(systemMessage).not.toContain('name:');
  });
});

describe('the checked-in skill packages', () => {
  const skillsRoot = fileURLToPath(new URL('../../../skills/', import.meta.url));

  // Issue #30 §1.3-L3 contract: the browser skills may be slimmed down at any time, but
  // every browser_*/request_* name they mention (in prose or `allowedTools`) must still be
  // one of the 18 statically defined browser tools. This holds both before and after the
  // SKILL.md slimming: it forbids stale/invented names, it does not require every name.
  for (const skillId of ['browser-agent'] as const) {
    it(`${skillId} only mentions browser_*/request_* names from the 18-tool contract`, async () => {
      const manifest = await loadSkillManifest(join(skillsRoot, skillId));
      expect(manifest.frontmatter.role).toBe('base');
      const browserTools = new Set(BROWSER_TOOL_NAMES);

      const mentioned = manifest.body.match(/\b(?:browser_[A-Za-z0-9_]+|request_[A-Za-z0-9_]+)\b/gu) ?? [];
      const unknownMentions = [...new Set(mentioned)].filter((name) => !browserTools.has(name));
      expect(unknownMentions).toEqual([]);

      const allowedBrowserTools = manifest.frontmatter.allowedTools.filter((name) =>
        /^(?:browser_|request_)/u.test(name),
      );
      const unknownAllowed = allowedBrowserTools.filter((name) => !browserTools.has(name));
      expect(unknownAllowed).toEqual([]);

      // Non-browser tools in the allow-list must be the workspace file tools, not a typo
      // masquerading as a browser tool.
      const nonBrowserAllowed = manifest.frontmatter.allowedTools.filter(
        (name) => !browserTools.has(name),
      );
      expect(nonBrowserAllowed.filter((name) => !['read_file', 'write_file'].includes(name))).toEqual(
        [],
      );
    });
  }

  // Issue #42 replaced the built-in content skills with a trimmed `skill-creator`. The
  // palette lists a directory only when `loadSkillManifest` accepts it, so this test is
  // also the proof that the new package is visible at all: a block scalar or an unknown
  // frontmatter key here would silently drop it.
  it('parses skill-creator as an agentic package-authoring skill', async () => {
    const { frontmatter, body } = await loadSkillManifest(join(skillsRoot, 'skill-creator'));

    expect(frontmatter.name).toBe('skill-creator');
    expect(frontmatter.role).toBe('meta');
    expect(frontmatter.executionTier).toBe('agentic');
    expect(frontmatter.allowedTools).toEqual(
      expect.arrayContaining(['read_file', 'write_file', 'run_skill_script']),
    );
    expect(frontmatter.outputs).toEqual([
      {
        slot: 'skill',
        label: 'Skill package',
        required: true,
        dataType: { media: 'bundle', cardinality: 'single', semanticTag: 'skill-package' },
      },
    ]);
    expect(frontmatter.configSchema).toContainEqual(
      expect.objectContaining({ key: 'objective', type: 'string', required: false }),
    );
    expect(body).toContain('scripts/');
    expect(body).toContain('Apache-2.0');
  });
});

describe('parseSkillManifest role block rejection (Issue #51 F3-A)', () => {
  it('rejects role written as a block sequence', () => {
    const raw = manifest(['name: a', 'description: b', 'role:', '  - base'].join('\n'));

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:4: frontmatter key "role" must be a scalar, not a sequence or a nested block/,
    );
  });

  it('rejects role written as a nested block', () => {
    const raw = manifest(['name: a', 'description: b', 'role:', '  key: v'].join('\n'));

    expect(() => parseSkillManifest(raw, FILE)).toThrowError(
      /SKILL\.md:4: frontmatter key "role" must be a scalar, not a sequence or a nested block/,
    );
  });
});

describe('requiredFields field-path keys (Issue #83 field contract)', () => {
  it('parses unquoted path keys, dotted nested paths and quoted keys', () => {
    const parsed = parseSkillManifest(
      manifest(
        [
          'name: writer',
          'description: Writes a note',
          'inputs:',
          '  - slot: upstream',
          '    label: Upstream',
          '    required: true',
          '    dataType:',
          '      media: json',
          '      cardinality: single',
          '      requiredFields:',
          '        videos[].link: string',
          '        videos[].likes: number',
          '        videos.link.host: string',
          '        videos.link: string',
          '        "videos[].author.name": string',
          "        'videos[].cover.url': string",
        ].join('\n'),
      ),
      FILE,
    );

    expect(parsed.frontmatter.inputs[0]?.dataType.requiredFields).toEqual({
      'videos[].link': 'string',
      'videos[].likes': 'number',
      'videos.link.host': 'string',
      'videos.link': 'string',
      'videos[].author.name': 'string',
      'videos[].cover.url': 'string',
    });
  });

  it('preserves original requiredFields spelling while normalizing for duplicate detection', () => {
    const parsed = parseSkillManifest(
      manifest(
        [
          'name: writer',
          'description: Writes a note',
          'outputs:',
          '  - slot: table',
          '    label: Table',
          '    required: true',
          '    dataType:',
          '      media: json',
          '      cardinality: single',
          '      requiredFields:',
          '        " Videos[].Link ": string',
          '        "videos[].likes": number',
        ].join('\n'),
      ),
      FILE,
    );

    expect(parsed.frontmatter.outputs[0]?.dataType.requiredFields).toEqual({
      'Videos[].Link': 'string',
      'videos[].likes': 'number',
    });
  });

  it('reads quoted non-identifier core paths and Chinese nested blocks unchanged', () => {
    const parsed = parseSkillManifest(
      manifest(
        [
          'name: 中文技能',
          'description: 中文说明',
          'outputs:',
          '  - slot: 表格',
          '    label: "中文表格"',
          '    required: true',
          '    dataType:',
          '      media: json',
          '      cardinality: single',
          '      requiredFields:',
          '        "2024.title": string',
          '        "foo bar": string',
          '        "视频[].链接": string',
        ].join('\n'),
      ),
      FILE,
    );
    expect(parsed.frontmatter.outputs[0]?.dataType.requiredFields).toEqual({
      '2024.title': 'string',
      'foo bar': 'string',
      '视频[].链接': 'string',
    });
  });

  it('rejects malformed field paths and unterminated quoted keys', () => {
    expect(() =>
      parseSkillManifest(
        manifest(
          ['name: a', 'description: b', 'outputs:', '  - slot: t', '    label: T', '    required: true', '    dataType:', '      media: json', '      cardinality: single', '      requiredFields:', '        videos[.link: string'].join('\n'),
        ),
        FILE,
      ),
    ).toThrowError(/invalid frontmatter line|requiredFields/);
    expect(() =>
      parseSkillManifest(
        manifest(
          ['name: a', 'description: b', 'outputs:', '  - slot: t', '    label: T', '    required: true', '    dataType:', '      media: json', '      cardinality: single', '      requiredFields:', '        "unterminated: string'].join('\n'),
        ),
        FILE,
      ),
    ).toThrowError(/invalid frontmatter line|requiredFields|unterminated/);
  });

  it('rejects requiredFields keys that collide after normalization', () => {
    expect(() =>
      parseSkillManifest(
        manifest(
          ['name: a', 'description: b', 'outputs:', '  - slot: t', '    label: T', '    required: true', '    dataType:', '      media: json', '      cardinality: single', '      requiredFields:', '        Title: string', '        title: number'].join('\n'),
        ),
        FILE,
      ),
    ).toThrowError(/duplicate field key/);
  });

  it('rejects empty keys and round-trips colon/quote keys through formatSkillFieldKey', () => {
    expect(() => formatSkillFieldKey('')).toThrowError(/must not be empty/);
    const rendered = manifest(
      [
        'name: writer',
        'description: Writes a note',
        'outputs:',
        '  - slot: table',
        '    label: Table',
        '    required: true',
        '    dataType:',
        '      media: json',
        '      cardinality: single',
        '      requiredFields:',
        `        ${formatSkillFieldKey('a:b')}: string`,
        `        ${formatSkillFieldKey('a"b')}: string`,
      ].join('\n'),
    );
    const parsed = parseSkillManifest(rendered, FILE);
    expect(parsed.frontmatter.outputs[0]?.dataType.requiredFields).toEqual({
      'a:b': 'string',
      'a"b': 'string',
    });
  });

  it('parses the exact text renderPorts emits for path-key requiredFields', () => {
    // Mirrors `apps/selfhost-server/src/skill-package.ts`'s `renderPorts` output for a port
    // whose contract carries canonical field paths.
    const rendered = manifest(
      [
        'name: writer',
        'description: "Writes a note"',
        'role: business',
        'executionTier: agentic',
        'inputs: []',
        'outputs:',
        '  - slot: table',
        '    label: "Table"',
        '    required: true',
        '    dataType:',
        '      media: json',
        '      cardinality: single',
        '      requiredFields:',
        '        videos[].link: string',
        '        videos[].likes: number',
      ].join('\n'),
    );

    const parsed = parseSkillManifest(rendered, FILE);
    expect(parsed.frontmatter.outputs).toEqual([
      {
        slot: 'table',
        label: 'Table',
        required: true,
        dataType: {
          media: 'json',
          cardinality: 'single',
          requiredFields: { 'videos[].link': 'string', 'videos[].likes': 'number' },
        },
      },
    ]);
  });
});
