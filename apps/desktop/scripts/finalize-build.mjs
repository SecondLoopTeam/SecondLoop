import { existsSync, readdirSync, readFileSync, renameSync, rmSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(desktopRoot, 'dist');
const preloadSource = join(desktopRoot, 'src', 'preload.cjs');
const preloadTarget = join(dist, 'preload.cjs');

if (!existsSync(join(dist, 'main.js'))) {
  throw new Error('build failed: dist/main.js was not emitted by tsc');
}
if (!existsSync(preloadSource)) {
  throw new Error('build failed: src/preload.cjs is missing');
}

// Remove test artefacts emitted by `tsc -p tsconfig.json` (tests are excluded from shipping).
for (const entry of readdirSync(dist)) {
  if (/\.test\.(?:js|js\.map|d\.ts|d\.ts\.map)$/u.test(entry)) {
    rmSync(join(dist, entry), { force: true });
  }
}

copyFileSync(preloadSource, preloadTarget);

const preloadCode = readFileSync(preloadTarget, 'utf8');
if (/^\s*(?:import|export)\s/mu.test(preloadCode)) {
  throw new Error('build failed: dist/preload.cjs contains ESM import/export syntax');
}
const requiredModules = [...preloadCode.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/gu)].map(
  (match) => match[1],
);
if (requiredModules.length === 0 || requiredModules.some((name) => name !== 'electron')) {
  throw new Error(
    `build failed: dist/preload.cjs may only require 'electron', found ${JSON.stringify(requiredModules)}`,
  );
}

console.log('desktop build finalized: dist/main.js + dist/preload.cjs');
