import { describe, expect, it } from 'vitest';
import { parseSkillManifest, renderSystemMessage } from './skill-manifest.js';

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
      prefetchInputs: false,
      allowedTools: [],
    });
    expect(parsed.body).toContain('# Role');
    expect(parsed.body).toContain('You write storyboards.');
    expect(parsed.bodyStartLine).toBe(5);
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
