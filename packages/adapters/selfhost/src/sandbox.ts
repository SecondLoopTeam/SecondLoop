import { constants as fsConstants } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { chmod, chown, cp, lstat, mkdir, open, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  ArtifactEnvelope,
  ArtifactType,
  BlackboardSnapshot,
  DispatchSkillJobParams,
  DispatchSkillJobResult,
  SandboxPort,
  SandboxResultStatus,
  SkillProcessSummary,
  StoragePort,
  UsageReport,
} from '@secondloop/core';
import {
  SKILL_SCRIPT_MAX_BYTES,
  SKILL_VARIANT_MAX_BYTES,
  normalizeBlackboard,
  scrubKnownSecrets,
  scrubPatterns,
  secretFileName,
  secretParamEnvName,
  secretParamKeys,
  sharedAssetFileName,
  interpolate,
} from '@secondloop/core';
import type { SandboxLimits } from './config.js';
import type { ContainerState, DockerEngine } from './docker.js';
import { hmacSha256Hex } from './signing.js';
import { scrubProcessSummary } from './process-summary-scrub.js';
import { captureJobDirIdentity, verifyJobDirIdentity, type JobDirIdentity } from './local-process-tree.js';

/**
 * Host-path scrubbing for logs that leave the sandbox (mirrors
 * `packages/skill-runner/src/main.ts`'s `scrubHostPaths`; copied rather than imported so the
 * adapter does not gain a dependency on the runner entrypoint). Maps the real workspace dir
 * to the container's `/workspace` and any other host absolute path to `<本机路径>`, leaving
 * `/workspace/...`, relative paths and `https://` URLs readable.
 *
 * Issue #182: the local process sandbox runs on Windows too, so a drive path (`C:\...`,
 * `C:/...`) and an extended-length / UNC path (`\\?\C:\...`, `\\server\share\...`) are
 * scrubbed alongside POSIX absolute paths. `workspaceDir` matching is case-insensitive on
 * Windows, where filesystems are case-preserving but case-insensitive.
 */
const HOST_ABSOLUTE_PATH =
  /(?<![\w./:-])\/(?!workspace(?:[/\s"'`()[\]{}<>,;:=]|$))[A-Za-z0-9._-]+(?:\/[^\s"'`()[\]{}<>,;:=]*)*/gu;
const FILE_URL_HOST_PATH =
  /file:\/\/\/(?!workspace(?:[/\s"'`()[\]{}<>,;:=]|$))[^\s"'`()[\]{}<>,;:=]+/gu;
/** A Windows drive path: `C:\Users\...` or `C:/Users/...` (never a `http://` scheme). */
const WINDOWS_DRIVE_PATH = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'`()[\]{}<>,;:=]*/gu;
/**
 * Extended-length (`\\?\C:\...`, `//?/C:/...`, `\\.\...`, `//./...`) paths. Handled BEFORE
 * drive/UNC paths and allowed to contain spaces so an extended path with a space in its
 * name is scrubbed as one unit — never leaving a `:rest` or the post-space tail behind.
 */
const WINDOWS_EXTENDED_PATH =
  /(?:\\\\\?\\|\\\\\.\\|\/\/\?\/|\/\/\.\/)(?:[A-Za-z]:[\\/])?[^\r\n"'`<>|?*]*/gu;
/** An UNC (`\\server\share\...`) path. */
const WINDOWS_UNC_PATH =
  /\\\\[A-Za-z0-9._$-]+\\[^\s"'`()[\]{}<>,;:=]+/gu;
const HOST_PATH_PLACEHOLDER = '<本机路径>';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

export function scrubHostPaths(text: string, workspaceDir?: string): string {
  if (text === '') return text;
  let out = text;
  if (workspaceDir !== undefined && workspaceDir !== '' && workspaceDir !== '/workspace') {
    const normalized = workspaceDir.replace(/[\\/]+$/u, '');
    if (normalized !== '' && normalized !== '/workspace') {
      // Windows paths compare case-insensitively; POSIX stays exact so two skills that
      // differ only by case are not collapsed.
      const flags = process.platform === 'win32' ? 'giu' : 'gu';
      try {
        out = out.replace(new RegExp(escapeRegExp(normalized), flags), () => '/workspace');
      } catch {
        out = out.split(normalized).join('/workspace');
      }
    }
  }
  out = out.replace(FILE_URL_HOST_PATH, `file:///${HOST_PATH_PLACEHOLDER}`);
  out = out.replace(WINDOWS_EXTENDED_PATH, HOST_PATH_PLACEHOLDER);
  out = out.replace(WINDOWS_UNC_PATH, HOST_PATH_PLACEHOLDER);
  out = out.replace(WINDOWS_DRIVE_PATH, HOST_PATH_PLACEHOLDER);
  return out.replace(HOST_ABSOLUTE_PATH, HOST_PATH_PLACEHOLDER);
}

/**
 * OrbStack Docker sandbox.
 *
 * Path consistency is the whole trick. The control plane writes a job's files into a host
 * directory and mounts that *same absolute path* into the container — source and target are
 * one string, so no path can drift between the two sides. A named volume would be the
 * plan's preferred shape, but a volume lives inside OrbStack's VM while the control plane is
 * a host process, so it could neither write the skill in nor read the output back. Binding
 * an absolute host path keeps the identical-path guarantee and is usable from both sides.
 *
 * The container never receives a credential: its environment holds only the job-scoped LLM
 * proxy token and the single-use callback secret.
 */

/** The JSON the container entrypoint prints on stdout. */
export interface SandboxContainerOutput {
  ok: boolean;
  outputText?: string;
  manifest?: unknown;
  artifacts?: unknown;
  error?: string;
  /** What the container measured: tokens, model calls, wall-clock seconds and cost. */
  metrics?: {
    promptTokens?: number;
    completionTokens?: number;
    sandboxSeconds?: number;
    modelCalls?: number;
    /** Elapsed wall-clock time for the step, which `sandboxSeconds` does not equal. */
    durationMs?: number;
    estimatedCostUsdMicros?: number;
  };
  /** The container harness's compact, desensitised step-level process summary (Issue #42). */
  processSummary?: SkillProcessSummary;
}

export interface SandboxJobCallbackBody {
  runId: string;
  nodeId: string;
  attempt: number;
  /** Per-item identity (Issue #52 stage B); absent for whole-step jobs. */
  itemKey?: string;
  idempotencyKey: string;
  status: SandboxResultStatus;
  artifacts: ArtifactEnvelope[];
  usage: UsageReport;
  error?: string;
  /** The container's raw output; the receiver parses it for artifacts and diagnostics. */
  logs?: string;
  /**
   * The container's compact, desensitised step-level process summary (Issue #42). WP2
   * forwards it from the container result and WP4 persists it on
   * `sandbox_results.process_summary`; absent when the container emitted none.
   */
  processSummary?: SkillProcessSummary;
}

export const SANDBOX_SIGNATURE_HEADER = 'x-secondloop-signature';

/**
 * The subset of sandbox options the shared workspace materialisation needs.
 *
 * Extracted from `SelfhostSandboxOptions` so the local process sandbox can reuse the exact
 * same `prepareWorkspace` / `writeIndex` / `writeSharedIndex` code without pretending to
 * have a Docker engine. `SelfhostSandboxOptions` is structurally assignable to it.
 */
export interface WorkspaceMaterializeOptions {
  storage?: StoragePort;
  resolveArtifactDownloadUrl?: (artifact: ArtifactEnvelope) => Promise<string>;
  skillsRoot?: string;
  /**
   * Create every directory/file owner-only from the first `mkdir`/`open` (0o700 dirs,
   * 0o600 secret files) instead of the Docker default (world-readable output/input plus a
   * later chmod of the secret files). The local process sandbox runs the child as the same
   * user, so there is no uid gap to bridge and no reason to ever widen a secret's mode.
   */
  privatePermissions?: boolean;
}

export interface SelfhostSandboxOptions {
  docker: DockerEngine;
  /** Host directory holding one subdirectory per job. Mounted at the same absolute path. */
  workdirRoot: string;
  /** Image holding the trusted harness. */
  image: string;
  limits: SandboxLimits;
  /** Origin the container uses to reach the control plane, e.g. http://host.docker.internal:3000. */
  publicBaseUrl: string;
  /**
   * Model ref handed to the container; the proxy decides what it resolves to.
   *
   * Empty means "ask the proxy": the control plane resolves the agent role per call, so a
   * model saved in the settings dialog reaches sandbox steps without a restart. A non-empty
   * value pins one model and is used by tests.
   */
  modelRef?: string;
  /** Model ref for the image tool. Omitted means the tool is not offered. */
  imageModelRef?: string;
  /** Docker network the job containers join; the control plane's own network at runtime. */
  network?: string;
  /** Container user; the image's unprivileged `skill` account. */
  containerUser?: string;
  /** Uploads collected output files. Without it a job reports no artifacts. */
  storage?: StoragePort;
  /** Mints a short-lived download URL for one upstream artifact. */
  resolveArtifactDownloadUrl?: (artifact: ArtifactEnvelope) => Promise<string>;
  /** Builds the instruction the Skill runs. Defaults to a deterministic per-node prompt. */
  composeSkillPrompt?: (params: DispatchSkillJobParams) => string;
  /** Directory holding checked-out skills, used to materialise `skill://<name>` URIs. */
  skillsRoot?: string;
  /** How often the watcher asks Docker whether the container exited. */
  pollIntervalMs?: number;
  /**
   * How long one browser MCP call may hang before the container client gives up (ms).
   * Injected so a 30-minute operator takeover does not hit the old 6-minute default.
   */
  browserMcpTimeoutMs?: number;
}

export interface SelfhostSandbox extends SandboxPort {
  /** Always present on the self-host sandbox; see `SandboxPort.abortAndReadUsage`. */
  abortAndReadUsage(jobId: string): Promise<UsageReport | undefined>;
  /** Kill every tracked job and delete its workdir. Safe to call repeatedly. */
  cleanup(): Promise<void>;
  /** Verify a callback POST body against the signature the sandbox sent. */
  verifyCallback(secret: string, rawBody: string, signatureHeader: string | null): boolean;
  /**
   * Pause this job's human-wait clock. Idempotent; returns false when the job is unknown.
   *
   * There is no active wall-clock ceiling any more (Issue #30); the paused interval is still
   * tracked so token grace and the outer wait can tell an attended pause apart from a step
   * that is genuinely running.
   */
  pauseJobClock(jobId: string): boolean;
  /** Resume a paused job clock, banking the paused interval. Idempotent. */
  resumeJobClock(jobId: string): boolean;
  /** Convenience for callbacks that know `(run, node, attempt)` instead of the job id. */
  pauseJobClockByRun(
    runId: string,
    nodeId: string,
    attempt?: number,
    itemKey?: string,
  ): boolean;
  resumeJobClockByRun(
    runId: string,
    nodeId: string,
    attempt?: number,
    itemKey?: string,
  ): boolean;
  /**
   * Whether the live job for `(run,node,attempt)` is currently paused for a human.
   *
   * The outer durable wait (Issue #23 WP2) uses this to stop charging the node's active
   * budget while a human is answering a checkpoint, so a long pause or takeover is not killed
   * by the control plane before the operator can reply. Unknown job -> `false`.
   */
  isJobClockPausedByRun(
    runId: string,
    nodeId: string,
    attempt?: number,
    itemKey?: string,
  ): boolean;
  /**
   * Total milliseconds this job has spent paused for a human (banked + any ongoing pause).
   * Used to grace job-token expiry so a long pause does not cause a 401 storm on resume.
   */
  pausedMsByRun(
    runId: string,
    nodeId: string,
    attempt?: number,
    itemKey?: string,
  ): number;
}

interface JobRecord {
  jobId: string;
  containerId: string;
  workspaceDir: string;
  params: DispatchSkillJobParams;
  /** Set when the control plane asked to abort, so the callback reports `aborted`. */
  abortRequested: boolean;
  /** Set when the job was force-killed; such a job posts no callback. */
  killed: boolean;
  /** Set while `abortAndReadUsage` owns the teardown, so a kill must not race the flush. */
  aborting?: boolean;
  /** Shared by reentrant aborts so the container is stopped and read exactly once. */
  abortPromise?: Promise<UsageReport | undefined>;
  sandboxSessionId?: string;
  /** Set while the active clock is paused; resume banks `now - this` into pausedMs. */
  clockPausedAtMs?: number;
  /** Total paused milliseconds already banked across pauses. */
  clockPausedMs: number;
}

const CONTAINER_NAME_PREFIX = 'secondloop-job';
const DEFAULT_POLL_INTERVAL_MS = 500;
/** Grace period between SIGTERM and SIGKILL when the control plane aborts a job. */
const ABORT_GRACE_SEC = 5;

/** The `input/shared-index.json` file name (mirrors `packages/skill-runner/src/workspace-input.ts`). */
const SHARED_INDEX_FILE_NAME = 'shared-index.json';

/** Text-ish artifact extensions whose body is scrubbed before it is stored (Issue #33 P0-2). */
const TEXT_ARTIFACT_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.json',
  '.csv',
  '.tsv',
  '.yaml',
  '.yml',
  '.xml',
  '.html',
  '.htm',
  '.log',
]);

/**
 * Write the explicitly referenced sensitive parameters into `input/secrets/<file>` and return
 * the matching `SECRET_PARAM_<KEY>` environment variables for the container.
 *
 * This is the controlled delivery channel: only keys the executor resolved from an explicit
 * `{{param:key}}` reference are present, and the files are removed when the job finishes.
 * The plaintext never enters `prompt.txt` or `blackboard.json`.
 *
 * File/env names come from `@secondloop/core`'s shared naming functions so the file the harness
 * writes is the exact name the prompt and the tools resolve — including two equal-length
 * Chinese keys that used to collapse to one `____` file (Issue #33 P0-4).
 */
type DispatchWithEnvironment = DispatchSkillJobParams & {
  secretParams?: Record<string, string>;
  plainEnv?: Record<string, string>;
};

/** The controlled secret channel map carried on the dispatch payload (WP3 structural field). */
export function secretParamsOf(params: DispatchSkillJobParams): Record<string, string> {
  const raw = (params as DispatchWithEnvironment).secretParams;
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== '' && typeof value === 'string') out[key] = value;
  }
  return out;
}

/** The resolved plain environment variables carried on the dispatch payload (Issue #47 §3). */
function plainEnvOf(params: DispatchSkillJobParams): Record<string, string> {
  const raw = (params as DispatchWithEnvironment).plainEnv;
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== '' && typeof value === 'string') out[key] = value;
  }
  return out;
}

/**
 * Sanitise one plain environment key into the container-env suffix.
 *
 * Issue #47 §3: every character outside `[A-Za-z0-9_]` becomes `_` and the key is upper-cased.
 * Collisions (e.g. `A-B` vs `A_B`) are disambiguated with a numeric suffix by
 * {@link plainEnvContainerEntries}.
 */
export function sanitizePlainEnvKey(key: string): string {
  const sanitized = key.toUpperCase().replace(/[^A-Za-z0-9_]/g, '_');
  return sanitized === '' ? 'ENV' : sanitized;
}

/** The container env names (`SECONDLOOP_ENV_<SANITIZED_KEY>`) for resolved plain variables. */
export function plainEnvContainerEntries(
  plainEnv: Record<string, string>,
): Record<string, string> {
  const entries: Record<string, string> = {};
  const used = new Set<string>();
  for (const [key, value] of Object.entries(plainEnv)) {
    const base = `SECONDLOOP_ENV_${sanitizePlainEnvKey(key)}`;
    let name = base;
    let suffix = 2;
    while (used.has(name)) {
      name = `${base}_${String(suffix)}`;
      suffix += 1;
    }
    used.add(name);
    entries[name] = value;
  }
  return entries;
}

/**
 * Write `/workspace/input/env.json` with the resolved plain variables preserving their original
 * key names (Issue #47 §3). Nothing is written for a job with no plain variables, so an
 * ordinary workspace stays unchanged.
 */
async function writePlainEnvFile(
  inputDir: string,
  params: DispatchSkillJobParams,
): Promise<void> {
  const plainEnv = plainEnvOf(params);
  if (Object.keys(plainEnv).length === 0) return;
  const target = join(inputDir, 'env.json');
  await writeFile(target, JSON.stringify(plainEnv), 'utf8');
  await chmod(target, 0o644).catch(() => {});
}

/**
 * Replace explicit `{{env:KEY}}` tokens in trusted config text with a plain value or a
 * controlled-read hint for a sensitive variable. Never injects a secret plaintext into the
 * prompt; the secret is read through its `SECRET_PARAM_<KEY>` env / `input/secrets` file.
 */
function replaceEnvTokensInText(
  text: string,
  plainEnv: Record<string, string>,
  secretKeys: ReadonlySet<string>,
): string {
  if (!text.includes('{{')) return text;
  return text.replace(/\{\{\s*env:([^{}]*?)\s*\}\}/gu, (match, rawKey: string, offset: number, whole: string) => {
    if (offset > 0 && whole[offset - 1] === '\\') return match;
    const key = rawKey.trim();
    if (key === '') return match;
    if (Object.prototype.hasOwnProperty.call(plainEnv, key)) return plainEnv[key] ?? '';
    if (secretKeys.has(key)) {
      return `（环境变量 ${key}：请通过环境变量 ${secretParamEnvName(key)} 或文件 /workspace/input/secrets/${secretFileName(key)} 受控读取）`;
    }
    return match;
  });
}

async function writeSecretFiles(
  inputDir: string,
  params: DispatchSkillJobParams,
  privatePermissions = false,
): Promise<Record<string, string>> {
  const secretParams = secretParamsOf(params);
  const keys = Object.keys(secretParams);
  if (keys.length === 0) return {};
  const secretsDir = join(inputDir, 'secrets');
  if (privatePermissions) {
    // Owner-only from creation: no window where a plaintext secret is 0644/0755. Any failure
    // to set the mode aborts (the caller wipes the workspace) rather than leaving it loose.
    await mkdir(secretsDir, { recursive: true, mode: 0o700 });
    await chmod(secretsDir, 0o700);
  } else {
    await mkdir(secretsDir, { recursive: true });
    await chmod(secretsDir, 0o755).catch(() => {});
  }
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = secretParams[key] ?? '';
    const target = join(secretsDir, secretFileName(key));
    if (privatePermissions) {
      await writeFile(target, value, { encoding: 'utf8', mode: 0o600 });
      // Narrow (never widen) to guarantee exactly 0600 regardless of umask.
      await chmod(target, 0o600);
    } else {
      await writeFile(target, value, 'utf8');
      // The container runs as uid 10001 while the host writes as the host user, so the file
      // must stay group/other-readable or the harness cannot read it. It is deleted at
      // finish(). Local mode never takes this branch (see `privatePermissions`).
      await chmod(target, 0o644).catch(() => {});
    }
    env[secretParamEnvName(key)] = value;
  }
  return env;
}

/**
 * Write `input/shared-index.json` describing every uploaded shared asset with a fresh signed
 * download URL, so the harness can pull each one to `input/shared/<file>` (Issue #33).
 *
 * Nothing is written when there is no uploaded shared asset, so an ordinary job's workspace
 * is byte-for-byte unchanged.
 */
async function writeSharedIndex(
  inputDir: string,
  params: DispatchSkillJobParams,
  options: WorkspaceMaterializeOptions,
): Promise<void> {
  const normalized = normalizeBlackboard(params.blackboardSnapshot);
  const uploaded = normalized.assets.filter(
    (asset) => asset.uploaded && typeof asset.uri === 'string' && asset.uri !== '',
  );
  if (uploaded.length === 0) return;
  const index: Record<string, unknown> = {};
  for (const asset of uploaded) {
    const uri = asset.uri as string;
    const key = uri.startsWith('sl://local/') ? uri.slice('sl://local/'.length) : uri;
    const downloadUrl =
      options.storage === undefined
        ? ''
        : await options.storage.getDownloadUrl(key).catch(() => '');
    index[asset.slotId] = {
      slotId: asset.slotId,
      name: asset.name,
      ...(asset.mimeType === undefined ? {} : { mimeType: asset.mimeType }),
      ...(asset.sizeBytes === undefined ? {} : { sizeBytes: asset.sizeBytes }),
      ...(asset.purpose === undefined ? {} : { purpose: asset.purpose }),
      storageUri: uri,
      downloadUrl,
    };
  }
  await writeFile(join(inputDir, SHARED_INDEX_FILE_NAME), JSON.stringify(index), 'utf8');
}

/**
 * Compose the prompt the harness receives for one job (Issue #33 P1-3).
 *
 * Extracted to module scope so the local process sandbox reuses the exact same goal/config
 * and operator-corrections sections. The shared parameter/asset blocks are rendered once by
 * the container's `renderInputContext`; duplicating them here would disagree with the
 * prefetched paths.
 */
export function composeJobPrompt(
  params: DispatchSkillJobParams,
  composeSkillPrompt?: (params: DispatchSkillJobParams) => string,
): string {
  const base =
    composeSkillPrompt !== undefined
      ? composeSkillPrompt(params)
      : [
          `Run skill ${params.skillUri} for run ${params.runId}, node ${params.nodeId},`,
          `attempt ${params.attempt}.`,
          'Write the deliverable and a valid manifest.json to /workspace/output before finishing.',
        ].join(' ');
  return `${base}${configBlock(params)}${correctionsBlock(params)}`;
}

/**
 * Surface the step's task goal as a single `## 任务目标` section.
 *
 * Browser steps carry only `objective` (legacy keys are projected away before planning);
 * non-browser skills without an objective keep their configured values under the same
 * heading so nothing they relied on is lost. Absent config adds nothing.
 */
function configBlock(params: DispatchSkillJobParams): string {
  const config = effectiveConfigOf(params);
  const entries = Object.entries(config).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return '';
  const normalized = normalizeBlackboard(params.blackboardSnapshot);
  const plainEnv = plainEnvOf(params);
  const envSecretKeys = new Set(Object.keys(secretParamsOf(params)));
  const secretKeys = new Set(
    normalized.params.filter((param) => param.secret).map((param) => param.key),
  );
  const uploadedAssetNames = new Set(
    normalized.assets.filter((asset) => asset.uploaded === true).map((asset) => asset.name),
  );
  // Issue #33 P1-3: resolve `{{param:key}}` / `{{asset:name}}` inside the step config. A
  // non-sensitive parameter and a shared asset resolve to their value / real local path; a
  // sensitive parameter resolves only to a controlled-read hint, never its plaintext.
  const renderConfigValue = (value: unknown): string => {
    if (typeof value !== 'string') return JSON.stringify(value);
    const interpolated = interpolate(value, {
      resolveParam: (key) => {
        if (secretKeys.has(key)) {
          return `（敏感参数 ${key}：请通过环境变量 ${secretParamEnvName(key)} 或文件 /workspace/input/secrets/${secretFileName(key)} 受控读取）`;
        }
        if (Object.prototype.hasOwnProperty.call(normalized.entries, key)) {
          const entry = normalized.entries[key];
          return typeof entry === 'string' ? entry : JSON.stringify(entry);
        }
        return undefined;
      },
      // Only an uploaded asset is actually prefetched into `/workspace/input/shared`; a
      // pending or unknown slot keeps its `{{asset:name}}` placeholder instead of resolving
      // to a path that will not exist in the container.
      resolveAsset: (name) =>
        uploadedAssetNames.has(name)
          ? `/workspace/input/shared/${sharedAssetFileName(name)}`
          : undefined,
    }).text;
    return replaceEnvTokensInText(interpolated, plainEnv, envSecretKeys);
  };
  const renderedEntries = entries.map(([key, value]) => [key, renderConfigValue(value)] as const);
  const configText = renderedEntries.map(([key, value]) => `${key}: ${value}`).join('\n');
  const objectiveEntry = renderedEntries.find(([key]) => key === 'objective');
  const objective = objectiveEntry === undefined ? '' : objectiveEntry[1].trim();
  const extraBody = renderedEntries
    .filter(([key]) => key !== 'objective' && key !== 'browserProfileKey')
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
  // An explicit objective is not a reason to silently drop the skill's other parameters:
  // keep them below the objective so custom/variant skills still see their inputs.
  const body =
    objective !== ''
      ? extraBody === ''
        ? objective
        : `${objective}\n\n${extraBody}`
      : extraBody;
  if (body === '') return '';
  // Issue #25 Cap2: a prohibition against logging in used to be injected verbatim, which
  // told the agent it may never ask a human to log in — directly at odds with the runtime's
  // login-wall takeover. Scan the whole effectiveConfig text (not a single key) and keep
  // the operator's wording while appending a softening note so the original intent does not
  // block a human-assisted login.
  const softening = /不登录|禁止登录|无需登录|不要登录|免登录|no\s*login|do\s*not\s*log\s*in|without\s+log(?:ging)?\s*in/iu.test(
    configText,
  )
    ? '\n\n补充说明：如遇登录墙，可请用户人工登录后继续；上述“不登录”类要求不阻止申请人工登录。'
    : '';
  return `\n\n## 任务目标\n${body}${softening}`;
}

function correctionsBlock(params: DispatchSkillJobParams): string {
  const revisions = params.revisionInstructions;
  if (revisions === undefined || revisions.length === 0) return '';
  return `\n\nOperator corrections (apply all of them):\n${revisions
    .map((steer) => `- ${steer}`)
    .join('\n')}`;
}

/**
 * Anchor a trusted `workspaceDir` realpath and reject any `output`/`input`/`skill`/
 * `mcp-output` subroot that has been swapped for a symlink or that resolves outside the
 * workspace (Issue #182 P0-2). A Skill runs as the same user as the control plane, so after
 * it starts it could replace `output/` with a symlink to `/etc`; verifying the subroots
 * before every read closes that hole. Missing subroots are allowed (a job may create none).
 */
async function assertWorkspaceSubrootsAt(
  workspaceDir: string,
  realWorkspace: string,
): Promise<void> {
  for (const name of ['skill', 'input', 'output', MCP_OUTPUT_DIR_NAME]) {
    const sub = join(workspaceDir, name);
    const info = await lstat(sub).catch(() => null);
    if (info === null) continue;
    if (info.isSymbolicLink()) {
      throw new Error(`workspace 子目录 ${name} 被替换为符号链接，拒绝读取产物`);
    }
    const realSub = await realpath(sub).catch(() => null);
    if (realSub === null || !isWithinRoot(realWorkspace, realSub)) {
      throw new Error(`workspace 子目录 ${name} 逃逸出工作区，拒绝读取产物`);
    }
  }
}

export async function assertWorkspaceSubrootsSafe(workspaceDir: string): Promise<void> {
  const realWorkspace = await realpath(workspaceDir).catch(() => null);
  if (realWorkspace === null) {
    throw new Error(`workspace 目录不存在或不可读：${JSON.stringify(workspaceDir)}`);
  }
  await assertWorkspaceSubrootsAt(workspaceDir, realWorkspace);
}

/** @internal Test-only seam invoked after an artifact handle is opened; never set in production. */
export const artifactReadTestHooks: {
  afterOpen?: (handle: Awaited<ReturnType<typeof open>>) => void | Promise<void>;
} = {};

/**
 * Read an artifact's bytes from a single verified file handle.
 *
 * Verifies the `output` root (and the artifact's parent dir) stay inside the real workspace,
 * opens the final path with `O_NOFOLLOW` on POSIX, `fstat`s it to confirm it is a regular
 * file, and reads from *that same fd* — never a stat→readFile pair a symlink swap could
 * race. Returns null on any mismatch so the artifact is skipped.
 */
async function readArtifactBytesSafe(
  workspaceDir: string,
  relativePath: string,
  identity?: JobDirIdentity,
): Promise<{ bytes: Buffer; size: number } | null> {
  let realWorkspace: string;
  let containerDir: string;
  if (identity !== undefined) {
    // P0-2: re-verify the captured jobDir identity before EVERY file read and anchor
    // strictly to the original realJobDir, never to a freshly realpath()'d workspaceDir.
    if (!(await verifyJobDirIdentity(identity))) return null;
    realWorkspace = identity.realJobDir;
    containerDir = identity.realJobDir;
  } else {
    const resolved = await realpath(workspaceDir).catch(() => null);
    if (resolved === null) return null;
    realWorkspace = resolved;
    containerDir = workspaceDir;
  }
  const outputRoot = join(containerDir, 'output');
  const outputInfo = await lstat(outputRoot).catch(() => null);
  if (outputInfo === null || outputInfo.isSymbolicLink() || !outputInfo.isDirectory()) {
    return null;
  }
  const realOutput = await realpath(outputRoot).catch(() => null);
  if (realOutput === null || !isWithinRoot(realWorkspace, realOutput)) return null;
  const absolutePath = join(realOutput, relativePath);
  // P0-03: anchor to the REAL output root, not just the workspace. A symlink into a
  // sibling `input/`/`skill/` (or anywhere outside output) is rejected on both platforms.
  const realParent = await realpath(dirname(absolutePath)).catch(() => null);
  if (
    realParent === null ||
    (realParent !== realOutput && !isWithinRoot(realOutput, realParent))
  ) {
    return null;
  }
  // Windows has no O_NOFOLLOW: verify via lstat that the final component is a plain regular
  // file (not a symlink/reparse point) and that its realpath stays strictly inside output.
  const preInfo = await lstat(absolutePath, { bigint: true }).catch(() => null);
  if (preInfo === null || preInfo.isSymbolicLink() || !preInfo.isFile()) return null;
  const realCandidate = await realpath(absolutePath).catch(() => null);
  if (realCandidate === null || !isWithinRoot(realOutput, realCandidate)) return null;
  const noFollow = process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
  if (identity !== undefined && !(await verifyJobDirIdentity(identity))) return null;
  let handle;
  try {
    handle = await open(absolutePath, fsConstants.O_RDONLY | noFollow);
  } catch {
    return null;
  }
  try {
    if (artifactReadTestHooks.afterOpen !== undefined) {
      await artifactReadTestHooks.afterOpen(handle);
    }
    const openedStat = await handle.stat({ bigint: true });
    // R5 P0: the opened handle must be the SAME regular file that preInfo lstat'd; dev/ino
    // are compared with bigint precision so a swapped file cannot slip past a stat→open race.
    if (
      !openedStat.isFile() ||
      openedStat.dev !== preInfo.dev ||
      openedStat.ino !== preInfo.ino
    ) {
      return null;
    }
    if (identity !== undefined && !(await verifyJobDirIdentity(identity))) return null;
    const bytes = await handle.readFile();
    return { bytes, size: Number(openedStat.size) };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Upload the artifacts a succeeded job declared in its result line (extracted from the Docker
 * sandbox so the local process sandbox collects them identically). Text-like artifacts are
 * scrubbed before storage; binary artifacts are uploaded byte-for-byte.
 */
export async function collectWorkspaceArtifacts(
  jobId: string,
  workspaceDir: string,
  params: DispatchSkillJobParams,
  parsed: SandboxContainerOutput,
  scrub: (text: string) => string,
  storage: StoragePort | undefined,
  identity?: JobDirIdentity,
): Promise<ArtifactEnvelope[]> {
  if (storage === undefined) return [];
  // P0-02: first prove the job directory itself is still the same real directory we
  // created (not swapped for a symlink/another directory). Without this a whole-dir swap
  // could point `output/` at a host directory that still passes the subroot checks.
  if (identity !== undefined) {
    const identityOk = await verifyJobDirIdentity(identity);
    if (!identityOk) return [];
  }
  // Refuse to read anything when a subroot has been swapped for a symlink: return no
  // artifacts rather than leak arbitrary host files into storage.
  try {
    if (identity !== undefined) {
      await assertWorkspaceSubrootsAt(identity.realJobDir, identity.realJobDir);
    } else {
      await assertWorkspaceSubrootsSafe(workspaceDir);
    }
  } catch {
    return [];
  }

  const files = Array.isArray(parsed.artifacts) ? parsed.artifacts : [];
  const envelopes: ArtifactEnvelope[] = [];
  for (const entry of files) {
    // P0-2: per-file identity gate. If the whole jobDir was swapped during an earlier
    // `putObject`, stop collection immediately instead of reading the replacement.
    if (identity !== undefined && !(await verifyJobDirIdentity(identity))) break;
    if (typeof entry !== 'object' || entry === null) continue;
    const file = entry as { relativePath?: unknown; type?: unknown };
    const relativePath = typeof file.relativePath === 'string' ? file.relativePath : '';
    // The harness already rejected traversal; this is the second gate, because the key
    // below becomes a storage path.
    if (relativePath === '' || relativePath.includes('..')) continue;

    const read = await readArtifactBytesSafe(workspaceDir, relativePath, identity);
    if (read === null) {
      if (identity !== undefined && !(await verifyJobDirIdentity(identity))) break;
      continue;
    }
    const { bytes, size } = read;

    const key = `artifacts/${params.runId}/${params.nodeId}/${params.attempt}/${relativePath}`;
    // Issue #33 P0-2: a text/JSON/Markdown/CSV artifact produced by an agentic step can
    // echo a controlled secret. Scrub it before it reaches storage, and record the scrubbed
    // byte length (never the pre-scrub one). Binary artifacts are uploaded byte-for-byte.
    let storedBytes = bytes;
    let sizeBytes = size;
    const declaredType = typeof file.type === 'string' ? file.type : '';
    const textualType =
      declaredType === 'markdown' || declaredType === 'text' || declaredType === 'json';
    if (isTextArtifactPath(relativePath) || textualType) {
      const scrubbed = Buffer.from(scrub(bytes.toString('utf8')), 'utf8');
      storedBytes = scrubbed;
      sizeBytes = scrubbed.byteLength;
    }
    const storageUri = await storage.putObject(
      key,
      toArrayBuffer(storedBytes),
      guessMimeType(relativePath),
    );

    envelopes.push({
      artifactId: `${jobId}:${relativePath}`,
      runId: params.runId,
      nodeId: params.nodeId,
      attempt: params.attempt,
      // The control plane owns the real input hash; this keeps the envelope well-formed
      // until it re-derives it from the frozen blackboard.
      inputHash: params.blackboardSnapshot.contentHash,
      type: (typeof file.type === 'string' ? file.type : 'bundle') as ArtifactType,
      summary: relativePath,
      storageUri,
      sizeBytes,
    });
  }
  return envelopes;
}

export function createSelfhostSandbox(options: SelfhostSandboxOptions): SelfhostSandbox {
  const jobs = new Map<string, JobRecord>();
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const containerUser = options.containerUser ?? '10001:10001';
  const browserMcpTimeoutMs = options.browserMcpTimeoutMs ?? 2_400_000;
  const workdirRoot = resolve(options.workdirRoot);

  function composePrompt(params: DispatchSkillJobParams): string {
    return composeJobPrompt(params, options.composeSkillPrompt);
  }

  function signatureFor(secret: string, rawBody: string): string {
    return `sha256=${hmacSha256Hex(secret, rawBody)}`;
  }

  async function collectArtifacts(
    record: JobRecord,
    parsed: SandboxContainerOutput,
    scrub: (text: string) => string,
  ): Promise<ArtifactEnvelope[]> {
    return collectWorkspaceArtifacts(
      record.jobId,
      record.workspaceDir,
      record.params,
      parsed,
      scrub,
      options.storage,
    );
  }

  async function finish(
    record: JobRecord,
    status: SandboxResultStatus,
    error: string | undefined,
  ): Promise<void> {
    jobs.delete(record.jobId);

    // P0-3: everything below runs under try/finally so the plaintext `input/secrets`
    // directory is always erased, even when artifact collection / log reads throw.
    try {
    const logs = await options.docker.logs(record.containerId).catch(() => '');
    const parsed = parseContainerOutput(logs);
    // The harness's own JSON line is tried first: it carries the real cause ("image generation
    // failed with HTTP 554", "manifest rejected: ...") while the exit code only says *that*
    // it failed. Preferring the exit code hid every useful diagnostic behind `exit code 1`.
    const failureMessage = parsed.error ?? error;

    // Issue #33: a controlled secret's plaintext must never reach the callback's error/logs
    // or a stored artifact. Scrub the known values (raw + encoded variants) and
    // credential-shaped patterns; the same scrub is used for text artifacts below.
    const secretValues = Object.values(secretParamsOf(record.params));
    const scrub = (text: string): string => scrubPatterns(scrubKnownSecrets(text, secretValues));
    const artifacts =
      status === 'succeeded' ? await collectArtifacts(record, parsed, scrub) : [];
    const scrubbedError = failureMessage === undefined ? undefined : scrub(failureMessage);
    const scrubbedLogs = scrubHostPaths(scrub(logs), record.workspaceDir);
    // Issue #42 P0-2: the process summary is a durable surface too; scrub it recursively
    // against the run's known secrets (plus this job's decrypted secretParams) before it
    // enters the callback body and `sandbox_results.process_summary`.
    const scrubbedProcessSummary =
      parsed.processSummary === undefined
        ? undefined
        : scrubProcessSummary(record.params.runId, parsed.processSummary, secretValues);

    const body: SandboxJobCallbackBody = {
      runId: record.params.runId,
      nodeId: record.params.nodeId,
      attempt: record.params.attempt,
      ...(record.params.itemKey === undefined || record.params.itemKey === ''
        ? {}
        : { itemKey: record.params.itemKey }),
      // Stable for the life of the job, so a duplicate POST is idempotent at the receiver.
      idempotencyKey: `sandbox-result:${record.jobId}`,
      status,
      artifacts,
      usage: usageFrom(parsed.metrics),
      ...(scrubbedError === undefined ? {} : { error: scrubbedError }),
      // Kept on failure too: without the container's own output a user debugging the node sees
      // only the harness's one-line summary, never the tool errors that led to it.
      logs: scrubbedLogs,
      // Issue #42: the harness's compact process summary rides the callback so WP4 can
      // aggregate it into `skill_run_insights` (recursively scrubbed above).
      ...(scrubbedProcessSummary === undefined
        ? {}
        : { processSummary: scrubbedProcessSummary }),
    };

    // Issue #33 P0-1: write the *scrubbed* container log. The raw log can echo a controlled
    // secret's plaintext, and this file persists after finish() (only input/secrets is
    // removed), so writing `logs` here leaked a secret to disk.
    await writeFile(join(record.workspaceDir, 'container.log'), scrubbedLogs, 'utf8').catch(
      () => {},
    );

    // Read the logs before removing: AutoRemove would race the read.
    await options.docker.removeContainer(record.containerId).catch(() => {});
    await postCallback(record.params, body, signatureFor).catch((error: unknown) => {
      // Report, do not swallow. A rejected callback leaves the node `running` until the
      // node's whole wall-clock budget expires, which reads as "the step hangs" and hides
      // the real cause (an unreachable control plane, a rotated secret). The watcher still
      // stays alive for the next job because the failure is handled, not rethrown.
      const cause =
        error instanceof Error && error.cause instanceof Error
          ? `${(error.cause as { code?: string }).code ?? ''} ${error.cause.message}`
          : '';
      console.error(
        `[sandbox] callback for ${record.params.runId}/${record.params.nodeId} failed:`,
        error instanceof Error ? error.message : error,
        cause,
      );
    });
    } finally {
      // P0-3: always drop the container and the short-lived plaintext secrets, even on an
      // exception above; `input/secrets` must never be left behind on the host disk.
      await options.docker.removeContainer(record.containerId).catch(() => {});
      await rm(join(record.workspaceDir, 'input', 'secrets'), { recursive: true, force: true }).catch(
        () => {},
      );
    }
  }

  function findJobByRun(
    runId: string,
    nodeId: string,
    attempt?: number,
    itemKey?: string,
  ): JobRecord | undefined {
    let matched: JobRecord | undefined;
    for (const job of jobs.values()) {
      if (job.params.runId !== runId || job.params.nodeId !== nodeId) continue;
      // `attempt === undefined` (or 0) means "whatever attempt this node is running": event
      // logs can lag the live job, and leaking a running clock is worse than a permissive match.
      if (attempt !== undefined && attempt > 0 && job.params.attempt !== attempt) continue;
      // Item isolation (Issue #158): item-fanout siblings share run/node/attempt, so a clock
      // operation that names an item must never hit its sibling's job.
      if (
        itemKey !== undefined &&
        itemKey !== '' &&
        (job.params.itemKey ?? '') !== itemKey
      ) {
        continue;
      }
      if (matched !== undefined) {
        // Without an item key, multiple sibling jobs are ambiguous. Refuse to pick one rather
        // than pausing/resuming the first sibling's clock by insertion order (Issue #158 P2-11).
        if (itemKey === undefined || itemKey === '') return undefined;
      }
      matched = job;
    }
    return matched;
  }

  /** Pause a live job's active clock. No-op on an unknown/killed job. */
  function pauseClock(record: JobRecord): boolean {
    if (record.killed || record.clockPausedAtMs !== undefined) return !record.killed;
    record.clockPausedAtMs = Date.now();
    return true;
  }

  /** Resume a live job's active clock, banking the paused interval. */
  function resumeClock(record: JobRecord): boolean {
    if (record.killed) return false;
    if (record.clockPausedAtMs === undefined) return true;
    record.clockPausedMs += Date.now() - record.clockPausedAtMs;
    record.clockPausedAtMs = undefined;
    return true;
  }

  /**
   * Poll until the container exits, then collect and report.
   *
   * Docker's HTTP API has no "wait" call that does not hijack the connection, and a
   * hijacked socket is a far bigger surface than a poll loop for a job that runs for
   * minutes. There is deliberately no active wall-clock ceiling (Issue #30): a job runs
   * until its container exits, the operator aborts/stops it, or the control plane is torn
   * down.
   */
  function watch(record: JobRecord): void {
    const timer = setInterval(() => {
      void (async () => {
        if (record.killed) {
          clearInterval(timer);
          return;
        }
        let state: ContainerState | null;
        try {
          state = await options.docker.inspectState(record.containerId);
        } catch {
          return;
        }
        // `abortAndReadUsage` sets `killed` before stopping the container; re-check here
        // so an inspect that was already in flight cannot still call `finish()`.
        if (record.killed) {
          clearInterval(timer);
          return;
        }
        if (state === null) {
          clearInterval(timer);
          await finish(record, 'failed', 'container disappeared before reporting');
          return;
        }
        if (state.running) return;
        clearInterval(timer);
        const status: SandboxResultStatus = record.abortRequested
          ? 'aborted'
          : state.exitCode === 0
            ? 'succeeded'
            : 'failed';
        await finish(
          record,
          status,
          state.exitCode === 0 ? undefined : `exit code ${String(state.exitCode)}`,
        );
      })();
    }, pollIntervalMs);
    // The watcher must not hold the process open: a restarted control plane loses the job
    // table anyway, which is already true of every in-memory field here.
    timer.unref?.();
  }

  async function killJobById(jobId: string): Promise<void> {
    const job = jobs.get(jobId);
    if (job === undefined) return;
    // `abortAndReadUsage` owns the teardown once it starts: an immediate SIGKILL here would
    // cut off the SIGTERM flush it is reading. Its own promise removes the job and workspace.
    if (job.aborting === true) return;
    job.killed = true;
    // SIGKILL, then remove the container and the workdir: a killed job leaves nothing
    // behind, and it deliberately posts no callback — the kill is the authoritative
    // outcome for the control plane.
    await options.docker.killContainer(job.containerId);
    await options.docker.removeContainer(job.containerId);
    jobs.delete(jobId);
    await rm(job.workspaceDir, { recursive: true, force: true });
  }

  return {
    async dispatchSkillJob(params): Promise<DispatchSkillJobResult> {
      const jobId = newJobId(params);
      const workspaceDir = join(workdirRoot, jobId);
      const prompt = composePrompt(params);
      const base = options.publicBaseUrl.replace(/\/+$/u, '');

      let containerId: string | null = null;
      try {
        const { secretEnv, plainEnvVars } = await prepareWorkspace(
          workspaceDir,
          params,
          options,
          prompt,
        );

        containerId = await options.docker.createContainer(
          `${CONTAINER_NAME_PREFIX}-${jobId}`,
          {
            image: options.image,
            workspaceDir,
            // Only what the harness reads, plus the job-scoped handles and the explicit
            // plain/secret variable whitelist. No host `process.env`, no database URL, no
            // storage root, no provider key.
            env: {
              ...secretEnv,
              ...plainEnvVars,
              SECONDLOOP_WORKSPACE_DIR: workspaceDir,
              SECONDLOOP_SKILL_PROMPT: prompt,
              SECONDLOOP_LLM_PROXY_URL: `${base}/api/llm/proxy`,
              SECONDLOOP_LLM_PROXY_TOKEN: params.llmProxyToken,
              SECONDLOOP_MODEL_REF: options.modelRef ?? '',
              SECONDLOOP_SUPPORTS_VISION:
                params.supportsVision === 'true' ||
                params.supportsVision === 'false' ||
                params.supportsVision === 'unknown'
                  ? params.supportsVision
                  : '',
              // The two optional tools. Empty values mean "do not offer the tool", which is
              // how a deployment without an image model avoids advertising one.
              SECONDLOOP_IMAGE_MODEL_REF: options.imageModelRef ?? '',
              SECONDLOOP_CONTROL_URL: `${base}/api/internal/control`,
              // Browser tools, when the step declared them. These carry no Cookie, storage or
              // CDP endpoint — only the authenticated semantic tool surface. A plain node gets
              // empty strings and is therefore byte-for-byte the same container env as before.
              SECONDLOOP_BROWSER_MCP_URL: params.browserMcpUrl ?? '',
              SECONDLOOP_BROWSER_MCP_TOKEN: params.browserMcpToken ?? '',
              // Long enough to cover an attended takeover plus margin; the skill-runner reads
              // this instead of its old 6-minute default.
              SECONDLOOP_BROWSER_MCP_TIMEOUT_MS: String(browserMcpTimeoutMs),
              // MCP runtime gateway (Issue #93), only for steps that mount MCP servers. Empty
              // strings keep a step without mounts byte-for-byte unchanged.
              SECONDLOOP_MCP_GATEWAY_URL: params.mcpGatewayUrl ?? '',
              SECONDLOOP_MCP_GATEWAY_TOKEN: params.mcpGatewayToken ?? '',
            },
            user: containerUser,
            memoryMb: options.limits.memoryMb,
            cpus: options.limits.cpus,
            pidsLimit: options.limits.pidsLimit,
            ...(options.network === undefined ? {} : { network: options.network }),
            // The identical-path mount keeps the control plane and the harness on the same
            // absolute paths; the nested skill mount wins over the parent one by path depth,
            // which is how the Skill stays read-only while the rest of the workspace is
            // writable.
            //
            // input/ is deliberately writable: the harness prefetches upstream artifacts into
            // input/upstream/<slot>/ before the Skill reads them, so a read-only input mount
            // makes every downstream node fail with EROFS during preparation.
            //
            // The `/workspace/{input,output,skill}` alias mounts make a companion script see
            // the same view as the harness file tools. The image ships empty `/workspace/*`
            // dirs, and SKILL.md tells scripts to write `/workspace/output`; without these
            // mounts a script writes to the image's empty dir and `collectOutput` misses the
            // manifest under the real workdir. The aliases bind to the same physical dirs as
            // `<workspaceDir>/{input,output,skill}`, and `/workspace/skill` stays read-only
            // because it is a separate `ro` bind (a nested mount, not the parent `/workspace`).
            mounts: [
              { source: workspaceDir, target: workspaceDir },
              { source: join(workspaceDir, 'skill'), target: join(workspaceDir, 'skill'), readOnly: true },
              { source: join(workspaceDir, 'input'), target: '/workspace/input' },
              { source: join(workspaceDir, 'output'), target: '/workspace/output' },
              { source: join(workspaceDir, 'skill'), target: '/workspace/skill', readOnly: true },
            ],
          },
        );

        const record: JobRecord = {
          jobId,
          containerId,
          workspaceDir,
          params,
          abortRequested: false,
          killed: false,
          clockPausedMs: 0,
          ...(params.sandboxSessionId === undefined
            ? {}
            : { sandboxSessionId: params.sandboxSessionId }),
        };
        jobs.set(jobId, record);

        await options.docker.startContainer(containerId);
        watch(record);

        return {
          jobId,
          ...(record.sandboxSessionId === undefined
            ? {}
            : { sandboxSessionId: record.sandboxSessionId }),
        };
      } catch (error) {
        jobs.delete(jobId);
        if (containerId !== null) {
          await options.docker.removeContainer(containerId).catch(() => {});
        }
        // Issue #33 P0-1/P1-4: prepareWorkspace writes the controlled secret files to
        // `input/secrets` before any container exists. Whichever step fails — workspace
        // preparation, container creation, or start — delete the whole workspace so the
        // plaintext cannot be left behind; this path never reaches finish().
        await rm(workspaceDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    },

    async steerRunningJob(jobId, instruction): Promise<void> {
      const job = jobs.get(jobId);
      // A job that already ended cannot be steered. Treated as a no-op rather than an
      // error, matching the declared unknown-job behaviour of this adapter.
      if (job === undefined) return;

      // The harness has no steering channel yet, so the instruction is dropped into the
      // job's control directory. `packages/skill-runner` must poll it before the
      // instruction actually reaches the agent; until then this records intent only.
      const controlDir = join(job.workspaceDir, 'control');
      await mkdir(controlDir, { recursive: true });
      await writeFile(
        join(controlDir, `steer-${Date.now().toString(36)}.json`),
        JSON.stringify({ instruction, ts: Date.now(), nodeId: job.params.nodeId }),
        'utf8',
      );
    },

    async abortJob(jobId): Promise<void> {
      const job = jobs.get(jobId);
      if (job === undefined) return;
      // A read-and-abort already owns the SIGTERM; a second stop just races its flush.
      if (job.aborting === true) return;
      job.abortRequested = true;
      // SIGTERM first: the container still flushes its output, and the watcher then reports
      // `aborted` instead of guessing from an exit code.
      await options.docker.stopContainer(job.containerId, ABORT_GRACE_SEC);
    },

    async abortAndReadUsage(jobId): Promise<UsageReport | undefined> {
      const job = jobs.get(jobId);
      if (job === undefined) return undefined;
      // Reentrant or concurrent aborts (two clicks, one global-stop loop) share one read, so
      // the container is stopped and its logs parsed exactly once and neither caller sees a
      // later zero from an already-removed container.
      if (job.abortPromise !== undefined) return job.abortPromise;
      // A kill already owns the container; there is no SIGTERM flush left to read.
      if (job.killed === true) return undefined;
      const promise = (async (): Promise<UsageReport | undefined> => {
        // Mark the job killed before SIGTERM: the watcher skips a killed job, so its
        // `finish()` can no longer race this method's own log read.
        job.aborting = true;
        job.killed = true;
        job.abortRequested = true;
        try {
          await options.docker.stopContainer(job.containerId, ABORT_GRACE_SEC).catch(() => {});
          // SIGTERM makes the harness flush its measured metrics to stdout before exiting.
          const logs = await options.docker.logs(job.containerId).catch(() => '');
          // Issue #47: a controlled secret's plaintext must never persist in the log file
          // either, even when the job is aborted rather than finished normally.
          const secretValues = Object.values(secretParamsOf(job.params));
          const scrubbedLogs = scrubHostPaths(
            scrubPatterns(scrubKnownSecrets(logs, secretValues)),
            job.workspaceDir,
          );
          await writeFile(join(job.workspaceDir, 'container.log'), scrubbedLogs, 'utf8').catch(
            () => {},
          );
          const parsed = parseContainerOutput(logs);
          const usage = parsed.metrics === undefined ? undefined : usageFrom(parsed.metrics);
          await options.docker.removeContainer(job.containerId).catch(() => {});
          // Keep the workspace (and `container.log`) on disk for diagnosis, matching
          // `finish()`: removing it here would delete the only record of what was flushed.
          return usage;
        } finally {
          // P0-3: an aborted job keeps its workspace for diagnosis, but the decrypted
          // `input/secrets` plaintext must never stay on the host disk. Always erase it.
          await rm(join(job.workspaceDir, 'input', 'secrets'), { recursive: true, force: true }).catch(
            () => {},
          );
          jobs.delete(jobId);
        }
      })();
      job.abortPromise = promise;
      return promise;
    },

    async killJob(jobId): Promise<void> {
      await killJobById(jobId);
    },

    async cleanup(): Promise<void> {
      for (const jobId of [...jobs.keys()]) {
        await killJobById(jobId).catch(() => {
          // Cleanup must not fail on a container that already vanished.
        });
      }
    },

    verifyCallback(secret, rawBody, signatureHeader): boolean {
      if (signatureHeader === null) return false;
      // Constant-time comparison (Issue #182): comparing the raw strings leaked the match
      // prefix through timing. `timingSafeEqual` requires equal-length Buffers, so a length
      // mismatch returns false first instead of throwing a RangeError.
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
  };
}

export async function postCallback(
  params: DispatchSkillJobParams,
  body: SandboxJobCallbackBody,
  sign: (secret: string, rawBody: string) => string,
  options?: { redirect?: 'error' | 'follow' | 'manual' },
): Promise<void> {
  const rawBody = JSON.stringify(body);

  // Retried, because a container's name resolution goes flaky after a long run and the poll
  // watcher has already torn the container down by the time this fires: a single lost POST is
  // therefore unrecoverable, and the node sits at `running` until its whole budget expires
  // even though the work finished or failed minutes earlier. Both failure modes observed in
  // practice are transient — `ENOTFOUND` from the name resolver, and a read timeout while the
  // control plane is busy proxying a long model call — so a few spaced attempts cover them.
  const attempts = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(params.callbackUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [SANDBOX_SIGNATURE_HEADER]: sign(params.callbackSecret, rawBody),
        },
        body: rawBody,
        ...(options?.redirect === undefined ? {} : { redirect: options.redirect }),
        signal: AbortSignal.timeout(60_000),
      });
      // A 4xx is a rejected signature or an unknown run: retrying cannot fix it, and saying so
      // once beats masking a real configuration fault behind three identical failures.
      if (response.ok || (response.status >= 400 && response.status < 500)) return;
      lastError = new Error(`HTTP ${String(response.status)}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 1_000 * attempt));
  }
  throw lastError;
}

/** Container user uid; script files/dirs are opened up the same way as the secret channel. */
const VARIANT_SCRIPT_UID = 10001;
/** Host process usually cannot chown to another uid without root; permissions still carry access. */
async function chownToContainerUser(target: string): Promise<void> {
  await chown(target, VARIANT_SCRIPT_UID, VARIANT_SCRIPT_UID).catch(() => {});
}

/** Resolve one variant script path strictly inside `<workspaceDir>/skill/scripts`. */
function variantScriptTarget(scriptsRoot: string, relPath: string): string {
  if (relPath === '' || relPath.includes('\0') || isAbsolute(relPath)) {
    throw new Error(`invalid skill script path: ${JSON.stringify(relPath)}`);
  }
  const segments = relPath.split(/[\\/]/u);
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`skill script path escapes scripts directory: ${JSON.stringify(relPath)}`);
  }
  const target = resolve(scriptsRoot, relPath);
  if (!isWithinRoot(scriptsRoot, target)) {
    throw new Error(`skill script path escapes scripts directory: ${JSON.stringify(relPath)}`);
  }
  return target;
}

/**
 * Materialise a draft-private variant's companion scripts into `skill/scripts/<relPath>`
 * (Issue #42), host-side before the read-only skill mount exists.
 *
 * Directories are 0755, `.sh` files 0755 and everything else 0644 so the container's uid
 * 10001 can read (and execute shell scripts) while the host owns the files. Paths must stay
 * strictly inside `skill/scripts`, and the package obeys the shared per-file and whole-variant
 * byte budgets.
 */
async function writeVariantScripts(
  skillDir: string,
  scripts: Record<string, string> | undefined,
  skillMarkdown: string,
): Promise<void> {
  if (scripts === undefined) return;
  const entries = Object.entries(scripts);
  if (entries.length === 0) return;

  let totalBytes = Buffer.byteLength(skillMarkdown, 'utf8');
  for (const [relPath, source] of entries) {
    const bytes = Buffer.byteLength(source, 'utf8');
    if (bytes > SKILL_SCRIPT_MAX_BYTES) {
      throw new Error(
        `skill script ${JSON.stringify(relPath)} exceeds ${String(SKILL_SCRIPT_MAX_BYTES)} bytes`,
      );
    }
    totalBytes += bytes;
  }
  if (totalBytes > SKILL_VARIANT_MAX_BYTES) {
    throw new Error(`skill variant package exceeds ${String(SKILL_VARIANT_MAX_BYTES)} bytes`);
  }

  const scriptsRoot = join(skillDir, 'scripts');
  await mkdir(scriptsRoot, { recursive: true });
  await chmod(scriptsRoot, 0o755).catch(() => {});
  await chownToContainerUser(scriptsRoot);
  const realRoot = await realpath(scriptsRoot);

  for (const [relPath, source] of entries) {
    const target = variantScriptTarget(scriptsRoot, relPath);
    const parentDir = resolve(target, '..');
    const relDir = relative(scriptsRoot, parentDir);
    let current = scriptsRoot;
    if (relDir !== '') {
      for (const segment of relDir.split(sep)) {
        current = join(current, segment);
        await mkdir(current, { recursive: true });
        await chmod(current, 0o755).catch(() => {});
        await chownToContainerUser(current);
      }
    }
    const realParent = await realpath(parentDir);
    if (realParent !== realRoot && !isWithinRoot(realRoot, realParent)) {
      throw new Error(`skill script path escapes scripts directory: ${JSON.stringify(relPath)}`);
    }
    const finalTarget = join(realParent, basename(target));
    if (!isWithinRoot(realRoot, finalTarget)) {
      throw new Error(`skill script path escapes scripts directory: ${JSON.stringify(relPath)}`);
    }
    const existing = await lstat(finalTarget).catch(() => null);
    if (existing !== null && existing.isSymbolicLink()) {
      throw new Error(`skill script path is a symlink: ${JSON.stringify(relPath)}`);
    }
    await writeFile(finalTarget, source, 'utf8');
    const executable = relPath.toLowerCase().endsWith('.sh');
    await chmod(finalTarget, executable ? 0o755 : 0o644).catch(() => {});
    await chownToContainerUser(finalTarget);
  }
}

export async function prepareWorkspace(
  workspaceDir: string,
  params: DispatchSkillJobParams,
  options: WorkspaceMaterializeOptions,
  prompt: string,
): Promise<{
  secretEnv: Record<string, string>;
  plainEnvVars: Record<string, string>;
  jobIdentity: JobDirIdentity;
}> {
  await rm(workspaceDir, { recursive: true, force: true });
  const skillDir = join(workspaceDir, 'skill');
  const inputDir = join(workspaceDir, 'input');
  const outputDir = join(workspaceDir, 'output');
  const mcpOutputDir = join(workspaceDir, MCP_OUTPUT_DIR_NAME);
  const privatePermissions = options.privatePermissions === true;
  const dirMode = privatePermissions ? 0o700 : undefined;
  await mkdir(skillDir, { recursive: true, ...(dirMode === undefined ? {} : { mode: dirMode }) });
  await mkdir(inputDir, { recursive: true, ...(dirMode === undefined ? {} : { mode: dirMode }) });
  await mkdir(outputDir, { recursive: true, ...(dirMode === undefined ? {} : { mode: dirMode }) });
  await mkdir(mcpOutputDir, { recursive: true, ...(dirMode === undefined ? {} : { mode: dirMode }) });
  if (privatePermissions) {
    // Owner-only from creation; never widen. Same-user child needs no group/other access.
    await chmod(workspaceDir, 0o700);
    await chmod(outputDir, 0o700);
    await chmod(inputDir, 0o700);
    await chmod(mcpOutputDir, 0o700);
  } else {
    // The container runs as uid 10001 while the host user owns the directory. output/ is where
    // the Skill writes, input/upstream/ is where the harness prefetches and mcp-output/ is
    // where oversized MCP text results are saved, so all are opened up rather than chown'd
    // (which needs root).
    await chmod(outputDir, 0o777).catch(() => {});
    await chmod(inputDir, 0o777).catch(() => {});
    await chmod(mcpOutputDir, 0o777).catch(() => {});
  }

  // P0-02: capture the trusted jobDir identity at creation time (real root, real path,
  // dev/ino). Later control writes, artifact collection and secret cleanup re-verify it.
  const jobIdentity = await captureJobDirIdentity(workspaceDir);

  // The blackboard carries the step's real inputs only; `objective` lives in the prompt's
  // `## 任务目标` section, never duplicated into blackboard entries. Normalising here keeps
  // the V2 params/assets metadata the shared-settings sections read.
  const blackboard = normalizeBlackboard(params.blackboardSnapshot);

  // Issue #33 controlled secret channel: write only the explicitly referenced secrets to
  // `input/secrets/<key>` and hand back their `SECRET_PARAM_<KEY>` env vars. Nothing here
  // touches `prompt.txt` or `blackboard.json`.
  const secretEnv = await writeSecretFiles(inputDir, params, privatePermissions);
  // Issue #47 2A: resolved plain variables land in `input/env.json` under their original keys;
  // their `SECONDLOOP_ENV_<SANITIZED_KEY>` names come back for the container env below.
  await writePlainEnvFile(inputDir, params);
  const plainEnvVars = plainEnvContainerEntries(plainEnvOf(params));
  // Issue #33 shared assets: a signed-URL index the harness pulls to `input/shared/<file>`.
  await writeSharedIndex(inputDir, params, options);

  // A draft-private variant has no directory: its body is the skill. Writing it over the
  // copy is what makes copy-on-write reach the container while `skills/` stays untouched.
  if (params.skillMarkdown !== undefined) {
    await writeFile(join(skillDir, 'SKILL.md'), params.skillMarkdown, 'utf8');
    // A variant is derived from a public skill, whose `references/` files are part of the
    // progressive-disclosure contract; copy them too or a variant cannot read its own
    // on-demand references.
    await copySkillReferences(params.skillUri, skillDir, options.skillsRoot);
    await writeVariantScripts(skillDir, params.scripts, params.skillMarkdown);
    await writeFile(join(inputDir, 'blackboard.json'), JSON.stringify(blackboard), 'utf8');
    await writeIndex(params, inputDir, options);
    await writeFile(join(workspaceDir, 'prompt.txt'), prompt, 'utf8');
    return { secretEnv, plainEnvVars, jobIdentity };
  }

  const materialized = await materializeSkill(params.skillUri, skillDir, options.skillsRoot);
  if (!materialized) {
    // No SKILL.md on disk: the harness fails fast inside the container and reports it
    // through the callback. Writing a stub keeps that failure diagnosable instead of
    // turning it into a mount error.
    await writeFile(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: missing-skill',
        'description: placeholder written because the skill could not be materialised',
        '---',
        '',
      ].join('\n'),
      'utf8',
    );
  }

  // The harness reads `input/blackboard.json` unconditionally, so it has to exist even when
  // the workspace is empty. The variant branch below has always written it; this path was
  // missing it, which made every skill materialised from `skills/<id>` fail on startup with
  // ENOENT — a public skill could never run, only a draft variant could.
  await writeFile(join(inputDir, 'blackboard.json'), JSON.stringify(blackboard), 'utf8');
  await writeIndex(params, inputDir, options);
  await writeFile(join(workspaceDir, 'prompt.txt'), prompt, 'utf8');
  return { secretEnv, plainEnvVars, jobIdentity };
}

/** Name of the directory holding oversized MCP output inside the job workspace. */
export const MCP_OUTPUT_DIR_NAME = 'mcp-output';

/**
 * The step config carried on the dispatch payload. It is optional on the port contract so
 * older callers (and the in-memory adapter) keep compiling; absent means `{}`.
 */
function effectiveConfigOf(params: DispatchSkillJobParams): Record<string, unknown> {
  const raw = params.effectiveConfig;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const config: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value !== undefined) config[key] = value;
  }
  return config;
}

/**
 * Copy the public skill's `references/` directory beside a draft variant's SKILL.md.
 *
 * The directory-materialised path gets this for free through `cp(..., { recursive: true })`;
 * the variant path writes only SKILL.md, so it has to copy references explicitly.
 */
/** True when `target` is a strict descendant of `root` (never the root itself). */
function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

async function copySkillReferences(
  skillUri: string,
  skillDir: string,
  skillsRoot: string | undefined,
): Promise<void> {
  const source = resolveSkillSource(skillUri, skillsRoot);
  if (source === null) return;
  const realSource = await realpath(source).catch(() => null);
  if (realSource === null) return;
  // Follow symlinks once and verify the resolved source is still inside `skillsRoot` for a
  // `skill://` URI; a symlinked skill directory must not expose arbitrary host files.
  if (skillUri.startsWith('skill://')) {
    if (skillsRoot === undefined) return;
    const realRoot = await realpath(resolve(skillsRoot)).catch(() => null);
    if (realRoot === null || !isWithinRoot(realRoot, realSource)) return;
  }
  const references = resolve(realSource, 'references');
  if (!isWithinRoot(realSource, references)) return;
  const realReferences = await realpath(references).catch(() => null);
  if (realReferences === null || !isWithinRoot(realSource, realReferences)) return;
  const referencesInfo = await stat(realReferences).catch(() => null);
  if (referencesInfo === null || !referencesInfo.isDirectory()) return;
  // `dereference: false` copies any symlink inside references/ as a link instead of
  // following it out of the skill directory.
  await cp(realReferences, join(skillDir, 'references'), {
    recursive: true,
    dereference: false,
  }).catch(() => {});
}

/** Resolve a skill URI to a filesystem path, or null when it names no local source. */
function resolveSkillSource(skillUri: string, skillsRoot: string | undefined): string | null {
  if (skillUri.startsWith('file://')) return skillUri.slice('file://'.length);
  if (skillUri.startsWith('skill://')) {
    if (skillsRoot === undefined) return null;
    const raw = skillUri.slice('skill://'.length);
    if (raw === '') return null;
    const root = resolve(skillsRoot);
    const target = resolve(root, raw);
    // Reject path traversal / absolute skill ids: `skill://../outside` must never escape
    // the configured skills root.
    if (!isWithinRoot(root, target)) return null;
    return target;
  }
  if (skillUri.startsWith('/')) return skillUri;
  return null;
}

/**
 * Resolve `{{param:key}}` tokens in trusted workspace text (e.g. an upstream artifact summary)
 * against the job's frozen blackboard, expanding only explicitly referenced non-sensitive
 * parameters. A secret, missing or empty value keeps its literal token so no sensitive plaintext
 * is ever written into a workspace file.
 */
function interpolateNonSecretParams(text: string, blackboard: BlackboardSnapshot): string {
  if (!text.includes('{{')) return text;
  const normalized = normalizeBlackboard(blackboard);
  const secretKeys = secretParamKeys(normalized);
  return interpolate(text, {
    resolveParam: (key) => {
      if (secretKeys.has(key)) return undefined;
      if (!Object.prototype.hasOwnProperty.call(normalized.entries, key)) return undefined;
      const value = normalized.entries[key];
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      if (value === null || value === undefined) return undefined;
      return JSON.stringify(value);
    },
  }).text;
}

/**
 * Write `/workspace/input/index.json`, keyed by input slot.
 *
 * The workspace contract is `/workspace/input/upstream/<slot>/`, and a skill is told to
 * read its inputs there. Keying by artifact id wrote a directory nothing read, which is
 * why every downstream node used to fail with a missing input.
 */
async function writeIndex(
  params: DispatchSkillJobParams,
  inputDir: string,
  options: WorkspaceMaterializeOptions,
): Promise<void> {
  const index: Record<string, unknown> = {};
  for (const entry of params.upstream) {
    index[entry.slot] = {
      ...entry.artifact,
      // Issue #145: resolve non-sensitive `{{param:key}}` references in the upstream summary the
      // downstream harness reads from index.json (and inlines into its prompt), so a parameter
      // value reaches the executor instead of the literal placeholder. Secrets stay literal.
      summary: interpolateNonSecretParams(entry.artifact.summary, params.blackboardSnapshot),
      downloadUrl:
        options.resolveArtifactDownloadUrl === undefined
          ? ''
          : await options.resolveArtifactDownloadUrl(entry.artifact),
    };
  }
  await writeFile(join(inputDir, 'index.json'), JSON.stringify(index), 'utf8');
}

/**
 * Copy a skill into the job's skill dir. Supports `file:///abs/path`, an absolute path, and
 * `skill://<name>` resolved under `skillsRoot`. Returns false when nothing was found.
 */
async function materializeSkill(
  skillUri: string,
  skillDir: string,
  skillsRoot: string | undefined,
): Promise<boolean> {
  const source = resolveSkillSource(skillUri, skillsRoot);
  if (source === null) return false;

  const info = await stat(source).catch(() => null);
  if (info === null) return false;
  if (info.isDirectory()) {
    await cp(source, skillDir, { recursive: true });
    return true;
  }
  if (info.isFile()) {
    await cp(source, join(skillDir, 'SKILL.md'));
    return true;
  }
  return false;
}

/** The container prints exactly one JSON result line; anything before it is harness noise. */
export function parseContainerOutput(logs: string): SandboxContainerOutput {
  const lines = logs
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line) as SandboxContainerOutput;
      if (typeof parsed.ok === 'boolean') return parsed;
    } catch {
      // Not the result line; keep looking upwards.
    }
  }
  return { ok: false, error: 'container produced no result JSON' };
}

/**
 * The container's measured metrics as the callback's usage report.
 *
 * A missing or malformed block is reported as zeros rather than rejected: the bytes and the
 * manifest are what the run needs, and a metrics squabble would fail a step that succeeded.
 */
export function usageFrom(metrics: SandboxContainerOutput['metrics']): UsageReport {
  const count = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  const estimatedCostUsdMicros = count(metrics?.estimatedCostUsdMicros);
  const durationMs = count(metrics?.durationMs);
  return {
    promptTokens: count(metrics?.promptTokens),
    completionTokens: count(metrics?.completionTokens),
    sandboxSeconds: count(metrics?.sandboxSeconds),
    modelCalls: count(metrics?.modelCalls),
    // Kept apart from `sandboxSeconds`: a step that never got a container still took time,
    // and the card's elapsed readout is what a refreshed page is supposed to still show.
    ...(durationMs === 0 ? {} : { durationMs }),
    // Absent rather than zero when the container could not price the run: a printed
    // "$0.000" would claim a measurement that was never taken.
    ...(estimatedCostUsdMicros === 0 ? {} : { estimatedCostUsdMicros }),
  };
}

export function newJobId(params: DispatchSkillJobParams): string {
  const noise = Math.random().toString(36).slice(2, 8);
  return `${params.runId}-${params.nodeId}-${params.attempt}-${Date.now().toString(36)}-${noise}`
    .replace(/[^A-Za-z0-9_.-]/g, '-')
    .slice(0, 120);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

export function guessMimeType(relativePath: string): string {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.md')) return 'text/markdown';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.txt')) return 'text/plain';
  // Issue #176: a `.pdf` bundle must land with its real type so the storage stream can serve
  // it inline instead of forcing a download. `.zip` gets its true type too; it stays a forced
  // attachment because `application/zip` is not on the inline-safe whitelist.
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.zip')) return 'application/zip';
  return 'application/octet-stream';
}

/** Whether an artifact's extension marks it as text we decode, scrub and re-encode. */
function isTextArtifactPath(relativePath: string): boolean {
  const dot = relativePath.lastIndexOf('.');
  if (dot < 0) return false;
  return TEXT_ARTIFACT_EXTENSIONS.has(relativePath.slice(dot).toLowerCase());
}
