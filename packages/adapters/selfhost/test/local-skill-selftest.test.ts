import { mkdtemp, readFile, readdir, realpath, rm, writeFile, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalSkillSelfTest } from '../src/local-skill-selftest.js';
import { isProcessAlive } from '../src/local-process-tree.js';

/**
 * Issue #182 local (no-Docker) skill self-test. Runs the real entrypoint with real Node
 * children: it proves the package check, `.sh` rejection, syntax+smoke, PATH independence,
 * manifest validation, replay symlink defence, and the whole-tree timeout — with an honest
 * note that a local child has no kernel network isolation.
 */

const SKILL_MD = ['---', 'name: fixture', 'description: a fixture skill', '---', '', 'body', ''].join(
  '\n',
);

function validate(markdown: string): void {
  if (!markdown.trimStart().startsWith('---')) {
    throw new Error('missing YAML frontmatter');
  }
}

let workdirRoot = '';

beforeEach(async () => {
  workdirRoot = await mkdtemp(join(tmpdir(), 'sl-selftest-root-'));
});

afterEach(async () => {
  await rm(workdirRoot, { recursive: true, force: true });
});

function runner(overrides: Partial<Parameters<typeof createLocalSkillSelfTest>[0]> = {}) {
  return createLocalSkillSelfTest({
    validateSkillMarkdown: (markdown) => validate(markdown),
    workdirRoot,
    ...overrides,
  });
}

function hasIsolationNote(checks: Array<{ script: string; message?: string }>): boolean {
  return checks.some(
    (check) => check.script === 'network-isolation' && (check.message ?? '').includes('断网隔离'),
  );
}

describe('createLocalSkillSelfTest', () => {
  it('fails immediately on invalid SKILL.md frontmatter (before running any script)', async () => {
    const result = await runner().run({
      skillMarkdown: '# no frontmatter here',
      scripts: {},
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').toContain('frontmatter');
    expect(result.checks.some((check) => check.phase === 'package' && !check.ok)).toBe(true);
    expect(hasIsolationNote(result.checks)).toBe(true);
  });

  it('rejects a .sh script (the runtime only spawns Node)', async () => {
    const result = await runner().run({
      skillMarkdown: SKILL_MD,
      scripts: { 'evil.sh': 'echo hi\n' },
    });
    expect(result.ok).toBe(false);
    expect(
      result.checks.some(
        (check) => check.phase === 'syntax' && !check.ok && (check.message ?? '').includes('Node'),
      ),
    ).toBe(true);
  });

  it('syntax-checks and smoke-runs .js/.mjs/.cjs scripts', async () => {
    const result = await runner().run({
      skillMarkdown: SKILL_MD,
      scripts: {
        'a.js': "console.log('a');\n",
        'b.mjs': "console.log('b');\n",
        'c.cjs': "console.log('c');\n",
      },
      replay: { stdin: 'payload' },
    });
    expect(result.ok).toBe(true);
    const syntaxOk = result.checks.filter((check) => check.phase === 'syntax' && check.ok);
    const smokeOk = result.checks.filter((check) => check.phase === 'smoke' && check.ok);
    expect(syntaxOk.length).toBeGreaterThanOrEqual(3);
    expect(smokeOk.length).toBeGreaterThanOrEqual(3);
    expect(hasIsolationNote(result.checks)).toBe(true);
  });

  it('fails a script with a syntax error', async () => {
    const result = await runner().run({
      skillMarkdown: SKILL_MD,
      scripts: { 'broken.js': 'const = ;\n' },
      replay: { stdin: 'payload' },
    });
    expect(result.ok).toBe(false);
    expect(result.checks.some((check) => check.phase === 'syntax' && !check.ok)).toBe(true);
  });

  it('runs successfully with an empty PATH (uses process.execPath, not a global node)', async () => {
    const originalPath = process.env['PATH'];
    process.env['PATH'] = '';
    try {
      const result = await runner().run({
        skillMarkdown: SKILL_MD,
        scripts: { 'a.js': "console.log('no-path');\n" },
        replay: { stdin: 'payload' },
      });
      expect(result.ok).toBe(true);
    } finally {
      process.env['PATH'] = originalPath;
    }
  }, 20_000);

  it('validates a produced manifest when required and fails when it is missing', async () => {
    const missing = await runner().run({
      skillMarkdown: SKILL_MD,
      scripts: { 'a.js': "console.log('no manifest');\n" },
      replay: { stdin: 'payload' },
      requireManifest: true,
    });
    expect(missing.ok).toBe(false);
    expect(
      missing.checks.some((check) => check.phase === 'manifest' && !check.ok),
    ).toBe(true);

    const present = await runner().run({
      skillMarkdown: SKILL_MD,
      scripts: {
        'a.js': [
          "const { writeFileSync, mkdirSync } = require('node:fs');",
          "const { join } = require('node:path');",
          'const ws = process.env.SECONDLOOP_WORKSPACE_DIR;',
          "mkdirSync(join(ws, 'output'), { recursive: true });",
          "writeFileSync(join(ws, 'output', 'out.txt'), 'ok');",
          "writeFileSync(join(ws, 'output', 'manifest.json'), JSON.stringify({ schemaVersion: 1, summary: 'done', artifacts: [{ relativePath: 'out.txt', type: 'text', mimeType: 'text/plain' }] }));",
        ].join('\n'),
      },
      replay: { stdin: 'payload' },
      requireManifest: true,
    });
    expect(present.ok).toBe(true);
    expect(present.checks.some((check) => check.phase === 'manifest' && check.ok)).toBe(true);
  }, 20_000);

  it('skips symlinks in replay input (no host-file read)', async () => {
    const replayDir = await mkdtemp(join(tmpdir(), 'sl-replay-'));
    try {
      await writeFile(join(replayDir, 'data.txt'), 'fine', 'utf8');
      const hostFile = join(workdirRoot, 'host-secret.txt');
      await writeFile(hostFile, 'SECRET-HOST-LINE', 'utf8');
      await symlink(hostFile, join(replayDir, 'leak.txt'));

      const result = await runner().run({
        skillMarkdown: SKILL_MD,
        scripts: {
          'scan.mjs': [
            "import { readdirSync, readFileSync } from 'node:fs';",
            "import { join } from 'node:path';",
            'const inputDir = join(process.env.SECONDLOOP_WORKSPACE_DIR, "input");',
            'let leaked = false;',
            'function walk(d) { for (const e of readdirSync(d, { withFileTypes: true })) { const full = join(d, e.name); if (e.isDirectory()) walk(full); else if (e.isFile()) { try { if (readFileSync(full, "utf8").includes("SECRET-HOST-LINE")) leaked = true; } catch {} } } }',
            'try { walk(inputDir); } catch {}',
            'if (leaked) process.exit(3);',
          ].join('\n'),
        },
        replay: { inputDir: replayDir },
      });
      expect(result.ok).toBe(true);
    } finally {
      await rm(replayDir, { recursive: true, force: true });
    }
  }, 20_000);

  it('fails without hanging when the Node executable does not exist', async () => {
    const result = await runner({ execPath: join(workdirRoot, 'does-not-exist-node') }).run({
      skillMarkdown: SKILL_MD,
      scripts: {},
    });
    expect(result.ok).toBe(false);
    expect(result.error ?? '').toContain('无法启动');
  }, 15_000);

  it('times out and tree-kills a script that spawned a grandchild', async () => {
    const grandchildPidFile = join(workdirRoot, 'selftest-grandchild.pid');
    const result = await runner({ timeoutMs: 1_500 }).run({
      skillMarkdown: SKILL_MD,
      scripts: {
        'hang.mjs': [
          "import { spawn } from 'node:child_process';",
          "import { writeFileSync } from 'node:fs';",
          "const gc = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });",
          `writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));`,
          'setInterval(() => {}, 1000);',
        ].join('\n'),
      },
      replay: { stdin: 'payload' },
    });
    expect(result.timedOut).toBe(true);
    expect(result.ok).toBe(false);

    const gcPid = Number.parseInt((await readFile(grandchildPidFile, 'utf8')).trim(), 10);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
    expect(isProcessAlive(gcPid)).toBe(false);
    expect(hasIsolationNote(result.checks)).toBe(true);
  }, 20_000);

  it('destroys inherited pipes at the smoke drain deadline AND kills the grandchild tree (P1-05)', async () => {
    const started = Date.now();
    // Use the real (long) path, not the 8.3 short form (`RUNNER~1`) that Windows tmpdir can
    // return: the grandchild must write to exactly the path the test later reads.
    const grandchildPidFile = join(await realpath(workdirRoot), 'drain-grandchild.pid');
    const grandchildCode = `require("node:fs").writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid)); setTimeout(()=>{}, 10000);`;
    const result = await runner({ timeoutMs: 10_000 }).run({
      skillMarkdown: SKILL_MD,
      scripts: {
        'leak.mjs': [
          "import { spawn } from 'node:child_process';",
          "import { existsSync } from 'node:fs';",
          `const pidFile = ${JSON.stringify(grandchildPidFile)};`,
          // Grandchild inherits the script's stdout/stderr pipes and stays alive; the parent
          // script exits as soon as the grandchild is really ready (PID file written). Waiting
          // for readiness avoids a Windows race where the parent exits before the grandchild
          // starts: the orphan then cannot be re-discovered by `taskkill /T`, runTree returns,
          // and this test reads a PID file that was never created (the ENOENT at :228).
          `const gc = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}], { stdio: 'inherit', windowsHide: true });`,
          'const deadline = Date.now() + 5000;',
          'while (!existsSync(pidFile) && Date.now() < deadline) { await new Promise((resolve) => setTimeout(resolve, 10)); }',
          'process.exit(0);',
        ].join('\n'),
      },
    });
    const elapsed = Date.now() - started;
    const gcPid = Number.parseInt((await readFile(grandchildPidFile, 'utf8')).trim(), 10);
    expect(Number.isInteger(gcPid) && gcPid > 0).toBe(true);
    if (process.platform === 'win32') {
      // Pure Node has no native Win32 Job Object (that belongs to the phase-2 Rust runtime
      // #189): when the parent script has already exited, `taskkill /T` cannot re-discover
      // the orphaned grandchild. Assert only honest bounded behaviour here — the smoke drain
      // returns without hanging and never reports success while the grandchild is still
      // alive — then clean up the grandchild ourselves from the captured PID.
      try {
        expect(elapsed).toBeLessThan(5_000);
        if (isProcessAlive(gcPid)) {
          expect(result.ok).toBe(false);
        } else if (result.ok) {
          // Success is only acceptable when the tree was actually confirmed gone.
          expect(isProcessAlive(gcPid)).toBe(false);
        }
      } finally {
        if (isProcessAlive(gcPid)) {
          try {
            process.kill(gcPid, 'SIGKILL');
          } catch {
            // Already gone.
          }
          const cleanupDeadline = Date.now() + 2_000;
          while (Date.now() < cleanupDeadline && isProcessAlive(gcPid)) {
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
          }
        }
        // R6 P2: never silently pass if our own Windows cleanup failed; the captured
        // grandchild PID must be ESRCH-gone before leaving the test.
        expect(isProcessAlive(gcPid)).toBe(false);
      }
      return;
    }
    // POSIX: the whole tree (group) must actually be gone (ESRCH).
    expect(result.ok).toBe(true);
    expect(elapsed).toBeLessThan(2_800);
    const deadline = Date.now() + 2_000;
    let dead = false;
    while (Date.now() < deadline) {
      try {
        process.kill(gcPid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          dead = true;
          break;
        }
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
    expect(dead).toBe(true);
  }, 20_000);

  it('cleanup called at 0ms after run() waits for preparation and prevents any spawn (P1-04)', async () => {
    const selfTest = runner({ execPath: join(workdirRoot, 'never-used-node-exe'), timeoutMs: 5_000 });
    const runPromise = selfTest.run({
      skillMarkdown: SKILL_MD,
      scripts: { 'hang.mjs': 'setInterval(() => {}, 1000);' },
    });
    // Zero-delay cleanup: runs while the preparation phase is still awaiting its first I/O.
    const cleanupPromise = selfTest.cleanup();
    const [result] = await Promise.all([runPromise, cleanupPromise]);
    expect(result.ok).toBe(false);
    // If spawn had been attempted we would see "无法启动"; instead the closing gate skipped it.
    expect(result.error ?? '').toContain('正在关闭');
    expect(result.error ?? '').not.toContain('无法启动');
    // cleanup waited for the preparation finally block to remove its workspace.
    expect(await readdir(workdirRoot)).toEqual([]);
  }, 20_000);

  it('cleanup terminates an active run, resolves it, and rejects new runs (P1-07)', async () => {
    const selfTest = runner({ timeoutMs: 20_000 });
    const active = selfTest.run({
      skillMarkdown: SKILL_MD,
      scripts: {
        'hang.mjs': 'setInterval(() => {}, 1000);',
      },
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
    const startedCleanup = Date.now();
    await selfTest.cleanup();
    const result = await active;
    expect(Date.now() - startedCleanup).toBeLessThan(5_000);
    expect(result.ok).toBe(false);
    const rejected = await selfTest.run({ skillMarkdown: SKILL_MD, scripts: {} });
    expect(rejected.ok).toBe(false);
    expect(rejected.error ?? '').toContain('正在关闭');
  }, 20_000);
});
