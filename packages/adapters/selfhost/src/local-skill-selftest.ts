import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { SKILL_EVOLVE_SELF_TEST_TIMEOUT_MS } from '@secondloop/core';
import type {
  SkillSelfTestCheck,
  SkillSelfTestRequest,
  SkillSelfTestResult,
  SkillSelfTestRunner,
} from '@secondloop/core/ports';
import {
  ProcessRegistry,
  getSharedProcessRegistry,
  killProcessTree,
  nonceArg,
  removeDirWithRetry,
  resolveNodeEnv,
} from './local-process-tree.js';
import {
  copyReplayInput,
  isSafeSelfTestScriptPath,
  parseSelfTestOutput,
  selftestEntrypointSource,
} from './skill-selftest-shared.js';

/**
 * Local (no-Docker) skill self-test runner (Issue #182).
 *
 * The Docker backend runs the self-test entrypoint in a throwaway `--network none` container.
 * A desktop install has no daemon, so this runner materialises the same entrypoint into an
 * isolated `mkdtemp` workspace and runs it with `process.execPath`. Every hardening the Docker
 * path had that still applies is kept: `validateSkillMarkdown` before any script runs, the
 * `isSafeSelfTestScriptPath` / `.sh` rejection, the `copyReplayInput` symlink defence, `0600`
 * materialised files, a whole-tree timeout kill, and `removeDirWithRetry` cleanup. Each run is
 * also registered in the SAME shared `ProcessRegistry` as the sandbox (with its own nonce
 * argv) so a crashed control plane can sweep a leaked self-test tree on the next start.
 *
 * It is deliberately HONEST about what it cannot do: a local child shares the host network,
 * so there is no kernel-level `network: 'none'`. The result carries a readable note saying so
 * rather than claiming Docker isolation that does not exist.
 */

export interface LocalSkillSelfTestOptions {
  /**
   * Host-side `SKILL.md` validator (inject the real `parseSkillManifest`). Required and
   * fail-closed, matching the Docker backend: a candidate with invalid frontmatter never
   * reaches the entrypoint.
   */
  validateSkillMarkdown: (markdown: string, filePath: string) => void;
  /** Directory for the throwaway workspace; defaults to `os.tmpdir()`. */
  workdirRoot?: string;
  /** Overall wall-clock budget; defaults to the locked 60 s constant. */
  timeoutMs?: number;
  /** Node executable; defaults to `process.execPath` (tests inject). */
  execPath?: string;
  /** Shared registry for `workdirRoot` (the factory passes the sandbox's instance). */
  registry?: ProcessRegistry;
}

export interface LocalSkillSelfTest extends SkillSelfTestRunner {
  /** Reject new runs and terminate/join active self-test trees (called by sandbox.cleanup). */
  cleanup(): Promise<void>;
}

const CHECK_OUTPUT_LIMIT = 600;
const SUMMARY_LIMIT = 4_000;

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

/**
 * The honest disclosure that the local mode has no kernel network isolation. Appended as a
 * passing (`ok: true`) check so it never fails a gate, but is visible in the result.
 */
const NETWORK_ISOLATION_NOTE: SkillSelfTestCheck = {
  script: 'network-isolation',
  phase: 'package',
  ok: true,
  message:
    '本机模式未启用内核断网隔离（无 Docker --network none），OS 硬沙箱隔离将在二期提供；本自测仅校验脚本可运行与产物契约。',
};

function withIsolationNote(checks: SkillSelfTestCheck[]): SkillSelfTestCheck[] {
  return [NETWORK_ISOLATION_NOTE, ...checks];
}

interface ActiveSelfTest {
  terminate: () => Promise<boolean>;
  done: Promise<void>;
}

export function createLocalSkillSelfTest(
  options: LocalSkillSelfTestOptions,
): LocalSkillSelfTest {
  const timeoutMs = options.timeoutMs ?? SKILL_EVOLVE_SELF_TEST_TIMEOUT_MS;
  const workdirRoot = options.workdirRoot ?? tmpdir();
  const execPath = options.execPath ?? process.execPath;
  // Shared with the sandbox when the factory wires both (same serialized queue + startup
  // barrier); a standalone instance gets the process-wide registry for the resolved root.
  const registry = options.registry ?? getSharedProcessRegistry(workdirRoot);
  void registry.ensureStartupReconcile().catch(() => ({ killed: 0, skipped: 0, dead: 0 }));

  let closing = false;
  const activeRuns = new Set<ActiveSelfTest>();

  async function runInternal(request: SkillSelfTestRequest): Promise<SkillSelfTestResult> {
    const startedAt = Date.now();
    const closedResult = (): SkillSelfTestResult => ({
      ok: false,
      exitCode: null,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      stdout: '',
      stderr: '',
      checks: withIsolationNote([]),
      error: '本机自测运行器正在关闭，拒绝新的自测',
    });
    if (closing) return closedResult();

    // Fail closed before touching disk if the candidate's frontmatter is invalid.
    try {
      options.validateSkillMarkdown(request.skillMarkdown, 'SKILL.md');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const message = `SKILL.md frontmatter 解析失败：${detail}`;
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
        checks: withIsolationNote([{ script: 'SKILL.md', phase: 'package', ok: false, message }]),
        error: message,
      };
    }

    let workspaceDir: string | null = null;
    let child: ChildProcess | null = null;
    let jobId: string | null = null;
    let timedOut = false;
    let keepRecord = false;
    let exitCode: number | null = null;
    let stdout = '';
    let stderr = '';
    let terminateCurrent: (() => Promise<boolean>) | null = null;
    let active: ActiveSelfTest | null = null;
    let resolveDone: () => void = () => {};

    // P1-04: register this run SYNCHRONOUSLY before the first await so a zero-delay
    // cleanup() sees the preparation-phase run and waits for its final cleanup.
    const done = new Promise<void>((resolvePromise) => {
      resolveDone = resolvePromise;
    });
    active = {
      terminate: async () => (terminateCurrent !== null ? terminateCurrent() : true),
      done,
    };
    activeRuns.add(active);

    try {
      await mkdir(workdirRoot, { recursive: true });
      workspaceDir = await mkdtemp(join(workdirRoot, 'sl-selftest-'));
      jobId = basename(workspaceDir);
      const nonce = randomUUID();

      const skillDir = join(workspaceDir, 'skill');
      const scriptsDir = join(skillDir, 'scripts');
      await mkdir(scriptsDir, { recursive: true, mode: 0o700 });
      await chmod(skillDir, 0o700).catch(() => {});
      await writeFile(join(skillDir, 'SKILL.md'), request.skillMarkdown, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await chmod(join(skillDir, 'SKILL.md'), 0o600).catch(() => {});

      for (const [relPath, source] of Object.entries(request.scripts ?? {})) {
        if (!isSafeSelfTestScriptPath(relPath)) {
          return {
            ok: false,
            exitCode: null,
            timedOut: false,
            durationMs: Date.now() - startedAt,
            stdout: '',
            stderr: '',
            checks: withIsolationNote([]),
            error: `invalid skill script path: ${JSON.stringify(relPath)}`,
          };
        }
        const target = join(scriptsDir, relPath);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, source, { encoding: 'utf8', mode: 0o600 });
        // Owner-only materialised temp scripts; the harness runs as the same user.
        await chmod(target, 0o600).catch(() => {});
      }

      const selftestDir = join(workspaceDir, 'selftest');
      const entrypointPath = join(selftestDir, 'run.mjs');
      await mkdir(selftestDir, { recursive: true, mode: 0o700 });
      await writeFile(entrypointPath, selftestEntrypointSource(request), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await chmod(entrypointPath, 0o600).catch(() => {});

      const inputDir = join(workspaceDir, 'input');
      const outputDir = join(workspaceDir, 'output');
      const tmpDir = join(workspaceDir, '.tmp');
      await mkdir(inputDir, { recursive: true, mode: 0o700 });
      await mkdir(outputDir, { recursive: true, mode: 0o700 });
      await mkdir(tmpDir, { recursive: true, mode: 0o700 });
      if (request.replay?.inputDir !== undefined && request.replay.inputDir !== '') {
        await copyReplayInput(request.replay.inputDir, inputDir);
      }

      const env = {
        ...resolveNodeEnv(process.env, tmpDir),
        SECONDLOOP_WORKSPACE_DIR: workspaceDir,
      };

      // P1-04: re-check the shutdown gate AFTER all file I/O and immediately BEFORE spawn;
      // if cleanup() raced the preparation phase we skip spawning entirely and return via
      // the finally block (which removes the workspace and releases cleanup()).
      if (closing) {
        return closedResult();
      }

      // `workspace` stays at argv[2]; the nonce is an extra independent argv token (argv[3])
      // the entrypoint ignores but orphan reconciliation can match exactly.
      const spawned = spawn(execPath, [entrypointPath, workspaceDir, nonceArg(nonce)], {
        cwd: workspaceDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      child = spawned;

      // P0-01: ONE termination promise shared by the timeout, cleanup(), and the finally block
      // — the child is never signalled twice, and an already-exited child is never signalled.
      let terminationPromise: Promise<boolean> | undefined;
      const terminate = (): Promise<boolean> => {
        if (terminationPromise === undefined) {
          terminationPromise = killProcessTree(spawned, { graceMs: 1_000 }).catch(() => false);
        }
        return terminationPromise;
      };
      terminateCurrent = terminate;

      // P1-05: install every listener and the timeout timer SYNCHRONOUSLY right after spawn,
      // before awaiting the registry write, so a fast exit or timeout can never be missed.
      spawned.stdout?.on('data', (chunk: Buffer | string) => {
        stdout = (stdout + chunk.toString()).slice(-SUMMARY_LIMIT * 4);
      });
      spawned.stderr?.on('data', (chunk: Buffer | string) => {
        stderr = (stderr + chunk.toString()).slice(-SUMMARY_LIMIT * 4);
      });
      const spawnErrorRef: { error: Error | null } = { error: null };
      let settled = false;
      let outcomeResolve!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
      let forceSettle: (() => void) | null = null;
      const outcome = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolvePromise) => {
          outcomeResolve = resolvePromise;
          let code: number | null = null;
          let signal: NodeJS.Signals | null = null;
          let drainTimer: NodeJS.Timeout | undefined;
          let killTimer: NodeJS.Timeout | undefined;
          const settle = (): void => {
            if (settled) return;
            settled = true;
            if (drainTimer !== undefined) clearTimeout(drainTimer);
            if (killTimer !== undefined) clearTimeout(killTimer);
            resolvePromise({ code, signal });
          };
          forceSettle = settle;
          spawned.once('exit', (exitCodeValue, exitSignal) => {
            code = exitCodeValue;
            signal = exitSignal;
            drainTimer = setTimeout(settle, 500);
            drainTimer.unref?.();
          });
          spawned.once('close', (closeCode, closeSignal) => {
            if (code === null && closeCode !== null) code = closeCode;
            if (signal === null && closeSignal !== null) signal = closeSignal;
            settle();
          });
          spawned.once('error', (error) => {
            spawnErrorRef.error = error;
            settle();
          });
          killTimer = setTimeout(() => {
            timedOut = true;
            // P1-05: even when termination returns false (unconfirmed) we MUST settle as a
            // failure and keep the registry record — never hang waiting for an exit event.
            void terminate().then((confirmed) => {
              if (!confirmed) {
                keepRecord = true;
                forceSettle?.();
              } else {
                // Confirmed dead; give a missed close a short bounded fallback.
                const fallback = setTimeout(() => forceSettle?.(), 500);
                fallback.unref?.();
              }
            });
          }, Math.max(100, timeoutMs));
          killTimer.unref?.();
        },
      );

      try {
        // Register AFTER listeners/timer are in place (P1-05).
        if (spawned.pid !== undefined) {
          await registry.register({
            pid: spawned.pid,
            pgid: process.platform === 'win32' ? undefined : spawned.pid,
            nonce,
            jobId,
            startedAt,
            workspaceDir,
            platform: process.platform,
            ownerPid: process.pid,
            entryPath: entrypointPath,
          });
        }

        const outcomeResult = await outcome;
        exitCode = outcomeResult.code;
      } catch (error) {
        // Registration failure must not leak the tree: kill and rethrow into the outer catch.
        await terminate().catch(() => false);
        throw error;
      }
      // Also fires when a concurrent cleanup()/timeout terminated the run.
      if (closing) {
        const confirmed = await terminate();
        if (!confirmed) keepRecord = true;
      }

      if (spawnErrorRef.error !== null) {
        return {
          ok: false,
          exitCode,
          timedOut,
          durationMs: Date.now() - startedAt,
          stdout: truncate(stdout, SUMMARY_LIMIT),
          stderr: truncate(stderr, SUMMARY_LIMIT),
          checks: withIsolationNote([]),
          error: `本机自测无法启动子进程：${spawnErrorRef.error.message}`,
        };
      }

      const parsed = parseSelfTestOutput(stdout);
      const durationMs = Date.now() - startedAt;

      if (timedOut) {
        const confirmed = await terminate();
        if (!confirmed) keepRecord = true;
        return {
          ok: false,
          exitCode,
          timedOut: true,
          durationMs,
          stdout: truncate(stdout, SUMMARY_LIMIT),
          stderr: truncate(stderr, SUMMARY_LIMIT),
          checks: withIsolationNote(parsed?.checks ?? []),
          error: confirmed
            ? `本机自测超时（${String(timeoutMs)}ms，已整树强制终止）`
            : `本机自测超时（${String(timeoutMs)}ms，未能确认进程树已终止，保留登记记录）`,
        };
      }
      if (parsed === null) {
        return {
          ok: false,
          exitCode,
          timedOut: false,
          durationMs,
          stdout: truncate(stdout, SUMMARY_LIMIT),
          stderr: truncate(stderr, SUMMARY_LIMIT),
          checks: withIsolationNote([]),
          error: `本机自测未输出结果 JSON（退出码 ${String(exitCode)}）：${truncate(stdout.trim(), CHECK_OUTPUT_LIMIT)}`,
        };
      }
      return {
        ok: parsed.ok && exitCode === 0,
        exitCode,
        timedOut: false,
        durationMs,
        stdout: truncate(stdout, SUMMARY_LIMIT),
        stderr: truncate(stderr, SUMMARY_LIMIT),
        checks: withIsolationNote(parsed.checks),
        ...(parsed.degraded === true ? { degraded: true } : {}),
        ...(parsed.ok && exitCode === 0
          ? {}
          : {
              error:
                parsed.error ??
                `本机自测未通过（退出码 ${String(exitCode)}）：${
                  parsed.checks
                    .filter((check) => !check.ok)
                    .map((check) => `${check.script}:${check.message ?? check.phase}`)
                    .join('; ') || '未知原因'
                }`,
            }),
      };
    } catch (error) {
      return {
        ok: false,
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: truncate(stdout, SUMMARY_LIMIT),
        stderr: truncate(stderr, SUMMARY_LIMIT),
        checks: withIsolationNote([]),
        error: `本机自测执行失败：${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      let confirmed = true;
      if (child !== null) {
        // Reuse the same single termination promise (never a second kill).
        const terminate = terminateCurrent as (() => Promise<boolean>) | null;
        if (terminate !== null) {
          confirmed = await terminate();
        } else {
          confirmed = await killProcessTree(child, { graceMs: 1_000 }).catch(() => false);
        }
        if (!confirmed) keepRecord = true;
      }
      // P1-06: keep the registry record (and workspace) when termination is unconfirmed so
      // the next sweep can retry; only drop it after a confirmed kill/exited child.
      if (jobId !== null && !keepRecord) {
        await registry.unregister(jobId).catch(() => {});
      }
      if (workspaceDir !== null && confirmed) {
        await removeDirWithRetry(workspaceDir).catch(() => {});
      }
      // Remove from cleanup tracking only after unregister/cleanup decisions are done.
      if (active !== null) {
        activeRuns.delete(active);
      }
      resolveDone();
    }
  }

  return {
    run: runInternal,
    async cleanup(): Promise<void> {
      closing = true;
      const snapshot = [...activeRuns];
      await Promise.allSettled(
        snapshot.map(async (entry) => {
          await entry.terminate().catch(() => false);
          await entry.done.catch(() => undefined);
        }),
      );
    },
  };
}
