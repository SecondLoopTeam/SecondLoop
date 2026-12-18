import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The ambiguous Chinese phrase that used to describe editing the workflow read as "edit an
 * image" — wrong for a feature that edits the whole graph. It was replaced everywhere with
 * "修改工作流". This scans the shipped UI sources and the UX-audit flows so a stray copy
 * cannot creep back in through a new button or a renamed step.
 *
 * The forbidden string is spelled with escapes so this guard file itself never trips a grep
 * for it.
 */
const FORBIDDEN = '\u6539\u56fe';

/**
 * User-visible English engineering phrases that must not reach the shipped UI. They are
 * matched as exact phrases (with the surrounding JSX/quote delimiters) so a comment or an
 * identifier that merely mentions "Tidy Up" does not trip the guard — only a rendered string
 * literal or JSX text does.
 *
 * Each phrase is spelled with the delimiters it must appear with: `>…<` for JSX text,
 * `'…'`/`"…"` for a string literal. `Run #` is barred only as rendered text because the top
 * bar's run badge was localized to `第 N 次`; `run-state.ts` no longer emits it.
 */
const FORBIDDEN_ENGLISH = [
  '>Tidy Up<',
  "'Tidy Up'",
  '"Tidy Up"',
  '>Run Replay<',
  "'Run Replay'",
  '>Run #<',
];

const ROOTS = [
  fileURLToPath(new URL('.', import.meta.url)),
  fileURLToPath(new URL('../../../packages/ui-canvas/src', import.meta.url)),
  fileURLToPath(new URL('../../../.ux-audit/flows', import.meta.url)),
];

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) files.push(...walk(path));
    else if (/\.(tsx?|json)$/u.test(entry)) files.push(path);
  }
  return files;
}

describe('the retired ambiguous phrase', () => {
  it('appears in no UI source or audit flow', () => {
    const offenders: string[] = [];
    for (const root of ROOTS) {
      for (const file of walk(root)) {
        if (file.endsWith('no-gai-tu.test.ts')) continue;
        if (readFileSync(file, 'utf8').includes(FORBIDDEN)) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('user-visible English engineering words', () => {
  it('never appear as rendered text or string literals in the UI', () => {
    // Only the two shipped source trees; the guard scans `.tsx` because that is where
    // user-visible text is written. The guard file itself is excluded by name.
    const offenders: string[] = [];
    for (const root of [ROOTS[0]!, ROOTS[1]!]) {
      for (const file of walk(root)) {
        if (!file.endsWith('.tsx')) continue;
        if (file.endsWith('no-gai-tu.test.ts')) continue;
        const source = readFileSync(file, 'utf8');
        for (const phrase of FORBIDDEN_ENGLISH) {
          if (source.includes(phrase)) offenders.push(`${file} :: ${phrase}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
