import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolResultMessage } from '@earendil-works/pi-ai';

/**
 * Request-time context folding for the harness (Issue #30 §1.1.4).
 *
 * A long browser step accumulates dozens of full snapshots/extracts/screenshots in the
 * transcript, and every later model request re-sends all of them. `pi-agent-core` exposes
 * `transformContext` as a *pure projection* applied before each model request — it never
 * mutates `agent.state.messages`, so `measureMetrics`, `diagnoseRunFailure` and the
 * no-progress guard's fingerprints keep seeing the full history. Only the model-facing view
 * of old tool results shrinks.
 *
 * Rules (deterministic, no extra model call):
 *
 * - Only the last `keepRecentTurns` assistant turns and the last `keepRecentToolResults`
 *   tool results stay verbatim; anything older is a fold candidate.
 * - Candidates are `browser_snapshot` / `browser_extract` / `browser_screenshot` (bare or
 *   `mcp__browser__*`) whose text is at least 2,000 characters, plus an old screenshot that
 *   still carries an image block (its base64 is the bulk of the payload), and optionally
 *   `read_file` outputs of at least 4,000 characters.
 * - The replacement is one compact text block (marker, tool name, url/title, first line up
 *   to 160 chars, original length, JSON top-level keys, and a pointer to the original saved
 *   under `mcp-output/folded-*.txt`). Image blocks are dropped.
 * - Only `toolResult.content` is replaced. `role`, `toolCallId`, `toolName`, `timestamp`,
 *   `isError`, `details` and every other message (assistant `toolCall` blocks, system, user,
 *   steer) are untouched, so tool_use/tool_result pairing can never break.
 * - Folding is idempotent: already-folded content (marker) is skipped, and a per-harness
 *   `cache` of `toolCallId -> saved path` stops repeat projections from writing the file
 *   again. Any failure returns the messages unchanged (`transformContext` must not throw).
 */

/** Marker at the start of a folded tool result; also the idempotency check. */
export const FOLDED_MARKER = '[secondloop:folded]';

/** How many trailing assistant turns stay verbatim. */
export const DEFAULT_KEEP_RECENT_TURNS = 4;
/** How many trailing tool results stay verbatim regardless of turn count. */
export const DEFAULT_KEEP_RECENT_TOOL_RESULTS = 6;

/** Minimum text length before a browser tool result is worth folding. */
export const BROWSER_FOLD_MIN_CHARS = 2_000;
/** Minimum text length before a `read_file` result is worth folding. */
export const READ_FILE_FOLD_MIN_CHARS = 4_000;

/** Same shape as `pi-mcp`'s `McpOutputSaver`; returns the path the original was saved to. */
export type FoldOutputSaver = (data: string, extension: string) => Promise<string>;

export interface FoldOldToolOutputsOptions {
  /** Saves the original text so the model can read it back with `read_file`. */
  saveOutput?: FoldOutputSaver;
  /** Per-harness `toolCallId -> saved path` cache, so repeat projections write once. */
  cache?: Map<string, string>;
  keepRecentTurns?: number;
  keepRecentToolResults?: number;
  /** Fold old `read_file` outputs too (default true, threshold 4,000 chars). */
  foldReadFile?: boolean;
  browserMinChars?: number;
  readFileMinChars?: number;
}

const FOLDABLE_TOOL_NAMES = new Set([
  'browser_snapshot',
  'browser_extract',
  'browser_screenshot',
  'read_file',
]);

function bareToolName(name: string): string {
  return name.startsWith('mcp__') ? name.slice(name.lastIndexOf('__') + 2) : name;
}

/** The minimum text length for folding this tool, or undefined when it is never folded. */
function foldThresholdFor(
  bareName: string,
  options: FoldOldToolOutputsOptions,
): number | undefined {
  switch (bareName) {
    case 'browser_snapshot':
    case 'browser_extract':
    case 'browser_screenshot':
      return options.browserMinChars ?? BROWSER_FOLD_MIN_CHARS;
    case 'read_file':
      return options.foldReadFile === false
        ? undefined
        : (options.readFileMinChars ?? READ_FILE_FOLD_MIN_CHARS);
    default:
      return undefined;
  }
}

/** Concatenated text blocks of a tool result's content. */
function textOfContent(content: readonly unknown[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      parts.push(String((block as { text?: unknown }).text ?? ''));
    }
  }
  return parts.join('\n');
}

/** Whether the result already carries a folded summary (idempotency marker). */
function isAlreadyFolded(message: ToolResultMessage): boolean {
  for (const block of message.content) {
    if (block.type === 'text') return block.text.startsWith(FOLDED_MARKER);
  }
  return false;
}

/** The first index of the trailing window that stays verbatim (0 when the window covers all). */
function recentWindowStart(
  messages: readonly AgentMessage[],
  role: 'assistant' | 'toolResult',
  count: number,
): number {
  if (count <= 0) return messages.length;
  let seen = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role !== role) continue;
    seen += 1;
    if (seen >= count) return index;
  }
  return 0;
}

interface ParsedSummaryFields {
  url?: string;
  title?: string;
  keys?: string[];
}

/** Best-effort whitelist fields from a JSON tool result; never throws. */
function describeJson(text: string): ParsedSummaryFields {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const fields: ParsedSummaryFields = {};
    if (typeof record['url'] === 'string') fields.url = record['url'];
    if (typeof record['title'] === 'string') fields.title = record['title'];
    const keys = Object.keys(record);
    if (keys.length > 0) fields.keys = keys.slice(0, 24);
    return fields;
  } catch {
    return {};
  }
}

/** The first non-empty line, capped at 160 characters. */
function firstLineSummary(text: string): string {
  const line = text
    .split('\n')
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate !== '');
  if (line === undefined) return '';
  return line.length > 160 ? `${line.slice(0, 160)}…` : line;
}

function buildFoldedSummary(params: {
  toolName: string;
  text: string;
  imageChars: number;
  savedPath?: string;
}): string {
  const { toolName, text, imageChars, savedPath } = params;
  const lines: string[] = [`${FOLDED_MARKER} 旧轮次工具输出已折叠（仅保留摘要）`];
  lines.push(`tool: ${toolName}`);
  const json = describeJson(text);
  if (json.url !== undefined) lines.push(`url: ${json.url}`);
  if (json.title !== undefined) lines.push(`title: ${json.title}`);
  lines.push(`原始长度: ${String(text.length)} 字符`);
  const firstLine = firstLineSummary(text);
  if (firstLine !== '') lines.push(`首行: ${firstLine}`);
  if (json.keys !== undefined) lines.push(`结构: ${json.keys.join(', ')}`);
  if (imageChars > 0) lines.push(`图片: 已丢弃（旧轮次，原始 base64 ${String(imageChars)} 字符）`);
  if (savedPath !== undefined && savedPath !== '') {
    lines.push(`全文: ${savedPath}（需要细节时用 read_file 读取）`);
  }
  return lines.join('\n');
}

/**
 * Fold old, oversized tool outputs in a *projected* transcript.
 *
 * Pure with respect to its inputs: the input messages and their content blocks are never
 * mutated, and any failure returns the messages unchanged.
 */
export async function foldOldToolOutputs(
  messages: readonly AgentMessage[],
  options: FoldOldToolOutputsOptions = {},
): Promise<AgentMessage[]> {
  try {
    const keepRecentTurns = options.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS;
    const keepRecentToolResults =
      options.keepRecentToolResults ?? DEFAULT_KEEP_RECENT_TOOL_RESULTS;
    const turnStart = recentWindowStart(messages, 'assistant', keepRecentTurns);
    const toolResultStart = recentWindowStart(messages, 'toolResult', keepRecentToolResults);
    const foldBefore = Math.min(turnStart, toolResultStart);
    if (foldBefore <= 0) return messages.slice();

    const out: AgentMessage[] = messages.slice();
    for (let index = 0; index < foldBefore; index += 1) {
      const message = messages[index];
      if (message === undefined || message.role !== 'toolResult') continue;
      try {
        const folded = await foldOneToolResult(message, options);
        if (folded !== undefined) out[index] = folded;
      } catch {
        // A single unparseable/unsaveable result must not stop the others or the request.
      }
    }
    return out;
  } catch {
    return messages.slice();
  }
}

async function foldOneToolResult(
  message: ToolResultMessage,
  options: FoldOldToolOutputsOptions,
): Promise<ToolResultMessage | undefined> {
  if (isAlreadyFolded(message)) return undefined;
  const bare = bareToolName(message.toolName);
  if (!FOLDABLE_TOOL_NAMES.has(bare)) return undefined;
  const threshold = foldThresholdFor(bare, options);
  if (threshold === undefined) return undefined;

  const text = textOfContent(message.content);
  let imageChars = 0;
  for (const block of message.content) {
    if (block.type === 'image') imageChars += block.data.length;
  }
  // An old screenshot with an image block is folded even when its text metadata is short:
  // the base64 image is the bulk of the payload and there is no other way to drop it.
  if (text.length < threshold && imageChars === 0) return undefined;

  let savedPath = savedPathFromDetails(message);
  if (savedPath === undefined) savedPath = options.cache?.get(message.toolCallId);
  if (savedPath === undefined && options.saveOutput !== undefined && text !== '') {
    try {
      savedPath = await options.saveOutput(text, '.txt');
      options.cache?.set(message.toolCallId, savedPath);
    } catch {
      // Disk failure degrades to a pointer-less summary; folding still shrinks the prompt.
      savedPath = undefined;
    }
  }

  const summary = buildFoldedSummary({
    toolName: message.toolName,
    text,
    imageChars,
    ...(savedPath === undefined ? {} : { savedPath }),
  });
  return {
    ...message,
    content: [{ type: 'text', text: summary }],
  };
}

/** An oversized result already saved by `pi-mcp` carries its path in `details`. */
function savedPathFromDetails(message: ToolResultMessage): string | undefined {
  const details = message.details;
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const path = (details as Record<string, unknown>)['fullOutputPath'];
  return typeof path === 'string' && path !== '' ? path : undefined;
}
