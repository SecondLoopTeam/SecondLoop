import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { Agent } from '@earendil-works/pi-agent-core';
import type { AgentMessage, AgentTool, StreamFn } from '@earendil-works/pi-agent-core';
import type { McpOutputSaver } from '@earendil-works/pi-mcp';
import { SKILL_EVOLVE_TOOL_NAME, interpolate, normalizeBlackboard, scrubPatterns, secretParamKeys } from '@secondloop/core';
import type {
  ArtifactType,
  BlackboardSnapshot,
  OutputManifest,
  SkillProcessSummary,
  SkillProcessSummaryStep,
  StallReport,
} from '@secondloop/core';
import type { AgentEventReporter } from './agent-event-reporter.js';
import {
  OUTPUT_MANIFEST_FILE_NAME,
  collectOutput,
  type CollectableArtifact,
  type ValidatedOutput,
} from './output-manifest.js';
import {
  loadSkillManifest,
  renderSystemMessage,
  type SkillManifest,
} from './skill-manifest.js';
import {
  isSkillForbiddenToolName,
  toAgentTools,
  type McpServerConnection,
} from './mcp-tools.js';
import { foldOldToolOutputs } from './context-fold.js';
import {
  DEFAULT_PREFETCH_THRESHOLD_BYTES,
  prepareWorkspaceInput,
  type WorkspaceInputReport,
} from './workspace-input.js';
import type { ControlPoller } from './control-poll.js';
import {
  isMcpCallToolName,
  ProgressTracker,
  resolveProgressLimits,
  type ProgressLimits,
  type StepObservation,
} from './step-progress.js';

/**
 * The trusted outer harness that wraps one untrusted Skill process.
 *
 * Week 1 wires four things together: the SKILL.md system message, the `/workspace/input`
 * contract, the MCP tools the Skill is allowed to use, and `/workspace/output/manifest.json`
 * validation. It holds no sandbox control and no callback signing — those arrive with the
 * control-plane adapters.
 *
 * Issue #23 WP2 adds a *result-state* no-progress guard over every tool (not just the
 * browser) plus the `stalled` soft-pause: when the guard trips, the harness reports the stall
 * on the step-internal control channel and blocks for a human decision instead of killing the
 * step outright.
 */

export const SKILL_DIR_NAME = 'skill';
export const INPUT_DIR_NAME = 'input';
export const OUTPUT_DIR_NAME = 'output';
/** Directory where oversized MCP text results are saved for the model to read back. */
export const MCP_OUTPUT_DIR_NAME = 'mcp-output';

export interface CreateHarnessOptions {
  /** Directory holding `SKILL.md`. Defaults to `<workspaceDir>/skill`. */
  skillDir?: string;
  /** Root that contains `input/` and `output/`. */
  workspaceDir: string;
  /**
   * Stream function handed to `pi-agent-core`. Week 1 has no LLM proxy, so the caller
   * supplies it; tests pass a fake that returns a fixed assistant message.
   */
  streamFn: StreamFn;
  prefetchThresholdBytes?: number;
  /**
   * Connected MCP servers. Their tools are filtered by `SKILL.md`'s `allowedTools`, so a
   * tool the Skill did not grant is absent from the agent rather than merely unmentioned.
   */
  mcpConnections?: readonly McpServerConnection[];
  /**
   * Tools the container provides itself (the image tool, the steering channel). They are
   * filtered by `allowedTools` exactly like MCP tools, so a Skill that did not ask for
   * `generate_image` cannot call it.
   */
  extraTools?: readonly AgentTool[];
  /**
   * Where oversized MCP text results are written. Defaults to `<workspaceDir>/mcp-output/`
   * so the model can read the full output back with `read_file` instead of losing the
   * middle of a long snapshot to the 20KiB inline limit.
   */
  saveOutput?: McpOutputSaver;
  /**
   * The step-internal control channel (Issue #23 WP2). When present, the harness polls it at
   * every tool boundary (pause/resume/stop/steer/hint) and, when the no-progress guard
   * trips, reports the stall and blocks for a decision. When absent (unit tests, a bare
   * harness), a trip falls back to a hard local stop.
   */
  control?: ControlPoller;
  /** Override the progress thresholds (defaults come from env; product-owner values). */
  progressLimits?: ProgressLimits;
  /** How long to wait between control polls while blocked on a decision. */
  controlPollIntervalMs?: number;
  /** Injectable sleep, for tests that must not wait real time. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * The non-browser tool/phase event reporter (Issue #23 WP5). Optional: a bare harness or a
   * unit test passes none, and the tool hooks then report nothing.
   */
  agentEvents?: AgentEventReporter;
}

export interface HarnessRunResult {
  /** Concatenated text of the final assistant message. */
  outputText: string;
  messages: AgentMessage[];
}

/** Live loop guard shared between the harness and its tool hooks. */
interface LoopGuard {
  /** Every tool call attempted, for telemetry only; it never blocks by count. */
  toolCalls: number;
  /** The anti-idle guard tripped and the run should end with `stallReason`. */
  stalled: boolean;
  /** The message the anti-idle guard stopped with. */
  stallReason?: string;
  /** This step's Skill declares the controlled browser tools (same test the executor uses). */
  browserStep: boolean;
  /** Consecutive non-browser calls so far, reset the moment a browser tool is called. */
  leadingNonBrowserBeforeBrowser: number;
  /** A browser tool has completed successfully — the browser is working, no nudge needed. */
  browserNavSucceeded: boolean;
  /** The one-shot browser-first correction was already sent. */
  browserFirstCorrectionSent: boolean;
  /** Injects a steering message; wired to `agent.steer` once the agent exists. */
  requestBrowserFirstSteer?: (instruction: string) => void;
  /** Bounded tail of the most recent tool actions, for a stall report. */
  recentActions: string[];
  /** The last URL a browser tool reported, for a stall report. */
  currentUrl?: string;
}

/**
 * How many leading non-browser tool calls mean "the model is not using the browser".
 *
 * This is the K in the browser-first correction: after this many calls with no browser tool
 * in between, a single strong Chinese steer is injected so the step stops spinning on local
 * file tools and opens the target page.
 */
const BROWSER_FIRST_CORRECTION_K = 3;

/** How many recent actions a stall report carries to the operator. */
const STALL_RECENT_ACTIONS = 8;

/** A stable, short digest for a fingerprint string. */
function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 20);
}

/**
 * Whether a tool call is one of the controlled browser tools.
 *
 * Since Issue #23 WP0 the single `browser` MCP server registers its tools under their bare
 * names (`browser_goto`, `request_human_login`), while a direct extra tool keeps the bare
 * name too; older/other deployments may still use the qualified `mcp__browser__<tool>` form.
 * Both spellings — and the two `request_*` tools that carry no `browser_` prefix — must count,
 * so the anti-idle and browser-first guards work on the path production actually takes.
 */
function isBrowserToolName(name: string): boolean {
  return (
    name.startsWith('browser_') ||
    name.startsWith('mcp__browser__') ||
    name === 'request_human_login' ||
    name === 'request_sensitive_action'
  );
}

/** The bare tool name without the `mcp__<server>__` qualification. */
function bareToolName(name: string): string {
  return name.startsWith('mcp__') ? name.slice(name.lastIndexOf('__') + 2) : name;
}

/**
 * True when a Skill's declared tools include any controlled browser tool.
 *
 * This mirrors `@secondloop/core`'s `skillDeclaresBrowserTools`. The harness bundle inlines
 * core and marks only the pi-* packages external (apps/sandbox-image/package.json), so a
 * bare `@secondloop/core` import must never be left external: nothing else is installed in
 * the sandbox image. The local copy is kept to avoid loading core's module graph on this hot
 * path; type-only imports are still fine because they erase at build time.
 */
function declaresBrowserTools(allowedTools: readonly string[]): boolean {
  return allowedTools.some((tool) => isBrowserToolName(tool) || tool.startsWith('mcp__browser'));
}

/** The concatenated text blocks of a tool result. */
function resultTextOf(result: unknown): string {
  const content = (result as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      parts.push(String((block as { text?: unknown }).text ?? ''));
    }
  }
  return parts.join('\n');
}

/**
 * Whether a browser tool result is a human-interaction hand-back (Issue #25 P1#2).
 *
 * A `browser_login` wall that a person resolved, or an operator takeover that ended, comes
 * back as `status: 'resumed'` / `'operator_takeover_resumed'` rather than a real page result.
 * The wall-clock time the human spent waiting is not a stall, so the caller resets the window
 * around this result.
 */
function isHumanResumeResult(result: unknown): boolean {
  const text = resultTextOf(result).trim();
  if (text === '') return false;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object') {
      const status = (parsed as { status?: unknown }).status;
      return status === 'resumed' || status === 'operator_takeover_resumed';
    }
  } catch {
    // Not JSON: not a structured resume result.
  }
  return false;
}

/**
 * A stable digest of a list's cards, keyed on what changes as the list grows: each card's
 * title, href and metric values (Issue #30 §1.4-6). Without this a snapshot whose structured
 * `cards[]` grew while the element/text summary stayed put looked like a no-progress stall.
 */
function cardsFingerprint(cards: unknown): string {
  if (!Array.isArray(cards)) return '';
  return cards
    .map((entry) => {
      if (entry === null || typeof entry !== 'object') return String(entry ?? '');
      const card = entry as Record<string, unknown>;
      const metrics = Array.isArray(card['metrics'])
        ? card['metrics']
            .map((metric) => {
              if (metric === null || typeof metric !== 'object') return String(metric ?? '');
              const record = metric as Record<string, unknown>;
              return `${String(record['label'] ?? '')}:${String(record['value'] ?? '')}`;
            })
            .join(',')
        : '';
      return `${String(card['title'] ?? '')}|${String(card['href'] ?? '')}|${metrics}`;
    })
    .join('\n');
}

/** Parse a `browser_extract` `content` JSON string into a card list when it is an array. */
function extractCardsFingerprint(content: unknown): string {
  if (typeof content !== 'string') return '';
  const trimmed = content.trim();
  if (!trimmed.startsWith('[')) return '';
  try {
    return cardsFingerprint(JSON.parse(trimmed));
  } catch {
    return '';
  }
}

/** Collapse obvious wall-clock churn so a ticking page is not read as new content. */
function normalizeDynamicText(value: string): string {
  return value
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gu, '<timestamp>')
    .replace(/\b\d{1,2}:\d{2}:\d{2}\b/gu, '<clock>')
    .replace(/\b\d{1,2}:\d{2}\b/gu, '<clock>')
    // Chinese units are \W, so a trailing \b after them never matches; keep the English
    // unit branch boundary-delimited and the Chinese one unanchored on the right.
    .replace(/\b\d+\s*(?:秒|分钟|小时|天)/gu, '<duration>')
    .replace(/\b\d+\s*(?:s|secs?|seconds?|mins?|minutes?|hours?|hrs?|days?)\b/giu, '<duration>');
}

/**
 * The progress fingerprint of one browser tool result.
 *
 * Deliberately keyed on what the operator would call "the page changed": the final URL for a
 * goto, the visible text + interactive refs + cards for a snapshot, the extracted content
 * (and cards) for an extract, and the real scroll position/size (plus the provider's
 * `contentChanged` and visible summary) for a scroll. A scroll that keeps moving — or an
 * infinite list that keeps growing — changes these, so a legitimate 20/50-item scroll never
 * looks like a stall.
 */
function browserResultFingerprint(bareName: string, text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object') return undefined;
  const r = parsed as Record<string, unknown>;
  switch (bareName) {
    case 'browser_goto':
      return digest(JSON.stringify({ url: r.url, title: r.title }));
    case 'browser_wait':
      // `waitedMs` is wall-clock jitter, never progress: keep it out of the fingerprint so a
      // page that is only waiting still accumulates the no-progress guard.
      return digest(JSON.stringify({ url: r.url, title: r.title, ok: r.ok }));
    case 'browser_snapshot': {
      const elements = Array.isArray(r.elements) ? r.elements : [];
      // `ref` is a per-snapshot generation token: the same page hands out different refs.
      // Key the element signature by stable position/role/name instead.
      const elementSig = elements
        .map((entry, index) => {
          const el = entry as Record<string, unknown>;
          return `${String(index)}:${normalizeDynamicText(String(el.role ?? ''))}:${normalizeDynamicText(String(el.name ?? ''))}`;
        })
        .join('|');
      const visible =
        typeof r.visibleText === 'string'
          ? r.visibleText
          : typeof r.text === 'string'
            ? r.text
            : '';
      return digest(
        JSON.stringify({
          url: r.url,
          title: typeof r.title === 'string' ? normalizeDynamicText(r.title) : r.title,
          elementSig,
          visible: normalizeDynamicText(visible).slice(0, 4000),
          axSummary:
            typeof r.axSummary === 'string' ? normalizeDynamicText(r.axSummary) : '',
          cards: cardsFingerprint(r.cards),
        }),
      );
    }
    case 'browser_extract':
      return digest(
        JSON.stringify({
          url: r.url,
          content: normalizeDynamicText(String(r.content ?? '')).slice(0, 4000),
          cards:
            r.cards === undefined
              ? extractCardsFingerprint(r.content)
              : cardsFingerprint(r.cards),
        }),
      );
    case 'browser_scroll':
      return digest(
        JSON.stringify({
          scrollY: r.scrollY,
          scrollHeight: r.scrollHeight,
          viewportHeight: r.viewportHeight,
          contentChanged: r.contentChanged,
          visibleSummary: typeof r.visibleSummary === 'string' ? r.visibleSummary.slice(0, 300) : undefined,
        }),
      );
    default:
      return undefined;
  }
}

/** Browser tools whose structured result is real page content, not timing/scroll state. */
const WINDOW_CONTENT_BROWSER_TOOLS = new Set(['browser_snapshot', 'browser_extract']);

/**
 * The window-only content fingerprint: structured snapshot/extract results and the MCP
 * gateway's `call_mcp_tool` proxy results qualify. Plain-text duplicate hints
 * (`[页面未变化]`), truncated outputs that point at an `mcp-output-` file, and any non-JSON
 * browser text are excluded — their bytes change for reasons unrelated to the page moving
 * on. A new `call_mcp_tool` result hash is progress: a long external MCP call is real work,
 * not a stalled page. Read-only discovery meta calls are excluded (not task progress).
 */
function windowContentFingerprint(name: string, text: string): string | undefined {
  if (isMcpCallToolName(name)) {
    return text === '' ? undefined : digest(text);
  }
  const bareName = bareToolName(name);
  if (!WINDOW_CONTENT_BROWSER_TOOLS.has(bareName)) return undefined;
  if (
    text.includes('[页面未变化]') ||
    text.includes('[Full output:') ||
    text.includes('mcp-output-')
  ) {
    return undefined;
  }
  return browserResultFingerprint(bareName, text);
}

/**
 * Compute the progress fingerprint for one completed tool call.
 *
 * Returns undefined when the result cannot be fingerprinted (the tracker then treats it as
 * progress, so the guard never hard-stops on an unknown tool). The tool name is folded in so
 * two different tools that happen to return the same text are not conflated into a fake loop.
 */
async function computeResultFingerprint(
  name: string,
  result: unknown,
): Promise<string | undefined> {
  const text = resultTextOf(result);
  if (isBrowserToolName(name)) {
    const bare = bareToolName(name);
    const specific = browserResultFingerprint(bare, text);
    const value = specific ?? (text === '' ? undefined : digest(text));
    return value === undefined ? undefined : `${bare}|${value}`;
  }
  switch (name) {
    case 'read_file':
      return `read_file|${digest(text)}`;
    case 'write_file':
    case 'copy_file': {
      // The bytes written are the real progress signal, not the "Wrote <path>" message. The
      // path is on `details`, so read it back and hash it; fall back to the message when the
      // read fails (a vanished temp file must not trip the guard).
      const details = (result as { details?: unknown } | undefined)?.details;
      const path =
        details !== null && typeof details === 'object'
          ? (details as { path?: unknown }).path
          : undefined;
      if (typeof path === 'string') {
        try {
          const bytes = await readFile(path);
          return `${name}|${digest(bytes.toString('base64'))}`;
        } catch {
          return `${name}|${digest(text)}`;
        }
      }
      return `${name}|${digest(text)}`;
    }
    default:
      return text === '' ? undefined : `${name}|${digest(text)}`;
  }
}

/**
 * The size of a `browser_extract` result, as a monotonically growing number so a growing
 * extract counts as progress: a JSON array (`links`/`table_json`) contributes its entry count,
 * multi-line prose its non-empty line count, and a single-line result its character count.
 */
function extractEntryCount(content: unknown): number | undefined {
  if (typeof content !== 'string') return undefined;
  const trimmed = content.trim();
  if (trimmed === '') return 0;
  // `links`/`table_json` stringify an array; count entries recursively so a table that gains
  // rows/cells (nested arrays) grows even though it is one JSON string with no newlines.
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const count = countJsonEntries(JSON.parse(trimmed));
      if (count !== undefined) return count;
    } catch {
      // Not valid JSON after all: fall through to the text measures below.
    }
  }
  const lines = trimmed.split('\n').filter((line) => line.trim() !== '').length;
  // Multi-line prose grows by lines; a single line grows by characters.
  return lines > 1 ? lines : trimmed.length;
}

/** Total entry count of a parsed JSON value: every array element plus its nested entries. */
function countJsonEntries(value: unknown): number | undefined {
  if (Array.isArray(value)) {
    let total = 0;
    for (const item of value) total += 1 + (countJsonEntries(item) ?? 0);
    return total;
  }
  if (value !== null && typeof value === 'object') {
    let total = 0;
    for (const nested of Object.values(value as Record<string, unknown>)) {
      total += countJsonEntries(nested) ?? 0;
    }
    return total;
  }
  return undefined;
}

/** How many files currently sit directly in the output directory, or undefined if unreadable. */
async function countOutputArtifacts(outputDir: string): Promise<number | undefined> {
  try {
    const entries = await readdir(outputDir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).length;
  } catch {
    return undefined;
  }
}

/**
 * Persistent, desensitised per-scroll trace (stderr → the run's container.log).
 *
 * Keeps the anonymous target label, the requested step, per-`maxScrolls` measured step and
 * offset, and the outcome/reason for every scroll so a "reported success but the page never
 * moved" case can be read back. Never logs a raw page id/class, email, newline or credential —
 * only an anonymous tag label and numeric geometry.
 */
function scrollLogToken(value: unknown, fallback = '?'): string {
  if (typeof value !== 'string' || value === '') return fallback;
  const clean = value
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/gu, '<email>')
    .replace(/\s+/gu, ' ')
    .trim();
  return clean === '' ? fallback : clean.slice(0, 80);
}

/** Anonymous target token only; a leaked raw id/class/email/newline collapses to `unknown`. */
function scrollLogTarget(value: unknown): string {
  if (typeof value !== 'string') return 'unknown';
  return /^(?:window|[a-z][a-z0-9]*)(?:（嵌套）)?$/u.test(value) ? value : 'unknown';
}

export function formatScrollLog(args: unknown, record: Record<string, unknown>): string {
  const direction = (args as { direction?: unknown } | null)?.direction;
  const amount = (args as { amount?: unknown } | null)?.amount;
  const maxScrolls = (args as { maxScrolls?: unknown } | null)?.maxScrolls;
  const selectorArg = (args as { selector?: unknown } | null)?.selector;
  const target = (record.target as { label?: unknown } | undefined)?.label;
  const num = (value: unknown): string | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? String(Math.round(value)) : undefined;
  const parts: string[] = [
    `dir=${scrollLogToken(direction)}`,
    `amount=${num((record.steps as { amount?: number }[] | undefined)?.[0]?.amount) ?? num(amount) ?? '0'}`,
    ...(num(maxScrolls) === undefined ? [] : [`maxScrolls=${num(maxScrolls) ?? ''}`]),
    `selector=${typeof selectorArg === 'string' && selectorArg.trim() !== '' ? 'yes' : 'no'}`,
    `target=${scrollLogTarget(target)}`,
    `ordinal=${num((record.target as { ordinal?: number } | undefined)?.ordinal) ?? '0'}`,
    `status=${scrollLogToken(record.status)}`,
  ];
  const before = num(record.before);
  const after = num(record.after);
  const delta = num(record.delta);
  const remaining = num(record.remaining);
  if (before !== undefined) parts.push(`before=${before}`);
  if (after !== undefined) parts.push(`after=${after}`);
  if (delta !== undefined) parts.push(`delta=${delta}`);
  if (remaining !== undefined) parts.push(`remaining=${remaining}`);
  if (record.reason !== undefined) parts.push(`reason=${scrollLogToken(record.reason)}`);
  parts.push(`moved=${record.moved === true ? 'true' : 'false'}`);
  parts.push(`atTop=${record.atTop === true ? 'true' : 'false'}`);
  parts.push(`atBottom=${record.atBottom === true ? 'true' : 'false'}`);
  // Per-step real movement for a multi-step (bottom) scroll: never only a bare summary/auto.
  const steps = record.steps;
  if (Array.isArray(steps) && steps.length > 0) {
    const encoded = steps
      .map((raw) => {
        const step = raw as { index?: unknown; before?: unknown; after?: unknown; delta?: unknown };
        const idx = num(step.index) ?? '?';
        const b = num(step.before) ?? '?';
        const a = num(step.after) ?? '?';
        const d = num(step.delta) ?? '?';
        return `${idx}:${b}->${a}(${d >= '0' ? '+' : ''}${d})`;
      })
      .join(';');
    parts.push(`steps=${encoded}`);
    for (const step of steps) {
      if (num(step.amount) === undefined) continue;
      parts.push(`step[${num(step.index)}] amount=${num(step.amount)} remaining=${num(step.remaining)} atTop=${step.atTop === true} atBottom=${step.atBottom === true} reason=${scrollLogToken(step.reason)}`);
    }
  }
  return parts.join(' ');
}

function logScrollOutcome(args: unknown, record: Record<string, unknown>): void {
  try {
    console.error(`[scroll] ${formatScrollLog(args, record)}`);
  } catch {
    // Logging must never break the tool call it observes.
  }
}

/**
 * Extract the result-state signal the sliding-window stall detector judges (Issue #25 Cap3).
 *
 * This reads the *result*, not the call: the page URL it reports (or the last one carried
 * forward, so a failing click still knows which page it is on), the snapshot element count /
 * extract entry count, the scroll position and content-changed flag, and the current output
 * artifact count. A blocked page that keeps returning the same handful of elements, the same
 * scroll position and no new file produces no advance here, so the window can catch the loop
 * even while the model switches tools and selectors.
 */
async function computeStepObservation(params: {
  name: string;
  args: unknown;
  result: unknown;
  isError: boolean;
  stickyUrl?: string;
  outputDir: string;
  nowMs: number;
}): Promise<StepObservation> {
  const observation: StepObservation = { nowMs: params.nowMs };

  if (isBrowserToolName(params.name)) {
    const bare = bareToolName(params.name);
    let parsed: unknown;
    if (!params.isError) {
      try {
        parsed = JSON.parse(resultTextOf(params.result));
      } catch {
        parsed = undefined;
      }
    }
    const record =
      parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
    let url = typeof record?.url === 'string' ? record.url : undefined;
    if (url === undefined && params.args !== null && typeof params.args === 'object') {
      const argUrl = (params.args as { url?: unknown }).url;
      if (typeof argUrl === 'string') url = argUrl;
    }
    url = url ?? params.stickyUrl;
    if (url !== undefined) observation.url = url;

    if (!params.isError && record !== undefined) {
      if (bare === 'browser_snapshot' && Array.isArray(record.elements)) {
        observation.snapshotElementCount = record.elements.length;
      } else if (bare === 'browser_extract') {
        observation.extractEntryCount = extractEntryCount(record.content);
      } else if (bare === 'browser_scroll') {
        if (typeof record.scrollY === 'number') observation.scrollY = record.scrollY;
        if (typeof record.scrollHeight === 'number') {
          observation.scrollHeight = record.scrollHeight;
        }
        if (typeof record.contentChanged === 'boolean') {
          observation.contentChanged = record.contentChanged;
        }
        if (typeof record.visibleSummary === 'string') {
          observation.visibleSummary = record.visibleSummary;
        }
      }
    }
  }

  // A successful write/copy may have created a new artifact; that is real progress.
  if (!params.isError && (params.name === 'write_file' || params.name === 'copy_file')) {
    observation.artifactCount = await countOutputArtifacts(params.outputDir);
  }

  return observation;
}

/** A short, operator-facing summary of one tool action, for the stall report. */
function summarizeAction(name: string, args: unknown, result: unknown): {
  summary: string;
  currentUrl?: string;
} {
  if (isBrowserToolName(name)) {
    const bare = bareToolName(name);
    let url: string | undefined;
    try {
      const parsed = JSON.parse(resultTextOf(result));
      if (parsed !== null && typeof parsed === 'object' && typeof (parsed as { url?: unknown }).url === 'string') {
        url = (parsed as { url: string }).url;
      }
    } catch {
      // not JSON — fall through to the argument URL, if any
    }
    if (url === undefined && args !== null && typeof args === 'object') {
      const argUrl = (args as { url?: unknown }).url;
      if (typeof argUrl === 'string') url = argUrl;
    }
    // The one-line stall summary may be persisted; strip credentials / query / hash so a token
    // or email in the URL never reaches a log. `currentUrl` keeps the real URL for routing.
    const summaryUrl =
      url === undefined
        ? undefined
        : url.replace(/^(\w+:\/\/)[^/@]*@/u, '$1').split(/[?#]/u)[0];
    return {
      summary: summaryUrl === undefined ? bare : `${bare} ${summaryUrl}`,
      ...(url === undefined ? {} : { currentUrl: url }),
    };
  }
  const record = args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : undefined;
  const path = record?.['path'] ?? record?.['script'];
  return { summary: typeof path === 'string' ? `${name} ${path}` : name };
}

/**
 * The workspace-relative path a non-browser tool touched, for the agent-event stream.
 *
 * The model may hand a tool `/workspace/...` (the documented alias), a real absolute path, or
 * a relative one. The operator must see neither the host mount point nor a `..` escape, so an
 * absolute path outside the workspace is reduced to its basename and the rest reported
 * relative to the workspace root.
 */
function reportableToolPath(workspaceDir: string, toolName: string, args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined;
  const record = args as Record<string, unknown>;
  const raw =
    toolName === 'copy_file'
      ? record['to']
      : toolName === SKILL_EVOLVE_TOOL_NAME
        ? record['script']
        : record['path'];
  if (typeof raw !== 'string' || raw === '') return undefined;
  const aliased =
    raw === '/workspace'
      ? workspaceDir
      : raw.startsWith('/workspace/')
        ? resolve(workspaceDir, raw.slice('/workspace/'.length))
        : raw;
  const absolute = isAbsolute(aliased) ? resolve(aliased) : resolve(workspaceDir, aliased);
  const rel = relative(workspaceDir, absolute);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return basename(raw);
  return rel.split('\\').join('/');
}

/** A one-line, workspace-redacted tool-error summary; never the raw result (which may hold content). */
function redactedErrorSummary(workspaceDir: string, result: unknown): string | undefined {
  const text = resultTextOf(result)
    .split(workspaceDir)
    .join('<workspace>')
    .replace(/\s+/gu, ' ')
    .trim();
  return text === '' ? undefined : text.slice(0, 240);
}

/** The live state behind {@link SkillHarness.processSummarySnapshot}. */
interface ProcessSummaryTracker {
  steps: SkillProcessSummaryStep[];
  /** Repeated identical tool/script calls, counted as observed tool retries. */
  retries: number;
  callCounts: Map<string, number>;
  /** Non-browser, non-control tool/script calls (a hint that a script could batch them). */
  mechanicalCalls: number;
  scriptCalls: number;
}

/** A bounded, value-free shape string for a tool input or result, e.g. `{url:string}`. */
function compactShapeOf(value: unknown, depth = 0): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return depth >= 3 ? 'array' : `array<${compactShapeOf(value[0], depth + 1)}>`;
  }
  if (typeof value === 'object') {
    if (depth >= 3) return 'object';
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    const maxKeys = 12;
    const parts = entries
      .slice(0, maxKeys)
      .map(([key, nested]) => `${safeShapeKey(key)}:${compactShapeOf(nested, depth + 1)}`);
    if (entries.length > maxKeys) parts.push('…');
    return `{${parts.join(',')}}`;
  }
  return typeof value;
}

/** Sanitise an object key for a compact shape or output skeleton. */
function safeShapeKey(key: string): string {
  const clean = scrubPatterns(key).replace(/[^\w$.-]/gu, '_').slice(0, 40);
  return clean === '' ? '_' : clean;
}

/** Shape of a tool result: JSON keys/types, details keys/types or a text byte count. */
function compactResultShape(result: unknown): string {
  const parts: string[] = [];
  const text = resultTextOf(result).trim();
  if (text !== '') {
    let parsedJson = false;
    try {
      const parsed: unknown = JSON.parse(text);
      parts.push(`json:${compactShapeOf(parsed)}`);
      parsedJson = true;
    } catch {
      // Not JSON: report only the size, never the text.
    }
    if (!parsedJson) parts.push(`text(${String(Buffer.byteLength(text, 'utf8'))}B)`);
  }
  const details =
    result !== null && typeof result === 'object'
      ? (result as { details?: unknown }).details
      : undefined;
  if (details !== undefined && details !== null) {
    parts.push(`details:${compactShapeOf(details)}`);
  }
  return parts.length === 0 ? 'empty' : parts.join(' ');
}

/** Key/type-only JSON skeleton for the final output manifest (no values, ever). */
function skeletonOf(value: unknown, depth = 0): unknown {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (depth >= 5) return 'array';
    return value.length === 0 ? [] : [skeletonOf(value[0], depth + 1)];
  }
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'object': {
      if (depth >= 5) return 'object';
      const out: Record<string, unknown> = {};
      for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        out[safeShapeKey(key)] = skeletonOf(nested, depth + 1);
      }
      return out;
    }
    default:
      return typeof value;
  }
}

function safeJsonForSignature(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** A workspace-redacted, credential-scrubbed tool error summary for events/summaries. */
function sanitizedErrorSummary(workspaceDir: string, result: unknown): string | undefined {
  const raw = redactedErrorSummary(workspaceDir, result);
  if (raw === undefined) return undefined;
  const clean = scrubPatterns(raw).replace(/\s+/gu, ' ').trim();
  return clean === '' ? undefined : clean.slice(0, 240);
}

/** True when `dir` contains at least one regular file (recursively, depth-bounded). */
async function containsRegularFile(dir: string, depth = 0): Promise<boolean> {
  if (depth > 4) return false;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isFile()) return true;
    if (entry.isDirectory()) {
      if (await containsRegularFile(join(dir, entry.name), depth + 1)) return true;
    } else if (entry.isSymbolicLink()) {
      const info = await stat(join(dir, entry.name)).catch(() => null);
      if (info?.isFile() === true) return true;
    }
  }
  return false;
}

/**
 * Debug seam for the Issue #23 WP0 root-cause investigation.
 *
 * Gated by `SECONDLOOP_DEBUG_TOOLTRACE=1`, so a normal run prints nothing and the output
 * an operator sees is unchanged. When on, every tool call the loop emits is written to
 * stderr (which the sandbox forwards into `container.log`).
 */
function attachToolTrace(agent: Agent): void {
  agent.subscribe((event) => {
    if (event.type === 'tool_execution_start') {
      console.error(
        `[tooltrace] start name=${event.toolName} isBrowser=${String(isBrowserToolName(event.toolName))}`,
      );
      return;
    }
    if (event.type === 'tool_execution_end') {
      let summary = '';
      if (event.isError) {
        const content = (event.result as { content?: unknown } | undefined)?.content;
        if (Array.isArray(content)) {
          summary = content
            .map((block) =>
              typeof block === 'object' && block !== null && 'text' in block
                ? String((block as { text?: unknown }).text ?? '')
                : '',
            )
            .join(' ')
            .replace(/\s+/gu, ' ')
            .slice(0, 240);
        }
      }
      console.error(
        `[tooltrace] end name=${event.toolName} isBrowser=${String(isBrowserToolName(event.toolName))} isError=${String(event.isError)}${summary === '' ? '' : ` error=${JSON.stringify(summary)}`}`,
      );
    }
  });
}

/**
 * Assemble the leading system message: the SKILL.md body first, then each MCP server's
 * `initialize.instructions` (Issue #30 §1.3-L2). When no server has instructions the
 * result is byte-for-byte the skill body, so existing prompts and tests are unchanged.
 */
function composeSystemMessage(
  skillBody: string,
  instructions: Record<string, string>,
): string {
  const blocks = [skillBody];
  for (const [server, text] of Object.entries(instructions)) {
    const trimmed = text.trim();
    if (trimmed === '') continue;
    blocks.push(`# MCP 服务说明（${server}）\n${trimmed}`);
  }
  return blocks.join('\n\n');
}

/**
 * Resolve `{{param:key}}` tokens in a trusted text value against the run's frozen blackboard,
 * expanding only explicitly referenced non-sensitive shared parameters. A secret, missing or
 * empty value keeps its literal token so no sensitive plaintext reaches the model prompt.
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

/** One open fenced-code delimiter: the marker character and its run length. */
interface FenceDelimiter {
  char: '`' | '~';
  length: number;
}

/** Match a fenced-code *opening* line (CommonMark: up to 3 spaces, then ≥3 backticks/tildes). */
function matchFenceOpen(line: string): FenceDelimiter | undefined {
  const match = /^\s{0,3}(`{3,}|~{3,})/u.exec(line);
  const marker = match?.[1];
  if (marker === undefined) return undefined;
  return { char: marker[0] as '`' | '~', length: marker.length };
}

/** True when `line` closes `fence`: same marker character, run length ≥ the opener, trailing spaces only. */
function isFenceClose(line: string, fence: FenceDelimiter): boolean {
  const match = /^\s{0,3}(`{3,}|~{3,})\s*$/u.exec(line);
  const marker = match?.[1];
  if (marker === undefined) return false;
  return marker[0] === fence.char && marker.length >= fence.length;
}

/**
 * Resolve `{{param:key}}` tokens in the SKILL.md **body** against the run's frozen blackboard,
 * expanding only explicitly referenced non-sensitive shared parameters.
 *
 * Fenced code blocks (```` ``` ```` / `~~~`) are left byte-for-byte intact: a `{{param:...}}`
 * inside one is a script example, not a reference to expand. Only prose outside the fences is
 * interpolated; an inline single backtick is *not* a fence, so prose like ``打开
 * `{{param:accountRef}}` 主页`` is still resolved. The frontmatter is parsed out before this
 * (`renderSystemMessage`) and companion scripts are separate files, so neither is ever touched.
 */
function interpolateSkillBody(body: string, blackboard: BlackboardSnapshot): string {
  if (!body.includes('{{')) return body;
  const lines = body.split('\n');
  const out: string[] = [];
  let fence: FenceDelimiter | undefined;
  for (const line of lines) {
    if (fence !== undefined) {
      out.push(line);
      if (isFenceClose(line, fence)) fence = undefined;
      continue;
    }
    const open = matchFenceOpen(line);
    if (open !== undefined) {
      fence = open;
      out.push(line);
      continue;
    }
    out.push(interpolateNonSecretParams(line, blackboard));
  }
  return out.join('\n');
}

export class SkillHarness {
  readonly skillManifest: SkillManifest;
  readonly systemMessage: string;
  readonly input: WorkspaceInputReport;
  readonly agent: Agent;
  readonly workspaceDir: string;
  /** MCP server name to the tool names it contributed, after `allowedTools` filtering. */
  readonly mcpContributed: Record<string, string[]>;
  private readonly closeMcp: () => Promise<void>;
  /** When this harness was created; the base for `durationMs` and `sandboxSeconds`. */
  private readonly startedAtMs: number = Date.now();
  /** Live counters for telemetry and the guard, shared with the tool hooks. */
  private readonly guard: LoopGuard;
  /** The result-state no-progress tracker (Issue #23 WP2). */
  private readonly progress: ProgressTracker;
  /** The step-internal control channel, when one is wired. */
  private readonly control?: ControlPoller;
  /** The container-level compact step summary tracked over the run (Issue #42). */
  private readonly processTracker: ProcessSummaryTracker;
  /** The non-browser tool/phase event reporter (Issue #23 WP5), when one is wired. */
  private readonly agentEvents?: AgentEventReporter;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pollIntervalMs: number;
  /**
   * The in-flight stall wait shared by every concurrently tripped `afterToolCall` hook.
   * Single-flight so one operator decision releases the whole parallel batch.
   */
  private stallWait?: Promise<{ stop: boolean; reason?: string }>;
  /** Index in `agent.state.messages` where the most recent `run()` turn started. */
  private turnStartIndex = 0;

  private constructor(params: {
    workspaceDir: string;
    skillManifest: SkillManifest;
    systemMessage: string;
    input: WorkspaceInputReport;
    agent: Agent;
    mcpContributed: Record<string, string[]>;
    closeMcp: () => Promise<void>;
    guard: LoopGuard;
    progress: ProgressTracker;
    processTracker: ProcessSummaryTracker;
    control?: ControlPoller;
    sleep: (ms: number) => Promise<void>;
    pollIntervalMs: number;
    agentEvents?: AgentEventReporter;
  }) {
    this.workspaceDir = params.workspaceDir;
    this.skillManifest = params.skillManifest;
    this.systemMessage = params.systemMessage;
    this.input = params.input;
    this.agent = params.agent;
    this.mcpContributed = params.mcpContributed;
    this.closeMcp = params.closeMcp;
    this.guard = params.guard;
    this.progress = params.progress;
    this.processTracker = params.processTracker;
    if (params.control !== undefined) this.control = params.control;
    if (params.agentEvents !== undefined) this.agentEvents = params.agentEvents;
    this.sleep = params.sleep;
    this.pollIntervalMs = params.pollIntervalMs;
  }

  /**
   * Load `SKILL.md`, prepare `/workspace/input`, and build the Agent whose leading system
   * message is the SKILL.md body. Ordering matters: input preparation can fail on a bad
   * manifest, and that must happen before any model call is possible.
   */
  static async create(options: CreateHarnessOptions): Promise<SkillHarness> {
    const { workspaceDir, streamFn } = options;
    const skillDir = options.skillDir ?? join(workspaceDir, SKILL_DIR_NAME);

    const skillManifest = await loadSkillManifest(skillDir);

    const input = await prepareWorkspaceInput({
      inputDir: join(workspaceDir, INPUT_DIR_NAME),
      manifest: skillManifest,
      prefetchThresholdBytes:
        options.prefetchThresholdBytes ?? DEFAULT_PREFETCH_THRESHOLD_BYTES,
    });

    // Issue #145: resolve non-sensitive `{{param:key}}` references in the SKILL.md body before
    // the body becomes the leading system message injected into the container.
    const skillSystemMessage = interpolateSkillBody(
      renderSystemMessage(skillManifest),
      input.blackboard,
    );

    const saveOutput = options.saveOutput ?? createWorkspaceOutputSaver(workspaceDir);
    const mcp = toAgentTools(options.mcpConnections ?? [], {
      allowedTools: skillManifest.frontmatter.allowedTools,
      saveOutput,
    });
    // L2 (Issue #30 §1.3): each MCP server's `initialize.instructions` rides in the leading
    // system message's *content*. Not a `sections` entry: `proxy-stream.ts` only renders
    // `content`, so sections would be silently dropped before the model ever saw them.
    const systemMessage = composeSystemMessage(skillSystemMessage, mcp.instructions);

    // A non-public variant with a non-empty `scripts/` directory auto-grants
    // `run_skill_script` (Issue #42): the companion scripts are the skill's own files, so a
    // frontmatter that forgot to list the tool must not leave it unreachable. The original
    // empty-allow-list meaning ("no restriction") is preserved for every other tool, but
    // `run_skill_script` is gated separately so a script-less node never sees it even when
    // `allowedTools` is omitted (Issue #42 P0-1). Issue #47 additionally keeps the
    // skill-forbidden tool names out of the resolved set regardless of the allow-list.
    const allowAllDeclaredTools = skillManifest.frontmatter.allowedTools.length === 0;
    const hasScripts = await containsRegularFile(join(skillDir, 'scripts'));
    const effectiveAllowed = new Set(skillManifest.frontmatter.allowedTools);
    if (hasScripts) effectiveAllowed.add(SKILL_EVOLVE_TOOL_NAME);
    const extras = (options.extraTools ?? []).filter((tool) => {
      if (tool.name === SKILL_EVOLVE_TOOL_NAME) {
        return hasScripts || effectiveAllowed.has(SKILL_EVOLVE_TOOL_NAME);
      }
      return (
        !isSkillForbiddenToolName(tool.name) &&
        (allowAllDeclaredTools || effectiveAllowed.has(tool.name))
      );
    });

    // Browser-first fail-fast (Issue #23 WP0). A Skill that declares the controlled browser
    // tools must actually receive them. If the assembled tool set has no browser tool at all
    // (the gateway did not issue a token, or returned an empty tool list), running anyway
    // would leave the model only local file tools and let it spin without ever browsing with
    // zero browser sessions — exactly the graph=8d6f8b04 failure. Fail here, loudly, instead.
    const browserStep = declaresBrowserTools(skillManifest.frontmatter.allowedTools);
    const browserToolsAvailable = [...mcp.tools, ...extras].some((tool) =>
      isBrowserToolName(tool.name),
    );
    if (browserStep && !browserToolsAvailable) {
      throw new Error(
        '浏览器工具未装载，已中止以避免空转（本步骤声明了浏览器工具，但运行环境中没有可用的浏览器工具；请检查浏览器 MCP 网关是否已签发令牌并正常返回工具）',
      );
    }

    const guard: LoopGuard = {
      toolCalls: 0,
      stalled: false,
      browserStep,
      leadingNonBrowserBeforeBrowser: 0,
      browserNavSucceeded: false,
      browserFirstCorrectionSent: false,
      recentActions: [],
    };
    const progress = new ProgressTracker(options.progressLimits ?? resolveProgressLimits());
    const processTracker: ProcessSummaryTracker = {
      steps: [],
      retries: 0,
      callCounts: new Map(),
      mechanicalCalls: 0,
      scriptCalls: 0,
    };

    // `beforeToolCall`/`afterToolCall` run during `run()`, after the instance exists, so a
    // captured reference is enough to reach the instance helpers from the closures.
    let self: SkillHarness | undefined;

    // All parallel tool calls in one assistant turn share the same `assistantMessage`
    // instance (pi-agent-core hands the same object to every `afterToolCall`). Keying by
    // that identity lets the sliding window merge them into a single step instead of
    // counting a burst of parallel calls as a burst of turns.
    const batchKeys = new WeakMap<object, string>();
    // Batch keys that have already produced one stall decision. Later calls from the same
    // assistant turn must not re-enter the guard while the decision is being awaited.
    const trippedBatches = new Set<string>();
    let nextBatchKey = 0;
    const batchKeyFor = (assistantMessage: unknown): string => {
      if (assistantMessage !== null && typeof assistantMessage === 'object') {
        let key = batchKeys.get(assistantMessage);
        if (key === undefined) {
          nextBatchKey += 1;
          key = `batch-${String(nextBatchKey)}`;
          batchKeys.set(assistantMessage, key);
        }
        return key;
      }
      nextBatchKey += 1;
      return `batch-${String(nextBatchKey)}`;
    };

    // Context folding (Issue #30 §1.1.4): a request-time projection that shrinks old tool
    // outputs without touching `agent.state.messages`, so metrics/diagnosis/guard keep the
    // full history. The cache makes the projection idempotent across requests.
    const foldCache = new Map<string, string>();
    const foldSaver = createWorkspaceOutputSaver(workspaceDir, { prefix: 'folded' });

    const agent = new Agent({
      streamFn,
      initialState: {
        systemPrompt: systemMessage,
        tools: [...mcp.tools, ...extras],
      },
      transformContext: async (messages) =>
        // Issue #32 WP-C: tighten the fold window so a detail-page loop only keeps the most
        // recent 2 turns / 2 tool results raw, and fold smaller browser/read_file outputs
        // sooner. The projection semantics (pairing, idempotency, summary shape) are unchanged.
        foldOldToolOutputs(messages, {
          saveOutput: foldSaver,
          cache: foldCache,
          keepRecentTurns: 2,
          keepRecentToolResults: 2,
          browserMinChars: 1_200,
          readFileMinChars: 1_500,
        }),
      // A `stop` decided inside a parallel batch only marks every *tripped* hook terminate;
      // the other calls in the batch keep `terminate` unset, so without this the agent loop
      // would still fire one more full LLM request. End the run here instead.
      finishTurn: () => (guard.stalled ? { action: 'end' } : undefined),
      // `beforeToolCall` runs before a tool executes. It drives the browser-first nudge and
      // is the *step-internal control boundary* (Issue #23 WP2): a `stop` blocks the call and
      // terminates, a `pause` parks here until `resume`/`stop`. There is deliberately no fixed
      // step ceiling (Issue #23 WP1).
      beforeToolCall: async (context) => {
        guard.toolCalls += 1;
        const name = context.toolCall.name;
        const isBrowser = isBrowserToolName(name);
        // Tool action telemetry (Issue #23 WP5): non-browser tools (file tools, the control
        // check) never reach the browser gateway, so report their start here. Fire-and-forget:
        // `report` only enqueues, so a slow control plane never delays the tool. Browser tools
        // are already published by the gateway and are skipped to avoid a duplicate.
        if (!isBrowser) {
          const path = reportableToolPath(workspaceDir, name, context.args);
          self!.agentEvents?.report({
            kind: 'tool_start',
            toolName: name,
            ...(path === undefined ? {} : { path }),
          });
        }
        // Browser-first correction (Issue #23 WP0): a browser step whose first calls are all
        // local (non-browser) tools is nudged once, hard, toward the browser. A real browser
        // call resets the lead counter, and a successful browser tool suppresses the nudge —
        // so a step that is already browsing is never interrupted.
        if (guard.browserStep) {
          if (isBrowser) {
            guard.leadingNonBrowserBeforeBrowser = 0;
          } else if (!guard.browserNavSucceeded) {
            guard.leadingNonBrowserBeforeBrowser += 1;
            if (
              guard.leadingNonBrowserBeforeBrowser >= BROWSER_FIRST_CORRECTION_K &&
              !guard.browserFirstCorrectionSent
            ) {
              guard.browserFirstCorrectionSent = true;
              guard.requestBrowserFirstSteer?.(
                '本步骤必须用浏览器工具打开目标页，不要用本地文件工具代替浏览。请立即调用 browser_goto 打开目标页面，再用 browser_snapshot / browser_extract 读取内容。',
              );
            }
          }
        }
        // The step-internal control boundary. Light poll every call; a pause parks here.
        if (self!.control !== undefined) {
          const boundary = await self!.applyBoundaryCommands();
          if (boundary.block) {
            guard.stalled = true;
            guard.stallReason = boundary.reason ?? '用户已停止';
            return { block: true, terminate: true, reason: guard.stallReason };
          }
        }
        if (guard.stalled) {
          return { block: true, terminate: true, reason: guard.stallReason };
        }
        return undefined;
      },
      // `afterToolCall` runs after a tool executes with its result in hand — the place a
      // result-state guard must live. It records the result fingerprint (or error) and, when
      // the streak trips, either soft-pauses for a decision or falls back to a hard stop.
      afterToolCall: async (context) => {
        if (bareToolName(context.toolCall.name) === 'browser_scroll' && !context.isError) {
          try {
            logScrollOutcome(context.args, JSON.parse(resultTextOf(context.result)));
          } catch {
            // An unstructured legacy response has no measurements to persist.
          }
        }
        if (guard.stalled) return { terminate: true };
        const stepKey = batchKeyFor(context.assistantMessage);
        const name = context.toolCall.name;
        // Tool action telemetry (Issue #23 WP5): report the outcome for non-browser tools. The
        // payload carries only the tool name, the relative path, success and a bounded
        // redacted error — never the tool result (which can be file content) and never a host
        // absolute path. Browser tools are the gateway's to report.
        const path = reportableToolPath(workspaceDir, name, context.args);
        const ok = !context.isError;
        const error = ok ? undefined : sanitizedErrorSummary(workspaceDir, context.result);
        if (!isBrowserToolName(name)) {
          self!.agentEvents?.report({
            kind: 'tool_end',
            toolName: name,
            ...(path === undefined ? {} : { path }),
            ok,
            ...(error === undefined ? {} : { error }),
          });
        }
        // Container-level process summary (Issue #42): record every executed tool/script
        // call's compact, desensitised step in order, plus retry and heuristic counters.
        self!.recordProcessStep(name, context.args, context.result, ok, error);
        if (guard.browserStep && isBrowserToolName(name) && !context.isError) {
          guard.browserNavSucceeded = true;
          guard.leadingNonBrowserBeforeBrowser = 0;
        }
        const action = summarizeAction(name, context.args, context.result);
        guard.recentActions.push(action.summary);
        if (guard.recentActions.length > STALL_RECENT_ACTIONS) guard.recentActions.shift();
        if (action.currentUrl !== undefined) guard.currentUrl = action.currentUrl;

        // Telemetry/process history still records this result, but a batch that already made
        // one stall decision must not feed the progress guard again.
        if (trippedBatches.has(stepKey)) return undefined;

        const fingerprint = context.isError
          ? undefined
          : await computeResultFingerprint(name, context.result);
        const windowFingerprint = context.isError
          ? undefined
          : windowContentFingerprint(name, resultTextOf(context.result));
        // A browser tool that came back from a human login/takeover hand-back is not page
        // progress and, more importantly, the wall clock the human spent must not be charged
        // to the same-page stall window. Reset so the window restarts from this point.
        if (isBrowserToolName(name) && isHumanResumeResult(context.result)) {
          self!.progress.reset();
        }
        const observation = await computeStepObservation({
          name,
          args: context.args,
          result: context.result,
          isError: context.isError,
          stickyUrl: guard.currentUrl,
          outputDir: join(workspaceDir, OUTPUT_DIR_NAME),
          nowMs: Date.now(),
        });
        // Re-check after the awaits: sibling calls in the same batch entered together, and one
        // may have tripped/stopped while this call was awaiting disk/fingerprint work. From
        // here to progress.record()/trippedBatches.add() there must be no await.
        if (guard.stalled) return { terminate: true };
        if (trippedBatches.has(stepKey)) return undefined;
        const outcome = self!.progress.record({
          toolName: name,
          isError: context.isError,
          ...(context.isError ? { errorText: resultTextOf(context.result) } : {}),
          ...(fingerprint === undefined ? {} : { fingerprint }),
          ...(windowFingerprint === undefined ? {} : { windowFingerprint }),
          observation,
          stepKey,
        });
        if (!outcome.tripped) return undefined;

        trippedBatches.add(stepKey);
        // Clear the streaks/window the moment the trip is observed, before any await: the
        // other parallel calls in this same batch then start from zero instead of each
        // re-tripping, and a `continue` cannot immediately re-hit the same count.
        self!.progress.reset();

        // A suspected stall: soft-pause for a human decision when a control channel exists,
        // otherwise stop locally (the old behaviour, used by unit tests and a bare harness).
        // Single-flight: however many parallel hooks trip at once, only one reportStall and
        // one awaitDecision run; every tripped hook shares that same decision.
        const pending = (self!.stallWait ??= self!.onStall(outcome.reason ?? '疑似卡死').finally(() => {
          self!.stallWait = undefined;
        }));
        const decision = await pending;
        if (decision.stop) {
          guard.stalled = true;
          guard.stallReason = decision.reason ?? outcome.reason ?? '疑似卡死，已自动停止';
          return { terminate: true };
        }
        // A hint/continue resumed the step. Reset again *after* the wait so the wall clock the
        // operator spent and any streak left over from the batch start from the resume moment.
        self!.progress.reset();
        return undefined;
      },
    });

    // Wire the browser-first steer to the agent now that it exists. `beforeToolCall` is a
    // closure over `guard`, so it can ask for a steer before this line runs.
    guard.requestBrowserFirstSteer = (instruction: string): void => {
      agent.steer({ role: 'user', content: instruction, timestamp: Date.now() });
    };

    // Debug seam: default off, so a normal run's stderr is unchanged (see attachToolTrace).
    if (process.env.SECONDLOOP_DEBUG_TOOLTRACE === '1') attachToolTrace(agent);

    const harness = new SkillHarness({
      workspaceDir,
      skillManifest,
      systemMessage,
      input,
      agent,
      mcpContributed: mcp.contributed,
      closeMcp: mcp.close,
      guard,
      progress,
      processTracker,
      ...(options.control === undefined ? {} : { control: options.control }),
      sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      pollIntervalMs: options.controlPollIntervalMs ?? 1000,
      ...(options.agentEvents === undefined ? {} : { agentEvents: options.agentEvents }),
    });
    self = harness;
    return harness;
  }

  /**
   * Poll the control channel once at a tool boundary and apply its commands.
   *
   * `steer`/`hint` are injected into the next model turn; `pause` parks here until a
   * `resume`/`stop` arrives (the generic boundary WP4's takeover reuses); `stop` blocks the
   * call and ends the run. A `hint` is a resume-with-instruction, so it must clear a pause
   * queued earlier (a gateway-first takeover leaves an unconsumed `[pause, hint]` pair).
   */
  private async applyBoundaryCommands(): Promise<{ block: boolean; reason?: string }> {
    if (this.control === undefined) return { block: false };
    const commands = await this.control.pollCommands().catch(() => []);
    let pause = false;
    for (const command of commands) {
      switch (command.kind) {
        case 'stop':
          return { block: true, reason: command.reason ?? '用户已停止' };
        case 'steer':
          this.steer(command.instruction);
          break;
        case 'hint':
          this.steer(command.instruction);
          // A hint is the "resume AI with an instruction" answer to a pause/takeover. It
          // must release a pause in the same batch; otherwise `[pause, hint]` parked forever
          // even though the server had already published `checkpoint_resolved`.
          pause = false;
          break;
        case 'pause':
          pause = true;
          break;
        case 'resume':
          pause = false;
          break;
      }
    }
    if (!pause) return { block: false };
    // Freeze receipt (Issue #23 P0-1): if the harness-side gate won the race (the gateway has
    // not reached a tool boundary yet), the control plane must still learn the step is parked
    // so it can publish `operator_takeover`, pause the clock and mark the browser session
    // `awaiting_human_login`. The wait below is unbounded (Issue #30 §1.1.1-F).
    if (this.control.reportPaused !== undefined) {
      try {
        await this.control.reportPaused(
          this.guard.currentUrl === undefined ? undefined : { currentUrl: this.guard.currentUrl },
        );
      } catch {
        // A failed receipt must not block the tool; the wait below still polls for commands.
      }
    }
    const decision = await this.awaitDecision();
    if (!decision.stop) {
      // A human pause (login/takeover) resumed: restart the stall window so the wall-clock
      // time the operator spent is not counted against it.
      this.progress.reset();
    }
    return decision.stop ? { block: true, reason: decision.reason } : { block: false };
  }

  /**
   * Report a suspected stall and block for the operator's decision.
   *
   * Returns `{ stop: true }` for a `stop` and `{ stop: false }` for a `resume`/`hint`, with
   * the hint already injected into the agent. A failed report falls back to a local stop:
   * the operator cannot answer a checkpoint that never opened.
   */
  private async onStall(reason: string): Promise<{ stop: boolean; reason?: string }> {
    if (this.control === undefined) return { stop: true, reason };
    const report: StallReport = {
      stallReason: reason,
      recentActions: [...this.guard.recentActions],
      ...(this.guard.currentUrl === undefined ? {} : { currentUrl: this.guard.currentUrl }),
    };
    try {
      await this.control.reportStall(report);
    } catch {
      return { stop: true, reason: `${reason}（上报控制面失败，已本地停止）` };
    }
    return this.awaitDecision();
  }

  /**
   * The blocking half of the control channel: poll until `resume`/`hint`/`stop`.
   * `pause` and `steer` are non-terminal and keep the loop parked.
   *
   * There is deliberately no local timeout (Issue #30 §1.1.1-F): a human login, takeover
   * or stall decision waits in steady state until the operator continues or aborts. The
   * loop only ends on `resume`/`hint`/`stop`; `pause` re-arms the wait.
   */
  private async awaitDecision(): Promise<{ stop: boolean; reason?: string }> {
    if (this.control === undefined) return { stop: true, reason: '没有可用的控制通道' };
    for (;;) {
      const commands = await this.control.pollCommands().catch(() => []);
      for (const command of commands) {
        switch (command.kind) {
          case 'stop':
            return { stop: true, reason: command.reason ?? '用户已停止' };
          case 'resume':
            return { stop: false };
          case 'hint':
            this.steer(command.instruction);
            return { stop: false };
          case 'steer':
            this.steer(command.instruction);
            break;
          case 'pause':
            // Still parked: a re-pause during an open decision just keeps waiting.
            break;
        }
      }
      await this.sleep(this.pollIntervalMs);
    }
  }

  /** Where the most recent turn started in the cumulative `agent.state.messages` array. */
  get lastTurnStartIndex(): number {
    return this.turnStartIndex;
  }

  /** Run one prompt to completion and return the final assistant text. */
  async run(prompt: string): Promise<HarnessRunResult> {
    // Each `run` is a fresh turn (the initial run, or a manifest-correction retry). A
    // surviving streak from the previous turn would mis-count a repeat against this one.
    if (!this.guard.stalled) this.progress.reset();
    // Record the turn boundary before prompting: every diagnosis for this turn (including a
    // failure thrown mid-turn) must only read the messages this turn added.
    this.turnStartIndex = this.agent.state.messages.length;
    await this.agent.prompt(prompt);
    // The guard tripped: an operator stop ended the run.
    if (this.guard.stalled) {
      throw new Error(this.guard.stallReason ?? '检测到连续重复且没有进展的工具调用，已自动停止以防止空转');
    }
    return {
      outputText: lastAssistantText(this.agent.state.messages),
      messages: this.agent.state.messages,
    };
  }

  /**
   * Soft steer: `pi-agent-core` injects the message after the current turn's tool calls
   * finish and before the next request, which is the semantics the plan requires.
   */
  steer(instruction: string): void {
    this.agent.steer({ role: 'user', content: instruction, timestamp: Date.now() });
  }

  /** Hard abort: cancels the current run. */
  abort(): void {
    this.agent.abort();
  }

  /**
   * Release every MCP transport. Callers must invoke this in a `finally`: a crashed Skill
   * would otherwise leak the server processes behind these clients.
   */
  async close(): Promise<void> {
    await this.closeMcp();
  }

  /**
   * Validate `/workspace/output/manifest.json` and return the safely collectable files.
   *
   * Metrics are measured here, not read from the manifest: `stepsUsed` and `durationMs`
   * describe what this harness did, and token counts live on the assistant messages. The
   * Skill has no way to know them, so asking it to declare them only makes it guess.
   */
  async collectOutput(): Promise<ValidatedOutput> {
    return collectOutput({
      outputDir: join(this.workspaceDir, OUTPUT_DIR_NAME),
      metrics: this.measureMetrics(),
    });
  }

  /** Record one compact, desensitised process step and update retry/mechanical counters. */
  private recordProcessStep(
    name: string,
    args: unknown,
    result: unknown,
    ok: boolean,
    error: string | undefined,
  ): void {
    const tracker = this.processTracker;
    const isScript = name === SKILL_EVOLVE_TOOL_NAME;
    const record =
      args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : undefined;
    const rawScript = typeof record?.['script'] === 'string' ? record['script'].trim() : '';
    const rawName = isScript ? (rawScript === '' ? '(missing script)' : rawScript) : name;
    const safeName =
      scrubPatterns(rawName).replace(/[\r\n\t]/gu, ' ').trim().slice(0, 120) || '(unnamed)';
    // Shape strings contain only sanitised keys and type names (never values), so they are
    // safe to keep verbatim; scrubbing them would turn `token:string` into `token=***`.
    const inputShape = compactShapeOf(args);
    const resultShape = compactResultShape(result);
    tracker.steps.push({
      kind: isScript ? 'script' : 'tool',
      name: safeName,
      ok,
      ...(error === undefined ? {} : { error }),
      ...(inputShape === '' ? {} : { inputShape }),
      ...(resultShape === '' ? {} : { resultShape }),
    });
    const signature = digest(`${name}|${safeJsonForSignature(args)}`);
    const seen = tracker.callCounts.get(signature) ?? 0;
    if (seen > 0) tracker.retries += 1;
    tracker.callCounts.set(signature, seen + 1);
    if (isScript) tracker.scriptCalls += 1;
    if (!isBrowserToolName(name) && name !== 'check_control') tracker.mechanicalCalls += 1;
  }

  /**
   * Synchronous snapshot of the container-level compact process summary.
   *
   * Used by the signal/error paths where no manifest read is safe; the step order and
   * compact shapes are the same as {@link buildProcessSummary}, only `outputStructure` is
   * added by the async variant when the final manifest exists.
   */
  processSummarySnapshot(): SkillProcessSummary {
    const tracker = this.processTracker;
    let assistantErrorTurns = 0;
    for (const message of this.agent.state.messages) {
      if (message.role === 'assistant' && message.stopReason === 'error') assistantErrorTurns += 1;
    }
    const retries = tracker.retries + assistantErrorTurns;
    const repeatedMechanicalOpsHint =
      retries > 0 || tracker.mechanicalCalls >= 4 || tracker.scriptCalls >= 2;
    return {
      version: 1,
      steps: tracker.steps.map((step) => ({ ...step })),
      ...(retries > 0 ? { retries } : {}),
      ...(repeatedMechanicalOpsHint ? { repeatedMechanicalOpsHint: true } : {}),
    };
  }

  /**
   * Build the container-level compact process summary, including the final output JSON's
   * key/type skeleton when `/workspace/output/manifest.json` is present and parseable.
   */
  async buildProcessSummary(): Promise<SkillProcessSummary> {
    const base = this.processSummarySnapshot();
    try {
      const raw = await readFile(
        join(this.workspaceDir, OUTPUT_DIR_NAME, OUTPUT_MANIFEST_FILE_NAME),
        'utf8',
      );
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === 'object') {
        return { ...base, outputStructure: skeletonOf(parsed) };
      }
    } catch {
      // No readable manifest (for example a failed run): emit the summary without a structure.
    }
    return base;
  }

  /**
   * The usage/cost/duration this run actually spent, from the assistant messages.
   *
   * Public since Issue #23 WP1: the error path in `main.ts` reports these too, so a run that
   * failed still tells the operator how much it consumed. `collectOutput()` needs a valid
   * manifest and therefore cannot be used once the run has failed.
   */
  measureMetrics(): OutputManifest['metrics'] {
    const messages = this.agent.state.messages;
    let promptTokens = 0;
    let completionTokens = 0;
    let modelCalls = 0;
    // The provider client already prices each turn; summing its `cost.total` is the only
    // way the card can print the "$0.018" the design shows.
    let costUsd = 0;
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      modelCalls += 1;
      promptTokens += message.usage?.input ?? 0;
      completionTokens += message.usage?.output ?? 0;
      costUsd += message.usage?.cost?.total ?? 0;
    }
    const stepsUsed = messages.filter((message) => message.role === 'assistant').length;
    const metrics: OutputManifest['metrics'] = {
      promptTokens,
      completionTokens,
      sandboxSeconds: Math.max(0, Math.round((Date.now() - this.startedAtMs) / 1000)),
      modelCalls: Math.max(1, modelCalls),
      stepsUsed,
      durationMs: Math.max(0, Date.now() - this.startedAtMs),
    };
    // Micros, as the contract names it. Rounded rather than truncated so a fraction of a
    // cent does not silently become free.
    if (costUsd > 0) metrics.estimatedCostUsdMicros = Math.round(costUsd * 1_000_000);
    return metrics;
  }
}

/** The validated manifest and its files, as the control plane will consume them. */
export interface CollectedOutputSummary {
  manifest: OutputManifest;
  artifacts: CollectableArtifact[];
  /** Convenience view for logging: `{ relativePath, type, mimeType, sizeBytes }`. */
  inventory: Array<{
    relativePath: string;
    type: ArtifactType;
    mimeType: string;
    sizeBytes: number;
  }>;
}

export function summarizeCollectedOutput(validated: ValidatedOutput): CollectedOutputSummary {
  return {
    manifest: validated.manifest,
    artifacts: validated.artifacts,
    inventory: validated.artifacts.map((artifact) => ({
      relativePath: artifact.relativePath,
      type: artifact.type,
      mimeType: artifact.mimeType,
      sizeBytes: artifact.sizeBytes,
    })),
  };
}

/**
 * Save oversized MCP output under the workspace so the model can read it back.
 *
 * The filename carries a timestamp and a per-harness counter: two long tool results in the
 * same millisecond must not overwrite each other, and the extension stays inert on disk.
 */
export function createWorkspaceOutputSaver(
  workspaceDir: string,
  options: { prefix?: string } = {},
): McpOutputSaver {
  const dir = join(workspaceDir, MCP_OUTPUT_DIR_NAME);
  const prefix = options.prefix ?? 'mcp-output';
  let sequence = 0;
  return async (data, extension) => {
    await mkdir(dir, { recursive: true });
    sequence += 1;
    const safeExtension = /^\.[A-Za-z0-9]{1,8}$/u.test(extension) ? extension : '.txt';
    const filePath = join(
      dir,
      `${prefix}-${String(Date.now())}-${String(sequence)}${safeExtension}`,
    );
    await writeFile(filePath, data);
    return filePath;
  };
}

function lastAssistantText(messages: readonly AgentMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || message.role !== 'assistant') continue;
    const parts: string[] = [];
    for (const block of message.content) {
      if (block.type === 'text') parts.push(block.text);
    }
    return parts.join('');
  }
  return '';
}

/**
 * Extract the real failure reason from an agent transcript when a Skill finishes without
 * producing `/workspace/output/manifest.json`.
 *
 * `pi-agent-core` records a stream/proxy error on the final assistant message rather than
 * throwing from `agent.prompt()`, and a model that hits a tool error (such as an upstream
 * image 554) often explains why it stopped instead of writing a manifest. Without inspecting
 * the transcript, `collectOutput()` hides both behind `ENOENT: output/manifest.json`.
 */
export function diagnoseRunFailure(
  messages: readonly AgentMessage[],
  sinceIndex = 0,
): {
  streamError?: string;
  toolError?: string;
  assistantText?: string;
} {
  let streamError: string | undefined;
  let toolError: string | undefined;
  let assistantText: string | undefined;
  const start = Math.max(0, Math.floor(sinceIndex));

  for (let index = messages.length - 1; index >= start; index -= 1) {
    const message = messages[index];
    if (message === undefined) continue;
    if (message.role === 'assistant') {
      if (streamError === undefined && message.stopReason === 'error' && message.errorMessage) {
        streamError = message.errorMessage;
      }
      if (assistantText === undefined) {
        const text = message.content
          .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
          .map((block) => block.text)
          .join('')
          .trim();
        if (text !== '') assistantText = text;
      }
    } else if (message.role === 'toolResult' && message.isError && toolError === undefined) {
      const text = message.content
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join('')
        .trim();
      if (text !== '') toolError = text;
    }
  }

  return {
    ...(streamError === undefined ? {} : { streamError }),
    ...(toolError === undefined ? {} : { toolError }),
    ...(assistantText === undefined ? {} : { assistantText }),
  };
}
