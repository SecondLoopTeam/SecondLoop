import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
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
