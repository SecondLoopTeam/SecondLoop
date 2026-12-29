import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FACTORY_MODULE_DIR, runnerEntryCandidatesFor } from './sandbox.js';

/**
 * P1-8: the factory must locate `packages/skill-runner/dist/harness.js` from BOTH the
 * source layout (`apps/selfhost-server/src/factories/`) and the bundled layout
 * (`apps/selfhost-server/dist/`). These tests build throwaway trees for each layout and
 * confirm the candidate probe finds the harness — and that the live module dir resolves it.
 */

const cleanups: string[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeLayout(moduleDirRelative: string): Promise<{ root: string; moduleDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'sl-factory-layout-'));
  cleanups.push(root);
  const harnessDir = join(root, 'packages', 'skill-runner', 'dist');
  await mkdir(harnessDir, { recursive: true });
  await writeFile(join(harnessDir, 'harness.js'), '// harness\n', 'utf8');
  const moduleDir = join(root, moduleDirRelative);
  await mkdir(moduleDir, { recursive: true });
  return { root, moduleDir };
}

describe('runnerEntryCandidatesFor', () => {
  it('finds packages/skill-runner/dist/harness.js from the source-checkout layout', async () => {
    const { root, moduleDir } = await makeLayout(join('apps', 'selfhost-server', 'src', 'factories'));
    const expected = resolve(root, 'packages', 'skill-runner', 'dist', 'harness.js');
    const candidates = runnerEntryCandidatesFor(moduleDir);
    const hit = candidates.find((candidate) => existsSync(candidate));
    expect(hit).toBe(expected);
  });

  it('finds packages/skill-runner/dist/harness.js from the bundled dist/ layout', async () => {
    const { root, moduleDir } = await makeLayout(join('apps', 'selfhost-server', 'dist'));
    const expected = resolve(root, 'packages', 'skill-runner', 'dist', 'harness.js');
    const candidates = runnerEntryCandidatesFor(moduleDir);
    const hit = candidates.find((candidate) => existsSync(candidate));
    expect(hit).toBe(expected);
  });

  it('resolves the real harness from this repository module dir', () => {
    const candidates = runnerEntryCandidatesFor(FACTORY_MODULE_DIR);
    expect(candidates.some((candidate) => existsSync(candidate))).toBe(true);
  });
});
