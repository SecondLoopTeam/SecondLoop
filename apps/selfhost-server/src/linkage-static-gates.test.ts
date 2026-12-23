import { describe, expect, it } from 'vitest';
import { evaluateStaticGates } from './skill-evolve-guard.js';

describe('evaluateStaticGates (Issue #83 2A fast pre-write gate)', () => {
  it('passes a clean script', async () => {
    const failures = await evaluateStaticGates({
      skillMarkdown: '# Report\n生成报告',
      scripts: { 'build_report.mjs': "const rows = []; process.stdout.write(JSON.stringify(rows));" },
    });
    expect(failures).toEqual([]);
  });

  it('rejects a syntax error before anything is written', async () => {
    const failures = await evaluateStaticGates({
      skillMarkdown: '# Report',
      scripts: { 'build_report.mjs': 'const broken = ;' },
    });
    expect(failures.some((failure) => failure.gate === 'syntax' && failure.script === 'build_report.mjs')).toBe(true);
  });

  it('rejects a credential-shaped literal in a script', async () => {
    const failures = await evaluateStaticGates({
      skillMarkdown: '# Report',
      scripts: { 'build_report.mjs': "const header = 'Bearer ABCDEFGHIJKLMNOPQRSTUVWX012345';" },
    });
    expect(failures.some((failure) => failure.gate === 'sensitive')).toBe(true);
  });
});
