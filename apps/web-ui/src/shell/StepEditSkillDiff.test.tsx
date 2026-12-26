import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SkillDiffFile } from '@secondloop/core';
import {
  StepEditSkillDiff,
  StepEditSourceBadge,
  cardFilesToSnapshots,
  truncatedExcerptPaths,
} from './StepEditSkillDiff.js';

const files: SkillDiffFile[] = [
  {
    path: 'SKILL.md',
    change: 'modified',
    beforeExcerpt: '# 抓取商品详情',
    afterExcerpt: '# 抓取商品详情\n- 增加失败重试',
  },
  {
    path: 'scripts/collect.py',
    change: 'modified',
    beforeExcerpt: 'print(1)',
    afterExcerpt: 'print(2)',
  },
];

describe('StepEditSkillDiff source badges (Issue #147 A1)', () => {
  it('badges an AI instruction edit with the accent tone and the unified diff base', () => {
    const html = renderToStaticMarkup(<StepEditSkillDiff source="manual" files={files} />);
    expect(html).toContain('data-step-edit-skill-diff="manual"');
    expect(html).toContain('data-step-edit-diff-source="manual"');
    expect(html).toContain('AI 指令修改');
    expect(html).toContain('bg-accent-soft');
    expect(html).toContain('text-accent-ink');
    expect(html).toContain('data-skill-package-diff="true"');
  });

  it('badges a failure-diagnosis fix with the receded surface tone', () => {
    const html = renderToStaticMarkup(
      <StepEditSkillDiff source="failure_diagnosis" files={files} />,
    );
    expect(html).toContain('data-step-edit-skill-diff="failure_diagnosis"');
    expect(html).toContain('data-step-edit-diff-source="failure_diagnosis"');
    expect(html).toContain('按报错修复');
    expect(html).toContain('bg-surface-sunken');
    expect(html).toContain('text-text-secondary');
  });
});

describe('cardFilesToSnapshots', () => {
  it('projects added/updated/removed card files onto a snapshot pair and diff', () => {
    const pair = cardFilesToSnapshots([
      { path: 'SKILL.md', change: 'modified', beforeExcerpt: 'a', afterExcerpt: 'b' } as SkillDiffFile,
      { path: 'scripts/new.py', change: 'added', afterExcerpt: 'x' } as SkillDiffFile,
      { path: 'scripts/old.py', change: 'removed', beforeExcerpt: 'y' } as SkillDiffFile,
    ]);
    expect(pair.before.skillMarkdown).toBe('a');
    expect(pair.after.skillMarkdown).toBe('b');
    expect(pair.diff.skillMarkdownChanged).toBe(true);
    expect(pair.diff.scripts.added).toEqual(['new.py']);
    expect(pair.diff.scripts.removed).toEqual(['old.py']);
    expect(pair.after.scripts?.['new.py']).toBe('x');
    expect(pair.before.scripts?.['old.py']).toBe('y');
  });
});

describe('StepEditSkillDiff B2 excerpt semantics (Issue #147 P1-6)', () => {
  it('always labels the B2 diff as a 4000-char excerpt summary', () => {
    const html = renderToStaticMarkup(
      <StepEditSkillDiff source="failure_diagnosis" files={files} />,
    );
    expect(html).toContain('data-step-edit-excerpt-note="true"');
    expect(html).toContain('差异摘要预览（单文件最多展示 4000 字符）');
    expect(html).not.toContain('data-step-edit-excerpt-truncated="true"');
  });

  it('highlights files whose excerpt hits the 4000-char cap without hardcoded colors', () => {
    const long = 'x'.repeat(4000);
    const html = renderToStaticMarkup(
      <StepEditSkillDiff
        source="failure_diagnosis"
        files={[
          { path: 'SKILL.md', change: 'modified', beforeExcerpt: 'a', afterExcerpt: long },
          { path: 'scripts/collect.py', change: 'modified', beforeExcerpt: 'b', afterExcerpt: 'c' },
        ]}
      />,
    );
    expect(html).toContain('data-step-edit-excerpt-truncated="true"');
    expect(html).toContain('SKILL.md');
    expect(html).toContain('bg-stale-soft');
    expect(html).toContain('text-stale-ink');
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}/u);
  });

  it('reports exactly which files are truncated', () => {
    expect(
      truncatedExcerptPaths([
        { path: 'SKILL.md', change: 'modified', beforeExcerpt: 'a', afterExcerpt: 'y'.repeat(4001) },
        { path: 'scripts/a.py', change: 'modified', beforeExcerpt: 'b', afterExcerpt: 'c' },
      ]),
    ).toEqual(['SKILL.md']);
  });
});

describe('StepEditSkillDiff B1 discriminated input (Issue #147 P2-3)', () => {
  it('renders a B1 snapshot pair without a precomputed diff (no unsafe cast)', () => {
    const html = renderToStaticMarkup(
      <StepEditSkillDiff
        source="manual"
        before={{ skillMarkdown: '# old', scripts: {} }}
        after={{ skillMarkdown: '# new', scripts: {} }}
      />,
    );
    expect(html).toContain('data-step-edit-skill-diff="manual"');
    expect(html).toContain('data-skill-package-diff="true"');
    expect(html).not.toContain('data-step-edit-excerpt-note="true"');
  });

  it('exports a standalone source badge reusable by the drawer header', () => {
    const html = renderToStaticMarkup(<StepEditSourceBadge source="manual" />);
    expect(html).toContain('data-step-edit-diff-source="manual"');
    expect(html).toContain('AI 指令修改');
  });
});
