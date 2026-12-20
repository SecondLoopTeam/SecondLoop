import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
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
  return env;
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

        // `detached: true` puts the script in its own process group, so a timeout/abort can
        // SIGKILL the whole group (P1-1). Killing only the direct child left a spawned
        // grandchild holding the stdout/stderr pipes open, which prevented `close` from ever
        // firing and hung the tool call forever.
        const child = spawn('node', [script, ...args], {
          env: buildSkillScriptEnv(sourceEnv),
          cwd: workdir,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          detached: true,
        });

        const stdout = new BoundedOutput(stdoutMaxBytes);
        const stderr = new BoundedOutput(stderrMaxBytes);
        let timer: NodeJS.Timeout | undefined;
        let graceTimer: NodeJS.Timeout | undefined;

        const cleanup = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          if (graceTimer !== undefined) clearTimeout(graceTimer);
          signal?.removeEventListener('abort', onAbort);
        };
        const finish = (result: AgentToolResult): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolvePromise(result);
        };
        const killChild = (): void => {
          // Prefer the process group so grandchildren die with the script. Fall back to the
          // direct child when the group is already gone or unsupported (e.g. Windows).
          if (child.pid !== undefined) {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              try {
                child.kill('SIGKILL');
              } catch {
                // Already gone.
              }
            }
          } else {
            try {
              child.kill('SIGKILL');
            } catch {
              // Not spawned yet.
            }
          }
          // Destroying the pipes lets pending streams close even if some process outside the
          // group still inherited a descriptor.
          child.stdout?.destroy();
          child.stderr?.destroy();
        };
        const finishTerminated = (): void => {
          if (timedOut) {
            finish(scriptFailure(`执行超时（${String(timeoutMs)}ms，已强制终止）`));
          } else if (aborted) {
            finish(scriptFailure('已中止'));
          }
        };
        // A bounded settle fallback: once killed, either `close` arrives or the exit/grace
        // timer resolves the promise after a short grace so the tool can never hang.
        const armSettleGrace = (): void => {
          if (settled || graceTimer !== undefined) return;
          graceTimer = setTimeout(() => {
            graceTimer = undefined;
            finishTerminated();
          }, 100);
          graceTimer.unref?.();
        };
        const onAbort = (): void => {
          aborted = true;
          killChild();
          armSettleGrace();
        };

        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted === true) onAbort();

        timer = setTimeout(() => {
          timedOut = true;
          killChild();
          armSettleGrace();
        }, timeoutMs);
        timer.unref?.();

        child.on('exit', () => {
          if (timedOut || aborted) armSettleGrace();
        });
        child.stdout?.on('data', (chunk: Buffer | string) => stdout.push(chunk));
        child.stderr?.on('data', (chunk: Buffer | string) => stderr.push(chunk));
        child.stdin?.on('error', () => {
          // EPIPE when a script exits before reading stdin is not a tool failure.
        });
        if (stdin !== undefined) child.stdin?.end(stdin);
        else child.stdin?.end();

        child.on('error', (error) => {
          finish(scriptFailure(`无法启动脚本：${error.message}`));
        });

        child.on('close', (code, exitSignal) => {
          const out = stdout.text();
          const err = stderr.text();
          const durationMs = Date.now() - startedAt;

          if (timedOut) {
            finish(scriptFailure(`执行超时（${String(timeoutMs)}ms，已强制终止）`));
            return;
          }
          if (aborted) {
            finish(scriptFailure('已中止'));
            return;
          }
          if (code !== 0) {
            const exitDescription =
              code !== null ? `退出码 ${String(code)}` : `被信号 ${exitSignal ?? '未知'} 终止`;
            const excerpt = errorExcerpt(err.value, out.value);
            finish(
              scriptFailure(excerpt === '' ? exitDescription : `${exitDescription}：${excerpt}`),
            );
            return;
          }

          const lines = [`脚本 ${scriptLabel} 执行成功（退出码 0）`];
          if (out.value !== '') lines.push(`stdout:\n${out.value}`);
          if (err.value !== '') lines.push(`stderr:\n${err.value}`);
          if (out.value === '' && err.value === '') lines.push('无输出。');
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
            },
          });
        });
      });
    },
  };
}
