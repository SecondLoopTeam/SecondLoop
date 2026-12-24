import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ContainerSpec, DockerEngine } from '../src/docker.js';
import {
  createSelfhostSkillSelfTest,
  isSafeSelfTestScriptPath,
  type SkillSelfTestRunner,
} from '../src/skill-selftest.js';
import { probeDocker, sandboxImage } from './support/docker.js';

/**
 * Gate 3's throwaway offline container runner.
 *
 * The unit cases pin what makes it safe without needing Docker: a fresh container with
 * `NetworkMode: none`, minimal env, candidate files materialised in a temp workspace that is
 * deleted afterwards, and hard timeout/stop/remove. A real-container case runs when Docker
 * and the sandbox image are available, proving a good package passes and a broken script is
 * rejected from inside the container.
 */

interface FakeDockerOptions {
  exitCode?: number;
  logs?: string;
  alwaysRunning?: boolean;
}

function fakeDocker(options: FakeDockerOptions = {}): DockerEngine & {
  started: string[];
  removed: string[];
  stopped: string[];
} {
  const started: string[] = [];
  const removed: string[] = [];
  const stopped: string[] = [];
  return {
    started,
    removed,
    stopped,
    async startContainer(id: string) {
      started.push(id);
    },
    async inspectState() {
      if (options.alwaysRunning === true) return { running: true, exitCode: null };
      return { running: false, exitCode: options.exitCode ?? 0 };
    },
    async logs() {
      return options.logs ?? '';
    },
    async stopContainer(id: string) {
      stopped.push(id);
    },
    async removeContainer(id: string) {
      removed.push(id);
      return true;
    },
  } as unknown as DockerEngine & {
    started: string[];
    removed: string[];
    stopped: string[];
  };
}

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

describe('createSelfhostSkillSelfTest (unit)', () => {
  it('forces an offline network, writes the package, and removes the temp workspace', async () => {
    const root = await workdir();
    const capturedSpecs: ContainerSpec[] = [];
    let capturedEntrypoint: string[] = [];
    let capturedSkillMd = '';
    let capturedScript = '';
    let capturedEntrypointSource = '';
    let existingWorkspace = '';
    const docker = fakeDocker({
      exitCode: 0,
      logs: JSON.stringify({ ok: true, checks: [{ script: 'ok.js', phase: 'smoke', ok: true }] }),
    });
    const runner = createSelfhostSkillSelfTest({
      docker,
      image: 'secondloop-sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      pollIntervalMs: 5,
      createContainerWithEntrypoint: async (_name, spec, entrypoint) => {
        capturedSpecs.push(spec);
        capturedEntrypoint = entrypoint;
        const workspaceDir = spec.mounts[0]?.source ?? '';
        existingWorkspace = workspaceDir;
        capturedSkillMd = await readFile(join(workspaceDir, 'skill', 'SKILL.md'), 'utf8');
        capturedScript = await readFile(
          join(workspaceDir, 'skill', 'scripts', 'nested', 'ok.js'),
          'utf8',
        );
        capturedEntrypointSource = await readFile(entrypoint[1] ?? '', 'utf8');
        return 'container-1';
      },
      validateSkillMarkdown: () => {},
    });

    const result = await runner.run({
      skillMarkdown: '# Candidate',
      scripts: { 'nested/ok.js': "console.log('ok');" },
    });

    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    const capturedSpec = capturedSpecs[0];
    expect(capturedSpec?.network).toBe('none');
    expect(capturedEntrypoint[0]).toBe('node');
    expect(capturedEntrypoint[1]).toContain('selftest');
    expect(capturedSpec?.env['SECONDLOOP_LLM_PROXY_TOKEN']).toBeUndefined();
    expect(capturedSpec?.mounts.some((mount) => mount.readOnly === true)).toBe(true);
    // Same `/workspace` alias view as the live sandbox, with `skill` still read-only.
    expect(capturedSpec?.mounts.find((mount) => mount.target === '/workspace/skill')?.readOnly).toBe(
      true,
    );
    expect(capturedSpec?.mounts.find((mount) => mount.target === '/workspace/output')?.source).toBe(
      join(existingWorkspace, 'output'),
    );
    expect(capturedSkillMd).toBe('# Candidate');
    expect(capturedScript).toBe("console.log('ok');");
    // Gate 3 is Node-only: .sh scripts are rejected rather than run with bash (P2-1).
    expect(capturedEntrypointSource).toContain('仅支持 Node 可执行脚本');
    expect(capturedEntrypointSource).not.toContain('spawnSync("bash"');
    // REVIEW3 P2-1: the smoke run must expose the workspace root like the live harness.
    expect(capturedEntrypointSource).toContain('SECONDLOOP_WORKSPACE_DIR');
    expect(docker.started).toEqual(['container-1']);
    expect(docker.removed).toEqual(['container-1']);
    expect(existingWorkspace).not.toBe('');
    await expect(readFile(existingWorkspace)).rejects.toThrow();
  });

  it('reports a failing container check with the script and message', async () => {
    const root = await workdir();
    const docker = fakeDocker({
      exitCode: 1,
      logs: JSON.stringify({
        ok: false,
        checks: [
          {
            script: 'broken.js',
            phase: 'syntax',
            ok: false,
            exitCode: 1,
            stderr: 'SyntaxError: Unexpected token',
            message: '语法检查失败',
          },
        ],
      }),
    });
    const runner = createSelfhostSkillSelfTest({
      docker,
      image: 'secondloop-sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      pollIntervalMs: 5,
      createContainerWithEntrypoint: async () => 'container-2',
      validateSkillMarkdown: () => {},
    });
    const result = await runner.run({
      skillMarkdown: '# Candidate',
      scripts: { 'broken.js': 'function (' },
    });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.checks[0]?.script).toBe('broken.js');
    expect(result.error).toContain('broken.js');
    expect(docker.removed).toEqual(['container-2']);
  });

  it('times out a hanging container, stops and removes it', async () => {
    const root = await workdir();
    const docker = fakeDocker({ alwaysRunning: true, logs: '' });
    const runner = createSelfhostSkillSelfTest({
      docker,
      image: 'secondloop-sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      timeoutMs: 40,
      pollIntervalMs: 5,
      createContainerWithEntrypoint: async () => 'container-hang',
      validateSkillMarkdown: () => {},
    });
    const result = await runner.run({ skillMarkdown: '# Candidate', scripts: {} });
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(docker.stopped).toEqual(['container-hang']);
    expect(docker.removed).toEqual(['container-hang']);
  });

  it('refuses an escaping script path before creating any container', async () => {
    const root = await workdir();
    let createCalls = 0;
    const docker = fakeDocker();
    const runner = createSelfhostSkillSelfTest({
      docker,
      image: 'secondloop-sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      timeoutMs: 40,
      pollIntervalMs: 5,
      createContainerWithEntrypoint: async () => {
        createCalls += 1;
        return 'x';
      },
      validateSkillMarkdown: () => {},
    });
    const result = await runner.run({
      skillMarkdown: '# Candidate',
      scripts: { '../escape.js': 'x' },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('invalid skill script path');
    expect(createCalls).toBe(0);
  });

  it('reports a container-create failure instead of throwing', async () => {
    const root = await workdir();
    const docker = fakeDocker();
    const runner = createSelfhostSkillSelfTest({
      docker,
      image: 'secondloop-sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      timeoutMs: 40,
      pollIntervalMs: 5,
      createContainerWithEntrypoint: async () => {
        throw new Error('image not found');
      },
      validateSkillMarkdown: () => {},
    });
    const result = await runner.run({ skillMarkdown: '# Candidate', scripts: {} });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('image not found');
  });

  it('smoke runs with the writable workspace root as cwd and passes SECONDLOOP_WORKSPACE_DIR (REVIEW3 P2-1)', async () => {
    const root = await workdir();
    let entrySource = '';
    const docker = fakeDocker({
      exitCode: 0,
      logs: JSON.stringify({ ok: true, checks: [] }),
    });
    const runner = createSelfhostSkillSelfTest({
      docker,
      image: 'secondloop-sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      pollIntervalMs: 5,
      createContainerWithEntrypoint: async (_name, _spec, entrypoint) => {
        entrySource = await readFile(entrypoint[1] ?? '', 'utf8');
        return 'container-cwd';
      },
      validateSkillMarkdown: () => {},
    });
    await runner.run({
      skillMarkdown: '# C',
      scripts: { 'probe.js': "process.stdout.write('x');" },
    });

    // Execute the generated entrypoint directly (no Docker) against a matching workspace
    // layout: the smoke run must use the writable workspace root as cwd, not the read-only
    // skill directory, and expose SECONDLOOP_WORKSPACE_DIR like the live harness.
    const ws = await workdir();
    await mkdir(join(ws, 'skill', 'scripts'), { recursive: true });
    await writeFile(join(ws, 'skill', 'SKILL.md'), '# C', 'utf8');
    await writeFile(
      join(ws, 'skill', 'scripts', 'probe.js'),
      "process.stdout.write(JSON.stringify({ cwd: process.cwd(), ws: process.env.SECONDLOOP_WORKSPACE_DIR || '' }));",
      'utf8',
    );
    const entryFile = join(ws, 'run.mjs');
    await writeFile(entryFile, entrySource, 'utf8');
    const execution = spawnSync(process.execPath, [entryFile, ws], { encoding: 'utf8' });
    const resultLine = (execution.stdout || '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('{'))
      .pop();
    const parsed = JSON.parse(resultLine ?? '{}') as {
      ok?: boolean;
      checks?: { script: string; phase: string; ok: boolean; stdout?: string }[];
    };
    const smokeCheck = parsed.checks?.find(
      (check) => check.script === 'probe.js' && check.phase === 'smoke',
    );
    expect(smokeCheck?.ok).toBe(true);
    const payload = JSON.parse((smokeCheck?.stdout ?? '').trim()) as { cwd: string; ws: string };
    // cwd is the writable workspace root, not `<workspace>/skill`.
    expect(await realpath(payload.cwd)).toBe(await realpath(ws));
    expect(payload.cwd).not.toBe(join(ws, 'skill'));
    expect(await realpath(payload.ws)).toBe(await realpath(ws));
  });
});

describe('createSelfhostSkillSelfTest manifest validation injection', () => {
  it('fails the package check before creating a container when the validator rejects SKILL.md', async () => {
    const root = await workdir();
    let created = 0;
    const seenPaths: string[] = [];
    const runner = createSelfhostSkillSelfTest({
      docker: fakeDocker({ exitCode: 0, logs: JSON.stringify({ ok: true, checks: [] }) }),
      image: 'sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      pollIntervalMs: 5,
      validateSkillMarkdown: (_markdown, filePath) => {
        seenPaths.push(filePath);
        throw new Error('missing YAML frontmatter');
      },
      createContainerWithEntrypoint: async () => {
        created += 1;
        return 'container-should-not-exist';
      },
    });
    const result = await runner.run({ skillMarkdown: '# invalid', scripts: {} });
    expect(result.ok).toBe(false);
    expect(created).toBe(0);
    expect(seenPaths).toEqual(['SKILL.md']);
    expect(result.checks).toEqual([
      expect.objectContaining({
        script: 'SKILL.md',
        phase: 'package',
        ok: false,
        message: expect.stringContaining('SKILL.md frontmatter 解析失败'),
      }),
    ]);
  });

  it('continues to the container when the injected validator accepts SKILL.md', async () => {
    const root = await workdir();
    let seenMarkdown = '';
    const runner = createSelfhostSkillSelfTest({
      docker: fakeDocker({
        exitCode: 0,
        logs: JSON.stringify({
          ok: true,
          checks: [{ script: 'SKILL.md', phase: 'package', ok: true }],
        }),
      }),
      image: 'sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      pollIntervalMs: 5,
      validateSkillMarkdown: (markdown) => {
        seenMarkdown = markdown;
      },
      createContainerWithEntrypoint: async () => 'container-valid-manifest',
    });
    const markdown = '---\nname: writer\ndescription: note\noutputs: []\n---\n';
    const result = await runner.run({ skillMarkdown: markdown, scripts: {} });
    expect(seenMarkdown).toBe(markdown);
    expect(result.ok).toBe(true);
  });
});

describe('createSelfhostSkillSelfTest replay and manifest (Issue #68)', () => {
  it('copies replay inputDir into input/ and embeds replay.stdin in the smoke entrypoint', async () => {
    const root = await workdir();
    const replayInput = await workdir();
    await mkdir(join(replayInput, 'upstream'), { recursive: true });
    await writeFile(join(replayInput, 'index.json'), '{"topic":"demo"}', 'utf8');
    await writeFile(join(replayInput, 'upstream', 'source.txt'), 'real upstream data', 'utf8');
    let copiedIndex = '';
    let copiedUpstream = '';
    let entrySource = '';
    const docker = fakeDocker({
      exitCode: 0,
      logs: JSON.stringify({ ok: true, checks: [] }),
    });
    const runner = createSelfhostSkillSelfTest({
      docker,
      image: 'secondloop-sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      pollIntervalMs: 5,
      createContainerWithEntrypoint: async (_name, spec, entrypoint) => {
        const workspaceDir = spec.mounts[0]?.source ?? '';
        copiedIndex = await readFile(join(workspaceDir, 'input', 'index.json'), 'utf8');
        copiedUpstream = await readFile(
          join(workspaceDir, 'input', 'upstream', 'source.txt'),
          'utf8',
        );
        entrySource = await readFile(entrypoint[1] ?? '', 'utf8');
        return 'container-replay';
      },
      validateSkillMarkdown: () => {},
    });

    const result = await runner.run({
      skillMarkdown: '# Candidate',
      scripts: {},
      replay: { inputDir: replayInput, stdin: 'line1\nline2' },
    });
    expect(result.ok).toBe(true);
    expect(copiedIndex).toBe('{"topic":"demo"}');
    expect(copiedUpstream).toBe('real upstream data');
    expect(entrySource).toContain(JSON.stringify('line1\nline2'));
  });

  it('degrades a missing replay inputDir to an empty input instead of failing', async () => {
    const root = await workdir();
    const docker = fakeDocker({
      exitCode: 0,
      logs: JSON.stringify({ ok: true, checks: [] }),
    });
    const runner = createSelfhostSkillSelfTest({
      docker,
      image: 'secondloop-sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      pollIntervalMs: 5,
      createContainerWithEntrypoint: async () => 'container-missing-replay',
      validateSkillMarkdown: () => {},
    });
    const result = await runner.run({
      skillMarkdown: '# Candidate',
      scripts: {},
      replay: { inputDir: join(root, 'does-not-exist') },
    });
    expect(result.ok).toBe(true);
  });

  it('validates output/manifest.json inside the self-test and reports its check', async () => {
    const root = await workdir();
    let entrySource = '';
    const docker = fakeDocker({
      exitCode: 0,
      logs: JSON.stringify({ ok: true, checks: [] }),
    });
    const runner = createSelfhostSkillSelfTest({
      docker,
      image: 'secondloop-sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      pollIntervalMs: 5,
      createContainerWithEntrypoint: async (_name, _spec, entrypoint) => {
        entrySource = await readFile(entrypoint[1] ?? '', 'utf8');
        return 'container-manifest';
      },
      validateSkillMarkdown: () => {},
    });
    await runner.run({ skillMarkdown: '# C', scripts: {} });

    const ws = await workdir();
    await mkdir(join(ws, 'skill'), { recursive: true });
    await mkdir(join(ws, 'output'), { recursive: true });
    await writeFile(join(ws, 'skill', 'SKILL.md'), '# C', 'utf8');
    await writeFile(join(ws, 'output', 'report.md'), '# report', 'utf8');
    const entryFile = join(ws, 'run.mjs');
    await writeFile(entryFile, entrySource, 'utf8');

    const runEntry = (): { ok: boolean; checks: Array<{ script: string; phase: string; ok: boolean; message?: string }> } => {
      const execution = spawnSync(process.execPath, [entryFile, ws], { encoding: 'utf8' });
      const line = (execution.stdout || '')
        .split('\n')
        .map((entry) => entry.trim())
        .filter((entry) => entry.startsWith('{'))
        .pop();
      return JSON.parse(line ?? '{}') as { ok: boolean; checks: Array<{ script: string; phase: string; ok: boolean; message?: string }> };
    };

    await writeFile(
      join(ws, 'output', 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        summary: 'ok',
        artifacts: [
          { relativePath: 'report.md', type: 'markdown', mimeType: 'text/markdown' },
        ],
      }),
      'utf8',
    );
    const valid = runEntry();
    const validCheck = valid.checks.find((check) => check.phase === 'manifest');
    expect(validCheck?.ok).toBe(true);

    await writeFile(
      join(ws, 'output', 'manifest.json'),
      JSON.stringify({ schemaVersion: 1, summary: { nested: true }, artifacts: [] }),
      'utf8',
    );
    const invalid = runEntry();
    const invalidCheck = invalid.checks.find((check) => check.phase === 'manifest');
    expect(invalidCheck?.ok).toBe(false);
    expect(invalidCheck?.message ?? '').toContain('输出清单校验未通过');
    expect(invalid.ok).toBe(false);
  });
});

const probe = await probeDocker();
const socketPath = process.env.SECONDLOOP_DOCKER_SOCKET ?? '/var/run/docker.sock';
const realReady =
  probe.available &&
  probe.imageReady === true &&
  probe.engine !== undefined &&
  existsSync(socketPath);

describe.skipIf(!realReady)('createSelfhostSkillSelfTest (real offline container)', () => {
  it(
    'accepts a good script and rejects a syntax-broken one inside the throwaway container',
    async () => {
      const root = await workdir();
      const docker = probe.engine as DockerEngine;
      const runner: SkillSelfTestRunner = createSelfhostSkillSelfTest({
        docker,
        image: sandboxImage(),
        socketPath,
        workdirRoot: root,
        timeoutMs: 30_000,
        pollIntervalMs: 100,
        validateSkillMarkdown: () => {},
      });

      const good = await runner.run({
        skillMarkdown: '# Good',
        scripts: { 'good.js': "process.stdout.write('hello\\n');" },
      });
      expect(good.ok).toBe(true);
      expect(good.checks.find((check) => check.script === 'good.js')?.ok).toBe(true);

      const bad = await runner.run({
        skillMarkdown: '# Bad',
        scripts: { 'bad.js': 'function broken( {' },
      });
      expect(bad.ok).toBe(false);
      const badCheck = bad.checks.find((check) => check.script === 'bad.js');
      expect(badCheck?.ok).toBe(false);
      expect(badCheck?.phase).toBe('syntax');

      const crash = await runner.run({
        skillMarkdown: '# Crash',
        scripts: { 'crash.js': "throw new Error('boom');" },
      });
      expect(crash.ok).toBe(false);
      const crashCheck = crash.checks.find(
        (check) => check.script === 'crash.js' && check.phase === 'smoke',
      );
      expect(crashCheck?.ok).toBe(false);
      expect(crashCheck?.message ?? '').toContain('崩溃');
    },
    90_000,
  );
});


describe('createSelfhostSkillSelfTest replay input hardening (F1c P0-1)', () => {
  it('skips symlinks, secrets/ and blacklist files while replaying normal files', async () => {
    const root = await workdir();
    const replayInput = await workdir();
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
    await symlink(hostSecret, join(replayInput, 'leak.txt'));
    await symlink(join(outside, 'outside-dir'), join(replayInput, 'leak-dir'));

    let captured: { hasLeak: boolean; hasLeakDir: boolean; hasSecrets: boolean; hasBlacklist: boolean; index: string; upstream: string; hostMode?: number } | undefined;
    const docker = fakeDocker({ exitCode: 0, logs: JSON.stringify({ ok: true, checks: [] }) });
    const runner = createSelfhostSkillSelfTest({
      docker,
      image: 'sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      pollIntervalMs: 5,
      createContainerWithEntrypoint: async (_name, spec) => {
        const input = join(spec.mounts[0]?.source ?? '', 'input');
        const hostStat = await stat(hostSecret);
        captured = {
          hasLeak: existsSync(join(input, 'leak.txt')),
          hasLeakDir: existsSync(join(input, 'leak-dir')),
          hasSecrets: existsSync(join(input, 'secrets')),
          hasBlacklist: existsSync(join(input, 'blacklist')),
          index: await readFile(join(input, 'index.json'), 'utf8'),
          upstream: await readFile(join(input, 'upstream', 'source.txt'), 'utf8'),
          hostMode: hostStat.mode & 0o777,
        };
        return 'container-replay-hardened';
      },
      validateSkillMarkdown: () => {},
    });

    const result = await runner.run({
      skillMarkdown: '# Candidate',
      scripts: {},
      replay: { inputDir: replayInput },
    });
    expect(result.ok).toBe(true);
    expect(captured).toMatchObject({
      hasLeak: false,
      hasLeakDir: false,
      hasSecrets: false,
      hasBlacklist: false,
      index: '{"topic":"demo"}',
      upstream: 'real upstream data',
    });
    // The host target was never chmod'ed through the link.
    expect(captured?.hostMode).toBe(0o600);
  });
});

/**
 * Issue #109 L3: real-data replay, degraded fallback and output-contract regression.
 *
 * Each case captures the generated in-container entrypoint (via the create seam) and then
 * executes it directly against a constructed workspace, so the actual script execution /
 * manifest / args / stdin plumbing is exercised without Docker.
 */
describe('createSelfhostSkillSelfTest (Issue #109 real-data gate)', () => {
  async function captureEntrySource(request: {
    skillMarkdown: string;
    scripts: Record<string, string>;
    replay?: {
      inputDir?: string;
      stdin?: string;
      args?: string[];
      baselineArtifacts?: Array<{ type: string; relativePath: string }>;
    };
    requireManifest?: boolean;
  }): Promise<string> {
    const root = await workdir();
    let entrySource = '';
    const runner = createSelfhostSkillSelfTest({
      docker: fakeDocker({ exitCode: 0, logs: JSON.stringify({ ok: true, checks: [] }) }),
      image: 'sandbox:test',
      socketPath: '/unused',
      workdirRoot: root,
      pollIntervalMs: 5,
      createContainerWithEntrypoint: async (_name, _spec, entrypoint) => {
        entrySource = await readFile(entrypoint[1] ?? '', 'utf8');
        return 'container-entry';
      },
      validateSkillMarkdown: () => {},
    });
    await runner.run(request);
    return entrySource;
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
    checks: Array<{ script: string; phase: string; ok: boolean; degraded?: boolean; message?: string; stdout?: string }>;
  }

  async function runEntry(entrySource: string, ws: string): Promise<EntryResult> {
    const entryFile = join(ws, 'run.mjs');
    await writeFile(entryFile, entrySource, 'utf8');
    const execution = spawnSync(process.execPath, [entryFile, ws], { encoding: 'utf8' });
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
    const entry = await captureEntrySource({
      skillMarkdown: '# C',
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
    const entry = await captureEntrySource({
      skillMarkdown: '# C',
      scripts: { 'collect.js': failScript },
    });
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
    const entry = await captureEntrySource({
      skillMarkdown: '# C',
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
    const entry = await captureEntrySource({
      skillMarkdown: '# C',
      scripts: {},
      requireManifest: true,
    });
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
    const entry = await captureEntrySource({
      skillMarkdown: '# C',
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
    const entry = await captureEntrySource({
      skillMarkdown: '# C',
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
    const entry = await captureEntrySource({ skillMarkdown: '# C', scripts: { 'noop.js': script } });
    const ws = await makeWs({ 'noop.js': script });
    const result = await runEntry(entry, ws);
    const smoke = result.checks.find((check) => check.script === 'noop.js' && check.phase === 'smoke');
    expect(smoke?.ok).toBe(true);
    expect(smoke?.degraded).toBe(true);
    expect(result.degraded).toBe(true);
  });

  it('degrades a missing manifest when there is no real payload (P0-1)', async () => {
    const failScript = "process.stderr.write('no input'); process.exit(1);";
    const entry = await captureEntrySource({
      skillMarkdown: '# C',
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
    const entry = await captureEntrySource({
      skillMarkdown: '# C',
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
    const entry = await captureEntrySource({
      skillMarkdown: '# C',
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
    const entry = await captureEntrySource({ skillMarkdown: '# C', scripts: { 'noop.js': script } });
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
