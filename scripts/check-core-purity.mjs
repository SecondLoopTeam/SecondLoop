#!/usr/bin/env node
// packages/core must stay runnable on workerd: any Node builtin import or
// node-only package would break the cloud adapter at build time, not at runtime.
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const CORE_SRC = fileURLToPath(new URL('../packages/core/src', import.meta.url));
const NODE_BUILTIN = /^(node:|assert$|buffer$|child_process$|crypto$|dgram$|dns$|events$|fs$|http$|http2$|https$|net$|os$|path$|perf_hooks$|process$|querystring$|readline$|repl$|stream$|string_decoder$|timers$|tls$|tty$|url$|util$|v8$|vm$|worker_threads$|zlib$)/;
const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s[^'"`]*?from\s*['"]([^'"]+)['"]/g;
const REQUIRE_RE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    // Test files are dev-only and never bundled into the package, so their vitest
    // import is not a runtime dependency. The shipped sources stay restricted.
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) yield path;
  }
}

const violations = [];
for await (const file of walk(CORE_SRC)) {
  const source = await readFile(file, 'utf8');
  for (const re of [IMPORT_RE, REQUIRE_RE]) {
    re.lastIndex = 0;
    for (const match of source.matchAll(re)) {
      const specifier = match[1];
      if (NODE_BUILTIN.test(specifier)) {
        violations.push(`${relative(CORE_SRC, file)}: imports Node builtin '${specifier}'`);
      } else if (!specifier.startsWith('.')) {
        violations.push(`${relative(CORE_SRC, file)}: imports external package '${specifier}'`);
      }
    }
  }
}

if (violations.length > 0) {
  console.error('packages/core purity check failed — no Node builtins or external packages allowed:');
  for (const violation of violations) console.error(`  ${violation}`);
  process.exit(1);
}
console.log('packages/core purity check passed');
