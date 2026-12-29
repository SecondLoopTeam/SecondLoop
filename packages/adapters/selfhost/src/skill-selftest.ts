import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  chown,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { SKILL_EVOLVE_SELF_TEST_TIMEOUT_MS } from '@secondloop/core';
import type { ContainerSpec, DockerEngine } from './docker.js';

/**
 * Throwaway offline self-test harness for a candidate Skill variant (Issue #42 gate 3).
 *
 * A candidate package is never allowed to touch the live runtime network or a reused job
 * container: this creates a brand-new container from the existing sandbox image with
 * `NetworkMode: 'none'`, mounts the candidate's files at the identical host path and runs
 * only the self-test entrypoint. Every run removes the container and its temp workspace.
 *
 * The Docker Engine adapter's `ContainerSpec` cannot override an image ENTRYPOINT (it only
 * exposes `Cmd`), and the sandbox image's entrypoint is the live harness — running that would
 * start the LLM-driven workflow rather than a self-test. This module therefore sends the one
 * `POST /containers/create` request itself with an explicit `Entrypoint`, still using the
 * shared `DockerEngine` for start / inspect / logs / stop / remove. `docker.ts` stays
 * untouched so the live sandbox path is byte-for-byte unchanged.
 */

import type {
  SkillSelfTestCheck,
  SkillSelfTestRequest,
  SkillSelfTestResult,
  SkillSelfTestRunner,
} from '@secondloop/core/ports';

// The offline self-test contract lives in `@secondloop/core/ports` so the Docker and local
// backends share one shape. Re-exported here so existing importers of this module keep
// compiling unchanged (Issue #182).
export type {
  SkillSelfTestCheck,
  SkillSelfTestRequest,
  SkillSelfTestResult,
  SkillSelfTestRunner,
};

export interface SelfhostSkillSelfTestOptions {
  /** Shared Docker Engine adapter (start / inspect / logs / stop / remove). */
  docker: DockerEngine;
  /** Image holding Node and the sandbox runtime; reused, never rebuilt here. */
  image: string;
  /** Docker socket path used for the single Entrypoint-overriding create call. */
  socketPath?: string;
  /** Defaults to `os.tmpdir()`. */
  workdirRoot?: string;
  limits?: { memoryMb?: number; cpus?: number; pidsLimit?: number };
  /** Unprivileged image user, matching the live sandbox. */
  containerUser?: string;
  /** Overall wall-clock budget; defaults to the locked 60 s constant. */
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Test seam replacing the raw Engine API create call. */
  createContainerWithEntrypoint?: (
    name: string,
    spec: ContainerSpec,
    entrypoint: string[],
  ) => Promise<string>;
  /**
   * Parse/validate `SKILL.md` on the host before booting the container (throwing on invalid
   * frontmatter). Required (fail-closed): the control plane injects the real
   * `parseSkillManifest`, while adapter unit tests that exercise unrelated container plumbing
   * pass an explicit no-op.
   */
  validateSkillMarkdown: (markdown: string, filePath: string) => void;
}

const DEFAULT_LIMITS = { memoryMb: 512, cpus: 1, pidsLimit: 128 };
const CONTAINER_UID = 10001;
const SUMMARY_LIMIT = 4_000;
const CHECK_OUTPUT_LIMIT = 600;

/** True when a script key stays strictly inside the scripts directory. */
export function isSafeSelfTestScriptPath(relPath: string): boolean {
  if (typeof relPath !== 'string' || relPath === '' || relPath.includes('\0')) return false;
  if (relPath.startsWith('/') || relPath.startsWith('\\')) return false;
  if (/^[A-Za-z]:[\\/]/u.test(relPath)) return false;
  const segments = relPath.split(/[\\/]/u);
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

/**
 * Create a container with an explicit ENTRYPOINT over the Engine unix socket.
 *
 * Mirrors `createDockerEngine`'s create payload (identical mounts, limits and hardening) and
 * adds `Entrypoint`, which the shared adapter does not expose.
 */
function createContainerWithEntrypointApi(
  socketPath: string,
  name: string,
  spec: ContainerSpec,
  entrypoint: string[],
): Promise<string> {
  const body = JSON.stringify({
    Image: spec.image,
    Env: Object.entries(spec.env).map(([key, value]) => `${key}=${value}`),
    WorkingDir: spec.workspaceDir,
    User: spec.user,
    Entrypoint: entrypoint,
    ...(spec.cmd === undefined ? {} : { Cmd: spec.cmd }),
    ...(spec.labels === undefined ? {} : { Labels: spec.labels }),
    AttachStdout: true,
    AttachStderr: true,
    HostConfig: {
      Binds: spec.mounts.map(
        (mount) => `${mount.source}:${mount.target}:${mount.readOnly === true ? 'ro' : 'rw'}`,
      ),
      Memory: spec.memoryMb * 1024 * 1024,
      NanoCpus: Math.round(spec.cpus * 1_000_000_000),
      PidsLimit: spec.pidsLimit,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      // Hard-coded `none`: a self-test container can never reach the network, even if a
      // caller forgot to set it.
      NetworkMode: 'none',
      AutoRemove: false,
    },
  });
  return new Promise<string>((resolvePromise, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method: 'POST',
        path: `/containers/create?name=${encodeURIComponent(name)}`,
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          if (res.statusCode !== 201) {
            let message = text;
            try {
              const parsed = JSON.parse(text) as { message?: unknown };
              if (typeof parsed.message === 'string') message = parsed.message;
            } catch {
              // Keep the raw text.
            }
            reject(new Error(`docker selftest create failed (${String(res.statusCode)}): ${message}`));
            return;
          }
          try {
            const parsed = JSON.parse(text) as { Id?: unknown };
            if (typeof parsed.Id !== 'string' || parsed.Id === '') {
              reject(new Error('docker selftest create returned no container id'));
              return;
            }
            resolvePromise(parsed.Id);
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      },
    );
    req.setTimeout(30_000, () => {
      req.destroy(new Error('docker selftest create timed out after 30000ms'));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * The in-container self-test entrypoint, written into the throwaway workspace.
 *
 * It never talks to the network and never starts the live harness: it reads SKILL.md, rejects
 * `.sh` executable scripts (the runtime only spawns Node), runs a syntax check for every JS
 * script and then a smoke run with the real replay stdin/args (Issue #109 L3).
 *
 * Exit-code policy (Issue #109 L3 — no more "empty-run exit 1 passes" loophole):
 * - exit 0 passes;
 * - a crash marker (stack/syntax/module error) always fails;
 * - a non-zero exit WITH real payload (stdin/args/input files) fails;
 * - a non-zero exit WITHOUT any real payload is marked `degraded` (the upper layer forces
 *   `stage pending` instead of pretending the script was verified).
 * When the SKILL.md declares outputs, `output/manifest.json` is mandatory, and when a previous
 * stable version's artifacts are supplied, the candidate manifest must still satisfy them.
 */
export const SELFTEST_ENTRYPOINT_SOURCE = [
  "import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';",
  "import { join, relative, extname, sep } from 'node:path';",
  "import { spawn, spawnSync } from 'node:child_process';",
  '',
  'const workspace = process.argv[2];',
  'const REPLAY_STDIN = __REPLAY_STDIN_JSON__;',
  'const REPLAY_ARGS = __REPLAY_ARGS_JSON__;',
  'const BASELINE_ARTIFACTS = __BASELINE_ARTIFACTS_JSON__;',
  'const REQUIRE_MANIFEST = __REQUIRE_MANIFEST_JSON__;',
  'const scriptsDir = join(workspace, "skill", "scripts");',
  'const LIMIT = 600;',
  'const truncate = (value) => {',
  '  const text = typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);',
  '  return text.length > LIMIT ? text.slice(0, LIMIT) + "…" : text;',
  '};',
  'const checks = [];',
  '',
  // Track the active smoke script child so an outer SIGTERM/SIGINT (e.g. selftest
  // cleanup killing run.mjs) synchronously kills its detached process group too; otherwise
  // the script group survives as a PPID=1 orphan (R4 P1-4).
  'let activeSmokeChild = null;',
  'function killActiveSmokeGroup() {',
  '  const child = activeSmokeChild;',
  '  if (!child || !child.pid) return;',
  '  if (process.platform === "win32") {',
  '    if (child.exitCode !== null || child.signalCode !== null) return;',
  '    try {',
  '      const sysRoot = process.env.SystemRoot || ("C:" + String.fromCharCode(92) + "Windows");',
  '      spawnSync(join(sysRoot, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5000 });',
  '    } catch {}',
  '    return;',
  '  }',
  '  try { process.kill(-child.pid, "SIGKILL"); } catch { try { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); } catch {} }',
  '}',
  'process.on("SIGTERM", () => { killActiveSmokeGroup(); process.exit(143); });',
  'process.on("SIGINT", () => { killActiveSmokeGroup(); process.exit(130); });',
  '',
  'function walk(dir, base) {',
  '  const out = [];',
  '  for (const entry of readdirSync(dir, { withFileTypes: true })) {',
  '    const full = join(dir, entry.name);',
  '    if (entry.isDirectory()) out.push(...walk(full, base));',
  '    else if (entry.isFile()) out.push(relative(base, full).replaceAll("\\\\", "/"));',
  '  }',
  '  return out;',
  '}',
  '',
  'function crashMarker(text) {',
  '  const patterns = [',
  '    /\\b(SyntaxError|ReferenceError|TypeError|RangeError|EvalError|URIError|AggregateError)\\b/,',
  '    /\\bCannot find module\\b/,',
  '    /\\bERR_MODULE_NOT_FOUND\\b/,',
  '    /\\bERR_REQUIRE_ESM\\b/,',
  '    /\\bUncaught\\b/,',
  '    /\\bnode:internal\\//,',
  '    /(^|\\n)\\s+at\\s+/,',
  '  ];',
  '  return patterns.some((pattern) => pattern.test(text));',
  '}',
  '',
  'function normalizeType(type, mimeType, relPath) {',
  '  const t = typeof type === "string" ? type.trim().toLowerCase() : "";',
  '  const canonical = ["markdown", "text", "json", "image", "audio", "video", "bundle"];',
  '  if (canonical.includes(t)) return t;',
  '  if (t === "data") {',
  '    const dot = relPath.lastIndexOf(".");',
  '    const ext = dot < 0 ? "" : relPath.slice(dot).toLowerCase();',
  '    const mime = typeof mimeType === "string" ? mimeType.toLowerCase() : "";',
  '    if (ext === ".csv" || ext === ".tsv" || ext === ".txt" || mime === "text/csv" || mime.startsWith("text/plain")) return "text";',
  '    return "json";',
  '  }',
  '  if (t === "report" || t === "md") return "markdown";',
  '  if (t === "txt") return "text";',
  '  return t;',
  '}',
  'function normalizeRelPath(p) { return typeof p === "string" ? p.trim() : ""; }',
  '',
  // Minimal, allow-listed child env. HOME/TMPDIR/TEMP/TMP all point at a workspace-local
  // `.tmp` (never a hard-coded `/tmp`), Windows system vars are carried through, and an
  // Electron parent passes ELECTRON_RUN_AS_NODE so `process.execPath` behaves like Node.
  'function childEnv() {',
  '  const tmpDir = join(workspace, ".tmp");',
  '  try { mkdirSync(tmpDir, { recursive: true }); } catch {}',
  '  const isWin = process.platform === "win32";',
  '  const env = {',
  '    PATH: process.env.PATH || (isWin ? "" : "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"),',
  '    HOME: tmpDir,',
  '    TMPDIR: tmpDir,',
  '    TEMP: tmpDir,',
  '    TMP: tmpDir,',
  '    SECONDLOOP_WORKSPACE_DIR: workspace,',
  '  };',
  '  if (isWin) {',
  '    for (const key of ["SystemRoot", "SystemDrive", "ComSpec", "PATHEXT", "USERPROFILE", "LOCALAPPDATA", "APPDATA"]) {',
  '      if (process.env[key]) env[key] = process.env[key];',
  '    }',
  '  }',
  '  if (process.env.ELECTRON_RUN_AS_NODE) env.ELECTRON_RUN_AS_NODE = process.env.ELECTRON_RUN_AS_NODE;',
  '  return env;',
  '}',
  // Whole-tree kill so a smoke script that spawned grandchildren cannot outlive its
  // timeout: taskkill /T /F on Windows (with a hard timeout + non-zero exit fallback), the
  // process group on POSIX.
  'function groupAlive(pid) {',
  '  try { process.kill(-pid, 0); return true; } catch (error) { return Boolean(error && error.code === "EPERM"); }',
  '}',
  'function waitGroupGone(pid, timeoutMs) {',
  '  return new Promise((resolve) => {',
  '    const deadline = Date.now() + timeoutMs;',
  '    const poll = () => {',
  '      if (!groupAlive(pid)) return resolve(true);',
  '      if (Date.now() >= deadline) return resolve(false);',
  '      setTimeout(poll, 25);',
  '    };',
  '    poll();',
  '  });',
  '}',
  // Whole-tree kill returning Promise<boolean>: true only when the tree is confirmed gone.
  // Windows: taskkill /T /F with 5s timeout; only code 0 counts as confirmed.
  // POSIX: kill the child process group, wait for the group to disappear, re-kill once.
  'function killTree(child) {',
  '  return new Promise((resolve) => {',
  '    const pid = child.pid;',
  '    if (!pid) { try { child.kill("SIGKILL"); } catch {} return resolve(true); }',
  '    if (process.platform === "win32") {',
  '      const sysRoot = process.env.SystemRoot || ("C:" + String.fromCharCode(92) + "Windows");',
  '      const taskkill = join(sysRoot, "System32", "taskkill.exe");',
  '      let settled = false;',
  '      const tk = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });',
  '      const timer = setTimeout(() => { if (settled) return; settled = true; try { tk.kill("SIGKILL"); } catch {} try { child.kill("SIGKILL"); } catch {} resolve(false); }, 5000);',
  '      timer.unref && timer.unref();',
  '      tk.on("error", () => { if (settled) return; settled = true; clearTimeout(timer); try { child.kill("SIGKILL"); } catch {} resolve(false); });',
  '      tk.on("close", (code) => { if (settled) return; settled = true; clearTimeout(timer); if (code !== 0) { try { child.kill("SIGKILL"); } catch {} resolve(false); } else { resolve(true); } });',
  '      return;',
  '    }',
  '    const rootExited = child.exitCode !== null || child.signalCode !== null;',
  '    try { process.kill(-pid, "SIGKILL"); } catch { if (!rootExited) { try { child.kill("SIGKILL"); } catch {} } }',
  '    void waitGroupGone(pid, 1500).then((gone) => {',
  '      if (gone) return resolve(true);',
  '      if (!rootExited) { try { process.kill(-pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} } }',
  '      void waitGroupGone(pid, 500).then((goneNow) => resolve(goneNow && !groupAlive(pid)));',
  '    });',
  '  });',
  '}',
  'function runTree(cmd, args, options) {',
  '  return new Promise((resolve) => {',
  '    const child = spawn(cmd, args, {',
  '      cwd: options.cwd,',
  '      env: options.env,',
  '      stdio: ["pipe", "pipe", "pipe"],',
  '      shell: false,',
  '      detached: process.platform !== "win32",',
  '      windowsHide: true,',
  '    });',
  '    activeSmokeChild = child;',
  '    let stdout = "";',
  '    let stderr = "";',
  '    let settled = false;',
  '    let timedOut = false;',
  '    let exitStatus = null;',
  '    let exitSignal = null;',
  '    let drainTimer = null;',
  '    let drainKillPending = false;',
  '    const finish = (status, signal, error) => {',
  '      if (settled) return;',
  '      settled = true;',
  '      if (activeSmokeChild === child) activeSmokeChild = null;',
  '      clearTimeout(timer);',
  '      if (drainTimer) clearTimeout(drainTimer);',
  '      resolve({ status, signal, stdout, stderr, error, timedOut });',
  '    };',
  '    const timer = setTimeout(() => { timedOut = true; void killTree(child).then((confirmed) => { if (!confirmed) finish(null, null, new Error("超时后未能确认脚本进程树已终止")); }); }, Math.max(100, options.timeout || 15000));',
  '    timer.unref && timer.unref();',
  '    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-1048576); });',
  '    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-1048576); });',
  '    child.on("error", (error) => finish(null, null, error));',
  // Prefer `close` (full stdio drain) but cap the post-exit drain at 500 ms so an inherited
  // pipe held by a grandchild cannot drag the smoke run to the outer 60 s timeout. When the
  // drain expires we destroy the inherited pipes AND kill/confirm the script process tree
  // (P1-05): an unconfirmed tree returns a failure error, never a fake success. `close`
  // cannot short-circuit the pending confirmation.
  '    child.on("exit", (code, signal) => { exitStatus = typeof code === "number" ? code : null; exitSignal = signal || null; drainTimer = setTimeout(() => { drainKillPending = true; void killTree(child).then((confirmed) => { try { child.stdout && child.stdout.destroy(); } catch {} try { child.stderr && child.stderr.destroy(); } catch {} drainKillPending = false; if (confirmed) finish(exitStatus, exitSignal, null); else finish(exitStatus, exitSignal, new Error("排空超时后未能确认脚本进程树已终止")); }); }, 500); drainTimer.unref && drainTimer.unref(); });',
  '    child.on("close", (code, signal) => { if (drainKillPending) return; finish(typeof code === "number" ? code : exitStatus, signal || exitSignal || null, null); });',
  '    if (options.input !== undefined && options.input !== null) { try { child.stdin.write(options.input); } catch {} }',
  '    try { child.stdin.end(); } catch {}',
  '  });',
  '}',
  '',
  'async function smoke(rel, cmd, args, cwd) {',
  '  const result = await runTree(cmd, args.concat(REPLAY_ARGS), {',
  '    input: REPLAY_STDIN,',
  '    cwd,',
  '    timeout: 15000,',
  '    env: childEnv(),',
  '  });',
  '  const stderr = result.stderr || "";',
  '  const stdout = result.stdout || "";',
  '  const timedOut = result.timedOut === true;',
  '  const base = {',
  '    script: rel,',
  '    phase: "smoke",',
  '    exitCode: typeof result.status === "number" ? result.status : null,',
  '    signal: result.signal || null,',
  '    timedOut: Boolean(timedOut),',
  '    stdout: truncate(stdout),',
  '    stderr: truncate(stderr),',
  '  };',
  '  if (timedOut) return { ...base, ok: false, message: "冒烟运行超时（15000ms）" };',
  '  if (result.error) return { ...base, ok: false, message: "无法运行脚本：" + result.error.message };',
  '  if (result.signal) return { ...base, ok: false, message: "被信号 " + result.signal + " 终止" };',
  '  if (result.status === 0) return { ...base, ok: true, ...(hasRealPayload ? {} : { degraded: true }) };',
  '  const combined = stderr + "\\n" + stdout;',
  '  if (crashMarker(combined)) {',
  '    return {',
  '      ...base,',
  '      ok: false,',
  '      message: "运行时崩溃（退出码 " + String(result.status) + "）：" + truncate((stderr || stdout).trim()),',
  '    };',
  '  }',
  '  if (!hasRealPayload) {',
  '    return {',
  '      ...base,',
  '      ok: false,',
  '      degraded: true,',
  '      message: "无真实输入，脚本在空输入下退出 " + String(result.status) + "，无法据此验证（已降级待人工确认）",',
  '    };',
  '  }',
  '  return { ...base, ok: false, message: "脚本在真实输入下退出码 " + String(result.status) + "（" + truncate((stderr || stdout).trim() || "无输出") + "）" };',
  '}',
  '',
  'if (typeof workspace !== "string" || workspace === "") {',
  '  process.stdout.write(JSON.stringify({ ok: false, checks: [], error: "missing workspace argument" }) + "\\n");',
  '  process.exit(1);',
  '}',
  '',
  // Package check: SKILL.md must exist and be readable text.
  'try {',
  '  const skillMd = readFileSync(join(workspace, "skill", "SKILL.md"), "utf8");',
  '  checks.push({',
  '    script: "SKILL.md",',
  '    phase: "package",',
  '    ok: skillMd.trim() !== "",',
  '    ...(skillMd.trim() === "" ? { message: "SKILL.md 为空" } : {}),',
  '  });',
  '} catch (error) {',
  '  checks.push({ script: "SKILL.md", phase: "package", ok: false, message: "无法读取 SKILL.md：" + String(error && error.message ? error.message : error) });',
  '}',
  '',
  'const inputDir = join(workspace, "input");',
  'const CONTROL_INPUT_NAMES = new Set(["blackboard.json", "index.json", "env.json"]);',
  'const realInputFiles = existsSync(inputDir) ? walk(inputDir, inputDir).filter((rel) => !CONTROL_INPUT_NAMES.has(rel)) : [];',
  'const inputHasFiles = realInputFiles.length > 0;',
  'const hasRealPayload = REPLAY_STDIN.length > 0 || REPLAY_ARGS.length > 0 || inputHasFiles;',
  'const files = existsSync(scriptsDir) ? walk(scriptsDir, scriptsDir).sort() : [];',
  'for (const rel of files) {',
  '  const file = join(scriptsDir, rel);',
  '  const ext = extname(rel).toLowerCase();',
  '  const isJs = ext === ".js" || ext === ".mjs" || ext === ".cjs";',
  '  const isSh = ext === ".sh";',
  '  if (isSh) {',
  '    checks.push({ script: rel, phase: "syntax", ok: false, message: "仅支持 Node 可执行脚本（.js/.mjs/.cjs）" });',
  '    continue;',
  '  }',
  '  if (!isJs) {',
  '    checks.push({ script: rel, phase: "syntax", ok: true, message: "非 Node 脚本文件，跳过执行检查" });',
  '    continue;',
  '  }',
  '  const syntax = spawnSync(process.execPath, ["--check", file], { encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024 });',
  '  const syntaxOk = syntax.status === 0 && !syntax.error;',
  '  checks.push({',
  '    script: rel,',
  '    phase: "syntax",',
  '    ok: syntaxOk,',
  '    exitCode: typeof syntax.status === "number" ? syntax.status : null,',
  '    stdout: truncate(syntax.stdout || ""),',
  '    stderr: truncate(syntax.stderr || ""),',
  '    ...(syntaxOk ? {} : { message: "语法检查失败" + (syntax.error ? "：" + syntax.error.message : "") }),',
  '  });',
  '  if (!syntaxOk) continue;',
  '  checks.push(await smoke(rel, process.execPath, [file], workspace));',
  '}',
  '',
  'const manifestPath = join(workspace, "output", "manifest.json");',
  'const manifestExists = existsSync(manifestPath);',
  'if (manifestExists) {',
  '  let manifestProblem = "";',
  '  try {',
  '    const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));',
  '    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {',
  '      manifestProblem = "manifest 必须是 JSON 对象";',
  '    } else if (parsed.schemaVersion !== 1) {',
  '      manifestProblem = "schemaVersion 必须为数字 1";',
  '    } else if (typeof parsed.summary !== "string") {',
  '      manifestProblem = "summary 必须为字符串";',
  '    } else if (!Array.isArray(parsed.artifacts)) {',
  '      manifestProblem = "artifacts 必须是数组";',
  '    } else {',
  '      const validTypes = new Set(["markdown", "text", "json", "image", "audio", "video", "bundle", "data", "report", "md", "txt"]);',
  '      const seen = new Set();',
  '      for (let index = 0; index < parsed.artifacts.length; index += 1) {',
  '        const artifact = parsed.artifacts[index];',
  '        if (artifact === null || typeof artifact !== "object" || Array.isArray(artifact)) {',
  '          manifestProblem = "artifacts[" + index + "] 必须是对象";',
  '          break;',
  '        }',
  '        if (typeof artifact.relativePath !== "string" || artifact.relativePath.trim() === "") {',
  '          manifestProblem = "artifacts[" + index + "].relativePath 必须是非空字符串";',
  '          break;',
  '        }',
  '        if (typeof artifact.type !== "string" || !validTypes.has(artifact.type.trim().toLowerCase())) {',
  '          manifestProblem = "artifacts[" + index + "].type 必须为合法类型";',
  '          break;',
  '        }',
  '        if (typeof artifact.mimeType !== "string" || artifact.mimeType.trim() === "") {',
  '          manifestProblem = "artifacts[" + index + "].mimeType 必须是非空字符串";',
  '          break;',
  '        }',
  '        const relPath = artifact.relativePath;',
  '        if (relPath.includes("\\0") || relPath.includes("\\\\") || relPath.startsWith("/") || /^[A-Za-z]:/.test(relPath)) {',
  '          manifestProblem = "artifacts[" + index + "].relativePath 路径非法";',
  '          break;',
  '        }',
  '        const segments = relPath.split("/");',
  '        if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {',
  '          manifestProblem = "artifacts[" + index + "].relativePath 路径非法";',
  '          break;',
  '        }',
  '        if (seen.has(relPath)) {',
  '          manifestProblem = "artifacts[" + index + "].relativePath 重复";',
  '          break;',
  '        }',
  '        seen.add(relPath);',
  '        const target = join(workspace, "output", ...segments);',
  '        let realTarget = "";',
  '        let realOutput = "";',
  '        try { realOutput = realpathSync(join(workspace, "output")); } catch { realOutput = ""; }',
  '        try { realTarget = realpathSync(target); } catch { realTarget = ""; }',
  '        if (realOutput === "" || realTarget === "" || !(realTarget === realOutput || realTarget.startsWith(realOutput + sep))) {',
  '          manifestProblem = "artifacts[" + index + "].relativePath 指向的文件不存在或越出输出目录：" + relPath;',
  '          break;',
  '        }',
  '        if (!statSync(realTarget).isFile()) {',
  '          manifestProblem = "artifacts[" + index + "].relativePath 不是普通文件：" + relPath;',
  '          break;',
  '        }',
  '      }',
  '    }',
  '  } catch (error) {',
  '    manifestProblem = error && error.message ? error.message : String(error);',
  '  }',
  '  if (manifestProblem === "" && BASELINE_ARTIFACTS.length > 0) {',
  '    try {',
  '      const parsedForBaseline = JSON.parse(readFileSync(manifestPath, "utf8"));',
  '      const produced = new Set(Array.isArray(parsedForBaseline.artifacts) ? parsedForBaseline.artifacts.map((a) => (a && typeof a === "object" ? normalizeType(a.type, a.mimeType, normalizeRelPath(a.relativePath)) + "|" + normalizeRelPath(a.relativePath) : "")) : []);',
  '      const missing = BASELINE_ARTIFACTS.filter((b) => !produced.has(normalizeType(b.type, undefined, normalizeRelPath(b.relativePath)) + "|" + normalizeRelPath(b.relativePath)));',
  '      if (missing.length > 0) {',
  '        manifestProblem = "输出契约回归（相对上一稳定版）：缺少产物 " + missing.slice(0, 3).map((b) => normalizeType(b.type, undefined, normalizeRelPath(b.relativePath)) + ":" + normalizeRelPath(b.relativePath)).join(", ");',
  '      }',
  '    } catch (error) {',
  '      manifestProblem = "输出契约回归校验异常：" + (error && error.message ? error.message : String(error));',
  '    }',
  '  }',
  '  checks.push({ script: "manifest.json", phase: "manifest", ok: manifestProblem === "", ...(manifestProblem === "" ? {} : { message: "输出清单校验未通过：" + manifestProblem }) });',
  '} else if (REQUIRE_MANIFEST) {',
  '  const degradedMissing = checks.some((check) => check.degraded === true) || !hasRealPayload;',
  '  checks.push({ script: "manifest.json", phase: "manifest", ok: false, ...(degradedMissing ? { degraded: true } : {}), message: "输出清单校验未通过：规范声明了 outputs，但缺少 output/manifest.json" });',
  '}',
  '',
  'const ok = checks.every((check) => check.ok);',
  'const degraded = checks.some((check) => check.degraded === true);',
  'process.stdout.write(JSON.stringify({ ok, checks, degraded }) + "\\n");',
  'process.exit(ok ? 0 : 1);',
].join('\n');

export function selftestEntrypointSource(request: SkillSelfTestRequest): string {
  return SELFTEST_ENTRYPOINT_SOURCE
    .replace('__REPLAY_STDIN_JSON__', () => JSON.stringify(request.replay?.stdin ?? ''))
    .replace('__REPLAY_ARGS_JSON__', () => JSON.stringify(request.replay?.args ?? []))
    .replace('__BASELINE_ARTIFACTS_JSON__', () =>
      JSON.stringify(request.replay?.baselineArtifacts ?? []),
    )
    .replace('__REQUIRE_MANIFEST_JSON__', () => JSON.stringify(request.requireManifest === true));
}

export function parseSelfTestOutput(logs: string): {
  ok: boolean;
  checks: SkillSelfTestCheck[];
  degraded?: boolean;
  error?: string;
} | null {
  const lines = logs
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line) as {
        ok?: unknown;
        checks?: unknown;
        degraded?: unknown;
        error?: unknown;
      };
      if (typeof parsed.ok !== 'boolean' || !Array.isArray(parsed.checks)) continue;
      const checks: SkillSelfTestCheck[] = [];
      for (const raw of parsed.checks) {
        if (typeof raw !== 'object' || raw === null) continue;
        const entry = raw as Record<string, unknown>;
        const script = typeof entry['script'] === 'string' ? entry['script'] : '';
        const phase =
          entry['phase'] === 'package' ||
          entry['phase'] === 'syntax' ||
          entry['phase'] === 'smoke' ||
          entry['phase'] === 'manifest'
            ? entry['phase']
            : 'syntax';
        if (script === '') continue;
        const check: SkillSelfTestCheck = {
          script,
          phase,
          ok: entry['ok'] === true,
        };
        if (typeof entry['exitCode'] === 'number' || entry['exitCode'] === null) {
          check.exitCode = entry['exitCode'] as number | null;
        }
        if (typeof entry['signal'] === 'string' || entry['signal'] === null) {
          check.signal = entry['signal'] as string | null;
        }
        if (typeof entry['timedOut'] === 'boolean') check.timedOut = entry['timedOut'];
        if (typeof entry['degraded'] === 'boolean') check.degraded = entry['degraded'];
        if (typeof entry['stdout'] === 'string') check.stdout = entry['stdout'];
        if (typeof entry['stderr'] === 'string') check.stderr = entry['stderr'];
        if (typeof entry['message'] === 'string') check.message = entry['message'];
        checks.push(check);
      }
      return {
        ok: parsed.ok,
        checks,
        ...(parsed.degraded === true || checks.some((check) => check.degraded === true)
          ? { degraded: true }
          : {}),
        ...(typeof parsed.error === 'string' ? { error: parsed.error } : {}),
      };
    } catch {
      // Not the result line; keep looking upwards.
    }
  }
  return null;
}

const sleep = (ms: number): Promise<void> => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

/** Replay input directories/files that must never be copied into a candidate run. */
const REPLAY_SKIPPED_DIR_NAMES = new Set(['secrets']);
const REPLAY_SKIPPED_FILE_NAMES = new Set(['blacklist']);

/** True when `candidate` resolves strictly inside `root` (never the root itself). */
function isStrictlyWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Open one copied replay directory so the container uid can traverse and read it.
 *
 * Uses `lstat` and skips symlinks/non-regular entries: a link created inside the container-
 * writable `input/` must never make the host process `chmod`/`chown` its target (P0-1).
 */
async function relaxReplayPermissions(dir: string): Promise<void> {
  const stat = await lstat(dir).catch(() => null);
  if (stat === null || stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    await chmod(dir, 0o755).catch(() => {});
    await chown(dir, CONTAINER_UID, CONTAINER_UID).catch(() => {});
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const target = join(dir, entry.name);
      const targetStat = await lstat(target).catch(() => null);
      if (targetStat === null || targetStat.isSymbolicLink()) continue;
      if (targetStat.isDirectory()) {
        await relaxReplayPermissions(target);
      } else if (targetStat.isFile()) {
        await chmod(target, 0o644).catch(() => {});
        await chown(target, CONTAINER_UID, CONTAINER_UID).catch(() => {});
      }
    }
    return;
  }
  if (stat.isFile()) {
    await chmod(dir, 0o644).catch(() => {});
    await chown(dir, CONTAINER_UID, CONTAINER_UID).catch(() => {});
  }
}

/**
 * Copy a real run's `input/` directory into the self-test workspace.
 *
 * The live run mounts `input/` writable inside the container, so a Skill (or prompt injection)
 * can leave symlinks pointing at host files there. Copying with `dereference: true` turned
 * those into host-file reads; this walker instead skips every symlink, the `secrets/` channel
 * and `blacklist` files, and verifies each copied item's `realpath` stays strictly below the
 * input root (P0-1). Only regular files and directories are copied.
 */
export async function copyReplayInput(inputDir: string, targetDir: string): Promise<void> {
  try {
    const inputRoot = await realpath(inputDir);
    const copyDir = async (sourceDir: string, destinationDir: string): Promise<void> => {
      await mkdir(destinationDir, { recursive: true });
      const entries = await readdir(sourceDir, { withFileTypes: true });
      for (const entry of entries) {
        const source = join(sourceDir, entry.name);
        const destination = join(destinationDir, entry.name);
        const info = await lstat(source).catch(() => null);
        if (info === null || info.isSymbolicLink()) continue;
        if (info.isDirectory()) {
          if (REPLAY_SKIPPED_DIR_NAMES.has(entry.name)) continue;
          const realSource = await realpath(source).catch(() => null);
          if (realSource === null || !isStrictlyWithin(inputRoot, realSource)) continue;
          await copyDir(source, destination);
          await chmod(destination, 0o755).catch(() => {});
        } else if (info.isFile()) {
          if (REPLAY_SKIPPED_FILE_NAMES.has(entry.name)) continue;
          const realSource = await realpath(source).catch(() => null);
          if (realSource === null || !isStrictlyWithin(inputRoot, realSource)) continue;
          await copyFile(realSource, destination);
          await chmod(destination, 0o644).catch(() => {});
        }
      }
    };
    await copyDir(inputDir, targetDir);
    await relaxReplayPermissions(targetDir);
  } catch (error) {
    // The host workdir may have been cleaned between resolution and the container boot;
    // degraded replay is an empty input (the caller records `degraded`), never a failure.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

export function createSelfhostSkillSelfTest(
  options: SelfhostSkillSelfTestOptions,
): SkillSelfTestRunner {
  const timeoutMs = options.timeoutMs ?? SKILL_EVOLVE_SELF_TEST_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? 200;
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const workdirRoot = options.workdirRoot ?? tmpdir();
  const containerUser = options.containerUser ?? '10001:10001';

  async function run(request: SkillSelfTestRequest): Promise<SkillSelfTestResult> {
    const startedAt = Date.now();
    const id = randomUUID().replaceAll('-', '').slice(0, 12);
    const containerName = `secondloop-selftest-${id}`;
    let workspaceDir: string | null = null;
    let containerId: string | null = null;
    let timedOut = false;
    let exitCode: number | null = null;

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
        checks: [{ script: 'SKILL.md', phase: 'package', ok: false, message }],
        error: message,
      };
    }

    const failed = (error: string): SkillSelfTestResult => ({
      ok: false,
      exitCode,
      timedOut,
      durationMs: Date.now() - startedAt,
      stdout: '',
      stderr: '',
      checks: [],
      error,
    });

    try {
      await mkdir(workdirRoot, { recursive: true });
      workspaceDir = await mkdtemp(join(workdirRoot, 'secondloop-selftest-'));
      // mkdtemp creates 0700; the container runs as uid 10001 and must traverse the mount.
      await chmod(workspaceDir, 0o755).catch(() => {});
      await chown(workspaceDir, CONTAINER_UID, CONTAINER_UID).catch(() => {});

      const skillDir = join(workspaceDir, 'skill');
      const scriptsDir = join(skillDir, 'scripts');
      await mkdir(scriptsDir, { recursive: true });
      await chmod(skillDir, 0o755).catch(() => {});
      await chmod(scriptsDir, 0o755).catch(() => {});
      await writeFile(join(skillDir, 'SKILL.md'), request.skillMarkdown, 'utf8');
      await chmod(join(skillDir, 'SKILL.md'), 0o644).catch(() => {});

      for (const [relPath, source] of Object.entries(request.scripts ?? {})) {
        if (!isSafeSelfTestScriptPath(relPath)) {
          return failed(`invalid skill script path: ${JSON.stringify(relPath)}`);
        }
        const target = join(scriptsDir, relPath);
        await mkdir(dirname(target), { recursive: true });
        // Open every intermediate directory up so the container user can read it.
        let current = scriptsDir;
        for (const segment of relPath.split(/[\\/]/u).slice(0, -1)) {
          current = join(current, segment);
          await chmod(current, 0o755).catch(() => {});
          await chown(current, CONTAINER_UID, CONTAINER_UID).catch(() => {});
        }
        await writeFile(target, source, 'utf8');
        await chmod(target, relPath.toLowerCase().endsWith('.sh') ? 0o755 : 0o644).catch(() => {});
        await chown(target, CONTAINER_UID, CONTAINER_UID).catch(() => {});
      }

      const selftestDir = join(workspaceDir, 'selftest');
      const entrypointPath = join(selftestDir, 'run.mjs');
      await mkdir(selftestDir, { recursive: true });
      await chmod(selftestDir, 0o755).catch(() => {});
      await writeFile(
        entrypointPath,
        selftestEntrypointSource(request),
        'utf8',
      );
      await chmod(entrypointPath, 0o644).catch(() => {});
      await chown(entrypointPath, CONTAINER_UID, CONTAINER_UID).catch(() => {});

      // The live sandbox gives scripts both the real workdir and the `/workspace/{input,output,
      // skill}` alias view; mirror it here so a self-test run of a script that writes
      // `/workspace/output` behaves the same as the live harness. `skill` stays read-only.
      const inputDir = join(workspaceDir, 'input');
      const outputDir = join(workspaceDir, 'output');
      await mkdir(inputDir, { recursive: true });
      await mkdir(outputDir, { recursive: true });
      await chmod(inputDir, 0o777).catch(() => {});
      await chmod(outputDir, 0o777).catch(() => {});
      if (
        request.replay?.inputDir !== undefined &&
        request.replay.inputDir !== ''
      ) {
        await copyReplayInput(request.replay.inputDir, inputDir);
      }

      const spec: ContainerSpec = {
        image: options.image,
        workspaceDir,
        // Minimal operational env: no proxy token, no callback secret, no control URL.
        env: {
          PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          HOME: '/tmp',
          TMPDIR: '/tmp',
        },
        user: containerUser,
        memoryMb: limits.memoryMb,
        cpus: limits.cpus,
        pidsLimit: limits.pidsLimit,
        network: 'none',
        labels: { 'secondloop.role': 'skill-selftest' },
        mounts: [
          { source: workspaceDir, target: workspaceDir },
          { source: skillDir, target: skillDir, readOnly: true },
          { source: inputDir, target: '/workspace/input' },
          { source: outputDir, target: '/workspace/output' },
          { source: skillDir, target: '/workspace/skill', readOnly: true },
        ],
      };
      const entrypoint = ['node', entrypointPath, workspaceDir];

      const create =
        options.createContainerWithEntrypoint ??
        ((name: string, containerSpec: ContainerSpec, entry: string[]) => {
          if (options.socketPath === undefined || options.socketPath === '') {
            return Promise.reject(new Error('skill self-test requires a Docker socket path'));
          }
          return createContainerWithEntrypointApi(options.socketPath, name, containerSpec, entry);
        });
      containerId = await create(containerName, spec, entrypoint);
      await options.docker.startContainer(containerId);

      const deadline = startedAt + timeoutMs;
      while (true) {
        const state = await options.docker.inspectState(containerId);
        if (state === null) {
          exitCode = null;
          break;
        }
        if (!state.running) {
          exitCode = state.exitCode;
          break;
        }
        if (Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        await sleep(pollIntervalMs);
      }

      if (timedOut) {
        await options.docker.stopContainer(containerId, 1).catch(() => {});
      }
      const rawLogs = await options.docker.logs(containerId).catch(() => '');
      const parsed = parseSelfTestOutput(rawLogs);
      const durationMs = Date.now() - startedAt;

      if (timedOut) {
        return {
          ok: false,
          exitCode,
          timedOut: true,
          durationMs,
          stdout: truncate(rawLogs, SUMMARY_LIMIT),
          stderr: '',
          checks: parsed?.checks ?? [],
          error: `自测容器超时（${String(timeoutMs)}ms，已强制终止）`,
        };
      }
      if (parsed === null) {
        return {
          ok: false,
          exitCode,
          timedOut: false,
          durationMs,
          stdout: truncate(rawLogs, SUMMARY_LIMIT),
          stderr: '',
          checks: [],
          error: `自测容器未输出结果 JSON（退出码 ${String(exitCode)}）：${truncate(rawLogs.trim(), CHECK_OUTPUT_LIMIT)}`,
        };
      }
      return {
        ok: parsed.ok && exitCode === 0,
        exitCode,
        timedOut: false,
        durationMs,
        stdout: truncate(rawLogs, SUMMARY_LIMIT),
        stderr: '',
        checks: parsed.checks,
        ...(parsed.degraded === true ? { degraded: true } : {}),
        ...(parsed.ok && exitCode === 0
          ? {}
          : {
              error:
                parsed.error ??
                `自测未通过（退出码 ${String(exitCode)}）：${
                  parsed.checks
                    .filter((check) => !check.ok)
                    .map((check) => `${check.script}:${check.message ?? check.phase}`)
                    .join('; ') || '未知原因'
                }`,
            }),
      };
    } catch (error) {
      return failed(
        `自测容器执行失败：${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (containerId !== null) {
        await options.docker.removeContainer(containerId).catch(() => {});
      }
      if (workspaceDir !== null) {
        await rm(workspaceDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  return { run };
}
