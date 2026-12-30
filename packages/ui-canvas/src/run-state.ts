import type {
  ArtifactEnvelope,
  BrowserWindowLifecycleState,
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

/**
 * The card-facing shape of a `checkpoint_waiting` payload.
 *
 * Covers the unified browser checkpoint protocol: `browser_login` (`loginUrl`,
 * `profileDisplayName`, `hint`), `local_network_access` (`origin`, `host`, `port`,
 * `protocol`) and `sensitive_action` (`action`, `targetSite`, `intent`,
 * `elementSummary`) all share identity, site and timing fields.
 */
export interface NodeCheckpoint {
  checkpointKind?: string;
  checkpointId?: string;
  browserSessionId?: string;
  profileKey?: string;
  reason?: string;
  loginUrl?: string;
  currentUrl?: string;
  stepLabel?: string;
  profileDisplayName?: string;
  hint?: string;
  siteDomain?: string;
  origin?: string;
  host?: string;
  port?: number;
  protocol?: string;
  action?: string;
  targetSite?: string;
  intent?: string;
  elementSummary?: string;
  waitTimeoutSec?: number;
  deadlineAt?: string;
  suspended?: boolean;
  /** Set for a `stalled` step checkpoint: the Chinese no-progress summary. */
  stallReason?: string;
  /** The bounded tail of recent tool actions, for the stall card. */
  recentActions?: string[];
  /** Absolute deadline (epoch ms) after which an unattended stall auto-stops. */
  deadlineAtMs?: number;
}

/**
 * One desktop browser window's projected state (Issue #183).
 *
 * Mirrors the `browser_window_state` event payload keyed by `sessionId` so multiple browser
 * sessions on one step stay isolated. Deliberately carries no checkpoint/approval fields.
 */
export interface ProjectedBrowserWindowState {
  sessionId: string;
  state: BrowserWindowLifecycleState;
  available: boolean;
  visible: boolean;
  platform?: string;
  reason?: string;
  frameStalled?: boolean;
  stalledSinceMs?: number;
}

export interface NodeStream {
  attempt: number;
  text: string;
  tools: ToolActivity[];
  waiting: boolean;
  lastSeq: number;
  /** Set from the `artifact_ready` payload: the artifact row was reused, not produced. */
  fromCache: boolean;
  /** Source run id of the reused cached result, from the `artifact_ready` payload (P2-1). */
  cacheSourceRunId?: string;
  /** Set from `artifact_edited`: a human rewrote the artifact by hand. */
  edited: boolean;
  usage?: NodeUsage;
  /**
   * The waiting checkpoint's structured payload, when one exists.
   *
   * Carries the fields of all three unified checkpoint kinds so a step card can render its
   * Chinese state and action without a second round trip; cleared by the first terminal
   * event that resolves the checkpoint.
   */
  checkpoint?: NodeCheckpoint;
  /**
   * The running step's live browser session id, from `browser_session_started` (Issue #23 WP3).
   * The canvas uses it to open a read-only Live Watch while the step is still working; a later
   * `browser_session_started` for a retry overwrites it.
   */
  browserSessionId?: string;
  /** The page the browser first landed on when its session was created (for Live Watch). */
  browserCurrentUrl?: string;
  /** Node-level browser slot queue telemetry (Issue #156/#159). */
  browserWaiting?: boolean;
  browserWaitingAhead?: number;
  /** Per-item browser queue state, keyed by itemKey, isolated from the parent stream. */
  itemBrowserQueue?: Record<string, { waiting: boolean; waitingAhead?: number; attempt?: number }>;
  /**
   * Desktop local browser window states keyed by browser `sessionId` (Issue #183).
   * Read with {@link browserWindowStateForSession}; never mixed into checkpoint state.
   */
  browserWindowStateBySession?: Record<string, ProjectedBrowserWindowState>;
}

export interface NodeRuntime {
  state: RunNodeState;
  attempt: number;
  artifact?: ArtifactEnvelope;
  artifactUrl?: string;
  /**
   * Every media URL of this node's artifact (Issue #169), so a list/bundle product can show
   * its true produced count instead of trusting the declared cardinality. A single-media
   * artifact has exactly one entry; absent when the node produced nothing.
   */
  mediaUrls?: string[];
  /**
   * Named media items when the artifact is a multi-file/list product (Issue #169). Mirrors
   * `RunNodeView.items` so the card can read the real file count off the run view.
   */
  items?: { url: string; name?: string; mimeType?: string; sizeBytes?: number }[];
  /** Signed attachment URL for the primary artifact of any media kind (Issue #67 AC-4). */
  downloadUrl?: string;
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
  /** Whether this step reused a cached result (read back from `RunNodeView.fromCache`). */
  fromCache?: boolean;
  /** Source run id of the reused cached result, when traceable. */
  cacheSourceRunId?: string;
  /**
   * Issue #95: read-only failure attribution for a failed step (`skill` / `external` /
   * `unknown`), so the card hides the AI-diagnose entry for external failures.
   */
  failureClass?: 'skill' | 'external' | 'unknown';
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
      ...(node.mediaUrls === undefined ? {} : { mediaUrls: node.mediaUrls }),
      ...(node.items === undefined ? {} : { items: node.items }),
      ...(node.downloadUrl === undefined ? {} : { downloadUrl: node.downloadUrl }),
      ...(node.error === undefined ? {} : { error: node.error }),
      ...(node.skipReason === undefined ? {} : { skipReason: node.skipReason }),
      ...(node.aiOriginalArtifactId === undefined
        ? {}
        : { aiOriginalArtifactId: node.aiOriginalArtifactId }),
      ...(node.aiOriginalArtifactUrl === undefined
        ? {}
        : { aiOriginalArtifactUrl: node.aiOriginalArtifactUrl }),
      ...(node.usage === undefined ? {} : { usage: usageFromReport(node.usage) }),
      ...(node.fromCache === undefined ? {} : { fromCache: node.fromCache }),
      ...(node.cacheSourceRunId === undefined
        ? {}
        : { cacheSourceRunId: node.cacheSourceRunId }),
      ...(node.failureClass === undefined ? {} : { failureClass: node.failureClass }),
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
    // Item-scoped events (Issue #133) describe one concurrent item, not the parent node.
    // They are tracked by the per-item progress API; letting them into the parent stream
    // painted a cached child as a reused whole artifact and cleared the producer's waiting
    // checkpoint before the aggregate event ever arrived.
    const payloadItemKey = event.payload?.['itemKey'];
    const itemKey =
      typeof event.itemKey === 'string' && event.itemKey !== ''
        ? event.itemKey
        : typeof payloadItemKey === 'string' && payloadItemKey !== ''
          ? payloadItemKey
          : undefined;
    if (itemKey !== undefined) {
      // Browser queue telemetry is item-scoped and must reach the card live (Issue #159).
      // Everything else stays out of the parent stream so a cached child cannot clear the
      // producer's checkpoint or overwrite the parent's transcript.
      //
      // `artifact_ready` (and item-scoped terminal events) are emitted against the artifact
      // node, while browser_queue_* events carry the step's nodeId. Resolve the real producer
      // so a finished item clears the step's queue marker instead of writing an orphan one on
      // the artifact stream (Issue #159 R2 P2-4).
      const targetNodeId = producerByArtifact.get(event.nodeId) ?? event.nodeId;
      const current = streams[targetNodeId] ?? {
        attempt: event.attempt,
        text: '',
        tools: [],
        waiting: false,
        lastSeq: 0,
        fromCache: false,
        edited: false,
      };
      const queue = current.itemBrowserQueue ?? {};
      const previous = queue[itemKey];
      // A late event from an older attempt must not overwrite the newer attempt's queue state.
      if (previous?.attempt !== undefined && event.attempt < previous.attempt) continue;
      if (event.kind === 'browser_queue_waiting') {
        const ahead = event.waitingAhead ?? event.payload?.['waitingAhead'];
        streams[targetNodeId] = {
          ...current,
          itemBrowserQueue: {
            ...queue,
            [itemKey]: {
              waiting: true,
              attempt: event.attempt,
              ...(typeof ahead === 'number' && Number.isFinite(ahead) ? { waitingAhead: ahead } : {}),
            },
          },
        };
      } else if (
        event.kind === 'browser_queue_acquired' ||
        event.kind === 'browser_queue_abandoned' ||
        event.kind === 'artifact_ready' ||
        event.kind === 'node_failed' ||
        event.kind === 'node_aborted' ||
        event.kind === 'node_skipped'
      ) {
        // Keep the latest item state as an explicit `{waiting:false}` marker so the card can
        // override a stale GET row that still says `waitingForBrowser:true` (Issue #159 R1).
        streams[targetNodeId] = {
          ...current,
          itemBrowserQueue: {
            ...queue,
            [itemKey]: { waiting: false, attempt: event.attempt },
          },
        };
      }
      continue;
    }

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
        ? {
            ...current,
            attempt: event.attempt,
            text: '',
            tools: [],
            fromCache: false,
            cacheSourceRunId: undefined,
            edited: false,
          }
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

    // An in-place decision (login completed / local access answered / sensitive action
    // approved) resolves the waiting checkpoint without waiting for the step's artifact.
    // Match by `checkpointId` when present, falling back to nodeId + attempt for legacy
    // checkpoints that predate the id. A stale resolve for an earlier pause must not clear a
    // newer one.
    if (event.kind === 'checkpoint_resolved') {
      const targetNodeId = readString(event.payload, ['nodeId']) ?? event.nodeId;
      const targetAttempt =
        typeof event.payload['attempt'] === 'number' ? event.payload['attempt'] : event.attempt;
      const resolvedId = readString(event.payload, ['checkpointId']);
      const target = streams[targetNodeId];
      if (target !== undefined) {
        const checkpoint = target.checkpoint;
        const matchesCheckpointId =
          resolvedId !== undefined &&
          (checkpoint?.checkpointId === undefined || checkpoint.checkpointId === resolvedId);
        const matchesNodeAttempt =
          resolvedId === undefined && target.attempt === targetAttempt;
        if (checkpoint === undefined || matchesCheckpointId || matchesNodeAttempt) {
          streams[targetNodeId] = { ...target, waiting: false, checkpoint: undefined };
        }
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
      // Keep the redacted Chinese action summary the gateway emits on start; a sandbox tool
      // (Issue #23 WP5) carries a redacted relative `path` instead of a summary, which the
      // card shows so a running `read_file` is not an anonymous "调用工具".
      const detail = readString(event.payload, ['detail', 'message', 'progress', 'path']);
      return {
        ...stream,
        lastSeq: event.seq,
        tools: [
          ...stream.tools,
          { id, name, status: 'running', ...(detail === undefined ? {} : { detail }) },
        ],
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
      // A navigation tool's `end` carries the page it landed on (P1-3), so the Live Watch top
      // bar tracks the real URL live instead of staying on the session's initial `about:blank`.
      const currentUrl = readString(event.payload, ['currentUrl']);
      const base = {
        ...stream,
        lastSeq: event.seq,
        ...(currentUrl === undefined ? {} : { browserCurrentUrl: currentUrl }),
      };
      if (id === undefined) return base;
      // Sync a browser_scroll's safe end detail onto the running capsule by call identity, so the
      // Live Watch top bar (App.tsx) shows the real result instead of the start action, and an
      // old event can never overwrite a newer call. Other tools keep their start detail.
      const endDetail = readString(event.payload, ['detail']);
      // Guard against a concurrent duplicate call id: only sync when exactly one running tool
      // carries this id, so a mixed same-id dispatch can never cross-write another tool's detail.
      const name = readString(event.payload, ['toolName', 'name', 'tool']);
      const running = stream.tools.filter((tool) => tool.id === id && tool.status === 'running');
      const matches = running.filter((tool) => name === undefined || tool.name === name);
      if (matches.length !== 1) return base;
      return {
        ...base,
        tools: stream.tools.map((tool) => {
          if (tool !== matches[0]) return tool;
          const isScroll =
            tool.name === 'browser_scroll' || tool.name.endsWith('__browser_scroll');
          return {
            ...tool,
            status,
            ...(isScroll && running.length === 1 && endDetail !== undefined ? { detail: endDetail } : {}),
          };
        }),
      };
    }

    case 'checkpoint_waiting':
      return {
        ...stream,
        lastSeq: event.seq,
        waiting: true,
        checkpoint: readCheckpoint(event.payload),
        browserWaiting: false,
        browserWaitingAhead: undefined,
      };

    // A running step's browser session was created (Issue #23 WP3). Record the session id so
    // the card can open a read-only Live Watch without waiting for a checkpoint.
    case 'browser_session_started': {
      const sessionId = readString(event.payload, ['browserSessionId']);
      const currentUrl = readString(event.payload, ['currentUrl']);
      return {
        ...stream,
        lastSeq: event.seq,
        ...(sessionId === undefined ? {} : { browserSessionId: sessionId }),
        ...(currentUrl === undefined ? {} : { browserCurrentUrl: currentUrl }),
      };
    }

    // Clearing is handled in `deriveNodeStreams` so the payload's optional target nodeId /
    // attempt can route a resolve published under another node. Here we only advance seq.
    case 'checkpoint_resolved':
      return { ...stream, lastSeq: event.seq };

    // Issue #25 Cap1: a real vision downgrade. The card stream only advances its seq here;
    // the execution-record timeline (drawn from the same events) renders the Chinese note.
    case 'vision_downgraded':
      return { ...stream, lastSeq: event.seq };

    // Issue #26: click-location highlight for Live Watch. The card stream is unaffected and
    // only advances its seq; the canvas overlay consumes the payload separately.
    case 'browser_pointer':
      return { ...stream, lastSeq: event.seq };

    case 'artifact_ready': {
      const rawFromCache = event.payload['fromCache'] === true;
      const sourceRunId = rawFromCache
        ? readString(event.payload, ['sourceRunId'])
        : undefined;
      // P0-4 parity with the server: a durable replay of this same run looks up its own
      // earlier row; only a different source run is cross-run cache reuse.
      const sameRunReplay = sourceRunId !== undefined && sourceRunId === event.runId;
      const fromCache = rawFromCache && !sameRunReplay;
      return {
        ...stream,
        lastSeq: event.seq,
        waiting: false,
        checkpoint: undefined,
        fromCache,
        cacheSourceRunId: fromCache ? sourceRunId : undefined,
        browserWaiting: false,
        browserWaitingAhead: undefined,
        ...(readUsage(event.payload) === undefined ? {} : { usage: readUsage(event.payload) }),
      };
    }

    case 'artifact_edited':
      return { ...stream, lastSeq: event.seq, edited: true };

    case 'node_aborted': {
      // The backend's abort path writes the exact usage it counted onto the `node_aborted`
      // payload (Issue #25). Merge it into the stream's usage so a step stopped mid-run still
      // shows what it spent, exactly like a completed `artifact_ready`. The run view carries
      // the same numbers after a refresh because `usageFromEvents` reads this very event, but
      // the live stream has to fold it in itself or the card reads as free until a refetch.
      const usage = readUsage(event.payload);
      return {
        ...stream,
        lastSeq: event.seq,
        waiting: false,
        checkpoint: undefined,
        browserWaiting: false,
        browserWaitingAhead: undefined,
        ...(usage === undefined ? {} : { usage }),
      };
    }

    case 'node_queued':
    case 'node_started':
    case 'steering_applied':
    case 'node_failed':
    case 'node_skipped':
      return {
        ...stream,
        lastSeq: event.seq,
        waiting: false,
        checkpoint: undefined,
        browserWaiting: false,
        browserWaitingAhead: undefined,
      };

    // Issue #57 M5 / M3a: challenge + proxy-identity telemetry events do not change the
    // stream's rendered state; keep the exhaustive switch total so a new kind can never
    // silently break the reducer's typecheck.
    case 'challenge_detected':
    case 'challenge_resolution':
    case 'proxy_identity_changed':
      return { ...stream, lastSeq: event.seq };

    // Issue #93: gateway MCP tool events feed the execution record's call timeline; the
    // card stream has no projection for them, but the exhaustive switch must stay total.
    case 'mcp_tool_started':
    case 'mcp_tool_finished':
      return { ...stream, lastSeq: event.seq };

    // Issue #156/#159: browser slot queue telemetry drives the 「排队等浏览器」 state.
    case 'browser_queue_waiting': {
      const ahead = event.waitingAhead ?? event.payload['waitingAhead'];
      return {
        ...stream,
        lastSeq: event.seq,
        browserWaiting: true,
        ...(typeof ahead === 'number' && Number.isFinite(ahead)
          ? { browserWaitingAhead: ahead }
          : {}),
      };
    }
    case 'browser_queue_acquired':
    case 'browser_queue_abandoned':
      return {
        ...stream,
        lastSeq: event.seq,
        browserWaiting: false,
        browserWaitingAhead: undefined,
      };

    // Issue #183: the desktop local browser window state is an independent per-session
    // overlay (consumed by the window controller UI), not a checkpoint. Project it by
    // sessionId so multiple sessions never overwrite each other or touch waiting state.
    case 'browser_window_state': {
      const projected = readBrowserWindowState(event.payload);
      if (projected === undefined) return { ...stream, lastSeq: event.seq };
      return {
        ...stream,
        lastSeq: event.seq,
        browserWindowStateBySession: {
          ...stream.browserWindowStateBySession,
          [projected.sessionId]: projected,
        },
      };
    }
  }
}

/**
 * Read a `browser_window_state` event payload into its projected shape.
 * Returns undefined when the required `sessionId`/`state` are missing or invalid.
 */
export function readBrowserWindowState(
  payload: Record<string, unknown>,
): ProjectedBrowserWindowState | undefined {
  const sessionId = readString(payload, ['sessionId']);
  const rawState = payload['state'];
  if (sessionId === undefined || typeof rawState !== 'string') return undefined;
  if (
    rawState !== 'normal' &&
    rawState !== 'minimized' &&
    rawState !== 'hidden' &&
    rawState !== 'closed' &&
    rawState !== 'unavailable'
  ) {
    return undefined;
  }
  const projected: ProjectedBrowserWindowState = {
    sessionId,
    state: rawState,
    available: payload['available'] === true,
    visible: payload['visible'] === true,
  };
  const platform = readString(payload, ['platform']);
  const reason = readString(payload, ['reason']);
  if (platform !== undefined) projected.platform = platform;
  if (reason !== undefined) projected.reason = reason;
  if (typeof payload['frameStalled'] === 'boolean') projected.frameStalled = payload['frameStalled'];
  if (typeof payload['stalledSinceMs'] === 'number' && Number.isFinite(payload['stalledSinceMs'])) {
    projected.stalledSinceMs = payload['stalledSinceMs'];
  }
  return projected;
}

/** Read one session's projected browser window state from a node stream. */
export function browserWindowStateForSession(
  stream: NodeStream | undefined,
  sessionId: string,
): ProjectedBrowserWindowState | undefined {
  return stream?.browserWindowStateBySession?.[sessionId];
}

/** Read the checkpoint payload into the card-facing shape, dropping unknown fields. */
function readCheckpoint(payload: Record<string, unknown>): NodeCheckpoint | undefined {
  const checkpoint: NodeCheckpoint = {};
  if (typeof payload['checkpointKind'] === 'string') checkpoint.checkpointKind = payload['checkpointKind'];
  if (typeof payload['checkpointId'] === 'string') checkpoint.checkpointId = payload['checkpointId'];
  if (typeof payload['browserSessionId'] === 'string') checkpoint.browserSessionId = payload['browserSessionId'];
  if (typeof payload['profileKey'] === 'string') checkpoint.profileKey = payload['profileKey'];
  if (typeof payload['reason'] === 'string') checkpoint.reason = payload['reason'];
  if (typeof payload['loginUrl'] === 'string') checkpoint.loginUrl = payload['loginUrl'];
  if (typeof payload['currentUrl'] === 'string') checkpoint.currentUrl = payload['currentUrl'];
  if (typeof payload['stepLabel'] === 'string') checkpoint.stepLabel = payload['stepLabel'];
  if (typeof payload['profileDisplayName'] === 'string') checkpoint.profileDisplayName = payload['profileDisplayName'];
  if (typeof payload['hint'] === 'string') checkpoint.hint = payload['hint'];
  if (typeof payload['siteDomain'] === 'string') checkpoint.siteDomain = payload['siteDomain'];
  if (typeof payload['origin'] === 'string') checkpoint.origin = payload['origin'];
  if (typeof payload['host'] === 'string') checkpoint.host = payload['host'];
  if (typeof payload['port'] === 'number' && Number.isFinite(payload['port'])) checkpoint.port = payload['port'];
  if (typeof payload['protocol'] === 'string') checkpoint.protocol = payload['protocol'];
  if (typeof payload['action'] === 'string') checkpoint.action = payload['action'];
  if (typeof payload['targetSite'] === 'string') checkpoint.targetSite = payload['targetSite'];
  if (typeof payload['intent'] === 'string') checkpoint.intent = payload['intent'];
  if (typeof payload['elementSummary'] === 'string') checkpoint.elementSummary = payload['elementSummary'];
  if (typeof payload['waitTimeoutSec'] === 'number') checkpoint.waitTimeoutSec = payload['waitTimeoutSec'];
  if (typeof payload['deadlineAt'] === 'string') checkpoint.deadlineAt = payload['deadlineAt'];
  if (payload['suspended'] === true) checkpoint.suspended = true;
  if (typeof payload['stallReason'] === 'string') checkpoint.stallReason = payload['stallReason'];
  if (Array.isArray(payload['recentActions'])) {
    checkpoint.recentActions = payload['recentActions'].filter(
      (entry): entry is string => typeof entry === 'string',
    );
  }
  if (typeof payload['deadlineAtMs'] === 'number' && Number.isFinite(payload['deadlineAtMs'])) {
    checkpoint.deadlineAtMs = payload['deadlineAtMs'];
  }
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

/**
 * A plain-Chinese action label for a raw tool name.
 *
 * The step card's running capsule used to print `browser_scroll` / `browser_screenshot`
 * verbatim, which leaked English engineering identifiers into the operator's UI. The
 * gateway already sends a Chinese `detail` on `tool_start`; this is the fallback when a
 * tool reported none, and it mirrors the timeline's translation table.
 */
export function toolActionLabel(name: string): string {
  const lower = name.toLowerCase();
  // Sandbox-local tools (Issue #23 WP5) never reach the browser gateway; without these the
  // running capsule fell back to "调用工具" and could not tell a read from a write.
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
 * True when a tool detail is a raw workspace-relative path (a filename, not an action).
 *
 * A sandbox tool reports the relative path it touched as its detail (WP5). That path belongs
 * in the execution log, but never in a one-line "what is it doing" capsule: the operator must
 * read an action (`读取输入内容`), not `input/config.json`.
 */
function isRawPathDetail(detail: string): boolean {
  if (detail.startsWith('/workspace/') || detail.startsWith('workspace/')) return true;
  if (/^(?:\.\.?\/)?(?:input|output|upstream|mcp-output|control)\//u.test(detail)) return true;
  // A bare `something.json` / `draft.md` filename is a path too, not an action phrase.
  return /^[\w.-]+\.(?:json|md|txt|png|jpe?g|webp|gif|wav|mp3|mp4|zip|pdf)$/u.test(detail);
}

/**
 * A concise Chinese capsule for "what the step is doing right now".
 *
 * The running step card and the Live Watch top bar both read this. It never leaks a raw
 * workspace path or an untranslated English token: a Chinese browser-action summary the
 * gateway already wrote (`打开 www.douyin.com/...`, `向下滚动页面`) is kept verbatim, a sandbox
 * tool's path detail is replaced with its Chinese action label (`读取输入内容`), and any other
 * English-only detail falls back to that label so the capsule always reads as an action.
 */
export function toolActionSummary(name: string, detail?: string): string {
  const label = toolActionLabel(name);
  if (detail === undefined) return label;
  const text = detail.trim();
  if (text === '') return label;
  if (isRawPathDetail(text)) return label;
  // A Chinese summary the gateway already localized is operator-facing as-is.
  if (/[\u4e00-\u9fff]/u.test(text)) return text;
  // Everything left is an English enum token or a raw reason; never expose it.
  return label;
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

/**
 * Total tokens a run spent, summed across its *step* nodes.
 *
 * Mirrors `totalRunDurationMs`: only steps count (an artifact repeats its step's cost, so
 * counting both doubled the figure), and a step that reported no usage adds nothing. It reads
 * the server `UsageReport`'s prompt/completion halves — the shape a refreshed run view carries
 * — so an aborted step, whose abort path now persists `usage`, still contributes here.
 */
export function totalRunTokens(run: RunView): number {
  let total = 0;
  for (const node of run.nodes) {
    if (node.nodeType !== 'step') continue;
    const prompt = node.usage?.promptTokens;
    const completion = node.usage?.completionTokens;
    if (typeof prompt === 'number' && typeof completion === 'number') {
      total += prompt + completion;
    }
  }
  return total;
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
