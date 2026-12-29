#!/usr/bin/env node
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { StreamableHttpTransport } from '@earendil-works/pi-mcp';
import { scrubPatterns, type SkillProcessSummary } from '@secondloop/core';
import {
  SkillHarness,
  diagnoseRunFailure,
  summarizeCollectedOutput,
  type HarnessRunResult,
} from './harness.js';
import { connectMcpServer, type McpServerConnection } from './mcp-tools.js';
import { createProxyStreamFn } from './proxy-stream.js';
import { createImageTool } from './image-tool.js';
import { createCheckControlTool, createControlPoller, type ControlPoller } from './control-poll.js';
import { createFileTools } from './file-tools.js';
import { createSkillScriptTool, killAllActiveScripts } from './skill-script-tool.js';
import { createAgentEventReporter, type AgentPhase } from './agent-event-reporter.js';
import {
  OutputManifestError,
  describeManifestContract,
  humanizeManifestError,
  manifestExample,
  type ValidatedOutput,
} from './output-manifest.js';
import { renderInputContext } from './workspace-input.js';

/**
 * Container entrypoint for the trusted outer harness.
 *
 * The harness runs the untrusted Skill, then validates `/workspace/output/manifest.json`
 * and prints only the collected inventory to stdout. The control plane reads that JSON
 * and uploads the files itself; nothing here holds storage or database credentials.
 */

const WORKSPACE_DIR = process.env.SECONDLOOP_WORKSPACE_DIR ?? '/workspace';
const SKILL_PROMPT = process.env.SECONDLOOP_SKILL_PROMPT ?? '';
const LLM_PROXY_URL = process.env.SECONDLOOP_LLM_PROXY_URL ?? '';
const LLM_PROXY_TOKEN = process.env.SECONDLOOP_LLM_PROXY_TOKEN ?? '';
const MODEL_REF = process.env.SECONDLOOP_MODEL_REF ?? '';
const IMAGE_MODEL_REF = process.env.SECONDLOOP_IMAGE_MODEL_REF ?? '';
const CONTROL_URL = process.env.SECONDLOOP_CONTROL_URL ?? '';
/**
 * Where the container posts its non-browser tool/phase events (Issue #23 WP5).
 *
 * Explicit override first; otherwise derived from the control URL so a deployment that
 * already wired `SECONDLOOP_CONTROL_URL` needs no new variable. Empty disables reporting.
 */
const AGENT_EVENT_URL =
  process.env.SECONDLOOP_AGENT_EVENT_URL ?? deriveAgentEventUrl(CONTROL_URL);

/** Derive the event endpoint from the control URL (`…/internal/control` → `…/internal/agent-event`). */
export function deriveAgentEventUrl(controlUrl: string): string {
  if (controlUrl === '') return '';
  return controlUrl.replace(/\/internal\/control(\?.*)?$/u, '/internal/agent-event');
}
const BROWSER_MCP_URL = process.env.SECONDLOOP_BROWSER_MCP_URL ?? '';
const BROWSER_MCP_TOKEN = process.env.SECONDLOOP_BROWSER_MCP_TOKEN ?? '';
/**
 * How long one browser MCP call may take.
 *
 * `request_human_login` holds its response for the whole in-place wait window (five minutes
 * by default), and an attended `operator_takeover` can hold a browser tool for the full
 * 30-minute zero-input window (reset on input). A 6-minute client timeout cut the takeover
 * off mid-wait and threw the step away, so the default sits above the takeover bound plus
 * margin; the sandbox injects the deployment's exact value via this env.
 */
/** Default covers the 30-minute takeover idle window plus 10 minutes of margin. */
export const DEFAULT_BROWSER_MCP_TIMEOUT_MS = 2_400_000;
const BROWSER_MCP_TIMEOUT_MS =
  Number(process.env.SECONDLOOP_BROWSER_MCP_TIMEOUT_MS ?? '') || DEFAULT_BROWSER_MCP_TIMEOUT_MS;

/**
 * Connect the constant four-meta-tool MCP gateway (`/api/mcp/gateway`, Issue #93) when the
 * sandbox injected its endpoint and job token. Returns undefined when either env is empty,
 * so browser-only runs and local-tool runs keep their existing behaviour.
 */
/**
 * How long one `/api/mcp/gateway` request may take (Issue #93 P2-3).
 *
 * The gateway itself enforces each mounted server's `timeoutSec` on the actual tool call;
 * a 30s transport default cut off runs whose server timeout is longer, or whose stdio pool
 * is still queuing. This bound only has to outlast the gateway's own wait, so the default
 * sits at five minutes and the sandbox can override it via the env var.
 */
export const DEFAULT_MCP_GATEWAY_TIMEOUT_MS = 5 * 60 * 1000;

export function resolveMcpGatewayTimeoutMs(env: NodeJS.ProcessEnv): number {
  const configured = Number(env.SECONDLOOP_MCP_GATEWAY_TIMEOUT_MS ?? '');
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_MCP_GATEWAY_TIMEOUT_MS;
}

export async function connectMcpGateway(
  env: NodeJS.ProcessEnv = process.env,
): Promise<McpServerConnection | undefined> {
  const url = env.SECONDLOOP_MCP_GATEWAY_URL ?? '';
  const token = env.SECONDLOOP_MCP_GATEWAY_TOKEN ?? '';
  if (url === '' || token === '') return undefined;
  const trimmed = url.replace(/\/+$/u, '');
  const gatewayUrl = trimmed.endsWith('/api/mcp/gateway')
    ? trimmed
    : `${trimmed}/api/mcp/gateway`;
  const transport = new StreamableHttpTransport({
    url: gatewayUrl,
    headers: { Authorization: `Bearer ${token}` },
  });
  return connectMcpServer('mcp', transport, {
    requestTimeoutMs: resolveMcpGatewayTimeoutMs(env),
  });
}

/**
 * The one correction turn after `/workspace/output/manifest.json` failed validation.
 *
 * Generated from {@link OUTPUT_MANIFEST_CONTRACT} rather than duplicated here: every key,
 * type and enum value the validator rejects is named in the prompt the model sees.
 */
export function buildOutputManifestRetryPrompt(rejection: string): string {
  return (
    `The output manifest was rejected: ${rejection}\n` +
    'Rewrite /workspace/output/manifest.json so it matches the required shape exactly.\n' +
    `${describeManifestContract()}\n` +
    'A valid example (keep the same keys and types, replace the sample values):\n' +
    `${manifestExample()}\n` +
    'Do not invent other key names or type values.'
  );
}

/** A POSIX absolute path on the host, excluding the container's own `/workspace` tree. */
const HOST_ABSOLUTE_PATH =
  /(?<![\w./:-])\/(?!workspace(?:[/\\\s"'`()[\]{}<>,;:=]|$))[A-Za-z0-9._-]+(?:\/[^\s"'`()[\]{}<>,;:=]*)*/gu;
/**
 * A `file:///` URL whose path is a host path (Node ESM stack traces use these), excluding
 * the container's `/workspace` tree. Handled separately because the generic path regex
 * deliberately ignores `/` after `:` or `/` (to leave `https://` URLs alone).
 */
const FILE_URL_HOST_PATH =
  /file:\/\/\/(?!workspace(?:[/\\\s"'`()[\]{}<>,;:=]|$))[^\s"'`()[\]{}<>,;:=]+/gu;
/**
 * A Windows host path: a drive path (`C:\…`, `C:/…`), an extended-length path (`\\?\…`) or a
 * UNC share (`\\server\share\…`). Without this a Windows failure payload printed the raw
 * `C:\Users\…\workdirs\…` path straight to the operator.
 */
const WINDOWS_HOST_PATH =
  /(?:(?<![\w])[A-Za-z]:[\\/]|(?:\\\\\?[\\/]|\/\/\?\/)[A-Za-z]:[\\/]|\\\\[^\\/\s"'`()[\]{}<>,;:=]+[\\/])[^\s"'`()[\]{}<>,;:=]*/gu;
/**
 * An extended-length path (`\\?\C:\...` or `//?/C:/...`). Its prefix is unambiguous, so the
 * trailing class may include `:` and therefore swallows a `:line:column` suffix instead of
 * leaving it behind as a host-path fragment.
 */
const WINDOWS_EXTENDED_HOST_PATH =
  /(?:\\\\\?[\\/]|\/\/\?\/)[A-Za-z]:[\\/][^\s"'`()[\]{}<>,;=]*/gu;
/**
 * A quoted Windows path, which may contain spaces; the whole quoted span is replaced so the
 * portion after the first space does not leak.
 */
const WINDOWS_QUOTED_HOST_PATH =
  /(["'])(?:(?<![\w])[A-Za-z]:[\\/]|(?:\\\\\?[\\/]|\/\/\?\/)[A-Za-z]:[\\/]|\\\\[^\\/\s"'`()[\]{}<>,;:=]+[\\/])[^"']*\1/gu;
/**
 * An unquoted Windows path that contains a space inside a directory segment
 * (`Alice Smith\`), matched to the end of the line so the tail after the space is scrubbed.
 * Requires a separator after the space so ordinary prose following a space-free path
 * (`file.txt please`) is left intact.
 */
const WINDOWS_SPACED_HOST_PATH =
  /(?:(?<![\w])[A-Za-z]:[\\/]|(?:\\\\\?[\\/]|\/\/\?\/)[A-Za-z]:[\\/]|\\\\[^\\/\s"'`()[\]{}<>,;:=]+[\\/])[^\r\n"']*[ \t][^\r\n"'\\/]*[\\/][^\r\n"']*$/gu;
export const HOST_PATH_PLACEHOLDER = '<本机路径>';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Map the real workspace directory to the container's `/workspace` and scrub any other
 * host absolute path (e.g. `/Volumes/...`, `/tmp/...`, `C:\Users\...`, `file:///…` URLs) to
 * `<本机路径>`. On Windows the workspace match, and both slash directions, are
 * case-insensitive.
 */
export function scrubHostPaths(
  text: string,
  workspaceDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (text === '') return text;
  const isWindows = platform === 'win32';
  let out = text;
  if (workspaceDir !== undefined && workspaceDir !== '' && workspaceDir !== '/workspace') {
    const normalized = workspaceDir.replace(/[\\/]+$/u, '');
    if (normalized !== '' && normalized !== '/workspace') {
      // Accept either separator so `C:\ws\out` and `C:/ws/out` both map, and match the
      // workspace path even when a Windows user typed a different drive-letter case.
      const parts = normalized.split(/[\\/]+/u).filter((segment) => segment !== '');
      const sepAware =
        (normalized.startsWith('/') ? '/' : '') +
        parts.map((segment) => escapeRegExp(segment)).join('[\\\\/]+');
      try {
        out = out.replace(new RegExp(sepAware, isWindows ? 'giu' : 'gu'), '/workspace');
      } catch {
        out = out.split(normalized).join('/workspace');
      }
    }
  }
  // A Windows workspace replacement leaves the remainder in host spelling
  // (`/workspace\output\manifest.json`); normalise that tail to POSIX separators.
  out = out.replace(
    /(\/workspace)((?:\\[^\s"'`()[\]{}<>,;:=]+)+)/gu,
    (_match, base: string, tail: string) => base + tail.replace(/\\/gu, '/'),
  );
  out = out.replace(FILE_URL_HOST_PATH, `file:///${HOST_PATH_PLACEHOLDER}`);
  out = out.replace(WINDOWS_QUOTED_HOST_PATH, (_match, quote: string) => `${quote}${HOST_PATH_PLACEHOLDER}${quote}`);
  out = out.replace(WINDOWS_SPACED_HOST_PATH, HOST_PATH_PLACEHOLDER);
  out = out.replace(WINDOWS_EXTENDED_HOST_PATH, HOST_PATH_PLACEHOLDER);
  out = out.replace(WINDOWS_HOST_PATH, HOST_PATH_PLACEHOLDER);
  return out.replace(HOST_ABSOLUTE_PATH, HOST_PATH_PLACEHOLDER);
}

function scrubFailureText(text: string, workspaceDir: string): string {
  return scrubHostPaths(scrubPatterns(text), workspaceDir);
}

/**
 * True when a line read from stdin is the local `{"type":"abort"}` control message.
 *
 * Parsing JSON means the shell/line noise or an unrelated line can never abort a run; an
 * empty or malformed line simply returns false.
 */
export function isAbortControlLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed === '') return false;
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown };
    return typeof parsed === 'object' && parsed !== null && parsed.type === 'abort';
  } catch {
    return false;
  }
}

/** A ref'd timeout used only to bound shutdown steps; `process.exit()` clears it anyway. */
function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

/**
 * Listen for a local stdin `{"type":"abort"}` line and invoke `onAbort` once.
 *
 * This is opt-in via `SECONDLOOP_STDIN_CONTROL=1`; without it the process never reads stdin.
 * A closed stdin, an EOF, or any non-abort line is ignored — it must not throw or keep the
 * container alive. The listener is `unref`'d so a normal successful run still exits on its
 * own even while stdin remains open.
 */
function attachStdinAbort(onAbort: () => void): void {
  const stdin = process.stdin;
  if (stdin === undefined || stdin.isTTY === true) return;
  let buffer = '';
  const onData = (chunk: string): void => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (isAbortControlLine(line)) {
        stdin.removeListener('data', onData);
        try {
          stdin.pause();
        } catch {
          // Ignore an already-closed stream.
        }
        onAbort();
        return;
      }
    }
  };
  stdin.setEncoding('utf8');
  stdin.on('data', onData);
  stdin.on('error', () => undefined);
  stdin.on('end', () => undefined);
  stdin.unref?.();
}

/**
 * A failed run's main sentence plus the diagnostic detail demoted out of it.
 *
 * `rawReason` is the original English validator/runtime message; `toolErrors` are tool
 * failures from the run (or its retry turn) that must stay out of the main sentence.
 */
export class RunFailureError extends Error {
  readonly rawReason: string;
  readonly toolErrors: readonly string[];
  /** This round's tool error only; `details` keeps earlier rounds' history. */
  readonly causeToolError: string | undefined;

  constructor(
    message: string,
    options: {
      rawReason: string;
      toolErrors?: readonly string[];
      causeToolError?: string;
    },
  ) {
    super(message);
    this.name = 'RunFailureError';
    this.rawReason = options.rawReason;
    this.toolErrors = options.toolErrors ?? [];
    this.causeToolError = options.causeToolError;
  }
}

function manifestRunFailure(
  rawReason: string,
  toolErrors: readonly string[],
  workspaceDir: string,
  causeToolError: string | undefined,
): RunFailureError {
  return new RunFailureError(scrubHostPaths(humanizeManifestError(rawReason), workspaceDir), {
    rawReason: scrubHostPaths(rawReason, workspaceDir),
    toolErrors: toolErrors.map((item) => scrubHostPaths(item, workspaceDir)),
    ...(causeToolError === undefined || causeToolError === ''
      ? {}
      : { causeToolError: scrubHostPaths(causeToolError, workspaceDir) }),
  });
}

/**
 * Validate the collected output, retrying once with the contract-derived correction prompt
 * when the manifest is rejected. Exported so the retry-round diagnosis boundary is testable.
 */
export async function collectOutputWithManifestRetry(
  harness: Pick<SkillHarness, 'workspaceDir' | 'collectOutput' | 'run'>,
  initialRun: HarnessRunResult,
  initialDiagnosis: ReturnType<typeof diagnoseRunFailure>,
): Promise<ValidatedOutput> {
  try {
    return await harness.collectOutput();
  } catch (error) {
    if (!(error instanceof OutputManifestError)) throw error;
    // Do not waste another turn when a tool already failed and no manifest exists: still
    // report the manifest-read failure as the main sentence and demote the tool error.
    if (
      initialDiagnosis.toolError !== undefined &&
      error.message.includes('cannot read output manifest')
    ) {
      throw manifestRunFailure(
        error.message,
        [initialDiagnosis.toolError],
        harness.workspaceDir,
        initialDiagnosis.toolError,
      );
    }
    const retryStartIndex = initialRun.messages.length;
    const retryRun = await harness.run(
      buildOutputManifestRetryPrompt(scrubHostPaths(error.message, harness.workspaceDir)),
    );
    const retryDiagnosis = diagnoseRunFailure(retryRun.messages, retryStartIndex);
    if (retryDiagnosis.streamError !== undefined) {
      throw new Error(`LLM stream failed: ${retryDiagnosis.streamError}`);
    }
    try {
      return await harness.collectOutput();
    } catch (finalError: unknown) {
      const rawReason = finalError instanceof Error ? finalError.message : String(finalError);
      // `details` keeps both rounds' tool errors, but `cause` names only this retry round's
      // tool error: a recovered first-round failure must not be presented as the final cause.
      const toolErrors = [retryDiagnosis.toolError, initialDiagnosis.toolError].filter(
        (item): item is string => item !== undefined && item !== '',
      );
      throw manifestRunFailure(
        rawReason,
        toolErrors,
        harness.workspaceDir,
        retryDiagnosis.toolError,
      );
    }
  }
}

async function main(): Promise<void> {
  // The non-browser tool/phase reporter (Issue #23 WP5). Fire-and-forget; when there is no
  // endpoint it is absent and the harness reports nothing.
  const agentEventReporter =
    AGENT_EVENT_URL === ''
      ? undefined
      : createAgentEventReporter({ eventUrl: AGENT_EVENT_URL, token: LLM_PROXY_TOKEN });

  // The proxy stream fn is the only network egress; it carries a job-scoped token and
  // never a provider API key.
  const streamFn = createProxyStreamFn({
    proxyUrl: LLM_PROXY_URL,
    token: LLM_PROXY_TOKEN,
    modelRef: MODEL_REF,
    ...(agentEventReporter === undefined
      ? {}
      : { onPhase: (phase: AgentPhase) => agentEventReporter.reportPhase(phase) }),
  });

  // The two tools every Skill may reach, each gated by its own `allowedTools` entry. They
  // are built here rather than in the harness because only the container knows the proxy
  // URL and its job token.
  // Every Skill needs to read its inputs and write its deliverable. Without these two the
  // model has no way to produce `/workspace/output/manifest.json` at all, so the harness
  // fails every run with "cannot read output manifest" no matter what the Skill says.
  const extraTools: AgentTool[] = createFileTools({
    workspaceDir: WORKSPACE_DIR,
    outputDir: join(WORKSPACE_DIR, 'output'),
  });
  // The single controlled entry point for companion skill scripts (Issue #42). It is always
  // registered here; the harness filters it by `allowedTools` and auto-grants it when the
  // skill variant actually carries a non-empty `scripts/` directory.
  extraTools.push(
    createSkillScriptTool({
      scriptsDir: join(WORKSPACE_DIR, 'skill', 'scripts'),
      workdir: WORKSPACE_DIR,
    }),
  );
  // The step-internal control channel. One poller is shared by the harness's tool-boundary
  // poll and the model-callable `check_control` tool, so a pause/stop is never drained twice.
  const controlPoller: ControlPoller | undefined =
    CONTROL_URL === '' ? undefined : createControlPoller({ controlUrl: CONTROL_URL, token: LLM_PROXY_TOKEN });
  if (IMAGE_MODEL_REF !== '') {
    extraTools.push(
      createImageTool({
        proxyUrl: LLM_PROXY_URL,
        token: LLM_PROXY_TOKEN,
        modelRef: IMAGE_MODEL_REF,
        workspaceDir: WORKSPACE_DIR,
        outputDir: join(WORKSPACE_DIR, 'output'),
        // Issue #33: resolve `referenceAssetNames` against the prefetched shared assets so a
        // generation can reference an uploaded brand logo / style board instead of guessing.
        sharedDir: join(WORKSPACE_DIR, 'input', 'shared'),
      }),
    );
  }
  if (controlPoller !== undefined) {
    extraTools.push(createCheckControlTool(controlPoller));
  }

  // Connect the zero-key Browser MCP gateway when the control plane injected its endpoint
  // and job token. The Skill never learns a Cookie or a CDP URL; it only gets these six
  // semantic tools, filtered further by its SKILL.md `allowedTools` inside the harness.
  const mcpConnections: McpServerConnection[] = [];
  let harness!: SkillHarness;
  try {
    if (BROWSER_MCP_URL !== '' && BROWSER_MCP_TOKEN !== '') {
      const transport = new StreamableHttpTransport({
        url: BROWSER_MCP_URL,
        headers: { Authorization: `Bearer ${BROWSER_MCP_TOKEN}` },
      });
      mcpConnections.push(
        await connectMcpServer('browser', transport, { requestTimeoutMs: BROWSER_MCP_TIMEOUT_MS }),
      );
    }
    const mcpGateway = await connectMcpGateway();
    if (mcpGateway !== undefined) mcpConnections.push(mcpGateway);
    harness = await SkillHarness.create({
      workspaceDir: WORKSPACE_DIR,
      streamFn,
      ...(extraTools.length === 0 ? {} : { extraTools }),
      ...(mcpConnections.length === 0 ? {} : { mcpConnections }),
      ...(controlPoller === undefined ? {} : { control: controlPoller }),
      ...(agentEventReporter === undefined ? {} : { agentEvents: agentEventReporter }),
    });
  } catch (error) {
    // Nothing owns the MCP transports yet, so close them here rather than leak the HTTP/SSE
    // long-connections that would otherwise keep the container process alive.
    await Promise.allSettled(mcpConnections.map((connection) => connection.client.close()));
    throw error;
  }

  // A graceful stop (SIGTERM from `abortJob`, or SIGINT) still reports what the run spent:
  // `buildFailurePayload` carries the harness's `measureMetrics()`, so a container that is
  // stopped mid-step leaves its token usage and duration on the result line instead of
  // vanishing. One-shot: the normal success/failure path sets `emitted` first, so a signal
  // arriving after a result has been printed cannot append a second line.
  let emitted = false;
  const emitOnce = (payload: unknown): void => {
    if (emitted) return;
    emitted = true;
    process.stdout.write(JSON.stringify(payload));
  };
  // A graceful stop (SIGTERM from `abortJob`, SIGINT, or a local stdin abort) first kills and
  // awaits every in-flight `run_skill_script` process tree, then prints the metrics JSON and
  // exits. Without the await, `process.exit()` would orphan script grandchildren (notably on
  // Windows, where the tree is not a POSIX process group).
  let stopping = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    await Promise.race([killAllActiveScripts(), delay(10_000)]).catch(() => undefined);
    emitOnce(
      buildFailurePayload(
        new Error(`terminated by ${reason}`),
        harness,
        harness.processSummarySnapshot(),
      ),
    );
    process.exitCode = 1;
    // Best-effort: drain queued agent events, but never let a dead transport keep the
    // process — and therefore its concurrency slot and memory — alive.
    const closed =
      agentEventReporter === undefined
        ? Promise.resolve()
        : agentEventReporter.close().catch(() => undefined);
    await Promise.race([closed, delay(250)]).catch(() => undefined);
    process.exit();
  };
  const onStopSignal = (signal: NodeJS.Signals): void => {
    void shutdown(signal);
  };
  process.once('SIGTERM', onStopSignal);
  process.once('SIGINT', onStopSignal);
  // Local stdin abort channel: only ever acts on a real `{"type":"abort"}` line and is a
  // no-op (and non-blocking) for a TTY, EOF, closed stdin or any other line.
  attachStdinAbort(() => onStopSignal('SIGTERM'));

  let scratch: string | undefined;
  try {
    scratch = await mkdtemp(join(tmpdir(), 'secondloop-skill-'));
    // P1-2: tell the model the real upstream slots/paths up front (and inline a short text/URL
    // input) so it never guesses `input/config.json`/`input/data.json` and stalls on blind reads.
    const inputContext = await renderInputContext(harness.input, {
      inputDir: join(WORKSPACE_DIR, 'input'),
    }).catch(() => '');
    const run = await harness.run(
      inputContext === '' ? SKILL_PROMPT : `${inputContext}\n\n${SKILL_PROMPT}`,
    );
    const initialDiagnosis = diagnoseRunFailure(run.messages);
    if (initialDiagnosis.streamError !== undefined) {
      throw new Error(`LLM stream failed: ${initialDiagnosis.streamError}`);
    }
    // A Skill that writes a manifest in its own invented shape is a recurring failure mode;
    // the model simply guesses key names it was never given. Feeding the validator's own
    // message back as one more turn lets it correct itself against the real contract
    // instead of the run dying on a schema the Skill never saw.
    const validated = await collectOutputWithManifestRetry(harness, run, initialDiagnosis);
    const summary = summarizeCollectedOutput(validated);
    const processSummary = await harness.buildProcessSummary();

    emitOnce({
      ok: true,
      outputText: run.outputText,
      manifest: summary.manifest,
      artifacts: summary.inventory,
      // The harness already measured these for the manifest; carrying them on the result
      // line is what lets the control plane show a real duration and token count on the
      // card. Without it every sandbox step reported zero, which reads as "the model did
      // nothing" on a node that just spent a minute inside a container.
      metrics: summary.manifest.metrics,
      // Container-level compact, desensitised step-level summary (Issue #42).
      processSummary,
    });
  } catch (error) {
    // Failure self-evidence: the run failed, but what it already spent is still a fact the operator
    // needs. `collectOutput()` cannot be used (there is no valid manifest), so the harness's
    // own metric collector and transcript diagnosis are written onto the error line here.
    // The process summary rides the failure result too (Issue #42): a failed run's steps are
    // the evidence evolution needs.
    const processSummary = await harness
      .buildProcessSummary()
      .catch(() => harness.processSummarySnapshot());
    emitOnce(buildFailurePayload(error, harness, processSummary));
    process.exitCode = 1;
  } finally {
    // Flush any events still queued before the process exits. This is the failure-path
    // guarantee: a run that failed after doing work still leaves its tool actions on the
    // stream. `close()` is silent on transport failure, so it cannot change the outcome.
    await agentEventReporter?.close().catch(() => undefined);
    // Release the MCP transports (HTTP/SSE) before exiting: a leaked connection keeps the
    // container process alive and its children unreaped.
    await harness.close().catch(() => undefined);
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * The JSON line a failed run prints, carrying the usage it consumed.
 *
 * Exported for the error-path test. The control plane's `parseContainerOutput` reads
 * `{ ok, error, metrics }`; `diagnosis` is additive and explains the failure from the
 * transcript (`streamError` / `toolError` / `assistantText`).
 */
export function buildFailurePayload(
  error: unknown,
  harness: SkillHarness,
  processSummary?: SkillProcessSummary,
): {
  ok: false;
  error: string;
  cause?: string;
  details?: string;
  metrics: ReturnType<SkillHarness['measureMetrics']>;
  diagnosis?: ReturnType<typeof diagnoseRunFailure>;
  processSummary?: SkillProcessSummary;
} {
  const workspaceDir = harness.workspaceDir;
  const failure = error instanceof RunFailureError ? error : undefined;
  const rawReason = failure?.rawReason ?? (error instanceof Error ? error.message : String(error));
  const mainMessage =
    failure?.message ??
    (error instanceof OutputManifestError ? humanizeManifestError(rawReason) : rawReason);
  const toolErrors = (failure?.toolErrors ?? []).filter((item) => item !== '');
  const cause = failure?.causeToolError;
  const details = [rawReason, ...toolErrors].filter((line) => line !== '').join('\n');
  // Diagnose only the latest turn, so a retry-round payload never mistakes a recovered
  // earlier tool error for this turn's cause. The full transcript's raw error stays in
  // `details` below.
  const diagnosis = diagnoseRunFailure(harness.agent.state.messages, harness.lastTurnStartIndex);
  const clean = Object.fromEntries(
    Object.entries(diagnosis).filter(([, value]) => value !== undefined),
  );
  // Issue #33: scrub credential-shaped strings from the failure self-report before it prints
  // (the control plane also scrubs known secret values on the callback). Pattern-based only:
  // the container never holds the known-secret registry. Host paths are mapped to the
  // container's `/workspace` or `<本机路径>` before printing (Issue #68 WP2).
  return {
    ok: false,
    error: scrubFailureText(mainMessage, workspaceDir),
    ...(cause === undefined ? {} : { cause: scrubFailureText(cause, workspaceDir) }),
    ...(details === '' ? {} : { details: scrubFailureText(details, workspaceDir) }),
    metrics: harness.measureMetrics(),
    ...(Object.keys(clean).length === 0
      ? {}
      : {
          diagnosis: scrubDiagnosis(
            clean,
            workspaceDir,
          ) as ReturnType<typeof diagnoseRunFailure>,
        }),
    ...(processSummary === undefined
      ? {}
      : { processSummary: scrubPathsDeep(processSummary, workspaceDir) }),
  };
}

/** Scrub every string field of a transcript diagnosis before it is printed. */
function scrubDiagnosis(
  diagnosis: Partial<ReturnType<typeof diagnoseRunFailure>>,
  workspaceDir: string,
): Partial<ReturnType<typeof diagnoseRunFailure>> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(diagnosis)) {
    out[key] = typeof value === 'string' ? scrubFailureText(value, workspaceDir) : value;
  }
  return out as Partial<ReturnType<typeof diagnoseRunFailure>>;
}

/** Recursively map host paths in a frozen payload (e.g. process summary strings). */
function scrubPathsDeep<T>(value: T, workspaceDir: string): T {
  if (typeof value === 'string') return scrubHostPaths(value, workspaceDir) as T;
  if (Array.isArray(value)) {
    return value.map((item) => scrubPathsDeep(item, workspaceDir)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      out[key] = scrubPathsDeep(nested, workspaceDir);
    }
    return out as T;
  }
  return value;
}

/** Canonicalise a path with `realpath`, falling back to `resolve` when it does not exist. */
async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Whether this module was launched as the process entrypoint.
 *
 * `import.meta.url` and `process.argv[1]` can disagree when the entry is reached through a
 * symlink (macOS `/tmp` → `/private/tmp`) or a differently-cased Windows drive. Comparing
 * the raw strings made the guard return false, so the harness silently exited 0 without
 * running. Both sides are canonicalised with `realpath` (or `resolve` if that fails) and
 * compared case-insensitively on Windows.
 */
export async function isEntrypoint(
  metaUrl: string,
  argvPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (argvPath === undefined) return false;
  let entryPath: string;
  try {
    entryPath = fileURLToPath(metaUrl);
  } catch {
    return false;
  }
  const [entry, argv] = await Promise.all([canonicalPath(entryPath), canonicalPath(argvPath)]);
  return platform === 'win32' ? entry.toLowerCase() === argv.toLowerCase() : entry === argv;
}

// Only run when executed as the container entrypoint. Guarding this lets the error-path
// helper above be imported by the test suite without spawning a real job. Extra CLI arguments
// (for example the host `ProcessRegistry` identity marker `--<nonce>=<nonce>`) are
// intentionally ignored: main only looks at `process.argv[1]` for entrypoint detection.
if (process.argv[1] !== undefined) {
  void (async () => {
    if (!(await isEntrypoint(import.meta.url, process.argv[1]))) return;
    void main().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      // Startup/fatal errors must not leak host absolute paths either.
      process.stdout.write(JSON.stringify({ ok: false, error: scrubFailureText(message, WORKSPACE_DIR) }));
      process.exitCode = 1;
    });
  })();
}
