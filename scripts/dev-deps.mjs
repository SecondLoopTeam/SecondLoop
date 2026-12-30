#!/usr/bin/env node
/**
 * Makes sure this checkout has the dependencies `dev-local` is about to use.
 *
 * A linked worktree starts with no `node_modules` at all, and running `pnpm install`
 * there is the *fast* path, not the slow one: pnpm hard-links from the global content
 * store, so a fresh worktree materialises in about ten seconds with no network traffic.
 * Copying the main checkout's tree instead would be slower and would go stale the moment
 * either side's lockfile moved, so this deliberately does not do that.
 *
 * What it does instead is decide whether an install is needed at all. The fingerprint is
 * the lockfile digest, written next to the tree it describes; a worktree whose lockfile
 * matches the installed tree skips the install entirely, which is what makes repeated
 * `pixi run dev-local` cheap.
 */

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveElectronBinary } from './dev-local-lib.mjs';

const run = promisify(execFile);

const ROOT = process.cwd();
const STAMP = join(ROOT, 'node_modules', '.secondloop-lock');
const LOCKFILES = ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json'];

async function digest() {
  const hash = createHash('sha256');
  for (const name of LOCKFILES) {
    const text = await readFile(join(ROOT, name), 'utf8').catch(() => '');
    hash.update(`${name}\n${text}\n`);
  }
  return hash.digest('hex');
}

async function exists(path) {
  return (await stat(path).catch(() => null)) !== null;
}

const wanted = await digest();

if (await exists(join(ROOT, 'node_modules'))) {
  const recorded = await readFile(STAMP, 'utf8').catch(() => '');
  if (recorded.trim() === wanted) {
    let electronReady = true;
    try {
      resolveElectronBinary({ root: ROOT });
    } catch {
      electronReady = false;
    }
    if (electronReady) {
      console.log('[setup] dependencies are current');
    } else {
      console.log(
        '[setup] dependencies are current, but the Electron binary is missing; dev-web still works and dev-local will print repair steps',
      );
    }
    process.exit(0);
  }
  console.log('[setup] lockfile changed since the last install');
} else {
  console.log('[setup] no node_modules in this checkout');
}

console.log('[setup] running pnpm install (hard-links from the global store)…');
try {
  // `--prefer-offline` keeps a warm store from waiting on the network; it still falls
  // back to the registry when something is genuinely missing.
  await run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
} catch (error) {
  console.error(`[setup] pnpm install failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

await writeFile(STAMP, `${wanted}\n`, 'utf8');
console.log('[setup] dependencies ready');
