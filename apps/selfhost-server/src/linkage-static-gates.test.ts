import { describe, expect, it } from 'vitest';
import { evaluateStaticGates } from './skill-evolve-guard.js';

const validMarkdown = (body: string): string =>
  ['---', 'name: report-writer', 'description: 生成报告', '---', '', body].join('\n');

describe('evaluateStaticGates (Issue #83 2A fast pre-write gate)', () => {
  it('passes a clean script', async () => {
    const failures = await evaluateStaticGates({
      skillMarkdown: validMarkdown('# Report\n生成报告'),
      scripts: { 'build_report.mjs': "const rows = []; process.stdout.write(JSON.stringify(rows));" },
    });
    expect(failures).toEqual([]);
  });

  it('rejects a syntax error before anything is written', async () => {
    const failures = await evaluateStaticGates({
      skillMarkdown: validMarkdown('# Report'),
      scripts: { 'build_report.mjs': 'const broken = ;' },
    });
    expect(failures.some((failure) => failure.gate === 'syntax' && failure.script === 'build_report.mjs')).toBe(true);
  });

  it('rejects a credential-shaped literal in a script', async () => {
    const failures = await evaluateStaticGates({
      skillMarkdown: validMarkdown('# Report'),
      scripts: { 'build_report.mjs': "const header = 'Bearer ABCDEFGHIJKLMNOPQRSTUVWX012345';" },
    });
    expect(failures.some((failure) => failure.gate === 'sensitive')).toBe(true);
  });
});

describe('evaluateStaticGates structural limits (Issue #83 2A)', () => {
  it('rejects a .sh executable script', async () => {
    const failures = await evaluateStaticGates({ skillMarkdown: validMarkdown('# R'), scripts: { 'run.sh': 'echo hi' } });
    expect(failures.some((failure) => failure.gate === 'syntax' && failure.script === 'run.sh')).toBe(true);
  });

  it('rejects a single script over the 128KiB per-file limit', async () => {
    const big = `// ${'x'.repeat(128 * 1024)}`;
    const failures = await evaluateStaticGates({ skillMarkdown: validMarkdown('# R'), scripts: { 'big.mjs': big } });
    expect(failures.some((failure) => failure.gate === 'syntax' && failure.script === 'big.mjs')).toBe(true);
  });

  it('rejects a package over the 512KiB total limit', async () => {
    const chunk = `// ${'y'.repeat(110 * 1024)}`;
    const scripts: Record<string, string> = {};
    for (let index = 0; index < 5; index += 1) scripts[`f${index}.mjs`] = chunk;
    const failures = await evaluateStaticGates({ skillMarkdown: validMarkdown('# R'), scripts });
    expect(failures.some((failure) => failure.gate === 'syntax')).toBe(true);
  });
});
