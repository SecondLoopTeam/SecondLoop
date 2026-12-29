import { existsSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type {
  ArtifactEnvelope,
  DispatchSkillJobParams,
  DispatchSkillJobResult,
  SandboxResultStatus,
  SandboxRuntime,
  SkillSelfTestRunner,
  StoragePort,
  UsageReport,
} from '@secondloop/core';
import { scrubKnownSecrets, scrubPatterns } from '@secondloop/core';
import type { SandboxLimits } from './config.js';
import {
  assertWorkspaceSubrootsSafe,
  collectWorkspaceArtifacts,
  composeJobPrompt,
  newJobId,
  parseContainerOutput,
  postCallback,
  prepareWorkspace,
  scrubHostPaths,
  secretParamsOf,
  usageFrom,
  type SandboxJobCallbackBody,
  type SelfhostSandbox,
} from './sandbox.js';
import { scrubProcessSummary } from './process-summary-scrub.js';
import {
  ProcessRegistry,
  getSharedProcessRegistry,
  isContainedRelativePath,
  isProcessAlive,
  killProcessTree,
  nonceArg,
  removeDirWithRetry,
  removeSecretsSafely,
  resolveNodeEnv,
  verifyJobDirIdentity,
  writeAtomicFileNoFollow,
  type JobDirIdentity,
} from './local-process-tree.js';
import { hmacSha256Hex } from './signing.js';

/**
 * Local process sandbox (Issue #182).
 *
 * The Docker sandbox runs a job as a container; a desktop install must be able to run the
 * exact same skill-runner harness as a child of the control plane, with no daemon at all.
 * This adapter spawns `<execPath> <runnerEntryPath> <nonceArg>` in an isolated per-job
 * workspace, feeds it a strictly allow-listed environment, kills its whole process tree on
 * abort/timeout, and posts the same HMAC-signed callback the Docker path does — so
 * `SandboxPort` and the interpreter never branch on the backend.
 *
 * What it deliberately does NOT do: kernel network isolation. Unlike Docker's
 * `--network none`, a local child shares the host network. That honest limitation is
 * surfaced in the self-test result rather than pretending the isolation exists.
 */

const DEFAULT_JOB_TIMEOUT_MS = 30 * 60 * 1_000;
const TIMEOUT_CHECK_INTERVAL_MS = 100;
const DEFAULT_BROWSER_MCP_TIMEOUT_MS = 2_400_000;
const ABORT_GRACE_MS = 5_000;
const WINDOWS_ABORT_GRACE_MS = 1_500;
const KILL_GRACE_MS = 1_000;
const OUTPUT_CAP_BYTES = 8 * 1024 * 1024;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

export interface LocalProcessSandboxOptions {
  /** Root directory holding one isolated subdirectory per job. */
  workdirRoot: string;
  /**
   * Absolute path to the bundled skill-runner entry (`packages/skill-runner/dist/harness.js`).
   * Required to dispatch; the factory resolves it. Kept optional so construction works
   * without a built harness and a missing path fails with a clear message at dispatch.
   */
  runnerEntryPath?: string;
  /**
   * Ordered candidate paths to probe when `runnerEntryPath` is not set (the factory passes
   * both the source-checkout and bundled `dist/` layouts). The first existing candidate is
   * used; if none exists dispatch throws a readable error listing every checked path.
   */
  runnerEntryCandidates?: string[];
  /** Node executable that runs the harness. Defaults to `process.execPath` (tests inject). */
  execPath?: string;
  /** Loopback origin the child uses to reach the control plane (LLM proxy + control URL). */
  publicBaseUrl: string;
  limits: SandboxLimits;
  modelRef?: string;
  imageModelRef?: string;
  /** Uploads collected output files. Without it a succeeded job reports no artifacts. */
  storage?: StoragePort;
  resolveArtifactDownloadUrl?: (artifact: ArtifactEnvelope) => Promise<string>;
  /** Directory holding checked-out skills, used to materialise `skill://<name>` URIs. */
  skillsRoot?: string;
  composeSkillPrompt?: (params: DispatchSkillJobParams) => string;
  /** Wall-clock ceiling per job in ms (pause-aware). Default 30 minutes. `0` disables it. */
  jobTimeoutMs?: number;
  browserMcpTimeoutMs?: number;
  /** Shared registry for this workdirRoot (the factory passes the one shared with selftest). */
  registry?: ProcessRegistry;
  /** Mounted as the runtime's offline self-test capability (see `SandboxRuntime`). */
  skillSelfTest?: SkillSelfTestRunner;
}

export type LocalProcessSandbox = SelfhostSandbox &
  Omit<SandboxRuntime, 'abortAndReadUsage'> & {
    readonly kind: 'local-process';
  };

interface LocalJob {
  jobId: string;
  workspaceDir: string;
  /** Trusted identity captured when prepareWorkspace created the job directory (P0-02). */
  identity: JobDirIdentity;
  child: ChildProcess;
  pid: number;
  nonce: string;
  params: DispatchSkillJobParams;
  stdout: string;
  stderr: string;
  startedAt: number;
  clockPausedAtMs?: number;
  clockPausedMs: number;
  abortRequested: boolean;
  killed: boolean;
  aborting?: boolean;
  timedOut: boolean;
  finished: boolean;
  wallClockTimer?: NodeJS.Timeout;
  exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Single shared cooperative-abort promise so concurrent abortJob calls never re-signal. */
  cooperativeAbortPromise?: Promise<void>;
  /** Single shared tree-kill promise (SIGTERM → SIGKILL); reused by every teardown path. */
  treeKillPromise?: Promise<boolean>;
  /** Single shared usage-flush promise for abortAndReadUsage. */
  usagePromise?: Promise<UsageReport | undefined>;
  /** Finalize (logs + callback + secret cleanup + unregister) promise, awaited by cleanup. */
  finishPromise?: Promise<void>;
}

/**
 * Strict loopback base-URL validator (Issue #182 P1-7). Accepts ONLY
 * `http://127.0.0.1:<explicit-port>` with no credentials, path, query or fragment, and
 * returns the normalised origin used to build downstream URLs. Rejects `https:`, `file:`,
 * `user:pass@`, `localhost`, IPv6, a missing port, and any trailing path.
 */
function resolveLoopbackOrigin(raw: string): string {
  // P1-08: validate the RAW string before WHATWG normalisation, because `new URL('http://127.1:80')`
  // silently rewrites `127.1` to `127.0.0.1` — hiding a non-literal host form.
  if (raw.includes('@') || raw.includes('?') || raw.includes('#') || /\s/u.test(raw)) {
    throw new Error(`本机进程沙箱的 publicBaseUrl 不允许凭据、query、fragment 或空白：${JSON.stringify(raw)}`);
  }
  if (!/^http:\/\/127\.0\.0\.1:\d+\/?$/u.test(raw)) {
    throw new Error(
      `本机进程沙箱的 publicBaseUrl 必须严格为 http://127.0.0.1:<显式端口>，当前为 ${JSON.stringify(raw)}`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`本机进程沙箱的 publicBaseUrl 不是合法 URL：${JSON.stringify(raw)}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('本机进程沙箱的 publicBaseUrl 不允许包含凭据（user:pass@）');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(
      `本机进程沙箱的 publicBaseUrl 只支持 http://127.0.0.1:<port>，当前协议为 ${JSON.stringify(parsed.protocol)}`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'host.docker.internal') {
    throw new Error(
      '本机进程沙箱不支持 host.docker.internal 回调地址；请把 publicBaseUrl 设为回环地址（如 http://127.0.0.1:<port>）。',
    );
  }
  if (host !== '127.0.0.1') {
    throw new Error(
      `本机进程沙箱的 publicBaseUrl 必须是 127.0.0.1（当前为 ${JSON.stringify(host)}）；如需容器或远程地址请改用 docker 适配器。`,
    );
  }
  // P2-08: WHATWG clears `.port` for default ports (`:80`), so explicit-port presence is
  // enforced from the RAW string (regex above) and preserved here instead of parsed.port.
  const rawPort = raw.match(/^http:\/\/127\.0\.0\.1:(\d+)/u)?.[1];
  if (rawPort === undefined || rawPort === '') {
    throw new Error('本机进程沙箱的 publicBaseUrl 必须显式包含端口，如 http://127.0.0.1:3099');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error(`本机进程沙箱的 publicBaseUrl 不允许携带路径：${JSON.stringify(parsed.pathname)}`);
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('本机进程沙箱的 publicBaseUrl 不允许携带 query 或 fragment');
  }
  return `http://127.0.0.1:${rawPort}`;
}

/** Strict loopback callback-URL validator: `http://127.0.0.1:<port>/<path>`, no credentials. */
function assertLoopbackCallbackUrl(raw: string): void {
  // Raw check first: rejects `127.1`, credentials, query, fragment, non-loopback, missing port
  // and any non-http scheme even if WHATWG would normalise it into a valid-looking URL.
  if (raw.includes('@') || raw.includes('?') || raw.includes('#') || /\s/u.test(raw)) {
    throw new Error(`本机进程沙箱的 callbackUrl 不允许凭据、query、fragment 或空白：${JSON.stringify(raw)}`);
  }
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[^?#\s@]*$/u.test(raw)) {
    throw new Error(
      `本机进程沙箱的 callbackUrl 必须严格为 http://127.0.0.1:<显式端口>/<path>，当前为 ${JSON.stringify(raw)}`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`本机进程沙箱的 callbackUrl 不是合法 URL：${JSON.stringify(raw)}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('本机进程沙箱的 callbackUrl 不允许包含凭据（user:pass@）');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('本机进程沙箱的 callbackUrl 必须是 http://127.0.0.1:<port>/...');
  }
  if (parsed.hostname.toLowerCase() !== '127.0.0.1') {
    throw new Error(
      `本机进程沙箱的 callbackUrl 必须指向 127.0.0.1，当前为 ${JSON.stringify(parsed.hostname)}`,
    );
  }
  // P2-08: explicit port presence was enforced on the RAW string (regex above) because
  // WHATWG clears `.port` for `:80`.
  if (parsed.hash !== '') {
    throw new Error('本机进程沙箱的 callbackUrl 不允许携带 fragment');
  }
}

function appendCapped(current: string, chunk: string): string {
  const next = current + chunk;
  if (next.length <= OUTPUT_CAP_BYTES) return next;
  return next.slice(next.length - OUTPUT_CAP_BYTES);
}

/**
 * Tighten the plaintext `input/secrets` files to owner-only (0600) and their directory to
 * 0700. The child runs as the same user as the control plane, so unlike the Docker path
 * (uid 10001 needs 0644) there is no reason to leave these readable by others. With
 * `privatePermissions` they are already created 0600/0700; this is a defensive re-narrow.
 */
async function tightenSecretPermissions(workspaceDir: string): Promise<void> {
  const dir = join(workspaceDir, 'input', 'secrets');
  const info = await stat(dir).catch(() => null);
  if (info === null || !info.isDirectory()) return;
  await chmod(dir, 0o700).catch(() => {});
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile()) await chmod(join(dir, entry.name), 0o600).catch(() => {});
  }
}

function supportsVisionEnv(params: DispatchSkillJobParams): string {
  return params.supportsVision === 'true' ||
    params.supportsVision === 'false' ||
    params.supportsVision === 'unknown'
    ? params.supportsVision
    : '';
}

export function createLocalProcessSandbox(
  options: LocalProcessSandboxOptions,
): LocalProcessSandbox {
  const jobs = new Map<string, LocalJob>();
  const pending = new Set<Promise<unknown>>();
  const preparing = new Set<Promise<unknown>>();
  const workdirRoot = join(options.workdirRoot);
  const jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const browserMcpTimeoutMs = options.browserMcpTimeoutMs ?? DEFAULT_BROWSER_MCP_TIMEOUT_MS;
  const execPath = options.execPath ?? process.execPath;
  const registry = options.registry ?? getSharedProcessRegistry(workdirRoot);
  // P1-07: once cleanup starts, reject new dispatches so nothing spawns behind the gate.
  let closing = false;
  // Sweep orphans left by a previous crash without blocking construction; `ready()` awaits
  // the same single startup-reconcile barrier shared by every registry for this root.
  const readyPromise = registry.ensureStartupReconcile();

  function track<T>(promise: Promise<T>): Promise<T> {
    pending.add(promise);
    void promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    );
    return promise;
  }

  async function joinPromise(promise: Promise<unknown> | undefined): Promise<void> {
    if (promise !== undefined) await promise.catch(() => undefined);
  }

  const signatureFor = (secret: string, rawBody: string): string =>
    `sha256=${hmacSha256Hex(secret, rawBody)}`;

  function resolveRunnerEntryPath(): string {
    if (options.runnerEntryPath !== undefined && options.runnerEntryPath !== '') {
      return options.runnerEntryPath;
    }
    for (const candidate of options.runnerEntryCandidates ?? []) {
      if (existsSync(candidate)) return candidate;
    }
    const checked = (options.runnerEntryCandidates ?? []).join('；') || '（未提供候选）';
    throw new Error(
      `本机进程沙箱找不到 skill-runner 的 harness 入口，无法派发技能任务（已检查：${checked}）。请在工厂中注入 runnerEntryPath。`,
    );
  }

  function buildChildEnv(
    origin: string,
    params: DispatchSkillJobParams,
    workspaceDir: string,
    prompt: string,
    tmpDir: string,
    secretEnv: Record<string, string>,
    plainEnvVars: Record<string, string>,
  ): Record<string, string> {
    return {
      ...resolveNodeEnv(process.env, tmpDir),
      ...secretEnv,
      ...plainEnvVars,
      SECONDLOOP_WORKSPACE_DIR: workspaceDir,
      SECONDLOOP_SKILL_PROMPT: prompt,
      SECONDLOOP_LLM_PROXY_URL: `${origin}/api/llm/proxy`,
      SECONDLOOP_LLM_PROXY_TOKEN: params.llmProxyToken,
      SECONDLOOP_MODEL_REF: options.modelRef ?? '',
      SECONDLOOP_SUPPORTS_VISION: supportsVisionEnv(params),
      SECONDLOOP_IMAGE_MODEL_REF: options.imageModelRef ?? '',
      SECONDLOOP_CONTROL_URL: `${origin}/api/internal/control`,
      SECONDLOOP_BROWSER_MCP_URL: params.browserMcpUrl ?? '',
      SECONDLOOP_BROWSER_MCP_TOKEN: params.browserMcpToken ?? '',
      SECONDLOOP_BROWSER_MCP_TIMEOUT_MS: String(browserMcpTimeoutMs),
      SECONDLOOP_MCP_GATEWAY_URL: params.mcpGatewayUrl ?? '',
      SECONDLOOP_MCP_GATEWAY_TOKEN: params.mcpGatewayToken ?? '',
    };
  }

  function effectiveElapsedMs(job: LocalJob): number {
    const now = Date.now();
    const ongoing = job.clockPausedAtMs === undefined ? 0 : now - job.clockPausedAtMs;
    return now - job.startedAt - job.clockPausedMs - ongoing;
  }

  function clearWallClock(job: LocalJob): void {
    if (job.wallClockTimer !== undefined) {
      clearInterval(job.wallClockTimer);
      job.wallClockTimer = undefined;
    }
  }

  /** One shared tree-kill per job; every teardown path reuses it (never re-signals). */
  function ensureTreeKill(job: LocalJob, graceMs: number): Promise<boolean> {
    if (job.treeKillPromise === undefined) {
      job.treeKillPromise = killProcessTree(job.child, { graceMs }).catch(() => false);
    }
    return job.treeKillPromise;
  }

  function startWallClock(job: LocalJob): void {
    if (!Number.isFinite(jobTimeoutMs) || jobTimeoutMs <= 0) return;
    const timer = setInterval(() => {
      if (job.finished || job.killed || job.timedOut) return;
      // The pause-aware elapsed time is what the ceiling measures: a job parked on a human
      // checkpoint for an hour must not be killed for "time out".
      if (effectiveElapsedMs(job) >= jobTimeoutMs) {
        job.timedOut = true;
        void ensureTreeKill(job, KILL_GRACE_MS);
      }
    }, TIMEOUT_CHECK_INTERVAL_MS);
    timer.unref?.();
    job.wallClockTimer = timer;
  }

  async function postResult(
    job: LocalJob,
    status: SandboxResultStatus,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    const parsed = parseContainerOutput(job.stdout);
    const failureMessage =
      parsed.error ??
      (exitCode === 0 ? undefined : `exit code ${String(exitCode)}${signal ? ` (signal ${signal})` : ''}`);
    const secretValues = Object.values(secretParamsOf(job.params));
    const scrub = (text: string): string => scrubPatterns(scrubKnownSecrets(text, secretValues));
    const artifacts =
      status === 'succeeded'
        ? await collectWorkspaceArtifacts(
            job.jobId,
            job.workspaceDir,
            job.params,
            parsed,
            scrub,
            options.storage,
            job.identity,
          )
        : [];
    // The error line can echo a host path (e.g. a stack trace); scrub it like the logs.
    const scrubbedError =
      failureMessage === undefined
        ? undefined
        : scrubHostPaths(scrub(failureMessage), job.workspaceDir);
    const scrubbedLogs = scrubHostPaths(scrub(job.stdout + job.stderr), job.workspaceDir);
    const scrubbedProcessSummary =
      parsed.processSummary === undefined
        ? undefined
        : scrubProcessSummary(job.params.runId, parsed.processSummary, secretValues);

    const body: SandboxJobCallbackBody = {
      runId: job.params.runId,
      nodeId: job.params.nodeId,
      attempt: job.params.attempt,
      ...(job.params.itemKey === undefined || job.params.itemKey === ''
        ? {}
        : { itemKey: job.params.itemKey }),
      idempotencyKey: `sandbox-result:${job.jobId}`,
      status,
      artifacts,
      usage: usageFrom(parsed.metrics),
      ...(scrubbedError === undefined ? {} : { error: scrubbedError }),
      logs: scrubbedLogs,
      ...(scrubbedProcessSummary === undefined ? {} : { processSummary: scrubbedProcessSummary }),
    };

    // Write the *scrubbed* log before the callback so a rejected callback still leaves a
    // readable record on disk. Both file names are written through an exclusive temp file +
    // rename so a planted `container.log`/`process.log` symlink is never followed (P0-02).
    await writeAtomicFileNoFollow(job.workspaceDir, 'container.log', scrubbedLogs).catch(() => {});
    await writeAtomicFileNoFollow(job.workspaceDir, 'process.log', scrubbedLogs).catch(() => {});

    // P1-08: local callbacks must never follow a redirect off loopback with the signed body.
    await postCallback(job.params, body, signatureFor, { redirect: 'error' }).catch((error: unknown) => {
      console.error(
        `[local-sandbox] callback for ${job.params.runId}/${job.params.nodeId} failed:`,
        error instanceof Error ? error.message : error,
      );
    });
  }

  /**
   * The single normal-termination path, in strict order (Issue #182 P1-6):
   * 1. confirm the whole process tree has exited;
   * 2. persist the scrubbed logs and POST the callback;
   * 3. delete `input/secrets` (NEVER the rest of the workspace — a replay reads it);
   * 4. unregister the PID record LAST, so a crash mid-callback is still swept next start.
   */
  async function finalize(
    job: LocalJob,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    timedOut: boolean,
  ): Promise<void> {
    if (job.finished) return;
    job.finished = true;
    clearWallClock(job);
    // 1. Ensure no grandchild outlives the job before we read its output. P1-06: if the kill
    // cannot be confirmed we KEEP the registry record and report it (never delete evidence).
    const terminated = await ensureTreeKill(job, KILL_GRACE_MS).catch(() => false);
    jobs.delete(job.jobId);
    const parsed = parseContainerOutput(job.stdout);
    let status: SandboxResultStatus;
    if (timedOut) status = 'timed_out';
    else if (job.abortRequested) status = 'aborted';
    else if (parsed.ok && exitCode === 0) status = 'succeeded';
    else status = 'failed';

    let secretsCleaned = true;
    try {
      await postResult(job, status, exitCode, signal);
    } finally {
      // 3. erase only the plaintext secrets after verifying every path segment (never delete
      // through a swapped `input`/`secrets` link); keep the rest of input/ for replay.
      secretsCleaned = await removeSecretsSafely(workdirRoot, job.workspaceDir, job.identity);
      if (!secretsCleaned) {
        console.error(
          `[local-sandbox] 未确认清理 input/secrets（可能被替换为链接），保留登记记录（job=${job.jobId}）`,
        );
      }
      if (!terminated) {
        console.error(
          `[local-sandbox] 未确认进程树已终止，保留登记记录（job=${job.jobId}, pid=${String(job.pid)}）`,
        );
      }
      // 4. unregister last, and only when termination + secret cleanup are confirmed.
      if (terminated && secretsCleaned) {
        await registry.unregister(job.jobId).catch(() => {});
      }
    }
  }

  function startFinalize(
    job: LocalJob,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    timedOut: boolean,
  ): Promise<void> {
    if (job.finishPromise !== undefined) return job.finishPromise;
    job.finishPromise = track(finalize(job, exitCode, signal, timedOut));
    return job.finishPromise;
  }

  /**
   * Cooperative abort (Issue #182 P1-4/P1-6): request the harness flush then ensure the
   * whole tree dies. Cached so concurrent `abortJob` calls share one signal sequence.
   */
  function requestCooperativeAbort(job: LocalJob): Promise<void> {
    if (job.cooperativeAbortPromise !== undefined) return job.cooperativeAbortPromise;
    job.abortRequested = true;
    job.cooperativeAbortPromise = track(
      (async (): Promise<void> => {
        if (process.platform === 'win32') {
          // Windows has no process-group SIGTERM. Ask the harness over stdin to flush its
          // metrics and kill its active script trees, give it a short window, then fall
          // back to a whole-tree taskkill if the root is still alive.
          try {
            job.child.stdin?.write(`${JSON.stringify({ type: 'abort' })}\n`);
          } catch {
            // EPIPE: the child already closed stdin.
          }
          await Promise.race([job.exitPromise, sleep(WINDOWS_ABORT_GRACE_MS)]);
          if (isProcessAlive(job.pid)) await ensureTreeKill(job, KILL_GRACE_MS);
          return;
        }
        // POSIX: SIGTERM the group (the harness flushes metrics on SIGTERM), then SIGKILL
        // after the grace if it is still alive.
        await ensureTreeKill(job, ABORT_GRACE_MS);
      })(),
    );
    return job.cooperativeAbortPromise;
  }

  async function killJobById(jobId: string): Promise<void> {
    const job = jobs.get(jobId);
    if (job === undefined) return;
    // P1-07: every job has at most one finalize promise. A second kill/abort joins that same
    // promise rather than returning early just because `finished` was already flipped.
    if (job.finishPromise !== undefined) {
      await job.finishPromise.catch(() => undefined);
      return;
    }
    // `abortAndReadUsage` owns teardown once it starts; wait for it if it has no finishPromise yet.
    if (job.aborting === true) {
      await joinPromise(job.usagePromise);
      await joinPromise(job.finishPromise);
      return;
    }
    job.killed = true;
    job.finished = true;
    clearWallClock(job);
    job.finishPromise = track(
      (async (): Promise<void> => {
        const confirmed = await ensureTreeKill(job, KILL_GRACE_MS);
        if (!confirmed) {
          // Could not prove the tree died: keep the registry record and report, never fake `killed`.
          console.error(
            `[local-sandbox] 未能确认进程树已终止（job=${jobId}, pid=${String(job.pid)}），保留登记记录以便下次启动清理`,
          );
          jobs.delete(jobId);
          return;
        }
        await removeDirWithRetry(job.workspaceDir).catch(() => {});
        await registry.unregister(jobId).catch(() => {});
        jobs.delete(jobId);
      })(),
    );
    await job.finishPromise.catch(() => undefined);
  }

  function findJobByRun(
    runId: string,
    nodeId: string,
    attempt?: number,
    itemKey?: string,
  ): LocalJob | undefined {
    let matched: LocalJob | undefined;
    for (const job of jobs.values()) {
      if (job.params.runId !== runId || job.params.nodeId !== nodeId) continue;
      if (attempt !== undefined && attempt > 0 && job.params.attempt !== attempt) continue;
      if (itemKey !== undefined && itemKey !== '' && (job.params.itemKey ?? '') !== itemKey) {
        continue;
      }
      if (matched !== undefined) {
        if (itemKey === undefined || itemKey === '') return undefined;
      }
      matched = job;
    }
    return matched;
  }

  function pauseClock(job: LocalJob): boolean {
    if (job.killed || job.clockPausedAtMs !== undefined) return !job.killed;
    job.clockPausedAtMs = Date.now();
    return true;
  }

  function resumeClock(job: LocalJob): boolean {
    if (job.killed) return false;
    if (job.clockPausedAtMs === undefined) return true;
    job.clockPausedMs += Date.now() - job.clockPausedAtMs;
    job.clockPausedAtMs = undefined;
    return true;
  }

  async function runDispatch(params: DispatchSkillJobParams): Promise<DispatchSkillJobResult> {
    const runnerEntryPath = resolveRunnerEntryPath();
    const origin = resolveLoopbackOrigin(options.publicBaseUrl);
    if (params.callbackUrl === undefined || params.callbackUrl === '') {
      throw new Error('本机进程沙箱要求 params.callbackUrl 非空');
    }
    assertLoopbackCallbackUrl(params.callbackUrl);

    const jobId = newJobId(params);
    const workspaceDir = join(workdirRoot, jobId);
    const prompt = composeJobPrompt(params, options.composeSkillPrompt);
    const tmpDir = join(workspaceDir, '.tmp');
    // The nonce is generated BEFORE spawn and passed as an independent argv token so a
    // PID-reused stranger can never be mistaken for this job during orphan reconciliation.
    const nonce = randomUUID();
    let child: ChildProcess | null = null;

    try {
      const { secretEnv, plainEnvVars, jobIdentity } = await prepareWorkspace(
        workspaceDir,
        params,
        { ...options, privatePermissions: true },
        prompt,
      );
      // P1-07: cleanup may have started while we were materialising the workspace.
      if (closing) throw new Error('本机进程沙箱正在关闭，取消派发');
      // P0-02: the job directory must still be the exact directory we created.
      if (!(await verifyJobDirIdentity(jobIdentity))) {
        throw new Error('jobDir 身份校验失败（目录可能被替换为链接或其他目录），取消派发');
      }
      await mkdir(tmpDir, { recursive: true, mode: 0o700 });
      await chmod(tmpDir, 0o700).catch(() => {});
      await tightenSecretPermissions(workspaceDir);
      // Refuse to run if a subroot was swapped for a symlink escaping the workspace.
      await assertWorkspaceSubrootsSafe(workspaceDir);

      const env = buildChildEnv(origin, params, workspaceDir, prompt, tmpDir, secretEnv, plainEnvVars);
      child = spawn(execPath, [runnerEntryPath, nonceArg(nonce)], {
        cwd: workspaceDir,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      // A post-spawn stdin EPIPE (the child closed stdin) must never crash the process, and
      // the spawn-time error listener below rejects dispatch instead of hanging.
      child.stdin?.on('error', () => {});
      child.on('error', () => {});

      // Resolve on `close` (full stdio drain) but cap the drain at 300 ms after `exit` so a
      // lingering inherited pipe cannot hang the job. Never resolves twice.
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolvePromise) => {
          let settled = false;
          let exitCode: number | null = null;
          let exitSignal: NodeJS.Signals | null = null;
          const settle = (): void => {
            if (settled) return;
            settled = true;
            resolvePromise({ code: exitCode, signal: exitSignal });
          };
          child?.once('exit', (code, signal) => {
            exitCode = code;
            exitSignal = signal;
            setTimeout(settle, 300).unref?.();
          });
          child?.once('close', (code, signal) => {
            if (exitCode === null && code !== null) exitCode = code;
            if (exitSignal === null && signal !== null) exitSignal = signal;
            settle();
          });
          child?.once('error', () => settle());
        },
      );

      // Reject dispatch (rather than silently leaving a dead job) when the executable or the
      // runner path cannot be spawned.
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const onError = (error: Error): void => rejectPromise(error);
        child?.once('error', onError);
        child?.once('spawn', () => {
          child?.off('error', onError);
          resolvePromise();
        });
        // If it exits before `spawn` (pathologically fast), the error listener above is the
        // only settle; the exit path below still runs once the job exists.
      });
      if (child === null || child.pid === undefined) throw new Error('本机进程沙箱未能启动子进程');
      const pid = child.pid;

      const job: LocalJob = {
        jobId,
        workspaceDir,
        identity: jobIdentity,
        child,
        pid,
        nonce,
        params,
        stdout: '',
        stderr: '',
        startedAt: Date.now(),
        clockPausedMs: 0,
        abortRequested: false,
        killed: false,
        timedOut: false,
        finished: false,
        exitPromise,
      };
      jobs.set(jobId, job);

      child.stdout?.on('data', (chunk: Buffer | string) => {
        job.stdout = appendCapped(job.stdout, chunk.toString());
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        job.stderr = appendCapped(job.stderr, chunk.toString());
      });

      void exitPromise
        .then(({ code, signal }) => {
          // A kill or an abort-and-read already owns teardown; the watcher must not race a
          // second callback (mirrors the Docker adapter's `record.killed` guard).
          if (job.killed || job.finished) return;
          return startFinalize(job, code, signal, job.timedOut);
        })
        .catch((error: unknown) => {
          console.error('[local-sandbox] finish failed:', error);
        });

      startWallClock(job);
      await registry.register({
        pid,
        pgid: process.platform === 'win32' ? undefined : pid,
        nonce,
        jobId,
        startedAt: job.startedAt,
        workspaceDir,
        platform: process.platform,
        ownerPid: process.pid,
        entryPath: runnerEntryPath,
      });

      return { jobId };
    } catch (error) {
      // Abnormal path: erase the whole workspace so no plaintext or partial output survives.
      jobs.delete(jobId);
      if (child !== null) await killProcessTree(child, { graceMs: KILL_GRACE_MS }).catch(() => false);
      await registry.unregister(jobId).catch(() => {});
      await removeDirWithRetry(workspaceDir).catch(() => {});
      throw error;
    }
  }

  /**
   * Dispatch tracked as an in-flight preparation so `cleanup()` cannot return while a
   * workspace is still being written, and new dispatches are refused once closing.
   */
  async function dispatchSkillJob(params: DispatchSkillJobParams): Promise<DispatchSkillJobResult> {
    if (closing) throw new Error('本机进程沙箱正在关闭，拒绝新的派发');
    const op = runDispatch(params);
    preparing.add(op);
    try {
      return await op;
    } finally {
      preparing.delete(op);
    }
  }

  return {
    kind: 'local-process',

    dispatchSkillJob,

    async steerRunningJob(jobId, instruction): Promise<void> {
      const job = jobs.get(jobId);
      if (job === undefined) return;
      // P0-02: refuse to write control into a job directory that was swapped.
      if (!(await verifyJobDirIdentity(job.identity))) {
        throw new Error('jobDir 身份校验失败（目录可能被替换为链接或其他目录），拒绝写入 control');
      }
      const controlDir = join(job.workspaceDir, 'control');
      const wsReal = await realpath(job.workspaceDir).catch(() => null);
      if (wsReal === null) return;
      await mkdir(controlDir, { recursive: true, mode: 0o700 });
      // P0-02: verify the control parent is a real directory inside the workspace (not a
      // swapped symlink/junction) before creating the exclusive temp file + rename.
      const info = await lstat(controlDir).catch(() => null);
      if (info === null || info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error('control 目录不可用（符号链接或非目录）');
      }
      const controlReal = await realpath(controlDir).catch(() => null);
      if (
        controlReal === null ||
        !isContainedRelativePath(relative(wsReal, controlReal))
      ) {
        throw new Error('control 目录越出工作区');
      }
      await writeAtomicFileNoFollow(
        controlDir,
        `steer-${Date.now().toString(36)}.json`,
        JSON.stringify({ instruction, ts: Date.now(), nodeId: job.params.nodeId }),
      );
    },

    async abortJob(jobId): Promise<void> {
      const job = jobs.get(jobId);
      if (job === undefined) return;
      // P1-07: join an existing finalize/abort promise instead of returning early.
      if (job.finishPromise !== undefined) {
        await job.finishPromise.catch(() => undefined);
        return;
      }
      if (job.killed) return;
      // Concurrent aborts share one signal sequence; the exit listener posts the callback.
      await requestCooperativeAbort(job);
      await joinPromise(job.finishPromise);
    },

    async abortAndReadUsage(jobId): Promise<UsageReport | undefined> {
      const job = jobs.get(jobId);
      if (job === undefined) return undefined;
      if (job.usagePromise !== undefined) return job.usagePromise;
      if (job.killed === true) return undefined;
      const usagePromise = track(
        (async (): Promise<UsageReport | undefined> => {
          job.aborting = true;
          job.killed = true;
          job.abortRequested = true;
          clearWallClock(job);
          let terminated = false;
          let secretsCleaned = true;
          try {
            if (process.platform === 'win32') {
              try {
                job.child.stdin?.write(`${JSON.stringify({ type: 'abort' })}\n`);
              } catch {
                // EPIPE.
              }
              await Promise.race([job.exitPromise, sleep(WINDOWS_ABORT_GRACE_MS)]);
            }
            terminated = await ensureTreeKill(job, ABORT_GRACE_MS);
            // P1-06: waiting for exit is BOUNDED — a failed kill must fall through to the
            // failure/fallback return below instead of hanging forever on exitPromise.
            await Promise.race([
              job.exitPromise.catch(() => undefined),
              sleep(2_000),
            ]);
            await sleep(20);
            const secretValues = Object.values(secretParamsOf(job.params));
            const scrubbedLogs = scrubHostPaths(
              scrubPatterns(scrubKnownSecrets(job.stdout + job.stderr, secretValues)),
              job.workspaceDir,
            );
            await writeAtomicFileNoFollow(job.workspaceDir, 'container.log', scrubbedLogs).catch(
              () => {},
            );
            const parsed = parseContainerOutput(job.stdout);
            return parsed.metrics === undefined ? undefined : usageFrom(parsed.metrics);
          } finally {
            secretsCleaned = await removeSecretsSafely(workdirRoot, job.workspaceDir, job.identity);
            if (!terminated) {
              console.error(
                `[local-sandbox] abortAndReadUsage 未确认进程树已终止，保留登记记录（job=${jobId}）`,
              );
            }
            if (!secretsCleaned) {
              console.error(
                `[local-sandbox] abortAndReadUsage 未确认清理 input/secrets，保留登记记录（job=${jobId}）`,
              );
            }
            if (terminated && secretsCleaned) {
              await registry.unregister(job.jobId).catch(() => {});
            }
            jobs.delete(jobId);
          }
        })(),
      );
      job.usagePromise = usagePromise;
      // One finalize promise per job: a concurrent kill/abort joins this same promise.
      job.finishPromise = track(usagePromise.then(() => undefined));
      return job.usagePromise;
    },

    async killJob(jobId): Promise<void> {
      await killJobById(jobId);
    },

    async cleanup(): Promise<void> {
      // P1-07: close the gate first, then stop/join anything still preparing or running.
      closing = true;
      const selfTest = options.skillSelfTest as
        | (SkillSelfTestRunner & { cleanup?: () => Promise<void> })
        | undefined;
      const stopSelfTest = selfTest?.cleanup?.() ?? Promise.resolve();
      await Promise.allSettled([...preparing]);
      await Promise.allSettled([...pending]);
      await Promise.allSettled([...jobs.keys()].map((jobId) => killJobById(jobId)));
      await Promise.allSettled([...preparing]);
      await Promise.allSettled([...jobs.keys()].map((jobId) => killJobById(jobId)));
      await stopSelfTest.catch(() => undefined);
      await Promise.allSettled([...pending]);
    },

    async ready(): Promise<{ ok: boolean; reason?: string }> {
      await readyPromise;
      return { ok: true };
    },

    verifyCallback(secret, rawBody, signatureHeader): boolean {
      if (signatureHeader === null) return false;
      // Constant-time comparison (Issue #182): length mismatch returns false first to avoid
      // `timingSafeEqual`'s RangeError.
      const expected = Buffer.from(signatureFor(secret, rawBody), 'utf8');
      const actual = Buffer.from(signatureHeader, 'utf8');
      if (actual.length !== expected.length) return false;
      return timingSafeEqual(actual, expected);
    },

    pauseJobClock(jobId): boolean {
      const job = jobs.get(jobId);
      return job === undefined ? false : pauseClock(job);
    },

    resumeJobClock(jobId): boolean {
      const job = jobs.get(jobId);
      return job === undefined ? false : resumeClock(job);
    },

    pauseJobClockByRun(runId, nodeId, attempt, itemKey): boolean {
      const job = findJobByRun(runId, nodeId, attempt, itemKey);
      return job === undefined ? false : pauseClock(job);
    },

    resumeJobClockByRun(runId, nodeId, attempt, itemKey): boolean {
      const job = findJobByRun(runId, nodeId, attempt, itemKey);
      return job === undefined ? false : resumeClock(job);
    },

    isJobClockPausedByRun(runId, nodeId, attempt, itemKey): boolean {
      const job = findJobByRun(runId, nodeId, attempt, itemKey);
      return job !== undefined && !job.killed && job.clockPausedAtMs !== undefined;
    },

    pausedMsByRun(runId, nodeId, attempt, itemKey): number {
      const job = findJobByRun(runId, nodeId, attempt, itemKey);
      if (job === undefined) return 0;
      const ongoing =
        job.clockPausedAtMs === undefined ? 0 : Math.max(0, Date.now() - job.clockPausedAtMs);
      return job.clockPausedMs + ongoing;
    },

    ...(options.skillSelfTest === undefined ? {} : { skillSelfTest: options.skillSelfTest }),
  };
}
