import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SKILL_SCRIPT_STDERR_MAX_BYTES,
  SKILL_SCRIPT_STDOUT_MAX_BYTES,
  SKILL_SCRIPT_TIMEOUT_MS,
} from '@secondloop/core';
import {
  SKILL_SCRIPT_ENV_ALLOWLIST,
  buildSkillScriptEnv,
  createSkillScriptTool,
  killAllActiveScripts,
} from './skill-script-tool.js';

let workspace = '';
let scriptsDir = '';

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'secondloop-script-tool-'));
  scriptsDir = join(workspace, 'skill', 'scripts');
  await mkdir(scriptsDir, { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function call(
  tool: ReturnType<typeof createSkillScriptTool>,
  params: unknown,
  signal?: AbortSignal,
) {
  return (await tool.execute('call-1', params as never, signal)) as {
    content: { type: string; text: string }[];
    details?: Record<string, unknown>;
    isError?: boolean;
  };
}

async function writeScript(name: string, source: string): Promise<void> {
  await writeFile(join(scriptsDir, name), source, 'utf8');
}

/**
 * Wait for the pid file the child writes once it starts.
 *
 * Booting a child `node` is not instant: under the load of every test file spawning its own
 * processes it can take hundreds of milliseconds, so reading the file the moment the kill
 * path returns races the write and fails with ENOENT. Polling with a deadline keeps the
 * assertion about "the child is gone", not about startup speed.
 */
async function waitForPidFile(path: string, deadlineMs = 4_000): Promise<number> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    try {
      const pid = Number.parseFloat((await readFile(path, 'utf8')).trim());
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (Date.now() > deadline) throw new Error(`child pid file ${path} never appeared`);
    await sleep(10);
  }
}

async function waitForDead(pid: number, deadlineMs = 3_000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    if (Date.now() > deadline) throw new Error(`process ${String(pid)} is still alive`);
    await sleep(20);
  }
}

interface TreePids {
  parent: number;
  child: number;
  grandchild: number;
}

/**
 * Spawn parent → mid → grandchild, each holding an interval, and kill the whole tree either
 * by timeout or by AbortSignal. Returns the three pids so the caller can assert they are gone.
 */
async function runTreeKillScenario(mode: 'timeout' | 'abort'): Promise<TreePids> {
  const pidFile = join(workspace, `tree-${mode}.pids.json`);
  await writeScript(
    'mid.js',
    [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const { spawn } = require('node:child_process');",
      "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.ppid, child: process.pid, grandchild: g.pid }));`,
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  );
  await writeScript(
    'top.js',
    [
      "const path = require('node:path');",
      "const { spawn } = require('node:child_process');",
      "spawn(process.execPath, [path.join(__dirname, 'mid.js')], { stdio: 'ignore' });",
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  );

  const controller = new AbortController();
  const tool = createSkillScriptTool({ scriptsDir, timeoutMs: 1_200 });
  const running = call(
    tool,
    { script: 'top.js' },
    mode === 'abort' ? controller.signal : undefined,
  );

  // Generous wait for a freshly spawned three-process tree under CI load; the assertion is
  // still that all three PIDs appear and are then killed, not that 4s was enough to boot.
  const deadline = Date.now() + 15_000;
  let pids: TreePids | undefined;
  while (pids === undefined) {
    try {
      const parsed = JSON.parse(await readFile(pidFile, 'utf8')) as Partial<TreePids>;
      if (
        typeof parsed.parent === 'number' &&
        typeof parsed.child === 'number' &&
        typeof parsed.grandchild === 'number'
      ) {
        pids = { parent: parsed.parent, child: parsed.child, grandchild: parsed.grandchild };
      }
    } catch {
      // Keep waiting for the mid script to write its pids.
    }
    if (pids === undefined) {
      if (Date.now() > deadline) throw new Error('tree pids never appeared');
      await sleep(10);
    }
  }

  if (mode === 'abort') controller.abort();
  const result = await running;
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toContain(mode === 'abort' ? '已中止' : '超时');
  return pids;
}

describe('createSkillScriptTool', () => {
  it('runs a script with argv args and stdin without a shell', async () => {
    await writeScript(
      'echo.js',
      [
        "let input = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { input += chunk; });",
        "process.stdin.on('end', () => {",
        '  process.stdout.write(JSON.stringify({',
        '    argv: process.argv.slice(2),',
        '    stdin: input,',
        '    env: process.env,',
        '  }));',
        '});',
      ].join('\n'),
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SECONDLOOP_LLM_PROXY_TOKEN: 'llm-proxy-token-sentinel',
      SECONDLOOP_BROWSER_MCP_TOKEN: 'browser-mcp-token-sentinel',
      SECONDLOOP_CONTROL_URL: 'http://127.0.0.1:9/internal/control',
      SECONDLOOP_CALLBACK_SECRET: 'callback-secret-sentinel',
      BROWSER_MCP_TOKEN: 'bare-browser-token-sentinel',
      SECONDLOOP_SIGNING_SECRET: 'browser-mcp-token-sentinel',
      SECONDLOOP_DATABASE_URL: 'postgres://user:pass@host/db',
    };
    const tool = createSkillScriptTool({ scriptsDir, env });
    const result = await call(tool, {
      script: 'echo.js',
      args: ['--flag', 'value two', '$(no-shell)'],
      stdin: 'hello stdin',
    });

    expect(result.isError).toBeUndefined();
    const text = result.content[0]?.text ?? '';
    expect(text).toContain('执行成功（退出码 0）');
    const payloadLine = text.split('\n').find((line) => line.startsWith('{'));
    expect(payloadLine).toBeDefined();
    const payload = JSON.parse(payloadLine!) as {
      argv: string[];
      stdin: string;
      env: Record<string, string>;
    };
    expect(payload.argv).toEqual(['--flag', 'value two', '$(no-shell)']);
    expect(payload.stdin).toBe('hello stdin');

    // The allow-list is the contract: every allowlisted variable present in the source env
    // is passed through unchanged. OS-injected extras (for example LOGONSERVER/HOMEDRIVE on
    // a Windows domain runner) are not part of that contract and must not be added to the
    // production allow-list just to satisfy the test.
    for (const key of SKILL_SCRIPT_ENV_ALLOWLIST) {
      const sourceValue = env[key];
      if (typeof sourceValue === 'string' && sourceValue !== '') {
        expect(payload.env[key]).toBe(sourceValue);
      }
    }
    expect(payload.env['PATH']).toBe(process.env['PATH']);
    expect(payload.env['SECONDLOOP_LLM_PROXY_TOKEN']).toBeUndefined();
    expect(payload.env['SECONDLOOP_BROWSER_MCP_TOKEN']).toBeUndefined();
    expect(payload.env['SECONDLOOP_CONTROL_URL']).toBeUndefined();
    expect(payload.env['SECONDLOOP_CALLBACK_SECRET']).toBeUndefined();
    expect(payload.env['BROWSER_MCP_TOKEN']).toBeUndefined();
    expect(payload.env['SECONDLOOP_SIGNING_SECRET']).toBeUndefined();
    expect(payload.env['SECONDLOOP_DATABASE_URL']).toBeUndefined();
    expect(JSON.stringify(payload.env)).not.toMatch(/SECRET|CALLBACK|BROWSER_MCP/u);
  });

  it('runs .js/.mjs/.cjs scripts without a global node on PATH and still refuses .sh', async () => {
    await writeScript('nopath.js', "process.stdout.write('ok-js');");
    await writeScript('nopath.mjs', "process.stdout.write('ok-mjs');");
    await writeScript('nopath.cjs', "process.stdout.write('ok-cjs');");
    await writeScript('run.sh', 'echo should-not-run');

    // Empty PATH: `spawn('node', …)` would fail with ENOENT; `spawn(process.execPath, …)`
    // does not consult PATH at all. Keep the OS essentials Windows needs to start a process.
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: '' };
    const tool = createSkillScriptTool({ scriptsDir, env });

    for (const [script, expected] of [
      ['nopath.js', 'ok-js'],
      ['nopath.mjs', 'ok-mjs'],
      ['nopath.cjs', 'ok-cjs'],
    ] as const) {
      const result = await call(tool, { script });
      expect(result.isError).toBeUndefined();
      expect(result.content[0]?.text).toContain(expected);
    }

    const shell = await call(tool, { script: 'run.sh' });
    expect(shell.isError).toBe(true);
    expect(shell.content[0]?.text).toContain('仅支持 Node 可执行脚本');
  });

  it('runs with cwd at the workspace root and passes SECONDLOOP_WORKSPACE_DIR', async () => {
    await writeScript(
      'cwd.js',
      "process.stdout.write(JSON.stringify({ cwd: process.cwd(), ws: process.env.SECONDLOOP_WORKSPACE_DIR }));",
    );
    // Default workdir is the workspace root derived from `<workspace>/skill/scripts`.
    const tool = createSkillScriptTool({
      scriptsDir,
      env: { ...process.env, SECONDLOOP_WORKSPACE_DIR: workspace },
    });
    const result = await call(tool, { script: 'cwd.js' });
    expect(result.isError).toBeUndefined();
    const payloadLine = (result.content[0]?.text ?? '')
      .split('\n')
      .find((line) => line.startsWith('{'));
    const payload = JSON.parse(payloadLine!) as { cwd: string; ws: string };
    expect(await realpath(payload.cwd)).toBe(await realpath(workspace));
    expect(await realpath(payload.ws)).toBe(await realpath(workspace));
  });

  it('buildSkillScriptEnv passes SECONDLOOP_WORKSPACE_DIR but no credentials', () => {
    expect(SKILL_SCRIPT_ENV_ALLOWLIST).toContain('SECONDLOOP_WORKSPACE_DIR');
    const env = buildSkillScriptEnv({
      SECONDLOOP_WORKSPACE_DIR: '/tmp/ws',
      SECONDLOOP_LLM_PROXY_TOKEN: 'llm-proxy-token-sentinel',
    });
    expect(env['SECONDLOOP_WORKSPACE_DIR']).toBe('/tmp/ws');
    expect(env['SECONDLOOP_LLM_PROXY_TOKEN']).toBeUndefined();
  });

  it('buildSkillScriptEnv drops every non-allow-listed variable', () => {
    const env = buildSkillScriptEnv({
      PATH: '/usr/bin',
      HOME: '/home/skill',
      LANG: 'C.UTF-8',
      SECONDLOOP_LLM_PROXY_TOKEN: 'llm-proxy-token-sentinel',
      DATABASE_URL: 'postgres://user:pass@host/db',
    });
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/skill', LANG: 'C.UTF-8' });
  });

  it('truncates stdout and stderr at 16 KiB and marks them truncated', async () => {
    await writeScript(
      'huge.js',
      [
        `process.stdout.write('a'.repeat(${String(SKILL_SCRIPT_STDOUT_MAX_BYTES * 2)}));`,
        `process.stderr.write('b'.repeat(${String(SKILL_SCRIPT_STDERR_MAX_BYTES * 2)}));`,
      ].join('\n'),
    );

    const tool = createSkillScriptTool({ scriptsDir });
    const result = await call(tool, { script: 'huge.js' });
    expect(result.isError).toBeUndefined();
    const text = result.content[0]?.text ?? '';
    expect(text).toContain('…truncated');
    expect(text).not.toContain('a'.repeat(SKILL_SCRIPT_STDOUT_MAX_BYTES + 100));
    expect(text).not.toContain('b'.repeat(SKILL_SCRIPT_STDERR_MAX_BYTES + 100));
    expect(result.details?.['stdoutTruncated']).toBe(true);
    expect(result.details?.['stderrTruncated']).toBe(true);
  });

  it('kills a timed-out script with SIGKILL and returns an error result', async () => {
    const pidFile = join(workspace, 'timeout.pid');
    await writeScript(
      'hang.js',
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    // A generous timeout so the child has time to boot and publish its pid under load; the
    // point of the test is that the timeout kills it, not that 150 ms is enough to start.
    const tool = createSkillScriptTool({ scriptsDir, timeoutMs: 1_000 });
    const startedAt = Date.now();
    const running = call(tool, { script: 'hang.js' });
    const pidReading = waitForPidFile(pidFile);
    const result = await running;
    const elapsedMs = Date.now() - startedAt;

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('脚本执行失败');
    expect(result.content[0]?.text).toContain('超时');
    expect(result.content[0]?.text).toContain('请自行兜底完成');
    expect(elapsedMs).toBeLessThan(5_000);
    expect(SKILL_SCRIPT_TIMEOUT_MS).toBe(30_000);

    const pid = await pidReading;
    expect(Number.isInteger(pid)).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('kills the whole process group and settles when a timed-out script spawns a grandchild', async () => {
    const pidFile = join(workspace, 'grandchild.pids.json');
    await writeScript(
      'spawn-child.js',
      [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.pid, child: grandchild.pid }));`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    const tool = createSkillScriptTool({ scriptsDir, timeoutMs: 1_000 });
    const startedAt = Date.now();
    const running = call(tool, { script: 'spawn-child.js' });
    let pids: { parent: number; child: number } | undefined;
    const deadline = Date.now() + 4_000;
    while (pids === undefined) {
      try {
        const parsed = JSON.parse(await readFile(pidFile, 'utf8')) as {
          parent?: unknown;
          child?: unknown;
        };
        if (typeof parsed.parent === 'number' && typeof parsed.child === 'number') {
          pids = { parent: parsed.parent, child: parsed.child };
        }
      } catch {
        // Keep waiting for the script to start and write its pids.
      }
      if (pids === undefined) {
        if (Date.now() > deadline) throw new Error('grandchild pids never appeared');
        await sleep(10);
      }
    }

    const result = await running;
    const elapsedMs = Date.now() - startedAt;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('超时');
    expect(elapsedMs).toBeLessThan(5_000);
    await waitForDead(pids.parent);
    await waitForDead(pids.child);
  });

  it('kills the child when the call signal is aborted', async () => {
    const pidFile = join(workspace, 'abort.pid');
    await writeScript(
      'abort.js',
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    const tool = createSkillScriptTool({ scriptsDir });
    const controller = new AbortController();
    const running = call(tool, { script: 'abort.js' }, controller.signal);
    // Abort only once the child is provably running, so the test asserts the kill instead of
    // racing the spawn: an abort that lands before the child starts never produces a pid.
    const pid = await waitForPidFile(pidFile);
    controller.abort();
    const result = await running;

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('已中止');
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it(
    'kills the whole tree (parent/child/grandchild) on timeout',
    async () => {
      const pids = await runTreeKillScenario('timeout');
      await waitForDead(pids.parent);
      await waitForDead(pids.child);
      await waitForDead(pids.grandchild);
    },
    20_000,
  );

  it(
    'kills the whole tree (parent/child/grandchild) on AbortSignal',
    async () => {
      const pids = await runTreeKillScenario('abort');
      await waitForDead(pids.parent);
      await waitForDead(pids.child);
      await waitForDead(pids.grandchild);
    },
    20_000,
  );

  it('refuses traversal, absolute paths and symlink escapes with an error result', async () => {
    const escapeMarker = join(workspace, 'escape-ran');
    const outside = join(workspace, 'outside.js');
    await writeFile(
      outside,
      `require('node:fs').writeFileSync(${JSON.stringify(escapeMarker)}, 'ran');`,
      'utf8',
    );
    await writeScript('ok.js', "process.stdout.write('ok');");
    await symlink(outside, join(scriptsDir, 'link.js'));

    const tool = createSkillScriptTool({ scriptsDir });

    const traversal = await call(tool, { script: '../outside.js' });
    expect(traversal.isError).toBe(true);
    expect(traversal.content[0]?.text).toContain('越界');
    expect(traversal.content[0]?.text).toContain('请自行兜底完成');

    const absolute = await call(tool, { script: join(scriptsDir, 'ok.js') });
    expect(absolute.isError).toBe(true);
    expect(absolute.content[0]?.text).toContain('绝对路径');

    const symlinkEscape = await call(tool, { script: 'link.js' });
    expect(symlinkEscape.isError).toBe(true);
    expect(symlinkEscape.content[0]?.text).toContain('越界');

    const missing = await call(tool, { script: 'missing.js' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain('脚本执行失败');

    const empty = await call(tool, { script: '' });
    expect(empty.isError).toBe(true);
    expect(empty.content[0]?.text).toContain('脚本执行失败');

    await writeScript('run.sh', 'echo should-not-run');
    const shell = await call(tool, { script: 'run.sh' });
    expect(shell.isError).toBe(true);
    expect(shell.content[0]?.text).toContain('仅支持 Node 可执行脚本');

    // None of the refused scripts may have executed.
    await expect(readFile(escapeMarker, 'utf8')).rejects.toThrow();
  });

  it('returns a non-zero exit as a scrubbed isError result for the model to recover from', async () => {
    await writeScript(
      'fail.js',
      [
        "process.stderr.write('boom token=fail-secret-sentinel Authorization: Bearer abc.def.ghi');",
        'process.exitCode = 3;',
      ].join('\n'),
    );

    const tool = createSkillScriptTool({ scriptsDir });
    const result = await call(tool, { script: 'fail.js' });
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? '';
    expect(text).toContain('脚本执行失败');
    expect(text).toContain('退出码 3');
    expect(text).toContain('请自行兜底完成');
    expect(text).toContain('token=***');
    expect(text).not.toContain('abc.def.ghi');
  });
});

describe('killAllActiveScripts (Issue #182 R1)', () => {
  it('terminates an in-flight script tree before the tool call settles', async () => {
    const pidFile = join(workspace, 'killall.pid');
    await writeScript(
      'killall.js',
      [
        "const fs = require('node:fs');",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    const tool = createSkillScriptTool({ scriptsDir, timeoutMs: 60_000 });
    const running = call(tool, { script: 'killall.js' });
    const pid = await waitForPidFile(pidFile);

    await killAllActiveScripts();
    const result = await running;

    expect(result.isError).toBe(true);
    await waitForDead(pid);
  });
});

describe('process-group cleanup when the root exits first (Issue #182 R2)', () => {
  it('killAllActiveScripts still terminates a grandchild left alive after the root exits', async () => {
    const pidFile = join(workspace, 'orphan.json');
    await writeScript(
      'orphan.js',
      [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const g = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], {",
        "  stdio: ['ignore', 'inherit', 'inherit'],",
        '});',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.pid, grandchild: g.pid }));`,
        'setTimeout(() => process.exit(0), 150);',
      ].join('\n'),
    );

    const tool = createSkillScriptTool({ scriptsDir, timeoutMs: 60_000 });
    const running = call(tool, { script: 'orphan.js' });

    let pids: { parent: number; grandchild: number } | undefined;
    const deadline = Date.now() + 4_000;
    for (;;) {
      try {
        const parsed = JSON.parse(await readFile(pidFile, 'utf8')) as {
          parent: number;
          grandchild: number;
        };
        if (Number.isInteger(parsed.grandchild) && parsed.grandchild > 0) {
          pids = parsed;
          break;
        }
      } catch {
        // Not written yet.
      }
      if (Date.now() > deadline) throw new Error('orphan pids never appeared');
      await sleep(10);
    }

    // The script root exits on its own; the grandchild keeps the process group alive.
    await waitForDead(pids.parent);
    await killAllActiveScripts();
    const result = await running;

    expect(result.content[0]?.text).toBeTruthy();
    await waitForDead(pids.grandchild);
    // The descendant must be actually gone, not merely re-parented.
    let killError: NodeJS.ErrnoException | undefined;
    try {
      process.kill(pids.grandchild, 0);
    } catch (error) {
      killError = error as NodeJS.ErrnoException;
    }
    expect(killError?.code).toBe('ESRCH');
  });
});
