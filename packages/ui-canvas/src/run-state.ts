import type {
  ArtifactEnvelope,
  CanvasStreamEvent,
  GraphIR,
  RunNodeState,
  RunView,
  UsageReport,
} from '@secondloop/core';

/**
 * Two derived views of a run, both pure functions of server data.
 *
 * `RunView` is the authority on node state; the event log is the authority on what a node
 * is doing *right now*. Keeping the derivations pure means the components never
 * accumulate their own copy of the run, so a refetch can never disagree with the stream
 * that is already on screen.
 *
 * Event `nodeId` is the **artifact node** a produced artifact fills, not the step that
 * produced it: the interpreter emits `artifact_ready`/`checkpoint_waiting` against the
 * artifact so the card that shows the output is the card that lights up.
 */

export type ToolActivityStatus = 'running' | 'succeeded' | 'failed';

export interface ToolActivity {
  id: string;
  name: string;
  status: ToolActivityStatus;
  detail?: string;
}

/** Whatever a node reported about its own cost. Every field is optional: not all report. */
export interface NodeUsage {
  durationMs?: number;
  estimatedCostUsdMicros?: number;
  tokens?: number;
  stepsUsed?: number;
}

export interface NodeStream {
  attempt: number;
  text: string;
  tools: ToolActivity[];
  waiting: boolean;
  lastSeq: number;
  /** Set from the `artifact_ready` payload: the artifact row was reused, not produced. */
  fromCache: boolean;
  /** Set from `artifact_edited`: a human rewrote the artifact by hand. */
  edited: boolean;
  usage?: NodeUsage;
  /**
   * The waiting checkpoint's structured payload, when one exists.
   *
   * Carries the `request_human_login` fields so a step card can offer "打开登录窗口" without
   * a second round trip; cleared by the first terminal event that resolves the checkpoint.
   */
  checkpoint?: {
    checkpointKind?: string;
    browserSessionId?: string;
    profileKey?: string;
    reason?: string;
    loginUrl?: string;
    currentUrl?: string;
    stepLabel?: string;
    profileDisplayName?: string;
    waitTimeoutSec?: number;
    deadlineAt?: string;
    suspended?: boolean;
  };
}

export interface NodeRuntime {
  state: RunNodeState;
  attempt: number;
  artifact?: ArtifactEnvelope;
  artifactUrl?: string;
  error?: string;
  skipReason?: string;
  /**
   * The immutable AI-original row's artifact id, when the currently effective row is a
   * `manual` edit of an AI draft.
   *
   * Carried through from `RunNodeView` so the card can guard "对比/恢复 AI 原稿": a manual
   * artifact with no AI original to fall back to (e.g. a relay that was then hand-edited)
   * must not offer an action that would land on an empty comparison.
   */
  aiOriginalArtifactId?: string;
  /** Signed download URL for `aiOriginalArtifactId`. */
  aiOriginalArtifactUrl?: string;
  /** Cost read back from the run view, so a refreshed page still shows it. */
  usage?: NodeUsage;
  awaitingApproval: boolean;
  /** Candidate node ids for a `branch_select` checkpoint, in server order. */
  branchCandidates: string[];
  /** Set on a candidate artifact once its checkpoint was answered. */
  branchOutcome?: 'selected' | 'rejected';
}

/**
 * A run can stream for minutes. The card only ever shows the tail, so keeping the
 * whole transcript in React state would grow without bound for no visible benefit.
 */
const MAX_STREAM_CHARS = 8000;

/**
 * A server `UsageReport` as the card's `NodeUsage`.
 *
 * The report carries `sandboxSeconds`; the card formats milliseconds. Converting here, at
 * the one boundary where the two shapes meet, keeps every other reader from having to
 * remember which of the two it is holding.
 */
function usageFromReport(report: UsageReport): NodeUsage {
  const tokens = report.promptTokens + report.completionTokens;
  return {
    // `durationMs` first: `sandboxSeconds` is container time, which is zero for a step that
    // never got one, so reading only it made an LLM step claim "0 ms" after every refresh.
    durationMs: report.durationMs ?? report.sandboxSeconds * 1000,
    ...(tokens === 0 ? {} : { tokens }),
    ...(report.estimatedCostUsdMicros === undefined
      ? {}
      : { estimatedCostUsdMicros: report.estimatedCostUsdMicros }),
  };
}

export function runtimesFromRunView(view: RunView): Record<string, NodeRuntime> {
  const runtimes: Record<string, NodeRuntime> = {};
  for (const node of view.nodes) {
    runtimes[node.nodeId] = {
      state: node.state,
      attempt: node.attempt,
      ...(node.artifact === undefined ? {} : { artifact: node.artifact }),
      ...(node.artifactUrl === undefined ? {} : { artifactUrl: node.artifactUrl }),
      ...(node.error === undefined ? {} : { error: node.error }),
      ...(node.skipReason === undefined ? {} : { skipReason: node.skipReason }),
      ...(node.aiOriginalArtifactId === undefined
        ? {}
        : { aiOriginalArtifactId: node.aiOriginalArtifactId }),
      ...(node.aiOriginalArtifactUrl === undefined
        ? {}
        : { aiOriginalArtifactUrl: node.aiOriginalArtifactUrl }),
      ...(node.usage === undefined ? {} : { usage: usageFromReport(node.usage) }),
      awaitingApproval: node.awaitingApproval !== undefined,
      branchCandidates: node.awaitingApproval?.branchCandidates ?? [],
      ...(node.branchOutcome === undefined ? {} : { branchOutcome: node.branchOutcome }),
    };
  }
  return runtimes;
}

export function deriveNodeStreams(
  events: readonly CanvasStreamEvent[],
  graph?: GraphIR,
): Record<string, NodeStream> {
  const streams: Record<string, NodeStream> = {};
  const lastSeqByNode: Record<string, number> = {};
  // Which step produces which artifact. A step's own terminal event lands on the *artifact* it
  // fills, so a browser-login checkpoint parked on the step would otherwise never learn that
  // the step finished. The map lets an `artifact_ready` clear its producer's checkpoint.
  const producerByArtifact = new Map<string, string>();
  if (graph !== undefined) {
    for (const edge of graph.edges) {
      if (edge.direction === 'step_to_artifact') producerByArtifact.set(edge.target, edge.source);
    }
  }

  for (const event of events) {
    const seen = lastSeqByNode[event.nodeId];
    if (seen !== undefined && event.seq <= seen) continue;
    lastSeqByNode[event.nodeId] = event.seq;

    const current = streams[event.nodeId] ?? {
      attempt: event.attempt,
      text: '',
      tools: [],
      waiting: false,
      lastSeq: 0,
      fromCache: false,
      edited: false,
    };
    // A retry starts a new transcript; the previous attempt's text is not this
    // attempt's output and showing it would misreport what the model produced.
    const base =
      event.attempt > current.attempt
        ? { ...current, attempt: event.attempt, text: '', tools: [], fromCache: false, edited: false }
        : current;
    streams[event.nodeId] = applyEvent(base, event);

    // The artifact finished: also clear the producing step's checkpoint, because the step's
    // own "I am done" event is this artifact_ready under the artifact's id, not one under the
    // step's. Without this a browser-login badge on the step lingered forever after success.
    if (event.kind === 'artifact_ready') {
      const producer = producerByArtifact.get(event.nodeId);
      if (producer !== undefined && streams[producer]?.checkpoint !== undefined) {
        streams[producer] = { ...streams[producer]!, waiting: false, checkpoint: undefined };
      }
    }
  }

  return streams;
}

function applyEvent(stream: NodeStream, event: CanvasStreamEvent): NodeStream {
  switch (event.kind) {
    case 'assistant_delta': {
      const delta = readString(event.payload, ['delta', 'text']);
      if (delta === undefined) return { ...stream, lastSeq: event.seq };
      const text = `${stream.text}${delta}`;
      return {
        ...stream,
        lastSeq: event.seq,
        text: text.length > MAX_STREAM_CHARS ? text.slice(text.length - MAX_STREAM_CHARS) : text,
      };
    }

    case 'tool_start': {
      const name = readString(event.payload, ['toolName', 'name', 'tool']) ?? 'tool';
      const id = readString(event.payload, ['toolCallId', 'id']) ?? `${name}-${String(event.seq)}`;
      return {
        ...stream,
        lastSeq: event.seq,
        tools: [...stream.tools, { id, name, status: 'running' }],
      };
    }

    case 'tool_update': {
      const id = readString(event.payload, ['toolCallId', 'id']);
      const detail = readString(event.payload, ['detail', 'message', 'progress']);
      if (id === undefined) return { ...stream, lastSeq: event.seq };
      return {
        ...stream,
        lastSeq: event.seq,
        tools: stream.tools.map((tool) =>
          tool.id === id ? { ...tool, detail: detail ?? tool.detail } : tool,
        ),
      };
    }

    case 'tool_end': {
      const id = readString(event.payload, ['toolCallId', 'id']);
      const failed =
        readString(event.payload, ['status']) === 'failed' || event.payload['ok'] === false;
      const status: ToolActivityStatus = failed ? 'failed' : 'succeeded';
      if (id === undefined) return { ...stream, lastSeq: event.seq };
      return {
        ...stream,
        lastSeq: event.seq,
        tools: stream.tools.map((tool) => (tool.id === id ? { ...tool, status } : tool)),
      };
    }

    case 'checkpoint_waiting':
      return { ...stream, lastSeq: event.seq, waiting: true, checkpoint: readCheckpoint(event.payload) };

    case 'artifact_ready':
      return {
        ...stream,
        lastSeq: event.seq,
        waiting: false,
        checkpoint: undefined,
        fromCache: event.payload['fromCache'] === true,
        ...(readUsage(event.payload) === undefined ? {} : { usage: readUsage(event.payload) }),
      };

    case 'artifact_edited':
      return { ...stream, lastSeq: event.seq, edited: true };

    case 'node_queued':
    case 'node_started':
    case 'steering_applied':
    case 'node_failed':
    case 'node_aborted':
    case 'node_skipped':
      return { ...stream, lastSeq: event.seq, waiting: false, checkpoint: undefined };
  }
}

/** Read the checkpoint payload into the card-facing shape, dropping unknown fields. */
function readCheckpoint(payload: Record<string, unknown>): NodeStream['checkpoint'] {
  const checkpoint: NonNullable<NodeStream['checkpoint']> = {};
  if (typeof payload['checkpointKind'] === 'string') checkpoint.checkpointKind = payload['checkpointKind'];
  if (typeof payload['browserSessionId'] === 'string') checkpoint.browserSessionId = payload['browserSessionId'];
  if (typeof payload['profileKey'] === 'string') checkpoint.profileKey = payload['profileKey'];
  if (typeof payload['reason'] === 'string') checkpoint.reason = payload['reason'];
  if (typeof payload['loginUrl'] === 'string') checkpoint.loginUrl = payload['loginUrl'];
  if (typeof payload['currentUrl'] === 'string') checkpoint.currentUrl = payload['currentUrl'];
  if (typeof payload['stepLabel'] === 'string') checkpoint.stepLabel = payload['stepLabel'];
  if (typeof payload['profileDisplayName'] === 'string') checkpoint.profileDisplayName = payload['profileDisplayName'];
  if (typeof payload['waitTimeoutSec'] === 'number') checkpoint.waitTimeoutSec = payload['waitTimeoutSec'];
  if (typeof payload['deadlineAt'] === 'string') checkpoint.deadlineAt = payload['deadlineAt'];
  if (payload['suspended'] === true) checkpoint.suspended = true;
  return Object.keys(checkpoint).length === 0 ? undefined : checkpoint;
}

/**
 * Cost and duration, when the executor reported them.
 *
 * Read defensively from the payload because the two tiers report different shapes: a fast
 * node knows its token count, an agentic one knows its sandbox seconds. A card that showed
 * `0 ms` for "not reported" would be claiming a measurement nobody took.
 */
export function readUsage(payload: Record<string, unknown>): NodeUsage | undefined {
  const usage = payload['usage'];
  const source =
    typeof usage === 'object' && usage !== null ? (usage as Record<string, unknown>) : payload;
  const report = source as Partial<UsageReport>;

  // `durationMs` is already milliseconds; `sandboxSeconds` is seconds. Reading them with
  // one call treated a 12-second run as 12 ms, which is why a step could claim to have
  // finished in "12 ms" after a visible twelve-second wait.
  const reportedMs = readNumber(source, ['durationMs']);
  const reportedSeconds = readNumber(source, ['sandboxSeconds']);
  const durationMs = reportedMs ?? (reportedSeconds === undefined ? undefined : reportedSeconds * 1000);
  const cost = readNumber(source, ['estimatedCostUsdMicros']);
  const prompt = readNumber(report, ['promptTokens']);
  const completion = readNumber(report, ['completionTokens']);
  const tokens = prompt === undefined && completion === undefined ? undefined : (prompt ?? 0) + (completion ?? 0);
  const stepsUsed = readNumber(source, ['stepsUsed']);

  const result: NodeUsage = {
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(cost === undefined ? {} : { estimatedCostUsdMicros: cost }),
    ...(tokens === undefined ? {} : { tokens }),
    ...(stepsUsed === undefined ? {} : { stepsUsed }),
  };
  return Object.keys(result).length === 0 ? undefined : result;
}

function readNumber(source: unknown, keys: readonly string[]): number | undefined {
  if (typeof source !== 'object' || source === null) return undefined;
  for (const key of keys) {
    const value = (source as Record<string, unknown>)[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function readString(
  payload: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/** `12.4 s` or `840 ms`, whichever reads better at card size. */
export function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${String(Math.round(durationMs))} ms`;
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)} s`;
  return `${Math.floor(durationMs / 60_000)}m ${String(Math.round((durationMs % 60_000) / 1000))}s`;
}

/** Micro-dollars to a readable amount; sub-cent costs keep four decimals. */
export function formatCost(micros: number): string {
  const usd = micros / 1_000_000;
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/**
 * The top bar's run badge, in the shape the design uses: `第 14 次 · 10:28 · 待拍板`.
 *
 * The three parts are deliberate. The ordinal identifies the run within its workflow in a
 * way a human can say out loud; the clock time says *when*; the status word is what the
 * operator acts on. A truncated UUID was none of those — it is a debugging token, and the
 * plan forbids exactly that class of badge in the top bar.
 */
export function formatRunLabel(
  run: { runNumber: number; createdAt: string; status: string },
  statusLabels: Record<string, string>,
  timeZone?: string,
): string {
  const created = new Date(run.createdAt);
  const clock = Number.isNaN(created.getTime())
    ? '--:--'
    : created.toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        ...(timeZone === undefined ? {} : { timeZone }),
      });
  const status = statusLabels[run.status] ?? run.status;
  return `第 ${String(run.runNumber)} 次 · ${clock} · ${status}`;
}

/**
 * Total time a run spent, summed across its *step* nodes.
 *
 * Each node reports its own elapsed time — either as a top-level `durationMs` on the view
 * or inside its `usage`. Only steps are counted: a step and the artifact it produces carry
 * the same `durationMs`, so summing every node double-counted each step's time. A node
 * that reported nothing adds zero rather than poisoning the sum.
 */
export function totalRunDurationMs(run: RunView): number {
  let total = 0;
  for (const node of run.nodes) {
    if (node.nodeType !== 'step') continue;
    total += stepDurationMs(node);
  }
  return total;
}

/**
 * One step's elapsed time, with a fallback for a failure that reported none.
 *
 * A step that failed or was aborted often has no usage report — the container died before
 * it could finish — so `durationMs` and `usage.durationMs` are both absent or zero. Left at
 * zero it pulled the whole run's total toward “0.0 秒” even though real wall-clock time
 * passed. The view already stamps `startedAt`/`finishedAt`, so the span between them is a
 * faithful stand-in. Succeeded steps keep the reported value: a genuine 0 there is a
 * measurement, not a gap, and must not be overwritten with a guess.
 */
export function stepDurationMs(node: RunView['nodes'][number]): number {
  // Either source may carry a real value; only when *both* are absent or zero is there a
  // gap to fill. A zero `durationMs` with a non-zero `usage.durationMs` must keep the usage.
  const fromView = node.durationMs;
  const fromUsage = node.usage?.durationMs;
  const reported =
    fromView !== undefined && fromView > 0
      ? fromView
      : fromUsage !== undefined && fromUsage > 0
        ? fromUsage
        : undefined;
  if (reported !== undefined) return reported;
  if (node.state === 'failed' || node.state === 'aborted') {
    const span = spanBetween(node.startedAt, node.finishedAt);
    if (span !== undefined && span > 0) return span;
  }
  return fromView ?? fromUsage ?? 0;
}

/** `finishedAt - startedAt` in ms, when both are present and parseable. */
function spanBetween(startedAt?: string, finishedAt?: string): number | undefined {
  if (startedAt === undefined || finishedAt === undefined) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(finishedAt);
  if (Number.isNaN(start) || Number.isNaN(end)) return undefined;
  return end - start;
}

/** How many *step* nodes were served from cache instead of recomputed. */
export function cacheHitCount(run: RunView): number {
  return run.nodes.filter((node) => node.nodeType === 'step' && node.fromCache === true).length;
}

/**
 * Why a card was left out of a run, in words an operator can act on.
 *
 * The interpreter's `SkipReason` is a machine tag (`stale`, `not_reachable`, …) and the
 * card used to print it verbatim, so the canvas showed English enum names — exactly the
 * technical badge the subtraction-boundary criterion bars. Each value maps to a sentence
 * that says what happened, because "stale" alone does not tell anyone what to do.
 *
 * An unknown tag falls back to a neutral sentence rather than the raw value: a future reason
 * added in the planner should degrade to plain language, not leak its identifier.
 */
const SKIP_REASON_LABELS: Record<string, string> = {
  stale: '上游已改动，本次运行未重新计算此节点',
  not_reachable: '不在本次运行范围内',
  branch_not_selected: '未选中此分支',
  pruned: '已剪枝：该分支未被采纳',
  relayed: '已人工接力跳过',
};

export function describeSkipReason(reason: string): string {
  return SKIP_REASON_LABELS[reason] ?? '本次运行未计算此节点';
}
