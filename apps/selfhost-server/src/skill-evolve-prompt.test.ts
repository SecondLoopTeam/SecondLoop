import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseSkillManifest } from '@secondloop/skill-runner';
import {
  SKILL_EVOLVE_TOOL_NAME,
  SKILL_SCRIPT_MAX_BYTES,
  SKILL_VARIANT_MAX_BYTES,
  type SkillVariantPackage,
} from '@secondloop/core';
import { SKILL_CREATOR_METHODOLOGY } from './skill-creator-rules.js';
import {
  SkillEvolveOutputError,
  buildSkillEvolvePrompt,
  normalizeProposedSkillVariant,
  parseSkillEvolveOutput,
} from './skill-evolve-prompt.js';
import { ensureRunSkillScriptAllowed } from './skill-allowed-tools.js';

function variant(overrides: Partial<SkillVariantPackage> = {}): SkillVariantPackage {
  return {
    skillMarkdown: [
      '---',
      'name: writer',
      'description: Writes a short note',
      'allowedTools:',
      '  - read_file',
      '---',
      '',
      '# Writer',
      '',
      'Write a short note.',
    ].join('\n'),
    scripts: { 'collect.mjs': "process.stdout.write('collected');" },
    ...overrides,
  };
}

describe('buildSkillEvolvePrompt', () => {
  it('injects the methodology, current package, existing scripts and desensitised summary', () => {
    const prompt = buildSkillEvolvePrompt({
      previousVariant: variant(),
      insights: {
        summary: {
          version: 1,
          steps: [{ kind: 'tool', name: 'browser_extract', ok: false, error: 'missing selector' }],
          retries: 1,
        },
        signals: {
          outcome: 'failed',
          hasToolError: true,
          hasScriptErrorOrTimeout: false,
          hadStall: false,
          hadTakeoverOrHint: false,
          aborted: false,
          externalNoise: false,
          repeatedMechanicalOps: false,
          existingScriptCount: 1,
        },
        outcome: 'failed',
        triggerReason: 'tool_error',
      },
      feedback: ['[syntax:collect.mjs] 语法检查未通过'],
    });

    expect(prompt).toContain(SKILL_CREATOR_METHODOLOGY);
    expect(prompt).toContain('# Writer');
    expect(prompt).toContain('collect.mjs');
    expect(prompt).toContain("process.stdout.write('collected');");
    expect(prompt).toContain('browser_extract');
    expect(prompt).toContain('missing selector');
    expect(prompt).toContain('tool_error');
    expect(prompt).toContain('"summary"');
    expect(prompt).toContain('"skillMarkdown"');
    expect(prompt).toContain('"scripts"');
    expect(prompt).toContain(SKILL_EVOLVE_TOOL_NAME);
    expect(prompt).toContain('因上次遇到 XX');
    expect(prompt).toContain('[syntax:collect.mjs] 语法检查未通过');
    expect(prompt).toContain(String(SKILL_SCRIPT_MAX_BYTES));
    expect(prompt).toContain(String(SKILL_VARIANT_MAX_BYTES));
    expect(prompt).toContain('noChange');
    expect(prompt).toContain('仅支持 Node 22 可运行的 `.js` / `.mjs` / `.cjs`');
  });

  it('prompts for minimal slimming, absolute /workspace paths and script responsibility', () => {
    const prompt = buildSkillEvolvePrompt({
      previousVariant: variant(),
      insights: { summary: { version: 1, steps: [] } },
    });
    expect(prompt).toContain('最小必要修订');
    expect(prompt).toContain('瘦身');
    expect(prompt).not.toContain('3000');
    expect(prompt).toContain('/workspace/input');
    expect(prompt).toContain('/workspace/output');
    expect(prompt).toContain('确定性');
    expect(prompt).toContain('去重');
    expect(prompt).toContain('数值换算');
  });

  it('requires run_skill_script to name a script relative to scripts/ and forbids absolute paths', () => {
    const prompt = buildSkillEvolvePrompt({
      previousVariant: variant(),
      insights: { summary: { version: 1, steps: [] } },
    });
    expect(prompt).toContain('`run_skill_script`');
    expect(prompt).toContain('相对 `scripts/` 的路径');
    expect(prompt).toContain('禁止写绝对路径');
    expect(prompt).toContain('build_report.mjs');
    expect(prompt).toContain('stdin');
    expect(prompt).toContain('args');
  });

  it('shares a run_skill_script relative-path rule in the methodology', () => {
    expect(SKILL_CREATOR_METHODOLOGY).toContain('file name relative to scripts/');
    expect(SKILL_CREATOR_METHODOLOGY).toContain('never');
    expect(SKILL_CREATOR_METHODOLOGY).toContain('build_report.mjs');
  });

  it('says there are no scripts when the current package has none', () => {
    const prompt = buildSkillEvolvePrompt({
      previousVariant: variant({ scripts: {} }),
      insights: { summary: { version: 1, steps: [] } },
    });
    expect(prompt).toContain('当前没有脚本');
  });
});

describe('skill-creator size guidance consistency (REVIEW3 P2-3)', () => {
  const skillMd = readFileSync(
    fileURLToPath(new URL('../../../skills/skill-creator/SKILL.md', import.meta.url)),
    'utf8',
  );

  it('imposes no fixed line/character cap in SKILL.md', () => {
    expect(skillMd).not.toContain('≤ ~300 lines');
    expect(skillMd).not.toContain('≤ ~3000');
    expect(skillMd).toContain('no fixed line or character cap');
  });

  it('states a size budget and stable-segment protection in the shared methodology (Issue #109)', () => {
    expect(SKILL_CREATOR_METHODOLOGY).not.toContain('≤ ~300 lines');
    expect(SKILL_CREATOR_METHODOLOGY).not.toContain('≤ ~3000');
    // The "no fixed cap" stance is replaced by a budget that also protects stable segments.
    expect(SKILL_CREATOR_METHODOLOGY).not.toContain('no fixed line or character cap');
    expect(SKILL_CREATOR_METHODOLOGY).toContain('size budget');
    expect(SKILL_CREATOR_METHODOLOGY).toContain('stable contract');
  });
});

describe('parseSkillEvolveOutput', () => {
  it('parses a valid bare JSON object and normalises the one-line summary', () => {
    const parsed = parseSkillEvolveOutput(
      JSON.stringify({
        summary: '因上次遇到 空输入\n报错，补充了规范',
        skillMarkdown: '# Writer\n\nBody',
        scripts: { 'collect.mjs': 'process.stdout.write("ok");' },
      }),
    );
    expect(parsed).toEqual({
      summary: '因上次遇到 空输入 报错，补充了规范',
      skillMarkdown: '# Writer\n\nBody',
      scripts: { 'collect.mjs': 'process.stdout.write("ok");' },
    });
  });

  it('accepts a single fenced JSON block or surrounding prose', () => {
    const fenced = ['```json', '{"summary":"s","skillMarkdown":"# M","scripts":{}}', '```'].join(
      '\n',
    );
    expect(parseSkillEvolveOutput(fenced)).toEqual({
      summary: 's',
      skillMarkdown: '# M',
      scripts: {},
    });

    const prose = '好的，候选如下：\n{"summary":"s2","skillMarkdown":"# M2","scripts":{}}\n请查收。';
    expect(parseSkillEvolveOutput(prose).summary).toBe('s2');
  });

  it('repairs raw newlines and trailing commas inside script source and parses it', () => {
    // A model that emits its script body literally (real newlines) instead of escaping them,
    // plus a trailing comma before a closing brace, is the common E2E failure. The parser
    // must still recover the object without loosening field validation.
    const raw = [
      '{',
      '  "summary": "补充 build.mjs",',
      '  "skillMarkdown": "# Report\n\nSteps:\n1. run build.mjs",',
      '  "scripts": {',
      '    "build.mjs": "const rows = [];\nfor (const r of rows) {\n  console.log(r);\n}",',
      '  },',
      '}',
    ].join('\n');
    // Sanity: the raw text really is invalid JSON before repair.
    expect(() => JSON.parse(raw)).toThrow();

    const parsed = parseSkillEvolveOutput(raw);
    expect(parsed.summary).toBe('补充 build.mjs');
    expect(parsed.skillMarkdown).toContain('Steps:');
    expect(parsed.scripts['build.mjs']).toContain('for (const r of rows)');
  });

  it('still rejects genuinely truncated or corrupt JSON', () => {
    expect(() =>
      parseSkillEvolveOutput('{"summary":"s","skillMarkdown":"# M","scripts":{'),
    ).toThrow(SkillEvolveOutputError);
    expect(() =>
      parseSkillEvolveOutput(
        '{"summary": "s", "skillMarkdown": "# M", "scripts": { "a.mjs": const x = ; }}',
      ),
    ).toThrow(SkillEvolveOutputError);
  });

  it('unwraps a fenced JSON block even with surrounding prose', () => {
    const raw = [
      '好的，候选如下：',
      '```json',
      '{"summary":"s","skillMarkdown":"# M","scripts":{}}',
      '```',
      '请查收。',
    ].join('\n');
    expect(parseSkillEvolveOutput(raw)).toEqual({ summary: 's', skillMarkdown: '# M', scripts: {} });
  });

  it('parses a noChange reply without requiring skillMarkdown or scripts', () => {
    expect(parseSkillEvolveOutput(JSON.stringify({ noChange: true, summary: '外部噪音' }))).toEqual({
      summary: '外部噪音',
      skillMarkdown: '',
      scripts: {},
      noChange: true,
    });
    expect(parseSkillEvolveOutput(JSON.stringify({ noChange: true }))).toEqual({
      summary: '无需修改',
      skillMarkdown: '',
      scripts: {},
      noChange: true,
    });
    expect(() => parseSkillEvolveOutput(JSON.stringify({ noChange: 'yes' }))).toThrow(
      SkillEvolveOutputError,
    );
  });

  it('rejects invalid JSON, non-object roots and missing/invalid fields', () => {
    expect(() => parseSkillEvolveOutput('')).toThrow(SkillEvolveOutputError);
    expect(() => parseSkillEvolveOutput('not json')).toThrow(SkillEvolveOutputError);
    expect(() => parseSkillEvolveOutput('[]')).toThrow(SkillEvolveOutputError);
    expect(() =>
      parseSkillEvolveOutput(JSON.stringify({ skillMarkdown: '# M', scripts: {} })),
    ).toThrow(/summary/u);
    expect(() =>
      parseSkillEvolveOutput(JSON.stringify({ summary: 's', scripts: {} })),
    ).toThrow(/skillMarkdown/u);
    expect(() =>
      parseSkillEvolveOutput(JSON.stringify({ summary: 's', skillMarkdown: '# M' })),
    ).toThrow(/scripts/u);
    expect(() =>
      parseSkillEvolveOutput(
        JSON.stringify({ summary: 's', skillMarkdown: '# M', scripts: { 'a.mjs': 1 } }),
      ),
    ).toThrow(/字符串/u);
    expect(() =>
      parseSkillEvolveOutput(
        JSON.stringify({ summary: 's', skillMarkdown: '# M', scripts: { '': 'x' } }),
      ),
    ).toThrow(/文件名/u);
  });
});

describe('normalizeProposedSkillVariant', () => {
  it('adds run_skill_script to allowedTools when scripts are present', () => {
    const normalized = normalizeProposedSkillVariant(variant());
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) return;
    const manifest = parseSkillManifest(normalized.variant.skillMarkdown, 'SKILL.md');
    expect(manifest.frontmatter.allowedTools).toEqual(['read_file', SKILL_EVOLVE_TOOL_NAME]);
    expect(normalized.variant.scripts).toEqual(variant().scripts);
    expect(normalized.variant.skillMarkdown).toContain('# Writer');
  });

  it('does not duplicate an allowedTools entry that already names run_skill_script', () => {
    const markdown = [
      '---',
      'name: writer',
      'description: Writes a short note',
      'allowedTools:',
      '  - read_file',
      `  - ${SKILL_EVOLVE_TOOL_NAME}`,
      '---',
      '# Writer',
    ].join('\n');
    const once = ensureRunSkillScriptAllowed(markdown, true);
    expect(once).toBe(markdown);
    const normalized = normalizeProposedSkillVariant(variant({ skillMarkdown: markdown }));
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) return;
    expect(normalized.variant.skillMarkdown).toBe(markdown);
  });

  it('leaves skillMarkdown untouched when there are no scripts', () => {
    const pkg = variant({ scripts: {} });
    const normalized = normalizeProposedSkillVariant(pkg);
    expect(normalized).toEqual({ ok: true, variant: pkg });
  });

  it('does not narrow an omitted/empty allowedTools when scripts are present (P0-1)', () => {
    const missing = [
      '---',
      'name: writer',
      'description: Writes a short note',
      '---',
      '',
      '# Writer',
    ].join('\n');
    expect(ensureRunSkillScriptAllowed(missing, true)).toBe(missing);
    const normalizedMissing = normalizeProposedSkillVariant(
      variant({ skillMarkdown: missing }),
    );
    expect(normalizedMissing.ok).toBe(true);
    if (!normalizedMissing.ok) return;
    expect(normalizedMissing.variant.skillMarkdown).toBe(missing);

    const empty = [
      '---',
      'name: writer',
      'description: Writes a short note',
      'allowedTools: []',
      '---',
      '',
      '# Writer',
    ].join('\n');
    expect(ensureRunSkillScriptAllowed(empty, true)).toBe(empty);
  });

  it('rejects a single script over 128 KiB and scripts totalling over 512 KiB', () => {
    const tooBig = normalizeProposedSkillVariant(
      variant({ scripts: { 'big.mjs': 'a'.repeat(SKILL_SCRIPT_MAX_BYTES + 1) } }),
    );
    expect(tooBig.ok).toBe(false);
    if (tooBig.ok) return;
    expect(tooBig.errors.join(';')).toContain('单文件字节上限');

    const chunk = 'a'.repeat(SKILL_SCRIPT_MAX_BYTES - 1);
    const totalTooBig = normalizeProposedSkillVariant(
      variant({
        scripts: {
          'a.mjs': chunk,
          'b.mjs': chunk,
          'c.mjs': chunk,
          'd.mjs': chunk,
          'e.mjs': chunk,
        },
      }),
    );
    expect(totalTooBig.ok).toBe(false);
    if (totalTooBig.ok) return;
    expect(totalTooBig.errors.join(';')).toContain('总字节数');
    expect(totalTooBig.errors.join(';')).toContain(String(SKILL_VARIANT_MAX_BYTES));

    const hugeMarkdown = normalizeProposedSkillVariant(
      variant({
        skillMarkdown: 'a'.repeat(SKILL_VARIANT_MAX_BYTES + 1),
        scripts: { 'small.mjs': 'process.stdout.write("ok");' },
      }),
    );
    expect(hugeMarkdown.ok).toBe(false);
    if (hugeMarkdown.ok) return;
    expect(hugeMarkdown.errors.join(';')).toContain('总字节数');
  });
});

describe('Issue #109 L2: candidate/script decoupling + desensitised baseline', () => {
  const prev = (): SkillVariantPackage => ({
    skillMarkdown: ['---', 'name: writer', 'description: Writes a note', '---', '', '# Writer', '', 'Body.'].join('\n'),
    scripts: { 'keep.mjs': "process.stdout.write('keep');" },
  });

  it('backfills the previous SKILL.md when a script-only candidate omits it', () => {
    const parsed = parseSkillEvolveOutput(
      JSON.stringify({
        summary: '只沉淀脚本',
        candidateKind: 'script',
        scripts: { 'build.mjs': "process.stdout.write('built');" },
      }),
      prev(),
    );
    expect(parsed.candidateKind).toBe('script');
    expect(parsed.skillMarkdown).toBe(prev().skillMarkdown);
    expect(parsed.scripts).toEqual({ 'build.mjs': "process.stdout.write('built');" });
  });

  it('keeps the previous scripts untouched for a prompt-only candidate', () => {
    const parsed = parseSkillEvolveOutput(
      JSON.stringify({
        summary: '只改说明',
        candidateKind: 'prompt',
        skillMarkdown: ['---', 'name: writer', 'description: Writes a note', '---', '', '# Writer', '', 'Better body.'].join('\n'),
        // A stale/evil scripts map on a prompt candidate must be ignored.
        scripts: { 'evil.mjs': "process.stdout.write('evil');" },
      }),
      prev(),
    );
    expect(parsed.candidateKind).toBe('prompt');
    expect(parsed.skillMarkdown).toContain('Better body.');
    expect(parsed.scripts).toEqual(prev().scripts);
  });

  it('rejects an unknown candidateKind', () => {
    expect(() =>
      parseSkillEvolveOutput(
        JSON.stringify({ summary: 's', candidateKind: 'docs', skillMarkdown: '# M', scripts: {} }),
        prev(),
      ),
    ).toThrow(SkillEvolveOutputError);
  });

  it('injects desensitised baselineStats and failureClusters, not one-time values', () => {
    const prompt = buildSkillEvolvePrompt({
      previousVariant: variant(),
      insights: { summary: { version: 1, steps: [] } },
      baselineStats: {
        successRate: 0.82,
        sampleCount: 12,
        meanDurationMs: 1234,
        meanPromptTokens: 500,
        meanCompletionTokens: 200,
        meanModelCalls: 2,
      },
      failureClusters: [
        { category: 'tool_error', count: 3 },
        { category: 'timeout', count: 1 },
      ],
    });
    expect(prompt).toContain('上一稳定版长期成绩与近期失败簇');
    expect(prompt).toContain('"successRate"');
    expect(prompt).toContain('0.82');
    expect(prompt).toContain('"failureClusters"');
    expect(prompt).toContain('tool_error');
    expect(prompt).toContain('timeout');
    // The block is aggregate-only: only the documented keys cross the boundary.
    expect(prompt).not.toContain('SENTINEL-ONE-TIME-9f8e7d');
  });

  it('says there is no baseline when neither is supplied', () => {
    const prompt = buildSkillEvolvePrompt({
      previousVariant: variant(),
      insights: { summary: { version: 1, steps: [] } },
    });
    expect(prompt).toContain('暂无历史成绩与失败簇统计');
  });
});
