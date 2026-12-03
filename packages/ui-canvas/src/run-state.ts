import type {
  ArtifactEnvelope,
  CanvasStreamEvent,
  RunNodeState,
  RunView,
} from '@secondloop/core';

/**
 * Two derived views of a run, both pure functions of server data.
 *
 * `RunView` is the authority on node state; the event log is the authority on what a
 * node is doing *right now*. Keeping the derivations pure means the components never
 * accumulate their own copy of the run, so a refetch can never disagree with the
 * stream that is already on screen.
 */

export type ToolActivityStatus = 'running' | 'succeeded' | 'failed';

export interface ToolActivity {
  id: string;
  name: string;
  status: ToolActivityStatus;
  detail?: string;
}

export interface NodeStream {
  attempt: number;
  text: string;
  tools: ToolActivity[];
  waiting: boolean;
  lastSeq: number;
}

export interface NodeRuntime {
  state: RunNodeState;
  attempt: number;
  artifact?: ArtifactEnvelope;
  artifactUrl?: string;
  error?: string;
  skipReason?: string;
  awaitingApproval: boolean;
  /** Candidate node ids for a `branch_select` checkpoint, in server order. */
  branchCandidates: string[];
}

/**
 * A run can stream for minutes. The card only ever shows the tail, so keeping the
 * whole transcript in React state would grow without bound for no visible benefit.
 */
const MAX_STREAM_CHARS = 8000;

export function runtimesFromRunView(view: RunView): Record<string, NodeRuntime> {
  const runtimes: Record<string, NodeRuntime> = {};
  for (const node of view.nodes) {
    runtimes[node.nodeId] = {
      state: node.state,
      attempt: node.attempt,
      artifact: node.artifact,
      artifactUrl: node.artifactUrl,
      error: node.error,
      skipReason: node.skipReason,
      awaitingApproval: node.awaitingApproval !== undefined,
      branchCandidates: node.awaitingApproval?.branchCandidates ?? [],
    };
  }
  return runtimes;
}

export function deriveNodeStreams(
  events: readonly CanvasStreamEvent[],
): Record<string, NodeStream> {
  const streams: Record<string, NodeStream> = {};
  const lastSeqByNode: Record<string, number> = {};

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
    };
    // A retry starts a new transcript; the previous attempt's text is not this
    // attempt's output and showing it would misreport what the model produced.
    const base = event.attempt > current.attempt
      ? { ...current, attempt: event.attempt, text: '', tools: [] }
      : current;
    streams[event.nodeId] = applyEvent(base, event);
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
      const id = readString(event.payload, ['toolCallId', 'id']) ?? `${name}-${event.seq}`;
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
      return { ...stream, lastSeq: event.seq, waiting: true };

    case 'node_queued':
    case 'node_started':
    case 'steering_applied':
    case 'artifact_ready':
    case 'node_failed':
    case 'node_aborted':
      return { ...stream, lastSeq: event.seq, waiting: false };
  }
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
