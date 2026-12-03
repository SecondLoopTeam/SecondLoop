import type {
  ArtifactNode,
  DataTypeSpec,
  GraphIR,
  MediaKind,
  PortSpec,
  StepNode,
} from '@secondloop/core';
import {
  compareDataTypes,
  isArtifactNode,
  isStepNode,
  producerOf,
  stepSupportsOutput,
} from '@secondloop/core';

/**
 * The bidirectional-linking state machine.
 *
 * Changing one side of a typed connection is never a local edit: it invalidates the
 * connections around it. The plan's rule is that the canvas must *offer* three explicit
 * repairs and never silently cascade, so this module answers one question — given the
 * node the operator just changed, which connections are now broken, and what may be done
 * about each — and returns values the panel renders as buttons.
 */

export type LinkingActionKind =
  /** Rewrite the neighbour's declared type so the connection is valid again. */
  | 'sync_neighbour_type'
  /** Ask the agent to adapt the step (a private variant, a new config, a new port). */
  | 'agent_adapt'
  /** Delete the connection. */
  | 'disconnect'
  /** Replace the step's skill with one that can produce the required media. */
  | 'replace_skill'
  /** Re-tier a step that cannot reach the media with its current tools. */
  | 'escalate_tier'
  /** Insert a light step that converts one media into another. */
  | 'insert_adapter';

export interface LinkingAction {
  kind: LinkingActionKind;
  label: string;
  /** Why this action is offered, in the operator's words. */
  reason: string;
  edgeId?: string;
  /** The node the action would touch. */
  nodeId: string;
  /** The type `sync_neighbour_type` would write onto that node. */
  dataType?: DataTypeSpec;
}

/** One broken connection, grouped by the neighbour on the other side of it. */
export interface BrokenLink {
  edgeId: string;
  slot: string;
  artifactNodeId: string;
  stepNodeId: string;
  state: 'warning' | 'incompatible';
  /** Which side of the edge the operator just edited. */
  changedSide: 'artifact' | 'step';
  message: string;
  actions: LinkingAction[];
}

/** A step that cannot reach a media kind at all, so no config tweak can fix it. */
export interface CapabilityGap {
  stepNodeId: string;
  requiredMedia: MediaKind;
  supported: readonly MediaKind[];
  guidance: LinkingAction[];
}

export interface LinkingReport {
  nodeId: string;
  broken: BrokenLink[];
  gaps: CapabilityGap[];
}

function portOf(step: StepNode, slot: string, side: 'inputs' | 'outputs'): PortSpec | undefined {
  const ports = side === 'inputs' ? step.inputs : step.outputs;
  return ports.find((port) => port.slot === slot);
}

/**
 * The three explicit repairs, in the order the plan lists them.
 *
 * `sync_neighbour_type` writes the *neighbour*: when the artifact changed, the step's port
 * contract is the neighbour; when the step changed, the artifact's declaration is. Either
 * way it is one deliberate click that names the node it rewrites — which is what keeps a
 * type change from cascading on its own.
 */
function repairsFor(params: {
  edgeId: string;
  artifact: ArtifactNode;
  step: StepNode;
  port: PortSpec;
  changedSide: 'artifact' | 'step';
}): LinkingAction[] {
  const { edgeId, artifact, step, port, changedSide } = params;
  const neighbour = changedSide === 'artifact' ? step : artifact;
  const targetType = changedSide === 'artifact' ? artifact.dataType : port.dataType;

  return [
    {
      kind: 'sync_neighbour_type',
      label: 'Sync the neighbour type',
      reason:
        changedSide === 'artifact'
          ? `Rewrite "${step.label}"'s "${port.slot}" port to ${describeType(artifact.dataType)}.`
          : `Rewrite "${artifact.label}" to ${describeType(port.dataType)}, which is what "${step.label}" now declares.`,
      edgeId,
      nodeId: neighbour.id,
      dataType: targetType,
    },
    {
      kind: 'agent_adapt',
      label: 'Let the agent adapt',
      reason: `Ask the agent to change "${step.label}" so the two sides agree — as a draft-private variant, never the public skill.`,
      edgeId,
      nodeId: step.id,
    },
    {
      kind: 'disconnect',
      label: 'Disconnect',
      reason: 'Remove this connection and leave both nodes on the canvas.',
      edgeId,
      nodeId: artifact.id,
    },
  ];
}

function describeType(dataType: DataTypeSpec): string {
  return dataType.cardinality === 'list'
    ? `a list of ${dataType.media}`
    : dataType.media;
}

function danglingLink(params: {
  edgeId: string;
  slot: string;
  artifact: ArtifactNode;
  step: StepNode;
  changedSide: 'artifact' | 'step';
  message: string;
}): BrokenLink {
  const { edgeId, slot, artifact, step, changedSide, message } = params;
  return {
    edgeId,
    slot,
    artifactNodeId: artifact.id,
    stepNodeId: step.id,
    state: 'incompatible',
    changedSide,
    message,
    actions: [
      {
        kind: 'agent_adapt',
        label: 'Let the agent restore the port',
        reason: `Ask the agent to give "${step.label}" a port that can bind this connection.`,
        edgeId,
        nodeId: step.id,
      },
      {
        kind: 'disconnect',
        label: 'Disconnect',
        reason: 'Remove the dangling connection.',
        edgeId,
        nodeId: artifact.id,
      },
    ],
  };
}

export function analyzeLinking(graph: GraphIR, changedNodeId: string): LinkingReport {
  const node = graph.nodes.find((candidate) => candidate.id === changedNodeId);
  if (node === undefined) return { nodeId: changedNodeId, broken: [], gaps: [] };

  const broken: BrokenLink[] = [];
  const gaps: CapabilityGap[] = [];

  if (isArtifactNode(node)) {
    for (const edge of graph.edges) {
      if (edge.source !== node.id) continue;
      const step = graph.nodes.find((candidate) => candidate.id === edge.target);
      if (step === undefined || !isStepNode(step)) continue;

      const port = portOf(step, edge.slot, 'inputs');
      if (port === undefined) {
        broken.push(
          danglingLink({
            edgeId: edge.id,
            slot: edge.slot,
            artifact: node,
            step,
            changedSide: 'artifact',
            message: `"${step.label}" no longer declares the input "${edge.slot}".`,
          }),
        );
        continue;
      }

      const compared = compareDataTypes(node.dataType, port.dataType);
      if (compared.state === 'valid') continue;
      broken.push({
        edgeId: edge.id,
        slot: edge.slot,
        artifactNodeId: node.id,
        stepNodeId: step.id,
        state: compared.state,
        changedSide: 'artifact',
        message: compared.diagnostics[0]?.message ?? 'the two types no longer line up',
        actions: repairsFor({ edgeId: edge.id, artifact: node, step, port, changedSide: 'artifact' }),
      });
    }

    // The artifact's producer is the step that must emit the new type. If it has no port
    // for that media at all, no repair on the *consumers* can help.
    const producer = producerOf(graph, node.id);
    if (producer !== undefined && !stepSupportsOutput(producer, node.dataType.media)) {
      gaps.push(capabilityGap(producer, node.dataType.media));
    }
    return { nodeId: changedNodeId, broken, gaps };
  }

  // A step changed: every connection into it, plus every artifact it feeds.
  for (const edge of graph.edges) {
    if (edge.source !== node.id && edge.target !== node.id) continue;
    const other = graph.nodes.find((candidate) => candidate.id === (edge.source === node.id ? edge.target : edge.source));
    if (other === undefined) continue;

    const artifact = isArtifactNode(other) ? other : node;
    const step = isStepNode(other) ? other : node;
    if (!isArtifactNode(artifact) || !isStepNode(step)) continue;

    const inbound = edge.target === step.id;
    const port = portOf(step, edge.slot, inbound ? 'inputs' : 'outputs');
    if (port === undefined) {
      broken.push(
        danglingLink({
          edgeId: edge.id,
          slot: edge.slot,
          artifact,
          step,
          changedSide: 'step',
          message: `this step no longer declares the ${inbound ? 'input' : 'output'} port "${edge.slot}".`,
        }),
      );
      continue;
    }

    const compared = compareDataTypes(artifact.dataType, port.dataType);
    if (compared.state === 'valid') continue;
    broken.push({
      edgeId: edge.id,
      slot: edge.slot,
      artifactNodeId: artifact.id,
      stepNodeId: step.id,
      state: compared.state,
      changedSide: 'step',
      message: compared.diagnostics[0]?.message ?? 'the two types no longer line up',
      actions: repairsFor({ edgeId: edge.id, artifact, step, port, changedSide: 'step' }),
    });
  }

  return { nodeId: changedNodeId, broken, gaps };
}

/**
 * A step asked to emit a media kind it has no port for.
 *
 * The plan names three ways out, and all three are graph edits rather than a config tweak:
 * the skill cannot reach the medium at all, so nothing about its parameters can help.
 */
export function capabilityGap(step: StepNode, requiredMedia: MediaKind): CapabilityGap {
  return {
    stepNodeId: step.id,
    requiredMedia,
    supported: [...new Set(step.outputs.map((port) => port.dataType.media))],
    guidance: [
      {
        kind: 'replace_skill',
        label: 'Replace with a matching skill',
        reason: `This step cannot produce ${requiredMedia}. Pick a skill whose outputs declare it.`,
        nodeId: step.id,
      },
      {
        kind: 'escalate_tier',
        label: 'Upgrade to agentic',
        reason:
          'An agentic tier can call tools — an image generator, for one — that a fast tier cannot.',
        nodeId: step.id,
      },
      {
        kind: 'insert_adapter',
        label: 'Insert an adapter step',
        reason: `Keep this step and add a light step beside it that turns its output into ${requiredMedia}.`,
        nodeId: step.id,
      },
    ],
  };
}
