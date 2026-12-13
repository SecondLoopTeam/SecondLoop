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
