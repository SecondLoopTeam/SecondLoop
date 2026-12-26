import type { CanvasStreamEvent, LiveLogEntry } from '@secondloop/core';
import { toolActionSummary } from '@secondloop/ui-canvas';

/**
 * Build the Live Watch log from a running step's stream (Issue #25 Cap4).
 *
 * The overlay and the right-hand execution-record drawer share this shape and are both
 * derived from the same `canvas_events` stream, so there is no second channel: this is a pure
 * projection, not a new source of truth. The Live Watch consumes the tail; the projection
 * keeps only the tool lifecycle (`tool_start` / `tool_end`) plus the coarse phase the model
 * reported, so high-frequency pure-noise status frames never reach the list.
 *
 * This is a wiring seam only: real, de-identified Chinese failure reasons and noise filtering
 * are layered on by the UI (P4), which reads `status` / `summaryZh` / `detailZh` from here.
 */

/** Coarse model phases (already emitted on `assistant_delta`) rendered in plain Chinese. */
const PHASE_LABELS: Record<string, string> = {
  analyzing: '分析中',
  generating: '生成中',
  tool_call: '执行操作',
  waiting_human: '等待人工',
};

const DEFAULT_PHASE = '执行中';

function readString(payload: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function phaseLabel(token: string | undefined): string {
  if (token === undefined) return DEFAULT_PHASE;
  return PHASE_LABELS[token] ?? token;
}

/**
 * Remove engineering tokens (CSS selectors, element refs, local/workspace paths, HTML tags)
 * before any detail reaches an operator-facing row (Issue #25 P1#5).
 *
 * Playwright diagnostics keep their method/timeout wording (`page.click: Timeout 10000ms
 * exceeded`) so `describeRunError` can still classify them, while the selector/ref payload
 * inside `locator(...)`, attribute selectors and resolved element markup is redacted.
 */
function sanitizeDetail(raw: string): string | undefined {
  let text = raw.replace(/\r\n?/g, '\n').trim();
  if (text === '') return undefined;

  // URLs (and gateway goto summaries like `www.host/path`) are operator-facing, not paths or
  // selectors; park them behind tokens so the leak scrubbers below leave them untouched.
  const urls: string[] = [];
  text = text.replace(
    /(?:[a-z][a-z0-9+.-]*:\/\/\S+)|(?:\b[\w-]+(?:\.[\w-]+)+\/\S*)/gi,
    (match) => {
      const token = `__URL_${String(urls.length)}__`;
      urls.push(match);
      return token;
    },
  );

  text = text.replace(/\blocator\(\s*['"`][^'"`\n]*['"`]\s*\)/gi, 'locator(页面元素)');
  text = text.replace(/\blocator\(\s*[^)\n]*\)/gi, 'locator(页面元素)');
  text = text.replace(/\[[^\]\n]{1,200}\]/g, ' 页面元素 ');
  text = text.replace(/<[^>\n]{1,200}>/g, '页面元素');
  text = text.replace(/\b(?:data-sl-ref|ref)\s*[=:]\s*['"]?[\w-]+['"]?/gi, '元素');
  text = text.replace(/\be\d+\b/g, '页面元素');
  // Standalone `.class` / `#id` selectors; Playwright method calls (`page.click`) start with a
  // letter and are excluded by the compound-selector lookahead below.
  text = text.replace(/(^|[\s：:(（"'`])[.#][A-Za-z_][\w-]*/g, '$1页面元素');
  text = text.replace(
    /\b(?!(?:page|locator|elementHandle|frame)\b)[A-Za-z][\w-]*(?:[.#][\w-]+)+\b/g,
    '页面元素',
  );

  // Locally absolute paths, then workspace-relative paths.
  text = text.replace(/(?<![:/\w])\/(?:[\w.@+-]+\/)+[\w.@+-]+/g, '[本机路径]');
  text = text.replace(
    /(^|[\s(（])(?:workspace|input|output|upstream|mcp-output|control)\/[\w./@+-]+/gi,
    '$1[工作区路径]',
  );

  text = text
    .replace(/(?:页面元素\s*){2,}/g, '页面元素')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
  for (const [index, url] of urls.entries()) {
    text = text.replace(`__URL_${String(index)}__`, url);
  }
  return text === '' ? undefined : text;
}

interface OpenToolRow {
  index: number;
  tool: string;
  callId?: string;
}

/** The bare scroll tool name the gateway emits (tolerate an MCP-qualified name too). */
function isBrowserScrollTool(name: string): boolean {
  return name === 'browser_scroll' || name.endsWith('__browser_scroll');
}

/**
 * A successful scroll's `end` event already carries a truthful, desensitized Chinese result
 * summary in `detail` (real displacement / already-at-boundary / not-moved reason). Surface
 * exactly that for `browser_scroll`, and nothing else: any other tool, a failed call (handled
 * by the failure path), or the legacy static action label (no result keywords) returns
 * undefined so a legacy event never adds a duplicate line.
 */
export function scrollResultDetailZh(
  toolName: string,
  payload: Record<string, unknown>,
  failed: boolean,
): string | undefined {
  if (failed || !isBrowserScrollTool(toolName)) return undefined;
  const raw = readString(payload, ['detail']);
  if (raw === undefined) return undefined;
  const sanitized = sanitizeDetail(raw);
  if (sanitized === undefined || !/(?:位移|未滚动|滚动边界|不可滚动)/u.test(sanitized)) {
    return undefined;
  }
  return sanitized;
}

/**
 * Project one node's `canvas_events` into display-ready {@link LiveLogEntry} rows.
 *
 * `nodeId` is the *artifact* node the events were published against, matching how the canvas
 * derives per-node streams. Events for other nodes are ignored so a run-wide event list can
 * be handed in directly.
 */
export function buildRunLog(
  events: readonly CanvasStreamEvent[],
  nodeId: string,
): LiveLogEntry[] {
  const entries: LiveLogEntry[] = [];
  // Rows whose `tool_start` has not been closed by a matching `tool_end` yet. A call id is the
  // exact key when present; non-browser events omit it, so the latest open row with the same
  // tool name is the fallback (Issue #25 P0#4).
  const openRows: OpenToolRow[] = [];
  let phase = DEFAULT_PHASE;

  for (const event of events) {
    if (event.nodeId !== nodeId) continue;

    if (event.kind === 'assistant_delta') {
      const token = readString(event.payload, ['phase']);
      if (token !== undefined) phase = phaseLabel(token);
      continue;
    }

    if (event.kind === 'vision_downgraded') {
      // Issue #25 Cap1: the runtime fell back from images to structured text. Surface the
      // reason as its own `降级` row so the Live Watch log shows it beside the tool actions.
      const reason = readString(event.payload, ['reason']);
      if (reason !== undefined) {
        entries.push({ ts: event.ts, phase: '降级', status: 'ok', summaryZh: reason });
      }
      continue;
    }

    if (event.kind === 'tool_start') {
      const tool = readString(event.payload, ['toolName', 'name', 'tool']) ?? 'tool';
      const explicitId = readString(event.payload, ['toolCallId', 'id']);
      const rawDetail = readString(event.payload, ['detail', 'message', 'progress']);
      const path = readString(event.payload, ['path']);
      const rawSummaryDetail = rawDetail ?? path;
      let summaryZh = toolActionSummary(tool, rawSummaryDetail);
      if (rawDetail !== undefined) {
        const sanitized = sanitizeDetail(rawDetail);
        // A Chinese gateway detail passes through `toolActionSummary` verbatim; if it carried a
        // selector/ref/path, recompute the summary from the sanitized text. A raw path detail
        // was already turned into the Chinese action label above, so leave that label alone.
        if (summaryZh === rawDetail && sanitized !== rawDetail) {
          summaryZh = toolActionSummary(tool, sanitized);
        }
      }
      entries.push({
        ts: event.ts,
        phase,
        tool,
        // A start is not yet a failure; a matching failed `tool_end` flips this to `fail`.
        status: 'ok',
        summaryZh,
      });
      openRows.push({
        index: entries.length - 1,
        tool,
        ...(explicitId === undefined ? {} : { callId: explicitId }),
      });
      continue;
    }

    if (event.kind === 'tool_end') {
      const toolName = readString(event.payload, ['toolName', 'name', 'tool']) ?? 'tool';
      const toolCallId = readString(event.payload, ['toolCallId', 'id']);
      // Find the matching open row: exact call id first, then the latest unclosed row of the
      // same tool (non-browser tool events never carry a call id).
      let openIndex = -1;
      for (let i = openRows.length - 1; i >= 0; i -= 1) {
        const row = openRows[i];
        if (row === undefined) continue;
        if (toolCallId !== undefined) {
          if (row.callId === toolCallId && (toolName === 'tool' || row.tool === toolName)) {
            openIndex = i;
            break;
          }
        } else if (row.tool === toolName) {
          openIndex = i;
          break;
        }
      }
      const failed =
        readString(event.payload, ['status']) === 'failed' || event.payload['ok'] === false;
      const rawReason = failed
        ? readString(event.payload, ['error', 'detail', 'message'])
        : undefined;
      const reason = rawReason === undefined ? undefined : sanitizeDetail(rawReason);
      // A successful scroll shows its real result (moved / at boundary / not moved); this is
      // undefined for every other tool and for a legacy static label, so nothing else changes.
      const scrollDetail = scrollResultDetailZh(toolName, event.payload, failed);
      if (openIndex >= 0) {
        const open = openRows[openIndex];
        openRows.splice(openIndex, 1);
        if (open !== undefined) {
          const existing = entries[open.index];
          if (existing !== undefined) {
            entries[open.index] = {
              ...existing,
              status: failed ? 'fail' : 'ok',
              ...(failed && reason !== undefined ? { detailZh: reason } : {}),
              ...(scrollDetail !== undefined && scrollDetail !== existing.summaryZh
                ? { detailZh: scrollDetail }
                : {}),
            };
          }
        }
        continue;
      }
      // No matching start (e.g. the log began mid-call): never drop a real failure, and still
      // surface a successful scroll's result.
      if (failed) {
        entries.push({
          ts: event.ts,
          phase,
          tool: toolName,
          status: 'fail',
          summaryZh: toolActionSummary(toolName),
          ...(reason === undefined ? {} : { detailZh: reason }),
        });
      } else if (scrollDetail !== undefined) {
        entries.push({
          ts: event.ts,
          phase,
          tool: toolName,
          status: 'ok',
          summaryZh: toolActionSummary(toolName),
          detailZh: scrollDetail,
        });
      }
    }
  }

  return entries;
}
