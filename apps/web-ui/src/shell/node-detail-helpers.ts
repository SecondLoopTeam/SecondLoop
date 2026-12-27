import type {
  ArtifactNode,
  CanvasStreamEvent,
  GraphIR,
  GraphNode,
  LightTransformOp,
  RunView,
  SkillSummary,
  SourceAttachment,
  StepNode,
} from '@secondloop/core';
import { describeRunError, errorLooksLikeModelConfig } from '@secondloop/ui-canvas';
import { scrollResultDetailZh } from './run-log.js';

/** The subset of a usage report the drawer prints; both the run view and a stream carry it. */
export interface UsageLike {
  durationMs?: number;
  /** Pre-summed token total (the card's `NodeUsage` shape). */
  tokens?: number;
  /** Raw server `UsageReport` parts, present when the drawer reads the run view directly. */
  promptTokens?: number;
  completionTokens?: number;
  estimatedCostUsdMicros?: number;
}

/**
 * Pure helpers behind the unified node drawer.
 *
 * Everything here is a value in / value out function so the drawer's behaviour — which
 * nodes an edge links, how a run status reads in Chinese, how a raw event becomes a human
 * timeline line — can be tested without a DOM. The component only lays these out.
 */

/* ------------------------------------------------------------------ *
 * Run status
 * ------------------------------------------------------------------ */

export type StepStatusKey =
  | 'ready'
  | 'running'
  | 'waiting_approval'
  | 'needs_login'
  | 'succeeded'
  | 'failed'
  | 'aborted'
  | 'skipped';

/** The Chinese pill the step drawer's header and overview print. */
export const STEP_STATUS_LABEL: Record<StepStatusKey, string> = {
  ready: '等待中',
  running: '运行中',
  waiting_approval: '待确认',
  needs_login: '待确认',
  succeeded: '已完成',
  failed: '失败',
  aborted: '已中止',
  skipped: '已跳过',
};

/**
 * Fold the raw run state and a live browser-login checkpoint into one status key.
 *
 * A `browser_login` checkpoint parks the step in `waiting_approval`, but the operator's
 * question there is "log in", not "confirm", so it gets its own key. The live checkpoint
 * wins over the run view because the view may lag the stream by one refetch.
 */
export function stepStatusKey(
  state: string | undefined,
  opts: { loginWaiting?: boolean } = {},
): StepStatusKey {
  if (opts.loginWaiting === true) return 'needs_login';
  switch (state) {
    case 'running':
      return 'running';
    case 'waiting_approval':
      return 'waiting_approval';
    case 'succeeded':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'aborted':
      // An operator-initiated stop is not a failure: the step did what it was told. Folding it
      // into `failed` painted it red and made the drawer say 失败, so it gets its own key and a
      // neutral/amber badge (Issue #25 UX R1).
      return 'aborted';
    case 'skipped':
      return 'skipped';
    default:
      return 'ready';
  }
}

/* ------------------------------------------------------------------ *
 * Graph links
 * ------------------------------------------------------------------ */

export function isArtifact(node: GraphNode | undefined): node is ArtifactNode {
  return node?.nodeType === 'artifact';
}

export function isStep(node: GraphNode | undefined): node is StepNode {
  return node?.nodeType === 'step';
}

/** Artifact nodes whose data feeds directly into this step ("输入"). */
export function upstreamArtifactsOf(graph: GraphIR, stepId: string): ArtifactNode[] {
  const ids = graph.edges
    .filter((edge) => edge.direction === 'artifact_to_step' && edge.target === stepId)
    .map((edge) => edge.source);
  return ids
    .map((id) => graph.nodes.find((node) => node.id === id))
    .filter((node): node is ArtifactNode => isArtifact(node));
}

/** Artifact nodes this step produces directly ("产出"). */
export function downstreamArtifactsOf(graph: GraphIR, stepId: string): ArtifactNode[] {
  const ids = graph.edges
    .filter((edge) => edge.direction === 'step_to_artifact' && edge.source === stepId)
    .map((edge) => edge.target);
  return ids
    .map((id) => graph.nodes.find((node) => node.id === id))
    .filter((node): node is ArtifactNode => isArtifact(node));
}

/** The step that produced an artifact, along the step→artifact edge. */
export function producerStepOf(graph: GraphIR, artifactId: string): StepNode | undefined {
  const edge = graph.edges.find(
    (candidate) => candidate.direction === 'step_to_artifact' && candidate.target === artifactId,
  );
  if (edge === undefined) return undefined;
  const node = graph.nodes.find((candidate) => candidate.id === edge.source);
  return isStep(node) ? node : undefined;
}

/** Steps that consume an artifact ("下游"). */
export function consumerStepsOf(graph: GraphIR, artifactId: string): StepNode[] {
  const ids = graph.edges
    .filter((edge) => edge.direction === 'artifact_to_step' && edge.source === artifactId)
    .map((edge) => edge.target);
  return ids
    .map((id) => graph.nodes.find((node) => node.id === id))
    .filter((node): node is StepNode => isStep(node));
}

/** Artifact ids a step produces; the trace of a step also lands on these ids. */
/**
 * Whether the backend treats this node as an approval point. Mirrors routes.ts:1677-1699:
 * for a step it checks only the artifact of the first `data` step_to_artifact edge; for an
 * artifact node it checks that artifact itself. Multiple outputs and non-data edges must not
 * turn a step into an approval point (Issue #159 R2 P2-7).
 */
export function isApprovalPoint(graph: GraphIR, nodeId: string): boolean {
  const addressed = graph.nodes.find((node) => node.id === nodeId);
  if (addressed === undefined) return false;
  if (addressed.nodeType === 'artifact') return addressed.requiresApproval === true;
  const outputEdge = graph.edges.find(
    (edge) =>
      edge.source === nodeId &&
      edge.direction === 'step_to_artifact' &&
      edge.kind === 'data',
  );
  if (outputEdge === undefined) return false;
  const output = graph.nodes.find((node) => node.id === outputEdge.target);
  return output?.nodeType === 'artifact' && output.requiresApproval === true;
}

export function producedArtifactIdsOf(graph: GraphIR, stepId: string): string[] {
  return graph.edges
    .filter((edge) => edge.direction === 'step_to_artifact' && edge.source === stepId)
    .map((edge) => edge.target);
}

/* ------------------------------------------------------------------ *
 * Source / description labels
 * ------------------------------------------------------------------ */

/** The three builtin light transforms, spelled in Chinese for a select. */
export const TRANSFORM_OP_LABEL: Record<LightTransformOp, string> = {
  extract_fields: '提取字段',
  merge_inputs: '合并输入',
  format_transform: '格式转换',
};

export const TRANSFORM_OPS: readonly LightTransformOp[] = [
  'extract_fields',
  'merge_inputs',
  'format_transform',
];

/** The safe default op when a light step switches to builtin without a valid one. */
export const DEFAULT_TRANSFORM_OP: LightTransformOp = 'format_transform';

const DEFAULT_SKILL_OBJECTIVE = "Complete the operator's web task and organize the results.";

function plainChineseCopy(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const cleaned = value
    .replace(/\/workspace\/[^\s，。；：、]*/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned === '' || !/[\u4e00-\u9fff]/u.test(cleaned)) return undefined;
  return cleaned;
}

/**
 * One sentence describing what a step is for.
 *
 * Chinese skill description first, then a non-default Chinese objective, else a friendly
 * Chinese fallback — never the raw English `browser-agent` prompt or a `/workspace/...` path.
 */
export function stepPurpose(node: StepNode, skill: SkillSummary | undefined): string {
  if (node.kind === 'mcp') {
    return '这一步会直接调用所选 MCP 服务器的工具并输出结果，不消耗大模型 Token。';
  }
  if (node.kind === 'light') {
    const prompt = plainChineseCopy(node.lightSpec?.prompt?.trim());
    if (prompt !== undefined) return prompt;
    if (node.lightSpec?.mode === 'builtin_transform') {
      const op = node.lightSpec.transformOp ?? DEFAULT_TRANSFORM_OP;
      return `按内置变换「${TRANSFORM_OP_LABEL[op]}」直接处理上游输入，无需模型。`;
    }
    return '这一步用一条轻量提示词处理上游输入。';
  }
  const description = plainChineseCopy(skill?.description?.trim());
  const objectiveRaw = node.config?.['objective'];
  const objective =
    typeof objectiveRaw === 'string' && objectiveRaw.trim() !== DEFAULT_SKILL_OBJECTIVE
      ? plainChineseCopy(objectiveRaw.trim())
      : undefined;
  const summary = description ?? objective;
  const mountCount = node.mcpServers?.length ?? 0;
  if (node.kind === 'skill' && mountCount > 0) {
    const mcpNote = `已挂载 ${String(mountCount)} 个 MCP 服务器，运行时按需组合调用这些服务器的工具`;
    if (summary !== undefined) {
      return `${summary}（自主技能步骤，${mcpNote}）`;
    }
    return `这一步是自主技能步骤，${mcpNote}完成任务。`;
  }
  if (summary !== undefined) return summary;
  return '这一步使用技能包处理上游输入并产出结果。';
}

/* ------------------------------------------------------------------ *
 * Usage formatting
 * ------------------------------------------------------------------ */

/** A wall-clock duration in Chinese: `12.4 秒`, `840 毫秒`, `1 分 05 秒`. */
export function formatDurationZh(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '—';
  if (durationMs < 1000) return `${String(Math.round(durationMs))} 毫秒`;
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)} 秒`;
  const minutes = Math.floor(durationMs / 60_000);
  const seconds = Math.round((durationMs % 60_000) / 1000);
  return `${String(minutes)} 分 ${String(seconds).padStart(2, '0')} 秒`;
}

/** Micro-dollars to a readable amount; sub-cent costs keep four decimals. */
export function formatCostZh(micros: number): string {
  if (!Number.isFinite(micros) || micros < 0) return '—';
  const usd = micros / 1_000_000;
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/**
 * "耗时 12.4 秒 · 1,234 Token · 费用 $0.03", omitting whatever the node did not report.
 *
 * Never invents a zero: a step that did not report a measurement should read as a shorter
 * line, not as a claim that it took no time.
 */
export function usageLine(usage: UsageLike | undefined): string {
  if (usage === undefined) return '';
  const parts: string[] = [];
  if (usage.durationMs !== undefined) parts.push(`耗时 ${formatDurationZh(usage.durationMs)}`);
  // Prefer the real accumulated total when a card-shaped `tokens` is present; otherwise fall
  // back to the server report's two halves. The drawer's overview reads the *run view*, which
  // carries `promptTokens`/`completionTokens` (no `tokens`), so reading only `tokens` dropped
  // the count entirely after a refresh — the exact bug `p23-execution-log` caught.
  const tokens =
    usage.tokens ??
    (usage.promptTokens === undefined && usage.completionTokens === undefined
      ? undefined
      : (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0));
  if (tokens !== undefined) parts.push(`${tokens.toLocaleString('zh-CN')} Token`);
  if (usage.estimatedCostUsdMicros !== undefined) {
    parts.push(`费用 ${formatCostZh(usage.estimatedCostUsdMicros)}`);
  }
  return parts.join(' · ');
}

/* ------------------------------------------------------------------ *
 * Trace timeline
 * ------------------------------------------------------------------ */

export type TimelineTone = 'info' | 'success' | 'error' | 'wait';

export interface TimelineEntry {
  seq: number;
  title: string;
  detail?: string;
  /** A redacted tool-result summary shown as a collapsible under the action line (WP-A1). */
  toolResultSummary?: string;
  tone: TimelineTone;
}

/** A tool's raw English name folded into what it did, never echoed verbatim. */
function toolTitle(name: string): string {
  const lower = name.toLowerCase();
  // Specific actions first: a broad `/browser/` test used to swallow every browser tool and
  // report it as "打开网页", so snapshot/click/fill/extract all looked like navigation.
  //
  // Sandbox-local tools (Issue #23 WP5) never pass through the browser gateway; without
  // these the execution log fell back to the vague "调用工具" and the operator could not
  // tell a read from a write from a control poll. They are matched before the broad
  // `save|write` tail so `write_file` reads as "保存中间结果", not "保存产出".
  if (/read_file|read_input|read_attachment|load_input|read_text/.test(lower)) return '读取输入内容';
  if (/write_file|save_file|save_intermediate|write_output|write_text/.test(lower)) return '保存中间结果';
  if (/copy_file|move_file|rename_file|copy_asset/.test(lower)) return '整理输出文件';
  if (/check_control|check_instructions|poll_control|wait_control/.test(lower)) return '检查人工指令';
  if (/list_files|list_dir|list_directory|(?:^|_)glob(?:$|_)/.test(lower)) return '查看文件列表';
  if (/run_shell|exec_command|run_command|(?:^|_)bash(?:$|_)/.test(lower)) return '执行命令';
  if (/request_sensitive_action|sensitive_action/.test(lower)) return '请求确认高危操作';
  if (/request_local_network_access|local_network_access/.test(lower)) return '请求本地地址授权';
  if (/request_human_login|human_login|human-login/.test(lower)) return '请求人工登录';
  if (/screenshot|capture/.test(lower)) return '查看页面截图';
  if (/snapshot|inspect/.test(lower)) return '检查页面';
  if (/extract|scrape|crawl|read_page/.test(lower)) return '提取网页信息';
  if (/(?:^|_)(?:switch_tab|tabs?)(?:$|_)/.test(lower)) return '切换标签页';
  if (/scroll/.test(lower)) return '滚动页面';
  if (/press_key|keypress/.test(lower)) return '按下按键';
  if (/hover/.test(lower)) return '悬停';
  if (/select/.test(lower)) return '下拉选择';
  if (/(?:^|_)back(?:$|_)/.test(lower)) return '后退';
  if (/(?:^|_)forward(?:$|_)/.test(lower)) return '前进';
  if (/(?:^|_)wait(?:$|_)/.test(lower)) return '等待页面';
  if (/click|tap/.test(lower)) return '点击页面元素';
  if (/fill|type|input/.test(lower)) return '填写页面表单';
  if (/goto|navigat|open_page|visit/.test(lower)) return '打开网页';
  if (/image|draw|diffus|generate_pic/.test(lower)) return '生成图片';
  if (/search/.test(lower)) return '搜索资料';
  if (/save|write|store|upload|persist/.test(lower)) return '保存产出';
  return '调用工具';
}

/**
 * Chinese labels for the English enum tokens the browser gateway may still put in a tool
 * detail (legacy payloads or a newer gateway that has not localised a mode yet). Keeping the
 * mapping here means the execution log never leaks `down` / `networkidle` / `table_json`.
 */
const TOOL_ENUM_ZH: Record<string, string> = {
  down: '向下',
  up: '向上',
  top: '回到顶部',
  bottom: '到底部',
  selector: '元素出现',
  text: '文本出现',
  networkidle: '网络空闲',
  timeout: '固定时长',
  table_json: '表格数据',
  markdown: '正文文本',
  links: '页面链接',
  structured: '结构化数据',
  load: '页面加载完成',
  domcontentloaded: '文档解析完成',
  commit: '导航提交',
  Enter: '回车键',
  Escape: '退出键',
  Tab: '制表键',
  Backspace: '退格键',
  Delete: '删除键',
  ArrowUp: '上方向键',
  ArrowDown: '下方向键',
  ArrowLeft: '左方向键',
  ArrowRight: '右方向键',
};

function lookupEnumZh(token: string): string | undefined {
  return TOOL_ENUM_ZH[token] ?? TOOL_ENUM_ZH[token.toLowerCase()];
}

/**
 * Localise a tool detail line at the rendering boundary.
 *
 * A raw tool name (`browser_scroll`) or an English enum token is replaced with Chinese; a
 * detail that already reads as Chinese (host/path/ref/selector included) passes through.
 */
export function translateToolDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined;
  let text = detail.trim();
  if (text === '') return undefined;
  if (/^(?:mcp__)?(?:browser_|request_)[a-z_]+$/u.test(text)) return undefined;
  const exact = lookupEnumZh(text);
  if (exact !== undefined) return exact;
  text = text.replace(/[（(]([^（）()]+)[）)]/gu, (match, inner: string) => {
    const zh = lookupEnumZh(inner.trim());
    return zh === undefined ? match : `（${zh}）`;
  });
  text = text.replace(/^按下按键\s+(\S+)$/u, (match, key: string) => {
    const zh = lookupEnumZh(key);
    return zh === undefined ? match : `按下按键 ${zh}`;
  });
  // Strip any raw tool identifier that slipped into a detail string.
  text = text
    .replace(
      /\b(?:browser_[a-z_]+|request_(?:human_login|sensitive_action|local_network_access))\b/gu,
      '',
    )
    .replace(/\s+/gu, ' ')
    .trim();
  return text === '' ? undefined : text;
}

function readString(payload: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

const SKIP_REASON_ZH: Record<string, string> = {
  stale: '上游已改动，本次运行未重新计算此节点',
  not_reachable: '不在本次运行范围内',
  branch_not_selected: '未选中此分支',
  pruned: '已剪枝：该分支未被采纳',
};

/**
 * Turn a node's event log into a human timeline.
 *
 * This is the translation boundary: the raw kinds (`assistant_delta`, `tool_update`,
 * `node_skipped`, …) never reach the screen. Consecutive model deltas collapse into one
 * "模型正在生成内容…" line so a 300-token turn is one row, not three hundred.
 */
export function eventItemKeyOf(event: CanvasStreamEvent): string | undefined {
  if (typeof event.itemKey === 'string' && event.itemKey !== '') return event.itemKey;
  const payloadItemKey = event.payload?.['itemKey'];
  return typeof payloadItemKey === 'string' && payloadItemKey !== '' ? payloadItemKey : undefined;
}

/**
 * Events visible under one item filter: node-level events (no `itemKey`) stay visible and
 * other items' events are dropped. Shared by the timeline and MCP call list so both views
 * always describe the same subset (Issue #159 R1).
 */
export function filterTraceEventsForItem(
  events: readonly CanvasStreamEvent[],
  itemKey: string,
): CanvasStreamEvent[] {
  if (itemKey === '') return [...events];
  return events.filter((event) => {
    const key = eventItemKeyOf(event);
    return key === undefined || key === itemKey;
  });
}

export function buildTraceTimeline(
  events: readonly CanvasStreamEvent[],
  options: { itemKey?: string } = {},
): TimelineEntry[] {
  const scoped =
    options.itemKey === undefined ? events : filterTraceEventsForItem(events, options.itemKey);
  const sorted = [...scoped].sort((a, b) => a.seq - b.seq);
  const entries: TimelineEntry[] = [];
  for (const event of sorted) {
    const payload = event.payload ?? {};
    switch (event.kind) {
      case 'node_queued':
        entries.push({ seq: event.seq, title: '等待中', tone: 'info' });
        break;
      case 'browser_queue_waiting': {
        const ahead = event.waitingAhead ?? payload['waitingAhead'];
        entries.push({
          seq: event.seq,
          title: '排队等浏览器',
          ...(typeof ahead === 'number' && Number.isFinite(ahead)
            ? { detail: `前面还有 ${String(ahead)} 条` }
            : {}),
          tone: 'wait',
        });
        break;
      }
      case 'browser_queue_acquired':
        entries.push({ seq: event.seq, title: '已拿到浏览器窗口', tone: 'info' });
        break;
      case 'browser_queue_abandoned':
        entries.push({ seq: event.seq, title: '已离开浏览器队列', tone: 'wait' });
        break;
      case 'node_started':
        entries.push({ seq: event.seq, title: '开始执行', tone: 'info' });
        break;
      case 'assistant_delta': {
        // A coarse phase (`analyzing` / `generating` / `tool_call` / `waiting_human`) is the
        // WP5 replacement for a raw token stream: the container reports one row per phase, not
        // one per token. A legacy payload with only `delta` still collapses to the generic
        // "模型正在生成内容…" line. Consecutive identical titles coalesce so a burst never
        // fills the log.
        const phase = readString(payload, ['phase']);
        const title =
          phase === 'analyzing'
            ? '正在分析下一步'
            : phase === 'tool_call'
              ? '正在调用工具'
              : phase === 'waiting_human'
                ? '等待人工介入'
                : '模型正在生成内容…';
        const last = entries.at(-1);
        if (last?.title !== title) {
          entries.push({ seq: event.seq, title, tone: 'info' });
        }
        break;
      }
      case 'tool_start': {
        const name = readString(payload, ['toolName', 'name', 'tool']) ?? '';
        // A browser tool's redacted summary (host+path / ref / selector / mode) belongs under
        // the action line so the operator can tell consecutive calls apart. A sandbox tool
        // (Issue #23 WP5) carries a redacted relative `path` instead, which is just as useful.
        const detail = translateToolDetail(readString(payload, ['detail', 'path']));
        entries.push({
          seq: event.seq,
          title: toolTitle(name),
          ...(detail === undefined ? {} : { detail }),
          tone: 'info',
        });
        break;
      }
      case 'tool_update': {
        const detail = translateToolDetail(readString(payload, ['detail', 'message', 'progress']));
        if (detail !== undefined) {
          entries.push({ seq: event.seq, title: '工具处理中', detail, tone: 'info' });
        }
        break;
      }
      case 'tool_end': {
        const failed =
          readString(payload, ['status']) === 'failed' || payload['ok'] === false;
        // A failed end carries a redacted short error (in `detail` or `error`) so the timeline
        // says why, not just that the call failed. Success ends have no reason to show.
        const reason = failed ? readString(payload, ['error', 'detail', 'message']) : undefined;
        // Name the tool when the payload carries it (both browser and sandbox tools do), so a
        // completed `read_file` reads "读取输入内容完成" instead of the anonymous generic line.
        const name = readString(payload, ['toolName', 'name', 'tool']);
        const title =
          name === undefined
            ? failed
              ? '工具调用失败'
              : '工具调用完成'
            : `${toolTitle(name)}${failed ? '失败' : '完成'}`;
        // A redacted, truncated summary of what the tool returned (Issue #52) rides on the
        // payload; it is shown folded under the action so a long result never floods the log.
        const resultSummary = readString(payload, ['toolResultSummary']);
        // A successful scroll carries its real result (moved / at boundary / not moved) on
        // `detail`; surface it for `browser_scroll` only, never the raw payload, and never a
        // duplicate of the static action label.
        const scrollDetail = scrollResultDetailZh(name ?? '', payload, failed);
        entries.push({
          seq: event.seq,
          title,
          ...(reason === undefined ? {} : { detail: describeRunError(reason) }),
          ...(scrollDetail === undefined ? {} : { detail: scrollDetail }),
          ...(resultSummary === undefined ? {} : { toolResultSummary: resultSummary }),
          tone: failed ? 'error' : 'info',
        });
        break;
      }
      case 'steering_applied':
        entries.push({ seq: event.seq, title: '已应用纠偏指令', tone: 'info' });
        break;
      case 'browser_session_started': {
        const url = readString(payload, ['currentUrl']);
        entries.push({
          seq: event.seq,
          title: '浏览器会话已建立',
          ...(url === undefined ? {} : { detail: url }),
          tone: 'info',
        });
        break;
      }
      case 'checkpoint_waiting': {
        const kind = payload['checkpointKind'];
        const title =
          kind === 'browser_login'
            ? '等待人工登录/验证'
            : kind === 'local_network_access'
              ? '等待本地地址授权'
              : kind === 'sensitive_action'
                ? '等待高危操作确认'
                : kind === 'stalled'
                  ? '疑似卡住，等待人工介入'
                  : kind === 'operator_takeover'
                    ? '人工接管中'
                    : '等待人工确认';
        // `stalled` / `operator_takeover` carry `stallReason`, not `reason`.
        const reason = readString(payload, ['reason', 'stallReason']);
        // A raw enum reason would leak an English token into the timeline; only a reason
        // that already reads as Chinese is shown verbatim.
        const detail =
          reason === undefined
            ? undefined
            : /[\u4e00-\u9fff]/u.test(reason)
              ? reason
              : '需要人工处理，请按提示完成确认';
        entries.push({
          seq: event.seq,
          title,
          ...(detail === undefined ? {} : { detail }),
          tone: 'wait',
        });
        break;
      }
      case 'checkpoint_resolved': {
        entries.push({ seq: event.seq, title: '人工处理已完成', tone: 'success' });
        break;
      }
      case 'vision_downgraded': {
        // Issue #25 Cap1: the runtime fell back from images to structured text. The reason
        // is already a de-identified Chinese sentence, so show it verbatim instead of a
        // silent switch.
        const reason = readString(payload, ['reason']);
        entries.push({
          seq: event.seq,
          title: '已切换纯结构化模式',
          ...(reason === undefined ? {} : { detail: reason }),
          tone: 'info',
        });
        break;
      }
      case 'artifact_ready': {
        const cached = payload['fromCache'] === true;
        entries.push({
          seq: event.seq,
          title: cached ? '已复用缓存结果（未重跑）' : '保存产出',
          tone: 'success',
        });
        break;
      }
      case 'artifact_edited':
        entries.push({ seq: event.seq, title: '人工改稿', tone: 'info' });
        break;
      case 'node_failed': {
        const reason = readString(payload, ['message', 'error', 'reason']);
        entries.push({
          seq: event.seq,
          title: '失败',
          ...(reason === undefined ? {} : { detail: describeRunError(reason) }),
          tone: 'error',
        });
        break;
      }
      case 'node_aborted':
        // An abort is an operator action, not an error; a red dot here would read as a crash.
        entries.push({ seq: event.seq, title: '已中止', tone: 'wait' });
        break;
      case 'node_skipped': {
        const reason = readString(payload, ['reason']);
        entries.push({
          seq: event.seq,
          title: '已跳过',
          ...(reason === undefined ? {} : { detail: SKIP_REASON_ZH[reason] ?? '本次运行未计算此节点' }),
          tone: 'info',
        });
        break;
      }
    }
  }
  return entries;
}

/* ------------------------------------------------------------------ *
 * Dynamic MCP mounts & tool calls (Issue #93)
 * ------------------------------------------------------------------ */

export type McpMountTone = 'success' | 'danger' | 'muted';

export interface McpMountStatusView {
  tone: McpMountTone;
  label: string;
}

export interface McpMountLike {
  enabled?: boolean;
  status?: string;
  authorization?: { status?: string } | null;
}

/**
 * How a mounted server reads in the drawer: ready (green), abnormal (red) or disabled
 * (muted). An unknown/deleted server is abnormal rather than silently "ready".
 */
export function mcpMountStatusView(server: McpMountLike | undefined): McpMountStatusView {
  if (server === undefined) return { tone: 'danger', label: '服务器不可用' };
  if (server.enabled === false || server.status === 'disabled') {
    return { tone: 'muted', label: '已停用' };
  }
  const authStatus = server.authorization?.status;
  if (
    authStatus === 'expired' ||
    authStatus === 'needs-auth' ||
    server.status === 'needs-auth'
  ) {
    return { tone: 'danger', label: '授权异常' };
  }
  if (
    server.status === 'error' ||
    server.status === 'connection-error' ||
    server.status === 'failed'
  ) {
    return { tone: 'danger', label: '连接异常' };
  }
  return { tone: 'success', label: '已就绪' };
}

export type McpToolCallStatus = 'running' | 'success' | 'failed';

export interface McpToolCallView {
  key: string;
  seq: number;
  serverName: string;
  toolName: string;
  readOnly: boolean;
  status: McpToolCallStatus;
  durationMs?: number;
  inputSummary?: string;
  outputSummary?: string;
  errorMessage?: string;
}

function readNumber(payload: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function summaryText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
  if (value !== null && typeof value === 'object') {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function firstSummary(payload: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    if (!Object.hasOwn(payload, key)) continue;
    const text = summaryText(payload[key]);
    if (text !== undefined) return text;
  }
  return undefined;
}

function payloadIsReadOnly(payload: Record<string, unknown>): boolean {
  const risk = payload['risk'] ?? payload['toolRisk'];
  if (risk === 'readonly' || risk === 'read_only' || risk === 'read-only') return true;
  if (risk === 'write' || risk === 'readwrite' || risk === 'mutating') return false;
  if (payload['mayModifyData'] === true || payload['modifiesData'] === true) return false;
  if (payload['readOnly'] === true || payload['readOnlyHint'] === true) {
    return payload['dangerousHint'] !== true;
  }
  return false;
}

function payloadErrorText(payload: Record<string, unknown>): string | undefined {
  const raw = readString(payload, ['errorMessage', 'error', 'reason', 'message', 'detail']);
  return raw === undefined ? undefined : describeRunError(raw);
}

/**
 * Fold the raw `mcp_tool_started` / `mcp_tool_finished` run events into the drawer's call
 * rows. Started/finished are paired by `toolCallId` (or the newest open call with the same
 * server + tool when an older payload carries no id); a finished event with no started
 * counterpart still renders as its own row so no call disappears.
 */
export function buildMcpToolCalls(events: readonly CanvasStreamEvent[]): McpToolCallView[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const calls: McpToolCallView[] = [];
  const open: Array<{
    index: number;
    toolCallId: string | undefined;
    serverName: string;
    toolName: string;
  }> = [];

  for (const event of sorted) {
    const kind = event.kind as string;
    if (kind !== 'mcp_tool_started' && kind !== 'mcp_tool_finished') continue;
    const payload = event.payload ?? {};
    const serverName =
      readString(payload, ['serverName', 'server', 'serverId']) ?? 'MCP 服务器';
    const toolName = readString(payload, ['toolName', 'tool', 'name']) ?? 'unknown_tool';
    const toolCallId = readString(payload, ['toolCallId', 'callId', 'id']);
    const inputSummary = firstSummary(payload, ['inputSummary', 'input', 'arguments', 'args']);
    const outputSummary = firstSummary(payload, ['outputSummary', 'output', 'resultSummary', 'result']);

    if (kind === 'mcp_tool_started') {
      calls.push({
        key: toolCallId ?? `start:${String(event.seq)}`,
        seq: event.seq,
        serverName,
        toolName,
        readOnly: payloadIsReadOnly(payload),
        status: 'running',
        ...(inputSummary === undefined ? {} : { inputSummary }),
      });
      open.push({ index: calls.length - 1, toolCallId, serverName, toolName });
      continue;
    }

    let openIndex = -1;
    if (toolCallId !== undefined) {
      openIndex = open.findIndex((candidate) => candidate.toolCallId === toolCallId);
    }
    if (openIndex === -1) {
      for (let index = open.length - 1; index >= 0; index -= 1) {
        const candidate = open[index]!;
        if (candidate.serverName === serverName && candidate.toolName === toolName) {
          openIndex = index;
          break;
        }
      }
    }
    const failed =
      payload['isError'] === true ||
      payload['ok'] === false ||
      payload['status'] === 'failed' ||
      readString(payload, ['error', 'errorMessage', 'reason']) !== undefined;
    const durationMs = readNumber(payload, ['durationMs', 'duration']);
    const errorMessage = failed
      ? (payloadErrorText(payload) ?? 'MCP 工具调用失败，请查看执行日志')
      : undefined;

    if (openIndex !== -1) {
      const paired = open[openIndex]!;
      const previous = calls[paired.index]!;
      const mergedInput = inputSummary ?? previous.inputSummary;
      const next: McpToolCallView = {
        ...previous,
        readOnly: previous.readOnly || payloadIsReadOnly(payload),
        status: failed ? 'failed' : 'success',
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(mergedInput === undefined ? {} : { inputSummary: mergedInput }),
        ...(outputSummary === undefined ? {} : { outputSummary }),
        ...(errorMessage === undefined ? {} : { errorMessage }),
      };
      calls[paired.index] = next;
      open.splice(openIndex, 1);
    } else {
      calls.push({
        key: toolCallId ?? `finish:${String(event.seq)}`,
        seq: event.seq,
        serverName,
        toolName,
        readOnly: payloadIsReadOnly(payload),
        status: failed ? 'failed' : 'success',
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(inputSummary === undefined ? {} : { inputSummary }),
        ...(outputSummary === undefined ? {} : { outputSummary }),
        ...(errorMessage === undefined ? {} : { errorMessage }),
      });
    }
  }
  return calls;
}

/* ------------------------------------------------------------------ *
 * Artifact failure attribution
 * ------------------------------------------------------------------ */

export interface ArtifactFailure {
  message: string;
  modelConfig: boolean;
  rawError?: string;
}

/**
 * Why an artifact did not come out, in plain Chinese.
 *
 * An artifact's own run node carries the error when the save step failed, but a failed
 * producer step often leaves the artifact with no error of its own. Walking back along the
 * producing edge names that step so the drawer says which step actually broke, and keeps
 * the model-settings shortcut tied to the real raw error rather than to the sentence.
 */
export function artifactFailureMessage(
  graph: GraphIR,
  nodeId: string,
  run: RunView | null,
): ArtifactFailure | null {
  if (run === null) return null;
  const runNode = run.nodes.find((entry) => entry.nodeId === nodeId);
  const directError = runNode?.error?.trim();
  const hasDirectError = directError !== undefined && directError !== '';
  if (runNode?.state !== 'failed' && !hasDirectError) return null;

  let rawError: string | undefined = hasDirectError ? directError : undefined;
  let message: string;

  if (rawError !== undefined) {
    message = describeRunError(rawError);
  } else {
    const producingEdge = graph.edges.find(
      (edge) => edge.direction === 'step_to_artifact' && edge.target === nodeId,
    );
    const producer =
      producingEdge === undefined
        ? undefined
        : graph.nodes.find((node) => node.id === producingEdge.source);
    const producerRunNode =
      producer === undefined ? undefined : run.nodes.find((entry) => entry.nodeId === producer.id);
    const producerError = producerRunNode?.error?.trim();
    if (producer !== undefined && producerError !== undefined && producerError !== '') {
      rawError = producerError;
      message = `上游「${producer.label}」执行失败：${describeRunError(producerError)}`;
    } else {
      message = '这个产物没有运行成功，请重试';
    }
  }

  return {
    message,
    modelConfig: rawError === undefined ? false : errorLooksLikeModelConfig(rawError),
    ...(rawError === undefined ? {} : { rawError }),
  };
}

/* ------------------------------------------------------------------ *
 * Attachments
 * ------------------------------------------------------------------ */

/** The readable file name a storage URI ends with; the protocol path is never shown. */
export function attachmentName(attachment: SourceAttachment): string {
  if (attachment.name !== undefined && attachment.name.trim() !== '') return attachment.name;
  const tail = attachment.assetUri.split('/').at(-1) ?? attachment.assetUri;
  return tail;
}
