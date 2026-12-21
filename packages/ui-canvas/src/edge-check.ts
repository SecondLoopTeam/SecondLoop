import type {
  ArtifactNode,
  DataTypeSpec,
  GraphIR,
  PortSpec,
  StepNode,
  TypeDiagnostic,
  TypeMatchState,
} from '@secondloop/core';
import {
  MEDIA_LABEL_ZH,
  defaultEdgeId,
  isArtifactNode,
  isStepNode,
} from '@secondloop/core';
import type { EffectiveFanout } from './edge-types.js';
import { compareEdgeTypes, elementFanoutFor } from './edge-types.js';

/**
 * Local pre-validation of a dragged connection.
 *
 * The server re-checks everything, so this is not the authority — it exists because a
 * connection gesture must answer within one frame. Refusing an `image -> markdown` drop
 * locally is the difference between "the edge snapped back, red" and "the edge landed,
 * and the run was blocked a minute later".
 *
 * The canvas has one handle per side, so the slot is chosen here: the port that best
 * satisfies the artifact's type wins, ties resolved by declaration order. Choosing the
 * *best* port rather than the first one is what makes dropping onto a multi-input step
 * land on the input it can actually read.
 */

export interface ConnectionRequest {
  source: string;
  target: string;
}

export interface ConnectionCheck {
  accepted: boolean;
  state: TypeMatchState;
  /** The port the edge would bind, or `null` when the connection cannot bind one. */
  slot: string | null;
  /** The fan-out the edge would land as: `element` for a genuine `list -> single` wire. */
  fanout: EffectiveFanout;
  diagnostics: TypeDiagnostic[];
  message: string;
}

const SEVERITY: Record<TypeMatchState, number> = { incompatible: 0, warning: 1, valid: 2 };

function rejected(message: string): ConnectionCheck {
  return {
    accepted: false,
    state: 'incompatible',
    slot: null,
    fanout: 'whole',
    diagnostics: [],
    message,
  };
}

function bestPort(
  artifact: ArtifactNode,
  ports: readonly PortSpec[],
  artifactIsSource: boolean,
): { port: PortSpec; state: TypeMatchState; diagnostics: TypeDiagnostic[]; fanout: EffectiveFanout } | null {
  let best: {
    port: PortSpec;
    state: TypeMatchState;
    diagnostics: TypeDiagnostic[];
    fanout: EffectiveFanout;
  } | null = null;
  for (const port of ports) {
    const fanout = elementFanoutFor(artifact.dataType, port.dataType, artifactIsSource);
    const compared = compareEdgeTypes(artifact.dataType, port.dataType, fanout);
    if (best === null || SEVERITY[compared.state] > SEVERITY[best.state]) {
      best = { port, state: compared.state, diagnostics: compared.diagnostics, fanout };
    }
  }
  return best;
}

export function checkConnection(graph: GraphIR, request: ConnectionRequest): ConnectionCheck {
  if (request.source === request.target) return rejected('a node cannot connect to itself');

  const source = graph.nodes.find((node) => node.id === request.source);
  const target = graph.nodes.find((node) => node.id === request.target);
  if (source === undefined || target === undefined) return rejected('one of the endpoints is gone');

  const sourceIsArtifact = isArtifactNode(source);
  if (sourceIsArtifact === isArtifactNode(target)) {
    return rejected(
      `edges run between an artifact and a step; ${source.nodeType} -> ${target.nodeType} is not allowed`,
    );
  }

  const artifact = sourceIsArtifact ? (source as ArtifactNode) : (target as ArtifactNode);
  const step = sourceIsArtifact ? (target as StepNode) : (source as StepNode);
  const ports = sourceIsArtifact ? step.inputs : step.outputs;
  if (ports.length === 0) {
    return rejected(
      `step "${step.id}" declares no ${sourceIsArtifact ? 'input' : 'output'} ports to bind`,
    );
  }

  const best = bestPort(artifact, ports, sourceIsArtifact);
  if (best === null) return rejected(`step "${step.id}" declares no usable port`);

  const edgeId = defaultEdgeId(request.source, request.target, best.port.slot);
  if (graph.edges.some((edge) => edge.id === edgeId)) {
    return rejected(`"${step.label}" is already connected on "${best.port.slot}"`);
  }

  if (best.state === 'incompatible') {
    const reason = best.diagnostics[0]?.message ?? 'the two types are incompatible';
    return {
      accepted: false,
      state: 'incompatible',
      slot: best.port.slot,
      fanout: best.fanout,
      diagnostics: best.diagnostics,
      message: `${reason} — the connection was refused`,
    };
  }

  return {
    accepted: true,
    state: best.state,
    slot: best.port.slot,
    fanout: best.fanout,
    diagnostics: best.diagnostics,
    message:
      best.state === 'warning'
        ? (best.diagnostics[0]?.message ?? 'this connection needs a check')
        : `connects to "${best.port.label}"`,
  };
}

/** The `connect` mutation a dropped connection turns into. */
export function connectionMutation(
  request: ConnectionRequest,
  check: ConnectionCheck,
): { source: string; target: string; slot: string; fanout?: 'element' } | null {
  if (!check.accepted || check.slot === null) return null;
  return {
    source: request.source,
    target: request.target,
    slot: check.slot,
    ...(check.fanout === 'element' ? { fanout: 'element' as const } : {}),
  };
}

/** Unused by the canvas today; exported so a caller can state the expected type of a port. */
export function portDataType(step: StepNode, slot: string, side: 'inputs' | 'outputs'): DataTypeSpec | null {
  const ports = side === 'inputs' ? step.inputs : step.outputs;
  return ports.find((port) => port.slot === slot)?.dataType ?? null;
}

export function isStep(step: StepNode | ArtifactNode): step is StepNode {
  return isStepNode(step);
}

/**
 * A human-readable, all-Chinese explanation of a connection attempt.
 *
 * `checkConnection` returns an internal English `message` for logs and tests; that string
 * never reaches the operator. This wraps the same decision in plain Chinese so the canvas
 * can surface *why* a drop was refused (or accepted) without leaking enum names or an
 * English sentence. Every branch below returns Chinese text; the media names come from the
 * shared `MEDIA_LABEL_ZH` map so no media code leaks either.
 */
export function describeConnectionCheck(graph: GraphIR, request: ConnectionRequest): string {
  if (request.source === request.target) return '不能连接到自身';

  const source = graph.nodes.find((node) => node.id === request.source);
  const target = graph.nodes.find((node) => node.id === request.target);
  if (source === undefined || target === undefined) return '连接的一端已不存在';

  const sourceIsArtifact = isArtifactNode(source);
  if (sourceIsArtifact === isArtifactNode(target)) return '连线只能在产物与步骤之间';

  const artifact = sourceIsArtifact ? (source as ArtifactNode) : (target as ArtifactNode);
  const step = sourceIsArtifact ? (target as StepNode) : (source as StepNode);
  const ports = sourceIsArtifact ? step.inputs : step.outputs;
  if (ports.length === 0) {
    return sourceIsArtifact ? '该步骤没有可接收的端口' : '该步骤没有可产出的端口';
  }

  const check = checkConnection(graph, request);
  // Every refusal with no bound slot is one where the port is already occupied; the
  // structural refusals above were handled before we got here.
  if (check.slot === null) return '该端口已经连过了';

  const port = ports.find((candidate) => candidate.slot === check.slot);
  const portLabel = port?.label ?? check.slot;
  const portMedia = port === undefined ? '' : MEDIA_LABEL_ZH[port.dataType.media];
  const artifactMedia = MEDIA_LABEL_ZH[artifact.dataType.media];

  if (check.state === 'incompatible') {
    return sourceIsArtifact
      ? `『${artifactMedia}』无法连入仅接收『${portMedia}』的步骤`
      : `该步骤产出的『${portMedia}』无法作为『${artifactMedia}』产物`;
  }
  if (check.state === 'warning') {
    return sourceIsArtifact
      ? `『${artifactMedia}』连入『${portLabel}』需检查字段`
      : `『${portLabel}』连入『${artifactMedia}』需检查字段`;
  }
  return sourceIsArtifact ? `连入『${portLabel}』` : `产出到『${portLabel}』`;
}
