import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import {
  SKILL_EVOLVE_TOOL_NAME,
  SKILL_SCRIPT_STDERR_MAX_BYTES,
  SKILL_SCRIPT_STDOUT_MAX_BYTES,
  SKILL_SCRIPT_TIMEOUT_MS,
  scrubPatterns,
} from '@secondloop/core';

/**
 * `run_skill_script` — the single controlled way a non-public Skill runs one of its
 * companion scripts (Issue #42).
 *
 * The skill variant's `scripts/` directory is mounted read-only at
 * `/workspace/skill/scripts`. This tool only ever spawns Node on one file *inside* that
 * directory:
 *
 * - no shell is involved (`shell: false`, an argv array, never a command string), so a
 *   script name cannot inject flags or shell syntax;
 * - the resolved and real (symlink-followed) path must stay inside the scripts directory,
 *   so `../`, an absolute path, or a symlink pointing out of the mount is refused;
 * - the child receives a small allow-listed environment only — never the platform's LLM
 *   proxy token, browser MCP token, control URL, callback secret or any other credential;
 * - a timeout or an aborted call kills the child with SIGKILL;
 * - stdout/stderr are capped at 16 KiB each with an explicit `…truncated` marker;
 * - a failed/timed-out script is returned as an `isError: true` tool result for the model
 *   to recover from, not thrown, so the node is not torn down by one bad script run.
 */

/**
 * The only environment variables a skill script may inherit from the container process.
 *
 * Every entry is operational (binary lookup, locale, temp/home) and carries no credential
 * or platform endpoint. Anything else — `SECONDLOOP_LLM_PROXY_TOKEN`,
 * `SECONDLOOP_BROWSER_MCP_TOKEN`, `SECONDLOOP_CONTROL_URL`, callback secrets — is dropped.
 */
export const SKILL_SCRIPT_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'NODE_ENV',
  'TZ',
  // Windows requires these to resolve the system directory, the console, and per-user
  // temp/home; without them a spawned `node` fails to start or cannot write its own temp
  // files. They are paths/flags, not credentials.
  'SystemRoot',
  'SystemDrive',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'APPDATA',
  // The workspace root, so a script can resolve `/workspace`-relative contracts portably.
  // This is a path, not a credential, so it is safe to pass through.
  'SECONDLOOP_WORKSPACE_DIR',
] as const;

export interface SkillScriptToolOptions {
  /** Directory the scripts are mounted in (`<workspace>/skill/scripts`). */
  scriptsDir: string;
  /** Working directory for the child. Defaults to the workspace root (`scriptsDir/../..`). */
  workdir?: string;
  /** Wall-clock limit for one run. Defaults to the locked 30 s contract. */
  timeoutMs?: number;
  stdoutMaxBytes?: number;
  stderrMaxBytes?: number;
  /** Source environment to whitelist from. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/** Build the minimal environment handed to a skill script. */
export function buildSkillScriptEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SKILL_SCRIPT_ENV_ALLOWLIST) {
    const value = source[key];
    if (typeof value === 'string' && value !== '') env[key] = value;
  }
  // A skill script runs under `process.execPath`, which is the Electron binary when the
  // harness itself is Electron-hosted. `ELECTRON_RUN_AS_NODE` makes that binary behave as a
  // plain Node runtime instead of trying to open an app window.
  if (process.versions.electron !== undefined) env['ELECTRON_RUN_AS_NODE'] = '1';
  return env;
}

/** Send a signal to a child's process group, falling back to the direct child. */
function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    // ESRCH means the group is already gone — normal after a prior kill.
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    try {
      process.kill(pid, signal);
    } catch {
      // The group and the child are both gone.
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}

/** Absolute `ps` (never looked up through `PATH`), so an empty PATH cannot hide the probe. */
function findPsPath(): string | undefined {
  for (const candidate of ['/bin/ps', '/usr/bin/ps']) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Whether any process still belongs to the child's process group.
 *
 * A `kill(-pgid, 0)` ESRCH is the cheap definitive "gone" answer. When something is alive we
 * also confirm with an absolute-path `ps` listing so a signal that is merely queued does not
 * read as still-running. Falls back to the signal probe if `ps` is unavailable.
 */
async function processGroupAlive(pgid: number): Promise<boolean> {
  try {
    process.kill(-pgid, 0);
  } catch {
    return false;
  }
  const ps = findPsPath();
  if (ps === undefined) return true;
  return await new Promise<boolean>((resolvePromise) => {
    let output = '';
    try {
      const proc = spawn(ps, ['-A', '-o', 'pid=,pgid='], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore.
        }
        resolvePromise(true);
      }, 2_000);
      timer.unref?.();
      proc.stdout?.on('data', (chunk: Buffer | string) => {
        output += chunk.toString();
      });
      proc.on('error', () => {
        clearTimeout(timer);
        resolvePromise(true);
      });
      proc.on('close', () => {
        clearTimeout(timer);
        const alive = output.split('\n').some((line) => {
          const columns = line.trim().split(/\s+/u);
          return columns.length >= 2 && Number(columns[1]) === pgid;
        });
        resolvePromise(alive);
      });
    } catch {
      resolvePromise(true);
    }
  });
}

/** Resolve true once the child itself has exited, false if the deadline passes first. */
function waitForChildExit(child: ChildProcess, deadlineMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolvePromise) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolvePromise(value);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), deadlineMs);
    timer.unref?.();
    child.once('exit', onExit);
  });
}

async function waitForGroupGone(pgid: number, deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    if (!(await processGroupAlive(pgid))) return true;
    if (Date.now() >= deadline) return false;
    await delay(50);
  }
}

/**
 * Windows-only tree kill: `taskkill /T /F` starts at the parent PID and force-kills every
 * descendant. Its exit is awaited (with a timeout); if it fails or is missing we probe the
 * direct child and fall back to `child.kill('SIGKILL')`.
 */
async function taskkillTree(child: ChildProcess): Promise<number | null> {
  const pid = child.pid;
  if (pid === undefined) return null;
  const taskkill = join(process.env['SystemRoot'] || 'C:\\Windows', 'System32', 'taskkill.exe');
  const exitCode = await new Promise<number | null>((done) => {
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      done(code);
    };
    try {
      const proc = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore.
        }
        finish(null);
      }, 5_000);
      timer.unref?.();
      proc.on('error', () => {
        clearTimeout(timer);
        finish(null);
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        finish(code);
      });
    } catch {
      finish(null);
    }
  });
  // taskkill missing or failed: probe liveness and fall back to the direct child.
  try {
    process.kill(pid, 0);
  } catch {
    return exitCode;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Already gone.
  }
  return exitCode;
}

type ActiveScript = { terminate: () => Promise<boolean> };
const activeScripts = new Set<ActiveScript>();

/**
 * Terminate every script tree still running.
 *
 * `main.ts` awaits this on SIGTERM/SIGINT/stdin-abort before printing the metrics payload, so
 * a stopped job never leaves an orphaned script (and its grandchildren) behind.
 */
export async function killAllActiveScripts(): Promise<void> {
  const snapshot = [...activeScripts];
  await Promise.allSettled(snapshot.map((entry) => entry.terminate()));
}

/**
 * Cross-platform process-tree termination that resolves only after the tree is gone.
 *
 * POSIX: SIGTERM the process group, wait out a bounded grace, then SIGKILL and verify the
 * group is empty before resolving (no unref'd "fire and forget" timer). Windows:
 * `taskkill /T /F`, awaited, then a liveness probe and `child.kill` fallback. Pipes are
 * destroyed at the end so an inherited descriptor cannot keep the tool call open.
 */
async function terminateProcessTree(child: ChildProcess, graceMs = 300): Promise<boolean> {
  const pid = child.pid;
  let confirmed = true;
  try {
    if (pid === undefined) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Not spawned yet.
      }
    } else if (process.platform === 'win32') {
      const taskkillCode = await taskkillTree(child);
      // `taskkill /T` may report before the OS has reaped the direct child; bound the wait.
      const exited = await waitForChildExit(child, 2_000);
      const rootGone = exited || child.exitCode !== null || child.signalCode !== null;
      // A non-zero/missing taskkill exit means the whole tree kill was not confirmed, even if
      // the direct child died, so keep the active entry for a later killAll retry.
      confirmed = taskkillCode === 0 && rootGone;
    } else {
      signalProcessGroup(pid, 'SIGTERM');
      await waitForChildExit(child, graceMs);
      // The root PID dying is not proof the tree is gone: a descendant can keep the group
      // alive. Escalate on the real pgid and confirm the group is empty.
      if (await processGroupAlive(pid)) {
        signalProcessGroup(pid, 'SIGKILL');
        confirmed = await waitForGroupGone(pid, 2_000);
        if (!confirmed) {
          // One more bounded attempt in case a signal was queued behind a busy loop.
          signalProcessGroup(pid, 'SIGKILL');
          confirmed = await waitForGroupGone(pid, 500);
        }
      }
    }
  } finally {
    // A descendant that inherited the pipes and ignores signals must not keep the tool call
    // (or the harness) waiting on stdio that will never close.
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
  return confirmed;
}

function scriptFailure(summary: string): AgentToolResult {
  const clean = scrubPatterns(summary).replace(/\s+/gu, ' ').trim();
  return {
    content: [
      {
        type: 'text',
        text: `脚本执行失败：${clean === '' ? '未知错误' : clean}，请自行兜底完成`,
      },
    ],
    details: undefined,
    isError: true,
  };
}

/** True when `candidate` is a strict descendant of `root` (both already resolved). */
function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function resolveContainedScript(
  scriptsDir: string,
  raw: unknown,
): Promise<{ path: string } | { error: string }> {
  if (typeof raw !== 'string' || raw.trim() === '') return { error: 'script 不能为空' };
  if (raw !== raw.trim()) return { error: 'script 路径前后不能有空白' };
  if (raw.includes('\0')) return { error: 'script 路径非法' };
  if (isAbsolute(raw)) return { error: '不允许绝对路径' };
  if (raw.includes('\\')) return { error: '不允许反斜杠路径' };

  const root = resolve(scriptsDir);
  const candidate = resolve(root, raw);
  if (!isStrictlyInside(root, candidate)) {
    return { error: '脚本路径越界（必须位于 scripts 目录内）' };
  }
  const lowerPath = candidate.toLowerCase();
  if (
    !lowerPath.endsWith('.js') &&
    !lowerPath.endsWith('.mjs') &&
    !lowerPath.endsWith('.cjs')
  ) {
    return { error: '仅支持 Node 可执行脚本（.js/.mjs/.cjs）' };
  }

  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return { error: 'scripts 目录不存在' };
  }
  let realCandidate: string;
  try {
    realCandidate = await realpath(candidate);
  } catch {
    return { error: '脚本文件不存在' };
  }
  if (!isStrictlyInside(realRoot, realCandidate)) {
    return { error: '脚本路径越界（符号链接指向 scripts 目录外）' };
  }
  try {
    const info = await stat(realCandidate);
    if (!info.isFile()) return { error: '目标不是普通文件' };
  } catch {
    return { error: '无法读取脚本文件' };
  }
  return { path: realCandidate };
}

/** Stop one output stream after `maxBytes` while still counting everything written. */
class BoundedOutput {
  private readonly chunks: Buffer[] = [];
  private kept = 0;
  totalBytes = 0;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer | string): void {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    this.totalBytes += buffer.byteLength;
    if (this.kept >= this.maxBytes) return;
    const remaining = this.maxBytes - this.kept;
    const slice = buffer.byteLength <= remaining ? buffer : buffer.subarray(0, remaining);
    this.chunks.push(slice);
    this.kept += slice.byteLength;
  }

  text(): { value: string; truncated: boolean; totalBytes: number } {
    const buffer = Buffer.concat(this.chunks);
    let value = buffer.toString('utf8');
    if (buffer.byteLength < this.totalBytes) {
      // Do not leave a dangling replacement character from a multi-byte code point cut in
      // half at the byte cap.
      value = decodeCompleteUtf8(buffer);
      value += '\n…truncated';
      return { value, truncated: true, totalBytes: this.totalBytes };
    }
    return { value, truncated: false, totalBytes: this.totalBytes };
  }
}

/** Decode a buffer, dropping any incomplete trailing UTF-8 sequence instead of emitting U+FFFD. */
function decodeCompleteUtf8(buffer: Buffer): string {
  let end = buffer.byteLength;
  let back = 0;
  while (back < 3 && end - back > 0 && (buffer[end - 1 - back]! & 0xc0) === 0x80) back += 1;
  if (end - back > 0) {
    const lead = buffer[end - 1 - back]!;
    const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (needed > back + 1) end = end - back - 1;
  }
  return buffer.subarray(0, end).toString('utf8');
}

function errorExcerpt(stderrText: string, stdoutText: string): string {
  const raw = stderrText.trim() !== '' ? stderrText : stdoutText;
  if (raw.trim() === '') return '';
  const clean = scrubPatterns(raw).replace(/\s+/gu, ' ').trim();
  return clean.length > 300 ? `${clean.slice(0, 300)}…` : clean;
}

export function createSkillScriptTool(options: SkillScriptToolOptions): AgentTool {
  const scriptsDir = resolve(options.scriptsDir);
  const workdir = resolve(options.workdir ?? resolve(scriptsDir, '..', '..'));
  const timeoutMs = options.timeoutMs ?? SKILL_SCRIPT_TIMEOUT_MS;
  const stdoutMaxBytes = options.stdoutMaxBytes ?? SKILL_SCRIPT_STDOUT_MAX_BYTES;
  const stderrMaxBytes = options.stderrMaxBytes ?? SKILL_SCRIPT_STDERR_MAX_BYTES;
  const sourceEnv = options.env ?? process.env;

  return {
    name: SKILL_EVOLVE_TOOL_NAME,
    label: 'Run skill script',
    description:
      'Run a companion Node.js script from this skill\'s scripts directory (for example collect.js). ' +
      'Pass a path relative to /workspace/skill/scripts, optional string args and optional stdin. ' +
      'The script runs with a minimal environment and its stdout/stderr are each capped at 16 KiB.',
    parameters: {
      type: 'object',
      properties: {
        script: {
          type: 'string',
          description: 'Script file name or relative path inside /workspace/skill/scripts.',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional arguments passed directly after the script path (no shell).',
        },
        stdin: {
          type: 'string',
          description: 'Optional UTF-8 text piped to the script standard input.',
        },
      },
      required: ['script'],
      additionalProperties: false,
    } as never,

    execute: async (
      _toolCallId: string,
      params: unknown,
      signal?: AbortSignal,
    ): Promise<AgentToolResult> => {
      const record =
        params !== null && typeof params === 'object'
          ? (params as Record<string, unknown>)
          : {};

      let args: string[] = [];
      if (record['args'] !== undefined) {
        if (
          !Array.isArray(record['args']) ||
          !record['args'].every((entry) => typeof entry === 'string')
        ) {
          return scriptFailure('args 必须是字符串数组');
        }
        args = record['args'] as string[];
      }

      let stdin: string | undefined;
      if (record['stdin'] !== undefined) {
        if (typeof record['stdin'] !== 'string') return scriptFailure('stdin 必须是字符串');
        stdin = record['stdin'];
      }

      const resolved = await resolveContainedScript(scriptsDir, record['script']);
      if ('error' in resolved) return scriptFailure(resolved.error);
      if (signal?.aborted === true) return scriptFailure('已中止');

      const script = resolved.path;
      const scriptLabel =
        typeof record['script'] === 'string' ? record['script'].slice(0, 120) : 'script';
      const startedAt = Date.now();

      return await new Promise<AgentToolResult>((resolvePromise) => {
        let settled = false;
        let timedOut = false;
        let aborted = false;

        // `detached: true` puts the script in its own process group *on POSIX*, so a
        // timeout/abort can signal the whole group. On Windows the process group model is
        // different; there we use `taskkill /T /F` instead and keep the child attached.
        const child = spawn(process.execPath, [script, ...args], {
          env: buildSkillScriptEnv(sourceEnv),
          cwd: workdir,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          detached: process.platform !== 'win32',
          windowsHide: true,
        });

        const stdout = new BoundedOutput(stdoutMaxBytes);
        const stderr = new BoundedOutput(stderrMaxBytes);
        let timer: NodeJS.Timeout | undefined;
        let terminating: Promise<boolean> | undefined;
        let terminateConfirmed = false;
        let keepTracked = false;
        let activeEntry: ActiveScript | undefined;

        const beginTerminate = (retry = false): Promise<boolean> => {
          if (terminateConfirmed) return Promise.resolve(true);
          if (terminating === undefined || retry) {
            const attempt = terminateProcessTree(child)
              .then((ok) => {
                terminateConfirmed = ok;
                if (!ok) terminating = undefined;
                return ok;
              })
              .catch(() => false);
            terminating = attempt;
          }
          return terminating;
        };
        const cleanup = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          // When termination could not be confirmed, keep the entry so a later
          // `killAllActiveScripts()` can retry instead of losing the only handle.
          if (activeEntry !== undefined && !keepTracked) activeScripts.delete(activeEntry);
        };
        const finish = (result: AgentToolResult): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolvePromise(result);
        };
        const finishTerminated = (confirmed: boolean): void => {
          if (!confirmed) keepTracked = true;
          const warning = confirmed
            ? ''
            : '；警告：脚本后代进程组未确认退出，已保留跟踪记录供后续清理';
          if (timedOut) {
            finish(scriptFailure(`执行超时（${String(timeoutMs)}ms，已强制终止）${warning}`));
          } else if (aborted) {
            finish(scriptFailure(`已中止${warning}`));
          }
        };
        // Resolve only after the whole process tree is confirmed gone. This is what stops
        // `main.ts` from printing metrics and exiting while a script grandchild is still
        // alive after a timeout/abort.
        const terminateAndSettle = (): void => {
          void beginTerminate().then(finishTerminated);
        };
        const onAbort = (): void => {
          if (settled) return;
          aborted = true;
          terminateAndSettle();
        };

        // Register before wiring so a signal from `main.ts` can find and await this tree.
        activeEntry = {
          terminate: async () => {
            const ok = await beginTerminate(true);
            if (ok && activeEntry !== undefined) activeScripts.delete(activeEntry);
            return ok;
          },
        };
        activeScripts.add(activeEntry);

        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted === true) onAbort();

        timer = setTimeout(() => {
          timedOut = true;
          terminateAndSettle();
        }, timeoutMs);
        timer.unref?.();

        child.stdout?.on('data', (chunk: Buffer | string) => stdout.push(chunk));
        child.stderr?.on('data', (chunk: Buffer | string) => stderr.push(chunk));
        child.stdin?.on('error', () => {
          // EPIPE when a script exits before reading stdin is not a tool failure.
        });
        if (stdin !== undefined) child.stdin?.end(stdin);
        else child.stdin?.end();

        child.on('error', (error) => {
          void beginTerminate().finally(() => finish(scriptFailure(`无法启动脚本：${error.message}`)));
        });

        child.on('close', async (code, exitSignal) => {
          // A timeout/abort settles from `terminateAndSettle` only after the tree is gone.
          if (timedOut || aborted || settled) return;

          // The root process can exit while a descendant (`{ stdio: 'ignore' }` grandchild)
          // keeps the POSIX process group alive. Do not release the active entry without
          // first confirming the group is empty; if it cannot be confirmed, retain the entry
          // so `killAllActiveScripts()` can retry and surface the warning to the model.
          let groupConfirmed = true;
          if (process.platform !== 'win32' && child.pid !== undefined) {
            try {
              if (await processGroupAlive(child.pid)) {
                groupConfirmed = await terminateProcessTree(child);
              }
            } catch {
              // Do not swallow an unconfirmed/alive group: report and keep tracking.
              groupConfirmed = false;
            }
          }
          if (!groupConfirmed) keepTracked = true;
          if (settled) return;

          const out = stdout.text();
          const err = stderr.text();
          const durationMs = Date.now() - startedAt;
          const groupWarning = groupConfirmed
            ? ''
            : '；警告：脚本后代进程组未确认退出，已保留跟踪记录供后续清理';

          if (code !== 0) {
            const exitDescription =
              code !== null ? `退出码 ${String(code)}` : `被信号 ${exitSignal ?? '未知'} 终止`;
            const excerpt = errorExcerpt(err.value, out.value);
            finish(
              scriptFailure(
                `${excerpt === '' ? exitDescription : `${exitDescription}：${excerpt}`}${groupWarning}`,
              ),
            );
            return;
          }

          const lines = [`脚本 ${scriptLabel} 执行成功（退出码 0）`];
          if (out.value !== '') lines.push(`stdout:\n${out.value}`);
          if (err.value !== '') lines.push(`stderr:\n${err.value}`);
          if (out.value === '' && err.value === '') lines.push('无输出。');
          if (!groupConfirmed) lines.push('警告：脚本后代进程组未确认退出，已保留跟踪记录供后续清理。');
          finish({
            content: [{ type: 'text', text: lines.join('\n') }],
            details: {
              script: scriptLabel,
              exitCode: 0,
              durationMs,
              stdoutBytes: out.totalBytes,
              stderrBytes: err.totalBytes,
              stdoutTruncated: out.truncated,
              stderrTruncated: err.truncated,
              ...(groupConfirmed ? {} : { groupTerminationConfirmed: false }),
            },
          });
        });
      });
    },
  };
}
