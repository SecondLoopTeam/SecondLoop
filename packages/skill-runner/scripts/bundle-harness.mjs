#!/usr/bin/env node
/**
 * Build `dist/harness.js` for the standalone sandbox harness.
 *
 * The previous build shelled out to `../../apps/sandbox-image/node_modules/.bin/esbuild`,
 * which breaks under filtered installs, Windows `cmd` shims, or when `apps/sandbox-image` is
 * removed. This script resolves the public `esbuild` Node API with `createRequire` in a
 * stable order — this package first, then the long-lived `apps/selfhost-server`, then the
 * workspace root — so no shell path or shim is involved and no lockfile change is needed.
 *
 * The bundle is fully self-contained (all `@earendil-works/*` and `@secondloop/core` code is
 * inlined) so a clean Node 22 can run `node dist/harness.js` with no `node_modules`.
 */
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, '..');
const repoRoot = resolve(packageRoot, '..', '..');

const resolvers = [
  ['@secondloop/skill-runner', createRequire(import.meta.url)],
  [
    '@secondloop/selfhost-server',
    createRequire(resolve(repoRoot, 'apps/selfhost-server/package.json')),
  ],
  ['workspace root', createRequire(resolve(repoRoot, 'package.json'))],
];

async function loadEsbuild() {
  for (const [label, requireFrom] of resolvers) {
    try {
      const resolved = requireFrom.resolve('esbuild');
      const imported = await import(pathToFileURL(resolved).href);
      const esbuild = imported.build !== undefined ? imported : imported.default;
      if (esbuild !== undefined && typeof esbuild.build === 'function') {
        console.log(`[bundle-harness] using esbuild from ${label}`);
        return esbuild;
      }
    } catch {
      // Not resolvable from this base; try the next one.
    }
  }
  throw new Error(
    'bundle-harness: could not resolve the `esbuild` package from skill-runner, ' +
      'apps/selfhost-server, or the workspace root. ' +
      'Ensure the workspace dependencies are installed (see issue #187).',
  );
}

const esbuild = await loadEsbuild();
await mkdir(resolve(packageRoot, 'dist'), { recursive: true });
await esbuild.build({
  entryPoints: [resolve(packageRoot, 'src/main.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: resolve(packageRoot, 'dist/harness.js'),
  logLevel: 'warning',
});
console.log('[bundle-harness] wrote dist/harness.js');
