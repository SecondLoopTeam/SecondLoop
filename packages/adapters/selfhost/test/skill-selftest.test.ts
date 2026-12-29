import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  copyReplayInput,
  isSafeSelfTestScriptPath,
  selftestEntrypointSource,
  type SkillSelfTestRequest,
} from '../src/skill-selftest-shared.js';

const tempDirs: string[] = [];

async function workdir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sl-selftest-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('isSafeSelfTestScriptPath', () => {
  it('accepts nested relative script names and rejects escapes', () => {
    expect(isSafeSelfTestScriptPath('collect.js')).toBe(true);
    expect(isSafeSelfTestScriptPath('nested/tool.mjs')).toBe(true);
    expect(isSafeSelfTestScriptPath('../evil.js')).toBe(false);
    expect(isSafeSelfTestScriptPath('/etc/passwd')).toBe(false);
    expect(isSafeSelfTestScriptPath('a//b.js')).toBe(false);
    expect(isSafeSelfTestScriptPath('')).toBe(false);
  });
});

describe('self-test replay input hardening (F1c P0-1)', () => {
  it('skips symlinks, secrets/ and blacklist files while replaying normal files', async () => {
    const replayInput = await workdir();
    const target = await workdir();
    const outside = await workdir();
    const hostSecret = join(outside, 'host-secret.env');
    await writeFile(hostSecret, 'TOP_SECRET_API_KEY=host-only', 'utf8');
    await chmod(hostSecret, 0o600);
    await mkdir(join(outside, 'outside-dir'), { recursive: true });
    await writeFile(join(outside, 'outside-dir', 'leak.txt'), 'outside dir secret', 'utf8');

    await mkdir(join(replayInput, 'upstream'), { recursive: true });
    await writeFile(join(replayInput, 'index.json'), '{"topic":"demo"}', 'utf8');
    await writeFile(join(replayInput, 'upstream', 'source.txt'), 'real upstream data', 'utf8');
    await mkdir(join(replayInput, 'secrets'), { recursive: true });
    await writeFile(join(replayInput, 'secrets', 'token.txt'), 'SECRET_TOKEN', 'utf8');
    await writeFile(join(replayInput, 'blacklist'), 'should-not-copy', 'utf8');
    try {
      await symlink(hostSecret, join(replayInput, 'leak.txt'));
    } catch (error) {
      // Windows CI may lack symlink privilege; the directory junction below still pins the
      // escape guard, and the remaining assertions cover normal-file replay.
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) throw error;
    }
    await symlink(
      join(outside, 'outside-dir'),
      join(replayInput, 'leak-dir'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await copyReplayInput(replayInput, target);

    expect(existsSync(join(target, 'leak.txt'))).toBe(false);
    expect(existsSync(join(target, 'leak-dir'))).toBe(false);
    expect(existsSync(join(target, 'secrets'))).toBe(false);
    expect(existsSync(join(target, 'blacklist'))).toBe(false);
    expect(await readFile(join(target, 'index.json'), 'utf8')).toBe('{"topic":"demo"}');
    expect(await readFile(join(target, 'upstream', 'source.txt'), 'utf8')).toBe('real upstream data');
    // The host target was never chmod'ed through the link.
    if (process.platform !== 'win32') {
      expect((await stat(hostSecret)).mode & 0o777).toBe(0o600);
    }
  });

  it('tolerates a missing replay input directory as empty input', async () => {
    const target = await workdir();
    await expect(
      copyReplayInput(join(tmpdir(), 'sl-selftest-definitely-missing-input'), target),
    ).resolves.toBeUndefined();
    expect(existsSync(join(target, 'index.json'))).toBe(false);
  });
});

/**
 * Issue #109 L3: real-data replay, degraded fallback and output-contract regression.
 *
 * The pure entrypoint source is executed directly against a constructed workspace, so the
 * actual script execution / manifest / args / stdin plumbing is exercised without Docker.
 */
describe('self-test entrypoint Issue #109 real-data gate and contract regressions', () => {
  function entryFor(request: Omit<SkillSelfTestRequest, 'skillMarkdown'> & { skillMarkdown?: string }): string {
    return selftestEntrypointSource({
      skillMarkdown: request.skillMarkdown ?? '# C',
      scripts: request.scripts,
      ...(request.replay === undefined ? {} : { replay: request.replay }),
      ...(request.requireManifest === undefined ? {} : { requireManifest: request.requireManifest }),
    });
  }

  async function makeWs(
    scripts: Record<string, string> = {},
    outputFiles: Record<string, string> = {},
  ): Promise<string> {
    const ws = await workdir();
    await mkdir(join(ws, 'skill', 'scripts'), { recursive: true });
    await mkdir(join(ws, 'input'), { recursive: true });
    await mkdir(join(ws, 'output'), { recursive: true });
    await writeFile(join(ws, 'skill', 'SKILL.md'), '# C', 'utf8');
    for (const [name, content] of Object.entries(scripts)) {
      await writeFile(join(ws, 'skill', 'scripts', name), content, 'utf8');
    }
    for (const [name, content] of Object.entries(outputFiles)) {
      await writeFile(join(ws, 'output', name), content, 'utf8');
    }
    return ws;
  }

  interface EntryResult {
    ok: boolean;
    degraded?: boolean;
    checks: Array<{
      script: string;
      phase: string;
      ok: boolean;
      degraded?: boolean;
      message?: string;
      stdout?: string;
    }>;
  }

  async function runEntry(entrySource: string, ws: string): Promise<EntryResult> {
    const entryFile = join(ws, 'run.mjs');
    await writeFile(entryFile, entrySource, 'utf8');
    const execution = spawnSync(process.execPath, [entryFile, ws], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (execution.error !== undefined) throw execution.error;
    const line = (execution.stdout || '')
      .split('\n')
      .map((entry) => entry.trim())
      .filter((entry) => entry.startsWith('{'))
      .pop();
    return JSON.parse(line ?? '{}') as EntryResult;
  }

  const ECHO_SCRIPT =
    "const fs = require('node:fs'); const stdin = fs.readFileSync(0, 'utf8'); process.stdout.write(JSON.stringify({ args: process.argv.slice(2), stdin }));";

  it('passes real stdin/args to the script and records the smoke output', async () => {
    const entry = entryFor({
      scripts: { 'echo.js': ECHO_SCRIPT },
      replay: { stdin: 'line-1\nline-2', args: ['--topic', 'demo'] },
    });
    const ws = await makeWs({ 'echo.js': ECHO_SCRIPT });
    const result = await runEntry(entry, ws);
    const smoke = result.checks.find((check) => check.script === 'echo.js' && check.phase === 'smoke');
    expect(smoke?.ok).toBe(true);
    const payload = JSON.parse((smoke?.stdout ?? '').trim()) as { args: string[]; stdin: string };
    expect(payload.args).toEqual(['--topic', 'demo']);
    expect(payload.stdin).toBe('line-1\nline-2');
  });

  it('degrades (does not pass) a non-zero exit under empty input', async () => {
    const failScript =
      "const s = require('node:fs').readFileSync(0, 'utf8'); if (s.trim() === '') { process.stderr.write('missing input'); process.exit(1); } process.stdout.write('ok');";
    const entry = entryFor({ scripts: { 'collect.js': failScript } });
    const ws = await makeWs({ 'collect.js': failScript });
    const result = await runEntry(entry, ws);
    const smoke = result.checks.find((check) => check.script === 'collect.js' && check.phase === 'smoke');
    expect(smoke?.ok).toBe(false);
    expect(smoke?.degraded).toBe(true);
    expect(result.degraded).toBe(true);
    expect(result.ok).toBe(false);
  });

  it('hard-fails a non-zero exit when real payload is present', async () => {
    const failScript = "process.stderr.write('boom'); process.exit(1);";
    const entry = entryFor({
      scripts: { 'collect.js': failScript },
      replay: { stdin: 'real-input' },
    });
    const ws = await makeWs({ 'collect.js': failScript });
    const result = await runEntry(entry, ws);
    const smoke = result.checks.find((check) => check.script === 'collect.js' && check.phase === 'smoke');
    expect(smoke?.ok).toBe(false);
    expect(smoke?.degraded).toBeFalsy();
    expect(result.degraded).toBeFalsy();
    expect(smoke?.message ?? '').toContain('退出码');
  });

  it('fails when the SKILL.md declares outputs but no manifest.json is produced', async () => {
    const entry = entryFor({ scripts: {}, requireManifest: true });
    const ws = await makeWs({}, {});
    const result = await runEntry(entry, ws);
    const manifest = result.checks.find((check) => check.phase === 'manifest');
    expect(manifest?.ok).toBe(false);
    expect(manifest?.message ?? '').toContain('缺少 output/manifest.json');
    expect(result.ok).toBe(false);
  });

  it('fails a regression where the candidate stops producing a previous-version artifact', async () => {
    const manifest = JSON.stringify({
      schemaVersion: 1,
      summary: 'ok',
      artifacts: [{ relativePath: 'report.md', type: 'markdown', mimeType: 'text/markdown' }],
    });
    const entry = entryFor({
      scripts: {},
      requireManifest: true,
      replay: {
        stdin: 'x',
        baselineArtifacts: [
          { type: 'markdown', relativePath: 'report.md' },
          { type: 'json', relativePath: 'data.json' },
        ],
      },
    });
    const ws = await makeWs({}, { 'report.md': '# report', 'manifest.json': manifest });
    const result = await runEntry(entry, ws);
    const manifestCheck = result.checks.find((check) => check.phase === 'manifest');
    expect(manifestCheck?.ok).toBe(false);
    expect(manifestCheck?.message ?? '').toContain('输出契约回归');
    expect(manifestCheck?.message ?? '').toContain('data.json');
  });

  it('passes when the candidate manifest still satisfies the previous-version contract', async () => {
    const manifest = JSON.stringify({
      schemaVersion: 1,
      summary: 'ok',
      artifacts: [{ relativePath: 'report.md', type: 'markdown', mimeType: 'text/markdown' }],
    });
    const entry = entryFor({
      scripts: {},
      requireManifest: true,
      replay: {
        stdin: 'x',
        baselineArtifacts: [{ type: 'markdown', relativePath: 'report.md' }],
      },
    });
    const ws = await makeWs({}, { 'report.md': '# report', 'manifest.json': manifest });
    const result = await runEntry(entry, ws);
    const manifestCheck = result.checks.find((check) => check.phase === 'manifest');
    expect(manifestCheck?.ok).toBe(true);
    expect(result.ok).toBe(true);
  });

  it('marks exit-0 with no real payload as degraded instead of silently ok (P0-3)', async () => {
    const script = "process.stdout.write('done');";
    const entry = entryFor({ scripts: { 'noop.js': script } });
    const ws = await makeWs({ 'noop.js': script });
    const result = await runEntry(entry, ws);
    const smoke = result.checks.find((check) => check.script === 'noop.js' && check.phase === 'smoke');
    expect(smoke?.ok).toBe(true);
    expect(smoke?.degraded).toBe(true);
    expect(result.degraded).toBe(true);
  });

  it('degrades a missing manifest when there is no real payload (P0-1)', async () => {
    const failScript = "process.stderr.write('no input'); process.exit(1);";
    const entry = entryFor({
      scripts: { 'collect.js': failScript },
      requireManifest: true,
    });
    const ws = await makeWs({ 'collect.js': failScript });
    const result = await runEntry(entry, ws);
    const manifest = result.checks.find((check) => check.phase === 'manifest');
    expect(manifest?.ok).toBe(false);
    expect(manifest?.degraded).toBe(true);
    expect(result.degraded).toBe(true);
  });

  it('normalizes artifact type aliases when comparing the previous manifest contract (P1-5)', async () => {
    const manifest = JSON.stringify({
      schemaVersion: 1,
      summary: 'ok',
      artifacts: [{ relativePath: 'report.md', type: 'markdown', mimeType: 'text/markdown' }],
    });
    const entry = entryFor({
      scripts: {},
      requireManifest: true,
      replay: { stdin: 'x', baselineArtifacts: [{ type: 'report', relativePath: 'report.md' }] },
    });
    const ws = await makeWs({}, { 'report.md': '# report', 'manifest.json': manifest });
    const result = await runEntry(entry, ws);
    const manifestCheck = result.checks.find((check) => check.phase === 'manifest');
    expect(manifestCheck?.ok).toBe(true);
  });

  it('rejects a manifest artifact that is a symlink escaping the output directory (P1-1)', async () => {
    const outside = await workdir();
    await writeFile(join(outside, 'secret.txt'), 'top secret', 'utf8');
    const ws = await makeWs({}, {});
    await symlink(join(outside, 'secret.txt'), join(ws, 'output', 'report.md'));
    const manifest = JSON.stringify({
      schemaVersion: 1,
      summary: 'ok',
      artifacts: [{ relativePath: 'report.md', type: 'markdown', mimeType: 'text/markdown' }],
    });
    await writeFile(join(ws, 'output', 'manifest.json'), manifest, 'utf8');
    const entry = entryFor({
      scripts: {},
      requireManifest: true,
      replay: { stdin: 'x' },
    });
    const result = await runEntry(entry, ws);
    const manifestCheck = result.checks.find((check) => check.phase === 'manifest');
    expect(manifestCheck?.ok).toBe(false);
    expect(manifestCheck?.message ?? '').toContain('越出输出目录');
  });

  it('counts a nested upstream index.json as real payload but a top-level control-plane index.json as metadata (P2-1)', async () => {
    const script = "process.stdout.write('ok');";
    const entry = entryFor({ scripts: { 'noop.js': script } });
    const ws1 = await makeWs({ 'noop.js': script });
    await mkdir(join(ws1, 'input', 'upstream', 'slot'), { recursive: true });
    await writeFile(join(ws1, 'input', 'upstream', 'slot', 'index.json'), '{"a":1}', 'utf8');
    const res1 = await runEntry(entry, ws1);
    expect(res1.checks.find((c) => c.script === 'noop.js' && c.phase === 'smoke')?.degraded).not.toBe(true);
    expect(res1.degraded).not.toBe(true);

    const ws2 = await makeWs({ 'noop.js': script });
    await writeFile(join(ws2, 'input', 'index.json'), '{"a":1}', 'utf8');
    const res2 = await runEntry(entry, ws2);
    expect(res2.checks.find((c) => c.script === 'noop.js' && c.phase === 'smoke')?.degraded).toBe(true);
    expect(res2.degraded).toBe(true);
  });
});
